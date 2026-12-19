import assert from 'node:assert/strict';
import { after, before, mock, suite, test } from 'node:test';

import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';
import { readSqon } from '@overture-stack/sqon';
import express from 'express';
import type supertest from 'supertest';

import { restrictingFilter } from '#accessControl/serverSideFilters.fixture.js';
import { withLoopbackServer } from '#loopbackServer.fixture.js';
import arrangerRouter from '#router.js';
import type { SearchClient } from '#searchClient/index.js';

/*
 * Every read path taking a client's filter follows one rule. Where client filters are disabled, nothing is checked.
 * `null`, an absent filter and `{}` mean no filter: they apply nothing and are never refused. Anything else is read
 * against SQON's schema, and one the schema refuses is refused the same way on every path: as the client's own
 * mistake, with the rule the filter broke, before any search. A filter the schema accepts, a lone condition at the
 * root included, is never refused, and the server-side filter is never read as the client's.
 */

type Searches = unknown[];

/** How a read path answered one request. */
type Answer = {
	/** Whether the request was refused as the client's own mistake: `BAD_USER_INPUT`, or `400` from `/download`. */
	isClientMistake: boolean;
	/** Whether the request was served, with no error anywhere in it, a network node's included. */
	isServed: boolean;
	message: string | undefined;
};

type GraphQLErrorBody = { extensions?: { code?: string }; message: string };

const leaf = (op: string, content: unknown): { content: unknown; op: string } => ({ content, op });

const FLAT_PROPERTIES = {
	age: { type: 'integer' },
	donor_id: { type: 'keyword' },
	study: { type: 'keyword' },
};

/**
 * A search engine answering every search with no documents, recording each search's parameters.
 *
 * @param properties the index mapping's top-level properties.
 */
const createSearchEngine = (properties: Record<string, unknown>): { client: SearchClient; searches: Searches } => {
	const searches: Searches = [];

	return {
		client: {
			cat: { aliases: async () => ({ body: [] }) },
			index: async () => ({ body: { result: 'created' } }),
			indices: {
				getMapping: async ({ index }: { index: string }) => ({
					body: {
						[index]: { mappings: { properties } },
					},
				}),
			},
			search: async (params: unknown) => {
				searches.push(structuredClone(params));
				return { body: { aggregations: {}, hits: { hits: [], total: { value: 0 } } } };
			},
		} as unknown as SearchClient,
		searches,
	};
};

const CONSOLE_METHODS = ['debug', 'error', 'info', 'log', 'warn'] as const;

/** Keeps the router's logging out of the test output for the whole file. */
const silenceConsole = (): (() => void) => {
	const mocks = CONSOLE_METHODS.map((method) => mock.method(console, method, () => undefined));

	return () => mocks.forEach((mocked) => mocked.mock.restore());
};

/**
 * A router serving the `donor` catalogue, saved sets and network search with itself as the local node.
 *
 * @param getServerSideFilter typed as returning anything, as a deployment's callback written in JavaScript can.
 * @param options.configs configuration added to the catalogue's own.
 * @param options.properties the index mapping's top-level properties.
 */
const buildApp = async (
	getServerSideFilter: (context: never) => unknown,
	{
		configs = {},
		properties = FLAT_PROPERTIES,
	}: { configs?: Record<string, unknown>; properties?: Record<string, unknown> } = {},
): Promise<{ app: express.Express; searches: Searches }> => {
	const engine = createSearchEngine(properties);
	const router = await arrangerRouter({
		configs: {
			documentType: 'donor',
			enableSets: true,
			esIndex: 'donor_index',
			network: { localNode: { displayName: 'local node' }, remoteNodes: [] },
			...configs,
		},
		esClient: engine.client,
		getServerSideFilter: getServerSideFilter as GetServerSideFilterFn<never>,
	});

	return { app: express().use(router), searches: engine.searches };
};

