import _ from 'lodash-es';

import {
	ALL_OP,
	AND_OP,
	BETWEEN_OP,
	ES_BOOL,
	ES_MUST,
	ES_MUST_NOT,
	ES_NESTED,
	ES_QUERY,
	ES_SHOULD,
	ES_WILDCARD,
	FILTER_OP,
	WILDCARD_OP,
	GTE_OP,
	GT_OP,
	IN_OP,
	LTE_OP,
	LT_OP,
	MISSING,
	NOT_IN_OP,
	NOT_OP,
	OR_OP,
	REGEX,
	SET_ID,
	SOME_NOT_IN_OP,
} from '#middleware/constants.js';
import {
	isDateAlone,
	isNested,
	mergePath,
	readPath,
	toEsRangeValue,
	wrapMust,
	wrapMustNot,
	wrapNested,
	wrapShould,
} from '#middleware/utils/esFilter.js';
import { applyNestingPrefixToFieldNames, applyNestingPrefixToSqon } from '#middleware/utils/nestingPrefix.js';
import { ENGINE_SET_LOOKUP } from '#sets/resolveSetFilters.js';
import { SetsDisabledError } from '#sets/SetsDisabledError.js';

import { InvalidFilterError } from './InvalidFilterError.js';
import normalizeFilters from './normalizeFilters.js';

const wrapFilter = ({ esFilter, nestedFieldNames, filter, isNot }) => {
	return filter?.content?.fieldName
		?.split('.')
		.slice(0, -1)
		.map((p, i, segments) => segments.slice(0, i + 1).join('.'))
		.filter((p) => nestedFieldNames?.includes?.(p))
		.reverse()
		.reduce((esFilter, path, i) => wrapNested(esFilter, path), isNot ? wrapMustNot(esFilter) : esFilter);
};

function getRegexFilter({ nestedFieldNames, filter }) {
	const {
		op,
		content: {
			fieldName,
			value: [value],
		},
	} = filter;
	const esFilter = wrapFilter({
		filter,
		nestedFieldNames,
		esFilter: { regexp: { [fieldName]: value.replace(/\*/g, '.*') } },
		isNot: NOT_IN_OP === op,
	});

	return op === SOME_NOT_IN_OP ? wrapMustNot(esFilter) : esFilter;
}

const termsOn = (fieldName, values) => ({ terms: { [fieldName]: values, boost: 0 } });

/** A date alone's whole day, as the range from its first instant to its last. */
const wholeDayOn = (fieldName, dateAlone) => ({
	range: {
		[fieldName]: {
			boost: 0,
			[GTE_OP]: toEsRangeValue({ isLegacyDateField: true, op: GTE_OP, value: dateAlone }),
			[LTE_OP]: toEsRangeValue({ isLegacyDateField: true, op: LTE_OP, value: dateAlone }),
		},
	},
});

// Several parts are an `or` held in a `must`, so that a pivot merging this clause's nested query with its
// siblings' adds to that `must` and leaves the `or` required.
const wholeDaysOrTerms = ({ datesAlone, fieldName, values }) => {
	const otherValues = _.difference(values, datesAlone);
	const parts = [
		...(otherValues.length > 0 ? [termsOn(fieldName, otherValues)] : []),
		...datesAlone.map((dateAlone) => wholeDayOn(fieldName, dateAlone)),
	];

	return parts.length > 1 ? wrapMust(wrapShould(parts)) : parts[0];
};

// On a legacy-pattern date field, each date alone matches its whole day, and every other value stays a term.
function getTermFilter({ filter, legacyDateFieldNames, nestedFieldNames }) {
	const {
		op,
		content: { value, fieldName },
	} = filter;
	const values = value.map((item) => item || '');
	const datesAlone = legacyDateFieldNames.includes(fieldName) ? values.filter(isDateAlone) : [];
	const esFilter = wrapFilter({
		filter,
		nestedFieldNames,
		esFilter:
			datesAlone.length > 0 ? wholeDaysOrTerms({ datesAlone, fieldName, values }) : termsOn(fieldName, values),
		isNot: NOT_IN_OP === op,
	});

	return op === SOME_NOT_IN_OP ? wrapMustNot(esFilter) : esFilter;
}

function getWildcardFilter({ nestedFieldNames, filter }) {
	const { content } = filter;
	const { value, fieldNames } = content;

	// group queries by their nesting level
	const sortedNested = nestedFieldNames?.slice().sort((a, b) => b.length - a.length);
	const nestedMap = fieldNames.reduce((acc, fieldName) => {
		const group = sortedNested?.find((y) => fieldName?.includes?.(y)) || '';
		if (acc[group]) {
			acc[group].push(fieldName);
		} else {
			acc[group] = [fieldName];
		}
		return acc;
	}, {});

	// construct one multi match per nested group
	return wrapShould(
		Object.values(nestedMap).map((fieldNames) =>
			wrapFilter({
				filter: { ...filter, content: { ...content, fieldName: fieldNames[0] } },
				nestedFieldNames,
				esFilter: wrapShould(
					fieldNames.map((fieldName) => ({
						[ES_WILDCARD]: {
							[fieldName]: {
								value: `${value}`,
								case_insensitive: true,
							},
						},
					})),
				),
			}),
		),
	);
}

