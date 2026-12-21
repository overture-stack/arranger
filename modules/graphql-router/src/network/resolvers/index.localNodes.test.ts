import assert from 'node:assert/strict';
import { after, before, mock, suite, test } from 'node:test';

import { makeExecutableSchema } from '@graphql-tools/schema';
import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import express from 'express';
import { graphql } from 'graphql';
import { GraphQLJSON } from 'graphql-type-json';

import { withNetworkServerSideFilter } from '#accessControl/networkServerSideFilter.js';
import { restrictingFilter } from '#accessControl/serverSideFilters.fixture.js';
import { withLoopbackServer } from '#loopbackServer.fixture.js';
import getAggregationsResolver from '#mapping/resolveAggregations.js';
import getHitsResolver from '#mapping/resolveHits.js';
import arrangerRouter from '#router.js';
import type { SearchClient } from '#searchClient/index.js';

/*
 * A local node in network search applies the server-side filter evaluated for network search as well as its
 * catalogue's own, and checks only the client's filter. Network search hands its filter to the local node's
 * resolvers in a slot no client can set; without that slot, a catalogue's resolvers compose what they always have.
 */

type StoredDocument = { _id: string; _source: Record<string, string> };
type Clause = Record<string, unknown>;
type Aggregation = Record<string, unknown>;

const DOCUMENTS: StoredDocument[] = [
	{ _id: 'DO_01', _source: { consent: 'general', donor_id: 'DO_01', study: 'A' } },
	{ _id: 'DO_02', _source: { consent: 'restricted', donor_id: 'DO_02', study: 'A' } },
	{ _id: 'DO_03', _source: { consent: 'general', donor_id: 'DO_03', study: 'B' } },
	{ _id: 'DO_04', _source: { consent: 'restricted', donor_id: 'DO_04', study: 'B' } },
];

const PROPERTIES = { consent: { type: 'keyword' }, donor_id: { type: 'keyword' }, study: { type: 'keyword' } };

const asClauses = (clauses: unknown): Clause[] =>
	clauses === undefined ? [] : ((Array.isArray(clauses) ? clauses : [clauses]) as Clause[]);

/**
 * Whether `document` meets `clause`, for the `bool` and `terms` clauses a flat keyword filter compiles to. Any other
 * clause throws, so an unexpected query fails the test rather than matching everything.
 */
const documentMatches = (clause: Clause | undefined, document: StoredDocument): boolean => {
	if (clause === undefined || Object.keys(clause).length === 0) {
		return true;
	}

	const [kind] = Object.keys(clause);
	const body = clause[kind ?? ''] as Clause;

	if (kind === 'bool') {
		const required = [...asClauses(body.must), ...asClauses(body.filter)];
		const optional = asClauses(body.should);

		return (
			required.every((each) => documentMatches(each, document)) &&
			!asClauses(body.must_not).some((each) => documentMatches(each, document)) &&
			(optional.length === 0 || optional.some((each) => documentMatches(each, document)))
		);
	}

	if (kind === 'terms') {
		const [fieldName] = Object.keys(body).filter((key) => key !== 'boost');
		const wanted = (body[fieldName ?? ''] as unknown[]).map(String);
		const value = fieldName === '_id' ? document._id : document._source[fieldName ?? ''];

		return value !== undefined && wanted.includes(value);
	}

	throw new Error(`the stub search engine cannot evaluate a "${kind}" clause: ${JSON.stringify(clause)}`);
};