const answerFromGraphQL = (response: supertest.Response): Answer => {
	const errors: GraphQLErrorBody[] = response.body?.errors ?? [];
	const nodes: { status: string }[] = response.body?.data?.network?.nodes ?? [];

	return {
		isClientMistake: errors[0]?.extensions?.code === 'BAD_USER_INPUT',
		isServed: response.status === 200 && errors.length === 0 && nodes.every(({ status }) => status === 'OK'),
		message: errors[0]?.message,
	};
};

/** Sends `query` with the filter as the variable named `variableName`, left out when the filter is undefined. */
const graphQLPath =
	(query: string, variableName: string) =>
	async (app: express.Express, filter: unknown): Promise<Answer> =>
		answerFromGraphQL(
			await withLoopbackServer(app, (request) =>
				request.post('/graphql').send({ query, variables: { [variableName]: filter } }),
			),
		);

const DOWNLOAD_COLUMNS = [
	{ accessor: 'donor_id', displayName: 'Donor', fieldName: 'donor_id', show: true, type: 'keyword' },
];

const downloadPath = async (app: express.Express, filter: unknown): Promise<Answer> => {
	const response = await withLoopbackServer(app, (request) =>
		request
			.post('/download')
			.type('form')
			.send({
				params: JSON.stringify({
					files: [{ columns: DOWNLOAD_COLUMNS, fileName: 'donors.tsv', fileType: 'tsv', sqon: filter }],
				}),
			}),
	);

	return {
		isClientMistake: response.status === 400,
		isServed: response.status === 200,
		message: response.status === 200 ? undefined : response.text,
	};
};

/** Each read path taking a client's filter, sending one filter in the place a client puts it. */
const READ_PATHS = {
	"a bucket's filter_by_term": graphQLPath(
		'query ($filter: JSON) { donor { aggregations { study { buckets { key filter_by_term(filter: $filter) } } } } }',
		'filter',
	),
	aggregations: graphQLPath(
		'query ($filters: JSON) { donor { aggregations(filters: $filters) { study { buckets { key doc_count } } } } }',
		'filters',
	),
	download: downloadPath,
	hits: graphQLPath('query ($filters: JSON) { donor { hits(filters: $filters) { total } } }', 'filters'),
	'network search': graphQLPath(
		'query ($filters: JSON) { network(filters: $filters) { nodes { errors hits name status } } }',
		'filters',
	),
	'saved sets': graphQLPath(
		'mutation ($sqon: JSON!) { saveSet(type: donor, sqon: $sqon, path: "donor_id") { size } }',
		'sqon',
	),
} satisfies Record<string, (app: express.Express, filter: unknown) => Promise<Answer>>;

type ReadPathName = keyof typeof READ_PATHS;

const READ_PATH_NAMES = Object.keys(READ_PATHS) as ReadPathName[];

/** `value` as a GraphQL input literal, as a client writes a filter into the query document itself. */
const graphQLLiteralOf = (value: unknown): string => JSON.stringify(value).replace(/"([A-Za-z_]\w*)":/g, '$1:');

/** `(argument)`, or nothing where there is no argument. */
const argumentsOf = (argument: string): string => (argument ? `(${argument})` : '');

/**
 * Sends the query `queryWith` builds, with the filter written into it as the argument named `argumentName`, or
 * with that argument left out when the filter is undefined.
 */
const inlineGraphQLPath =
	(queryWith: (argument: string) => string, argumentName: string) =>
	async (app: express.Express, filter: unknown): Promise<Answer> =>
		answerFromGraphQL(
			await withLoopbackServer(app, (request) =>
				request.post('/graphql').send({
					query: queryWith(filter === undefined ? '' : `${argumentName}: ${graphQLLiteralOf(filter)}`),
				}),
			),
		);

/**
 * Each read path, sending the filter written into the query document: the one way a GraphQL client's filter reaches
 * a deployment with client filters disabled, which refuses a request whose variables carry one.
 */
