import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { makeExecutableSchema } from '@graphql-tools/schema';
import { graphql } from 'graphql';
import { GraphQLJSON } from 'graphql-type-json';

import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { NESTING_ROOT_FIELD_NAMES, NESTING_UNLISTED_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';

import getAggregationsResolver from './resolveAggregations.js';
import { saveSet } from './resolveSets.js';

// Catalogue config: systemId is listed, organization is a root field the catalogue does not list.
const rootConfig = {
	nestingPrefix: 'data',
	[NESTING_ROOT_FIELD_NAMES]: ['systemId'],
	[NESTING_UNLISTED_ROOT_FIELD_NAMES]: ['organization'],
};

const clientOnOrganization = {
	op: 'and',
	content: [{ op: 'in', content: { fieldName: '_organization', value: ['x'] } }],
};
const serverOnOrganization = () => ({ op: 'in', content: { fieldName: '_organization', value: ['x'] } });
const isBadUserInput = (error) => error instanceof InvalidFilterError;
const isPlainFailClosed = (error) =>
	error instanceof Error &&
	!(error instanceof InvalidFilterError) &&
	/does not list in rootFields/.test(error.message);

const esClientRecording = (calls = []) => ({
	search: async (params) => {
		calls.push(params);
		return { body: { hits: { hits: [], total: { value: 0 } } } };
	},
	index: async () => undefined,
});

const setsType = (config) => [['donor', { name: 'donor', index: 'donor', nested_fieldNames: [], config }]];

suite('resolveSets passes the unlisted root names and checks client input first', () => {
	const saveWith = ({
		sqon = { op: 'and', content: [] },
		sort,
		path = 'submitter_donor_id',
		getServerSideFilter = getDefaultServerSideFilter,
	}) =>
		saveSet({
			enableSets: true,
			getServerSideFilter,
			setsIndex: 'arranger-sets',
			types: setsType(rootConfig),
		})(null, { type: 'donor', userId: 'user-1', sqon, path, sort }, { esClient: esClientRecording() });

	test('Given a client filter on an unlisted root field, When saving a set, Then it refuses with InvalidFilterError', async () => {
		await assert.rejects(saveWith({ sqon: clientOnOrganization }), isBadUserInput);
	});

	test('Given a client sort on an unlisted root field, When saving a set, Then it refuses with InvalidFilterError', async () => {
		await assert.rejects(saveWith({ sort: [{ fieldName: '_organization', order: 'asc' }] }), isBadUserInput);
	});

	test('Given a server-side filter on an unlisted root field, When saving a set, Then it fails closed with a plain Error', async () => {
		await assert.rejects(saveWith({ getServerSideFilter: () => serverOnOrganization() }), isPlainFailClosed);
	});

	test('Given a set search, When it runs under a prefix, Then the engine _source is restricted to the envelope and listed root fields', async () => {
		const calls = [];
		await saveSet({
			enableSets: true,
			getServerSideFilter: getDefaultServerSideFilter,
			setsIndex: 'arranger-sets',
			types: setsType(rootConfig),
		})(
			null,
			{ type: 'donor', userId: 'user-1', sqon: { op: 'and', content: [] }, path: 'submitter_donor_id' },
			{ esClient: esClientRecording(calls) },
		);

		assert.deepEqual(calls[0]._source, ['data', 'systemId']);
	});

	test('Given a raw path named like an unlisted root field, When saving a set, Then it reads the envelope value, not the root field', async () => {
		// Given a hit whose envelope holds organization, beside an unlisted root field organization
		const hit = { _id: 'd1', _source: { data: { organization: 'ENV1' }, organization: 'SECRETORG' } };
		const esClient = {
			search: async () => ({ body: { hits: { hits: [hit], total: { value: 1 } } } }),
			index: async () => undefined,
		};

		// When a set is saved on the raw path organization
		const saved = await saveSet({
			enableSets: true,
			getServerSideFilter: getDefaultServerSideFilter,
			setsIndex: 'arranger-sets',
			types: setsType(rootConfig),
		})(
			null,
			{ type: 'donor', userId: 'user-1', sqon: { op: 'and', content: [] }, path: 'organization' },
			{ esClient },
		);

		// Then the set holds the envelope's value, and never the unlisted root field's
		assert.deepEqual(saved.ids, ['ENV1']);
	});

	test('Given a path naming an unlisted root field with an underscore, When saving a set, Then it refuses with InvalidFilterError', async () => {
		await assert.rejects(saveWith({ path: '_organization.name' }), isBadUserInput);
	});

	test('Given the listed systemId in a client filter, When saving a set, Then it is not refused', async () => {
		const calls = [];
		await saveSet({
			enableSets: true,
			getServerSideFilter: getDefaultServerSideFilter,
			setsIndex: 'arranger-sets',
			types: setsType(rootConfig),
		})(
			null,
			{
				type: 'donor',
				userId: 'user-1',
				sqon: { op: 'in', content: { fieldName: '_systemId', value: ['S-1'] } },
				path: 'submitter_donor_id',
			},
			{ esClient: esClientRecording(calls) },
		);

		assert.ok(JSON.stringify(calls[0]?.body?.query ?? {}).includes('systemId'));
	});
});

suite('resolveAggregations passes the unlisted root names and checks the client filter first', () => {
	const runAggregations = async ({ filters, getServerSideFilter = getDefaultServerSideFilter }) => {
		const resolver = getAggregationsResolver({
			type: { config: rootConfig, index: 'donor', nested_fieldNames: [] },
			getServerSideFilter,
		});
		const schema = makeExecutableSchema({
			typeDefs: `
				scalar JSON
				type Bucket { key: String, doc_count: Int }
				type Aggregations { bucket_count: Int, buckets: [Bucket] }
				type AggregationsMap { bmi: Aggregations }
				type Query { aggregations(filters: JSON): AggregationsMap }
			`,
			resolvers: { JSON: GraphQLJSON, Query: { aggregations: resolver } },
		});
		const result = await graphql({
			schema,
			source: 'query($filters: JSON) { aggregations(filters: $filters) { bmi { bucket_count } } }',
			variableValues: { filters },
			contextValue: { esClient: esClientRecording() },
		});
		return result.errors?.[0]?.originalError;
	};

	test('Given a client filter on an unlisted root field, When aggregating, Then it refuses with InvalidFilterError', async () => {
		const error = await runAggregations({ filters: clientOnOrganization });
		assert.ok(isBadUserInput(error), `expected InvalidFilterError, got ${error?.name}`);
	});

	test('Given a server-side filter on an unlisted root field, When aggregating, Then it fails closed with a plain Error', async () => {
		const error = await runAggregations({ getServerSideFilter: () => serverOnOrganization() });
		assert.ok(isPlainFailClosed(error), `expected a plain Error, got ${error?.name}`);
	});
});
