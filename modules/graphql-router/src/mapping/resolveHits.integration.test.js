import assert from 'node:assert/strict';
import { mock, suite, test } from 'node:test';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { GraphQLJSON } from 'graphql-type-json';
import Parallel from 'paralleljs';

import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';
import { NESTING_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';
import { resolveRootFields } from '#searchClient/fetchMapping.js';

import resolveHits from './resolveHits.js';

const buildSchema = (resolver) =>
	makeExecutableSchema({
		typeDefs: `
			scalar JSON
			type Node { bmi: Float, _systemId: String, _organization: String }
			type Edge { node: Node }
			type Hits { total: Int, edges: [Edge] }
			type Donor { hits(sort: JSON): Hits }
			type Query { donor: Donor }
		`,
		resolvers: {
			JSON: GraphQLJSON,
			Query: { donor: () => ({}) },
			Donor: { hits: resolver },
		},
	});

const buildType = (config) => ({
	config,
	extendedFields: [],
	graphqlNameRegistry: { leafNamesByPath: {} },
	index: 'donor',
	mapping: {},
	nested_fieldNames: [],
});

suite('resolveHits (default export)', () => {
	test('prefixes the sort field sent to ES and unwraps _source in the returned edges when nestingPrefix is configured', async () => {
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return {
					body: {
						hits: {
							hits: [{ _id: 'DO_1', _source: { data: { bmi: 24.5 } }, sort: ['DO_1'] }],
							total: { value: 1 },
						},
					},
				};
			},
		};

		const resolver = resolveHits({ type: buildType({ nestingPrefix: 'data' }), Parallel, getServerSideFilter: getDefaultServerSideFilter });
		const schema = buildSchema(resolver);

		const result = await graphql({
			schema,
			source: `query ($sort: JSON) { donor { hits(sort: $sort) { total edges { node { bmi } } } } }`,
			contextValue: { esClient },
			variableValues: { sort: [{ fieldName: 'bmi', order: 'asc' }] },
		});

		assert.equal(result.errors, undefined);
		assert.deepEqual(searchCalls[0].body.sort[0], { 'data.bmi': { missing: '_first', order: 'asc' } });
		assert.deepEqual(searchCalls[0]._source, ['data']);
		assert.equal(result.data.donor.hits.total, 1);
		assert.equal(result.data.donor.hits.edges[0].node.bmi, 24.5);
	});

	test('requests the root fields in _source and exposes each one in the node as its _name', async () => {
		// Given a catalogue with envelope data and root fields systemId and organization
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return {
					body: {
						hits: {
							hits: [
								{
									_id: 'DO_1',
									_source: { data: { bmi: 24.5 }, systemId: 'YTPR2SY6', organization: 'OICR' },
									sort: ['DO_1'],
								},
							],
							total: { value: 1 },
						},
					},
				};
			},
		};
		const type = buildType({ nestingPrefix: 'data', [NESTING_ROOT_FIELD_NAMES]: ['systemId', 'organization'] });
		const schema = buildSchema(resolveHits({ type, Parallel, getServerSideFilter: getDefaultServerSideFilter }));

		// When the hits are queried for the root fields
		const result = await graphql({
			schema,
			source: `query { donor { hits { edges { node { bmi _systemId _organization } } } } }`,
			contextValue: { esClient },
		});

		// Then the envelope and both root fields are requested, and each root field is in the node
		assert.equal(result.errors, undefined);
		assert.deepEqual(searchCalls[0]._source, ['data', 'systemId', 'organization']);
		assert.deepEqual(
			{ ...result.data.donor.hits.edges[0].node },
			{ bmi: 24.5, _systemId: 'YTPR2SY6', _organization: 'OICR' },
		);
	});

	test('sorts on a root field by its engine path, without the envelope prefix', async () => {
		// Given a catalogue with a root field systemId
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return { body: { hits: { hits: [], total: { value: 0 } } } };
			},
		};
		const type = buildType({ nestingPrefix: 'data', [NESTING_ROOT_FIELD_NAMES]: ['systemId'] });
		const schema = buildSchema(resolveHits({ type, Parallel, getServerSideFilter: getDefaultServerSideFilter }));

		// When the hits are sorted on _systemId
		await graphql({
			schema,
			source: `query ($sort: JSON) { donor { hits(sort: $sort) { total } } }`,
			contextValue: { esClient },
			variableValues: { sort: [{ fieldName: '_systemId', order: 'desc' }] },
		});

		// Then the sort goes to systemId, not data.systemId
		assert.deepEqual(searchCalls[0].body.sort[0], { systemId: { missing: '_last', order: 'desc' } });
	});

	test('leaves a _systemId sort field unchanged when no nestingPrefix is configured, as main does', async () => {
		// Given a catalogue with no envelope, so no underscore name is a root field
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return { body: { hits: { hits: [], total: { value: 0 } } } };
			},
		};
		const schema = buildSchema(resolveHits({ type: buildType(undefined), Parallel, getServerSideFilter: getDefaultServerSideFilter }));

		// When the hits are sorted on _systemId
		await graphql({
			schema,
			source: `query ($sort: JSON) { donor { hits(sort: $sort) { total } } }`,
			contextValue: { esClient },
			variableValues: { sort: [{ fieldName: '_systemId', order: 'asc' }] },
		});

		// Then the engine sorts on _systemId as written
		assert.deepEqual(searchCalls[0].body.sort[0], { _systemId: { missing: '_first', order: 'asc' } });
	});

	test('leaves the sort field and _source request unchanged when no nestingPrefix is configured', async () => {
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return {
					body: {
						hits: {
							hits: [{ _id: 'DO_1', _source: { bmi: 24.5 }, sort: ['DO_1'] }],
							total: { value: 1 },
						},
					},
				};
			},
		};

		const resolver = resolveHits({ type: buildType(undefined), Parallel, getServerSideFilter: getDefaultServerSideFilter });
		const schema = buildSchema(resolver);

		const result = await graphql({
			schema,
			source: `query ($sort: JSON) { donor { hits(sort: $sort) { total edges { node { bmi } } } } }`,
			contextValue: { esClient },
			variableValues: { sort: [{ fieldName: 'bmi', order: 'asc' }] },
		});

		assert.equal(result.errors, undefined);
		assert.deepEqual(searchCalls[0].body.sort[0], { bmi: { missing: '_first', order: 'asc' } });
		assert.deepEqual(searchCalls[0]._source, ['bmi']);
		assert.equal(result.data.donor.hits.edges[0].node.bmi, 24.5);
	});

	test("answers hits that raise a multi-value warning whatever an application's own warnings key holds", async () => {
		// Given a hit holding several values for a field not configured as an array, and a context carrying
		// an application's own `warnings` key, as res.locals keys set for templates reach it
		const esClient = {
			search: async () => ({
				body: {
					hits: {
						hits: [{ _id: 'DO_1', _source: { bmi: [24.5, 30] }, sort: ['DO_1'] }],
						total: { value: 1 },
					},
				},
			}),
		};
		const resolver = resolveHits({
			type: buildType(undefined),
			Parallel,
			getServerSideFilter: getDefaultServerSideFilter,
		});
		const consoleWarn = mock.method(console, 'warn', () => undefined);

		// When the hits are queried
		const result = await graphql({
			schema: buildSchema(resolver),
			source: '{ donor { hits { edges { node { bmi } } } } }',
			contextValue: { esClient, warnings: { flash: 'set by the application for its templates' } },
		});
		consoleWarn.mock.restore();

		// Then the hit is answered with its first value, and the warning is logged
		assert.equal(result.errors, undefined);
		assert.equal(result.data.donor.hits.edges[0].node.bmi, 24.5);
		assert.equal(consoleWarn.mock.callCount(), 1);
	});
});