const INLINE_READ_PATHS = {
	"a bucket's filter_by_term": inlineGraphQLPath(
		(argument) => `{ donor { aggregations { study { buckets { key filter_by_term${argumentsOf(argument)} } } } } }`,
		'filter',
	),
	aggregations: inlineGraphQLPath(
		(argument) => `{ donor { aggregations${argumentsOf(argument)} { study { buckets { key doc_count } } } } }`,
		'filters',
	),
	download: downloadPath,
	hits: inlineGraphQLPath((argument) => `{ donor { hits${argumentsOf(argument)} { total } } }`, 'filters'),
	'network search': inlineGraphQLPath(
		(argument) => `{ network${argumentsOf(argument)} { nodes { errors hits name status } } }`,
		'filters',
	),
	'saved sets': inlineGraphQLPath(
		(argument) => `mutation { saveSet(type: donor, ${argument}, path: "donor_id") { size } }`,
		'sqon',
	),
} satisfies Record<ReadPathName, (app: express.Express, filter: unknown) => Promise<Answer>>;

/** The searches one request to a read path made, and how the path answered it. */
const searchesMadeFor = async (
	{ app, searches }: { app: express.Express; searches: Searches },
	send: (app: express.Express, filter: unknown) => Promise<Answer>,
	filter: unknown,
): Promise<{ answer: Answer; searchesMade: Searches }> => {
	const searchesBefore = searches.length;
	const answer = await send(app, filter);

	return { answer, searchesMade: searches.slice(searchesBefore) };
};

/** A saved set's `sqon` is required, so `{}` is the one value meaning no filter it can carry. */
const noFilterValuesFor = (pathName: ReadPathName): [string, unknown][] =>
	pathName === 'saved sets'
		? [['{}', {}]]
		: [
				['null', null],
				['an absent filter', undefined],
				['{}', {}],
			];

/** What each path compares a request carrying no filter against: no filter argument, or an empty `and`. */
const noFilterBaselineFor = (pathName: ReadPathName): unknown =>
	pathName === 'saved sets' ? { content: [], op: 'and' } : undefined;

/**
 * The paths compiling a lone condition at the root. Facet building reads a filter's root as a group, so a lone
 * condition fails there as a problem on the server, never as the client's mistake.
 */
const PATHS_SERVING_A_LONE_CONDITION: ReadPathName[] = [
	"a bucket's filter_by_term",
	'download',
	'hits',
	'network search',
	'saved sets',
];

/** Filters a client might send that SQON's schema refuses. */
const REFUSED_FILTERS: [string, unknown][] = [
	['an object with keys but no operator', { content: [leaf('in', { fieldName: 'study', value: ['A'] })] }],
	['an all with no values', { content: [leaf('all', { fieldName: 'study', value: [] })], op: 'and' }],
	['a between with one value', { content: [leaf('between', { fieldName: 'age', value: [40] })], op: 'and' }],
	['a null value', leaf('in', { fieldName: 'study', value: null })],
	['null in a value list', { content: [leaf('in', { fieldName: 'study', value: ['A', null] })], op: 'and' }],
	['an empty fieldName', { content: [leaf('in', { fieldName: '', value: ['A'] })], op: 'and' }],
	['field in place of fieldName', { content: [leaf('in', { field: 'study', value: ['A'] })], op: 'and' }],
	['a null range bound', { content: [leaf('gte', { fieldName: 'age', value: null })], op: 'and' }],
	['a null range bound beside a number', leaf('gte', { fieldName: 'age', value: [null, 40] })],
	['a between with a null bound', { content: [leaf('between', { fieldName: 'age', value: [null, 40] })], op: 'and' }],
	['a leaf whose content is text', { content: [leaf('in', 'study')], op: 'and' }],
	['a group whose content is text', leaf('or', 'study')],
	['a wildcard naming no fieldNames', leaf('wildcard', { value: 'A*' })],
];

const readerRefusalOf = (filter: unknown): string => {
	try {
		readSqon(filter);
	} catch (error) {
		return error instanceof Error ? error.message : String(error);
	}

	return assert.fail('readSqon accepted the filter');
};

