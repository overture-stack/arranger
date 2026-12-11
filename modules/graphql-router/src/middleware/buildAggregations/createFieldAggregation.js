import { get, isEmpty } from 'lodash-es';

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
	termFilters,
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
		const rawTerms = termFilter.__arguments?.[0]?.filter?.value || [];
		assertListedRootFields({ sqon: rawTerms, nestingPrefix, unlistedRootFieldNames });
		const terms = rawTerms.op
			? applyNestingPrefixToSqon(rawTerms, nestingPrefix, rootFieldNames, unlistedRootFieldNames)
			: rawTerms;

		const aggsFilters = terms?.content?.map((sqonFilter) =>
			opSwitch({
				enableSets,
				filter: normalizeFilters(sqonFilter),
				legacyDateFieldNames,
				nestedFieldNames: [],
				setsIndex,
				resolvedSets,
			}),
		);

		innerAggs = {
			...innerAggs,
			...(terms
				? {
						term_filters: {
							filter: {
								bool: {
									must: aggsFilters,
								},
							},
						},
					}
				: {}),
		};
	}

	const aggs = {
		[fieldName]: {
			...(!isEmpty(innerAggs) ? { aggs: { ...innerAggs } } : {}),
			terms: { field: esFieldName, size: maxAggregations },
		},
		[`${fieldName}:missing`]: {
			...(isNested ? { aggs: { rn: { reverse_nested: {} } } } : {}),
			missing: { field: esFieldName },
		},
	};

	return isNested && termFilters.length > 0
		? {
				[`${fieldName}:nested_filtered`]: {
					filter: {
						bool: {
							must: termFilters,
						},
					},
					aggs: aggs,
				},
			}
		: aggs;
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
 * `fieldName` is the clean, Phase-1-shaped name every response key (bucket name, `:missing`/
 * `:nested_filtered` suffix, `.hits`) is built from, so the GraphQL layer always sees the same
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
	termFilters = [],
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
					termFilters,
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
