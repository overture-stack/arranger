import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { setsDefaults } from '@overture-stack/arranger-types/configs/constants';
import { SqonBuilder } from '@overture-stack/sqon';

import includeEverything from '#accessControl/includeEverything.js';
import { restrictingFilter } from '#accessControl/serverSideFilters.fixture.js';
import type { SearchClient } from '#searchClient/index.js';

import { listedSizeOf, narrowSetForReader } from './narrowSet.js';
import { searchLimitOf } from './searchLimiter.js';

type Document = { _id: string; _source: Record<string, unknown> };
type EngineRequest = { body: Record<string, any>; index: string; size?: number };
type Fault = 'failedShard' | 'lowerBound' | 'noPermitted' | 'throw' | 'timedOut';

const DOCUMENTS: Document[] = [
	{ _id: 'p1', _source: { name: 'p1', resource: 'A' } },
	{ _id: 'p2', _source: { name: 'p2', resource: 'A' } },
	{ _id: 'p3', _source: { name: 'p3', resource: 'B' } },
	{ _id: 'p6', _source: { name: 'p6', resource: 'C' } },
	{ _id: 'p7', _source: { name: 'p7', resource: 'A' } },
];

const RESOURCE_A = restrictingFilter({ fieldName: 'resource', values: ['A'] })(undefined);

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** The values at `keys` beneath `node`, reaching through arrays of objects as the engine does. */
const valuesAt = (node: unknown, keys: string[]): unknown[] =>
	keys.length === 0
		? [node].flat(Infinity)
		: [node]
				.flat(Infinity)
				.flatMap((child) => (isRecord(child) ? valuesAt(child[keys[0] as string], keys.slice(1)) : []));

const valuesOf = (document: Document, fieldName: string): unknown[] =>
	(fieldName === '_id' ? [document._id] : valuesAt(document._source, fieldName.split('.'))).filter(
		(value) => value !== undefined,
	);

/** Whether two values name the same term, as the engine matches a numeric field's values to the ids stored as strings. */
const sameTerm = (value: unknown, other: unknown): boolean => String(value) === String(other);

const asList = (clauses: unknown): Record<string, any>[] =>
	clauses === undefined ? [] : ([clauses].flat() as Record<string, any>[]);

/** The values a `terms` clause names: a list, or a terms lookup on a stored set's ids. */
const termsValuesOf = (raw: unknown, sets: Record<string, string[]>): unknown[] =>
	isRecord(raw) && typeof raw.id === 'string' ? (sets[raw.id] ?? []) : (raw as unknown[]);

/** Whether `document` meets `clause`, for the `terms` and `bool` clauses the narrowing sends and compiles. */
const matches = (document: Document, clause: Record<string, any>, sets: Record<string, string[]>): boolean => {
	if (clause.terms) {
		const [fieldName, raw] = Object.entries(clause.terms).find(([key]) => key !== 'boost') as [string, unknown];
		const values = termsValuesOf(raw, sets);
		return valuesOf(document, fieldName).some((value) => values.some((term) => sameTerm(term, value)));
	}

	if (clause.bool) {
		const { filter, must, must_not: mustNot, should } = clause.bool;
		return (
			[...asList(filter), ...asList(must)].every((child) => matches(document, child, sets)) &&
			!asList(mustNot).some((child) => matches(document, child, sets)) &&
			(asList(should).length === 0 || asList(should).some((child) => matches(document, child, sets)))
		);
	}

	throw new Error(`The stand-in engine does not evaluate ${JSON.stringify(clause)}`);
};

/** One aggregation over the documents a query matched: a filter's count, or a terms aggregation's buckets. */
const answerOf = (aggregation: Record<string, any>, matching: Document[], sets: Record<string, string[]>) => {
	if (aggregation.terms) {
		const field = aggregation.terms.field as string;
		const include = aggregation.terms.include as unknown[] | undefined;
		// As the engine answers a boolean field: its key is 1 or 0, and its key_as_string the word.
		const buckets = [...new Set(matching.flatMap((document) => valuesOf(document, field)))]
			.filter((key) => include === undefined || include.some((term) => sameTerm(term, key)))
			.map((key) => ({
				doc_count: matching.filter((document) => valuesOf(document, field).includes(key)).length,
				...(typeof key === 'boolean' ? { key: key ? 1 : 0, key_as_string: String(key) } : { key }),
			}));

		return { buckets: buckets.sort((a, b) => b.doc_count - a.doc_count).slice(0, aggregation.terms.size) };
	}

	return { doc_count: matching.filter((document) => matches(document, aggregation.filter, sets)).length };
};