suite("every read path refuses a client filter that SQON's schema refuses, as the client's mistake", () => {
	let restoreConsole: () => void = () => undefined;
	let built: Awaited<ReturnType<typeof buildApp>> | undefined;

	before(async () => {
		restoreConsole = silenceConsole();
		built = await buildApp(restrictingFilter({ fieldName: 'study', values: ['A'] }));
	});

	after(() => restoreConsole());

	for (const pathName of READ_PATH_NAMES) {
		for (const [description, filter] of REFUSED_FILTERS) {
			test(`${pathName} refuses ${description} with the rule it broke, before any search`, async () => {
				// Given a router serving the read path, and a client filter holding the shape the title names
				const { app, searches } = built ?? assert.fail('the router was not built');
				const searchesBefore = searches.length;

				// When the client sends the filter
				const answer = await READ_PATHS[pathName](app, filter);

				// Then the client is told the rule its filter broke, as its own mistake, and nothing was searched
				assert.deepEqual(
					{ isClientMistake: answer.isClientMistake, message: answer.message },
					{ isClientMistake: true, message: readerRefusalOf(filter) },
				);
				assert.equal(searches.length, searchesBefore);
			});
		}
	}

	for (const pathName of READ_PATH_NAMES) {
		test(`${pathName} never refuses a lone condition at the root as the client's mistake`, async () => {
			// Given a client filter that is one condition, with no group around it
			const { app } = built ?? assert.fail('the router was not built');
			const filter = leaf('in', { fieldName: 'study', value: ['A'] });

			// When the client sends it
			const answer = await READ_PATHS[pathName](app, filter);

			// Then the request is not refused as the client's mistake
			assert.equal(answer.isClientMistake, false, answer.message);
		});
	}

	for (const pathName of PATHS_SERVING_A_LONE_CONDITION) {
		test(`${pathName} serves a lone condition at the root`, async () => {
			// Given a client filter that is one range condition, with no group around it
			const { app, searches } = built ?? assert.fail('the router was not built');
			const searchesBefore = searches.length;

			// When the client sends it
			const answer = await READ_PATHS[pathName](app, leaf('gte', { fieldName: 'age', value: 40 }));

			// Then the request is served, and searched
			assert.equal(answer.isServed, true, answer.message);
			assert.ok(searches.length > searchesBefore);
		});
	}
});

suite('every read path applies no filter for null, an absent filter or {}, and refuses none of them', () => {
	let restoreConsole: () => void = () => undefined;
	let built: Awaited<ReturnType<typeof buildApp>> | undefined;

	before(async () => {
		restoreConsole = silenceConsole();
		built = await buildApp(restrictingFilter({ fieldName: 'study', values: ['A'] }));
	});

	after(() => restoreConsole());

	for (const pathName of READ_PATH_NAMES) {
		for (const [description, filter] of noFilterValuesFor(pathName)) {
			test(`${pathName} serves ${description} as no filter`, async () => {
				// Given a router serving the read path
				const router = built ?? assert.fail('the router was not built');

				// When the client sends the value, and then sends no filter at all
				const sent = await searchesMadeFor(router, READ_PATHS[pathName], filter);
				const baseline = await searchesMadeFor(router, READ_PATHS[pathName], noFilterBaselineFor(pathName));

				// Then the request is served, searching exactly as it does with no filter
				assert.equal(sent.answer.isServed, true, sent.answer.message);
				assert.ok(sent.searchesMade.length > 0);
				assert.deepEqual(sent.searchesMade, baseline.searchesMade);
			});
		}
	}
});

