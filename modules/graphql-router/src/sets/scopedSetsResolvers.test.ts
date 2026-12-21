import assert from 'node:assert/strict';
import { mock, suite, test } from 'node:test';

import { type FieldNode, type OperationDefinitionNode, parse } from 'graphql';

import includeEverything from '#accessControl/includeEverything.js';
import { restrictingFilter } from '#accessControl/serverSideFilters.fixture.js';

import { createScopedSetsResolvers } from './scopedSetsResolvers.js';

type Document = { _id: string; _source: Record<string, unknown> };
type SetRecord = Record<string, unknown>;

const DOCUMENTS: Document[] = [
	{ _id: 'p1', _source: { name: 'p1', resource: 'A' } },
	{ _id: 'p2', _source: { name: 'p2', resource: 'A' } },
	{ _id: 'p3', _source: { name: 'p3', resource: 'B' } },
];

/** A set of 65,537 ids, one more than a terms lookup reads: the first three are the records above. */
const LARGE_SET = ['p1', 'p2', 'p3', ...Array.from({ length: 65_534 }, (_, index) => `gone-${index}`)];

/** A set of 12,000 ids, of which the first three are the records above and the rest are held by none. */
const WIDE_SET = ['p1', 'p2', 'p3', ...Array.from({ length: 11_997 }, (_, index) => `gone-${index}`)];

const SAVED_SETS: Record<string, string[]> = {
	big: LARGE_SET,
	s1: ['p1', 'p2'],
	s2: ['p1', 'p2', 'p3'],
	// Saved on the resource field, so its values are resource values rather than record ids
	shared: ['A', 'B'],
	wide: WIDE_SET,
};

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

const valuesOf = (document: Document, fieldName: string): unknown[] =>
	fieldName === '_id' ? [document._id] : [document._source[fieldName]].flat().filter((value) => value !== undefined);

const termsValuesOf = (raw: unknown): unknown[] =>
	isRecord(raw) && typeof raw.id === 'string' ? (SAVED_SETS[raw.id] ?? []) : (raw as unknown[]);

/** Whether a document meets a `terms` or `bool` clause, as the narrowing sends them. */
const matches = (document: Document, clause: Record<string, any>): boolean => {
	if (clause.terms) {
		const [fieldName, raw] = Object.entries(clause.terms).find(([key]) => key !== 'boost') as [string, unknown];

		return valuesOf(document, fieldName).some((value) => termsValuesOf(raw).includes(value));
	}

	if (clause.bool) {
		const list = (value: unknown): Record<string, any>[] => (value === undefined ? [] : ([value].flat() as never));

		return (
			[...list(clause.bool.filter), ...list(clause.bool.must)].every((child) => matches(document, child)) &&
			!list(clause.bool.must_not).some((child) => matches(document, child)) &&
			(list(clause.bool.should).length === 0 ||
				list(clause.bool.should).some((child) => matches(document, child)))
		);
	}

	throw new Error(`The stub engine does not evaluate ${JSON.stringify(clause)}`);
};

/** One aggregation over the documents a query matched: a filter's count, or a terms aggregation's buckets. */
const answerOf = (aggregation: Record<string, any>, matching: Document[]) => {
	if (aggregation.terms) {
		const field = aggregation.terms.field as string;
		const include = aggregation.terms.include as unknown[] | undefined;
		const keys = [...new Set(matching.flatMap((document) => valuesOf(document, field)))].filter(
			(key) => include === undefined || include.includes(key),
		);

		return {
			buckets: keys.map((key) => ({
				doc_count: matching.filter((document) => valuesOf(document, field).includes(key)).length,
				key,
			})),
		};
	}

	return { doc_count: matching.filter((document) => matches(document, aggregation.filter)).length };
};

/**
 * A stub engine that logs every get and search, so a test can assert which requests a listing made. A search whose
 * body `refuse` names is refused, as the engine refuses a search it cannot run.
 */
