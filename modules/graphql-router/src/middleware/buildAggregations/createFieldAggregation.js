import { get, isEmpty } from 'lodash-es';

import { assertApplicableFilterIsSqon } from '#mapping/utils/assertFilterIsSqon.js';
import { opSwitch } from '#middleware/buildQuery/index.js';
import normalizeFilters from '#middleware/buildQuery/normalizeFilters.js';
import { STATS, HISTOGRAM, BUCKETS, BUCKET_COUNT, CARDINALITY, TOPHITS, RANGE } from '#middleware/constants.js';
import {
	applyNestingPrefix,
	applyNestingPrefixToSqon,
	assertListedRootFields,
	restrictedSourceOf,
} from '#middleware/utils/nestingPrefix.js';

const MAX_AGGREGATION_SIZE = 300000;
const HISTOGRAM_INTERVAL_DEFAULT = 1000;
const CARDINALITY_DEFAULT_PRECISION_THRESHOLD = 40000; // max precision for ES6-7
const RANGES_DEFAULT = [{ from: 0 }];

const createNumericAggregation = ({ type, esFieldName, fieldName, graphqlField }) => {
	const args = get(graphqlField, [type, '__arguments', 0]) || {};
	const options =
		type === HISTOGRAM
			? {
					interval: get(args, 'interval.value') || HISTOGRAM_INTERVAL_DEFAULT,
				}
			: type === RANGE
				? {
						ranges: get(args, 'ranges.value') || RANGES_DEFAULT,
					}
				: {};

	return {
		[`${fieldName}:${type}`]: {
			[type]: {
				field: esFieldName,
				...options,
			},
		},
	};
};

/**
 * The `_source` a top hits asks the engine for: the names given, or all of the hit's fields when none are. Where fields
 * are withheld, the source is an include and exclude pair, so no top hit returns a withheld field.
 */
const topHitsSourceOf = ({ names, withheldSourceFields }) =>
	withheldSourceFields.length === 0
		? names
		: { excludes: withheldSourceFields, includes: names.length > 0 ? names : ['*'] };

/**
 * Compiles a bucket's `filter_by_term` SQON whole, as the query's own filter compiles: prefixed, normalized and
 * compiled from its root, so the root operator means what it says. A single condition at the root compiles as that
 * condition, an `or` as any of its children, a `not` as none of its children, and an `and` as all of them.
 *
 * A filter carrying no `op` (absent, `null` or `{}`, which the caller's check has already let through as no filter)
 * restricts nothing, so every document in the bucket counts. The filter compiles with no nested field paths, so a
 * condition on a nested field matches nothing here; see the tech-debt entry on a field aggregation's own filter.
 *
 * @param {object} args
 * @param {boolean} [args.enableSets] whether saved sets are enabled.
 * @param {string[]} [args.legacyDateFieldNames] date fields named by their real engine paths.
 * @param {string} [args.nestingPrefix] prefix applied to the filter's field names.
 * @param {import('#sets/resolveSetFilters.js').SetsSource} [args.resolvedSets] the saved sets the request resolved
 *   under `getRequester`, or `ENGINE_SET_LOOKUP` without it, which a `set_id:` value is compiled from.
 * @param {string[]} [args.rootFieldNames] names exposed beside the nesting envelope.
 * @param {string} [args.setsIndex] the catalogue's own sets index.
 * @param {object} args.sqon the filter as the client sent it, already checked against SQON's schema.
 * @param {string[]} [args.unlistedRootFieldNames] top-level names beside the envelope that are not exposed.
 * @returns {object} an engine query for the bucket's filter aggregation.
 */
