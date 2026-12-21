import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import { configOptionalProperties } from '@overture-stack/arranger-types/configs/constants';
import { sanitizeGraphqlFlatName } from '@overture-stack/arranger-types/tools';
import getFields from 'graphql-fields';

import { AccessControlError } from '#accessControl/AccessControlError.js';
import { evaluateFilterCallback } from '#accessControl/filterCallback.js';
import { serverSideFilterFor } from '#accessControl/networkServerSideFilter.js';
import { buildAggregations, buildQuery, flattenAggregations } from '#middleware/index.js';
import {
	assertListedRootFields,
	NESTING_ROOT_FIELD_NAMES,
	NESTING_UNLISTED_ROOT_FIELD_NAMES,
} from '#middleware/utils/nestingPrefix.js';
import type { SchemaTypesDefinition } from '#schema/types.js';
import { mergeResolvedSets, setFilterResolverFor } from '#sets/resolveSetFilters.js';
import type { GetRequesterFn } from '#sets/setsAccess.js';
import type { ArrangerBaseContext, Resolver, Root } from '#types.js';

import { assertApplicableFilterIsSqon } from './utils/assertFilterIsSqon.js';
import compileFilter from './utils/compileFilter.js';
import { catalogueSearch } from './utils/esSearch.js';

export type Bucket = {
	doc_count: number;
	key: string;
};

export type CommonAggregationProperties = {
	bucket_count: number;
	buckets: Bucket[];
};

// the GQL Aggregations type
export type Aggregations = CommonAggregationProperties;

type Stats = {
	max: number;
	min: number;
	count: number;
	avg: number;
	sum: number;
};

// the GQL NumericAggregations type
export type NumericAggregations = { stats: Stats } & CommonAggregationProperties;

// "Aggregations" plural is already a name for a field type that has aggregations
export type AllAggregations = Aggregations | NumericAggregations;
export type AllAggregationsMap = Record<string, Aggregations | NumericAggregations>;

export type AggregationsResolver<Context extends ArrangerBaseContext> = Resolver<
	Root,
	AggregationsQueryVariables,
	Promise<AllAggregationsMap>,
	Context
>;

export type AggregationsQueryVariables = {
	filters: any;
	aggregations_filter_themselves: boolean;
	include_missing: boolean;
};

/** Renames one Aggregation Map key from its raw ES field path to its GraphQL-safe name (see `sanitizeGraphqlFlatName`), e.g. `donor.age` becomes `donor__age`. */
const toGraphqlField = (acc: AllAggregationsMap, [a, b]: [string, CommonAggregationProperties]) => ({
	...acc,
	[sanitizeGraphqlFlatName(a)]: b,
});

/**
 * Update the AllAggregationsMap to make field names safe for use with GraphQL. All values are
 * unchanged; every property key is renamed to its GraphQL-safe name via `sanitizeGraphqlFlatName`,
 * the same rule the schema itself was built with, so a query's aggregation keys always match.
 */
export const aggregationsToGraphql = (aggregations: AllAggregationsMap): AllAggregationsMap => {
	return Object.entries(aggregations).reduce<AllAggregationsMap>(toGraphqlField, {});
};

/**
 * The filter each requested bucket's `filter_by_term` is given, absent where a field asks for none, each checked
 * against SQON's schema as the bucket's own compilation checks it, so the saved sets they name are resolved with the
 * request's other filters. None where callers' filters are disabled, since no term filter is compiled then.
 *
 * @param graphqlFields - The requested aggregations, as `graphql-fields` reads them.
 * @param disableClientFilters - Whether the deployment ignores callers' filters.
 * @throws {InvalidFilterError} when SQON's schema refuses a term filter.
 */
export const bucketTermFiltersOf = (graphqlFields: Record<string, any>, disableClientFilters?: boolean): unknown[] =>
	disableClientFilters
		? []
		: Object.values(graphqlFields).map((graphqlField) => {
				const termFilter = graphqlField?.buckets?.filter_by_term?.__arguments?.[0]?.filter?.value;
				assertApplicableFilterIsSqon({ clientSideFilter: termFilter, disableClientFilters });

				return termFilter;
			});