function getMissingFilter({ nestedFieldNames, filter }) {
	const {
		content: { fieldName },
		op,
	} = filter;
	const wrapExists = (isNot) =>
		wrapFilter({ esFilter: { exists: { field: fieldName, boost: 0 } }, nestedFieldNames, filter, isNot });
	const someItemLacksIt = wrapExists(true);

	if (op === IN_OP) {
		return someItemLacksIt;
	}

	// some-not-in is universal on a nested field: no item lacks the field. On a flat field it reads as not-in.
	if (op === SOME_NOT_IN_OP && isNested(someItemLacksIt)) {
		return wrapMustNot(someItemLacksIt);
	}

	return wrapExists(false);
}

/** An entry that can bound a range: a finite number, a non-empty string, or any other value a search engine might accept. */
const canBoundRange = (bound) =>
	typeof bound === 'number' ? Number.isFinite(bound) : typeof bound === 'string' ? bound.length > 0 : bound != null;

// Every bound in a list applies: a list of numbers reduces to its strictest, and any other list is
// applied bound by bound. An entry that cannot bound a range is left out beside one that can.
function getRangeFilter({ filter, legacyDateFieldNames, nestedFieldNames }) {
	const {
		op,
		content: { fieldName, value },
	} = filter;
	const usableBounds = value.filter(canBoundRange);
	const bounds = usableBounds.length > 0 ? usableBounds : value;
	const isLegacyDateField = legacyDateFieldNames.includes(fieldName);
	const rangeFrom = (bound) => ({
		range: { [fieldName]: { boost: 0, [op]: toEsRangeValue({ isLegacyDateField, op, value: bound }) } },
	});
	const reducesToOneBound = bounds.length === 1 || bounds.every((bound) => typeof bound === 'number');

	return wrapFilter({
		filter,
		nestedFieldNames,
		esFilter: reducesToOneBound
			? rangeFrom([GT_OP, GTE_OP].includes(op) ? _.max(bounds) : _.min(bounds))
			: wrapMust(bounds.map(rangeFrom)),
	});
}

/**
 * Merges one compiled clause of a pivoted group into the clauses before it. Only nested clauses on the same path
 * merge, which holds their conditions to one item. Any other clause stays its own: merging two bools would change
 * what a not, or a must_not, negates.
 *
 * @param {object} args
 * @param {object} args.esFilter the compiled clause to merge.
 * @param {object[]} args.bools the compiled clauses before it.
 * @returns {object[]} the clauses, with this one merged in or added.
 */
export function collapseNestedFilters({ esFilter, bools }) {
	if (!isNested(esFilter)) {
		return [...bools, esFilter];
	}

	const basePath = [ES_NESTED, ES_QUERY, ES_BOOL];
	const paths = [ES_MUST, ES_MUST_NOT].map((kind) => [...basePath, kind]).filter((path) => _.get(esFilter, path));
	const found = paths.length > 0 ? bools.find((bool) => readPath(bool) === readPath(esFilter)) : undefined;

	// Every condition the clause holds joins the sibling's conditions of the same kind, each merged in turn.
	return [
		...bools.filter((bool) => bool !== found),
		found
			? paths.reduce(
					(merged, path) =>
						mergePath(
							merged,
							path,
							_.get(esFilter, path).reduce(
								(conditions, condition) =>
									collapseNestedFilters({ bools: conditions, esFilter: condition }),
								_.get(merged, path, []),
							),
						),
					found,
				)
			: esFilter,
	];
}

const wrappers = {
	[AND_OP]: wrapMust,
	[OR_OP]: wrapShould,
	[NOT_OP]: wrapMustNot,
};
function getGroupFilter({
	enableSets,
	filter: { content, op, pivot },
	legacyDateFieldNames,
	nestedFieldNames,
	setsIndex,
	resolvedSets,
}) {
	const applyBooleanWrapper = wrappers[op];
	const esFilters = content.map((filter) =>
		opSwitch({ enableSets, filter, legacyDateFieldNames, nestedFieldNames, setsIndex, resolvedSets }),
	);
	// A pivot holds the conditions on its path to one nested item, whichever child comes first. Under a not, a
	// condition on any other nested path is tested on the document as a whole, so it is negated on its own.
	if (esFilters.some((esFilter) => isNested(esFilter) && esFilter.nested.path === pivot)) {
		const mergesWithSiblings = (esFilter) => op === AND_OP || (op === NOT_OP && readPath(esFilter) === pivot);
		const flattened = esFilters.reduce(
			(bools, esFilter) =>
				mergesWithSiblings(esFilter) ? collapseNestedFilters({ esFilter, bools }) : [...bools, esFilter],
			[],
		);
		return applyBooleanWrapper(flattened);
	} else {
		return applyBooleanWrapper(esFilters);
	}
}

