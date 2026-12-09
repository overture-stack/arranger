import type { SqonNode } from '@overture-stack/sqon';

import { isIncludeEverythingFilter } from '#accessControl/includeEverything.js';
import compileFilter from '#mapping/utils/compileFilter.js';
import { catalogueSearch } from '#mapping/utils/esSearch.js';
import { buildQuery } from '#middleware/index.js';
import type { SearchClient, SearchClientSearchBody } from '#searchClient/types.js';
import type { ResolvedSets } from '#sets/resolveSetFilters.js';
import { chunksOf, type RootFieldNames, setValuesFieldOf } from '#sets/setValues.js';

import type { SearchLimit } from './searchLimiter.js';

/**
 * How many of a set's ids one search names: below the engine's default `index.max_terms_count` of 65,536, and no
 * more than its default `index.max_result_window` of 10,000, so one search fetches every record a chunk holds.
 */
export const SET_CHECK_CHUNK_SIZE = 10_000;

/**
 * The most ids a set may hold and still be counted by one terms lookup, the engine's default `index.max_terms_count`.
 */
export const LOOKUP_LIMIT = 65_536;

/** A saved set's contents, as the sets index stores them. */
export type StoredSet = Readonly<{ ids: readonly string[]; path: string; size: number }>;

/** A listed saved set, identified by its document id in the sets index, which its ids are read from by lookup. */
export type ListedSet = Readonly<{ id: string; path: string; size: number }>;

/** What a saved set is served as to one reader: its ids and size, and whether every record it lists is the reader's. */
export type NarrowedSet = Readonly<{ ids: string[]; size: number; whole: boolean }>;

/** The size and whole of a listed set, read without its ids. */
export type ListedCount = Readonly<{ size: number; whole: boolean }>;

/** What a check needs of the catalogue and the reader, beside the set it checks. */
export type NarrowingDetails = {
	catalogue: string;
	chunkSize?: number;
	enableSets?: boolean;
	esClient: SearchClient;
	index: string;
	legacyDateFieldNames: string[];
	nestedFieldNames: string[];
	nestingPrefix: string | undefined;
	/** The saved sets the server-side filter names, resolved under `getRequester`; see `setFilterResolverFor`. */
	resolvedSets?: ResolvedSets;
	/** The cap on the searches this check runs at once, shared by every check of one request and catalogue. */
	searchLimit?: SearchLimit;
	serverSideFilter: SqonNode;
	setsIndex: string | undefined;
} & RootFieldNames;

type ExactAnswer = Readonly<{
	aggregations: SearchClientSearchBody['aggregations'];
	hits: { _id: string; _source?: unknown }[];
	total: number;
}>;

const unlimited: SearchLimit = (search) => search();

/** What a search answered, where the engine answered from every shard in time and counted exactly, and a rejection otherwise. */
export const exactAnswerOf = (body: SearchClientSearchBody, catalogue: string): ExactAnswer => {
	const total = body.hits?.total;
	const exactTotal = typeof total === 'number' ? total : total?.relation === 'eq' ? total.value : undefined;

	if (body._shards.failed === 0 && body.timed_out === false && typeof exactTotal === 'number') {
		return { aggregations: body.aggregations, hits: body.hits?.hits ?? [], total: exactTotal };
	}

	throw new Error(`The search engine could not count a saved set's records in catalogue "${catalogue}" exactly.`, {
		cause: { _shards: body._shards, timed_out: body.timed_out },
	});
};

const isInsideNestedField = (fieldName: string, nestedFieldNames: string[]): boolean =>
	nestedFieldNames.some(
		(nestedFieldName) => fieldName === nestedFieldName || fieldName.startsWith(`${nestedFieldName}.`),
	);

