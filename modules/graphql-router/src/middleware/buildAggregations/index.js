import { readSqon } from '@overture-stack/sqon';

import { AccessControlError } from '#accessControl/AccessControlError.js';
import { assertApplicableFilterIsSqon } from '#mapping/utils/assertFilterIsSqon.js';
import { applicableClientFilter } from '#mapping/utils/compileFilter.js';
import { opSwitch } from '#middleware/buildQuery/index.js';
import normalizeFilters from '#middleware/buildQuery/normalizeFilters.js';
import { AGGS_WRAPPER_FILTERED, AGGS_WRAPPER_GLOBAL, AGGS_WRAPPER_NESTED, ES_BOOL } from '#middleware/constants.js';
import {
	applyNestingPrefix,
	applyNestingPrefixToFieldNames,
	applyNestingPrefixToSqon,
} from '#middleware/utils/nestingPrefix.js';

import createFieldAggregation from './createFieldAggregation.js';
import { filterAtLevel, withoutConjunctsOn } from './facetFilters.js';

const ACCESS_QUERY_REQUIRED =
	'Facets need the compiled server-side filter: a facet counted apart from the search query would otherwise ' +
	'count every document. A catalogue without access control passes the compiled includeEverything filter.';

/**
 * Returns `serverSideQuery` when it is a compiled query restricting something, and refuses it otherwise.
 *
 * @param {object} [serverSideQuery] the server-side filter, compiled alone.
 * @returns {object} the same query.
 * @throws {AccessControlError} when it is absent or empty.
 */
const requireAccessQuery = (serverSideQuery) => {
	if (serverSideQuery && typeof serverSideQuery === 'object' && Object.keys(serverSideQuery).length > 0) {
		return serverSideQuery;
	}

	throw new AccessControlError(ACCESS_QUERY_REQUIRED);
};

/**
 * The access-control query whole, beside the caller's query less the aggregated field's conjuncts, for a facet counted
 * apart from the search query. Only the caller's filter loses anything: the access filter is never read or rewritten
 * here, so it restricts the facet exactly as it restricts hits.
 *
 * @param {object} args
 * @param {object | null} [args.cleanedQuery] the caller's remaining filter, compiled; absent or empty when none is left.
 * @param {object} args.serverSideQuery the access-control filter, compiled alone.
 * @returns {object} the facet's filter.
 * @throws {AccessControlError} when `serverSideQuery` is absent or empty.
 */
export function composeWithServerFilter({ cleanedQuery, serverSideQuery }) {
	const accessQuery = requireAccessQuery(serverSideQuery);

	return cleanedQuery && Object.keys(cleanedQuery).length > 0
		? { [ES_BOOL]: { must: [cleanedQuery, accessQuery] } }
		: accessQuery;
}

function getNestedPathsInField({ fieldName = '', nestedFieldNames = [] }) {
	return fieldName
		.split('.')
		.map((s, i, arr) => arr.slice(0, i + 1).join('.'))
		.filter((p) => nestedFieldNames.includes(p));
}

/**
 * The client's filter as facets read it: checked against SQON's schema as sent, then prefixed and normalized as the
 * search query compiles it, and read. `null` where no client filter applies: client filters disabled, or `null`, an
 * absent filter or `{}`.
 *
 * @throws {InvalidFilterError} when SQON's schema refuses the filter as sent.
 */