/** Answers `aggregations` over `documents` for the terms, missing, global and filter aggregations facets build. */
const aggregate = (
	aggregations: Record<string, Aggregation>,
	documents: StoredDocument[],
	everyDocument: StoredDocument[],
): Record<string, unknown> =>
	Object.fromEntries(
		Object.entries(aggregations).map(([name, aggregation]) => {
			if ('global' in aggregation) {
				const inner = (aggregation.aggs ?? {}) as Record<string, Aggregation>;
				return [name, { doc_count: everyDocument.length, ...aggregate(inner, everyDocument, everyDocument) }];
			}

			if ('filter' in aggregation) {
				const kept = documents.filter((document) => documentMatches(aggregation.filter as Clause, document));
				const inner = (aggregation.aggs ?? {}) as Record<string, Aggregation>;
				return [name, { doc_count: kept.length, ...aggregate(inner, kept, everyDocument) }];
			}

			if ('terms' in aggregation) {
				const { field } = aggregation.terms as { field: string };
				const counts = documents.reduce<Record<string, number>>((tally, document) => {
					const value = document._source[field];
					return value === undefined ? tally : { ...tally, [value]: (tally[value] ?? 0) + 1 };
				}, {});
				const buckets = Object.entries(counts)
					.map(([key, doc_count]) => ({ doc_count, key }))
					.sort((first, second) => (first.key < second.key ? -1 : 1));
				return [name, { buckets }];
			}

			if ('missing' in aggregation) {
				const { field } = aggregation.missing as { field: string };
				return [
					name,
					{ doc_count: documents.filter((document) => document._source[field] === undefined).length },
				];
			}

			throw new Error(`the stub search engine cannot answer the aggregation ${JSON.stringify(aggregation)}`);
		}),
	);

/** A search engine answering every search from `DOCUMENTS`, recording each search's body. */
const createSearchEngine = (): { client: SearchClient; searchBodies: Clause[] } => {
	const searchBodies: Clause[] = [];

	return {
		client: {
			cat: { aliases: async () => ({ body: [] }) },
			indices: {
				getMapping: async ({ index }: { index: string }) => ({
					body: { [index]: { mappings: { properties: PROPERTIES } } },
				}),
			},
			search: async ({ body = {} }: { body?: Clause }) => {
				searchBodies.push(structuredClone(body));
				const matched = DOCUMENTS.filter((document) =>
					documentMatches(body.query as Clause | undefined, document),
				);

				return {
					body: {
						aggregations: aggregate((body.aggs ?? {}) as Record<string, Aggregation>, matched, DOCUMENTS),
						hits: { hits: matched.map((document) => ({ ...document })), total: { value: matched.length } },
					},
				};
			},
		} as unknown as SearchClient,
		searchBodies,
	};
};

const CATALOGUE_TYPE = {
	config: {},
	extendedFields: [],
	index: 'donor_index',
	mapping: PROPERTIES,
	name: 'donor',
	nested_fieldNames: [],
};

/** Permits every record: a catalogue filter that, alone, narrows nothing. */
const BOTH_STUDIES = restrictingFilter({ fieldName: 'study', values: ['A', 'B'] });
const STUDY_A = restrictingFilter({ fieldName: 'study', values: ['A'] });
const GENERAL_CONSENT = { content: { fieldName: 'consent', value: ['general'] }, op: 'in' };

/*
 * The clauses the filters above compile to. The compiler folds an `and` directly inside an `and` into it, so the
 * composed filter `and[client, server-side]` compiles to one `must` listing the clauses of both.
 */
const COMPILED_DONOR_DO_01 = { terms: { boost: 0, donor_id: ['DO_01'] } };
const COMPILED_GENERAL_CONSENT = { terms: { boost: 0, consent: ['general'] } };
const COMPILED_STUDY_A = { terms: { boost: 0, study: ['A'] } };

const AGGREGATIONS_QUERY = `query ($filters: JSON, $filterThemselves: Boolean) {
	aggregations(filters: $filters, aggregations_filter_themselves: $filterThemselves) {
		study { buckets { key doc_count } }
	}
}`;

/**
 * The catalogue's own hits and aggregations resolvers, behind fields that hand them `networkServerSideFilter` as
 * network search does, or hand them the client's arguments alone where it is left out.
 */