const createStubEngine = ({ refuse = () => false }: { refuse?: (body: Record<string, any>) => boolean } = {}) => {
	const log: string[] = [];
	const flight = { current: 0, peak: 0 };

	const esClient = {
		get: async ({ id }: { id: string }) => {
			log.push(`get ${id}`);

			return { body: { _source: { ids: SAVED_SETS[id] }, found: id in SAVED_SETS } };
		},
		search: async (request: { body: Record<string, any> }) => {
			log.push('search');
			flight.current += 1;
			flight.peak = Math.max(flight.peak, flight.current);
			await new Promise((resolve) => setImmediate(resolve));
			flight.current -= 1;

			if (refuse(request.body)) {
				throw new Error('The stub engine refused the search');
			}

			const matching = DOCUMENTS.filter((document) => matches(document, request.body.query));
			const aggregations = Object.fromEntries(
				Object.entries<Record<string, any>>(request.body.aggs ?? {}).map(([name, aggregation]) => [
					name,
					answerOf(aggregation, matching),
				]),
			);

			return {
				body: {
					_shards: { failed: 0, successful: 1, total: 1 },
					aggregations,
					hits: { hits: matching, total: { relation: 'eq', value: matching.length } },
					timed_out: false,
				},
			};
		},
	};

	return { esClient, flight, log };
};

const catalogueType = {
	catalogue: 'record',
	config: {},
	enableSets: true,
	index: 'record_index',
	label: 'record',
	legacyDateFieldNames: [],
	name: 'record',
	nested_fieldNames: [],
	setsIndex: 'record_sets',
	setsScope: { catalogue: 'record', ownIndex: true },
};

const setsType = { config: {}, mapping: {}, name: 'sets' };

const resolversWith = ({
	maxConcurrentSearches,
	owned = true,
}: { maxConcurrentSearches?: number; owned?: boolean } = {}) =>
	createScopedSetsResolvers({
		catalogueTypes: [catalogueType as never],
		enableAdmin: false,
		getRequester: owned ? (((context: { requester: unknown }) => context.requester) as never) : undefined,
		getServerSideFilter: ((context: { filter: unknown }) => context.filter) as never,
		maxConcurrentSearches,
		narrowed: true,
		Parallel: undefined as never,
		setsScope: { catalogue: 'record', ownIndex: true },
		setsType: setsType as never,
	}) as Record<string, any>;

const resourceOf = (values: string[]) => restrictingFilter({ fieldName: 'resource', values })(undefined);

const contextOf = ({
	esClient,
	filter,
	requester = { kind: 'anonymous' },
}: {
	esClient: unknown;
	filter: unknown;
	requester?: unknown;
}) => ({ esClient, filter, requester });

const savedSet = (overrides: SetRecord): SetRecord => ({
	attribution: 'unattributed',
	id: 's2',
	path: '_id',
	size: 3,
	sqon: { op: 'in' },
	type: 'record',
	...overrides,
});