/**
 * The terms a resolved saved set compiles to: the ids it was checked to hold, verbatim, or none where it was missing
 * or not usable. A set the request never resolved is refused rather than looked up, so no check can be skipped.
 *
 * @param {object} args
 * @param {string} args.fieldName the field the set's ids are matched on.
 * @param {ReadonlyMap<string, readonly string[] | null> | undefined} args.resolvedSets the request's resolved sets.
 * @param {string} args.setId the set the clause names.
 * @returns {object}
 * @throws {Error} when no sets were given, or the set was not resolved for this request.
 */
const resolvedSetTerms = ({ fieldName, resolvedSets, setId }) => {
	if (!(resolvedSets instanceof Map) || !resolvedSets.has(setId)) {
		throw new Error(
			'A saved set named by a filter was not resolved before its filter compiled, so it was not checked.',
		);
	}

	return termsOn(fieldName, resolvedSets.get(setId) ?? []);
};

function getSetFilter({ enableSets, nestedFieldNames, filter, filter: { content, op }, setsIndex, resolvedSets }) {
	if (!enableSets) {
		throw new SetsDisabledError();
	}

	if (!setsIndex) {
		throw new Error("A saved-set filter needs the catalogue's sets index to look the set up in.");
	}

	const setId = _.flatMap([content.value])[0].replace('set_id:', '');
	const esFilter = wrapFilter({
		isNot: op === NOT_IN_OP,
		filter,
		nestedFieldNames,
		esFilter:
			// Under `getRequester` the set was resolved before compilation, so its ids are compiled as the terms they are,
			// read as values and never as a pattern, a missing marker or a set reference. Without it, the engine looks
			// the set up, and only where told to, so a compile given no sets refuses the value.
			resolvedSets === ENGINE_SET_LOOKUP
				? {
						terms: {
							boost: 0,
							[content.fieldName]: {
								id: setId,
								index: setsIndex,
								path: 'ids',
							},
						},
					}
				: resolvedSetTerms({ fieldName: content.fieldName, resolvedSets, setId }),
	});

	return op === SOME_NOT_IN_OP ? wrapMustNot(esFilter) : esFilter;
}

const getBetweenFilter = ({ filter, legacyDateFieldNames, nestedFieldNames }) => {
	const {
		content: { fieldName, value },
	} = filter;
	const isLegacyDateField = legacyDateFieldNames.includes(fieldName);
	return wrapFilter({
		filter,
		nestedFieldNames,
		esFilter: {
			range: {
				[fieldName]: {
					boost: 0,
					[GTE_OP]: toEsRangeValue({ isLegacyDateField, op: GTE_OP, value: _.min(value) }),
					[LTE_OP]: toEsRangeValue({ isLegacyDateField, op: LTE_OP, value: _.max(value) }),
				},
			},
		},
	});
};

/**
 * Compiles one normalized SQON node, and everything under it, into an Elasticsearch query.
 *
 * @param {object} args
 * @param {object} args.filter the normalized SQON node, with field names as the engine holds them.
 * @param {string[]} [args.legacyDateFieldNames] date fields whose mapping format holds `ES_DATE_FORMAT`,
 *   named as the engine holds them, where a date alone is rewritten to cover its whole day.
 * @param {string[]} args.nestedFieldNames paths mapped as `nested`, named as the engine holds them.
 * @param {boolean} [args.enableSets] whether saved sets are enabled; absent means they are not, so a `set_id:` value is refused.
 * @param {string} [args.setsIndex] the catalogue's own sets index, where a `set_id:` value is looked up.
 * @returns {object}
 * @throws {SetsDisabledError} when a `set_id:` value is compiled while saved sets are not enabled.
 */