const readClientFilter = ({ disableClientFilters, nestingPrefix, rootFieldNames, sqon, unlistedRootFieldNames }) => {
	assertApplicableFilterIsSqon({ clientSideFilter: sqon, disableClientFilters });
	const clientFilter = applicableClientFilter({ clientSideFilter: sqon, disableClientFilters });

	return clientFilter === undefined
		? null
		: readSqon(
				normalizeFilters(
					applyNestingPrefixToSqon(clientFilter, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
				),
			);
};

/**
 * graphqlFields: output from `graphql-fields` (https://github.com/robrichard/graphql-fields)
 *
 * Builds every requested facet from the client's filter, read node by node. A facet that does not filter itself drops
 * the root conjuncts naming only its own field (see `withoutConjunctsOn`); when it drops any, it is counted apart from
 * the search query, under its remaining filter beside the access-control query whole. Each nested level the facet's
 * field lies under is filtered by what the remaining filter means for one item there (see `filterAtLevel`), under the
 * key `<path>:filtered`. The access-control query is never read or rewritten here; it is composed whole.
 *
 * `nestingPrefix` (see `middleware/utils/nestingPrefix.ts`) only ever affects the real engine field paths and the
 * filter's field names; every response key (bucket names, the `:missing` suffix) stays built from the clean
 * `fieldName`, so `flattenAggregations` and the GraphQL layer above it need no awareness of the prefix at all.
 * `legacyDateFieldNames` and `nestedFieldNames` are passed unprefixed, as they are to `buildQuery`.
 *
 * @param {object} args
 * @param {boolean} args.aggregationsFilterThemselves Whether a facet's own field filters it.
 * @param {boolean} [args.disableClientFilters] Whether the deployment ignores callers' filters.
 * @param {boolean} [args.enableSets] Whether saved sets are enabled; a saved-set filter is refused when they are not.
 * @param {object} args.graphqlFields The requested aggregations, as `graphql-fields` reads them.
 * @param {string[]} [args.legacyDateFieldNames] Date fields whose format holds the legacy pattern.
 * @param {string[]} [args.nestedFieldNames] Paths mapped as `nested`.
 * @param {string} [args.nestingPrefix] Prefix applied to field names before compilation.
 * @param {Record<string, string>} [args.rawPathsByGraphqlFlatName] Each flattened GraphQL name's ES path.
 * @param {import('#sets/resolveSetFilters.js').SetsSource} [args.resolvedSets] The saved sets the request resolved
 *   under `getRequester`, or `ENGINE_SET_LOOKUP` without it, which every compiled filter here reads a `set_id:` value
 *   from.
 * @param {string[]} [args.rootFieldNames] Names exposed as `_name` beside the envelope, resolved without the prefix.
 * @param {object} args.serverSideQuery The access-control filter, compiled alone; a catalogue without access control
 *   passes the compiled `includeEverything` filter.
 * @param {string} [args.setsIndex] The catalogue's own sets index.
 * @param {object | null} [args.sqon] The caller's filter, as a SQON.
 * @param {string[]} [args.unlistedRootFieldNames] Top-level names beside the envelope that are not exposed; resolving one throws.
 * @param {readonly string[]} [args.withheldSourceFields] Stored fields no top hits returns.
 * @returns {object} The aggregations, keyed by name.
 * @throws {AccessControlError} when `serverSideQuery` is absent or empty.
 * @throws {InvalidFilterError} when SQON's schema refuses the caller's filter.
 */
const buildAggregations = ({
	aggregationsFilterThemselves,
	disableClientFilters = false,
	enableSets,
	graphqlFields,
	legacyDateFieldNames: rawLegacyDateFieldNames = [],
	nestedFieldNames: rawNestedFieldNames,
	nestingPrefix,
	rawPathsByGraphqlFlatName = {},
	resolvedSets,
	rootFieldNames,
	serverSideQuery,
	setsIndex,
	sqon,
	unlistedRootFieldNames,
	withheldSourceFields = [],
}) => {
	requireAccessQuery(serverSideQuery);

	const legacyDateFieldNames =
		applyNestingPrefixToFieldNames(
			rawLegacyDateFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
		) ?? rawLegacyDateFieldNames;
	const nestedFieldNames =
		applyNestingPrefixToFieldNames(rawNestedFieldNames, nestingPrefix, rootFieldNames, unlistedRootFieldNames) ??
		rawNestedFieldNames ??
		[];
	const clientReading = readClientFilter({
		disableClientFilters,
		nestingPrefix,
		rootFieldNames,
		sqon,
		unlistedRootFieldNames,
	});
	const compile = (filter, nestedPathsInScope) =>
		opSwitch({
			enableSets,
			filter,
			legacyDateFieldNames,
			nestedFieldNames: nestedPathsInScope,
			resolvedSets,
			setsIndex,
		});

	return Object.entries(graphqlFields).reduce((aggregations, [fieldKey, graphqlField]) => {
		const fieldName = fieldKey.replace(/__/g, '.');
		// `fieldName` stays the response key; only the ES path is translated back. Undoing `__`
		// recovers nesting but not sanitized characters, so `qc_metrics__batch_id` would reach
		// Elasticsearch as `qc_metrics.batch_id` and match nothing.
		const rawFieldPath = rawPathsByGraphqlFlatName[fieldKey] ?? fieldName;
		const esFieldName = applyNestingPrefix(rawFieldPath, nestingPrefix, rootFieldNames, unlistedRootFieldNames);
		const nestedPaths = getNestedPathsInField({ fieldName: esFieldName, nestedFieldNames });
		const lift =
			!aggregationsFilterThemselves && clientReading ? withoutConjunctsOn(clientReading, esFieldName) : null;
		const isCountedApart = lift !== null && lift.droppedCount > 0;
		// The item levels lift exactly the conjuncts the document level lifts.
		const levelReading = isCountedApart ? lift.remaining && readSqon(lift.remaining) : clientReading;

		const fieldAggregation = createFieldAggregation({
			disableClientFilters,
			enableSets,
			esFieldName,
			fieldName,
			graphqlField,
			isNested: nestedPaths.length > 0,
			legacyDateFieldNames,
			nestingPrefix,
			rootFieldNames,
			resolvedSets,
			setsIndex,
			unlistedRootFieldNames,
			withheldSourceFields,
		});

		const aggregation = nestedPaths.reduceRight((inner, path) => {
			const levelFilter = levelReading ? filterAtLevel(levelReading, path) : null;
			const pathsBelow = nestedFieldNames.filter((nestedPath) => nestedPath.startsWith(`${path}.`));

			return {
				[`${fieldName}:${AGGS_WRAPPER_NESTED}`]: {
					aggs: levelFilter
						? {
								[`${path}:${AGGS_WRAPPER_FILTERED}`]: {
									aggs: inner,
									filter: compile(levelFilter, pathsBelow),
								},
							}
						: inner,
					nested: { path },
				},
			};
		}, fieldAggregation);

		return {
			...aggregations,
			...(isCountedApart
				? {
						// A `global` aggregation ignores the search query, so everything that must still constrain
						// this facet is restated here, the access-control query included.
						[`${fieldName}:${AGGS_WRAPPER_GLOBAL}`]: {
							aggs: {
								[`${fieldName}:${AGGS_WRAPPER_FILTERED}`]: {
									aggs: aggregation,
									filter: composeWithServerFilter({
										cleanedQuery: lift.remaining && compile(lift.remaining, nestedFieldNames),
										serverSideQuery,
									}),
								},
							},
							global: {},
						},
					}
				: aggregation),
		};
	}, {});
};

export default buildAggregations;