const buildCatalogue = ({
	getServerSideFilter,
	networkServerSideFilter,
}: {
	getServerSideFilter: GetServerSideFilterFn<unknown>;
	networkServerSideFilter?: unknown;
}) => {
	const engine = createSearchEngine();
	const handOver = <Args extends object>(args: Args) =>
		networkServerSideFilter === undefined ? args : withNetworkServerSideFilter(args, networkServerSideFilter);
	const hits = getHitsResolver({ getServerSideFilter, Parallel: undefined, type: CATALOGUE_TYPE });
	const aggregations = getAggregationsResolver({ getServerSideFilter, type: CATALOGUE_TYPE });
	const schema = makeExecutableSchema({
		resolvers: {
			JSON: GraphQLJSON,
			Query: {
				aggregations: (root, args, context, info) => aggregations(root, handOver(args), context, info),
				hits: (root, args, context, info) => hits(root, handOver(args), context, info),
			},
		},
		typeDefs: `
			scalar JSON
			type Bucket { doc_count: Int, key: String }
			type Aggregations { buckets: [Bucket] }
			type AggregationsMap { study: Aggregations }
			type Hits { total: Int }
			type Query {
				aggregations(aggregations_filter_themselves: Boolean, filters: JSON): AggregationsMap
				hits(filters: JSON): Hits
			}
		`,
	});

	const run = async (source: string, variableValues: Record<string, unknown> = {}) => {
		const result = await graphql({ contextValue: { esClient: engine.client }, schema, source, variableValues });
		assert.equal(result.errors, undefined, JSON.stringify(result.errors));
		// As plain objects: GraphQL builds its results without a prototype.
		return JSON.parse(JSON.stringify(result.data)) as Record<
			string,
			{ study?: { buckets: unknown }; total?: number }
		>;
	};

	return { run, searchBodies: engine.searchBodies };
};

suite(
	"a local node in network search applies the server-side filter evaluated for network search as well as its catalogue's own",
	() => {
		test("composes the client's filter, the catalogue's own and network search's under one and", async () => {
			// Given a catalogue permitting study A, handed network search's filter permitting general consent
			const { run, searchBodies } = buildCatalogue({
				getServerSideFilter: STUDY_A,
				networkServerSideFilter: GENERAL_CONSENT,
			});

			// When its hits are read under a client filter
			await run('query ($filters: JSON) { hits(filters: $filters) { total } }', {
				filters: { content: [{ content: { fieldName: 'donor_id', value: ['DO_01'] }, op: 'in' }], op: 'and' },
			});

			// Then the search query is the three filters, and nothing more
			assert.deepEqual(
				searchBodies.map(({ query }) => query),
				[{ bool: { must: [COMPILED_DONOR_DO_01, COMPILED_STUDY_A, COMPILED_GENERAL_CONSENT] } }],
			);
		});

		test('narrows the hits to the records both filters permit', async () => {
			// Given a catalogue permitting every record, handed network search's filter permitting general consent
			const { run } = buildCatalogue({
				getServerSideFilter: BOTH_STUDIES,
				networkServerSideFilter: GENERAL_CONSENT,
			});

			// When its hits are counted with no client filter
			const data = await run('{ hits { total } }');

			// Then only the records under general consent are counted
			assert.equal(data.hits?.total, 2);
		});

		test('narrows the buckets of a facet that filters itself to the records both filters permit', async () => {
			// Given a catalogue permitting study A, handed network search's filter permitting general consent
			const { run } = buildCatalogue({ getServerSideFilter: STUDY_A, networkServerSideFilter: GENERAL_CONSENT });

			// When the study facet is read, filtering itself
			const data = await run(AGGREGATIONS_QUERY, { filterThemselves: true });

			// Then it counts the one record in study A under general consent
			assert.deepEqual(data.aggregations?.study?.buckets, [{ doc_count: 1, key: 'A' }]);
		});

		test('narrows the buckets of a facet that does not filter itself to the records both filters permit', async () => {
			// Given a catalogue permitting every record, handed network search's filter permitting general consent
			const { run } = buildCatalogue({
				getServerSideFilter: BOTH_STUDIES,
				networkServerSideFilter: GENERAL_CONSENT,
			});

			// When the study facet is read, not filtering itself, beside a client filter on study
			const data = await run(AGGREGATIONS_QUERY, {
				filters: { content: [{ content: { fieldName: 'study', value: ['A'] }, op: 'in' }], op: 'and' },
				filterThemselves: false,
			});

			// Then every study is counted, but only its records under general consent
			assert.deepEqual(data.aggregations?.study?.buckets, [
				{ doc_count: 1, key: 'A' },
				{ doc_count: 1, key: 'B' },
			]);
		});
	},
);