const getAggregationsResolver = <Context extends ArrangerBaseContext>({
	getRequester,
	type,
	getServerSideFilter,
	withheldFieldNames = [],
	withheldSourceFields = [],
}: {
	/** Who made a request, given with saved sets that have owners: see `GetRequesterFn`. */
	getRequester?: GetRequesterFn<Context>;
	type: SchemaTypesDefinition;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	/** Fields never aggregated, whatever the client selects, so each resolves to null. */
	withheldFieldNames?: readonly string[];
	/** Stored fields no top hit of an aggregation returns, whatever the client names. */
	withheldSourceFields?: readonly string[];
}) => {
	const resolver: AggregationsResolver<Context> = async (root, args, context, graphqlResolveInfo) => {
		const { filters, aggregations_filter_themselves, include_missing = true } = args;
		const legacyDateFieldNames = type.legacyDateFieldNames;
		const nestedFieldNames = type.nested_fieldNames;
		const nestingPrefix = type.config?.[configOptionalProperties.NESTING_PREFIX];
		const rootFieldNames = type.config?.[NESTING_ROOT_FIELD_NAMES];
		const unlistedRootFieldNames = type.config?.[NESTING_UNLISTED_ROOT_FIELD_NAMES];

		const { esClient } = context;

		// One value for every use below, so the search query, a facet's restated constraints and the engine's refusal
		// handling all apply network search's filter where it is handed one.
		const serverSideFilter = serverSideFilterFor({
			args,
			serverSideFilter: evaluateFilterCallback({ context, getServerSideFilter, readPath: 'aggregations' }),
		});

		// The client's own filter is checked before it is merged or resolved (see assertListedRootFields).
		assertApplicableFilterIsSqon({ clientSideFilter: filters, disableClientFilters: context.disableClientFilters });
		assertListedRootFields({ nestingPrefix, sqon: filters, unlistedRootFieldNames });

		/**
		 * TODO: getFields does not support aliased fields, so we are unable to
		 * serve multiple aggregations of the same type for a given field.
		 * Library issue: https://github.com/robrichard/graphql-fields/issues/18
		 */
		const graphqlFields = Object.fromEntries(
			Object.entries(getFields(graphqlResolveInfo, {}, { processArguments: true })).filter(
				([fieldName]) => !withheldFieldNames.includes(fieldName),
			),
		);

		// The saved sets every filter here names, both halves and each bucket's term filter, are resolved once, and every
		// compiled part reads that one map, so each facet checks the same sets as the search, each fetched once per request.
		const resolveSets = setFilterResolverFor({
			context,
			enableSets: type.enableSets,
			esClient,
			getRequester,
			setsIndex: type.setsIndex,
			setsScope: type.setsScope,
		});
		const resolvedSets = mergeResolvedSets(
			await resolveSets(filters),
			await resolveSets(serverSideFilter),
			...(await Promise.all(bucketTermFiltersOf(graphqlFields, context.disableClientFilters).map(resolveSets))),
		);

		const query = buildQuery({
			caller: 'resolveAggregations',
			enableSets: type.enableSets,
			legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			filters: compileFilter({
				clientSideFilter: filters,
				disableClientFilters: context.disableClientFilters,
				serverSideFilter,
			}),
			resolvedSets,
			setsIndex: type.setsIndex,
		});

		// The search query holds the access-control filter under `and`, so one compiled to nothing would count every
		// document: it is refused rather than sent.
		if (Object.keys(query ?? {}).length === 0) {
			throw new AccessControlError(
				'The aggregations search query must hold the server-side filter, but it compiled to no query.',
			);
		}

		/**
		 * The access-control filter compiled alone, kept apart from `query`, because a facet counted in an ES `global`
		 * aggregation ignores the search query and restates it whole beside the client's filter less the facet's field.
		 */
		const serverSideQuery = buildQuery({
			caller: 'resolveAggregations',
			enableSets: type.enableSets,
			legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			filters: serverSideFilter,
			resolvedSets,
			setsIndex: type.setsIndex,
		});

		const aggs = buildAggregations({
			disableClientFilters: context.disableClientFilters,
			enableSets: type.enableSets,
			resolvedSets,
			serverSideQuery,
			setsIndex: type.setsIndex,
			sqon: filters,
			graphqlFields,
			legacyDateFieldNames,
			nestedFieldNames,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
			// Recovering the ES path from a flattened aggregation name takes the registry, not a
			// string transform.
			rawPathsByGraphqlFlatName: type.graphqlNameRegistry?.rawPathsByGraphqlFlatName,
			aggregationsFilterThemselves: aggregations_filter_themselves,
			withheldSourceFields,
		});

		const body = { aggs, query };

		const response = await catalogueSearch({
			catalogue: type.label ?? type.name,
			esClient,
			readPath: 'aggregations',
			serverSideFilter,
		})({
			index: type.index,
			size: 0,
			_source: false,
			body,
		});

		const aggregations = flattenAggregations({
			aggregations: response?.body?.aggregations,
			includeMissing: include_missing,
			nestingPrefix,
			rootFieldNames,
			unlistedRootFieldNames,
		});

		return aggregations;
	};

	return resolver;
};

export default getAggregationsResolver;