/** The records a reader may see, as the query the catalogue's search is built with. */
const permittedQueryOf = ({
	enableSets,
	legacyDateFieldNames,
	nestedFieldNames,
	nestingPrefix,
	resolvedSets,
	rootFieldNames,
	serverSideFilter,
	setsIndex,
	unlistedRootFieldNames,
}: NarrowingDetails): object =>
	buildQuery({
		caller: 'narrowSet',
		enableSets,
		filters: compileFilter({ clientSideFilter: undefined, serverSideFilter }),
		legacyDateFieldNames,
		nestedFieldNames,
		nestingPrefix,
		resolvedSets,
		rootFieldNames,
		setsIndex,
		unlistedRootFieldNames,
	});

/**
 * A saved set as a reader may see it. Each chunk of its ids is counted twice in one search: the catalogue's
 * records holding those values, and the ones the reader's filter permits. Where every chunk's counts agree, the
 * set is served as stored, and whole. Otherwise every chunk is fetched, each keeping only the values a record the
 * reader may see holds, under their filter, read by a terms aggregation or, for a path of `_id`, by hits on `_id`, so
 * an id no record holds is dropped wherever it sits. The size counts what is kept, which is the length of the ids
 * served. Nothing says what was withheld. A set whose path lies inside a nested field cannot be counted per record,
 * so nothing of it is served.
 *
 * @param details the catalogue the set was saved from, its root fields beside a nestingPrefix envelope, the reader's
 *   server-side filter, the cap on searches, and the stored set.
 * @returns the ids and size the reader is served, whether the set is whole for the reader, or null where the set
 *   cannot be checked.
 * @throws {Error} when any search fails or is not answered exactly, rather than serving a set it could not count, and
 *   when the set's path names a root field the catalogue no longer lists, rather than reading it at another path.
 */
export const narrowSetForReader = async ({
	set,
	...details
}: NarrowingDetails & { set: StoredSet }): Promise<NarrowedSet | null> => {
	const { catalogue, chunkSize = SET_CHECK_CHUNK_SIZE, esClient, index, nestedFieldNames, searchLimit } = details;
	const { nestingPrefix, rootFieldNames, serverSideFilter, unlistedRootFieldNames } = details;
	const limit = searchLimit ?? unlimited;
	const storedIds = [...set.ids];
	const fieldName = set.path.split('__').join('.');

	if (isInsideNestedField(fieldName, nestedFieldNames)) {
		return null;
	}

	const serverQuery = permittedQueryOf(details);

	if (isIncludeEverythingFilter(serverSideFilter) || Object.keys(serverQuery ?? {}).length === 0) {
		return { ids: storedIds, size: set.size, whole: true };
	}

	const esFieldName = setValuesFieldOf({ fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames });
	const search = catalogueSearch({ catalogue, esClient, readPath: 'sets', serverSideFilter });

	const countsAgree = async (chunk: string[]): Promise<boolean> => {
		const { body } = await limit(() =>
			search({
				body: {
					aggs: { permitted: { filter: serverQuery } },
					query: { terms: { [esFieldName]: chunk } },
					track_total_hits: true,
				},
				index,
				size: 0,
			}),
		);
		const { aggregations, total } = exactAnswerOf(body, catalogue);

		return aggregations?.permitted?.doc_count === total;
	};

	const permittedValuesOf = async (chunk: string[]): Promise<string[]> => {
		const permittedQuery = { bool: { filter: [{ terms: { [esFieldName]: chunk } }, serverQuery] } };

		if (esFieldName === '_id') {
			const { body } = await limit(() =>
				search({
					_source: false,
					body: { query: permittedQuery, track_total_hits: true },
					index,
					size: chunk.length,
				}),
			);
			const held = new Set(exactAnswerOf(body, catalogue).hits.map((hit) => hit._id));

			return chunk.filter((value) => held.has(value));
		}

		// Each distinct value is returned once, however many records hold it, so a path several records share cannot
		// drop a value a reached record holds.
		const { body } = await limit(() =>
			search({
				body: {
					aggs: { values: { terms: { field: esFieldName, include: chunk, size: chunk.length } } },
					query: permittedQuery,
					track_total_hits: true,
				},
				index,
				size: 0,
			}),
		);
		// A terms aggregation answers a numeric key as a number and a boolean key as 1 or 0, so the text the engine
		// gives beside the key, where it gives one, is what matches a stored id.
		const buckets: { key: unknown; key_as_string?: string }[] =
			exactAnswerOf(body, catalogue).aggregations?.values?.buckets ?? [];
		const held = new Set(buckets.map((bucket) => bucket.key_as_string ?? String(bucket.key)));

		return chunk.filter((value) => held.has(value));
	};

	const chunks = chunksOf(storedIds, chunkSize);
	const agreements = await Promise.all(chunks.map(countsAgree));

	if (agreements.every(Boolean)) {
		return { ids: storedIds, size: set.size, whole: true };
	}

	const kept = await Promise.all(chunks.map(permittedValuesOf));
	const ids = kept.flat();

	return { ids, size: ids.length, whole: false };
};

