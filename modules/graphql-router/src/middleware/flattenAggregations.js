import { get } from 'lodash-es';

import { HISTOGRAM, STATS, MISSING, CARDINALITY, RANGE } from './constants.js';
import { unwrapSource } from './utils/nestingPrefix.js';

function flattenAggregations({
	aggregations,
	includeMissing = true,
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
}) {
	return Object.entries(aggregations).reduce((prunedAggs, [key, value]) => {
		const [field, aggregationType = null] = key.split(':');

		if (aggregationType === 'missing') {
			return prunedAggs;
		} else if ([STATS, HISTOGRAM, RANGE].includes(aggregationType)) {
			return {
				...prunedAggs,
				[field]: { ...prunedAggs[field], [aggregationType]: value },
			};
		} else if (CARDINALITY === aggregationType) {
			return {
				...prunedAggs,
				[field]: { ...prunedAggs[field], [aggregationType]: value.value },
			};
		} else if (Array.isArray(value.buckets)) {
			const missing = get(aggregations, [`${field}:missing`]);
			const buckets = [
				...value.buckets,
				...(includeMissing && missing && missing.doc_count > 0 ? [{ ...missing, key: MISSING }] : []),
			];
			const bucket_count = buckets?.length ?? 0;

			return {
				...prunedAggs,
				[field]: {
					bucket_count,
					buckets: buckets
						// The raw top_hits response and term_filters are replaced by their cleaned forms below, so they are dropped.
						.map(({ rn, [`${field}.hits`]: rawTopHits, term_filters: rawTermFilters, ...bucket }) => ({
							...bucket,
							doc_count: rn ? rn.doc_count : bucket.doc_count,
							...(rawTopHits
								? {
										top_hits: unwrapSource(rawTopHits?.hits?.hits[0]?._source, nestingPrefix, rootFieldNames, unlistedRootFieldNames) || {},
									}
								: {}),
							...(rawTermFilters
								? {
										filter_by_term: rawTermFilters,
									}
								: {}),
						}))
						.filter((b) => b.doc_count),
				},
			};
		} else {
			return {
				...prunedAggs,
				...flattenAggregations({ aggregations: value, includeMissing, nestingPrefix, rootFieldNames, unlistedRootFieldNames }),
			};
		}
	}, {});
}

export default flattenAggregations;