export const opSwitch = ({
	enableSets,
	filter,
	legacyDateFieldNames = [],
	nestedFieldNames,
	setsIndex,
	resolvedSets,
}) => {
	const {
		op,
		pivot,
		content: { value },
	} = filter;

	if (pivot && pivot !== '.' && !nestedFieldNames.includes(pivot)) {
		throw new InvalidFilterError(
			'A pivot must name a nested field of this catalogue, since a pivoted group or condition is tested one item of that field at a time.',
		);
	}

	if ([OR_OP, AND_OP, NOT_OP].includes(op)) {
		return getGroupFilter({ enableSets, filter, legacyDateFieldNames, nestedFieldNames, setsIndex, resolvedSets });
	} else if ([IN_OP, NOT_IN_OP, SOME_NOT_IN_OP].includes(op)) {
		if (`${value[0]}`.includes(REGEX)) {
			return getRegexFilter({ nestedFieldNames, filter });
		} else if (`${value[0]}`.includes(SET_ID)) {
			return getSetFilter({ enableSets, nestedFieldNames, filter, setsIndex, resolvedSets });
		} else if (`${value[0]}`.includes(MISSING)) {
			return getMissingFilter({ nestedFieldNames, filter });
		} else {
			return getTermFilter({ filter, legacyDateFieldNames, nestedFieldNames });
		}
	} else if ([ALL_OP].includes(op)) {
		return getGroupFilter({
			filter: {
				op: AND_OP,
				pivot: pivot || '.',
				content: filter.content.value.map((v) => ({
					op: IN_OP,
					content: {
						fieldName: filter.content.fieldName,
						value: [v],
					},
				})),
			},
			enableSets,
			legacyDateFieldNames,
			nestedFieldNames,
			setsIndex,
			resolvedSets,
		});
	} else if ([GT_OP, GTE_OP, LT_OP, LTE_OP].includes(op)) {
		return getRangeFilter({ filter, legacyDateFieldNames, nestedFieldNames });
	} else if ([BETWEEN_OP].includes(op)) {
		return getBetweenFilter({ filter, legacyDateFieldNames, nestedFieldNames });
	} else if (WILDCARD_OP === op || FILTER_OP === op) {
		return getWildcardFilter({ nestedFieldNames, filter });
	} else {
		throw new InvalidFilterError(
			'Each SQON node must name an operator SQON defines, such as and, or, not, in or gte.',
		);
	}
};

/**
 * Compiles a SQON into an Elasticsearch query body.
 *
 * Both field lists are passed as the catalogue's mapping names them, before any `nestingPrefix`, which
 * this function applies to them as it does to the filter's field names.
 *
 * @param {object} args
 * @param {string} [args.caller] Label used in diagnostics only.
 * @param {string[]} [args.legacyDateFieldNames] Date fields whose mapping format holds `ES_DATE_FORMAT`,
 *   where a date alone is rewritten to cover its whole day. A date alone on any other field reaches the
 *   engine as written, which reads it as its whole day by itself.
 * @param {boolean} [args.enableSets] Whether saved sets are enabled. Absent means they are not, so a `set_id:` value is refused before any lookup.
 * @param {string[]} [args.nestedFieldNames] Paths mapped as `nested`, so their clauses are wrapped.
 * @param {string} [args.nestingPrefix] Prefix applied to field names before compilation.
 * @param {string[]} [args.rootFieldNames] Names exposed as `_name` beside the envelope, resolved without the prefix.
 * @param {string[]} [args.unlistedRootFieldNames] Top-level names beside the envelope that are not exposed; resolving one throws.
 * @param {string} [args.setsIndex] The catalogue's own sets index, where a `set_id:` value is looked up.
 * @param {ReadonlyMap<string, readonly string[] | null> | typeof ENGINE_SET_LOOKUP} [args.resolvedSets] The saved
 *   sets a request resolved under `getRequester`, which a `set_id:` value is compiled from, or `ENGINE_SET_LOOKUP`
 *   without it, where the search engine looks the set up. Absent, a `set_id:` value is refused.
 * @param {object} [args.filters] The SQON to compile. Absent or empty compiles to `{}`, which
 *   matches every document, so callers on an access-control path must guarantee a filter separately.
 *   `compileFilter` is what enforces that, and it throws rather than returning a nullish filter.
 * @returns {object} An Elasticsearch query body.
 */
export default function ({
	caller = 'unknown',
	enableSets,
	filters: rawFilters,
	legacyDateFieldNames = [],
	nestedFieldNames = [],
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
	setsIndex,
	resolvedSets,
}) {
	if (Object.keys(rawFilters || {}).length === 0) return {};

	return opSwitch({
		enableSets,
		filter: normalizeFilters(
			applyNestingPrefixToSqon(rawFilters, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
		),
		legacyDateFieldNames:
			applyNestingPrefixToFieldNames(
				legacyDateFieldNames,
				nestingPrefix,
				rootFieldNames,
				unlistedRootFieldNames,
			) ?? legacyDateFieldNames,
		nestedFieldNames:
			applyNestingPrefixToFieldNames(nestedFieldNames, nestingPrefix, rootFieldNames, unlistedRootFieldNames) ??
			nestedFieldNames,
		setsIndex,
		resolvedSets,
	});
}