suite("where client filters are disabled, no read path checks or applies a client's filter", () => {
	/** Values each read path refuses where client filters apply. */
	const UNCHECKED_FILTERS: [string, unknown][] = [
		['a between with one value', { content: [leaf('between', { fieldName: 'age', value: [40] })], op: 'and' }],
		['an object with keys but no operator', { content: [leaf('in', { fieldName: 'study', value: ['A'] })] }],
	];

	let restoreConsole: () => void = () => undefined;
	let built: Awaited<ReturnType<typeof buildApp>> | undefined;

	before(async () => {
		restoreConsole = silenceConsole();
		built = await buildApp(restrictingFilter({ fieldName: 'study', values: ['A'] }), {
			configs: { disableFilters: true },
		});
	});

	after(() => restoreConsole());

	for (const pathName of READ_PATH_NAMES) {
		for (const [description, filter] of UNCHECKED_FILTERS) {
			test(`${pathName} serves ${description} as no filter`, async () => {
				// Given a router whose client filters are disabled
				const router = built ?? assert.fail('the router was not built');
				const noFilter = pathName === 'saved sets' ? {} : undefined;

				// When the client writes the filter into its request, and then sends no filter at all
				const sent = await searchesMadeFor(router, INLINE_READ_PATHS[pathName], filter);
				const baseline = await searchesMadeFor(router, INLINE_READ_PATHS[pathName], noFilter);

				// Then the request is served, searching exactly as it does with no filter
				assert.equal(sent.answer.isServed, true, sent.answer.message);
				assert.ok(sent.searchesMade.length > 0);
				assert.deepEqual(sent.searchesMade, baseline.searchesMade);
			});
		}
	}
});

suite("the client filter's check never reads the server-side filter", () => {
	/** A filter the compiler applies, holding a value SQON's schema refuses: `null` in a value list. */
	const accessFilterTheSchemaRefuses = () => leaf('in', { fieldName: 'study', value: ['A', null] });
	const clientFilter = { content: [leaf('in', { fieldName: 'donor_id', value: ['DO_01'] })], op: 'and' };

	let restoreConsole: () => void = () => undefined;
	let built: Awaited<ReturnType<typeof buildApp>> | undefined;

	before(async () => {
		restoreConsole = silenceConsole();
		built = await buildApp(accessFilterTheSchemaRefuses);
	});

	after(() => restoreConsole());

	for (const pathName of READ_PATH_NAMES) {
		test(`${pathName} serves a request whose server-side filter SQON's schema refuses, applying it`, async () => {
			// Given a router whose server-side filter holds null in a value list, and a client filter the schema accepts
			const { app, searches } = built ?? assert.fail('the router was not built');
			const searchesBefore = searches.length;

			// When the client sends its filter
			const answer = await READ_PATHS[pathName](app, clientFilter);

			// Then the request is served, and its searches apply the server-side filter
			assert.equal(answer.isServed, true, answer.message);
			const searchesMade = JSON.stringify(searches.slice(searchesBefore));
			assert.ok(searchesMade.includes('"study":["A",""]'), searchesMade);
		});
	}
});

suite("network search's own catalogue applies the server-side filter as the server's, never as the client's", () => {
	const SERVER_PROBLEM_MESSAGE = 'The request failed because of a problem on the server, not in the request.';

	let restoreConsole: () => void = () => undefined;

	before(() => {
		restoreConsole = silenceConsole();
	});

	after(() => restoreConsole());

	test("fails closed with the server's fixed text where the server-side filter names a root field the catalogue does not list", async () => {
		// Given a catalogue under a nesting prefix listing systemId alone, whose server-side filter names organization
		const { app } = await buildApp(() => leaf('in', { fieldName: '_organization', value: ['x'] }), {
			configs: { nestingPrefix: 'data', rootFields: ['systemId'] },
			properties: {
				data: { properties: { study: { type: 'keyword' } } },
				organization: { type: 'keyword' },
				systemId: { type: 'keyword' },
			},
		});

		// When network search asks this server's own catalogue for its hits
		const response = await withLoopbackServer(app, (request) =>
			request.post('/graphql').send({ query: '{ network { nodes { errors hits name status } } }' }),
		);

		// Then the catalogue answers with the server's fixed text, as a problem on the server
		assert.deepEqual(response.body?.data?.network?.nodes, [
			{ errors: SERVER_PROBLEM_MESSAGE, hits: 0, name: 'local node', status: 'ERROR' },
		]);
	});
});