suite('resolveHits with root fields: copy_to, server-side filters and fail-closed', () => {
	const buildRootSchema = (resolver) =>
		makeExecutableSchema({
			typeDefs: `
				scalar JSON
				type Node { bmi: Float, file_autocomplete: [String] }
				type Edge { node: Node }
				type Hits { total: Int, edges: [Edge] }
				type Donor { hits(sort: JSON, filters: JSON): Hits }
				type Query { donor: Donor }
			`,
			resolvers: {
				JSON: GraphQLJSON,
				Query: { donor: () => ({}) },
				Donor: { hits: resolver },
			},
		});

	const hitsResponse = (hit) => ({ body: { hits: { hits: [hit], total: { value: 1 } } } });

	test('applies a server-side filter naming _systemId as the engine field, with a prefix', async () => {
		// Given a server-side filter on the root field _systemId, under a prefix
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return hitsResponse({ _id: 'DO_1', _source: { data: { bmi: 1 } }, sort: ['DO_1'] });
			},
		};
		const serverSideFilter = () => ({ op: 'in', content: { fieldName: '_systemId', value: ['SYS1'] } });
		const type = buildType({ nestingPrefix: 'data', [NESTING_ROOT_FIELD_NAMES]: ['systemId'] });
		const schema = buildRootSchema(resolveHits({ type, Parallel, getServerSideFilter: serverSideFilter }));

		// When the hits are queried
		const result = await graphql({
			schema,
			source: `query { donor { hits { edges { node { bmi } } } } }`,
			contextValue: { esClient },
		});

		// Then the engine query filters on systemId, not on data._systemId
		assert.equal(result.errors, undefined);
		const query = JSON.stringify(searchCalls[0].body.query);
		assert.ok(query.includes('"systemId"'), query);
		assert.equal(query.includes('_systemId'), false, query);
	});

	test('refuses, without searching, a server-side not-in on a root field when the root field names are missing', async () => {
		// Given a prefixed catalogue with no root field names, and a server-side deny on _organization
		const searchCalls = [];
		const esClient = {
			search: async (params) => {
				searchCalls.push(params);
				return hitsResponse({ _id: 'DO_1', _source: { data: { bmi: 1 } }, sort: ['DO_1'] });
			},
		};
		const serverSideFilter = () => ({ op: 'and', content: [{ op: 'not-in', content: { fieldName: '_organization', value: ['X'] } }] });
		const type = buildType({ nestingPrefix: 'data' });
		const schema = buildRootSchema(resolveHits({ type, Parallel, getServerSideFilter: serverSideFilter }));

		// When the hits are queried
		const result = await graphql({
			schema,
			source: `query { donor { hits { edges { node { bmi } } } } }`,
			contextValue: { esClient },
		});

		// Then the query errors naming the field, and no search runs that would match every document
		assert.ok(result.errors?.length > 0, 'expected the query to fail');
		assert.match(result.errors[0].message, /_organization/);
		assert.match(result.errors[0].message, /root fields are unknown/);
		assert.equal(searchCalls.length, 0);
	});
});