suite("without network search's filter, a catalogue's resolvers compose the client's filter and their own", () => {
	const CLIENT_FILTER = { content: [{ content: { fieldName: 'donor_id', value: ['DO_01'] }, op: 'in' }], op: 'and' };

	test("searches hits with the client's filter and the catalogue's own, under one must", async () => {
		// Given a catalogue permitting study A, handed no filter from network search
		const { run, searchBodies } = buildCatalogue({ getServerSideFilter: STUDY_A });

		// When its hits are read under a client filter
		await run('query ($filters: JSON) { hits(filters: $filters) { total } }', { filters: CLIENT_FILTER });

		// Then the search query is the two filters, and nothing more
		assert.deepEqual(
			searchBodies.map(({ query }) => query),
			[{ bool: { must: [COMPILED_DONOR_DO_01, COMPILED_STUDY_A] } }],
		);
	});

	test("restates the catalogue's own filter alone in a facet that does not filter itself", async () => {
		// Given a catalogue permitting study A, handed no filter from network search
		const { run, searchBodies } = buildCatalogue({ getServerSideFilter: STUDY_A });

		// When the study facet is read, not filtering itself, under a client filter on study
		await run(AGGREGATIONS_QUERY, {
			filters: { content: [{ content: { fieldName: 'study', value: ['B'] }, op: 'in' }], op: 'and' },
			filterThemselves: false,
		});

		// Then the search query is the two filters, and the facet restates the catalogue's filter alone
		const [body] = searchBodies;
		assert.deepEqual(body?.query, { bool: { must: [{ terms: { boost: 0, study: ['B'] } }, COMPILED_STUDY_A] } });
		assert.deepEqual(
			(body?.aggs as Record<string, { aggs: Record<string, { filter: unknown }> }>)['study:global']?.aggs[
				'study:filtered'
			]?.filter,
			COMPILED_STUDY_A,
		);
	});
});

const CONSOLE_METHODS = ['debug', 'error', 'info', 'log', 'warn'] as const;

/** Keeps the router's logging out of the test output. */
const silenceConsole = (): (() => void) => {
	const mocks = CONSOLE_METHODS.map((method) => mock.method(console, method, () => undefined));

	return () => mocks.forEach((mocked) => mocked.mock.restore());
};

/** A router serving the `donor` catalogue, and network search with that catalogue as its local node. */
const buildRouterApp = async (getServerSideFilter: GetServerSideFilterFn<unknown>) => {
	const engine = createSearchEngine();
	const router = await arrangerRouter({
		configs: {
			documentType: 'donor',
			esIndex: 'donor_index',
			network: { localNode: { displayName: 'local node' }, remoteNodes: [] },
		},
		esClient: engine.client,
		getServerSideFilter: getServerSideFilter as GetServerSideFilterFn<never>,
	});

	return { app: express().use(router), searchBodies: engine.searchBodies };
};

/** How many times `body` holds `clause`, anywhere in it. */
const occurrencesIn = (body: unknown, clause: unknown): number => {
	const text = JSON.stringify(body);
	const needle = JSON.stringify(clause);

	return text.split(needle).length - 1;
};