/**
 * A search engine over `documents`, recording each search, answering exactly unless `faultOf` names a fault for it, and
 * holding `sets` as the documents a terms lookup reads. `peakInFlight` is the most searches it had open at once.
 */
const createEngine = ({
	documents = DOCUMENTS,
	failedShards = 0,
	faultOf = () => undefined,
	sets = {},
}: {
	documents?: Document[];
	failedShards?: number;
	faultOf?: (request: EngineRequest, nth: number) => Fault | undefined;
	sets?: Record<string, string[]>;
} = {}) => {
	const searches: EngineRequest[] = [];
	const flight = { current: 0, peak: 0 };
	const client = {
		search: async (request: EngineRequest) => {
			searches.push(request);
			const nth = searches.length;
			flight.current += 1;
			flight.peak = Math.max(flight.peak, flight.current);
			await new Promise((resolve) => setImmediate(resolve));
			flight.current -= 1;

			const fault = faultOf(request, nth);

			if (fault === 'throw') {
				throw new Error('The stand-in engine refused the search');
			}

			const matching = documents.filter((document) => matches(document, request.body.query, sets));
			const aggregations = Object.fromEntries(
				Object.entries(request.body.aggs ?? {}).map(([name, aggregation]) => [
					name,
					answerOf(aggregation as Record<string, any>, matching, sets),
				]),
			);
			const shardsFailed = fault === 'failedShard' ? 1 : failedShards;

			return {
				body: {
					_shards: { failed: shardsFailed, successful: 2 - shardsFailed, total: 2 },
					aggregations: fault === 'noPermitted' ? {} : aggregations,
					hits: {
						hits: matching.slice(0, request.body.size ?? request.size ?? 10),
						total: { relation: fault === 'lowerBound' ? 'gte' : 'eq', value: matching.length },
					},
					timed_out: fault === 'timedOut',
				},
			};
		},
	} as unknown as SearchClient;

	return { client, peakInFlight: () => flight.peak, searches };
};

/** The narrowing of `ids`, saved at `path`, for a reader under `serverSideFilter`. */
const narrow = ({
	chunkSize,
	engine = createEngine(),
	ids,
	nestedFieldNames = [],
	nestingPrefix,
	path = 'name',
	rootFieldNames,
	searchLimit,
	serverSideFilter = RESOURCE_A,
	unlistedRootFieldNames,
}: {
	chunkSize?: number;
	engine?: ReturnType<typeof createEngine>;
	ids: string[];
	nestedFieldNames?: string[];
	nestingPrefix?: string;
	path?: string;
	rootFieldNames?: string[];
	searchLimit?: ReturnType<typeof searchLimitOf>;
	serverSideFilter?: unknown;
	unlistedRootFieldNames?: string[];
}) =>
	narrowSetForReader({
		catalogue: 'record',
		...(chunkSize !== undefined && { chunkSize }),
		esClient: engine.client,
		index: 'record_index',
		legacyDateFieldNames: [],
		nestedFieldNames,
		nestingPrefix,
		rootFieldNames,
		searchLimit,
		serverSideFilter: serverSideFilter as never,
		set: { ids, path, size: ids.length },
		setsIndex: 'record_sets',
		unlistedRootFieldNames,
	});

/** The size and whole of a listed set saved at `path`, its stored ids held by the sets index under `id`. */
const listedSize = ({
	engine,
	id = 'set-1',
	ids,
	path = '_id',
	searchLimit,
	serverSideFilter = RESOURCE_A,
}: {
	engine: ReturnType<typeof createEngine>;
	id?: string;
	ids: string[];
	path?: string;
	searchLimit?: ReturnType<typeof searchLimitOf>;
	serverSideFilter?: unknown;
}) =>
	listedSizeOf({
		catalogue: 'record',
		esClient: engine.client,
		index: 'record_index',
		legacyDateFieldNames: [],
		nestedFieldNames: [],
		nestingPrefix: undefined,
		searchLimit,
		serverSideFilter: serverSideFilter as never,
		set: { id, path, size: ids.length },
		setsIndex: 'record_sets',
	});