/**
 * Whether a saved set's path lies inside a nested field, where no record is counted per value, so its set is never
 * checked.
 *
 * @param path the saved path, with `__` between its segments.
 * @param nestedFieldNames the catalogue's nested fields.
 */
export const isNestedSetPath = (path: string, nestedFieldNames: string[]): boolean =>
	isInsideNestedField(path.split('__').join('.'), nestedFieldNames);

/**
 * A listed saved set's size and whole, read by one search without its ids: a terms lookup on the set's own document
 * counts the records holding its values, in total and under the reader's filter as `aggs.permitted`, with an exact
 * total. The set is whole when the two agree, and its size is then the stored size. A set not whole is sized by the
 * permitted count only where its path is `_id`, which one record holds per value; on any other path the set is read
 * by its chunks instead, as a set whose path lies inside a nested field is read by nothing. A set whose filter includes
 * everything, or compiles to an empty query, is whole without a search. A set of more than `LOOKUP_LIMIT` ids, or in a
 * catalogue with no sets index, is read by its chunks.
 *
 * @param details the catalogue the set was saved from, its root fields beside a nestingPrefix envelope, the reader's
 *   server-side filter, the cap on searches, and the listed set's document id, path and stored size.
 * @returns the size and whole of the set, or null where its ids are needed to read it.
 * @throws {Error} when the search fails or is not answered exactly.
 */
export const listedSizeOf = async ({
	set,
	...details
}: NarrowingDetails & { set: ListedSet }): Promise<ListedCount | null> => {
	const { catalogue, esClient, index, nestedFieldNames, nestingPrefix, rootFieldNames } = details;
	const { searchLimit, serverSideFilter, setsIndex, unlistedRootFieldNames } = details;

	if (isNestedSetPath(set.path, nestedFieldNames)) {
		return null;
	}

	const serverQuery = permittedQueryOf(details);

	if (isIncludeEverythingFilter(serverSideFilter) || Object.keys(serverQuery ?? {}).length === 0) {
		return { size: set.size, whole: true };
	}

	if (!setsIndex || set.size > LOOKUP_LIMIT) {
		return null;
	}

	const esFieldName = setValuesFieldOf({
		fieldName: set.path.split('__').join('.'),
		nestingPrefix,
		rootFieldNames,
		unlistedRootFieldNames,
	});

	const { body } = await (searchLimit ?? unlimited)(() =>
		catalogueSearch({ catalogue, esClient, readPath: 'sets', serverSideFilter })({
			body: {
				aggs: { permitted: { filter: serverQuery } },
				query: { terms: { [esFieldName]: { id: set.id, index: setsIndex, path: 'ids' } } },
				track_total_hits: true,
			},
			index,
			size: 0,
		}),
	);
	const { aggregations, total } = exactAnswerOf(body, catalogue);
	const permitted = aggregations?.permitted?.doc_count;

	if (typeof permitted !== 'number') {
		throw new Error(
			`The search engine could not count a saved set's records in catalogue "${catalogue}" exactly.`,
			{
				cause: { aggregations },
			},
		);
	}

	if (permitted === total) {
		return { size: set.size, whole: true };
	}

	return esFieldName === '_id' ? { size: permitted, whole: false } : null;
};
