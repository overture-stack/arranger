import type { IResolvers } from '@graphql-tools/utils';
import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import { configOptionalProperties, setsDefaults } from '@overture-stack/arranger-types/configs/constants';
import type { GraphQLResolveInfo } from 'graphql';
import getFields from 'graphql-fields';
import type Parallel from 'paralleljs';

import { evaluateFilterCallback } from '#accessControl/filterCallback.js';
import includeEverything from '#accessControl/includeEverything.js';
import createConnectionResolvers from '#mapping/createConnectionResolvers.js';
import getAggregationsResolver, { aggregationsToGraphql, bucketTermFiltersOf } from '#mapping/resolveAggregations.js';
import resolveHits from '#mapping/resolveHits.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { NESTING_ROOT_FIELD_NAMES, NESTING_UNLISTED_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';
import type { SchemaTypesDefinition } from '#schema/types.js';
import type { ArrangerBaseContext } from '#types.js';

import {
	isNestedSetPath,
	listedSizeOf,
	type ListedCount,
	type NarrowedSet,
	type NarrowingDetails,
	narrowSetForReader,
} from './narrowSet.js';
import { fetchSet, type SetFilterResolver, setFilterResolverFor } from './resolveSetFilters.js';
import { checkedSearchCap, type SearchLimit, searchLimitOf } from './searchLimiter.js';
import { PROVENANCE_FIELD, PROVENANCE_SEMANTICS_FIELD } from './setProvenance.js';
import {
	attributionOf,
	type GetRequesterFn,
	mayReadStoredFilterOf,
	refuseUnusableSetFields,
	requesterOf,
	type SetsScope,
	setsVisibleFilterFor,
	usableSetFieldsOf,
	withheldSetFieldsFor,
} from './setsAccess.js';

/** The most sets one page of the sets connection holds while their records are narrowed, so a page's checks stay bounded. */
export const SETS_PAGE_LIMIT = 20;

/**
 * The stored fields a set's narrowing and its creator check read, fetched whatever the client selected. A set's `ids`
 * are not among them: they are loaded only when the client selects them, and a check that needs them without that
 * fetches them by the set's id.
 */
const STORED_SET_FIELDS = ['attribution', 'path', 'size', 'sqon', 'type', 'userId'];

/** The stored fields no read of a set's document asks the engine for, whichever the client selected. */
const WITHHELD_SOURCE_FIELDS = [PROVENANCE_FIELD, PROVENANCE_SEMANTICS_FIELD];

type SetNode = Readonly<Record<string, unknown>>;

const isString = (value: unknown): value is string => typeof value === 'string';

/**
 * The sets connection's resolvers. A set's `userId`, `provenance` and `provenanceSemantics` are given to no reader, and
 * a field a reader may be given other than as stored is no filter or sort key, its aggregation answering nothing
 * (`withheldSetFieldsFor`); nor is a field the sets index stores and never indexes (`usableSetFieldsOf`).
 *
 * With `getRequester`, sets have owners, read from each set's `attribution`: a page lists a principal's own sets,
 * the sets with no owner and the sets the client names by id, and its aggregations count the same sets. Each is also
 * scoped to `setsScope`'s catalogue, so a set saved from another catalogue is listed to no one here. A principal's
 * set gives its stored filter to the principal that saved it alone. A suspended principal reads as an anonymous
 * request. Without it, every set is listed to everyone.
 *
 * Under a filter callback (`narrowed`), a set's ids and size are checked against the reader's filter on its
 * catalogue whenever selected, and narrowed where it holds records the reader may not see, and a page holds at
 * most `SETS_PAGE_LIMIT` sets. A set that is not a principal's own gives its stored filter only to a reader whose
 * filter reaches every record it lists. Each request's checks share one cap on concurrent searches per catalogue.
 *
 * @param details the router's filter callback and requester callback, whether set records are narrowed, its
 *   catalogue types, the sets type, and the cap on concurrent searches a request runs per catalogue.
 * @throws {Error} when the cap is not a positive integer.
 */