/** The values each search named in its own `terms` clause on `fieldName`. */
const termsSentOn = (searches: EngineRequest[], fieldName: string): unknown[][] =>
	searches.map((search) => {
		const ownClause = search.body.query.terms ?? asList(search.body.query.bool?.filter)[0]?.terms;
		return ownClause[fieldName];
	});

suite('narrowSetForReader', () => {
	test('serves a set whole, asking the engine nothing, under a filter restricting no record', async () => {
		// Given a reader whose filter restricts no record
		const engine = createEngine();

		// When a set holding records of every resource is narrowed for them
		const narrowed = await narrow({
			engine,
			ids: ['p3', 'p1', 'p6'],
			serverSideFilter: includeEverything(undefined),
		});

		// Then it is served as stored, with no search
		assert.deepEqual(narrowed, { ids: ['p3', 'p1', 'p6'], size: 3, whole: true });
		assert.deepEqual(engine.searches, []);
	});

	test('serves a set whole when every record it holds is one the reader may see', async () => {
		assert.deepEqual(await narrow({ ids: ['p2', 'p1'] }), { ids: ['p2', 'p1'], size: 2, whole: true });
	});

	test("serves only the records the reader may see, in the set's own order, when it holds others", async () => {
		// Given a reader granted resource A, and a set holding A's p1 and p2 among records of B and C
		// When it is narrowed for them, Then its ids are A's alone, in the order stored, and its size counts them
		assert.deepEqual(await narrow({ ids: ['p3', 'p2', 'p6', 'p1'] }), {
			ids: ['p2', 'p1'],
			size: 2,
			whole: false,
		});
	});

	test('keeps the values of a boolean path, which the engine answers by key 1 or 0 and key_as_string "true" or "false"', async () => {
		// Given a reader granted resource A, and a set saved on a boolean path, whose true and false values A's records
		// hold beside a record of B holding false too, so the chunk must be fetched
		const documents: Document[] = [
			{ _id: 'b1', _source: { flag: true, name: 'b1', resource: 'A' } },
			{ _id: 'b2', _source: { flag: false, name: 'b2', resource: 'B' } },
			{ _id: 'b3', _source: { flag: false, name: 'b3', resource: 'A' } },
		];

		// When the set is narrowed for the reader, Then both values are kept, as A's records hold each
		assert.deepEqual(await narrow({ engine: createEngine({ documents }), ids: ['true', 'false'], path: 'flag' }), {
			ids: ['true', 'false'],
			size: 2,
			whole: false,
		});
	});

	test('serves a stored id that no record holds, since it names no record the reader could be shown', async () => {
		assert.deepEqual(await narrow({ ids: ['p1', 'gone'] }), { ids: ['p1', 'gone'], size: 2, whole: true });
	});

	test('checks a set of any size in chunks of at most the chunk size, fetching every chunk once one differs', async () => {
		// Given a set of five records whose last chunk holds one the reader may not see, and one no record holds
		const engine = createEngine();

		// When it is narrowed in chunks of two
		const narrowed = await narrow({ chunkSize: 2, engine, ids: ['p1', 'p2', 'p7', 'gone', 'p3'] });

		// Then the reader's records are served, the id no record holds is dropped with them, every search named at
		// most two ids, three counted the chunks, and all three were fetched since one chunk differed
		assert.deepEqual(narrowed, { ids: ['p1', 'p2', 'p7'], size: 3, whole: false });
		assert.ok(
			termsSentOn(engine.searches, 'name').every((values) => values.length <= 2),
			JSON.stringify(engine.searches),
		);
		assert.deepEqual(
			engine.searches.map((search) => (search.body.aggs?.values ? 'fetch' : 'count')),
			['count', 'count', 'count', 'fetch', 'fetch', 'fetch'],
		);
	});

	test('checks a 25,000-id set in three searches of 10,000, 10,000 and 5,000 ids', async () => {
		// Given a set of 25,000 ids no record holds, which the reader may see in full
		const ids = Array.from({ length: 25_000 }, (_, index) => `gone-${index}`);
		const engine = createEngine();

		// When it is narrowed
		const narrowed = await narrow({ engine, ids });

		// Then it is counted in three chunks, and served whole
		assert.deepEqual(
			termsSentOn(engine.searches, 'name').map((values) => values.length),
			[10_000, 10_000, 5_000],
		);
		assert.deepEqual(narrowed, { ids, size: 25_000, whole: true });
	});

	test('rejects when the engine refuses one chunk of several', async () => {
		// Given a set of five ids checked in chunks of two, whose second count the engine refuses
		const engine = createEngine({ faultOf: (_request, nth) => (nth === 2 ? 'throw' : undefined) });

		// When it is narrowed, Then it rejects rather than serving a set it could not count
		await assert.rejects(narrow({ chunkSize: 2, engine, ids: ['p1', 'p2', 'p7', 'p3', 'p6'] }));
	});

	test("rejects when a count's total is only a lower bound", async () => {
		await assert.rejects(narrow({ engine: createEngine({ faultOf: () => 'lowerBound' }), ids: ['p1', 'p3'] }));
	});

	test('rejects when a count timed out', async () => {
		await assert.rejects(narrow({ engine: createEngine({ faultOf: () => 'timedOut' }), ids: ['p1', 'p3'] }));
	});

	test("rejects when a count's shard failed", async () => {
		await assert.rejects(narrow({ engine: createEngine({ faultOf: () => 'failedShard' }), ids: ['p1', 'p3'] }));
	});

	test('rejects when a value fetch fails or answers inexactly', async () => {
		// Given a set whose chunk differs, so its values are fetched, on a path of values and on _id, and a fetch
		// that fails in each of four ways
		const faults: Fault[] = ['throw', 'lowerBound', 'timedOut', 'failedShard'];

		for (const path of ['name', '_id']) {
			for (const fault of faults) {
				// The fetch is the search with no aggregations on _id, and the terms aggregation on a value path
				const engine = createEngine({
					faultOf: (request) =>
						(path === '_id' ? !request.body.aggs : request.body.aggs?.values) ? fault : undefined,
				});

				// When it is narrowed, Then it rejects
				await assert.rejects(
					narrow({ engine, ids: ['p1', 'p3'], path }),
					`a fetch on ${path} that fails by ${fault}`,
				);
			}
		}
	});

	test('keeps the values of a numeric field, whose engine answers its keys as numbers', async () => {
		// Given records whose year is numeric, the reader permitted r1 alone, and a set of the years 2001 and 2002
		const documents: Document[] = [
			{ _id: 'r1', _source: { name: 'r1', year: 2001 } },
			{ _id: 'r2', _source: { name: 'r2', year: 2002 } },
		];

		// When the set is narrowed for the reader, Then 2001 is kept, held by the record the reader may see
		const narrowed = await narrow({
			engine: createEngine({ documents }),
			ids: ['2001', '2002'],
			path: 'year',
			serverSideFilter: restrictingFilter({ fieldName: 'name', values: ['r1'] })(undefined),
		});

		assert.deepEqual(narrowed, { ids: ['2001'], size: 1, whole: false });
	});

	test('reads record ids from the engine itself for a set saved by _id', async () => {
		assert.deepEqual(await narrow({ ids: ['p6', 'p7'], path: '_id' }), { ids: ['p7'], size: 1, whole: false });
	});

	test('keeps the stored order under partial reach', async () => {
		// Given a set whose stored order differs from the order the engine answers in
		// When it is narrowed for a reader of A alone, Then its A records keep the stored order
		assert.deepEqual(await narrow({ ids: ['p2', 'p3', 'p1'] }), { ids: ['p2', 'p1'], size: 2, whole: false });
	});

	test('keeps every value a reached record holds when more records than values match a chunk', async () => {
		// Given a reader permitted p1, p2 and p3, and a set saved on resource whose values A and B each hold records
		// the reader may see, more records than values in the chunk
		const narrowed = await narrow({
			ids: ['A', 'B'],
			path: 'resource',
			serverSideFilter: restrictingFilter({ fieldName: 'name', values: ['p1', 'p2', 'p3'] })(undefined),
		});

		// Then both values are kept, since each is held by a record the reader may see
		assert.deepEqual(narrowed, { ids: ['A', 'B'], size: 2, whole: false });
	});

	test('keeps a chunk value no more common value crowds out of the aggregation, when a reached record holds it', async () => {
		// Given reached records r1 holding A and B, r2 holding C and B, and r3 holding A and B, and an unreached r4
		// holding A, so the chunk's count differs and its values are fetched
		const documents: Document[] = [
			{ _id: 'r1', _source: { name: 'r1', tag: ['A', 'B'] } },
			{ _id: 'r2', _source: { name: 'r2', tag: ['C', 'B'] } },
			{ _id: 'r3', _source: { name: 'r3', tag: ['A', 'B'] } },
			{ _id: 'r4', _source: { name: 'r4', tag: ['A'] } },
		];

		// When the set [A, C] is narrowed for a reader of r1, r2 and r3
		const narrowed = await narrow({
			engine: createEngine({ documents }),
			ids: ['A', 'C'],
			path: 'tag',
			serverSideFilter: restrictingFilter({ fieldName: 'name', values: ['r1', 'r2', 'r3'] })(undefined),
		});

		// Then C is kept, since r2 holds it, though B is more common among the matching records
		assert.deepEqual(narrowed, { ids: ['A', 'C'], size: 2, whole: false });
	});

	test('keeps values on a path under an array of objects', async () => {
		// Given records whose files are an array of objects, and a set saved on a file id beneath it
		const documents: Document[] = [
			{ _id: 'r1', _source: { files: [{ file_id: 'f1' }, { file_id: 'f2' }], resource: 'A' } },
			{ _id: 'r2', _source: { files: [{ file_id: 'f3' }], resource: 'B' } },
		];

		// When the set is narrowed for a reader of resource A
		const narrowed = await narrow({
			engine: createEngine({ documents }),
			ids: ['f1', 'f2', 'f3'],
			path: 'files__file_id',
		});

		// Then both file ids of the reader's record are kept
		assert.deepEqual(narrowed, { ids: ['f1', 'f2'], size: 2, whole: false });
	});

	test('serves no ids and a size of zero to a reader whose filter matches nothing', async () => {
		assert.deepEqual(
			await narrow({
				ids: ['p1', 'p3'],
				serverSideFilter: SqonBuilder.matchNothing('resource').toValue(),
			}),
			{ ids: [], size: 0, whole: false },
		);
	});

	test('serves an empty set whole, asking the engine nothing', async () => {
		const engine = createEngine();

		assert.deepEqual(await narrow({ engine, ids: [] }), { ids: [], size: 0, whole: true });
		assert.deepEqual(engine.searches, []);
	});

	test('reports a set whole only when every chunk agrees', async () => {
		// Given one chunk agreeing and one differing
		// When the set is narrowed in chunks of two, Then it is not whole
		assert.equal((await narrow({ chunkSize: 2, ids: ['p1', 'p2', 'p3'] }))?.whole, false);

		// And a set whose every chunk agrees is whole
		assert.equal((await narrow({ chunkSize: 2, ids: ['p1', 'p2', 'gone', 'p1'] }))?.whole, true);
	});

	test('searches at most the cap of chunks at once across two sets of one request', async () => {
		// Given two sets narrowed in one request under a cap of four
		const engine = createEngine();
		const searchLimit = searchLimitOf(4);

		// When both are checked at once
		await Promise.all([
			narrow({ chunkSize: 1, engine, ids: ['p1', 'p2', 'p3', 'p6', 'p7'], searchLimit }),
			narrow({ chunkSize: 1, engine, ids: ['p2', 'p1', 'p7', 'p6', 'p3'], searchLimit }),
		]);

		// Then the engine never had more than four searches open
		assert.equal(engine.peakInFlight(), 4);
	});

	test('caps a request at 5 chunk searches when the catalogue sets no cap', async () => {
		// Given no cap set, which takes the default
		const engine = createEngine();

		// When a set of twelve chunks is narrowed under the default
		await narrow({
			chunkSize: 1,
			engine,
			ids: ['p1', 'p2', 'p3', 'p6', 'p7', 'p1', 'p2', 'p3', 'p6', 'p7', 'p1', 'p2'],
			searchLimit: searchLimitOf(setsDefaults.MAX_CONCURRENT_SEARCHES),
		});

		// Then five is the default, and the engine never had more than five searches open
		assert.equal(setsDefaults.MAX_CONCURRENT_SEARCHES, 5);
		assert.equal(engine.peakInFlight(), 5);
	});

	test('refuses a cap that is not a positive integer, naming the option and the rule without the value', () => {
		for (const cap of [0, -1, 2.5, '7' as unknown as number]) {
			assert.throws(
				() => searchLimitOf(cap),
				(error: Error) => {
					assert.match(error.message, /maxConcurrentSearches option must be a positive integer/);
					assert.equal(error.message.includes(String(cap)), false);

					return true;
				},
			);
		}
	});

	test('frees its slot when a search throws, so the next search still runs and answers', async () => {
		// Given a cap of 1, whose first search throws
		const searchLimit = searchLimitOf(1);
		await assert.rejects(
			searchLimit(async () => {
				throw new Error('the engine refused the search');
			}),
		);

		// When a second search is asked under the same cap, Then it runs and answers
		assert.equal(await searchLimit(async () => 'answered'), 'answered');
	});

	test('serves no ids and no size for a set whose path lies inside a nested field, asking the engine nothing', async () => {
		// Given a set saved at a path inside a nested field, whose values its nested objects hold
		const engine = createEngine();

		// When it is narrowed, Then it cannot be checked, so nothing of it is served
		assert.equal(
			await narrow({ engine, ids: ['bam'], nestedFieldNames: ['files'], path: 'files__file_type' }),
			null,
		);
		assert.deepEqual(engine.searches, []);
	});

	test('rejects when a shard fails, rather than serving a set it could not count', async () => {
		await assert.rejects(narrow({ engine: createEngine({ failedShards: 1 }), ids: ['p1', 'p3'] }));
	});
});