suite('network search hands its local node the server-side filter it evaluated, in a slot no client can set', () => {
	let restoreConsole: () => void = () => undefined;
	let built: Awaited<ReturnType<typeof buildRouterApp>> | undefined;

	before(async () => {
		restoreConsole = silenceConsole();
		built = await buildRouterApp(STUDY_A);
	});

	after(() => restoreConsole());

	test("applies network search's filter beside the catalogue's own on the local node's hits and aggregations", async () => {
		// Given a router whose server-side filter permits study A
		const { app, searchBodies } = built ?? assert.fail('the router was not built');
		const searchesBefore = searchBodies.length;

		// When network search reads the local node's hits and aggregations
		await withLoopbackServer(app, (request) =>
			request.post('/graphql').send({
				query: '{ network { nodes { hits name status } aggregations { study { buckets { key doc_count } } } } }',
			}),
		);

		// Then each of the local node's searches holds the filter twice: the catalogue's own, and network search's
		const localSearches = searchBodies.slice(searchesBefore);
		assert.equal(localSearches.length, 2);
		localSearches.forEach((body) =>
			assert.equal(occurrencesIn(body.query, { terms: { study: ['A'], boost: 0 } }), 2, JSON.stringify(body)),
		);
	});

	test("follows network search's filter on the local node's hits and buckets where it is stricter than the catalogue's own", async () => {
		// Given a callback permitting both studies on the catalogue's own read paths and study A on network search
		const stricterForNetwork: GetServerSideFilterFn<unknown> = (context, details) =>
			details?.readPath === 'network' ? STUDY_A(context, details) : BOTH_STUDIES(context, details);
		const { app } = await buildRouterApp(stricterForNetwork);

		// When network search reads the local node's hits and a facet on study
		const response = await withLoopbackServer(app, (request) =>
			request.post('/graphql').send({
				query: '{ network { nodes { hits name } aggregations { study { buckets { key doc_count } } } } }',
			}),
		);

		// Then the local node holds only study A's records, and the facet counts only study A
		const { aggregations, nodes } = response.body.data.network;
		assert.deepEqual(
			nodes.map(({ hits }: { hits: number }) => hits),
			[2],
		);
		assert.deepEqual(aggregations.study.buckets, [{ doc_count: 2, key: 'A' }]);
	});

	test('refuses an argument no read path declares, whatever its name, before any search', async () => {
		// Given a router whose server-side filter permits study A
		const { app, searchBodies } = built ?? assert.fail('the router was not built');
		const searchesBefore = searchBodies.length;

		// When a client names the slot as an argument of hits and of network search
		const responses = await Promise.all(
			[
				'{ donor { hits(networkServerSideFilter: {}) { total } } }',
				'{ network(networkServerSideFilter: {}) { nodes { hits } } }',
			].map((query) => withLoopbackServer(app, (request) => request.post('/graphql').send({ query }))),
		);

		// Then each request is refused as invalid, and nothing was searched
		responses.forEach((response) =>
			assert.equal(response.body?.errors?.[0]?.extensions?.code, 'GRAPHQL_VALIDATION_FAILED', response.text),
		);
		assert.equal(searchBodies.length, searchesBefore);
	});

	test('applies no filter a client sends under a variable or a filter key named like the slot', async () => {
		// Given a router whose server-side filter permits study A, and a filter naming a study no record holds
		const { app, searchBodies } = built ?? assert.fail('the router was not built');
		const searchesBefore = searchBodies.length;
		const smuggled = { content: { fieldName: 'study', value: ['smuggled'] }, op: 'in' };
		const filters = {
			content: [{ content: { fieldName: 'donor_id', value: ['DO_01'] }, op: 'in' }],
			networkServerSideFilter: smuggled,
			op: 'and',
			'Symbol(networkServerSideFilter)': smuggled,
		};

		// When a client sends it under those names, to hits and to network search
		await Promise.all(
			[
				'query ($filters: JSON) { donor { hits(filters: $filters) { total } } }',
				'query ($filters: JSON) { network(filters: $filters) { nodes { hits name status } } }',
			].map((query) =>
				withLoopbackServer(app, (request) =>
					request.post('/graphql').send({
						query,
						variables: {
							filters,
							networkServerSideFilter: smuggled,
							'Symbol(networkServerSideFilter)': smuggled,
						},
					}),
				),
			),
		);

		// Then no search holds the client's smuggled filter
		const searchesMade = searchBodies.slice(searchesBefore);
		assert.ok(searchesMade.length > 0);
		searchesMade.forEach((body) => assert.ok(!JSON.stringify(body).includes('smuggled'), JSON.stringify(body)));
	});
});
