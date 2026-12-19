import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { GraphQLJSON } from 'graphql-type-json';

import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';
import { NESTING_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';
import { withheldSetFieldsFor } from '#sets/setsAccess.js';

import getAggregationsResolver from './resolveAggregations.js';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const buildSchema = (resolver: any) =>
	makeExecutableSchema({
		typeDefs: `
			scalar JSON
			type Bucket { key: String, doc_count: Int }
			type Aggregations { bucket_count: Int, buckets: [Bucket] }
			type AggregationsMap { bmi: Aggregations, provenance: Aggregations, provenanceSemantics: Aggregations }
			type Query { aggregations(filters: JSON): AggregationsMap }
		`,
		resolvers: {
			JSON: GraphQLJSON,
			Query: { aggregations: resolver },
		},
	});

const buildType = (config?: Record<string, unknown>) => ({
	config,
	index: 'donor',
	nested_fieldNames: [],
});

suite('getAggregationsResolver', () => {
	test('prefixes the ES field path in the built aggregation while the response stays keyed by the clean field name, when nestingPrefix is configured', async () => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const searchCalls: any[] = [];
		const esClient = {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			search: async (params: any) => {
				searchCalls.push(params);
				return {
					body: {
						aggregations: {
							bmi: { buckets: [{ key: 'normal', doc_count: 3 }] },
							'bmi:missing': { doc_count: 0 },
						},
					},
				};
			},
		};

		const resolver = getAggregationsResolver({ type: buildType({ nestingPrefix: 'data' }), getServerSideFilter: getDefaultServerSideFilter });
		const schema = buildSchema(resolver);

		const result = await graphql({
			schema,
			source: `query { aggregations { bmi { bucket_count buckets { key doc_count } } } }`,
			contextValue: { esClient },
		});

		assert.equal(result.errors, undefined);
		// The `bmi:global` wrapper only appears when the aggregated field is itself filtered; with no
		// such clause the aggregation sits at the top level. Read either shape so this test stays
		// about nestingPrefix path handling rather than about wrapper structure.
		const emitted = searchCalls[0].body.aggs;
		const builtAggs = emitted['bmi:global']?.aggs ?? emitted;
		assert.equal(builtAggs.bmi.terms.field, 'data.bmi');
		assert.equal(builtAggs['bmi:missing'].missing.field, 'data.bmi');
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const bmiAggregation = (result.data as any).aggregations.bmi;
		assert.equal(bmiAggregation.bucket_count, 1);
		assert.equal(bmiAggregation.buckets[0].key, 'normal');
		assert.equal(bmiAggregation.buckets[0].doc_count, 3);
	});

	test('leaves the aggregation field path unchanged when no nestingPrefix is configured', async () => {
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const searchCalls: any[] = [];
		const esClient = {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			search: async (params: any) => {
				searchCalls.push(params);
				return { body: { aggregations: { bmi: { buckets: [] }, 'bmi:missing': { doc_count: 0 } } } };
			},
		};

		const resolver = getAggregationsResolver({ type: buildType(undefined), getServerSideFilter: getDefaultServerSideFilter });
		const schema = buildSchema(resolver);

		const result = await graphql({
			schema,
			source: `query { aggregations { bmi { bucket_count buckets { key doc_count } } } }`,
			contextValue: { esClient },
		});

		assert.equal(result.errors, undefined);
		const emitted = searchCalls[0].body.aggs;
		assert.equal((emitted['bmi:global']?.aggs ?? emitted).bmi.terms.field, 'bmi');
	});

	test('aggregates a root field under its _name at the engine path without the envelope prefix, when nestingPrefix is configured', async () => {
		// Given a catalogue with envelope data and a root field organization
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const searchCalls: any[] = [];
		const esClient = {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			search: async (params: any) => {
				searchCalls.push(params);
				return {
					body: {
						aggregations: {
							_organization: { buckets: [{ key: 'OICR', doc_count: 2 }] },
							'_organization:missing': { doc_count: 0 },
						},
					},
				};
			},
		};
		const schema = makeExecutableSchema({
			typeDefs: `
				scalar JSON
				type Bucket { key: String, doc_count: Int }
				type Aggregations { bucket_count: Int, buckets: [Bucket] }
				type AggregationsMap { _organization: Aggregations }
				type Query { aggregations(filters: JSON): AggregationsMap }
			`,
			resolvers: {
				JSON: GraphQLJSON,
				Query: {
					aggregations: getAggregationsResolver({
						type: buildType({ nestingPrefix: 'data', [NESTING_ROOT_FIELD_NAMES]: ['organization'] }),
						getServerSideFilter: getDefaultServerSideFilter,
					}),
				},
			},
		});

		// When the root field is aggregated
		const result = await graphql({
			schema,
			source: `query { aggregations { _organization { bucket_count buckets { key doc_count } } } }`,
			contextValue: { esClient },
		});

		// Then the aggregation queries organization, and the response stays keyed by _organization
		assert.equal(result.errors, undefined);
		const emitted = searchCalls[0].body.aggs;
		const builtAggs = emitted['_organization:global']?.aggs ?? emitted;
		assert.equal(builtAggs._organization.terms.field, 'organization');
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		assert.equal((result.data as any).aggregations._organization.buckets[0].key, 'OICR');
	});

	test('applies a server-side filter naming _systemId as the engine field, under a prefix', async () => {
		// Given a server-side filter on the root field _systemId, under a prefix
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		const searchCalls: any[] = [];
		const esClient = {
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			search: async (params: any) => {
				searchCalls.push(params);
				return { body: { aggregations: { bmi: { buckets: [] }, 'bmi:missing': { doc_count: 0 } } } };
			},
		};
		const type = buildType({ nestingPrefix: 'data', [NESTING_ROOT_FIELD_NAMES]: ['systemId'] });
		const resolver = getAggregationsResolver({
			type,
			getServerSideFilter: () => ({ op: 'in', content: { fieldName: '_systemId', value: ['SYS1'] } }),
		});
		const schema = buildSchema(resolver);

		// When the aggregations are read
		const result = await graphql({
			schema,
			source: `query { aggregations { bmi { bucket_count } } }`,
			contextValue: { esClient },
		});

		// Then the engine query filters on systemId, not on data._systemId
		assert.equal(result.errors, undefined);
		const query = JSON.stringify(searchCalls[0].body.query);
		assert.ok(query.includes('"systemId"'), query);
		assert.equal(query.includes('_systemId'), false, query);
	});

	for (const field of ['provenance', 'provenanceSemantics']) {
		test(`answers no aggregation on ${field} under withheldSetFieldsFor, so the engine is asked nothing about it and the field is null`, async () => {
			// Given the sets connection's aggregations, with the fields withheld from a reader who is narrowed and owns sets
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			const searchCalls: any[] = [];
			const esClient = {
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				search: async (params: any) => {
					searchCalls.push(params);
					// The engine answers an aggregation only where the request asks for it
					const asked = JSON.stringify(params.body.aggs).includes(field);

					return {
						body: {
							aggregations: asked
								? {
										[field]: { buckets: [{ key: 'A', doc_count: 2 }] },
										[`${field}:missing`]: { doc_count: 0 },
									}
								: {},
						},
					};
				},
			};
			const resolver = getAggregationsResolver({
				type: buildType(undefined),
				getServerSideFilter: getDefaultServerSideFilter,
				withheldFieldNames: withheldSetFieldsFor({ narrowed: true, owned: true }),
			});
			const schema = buildSchema(resolver);

			// When the client aggregates the field
			const result = await graphql({
				schema,
				source: `query { aggregations { ${field} { bucket_count buckets { key doc_count } } } }`,
				contextValue: { esClient },
			});

			// Then the engine request carries no aggregation on the field, and the answer for it is null
			assert.equal(result.errors, undefined);
			const aggs = JSON.stringify(searchCalls[0].body.aggs);
			assert.equal(aggs.includes(field), false, aggs);
			// eslint-disable-next-line @typescript-eslint/no-explicit-any
			assert.equal((result.data as any).aggregations[field], null);
		});
	}
});