export const createScopedSetsResolvers = <Context extends ArrangerBaseContext>({
	catalogueTypes,
	enableAdmin,
	getRequester,
	getServerSideFilter,
	maxConcurrentSearches = setsDefaults.MAX_CONCURRENT_SEARCHES,
	narrowed,
	Parallel: ParallelRunner,
	setsScope,
	setsType,
}: {
	catalogueTypes: SchemaTypesDefinition[];
	enableAdmin: boolean;
	getRequester: GetRequesterFn<Context> | undefined;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	/** The most searches one request runs at once against one catalogue's saved sets; a positive integer. */
	maxConcurrentSearches?: number;
	narrowed: boolean;
	Parallel: typeof Parallel;
	/** The catalogue this router serves, which its sets are scoped to under `getRequester`. */
	setsScope: SetsScope | undefined;
	setsType: SchemaTypesDefinition;
}): IResolvers<any, Context> => {
	const cap = checkedSearchCap(maxConcurrentSearches);
	const connection = createConnectionResolvers<Context>({
		createStateResolvers: false,
		enableAdmin,
		getServerSideFilter,
		Parallel: ParallelRunner,
		type: setsType,
	});

	// The sets a request is listed: with owners, by each set's attribution, and those it names; without, every set.
	const listingFilterOf = (context: Context, clientFilter: unknown): GetServerSideFilterFn<Context> => {
		if (!getRequester) {
			return includeEverything;
		}

		// Failing closed: without a scope, a principal would be listed sets from any catalogue.
		if (!setsScope) {
			throw new Error(
				'Saved sets are listed under getRequester, but no catalogue scope was given to scope them by.',
			);
		}

		const scope = setsScope;

		return () => setsVisibleFilterFor({ clientFilter, requester: requesterOf({ context, getRequester }), scope });
	};

	const withheld = withheldSetFieldsFor({ narrowed, owned: getRequester !== undefined });
	const usable = usableSetFieldsOf({ mapping: setsType.mapping ?? {}, withheld });

	// A set's filter, first gate: with owners, by its attribution; without, to everyone. The reach gate follows in `sqon`.
	const mayReadFilterOf = (node: SetNode, context: Context): boolean =>
		getRequester ? mayReadStoredFilterOf({ node, requester: requesterOf({ context, getRequester }) }) : true;

	const pageSizeOf = (first: unknown): number => {
		const asked = typeof first === 'number' ? first : 10;

		return narrowed ? Math.min(asked, SETS_PAGE_LIMIT) : asked;
	};

	const catalogueTypeOf = (node: SetNode): SchemaTypesDefinition | undefined =>
		catalogueTypes.find((type) => type.name === node.type);

	// One request's resolver per catalogue, so every set narrowed in a request shares each saved set's fetch.
	const resolversByRequest = new WeakMap<object, Map<string, SetFilterResolver>>();
	const resolverFor = (context: Context, catalogueType: SchemaTypesDefinition): SetFilterResolver => {
		const byCatalogue = resolversByRequest.get(context) ?? new Map<string, SetFilterResolver>();
		resolversByRequest.set(context, byCatalogue);

		const known = byCatalogue.get(catalogueType.name);

		if (known) {
			return known;
		}

		const resolver = setFilterResolverFor({
			context,
			enableSets: catalogueType.enableSets,
			esClient: context.esClient,
			getRequester,
			setsIndex: catalogueType.setsIndex,
			setsScope: catalogueType.setsScope,
		});
		byCatalogue.set(catalogueType.name, resolver);

		return resolver;
	};

	// One request's cap per catalogue, shared by every search its saved sets' checks run.
	const limitsByRequest = new WeakMap<object, Map<string, SearchLimit>>();
	const searchLimitFor = (context: Context, catalogueType: SchemaTypesDefinition): SearchLimit => {
		const byCatalogue = limitsByRequest.get(context) ?? new Map<string, SearchLimit>();
		limitsByRequest.set(context, byCatalogue);

		const known = byCatalogue.get(catalogueType.name);

		if (known) {
			return known;
		}

		const limit = searchLimitOf(cap);
		byCatalogue.set(catalogueType.name, limit);

		return limit;
	};

	const detailsOf = async (catalogueType: SchemaTypesDefinition, context: Context): Promise<NarrowingDetails> => {
		const serverSideFilter = evaluateFilterCallback({ context, getServerSideFilter, readPath: 'sets' });
		// The saved sets the server-side filter names are resolved as every other read resolves them.
		const resolvedSets = await resolverFor(context, catalogueType)(serverSideFilter);

		return {
			catalogue: catalogueType.label ?? catalogueType.name,
			enableSets: catalogueType.enableSets,
			esClient: context.esClient,
			index: catalogueType.index,
			legacyDateFieldNames: catalogueType.legacyDateFieldNames ?? [],
			nestedFieldNames: catalogueType.nested_fieldNames ?? [],
			nestingPrefix: catalogueType.config?.[configOptionalProperties.NESTING_PREFIX],
			resolvedSets,
			rootFieldNames: catalogueType.config?.[NESTING_ROOT_FIELD_NAMES],
			searchLimit: searchLimitFor(context, catalogueType),
			serverSideFilter,
			setsIndex: catalogueType.setsIndex,
			unlistedRootFieldNames: catalogueType.config?.[NESTING_UNLISTED_ROOT_FIELD_NAMES],
		};
	};

	// One check per set per request, however many of its fields are selected.
	const checks = new WeakMap<SetNode, Promise<NarrowedSet | null>>();
	const checkOf = (node: SetNode, context: Context): Promise<NarrowedSet | null> => {
		const known = checks.get(node);

		if (known) {
			return known;
		}

		const check = (async (): Promise<NarrowedSet | null> => {
			const catalogueType = catalogueTypeOf(node);
			const { id, path, size } = node;

			if (!catalogueType || !isString(path)) {
				return null;
			}

			// Without the client's selection, the ids are fetched by the set's own id from the sets index.
			const storedIds = Array.isArray(node.ids)
				? node.ids
				: isString(id) && catalogueType.setsIndex
					? (await fetchSet({ esClient: context.esClient, setId: id, setsIndex: catalogueType.setsIndex }))
							?.ids
					: undefined;

			if (!Array.isArray(storedIds)) {
				return null;
			}

			return narrowSetForReader({
				...(await detailsOf(catalogueType, context)),
				set: {
					ids: storedIds.filter(isString),
					path,
					size: typeof size === 'number' ? size : storedIds.length,
				},
			});
		})();

		checks.set(node, check);

		return check;
	};

	// One size and whole per set per request: by one lookup where the set allows it, else by its check.
	const counts = new WeakMap<SetNode, Promise<ListedCount | null>>();
	const countOf = (node: SetNode, context: Context): Promise<ListedCount | null> => {
		const known = counts.get(node);

		if (known) {
			return known;
		}

		const count = (async (): Promise<ListedCount | null> => {
			const catalogueType = catalogueTypeOf(node);
			const { id, path, size } = node;

			// A set inside a nested field is checked by no one, so its ids are not fetched to say so.
			if (catalogueType && isString(path) && isNestedSetPath(path, catalogueType.nested_fieldNames ?? [])) {
				return null;
			}

			// A node carrying its ids is checked from them, so its size and its ids share one check, with no lookup.
			if (
				!Array.isArray(node.ids) &&
				catalogueType &&
				isString(id) &&
				isString(path) &&
				typeof size === 'number'
			) {
				const listed = await listedSizeOf({
					...(await detailsOf(catalogueType, context)),
					set: { id, path, size },
				});

				if (listed) {
					return listed;
				}
			}

			const check = await checkOf(node, context);

			return check ? { size: check.size, whole: check.whole } : null;
		})();

		counts.set(node, count);

		return count;
	};

	const sets = connection[setsType.name] as Record<string, unknown>;

	return {
		[setsType.name]: {
			...sets,
			aggregations: async (root: unknown, args: Record<string, unknown>, context: Context, info: unknown) => {
				refuseUnusableSetFields({ filters: args.filters, sort: undefined, usable });
				const requested: Record<string, any> = getFields(
					info as GraphQLResolveInfo,
					{},
					{ processArguments: true },
				);

				// A top hit is a set's stored document, given whole past every field its node resolvers withhold or narrow.
				if (Object.values(requested).some((graphqlField) => graphqlField?.buckets?.top_hits)) {
					throw new InvalidFilterError(
						"A sets aggregation gives no top_hits; read a set's fields through the sets connection's hits.",
					);
				}

				// A bucket's filter_by_term filters the connection too, so it is held to the same fields.
				bucketTermFiltersOf(requested, context.disableClientFilters).forEach((termFilter) =>
					refuseUnusableSetFields({ filters: termFilter, sort: undefined, usable }),
				);

				return aggregationsToGraphql(
					await getAggregationsResolver<Context>({
						getServerSideFilter: listingFilterOf(context, args.filters),
						type: setsType,
						withheldFieldNames: withheld,
						withheldSourceFields: WITHHELD_SOURCE_FIELDS,
					})(root as never, args as never, context, info as never),
				);
			},
			hits: (root: unknown, args: Record<string, unknown>, context: Context, info: unknown) => {
				refuseUnusableSetFields({ filters: args.filters, sort: args.sort, usable });

				return resolveHits({
					getServerSideFilter: listingFilterOf(context, args.filters),
					Parallel: ParallelRunner,
					requiredSourceFields: STORED_SET_FIELDS,
					type: setsType,
					withheldSourceFields: WITHHELD_SOURCE_FIELDS,
				})(root, { ...args, first: pageSizeOf(args.first) }, context, info);
			},
		},
		[`${setsType.name}Node`]: {
			ids: async (node: SetNode, _args: unknown, context: Context) =>
				narrowed ? ((await checkOf(node, context))?.ids ?? null) : node.ids,
			// A set's provenance is given to no reader, as stored or otherwise, nor are its semantics.
			provenance: () => null,
			provenanceSemantics: () => null,
			size: async (node: SetNode, _args: unknown, context: Context) =>
				narrowed ? ((await countOf(node, context))?.size ?? null) : node.size,
			sqon: async (node: SetNode, _args: unknown, context: Context) => {
				if (!mayReadFilterOf(node, context)) {
					return null;
				}

				// A set a principal saved gives its filter to that principal alone; any other set's filter needs a reader
				// who reaches every record it lists. With no requester there is no principal to give it to, so a
				// principal-attributed set takes the reach gate like any other.
				if (!narrowed || (getRequester !== undefined && attributionOf(node) === 'principal')) {
					return node.sqon;
				}

				return (await countOf(node, context))?.whole === true ? node.sqon : null;
			},
			// A set's userId is read only by the listing filter that finds a principal's own sets.
			userId: () => null,
		},
	};
};