suite('createScopedSetsResolvers size of a listed set', () => {
	test('sizes a set saved on _id by one lookup search and no get, when the client selects no ids', async () => {
		const { esClient, log } = createStubEngine();
		const resolvers = resolversWith();

		assert.equal(
			await resolvers.setsNode.size(savedSet({}), {}, contextOf({ esClient, filter: resourceOf(['A']) })),
			2,
		);
		assert.deepEqual(log, ['search']);
	});

	test('sizes a set carrying its ids by one count and no lookup, when the client selects its size and ids', async () => {
		// Given a set carrying its ids, read under a reader reaching every record it lists
		const { esClient, log } = createStubEngine();
		const resolvers = resolversWith();
		const node = savedSet({ ids: ['p1', 'p2', 'p3'], size: 3 });
		const context = contextOf({ esClient, filter: resourceOf(['A', 'B']) });

		// When its size is read, then its ids, Then one count answers both and no lookup runs
		assert.equal(await resolvers.setsNode.size(node, {}, context), 3);
		assert.deepEqual(await resolvers.setsNode.ids(node, {}, context), ['p1', 'p2', 'p3']);
		assert.deepEqual(log, ['search']);
	});

	test('sizes a set saved on a nested path as nothing, with no get and no search', async () => {
		// Given a catalogue whose files field is nested, and a set saved on a path inside it
		const { esClient, log } = createStubEngine();
		const nestedCatalogue = { ...catalogueType, nested_fieldNames: ['files'] };
		const nestedResolvers = createScopedSetsResolvers({
			catalogueTypes: [nestedCatalogue as never],
			enableAdmin: false,
			getRequester: ((context: { requester: unknown }) => context.requester) as never,
			getServerSideFilter: ((context: { filter: unknown }) => context.filter) as never,
			narrowed: true,
			Parallel: undefined as never,
			setsScope: { catalogue: 'record', ownIndex: true },
			setsType: setsType as never,
		}) as Record<string, any>;

		// When its size is read, Then nothing is read and no ids are fetched
		assert.equal(
			await nestedResolvers.setsNode.size(
				savedSet({ path: 'files__file_type', size: 1 }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			null,
		);
		assert.deepEqual(log, []);
	});

	test('sizes a set under a reader whose filter includes everything by its stored size, with no get and no search', async () => {
		const { esClient, log } = createStubEngine();
		const resolvers = resolversWith();

		assert.equal(
			await resolvers.setsNode.size(
				savedSet({ path: 'name', size: 3 }),
				{},
				contextOf({ esClient, filter: includeEverything(undefined) }),
			),
			3,
		);
		assert.deepEqual(log, []);
	});

	test('shares one cap on searches across the sets of one request', async () => {
		// Given twelve sets listed in one request under a cap of two
		const { esClient, flight } = createStubEngine();
		const resolvers = resolversWith({ maxConcurrentSearches: 2 });
		const context = contextOf({ esClient, filter: resourceOf(['A']) });

		// When all are sized at once, Then the engine never had more than two searches open
		await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				resolvers.setsNode.size(savedSet({ id: `s${index}` }), {}, context),
			),
		);
		assert.equal(flight.peak, 2);
	});

	test('caps a request at five searches at once when the catalogue sets no cap', async () => {
		// Given twelve sets listed in one request, under no cap set
		const { esClient, flight } = createStubEngine();
		const resolvers = resolversWith();
		const context = contextOf({ esClient, filter: resourceOf(['A']) });

		// When all are sized at once, Then the engine never had more than five searches open
		await Promise.all(
			Array.from({ length: 12 }, (_, index) =>
				resolvers.setsNode.size(savedSet({ id: `s${index}` }), {}, context),
			),
		);
		assert.equal(flight.peak, 5);
	});

	test('keeps the cap apart between two requests', async () => {
		// Given two requests, each sizing twelve sets under a cap of two
		const { esClient, flight } = createStubEngine();
		const resolvers = resolversWith({ maxConcurrentSearches: 2 });
		const sizeAll = (context: unknown) =>
			Promise.all(
				Array.from({ length: 12 }, (_, index) =>
					resolvers.setsNode.size(savedSet({ id: `s${index}` }), {}, context),
				),
			);

		// When both run at once, Then the engine has up to two searches from each request open
		await Promise.all([
			sizeAll(contextOf({ esClient, filter: resourceOf(['A']) })),
			sizeAll(contextOf({ esClient, filter: resourceOf(['A']) })),
		]);
		assert.equal(flight.peak, 4);
	});

	test('refuses a cap that is not a positive integer when the resolvers are created', () => {
		for (const cap of [0, -1, 2.5, '7' as unknown as number]) {
			assert.throws(() => resolversWith({ maxConcurrentSearches: cap }));
		}
	});
});