const compileTermFilter = ({
	enableSets,
	legacyDateFieldNames,
	nestingPrefix,
	resolvedSets,
	rootFieldNames,
	setsIndex,
	sqon,
	unlistedRootFieldNames,
}) =>
	sqon.op
		? opSwitch({
				enableSets,
				filter: normalizeFilters(
					applyNestingPrefixToSqon(sqon, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
				),
				legacyDateFieldNames,
				nestedFieldNames: [],
				resolvedSets,
				setsIndex,
			})
		: { bool: {} };

const createTermAggregation = ({
	disableClientFilters,
	enableSets,
	esFieldName,
	fieldName,
	graphqlField,
	isNested,
	legacyDateFieldNames,
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
	setsIndex,
	resolvedSets,
	withheldSourceFields,
}) => {
	const maxAggregations = get(graphqlField, ['buckets', '__arguments', 0, 'max', 'value'], MAX_AGGREGATION_SIZE);
	// A bucket's filter_by_term is a client filter too, so it is left out where those are disabled.
	const termFilter = disableClientFilters ? null : graphqlField?.buckets?.filter_by_term || null;
	const topHits = graphqlField?.buckets?.top_hits || null;
	const source = topHits?.__arguments?.[0]?._source || null;
	const size = topHits?.__arguments?.[1]?.size || 1;

	// The client's own top_hits _source list is checked before it is resolved (see assertListedRootFields).
	assertListedRootFields({ fieldNames: source?.value ?? [], nestingPrefix, unlistedRootFieldNames });

	let innerAggs = {};
	if (isNested) {
		innerAggs = { ...innerAggs, rn: { reverse_nested: {} } };
	}
	if (topHits) {
		// Each entry is a field the hit returns, so it takes the same engine path the query gives its field. With none
		// named, a top_hits would return the whole document, so under a prefix it returns the envelope and listed roots.
		const namedSource = (source?.value || []).map((path) =>
			applyNestingPrefix(path, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
		);

		innerAggs = {
			...innerAggs,
			[`${fieldName}.hits`]: {
				top_hits: {
					_source: topHitsSourceOf({
						names:
							namedSource.length > 0
								? namedSource
								: (restrictedSourceOf(nestingPrefix, rootFieldNames) ?? []),
						withheldSourceFields,
					}),
					size: size?.value,
				},
			},
		};
	}

	if (termFilter) {
		// The term filter is a client's filter, so it is checked as one, then prefixed like every other filter.
		const givenTerms = termFilter.__arguments?.[0]?.filter?.value;
		assertApplicableFilterIsSqon({ clientSideFilter: givenTerms, disableClientFilters });
		const rawTerms = givenTerms || [];
		assertListedRootFields({ sqon: rawTerms, nestingPrefix, unlistedRootFieldNames });

		innerAggs = {
			...innerAggs,
			term_filters: {
				filter: compileTermFilter({
					enableSets,
					legacyDateFieldNames,
					nestingPrefix,
					resolvedSets,
					rootFieldNames,
					setsIndex,
					sqon: rawTerms,
					unlistedRootFieldNames,
				}),
			},
		};
	}

	return {
		[fieldName]: {
			...(!isEmpty(innerAggs) ? { aggs: { ...innerAggs } } : {}),
			terms: { field: esFieldName, size: maxAggregations },
		},
		[`${fieldName}:missing`]: {
			...(isNested ? { aggs: { rn: { reverse_nested: {} } } } : {}),
			missing: { field: esFieldName },
		},
	};
};

const getPrecisionThreshold = (graphqlField) => {
	const args = get(graphqlField, [CARDINALITY, '__arguments', 0], {});
	return args?.precision_threshold?.value || CARDINALITY_DEFAULT_PRECISION_THRESHOLD;
};

const computeCardinalityAggregation = ({ esFieldName, fieldName, graphqlField }) => ({
	[`${fieldName}:${CARDINALITY}`]: {
		cardinality: {
			field: esFieldName,
			precision_threshold: getPrecisionThreshold(graphqlField),
		},
	},
});

/**
 * graphqlFields: output from `graphql-fields` (https://github.com/robrichard/graphql-fields)
 *
 * `fieldName` is the clean, Phase-1-shaped name every response key (bucket name, `:missing`
 * suffix, `.hits`) is built from, so the GraphQL layer always sees the same
 * names its schema was built with. `esFieldName` (defaults to `fieldName`) is the real ES field
 * path used inside the query clauses themselves; the two diverge only when the catalogue has a
 * `nestingPrefix` configured (see `middleware/utils/nestingPrefix.ts`). `legacyDateFieldNames` names
 * fields by their real ES paths, as `esFieldName` does.
 */
export default ({
	disableClientFilters = false,
	enableSets,
	esFieldName,
	fieldName,
	graphqlField = {},
	isNested = false,
	legacyDateFieldNames = [],
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
	setsIndex,
	resolvedSets,
	withheldSourceFields = [],
}) => {
	const resolvedEsFieldName = esFieldName ?? fieldName;
	const types = [BUCKETS, STATS, HISTOGRAM, RANGE, BUCKET_COUNT, CARDINALITY, TOPHITS].filter((t) => graphqlField[t]);

	return types.reduce((acc, type) => {
		if (type === BUCKETS || type === BUCKET_COUNT) {
			return Object.assign(
				acc,
				createTermAggregation({
					disableClientFilters,
					enableSets,
					esFieldName: resolvedEsFieldName,
					fieldName,
					graphqlField,
					isNested,
					legacyDateFieldNames,
					nestingPrefix,
					rootFieldNames,
					unlistedRootFieldNames,
					setsIndex,
					resolvedSets,
					withheldSourceFields,
				}),
			);
		} else if ([STATS, HISTOGRAM, RANGE].includes(type)) {
			return Object.assign(
				acc,
				createNumericAggregation({ type, esFieldName: resolvedEsFieldName, fieldName, graphqlField }),
			);
		} else if (type === CARDINALITY) {
			return Object.assign(
				acc,
				computeCardinalityAggregation({ esFieldName: resolvedEsFieldName, fieldName, graphqlField }),
			);
		} else {
			return acc;
		}
	}, {});
};