suite('listedSizeOf', () => {
	test('sizes a listed set by one lookup search, loading no ids, when the client selects no ids', async () => {
		// Given a listed set of three records, of which the reader may see two
		const engine = createEngine({ sets: { 'set-1': ['p1', 'p2', 'p3'] } });

		// When its size is read, Then one search counts it through a lookup on the set's own document
		assert.deepEqual(await listedSize({ engine, ids: ['p1', 'p2', 'p3'] }), { size: 2, whole: false });
		assert.deepEqual(engine.searches.length, 1);
		assert.deepEqual(engine.searches[0]?.body.query, {
			terms: { _id: { id: 'set-1', index: 'record_sets', path: 'ids' } },
		});
	});

	test('sizes a set of exactly 65,536 ids by lookup, and one of 65,537 by its chunks', async () => {
		// Given a set of 65,536 ids, which the reader may see in full
		const ids = Array.from({ length: 65_536 }, (_, index) => `gone-${index}`);
		const engine = createEngine({ sets: { 'set-1': ids } });

		// When its size is read, Then one lookup answers it
		assert.deepEqual(await listedSize({ engine, ids }), { size: 65_536, whole: true });
		assert.equal(engine.searches.length, 1);

		// And a set of 65,537 is not read by lookup, so its size is read from its chunks
		const larger = Array.from({ length: 65_537 }, (_, index) => `gone-${index}`);
		const chunked = createEngine({ sets: { 'set-1': larger } });

		assert.equal(await listedSize({ engine: chunked, ids: larger }), null);
		assert.deepEqual(chunked.searches, []);
		assert.equal((await narrow({ engine: chunked, ids: larger }))?.whole, true);
		assert.equal(chunked.searches.length, 7);
	});

	test("sizes a set saved on a shared field by one lookup when every record it names is the reader's", async () => {
		// Given a set saved on resource, holding A, whose three records are all the reader's
		const engine = createEngine({ sets: { 'set-1': ['A'] } });

		// When its size is read, Then one lookup answers it as whole
		assert.deepEqual(await listedSize({ engine, ids: ['A'], path: 'resource' }), { size: 1, whole: true });
		assert.equal(engine.searches.length, 1);
	});

	test("gives no size for a set saved on a shared field when a record it names is not the reader's", async () => {
		// Given a set saved on resource, holding A and B, where B's record is not the reader's
		const engine = createEngine({ sets: { 'set-1': ['A', 'B'] } });

		// When its size is read, Then the lookup does not answer, so its size is read from its chunks
		assert.equal(await listedSize({ engine, ids: ['A', 'B'], path: 'resource' }), null);
		assert.equal(engine.searches.length, 1);
	});

	test('sizes a set whose path lies inside a nested field as nothing, asking the engine nothing', async () => {
		const engine = createEngine({ sets: { 'set-1': ['bam'] } });

		assert.equal(
			await listedSizeOf({
				catalogue: 'record',
				esClient: engine.client,
				index: 'record_index',
				legacyDateFieldNames: [],
				nestedFieldNames: ['files'],
				nestingPrefix: undefined,
				serverSideFilter: RESOURCE_A as never,
				set: { id: 'set-1', path: 'files__file_type', size: 1 },
				setsIndex: 'record_sets',
			}),
			null,
		);
		assert.deepEqual(engine.searches, []);
	});

	test('sizes a set by its stored size, asking the engine nothing, for a reader whose filter includes everything', async () => {
		const engine = createEngine({ sets: { 'set-1': ['p1'] } });

		assert.deepEqual(
			await listedSize({ engine, ids: ['p1'], path: 'resource', serverSideFilter: includeEverything(undefined) }),
			{
				size: 1,
				whole: true,
			},
		);
		assert.deepEqual(engine.searches, []);
	});

	test('gives no size and no reach when a lookup fails, answers a lower bound, times out, reports a failed shard or has no permitted count', async () => {
		const faults: Fault[] = ['throw', 'lowerBound', 'timedOut', 'failedShard', 'noPermitted'];

		for (const fault of faults) {
			const engine = createEngine({ faultOf: () => fault, sets: { 'set-1': ['p1'] } });

			await assert.rejects(listedSize({ engine, ids: ['p1'] }), `a lookup that fails by ${fault}`);
		}
	});

	test('counts listing lookups and chunk searches against one cap', async () => {
		// Given a page of twenty sets, half read by lookup and half by their chunks, under one cap of five
		const ids = ['p1', 'p2', 'p3'];
		const sets = Object.fromEntries(Array.from({ length: 20 }, (_, index) => [`set-${index}`, ids]));
		const engine = createEngine({ sets });
		const searchLimit = searchLimitOf(setsDefaults.MAX_CONCURRENT_SEARCHES);

		// When they are all read at once
		await Promise.all(
			Array.from({ length: 20 }, (_, index) =>
				index % 2 === 0
					? listedSize({ engine, id: `set-${index}`, ids, searchLimit })
					: narrow({ chunkSize: 1, engine, ids, searchLimit }),
			),
		);

		// Then the engine never had more than five searches open
		assert.equal(engine.peakInFlight(), 5);
	});
});