suite('createScopedSetsResolvers sqon of a listed set', () => {
	test("gives an unowned set's filter to a reader reaching every record it lists", async () => {
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();

		// s1 holds p1 and p2, both of resource A
		assert.deepEqual(
			await resolvers.setsNode.sqon(
				savedSet({ id: 's1' }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			{ op: 'in' },
		);
	});

	test("withholds an unowned set's filter from a reader reaching only part of it", async () => {
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();

		// s2 holds p3, which is of resource B
		assert.equal(
			await resolvers.setsNode.sqon(
				savedSet({ id: 's2' }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			null,
		);
	});

	test("gives a principal's own set's filter to its creator at partial reach", async () => {
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();
		const own = savedSet({ attribution: 'principal', id: 's2', userId: 'u1' });

		assert.deepEqual(
			await resolvers.setsNode.sqon(
				own,
				{},
				contextOf({ esClient, filter: resourceOf(['A']), requester: { id: 'u1', kind: 'principal' } }),
			),
			{ op: 'in' },
		);
	});

	test("withholds a principal-attributed set's filter from a reader reaching only part of it, where no requester is given", async () => {
		// Given a set attributed to a principal, read by a router given no requester, so there is no creator to give it to
		const { esClient } = createStubEngine();
		const resolvers = resolversWith({ owned: false });

		// When a reader reaching only part of it reads its filter, Then the reach gate withholds it
		assert.equal(
			await resolvers.setsNode.sqon(
				savedSet({ attribution: 'principal', id: 's2', userId: 'u1' }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			null,
		);
	});

	test('rejects the sqon and the size of an unowned set when the engine refuses its lookup or a chunk search', async () => {
		// Given an unowned set whose lookup the engine refuses, and an unowned set on a shared field whose chunk counts it refuses
		const lookupRefused = createStubEngine({ refuse: () => true });
		const chunkRefused = createStubEngine({
			refuse: (body) => Array.isArray(Object.values<unknown>(body.query?.terms ?? {})[0]),
		});
		const resolvers = resolversWith();
		const cases = [
			{ esClient: lookupRefused.esClient, set: savedSet({ id: 's2' }) },
			{ esClient: chunkRefused.esClient, set: savedSet({ id: 'shared', path: 'resource', size: 2 }) },
		];

		// When each is read, Then both its filter and its size reject, serving nothing
		for (const { esClient, set } of cases) {
			const context = contextOf({ esClient, filter: resourceOf(['A']) });

			await assert.rejects(resolvers.setsNode.sqon(set, {}, context));
			await assert.rejects(resolvers.setsNode.size(set, {}, context));
		}
	});

	test("withholds a principal's own set's filter from another principal, even at full reach", async () => {
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();
		const own = savedSet({ attribution: 'principal', id: 's2', userId: 'u1' });

		assert.equal(
			await resolvers.setsNode.sqon(
				own,
				{},
				contextOf({
					esClient,
					filter: includeEverything(undefined),
					requester: { id: 'u2', kind: 'principal' },
				}),
			),
			null,
		);
	});
});

/** The `info` a resolver receives for the first field of a query, as the executor builds it. */
const infoOf = (query: string) => {
	const operation = parse(query).definitions[0] as OperationDefinitionNode;

	return {
		fieldNodes: [operation.selectionSet.selections[0] as FieldNode],
		fragments: {},
		operation,
		variableValues: {},
	};
};

suite('createScopedSetsResolvers hits of a page of sets', () => {
	test('loads no ids from the sets index for a page of sets unless the client selected them', async () => {
		const searches: { _source?: string[] }[] = [];
		const esClient = {
			search: async (request: { _source?: string[] }) => {
				searches.push(request);

				return {
					body: {
						_shards: { failed: 0, successful: 1, total: 1 },
						hits: { hits: [], total: { relation: 'eq', value: 0 } },
						timed_out: false,
					},
				};
			},
		};
		const resolvers = resolversWith();
		const context = contextOf({ esClient, filter: includeEverything(undefined) });

		await resolvers.sets.hits({}, {}, context, infoOf('{ hits { edges { node { size } } } }'));
		await resolvers.sets.hits({}, {}, context, infoOf('{ hits { edges { node { ids size } } } }'));

		assert.equal(searches[0]?._source?.includes('ids'), false);
		assert.equal(searches[1]?._source?.includes('ids'), true);
	});
});

suite('createScopedSetsResolvers checks of a set saved on a shared field', () => {
	test('sizes a set saved on a shared field by one lookup, one get and its chunks, when the client selects no ids', async () => {
		// Given a set of the values A and B on resource, read by a reader granted only A
		const { esClient, log } = createStubEngine();
		const resolvers = resolversWith();

		// When its size is read, Then the set's ids are fetched by its id and checked, and two records of three are reached
		assert.equal(
			await resolvers.setsNode.size(
				savedSet({ id: 'shared', path: 'resource', size: 2 }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			1,
		);
		assert.deepEqual(log, ['search', 'get shared', 'search', 'search']);
	});

	test('withholds an unowned set saved on a shared field from a reader reaching only part of it', async () => {
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();

		assert.equal(
			await resolvers.setsNode.sqon(
				savedSet({ id: 'shared', path: 'resource', size: 2 }),
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			),
			null,
		);
	});

	test('sizes a set of 65,537 ids on _id by its chunks, fetched by its id with no lookup', async () => {
		// Given a set of 65,537 ids, one more than a terms lookup reads, in a catalogue whose records are three
		const { esClient, log } = createStubEngine();
		const resolvers = resolversWith();

		// When its size and ids are read by a reader granted only A, Then one get runs, seven counts and, since the
		// first chunk differs, seven fetches of every chunk, and the set is served as p1 and p2 alone
		const set = savedSet({ id: 'big', path: '_id', size: LARGE_SET.length });
		const context = contextOf({ esClient, filter: resourceOf(['A']) });
		const size = await resolvers.setsNode.size(set, {}, context);
		const ids: string[] = await resolvers.setsNode.ids(set, {}, context);

		assert.deepEqual(log, ['get big', ...Array.from({ length: 14 }, () => 'search')]);
		assert.deepEqual(ids, ['p1', 'p2']);
		assert.equal(size, 2);
	});

	test('sizes a set of 12,000 ids on _id as the length of the ids served, when its stale ids sit in a chunk that agrees', async () => {
		// Given a set of 12,000 ids of which three are records, and a reader granted only A, who reaches two of them
		const { esClient } = createStubEngine();
		const resolvers = resolversWith();
		const set = savedSet({ id: 'wide', path: '_id', size: WIDE_SET.length });
		const context = contextOf({ esClient, filter: resourceOf(['A']) });

		// When its size and ids are read, Then the size is the length of the ids served, and only p1 and p2 are served
		const size = await resolvers.setsNode.size(set, {}, context);
		const ids: string[] = await resolvers.setsNode.ids(set, {}, context);

		assert.deepEqual(ids, ['p1', 'p2']);
		assert.equal(size, ids.length);
	});
});

suite('createScopedSetsResolvers provenance of a listed set', () => {
	for (const field of ['provenance', 'provenanceSemantics']) {
		test(`gives no reader a set's ${field}, however its records are narrowed`, async () => {
			// Given a set stored with its provenance and their semantics, and a reader whose filter reaches part of its records
			const { esClient } = createStubEngine();
			const resolvers = resolversWith();
			const stored = savedSet({
				id: 's1',
				provenance: ['A', 'A:global.controlled'],
				provenanceSemantics: 'semantics-r7',
			});

			// When the reader is given the field
			const given = await resolvers.setsNode[field](
				stored,
				{},
				contextOf({ esClient, filter: resourceOf(['A']) }),
			);

			// Then no value is given, as the stored set's userId is given to no reader
			assert.equal(given, null);
		});
	}
});

suite('createScopedSetsResolvers reads of a stored set without its provenance', () => {
	test('sends a query excluding provenance and provenanceSemantics from _source, answers each null, and logs no multi-value warning for a set storing several entries', async () => {
		// Given a stored set holding several provenance entries and their semantics, and a client selecting both
		const stored = {
			attribution: 'unattributed',
			ids: ['p1', 'p2', 'p3'],
			path: '_id',
			provenance: ['A', 'A:global.controlled', 'B', 'B:global.unmarked'],
			provenanceSemantics: 'semantics-r7',
			size: 3,
			sqon: { op: 'in' },
			type: 'record',
		};
		const requests: { _source?: string[] }[] = [];
		// An engine answering each hit with the fields its request names, as the engine does
		const esClient = {
			search: async (request: { _source?: string[] }) => {
				requests.push(request);
				const named = request._source ?? Object.keys(stored);
				const source = Object.fromEntries(Object.entries(stored).filter(([key]) => named.includes(key)));

				return {
					body: {
						_shards: { failed: 0, successful: 1, total: 1 },
						hits: { hits: [{ _id: 's1', _source: source }], total: { relation: 'eq', value: 1 } },
						timed_out: false,
					},
				};
			},
		};
		const resolvers = resolversWith();
		const context = contextOf({ esClient, filter: includeEverything(undefined) });
		const warnings: string[] = [];
		const warned = mock.method(console, 'warn', (...args: unknown[]) => {
			warnings.push(args.map(String).join(' '));
		});

		try {
			// When the page is answered, with the client's selection of provenance and provenanceSemantics
			const page = await resolvers.sets.hits(
				{},
				{},
				context,
				infoOf('{ hits { edges { node { provenance provenanceSemantics } } } }'),
			);
			await page.edges();
		} finally {
			warned.mock.restore();
		}

		// Then the request leaves both out of _source, each answer is null, and no multi-value warning is logged
		assert.equal(requests.length, 1);
		assert.equal(requests[0]?._source?.includes('provenance'), false);
		assert.equal(requests[0]?._source?.includes('provenanceSemantics'), false);
		assert.equal(await resolvers.setsNode.provenance({}, {}, context), null);
		assert.equal(await resolvers.setsNode.provenanceSemantics({}, {}, context), null);
		assert.deepEqual(
			warnings.filter((line) => line.includes('held multiple values')),
			[],
		);
	});

	test('fetches a stored set by a get excluding its provenance and provenanceSemantics, when its ids are needed without the client selecting them', async () => {
		// Given a set saved on a shared field, whose ids are fetched by its id
		const { esClient: engine } = createStubEngine();
		const gets: { _source_excludes?: string[]; id: string }[] = [];
		const esClient = {
			...engine,
			get: async (request: { _source_excludes?: string[]; id: string }) => {
				gets.push(request);

				return engine.get(request);
			},
		};
		const resolvers = resolversWith();

		// When the set's size is read, Then its stored document is fetched without its provenance or their semantics
		await resolvers.setsNode.size(
			savedSet({ id: 'shared', path: 'resource', size: 2 }),
			{},
			contextOf({ esClient, filter: resourceOf(['A']) }),
		);

		assert.equal(gets.length, 1);
		assert.deepEqual(gets[0]?._source_excludes, ['provenance', 'provenanceSemantics']);
	});

	test('sends no top hit of a sets aggregation a request for its provenance or provenanceSemantics, named or not', async () => {
		// Given clients asking a top hit of the path's buckets for the provenance, for provenanceSemantics, and for no source
		const requests: Record<string, any>[] = [];
		const esClient = {
			search: async (request: Record<string, any>) => {
				requests.push(request.body);

				return {
					body: {
						_shards: { failed: 0, successful: 1, total: 1 },
						aggregations: {},
						hits: { hits: [], total: { relation: 'eq', value: 0 } },
						timed_out: false,
					},
				};
			},
		};
		const resolvers = resolversWith();
		const context = contextOf({ esClient, filter: includeEverything(undefined) });

		// When each is answered
		await resolvers.sets.aggregations(
			{},
			{},
			context,
			infoOf('{ aggregations { path { buckets { top_hits(_source: ["provenance"], size: 1) } } } }'),
		);
		await resolvers.sets.aggregations(
			{},
			{},
			context,
			infoOf('{ aggregations { path { buckets { top_hits(_source: ["provenanceSemantics"], size: 1) } } } }'),
		);
		await resolvers.sets.aggregations(
			{},
			{},
			context,
			infoOf('{ aggregations { path { buckets { top_hits(size: 1) } } } }'),
		);

		// Then no top hits asks the engine for provenance or provenanceSemantics
		const topHitsSources = requests.map((body) => JSON.stringify(body.aggs ?? {}));

		assert.equal(topHitsSources.length, 3);
		assert.ok(
			topHitsSources.every((aggs) => aggs.includes('top_hits')),
			topHitsSources.join('\n'),
		);
		assert.ok(
			topHitsSources.every((aggs) => aggs.includes('"excludes":["provenance","provenanceSemantics"]')),
			topHitsSources.join('\n'),
		);
	});
});