suite('narrowSetForReader over root fields beside a nestingPrefix envelope', () => {
	/** The stand-in records hold name and resource at the top level, so here they are the catalogue's root fields. */
	const ROOT_RESOURCE_A = restrictingFilter({ fieldName: '_resource', values: ['A'] })(undefined);

	test('narrows a set saved by a listed root field, matching its values at the root path', async () => {
		// Given a catalogue under a data envelope listing name and resource as root fields, and a set saved by _name
		const engine = createEngine();

		// When the set is narrowed for a reader permitted resource A alone
		const narrowed = await narrow({
			engine,
			ids: ['p1', 'p3'],
			nestingPrefix: 'data',
			path: '_name',
			rootFieldNames: ['name', 'resource'],
			serverSideFilter: ROOT_RESOURCE_A,
		});

		// Then the reader is served p1 alone, and every search matched the set's values on name itself
		assert.deepEqual(narrowed, { ids: ['p1'], size: 1, whole: false });
		assert.ok(engine.searches.length > 0);
		assert.deepEqual(
			termsSentOn(engine.searches, 'name'),
			engine.searches.map(() => ['p1', 'p3']),
		);
	});

	test('rejects a set saved by a root field the catalogue no longer lists, naming it, and asks the engine nothing', async () => {
		// Given a set saved by _name, in a catalogue that has since stopped listing name
		const engine = createEngine();

		// When it is narrowed, Then it rejects naming the field, rather than reading it at another path
		await assert.rejects(
			narrow({
				engine,
				ids: ['p1', 'p3'],
				nestingPrefix: 'data',
				path: '_name',
				rootFieldNames: ['resource'],
				serverSideFilter: ROOT_RESOURCE_A,
				unlistedRootFieldNames: ['name'],
			}),
			(error: unknown) => {
				assert.equal((error as Error).name, 'RootFieldResolutionError');
				assert.match((error as Error).message, /"_name".*does not list in rootFields/u);
				return true;
			},
		);
		assert.deepEqual(engine.searches, []);
	});
});
