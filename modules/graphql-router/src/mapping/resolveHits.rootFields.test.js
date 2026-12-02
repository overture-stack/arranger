import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { NESTING_ROOT_FIELD_NAMES, NESTING_UNLISTED_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';

import getResolveHits from './resolveHits.js';

const type = {
	name: 'donor',
	label: 'donor',
	index: 'donor',
	enableSets: false,
	extendedFields: [],
	mapping: {},
	nested_fieldNames: [],
	config: {
		nestingPrefix: 'data',
		[NESTING_ROOT_FIELD_NAMES]: ['systemId'],
		[NESTING_UNLISTED_ROOT_FIELD_NAMES]: ['organization'],
	},
};

// The refusal happens before any search, so the context needs no engine for these cases.
const context = { esClient: { search: async () => ({ body: { hits: { hits: [], total: { value: 0 } } } }) } };
const info = { fieldNodes: [] };
const clientOnOrganization = {
	op: 'and',
	content: [{ op: 'in', content: { fieldName: '_organization', value: ['x'] } }],
};
const isBadUserInput = (error) => error instanceof InvalidFilterError;
const isPlainFailClosed = (error) =>
	error instanceof Error &&
	!(error instanceof InvalidFilterError) &&
	/does not list in rootFields/.test(error.message);

suite('resolveHits checks client input against unlisted root fields', () => {
	test('Given a client filter on an unlisted root field, When resolving hits, Then it refuses with InvalidFilterError', async () => {
		const resolve = getResolveHits({ type, Parallel: undefined, getServerSideFilter: getDefaultServerSideFilter });
		await assert.rejects(resolve(null, { filters: clientOnOrganization }, context, info), isBadUserInput);
	});

	test('Given a client sort on an unlisted root field, When resolving hits, Then it refuses with InvalidFilterError', async () => {
		const resolve = getResolveHits({ type, Parallel: undefined, getServerSideFilter: getDefaultServerSideFilter });
		await assert.rejects(
			resolve(null, { sort: [{ fieldName: '_organization', order: 'asc' }] }, context, info),
			isBadUserInput,
		);
	});

	test('Given a server-side filter on an unlisted root field and no client filter, When resolving hits, Then it fails closed with a plain Error', async () => {
		const resolve = getResolveHits({
			type,
			Parallel: undefined,
			getServerSideFilter: () => ({ op: 'in', content: { fieldName: '_organization', value: ['x'] } }),
		});
		await assert.rejects(resolve(null, {}, context, info), isPlainFailClosed);
	});
});

suite('resolveHits requests and returns only the envelope and listed root fields', () => {
	test('Given a hit holding an unlisted root field, When hits are resolved, Then the search asks for only the envelope and listed roots and the node omits the unlisted value', async () => {
		const calls = [];
		const hitContext = {
			esClient: {
				search: async (params) => {
					calls.push(params);
					return {
						body: {
							hits: {
								hits: [
									{
										_id: 'r1',
										_source: {
											data: { name: 'alpha' },
											systemId: 'S-1',
											organization: 'SECRETORG',
										},
										sort: ['1'],
									},
								],
								total: { value: 1 },
							},
						},
					};
				},
			},
		};
		const resolve = getResolveHits({ type, Parallel: undefined, getServerSideFilter: getDefaultServerSideFilter });

		const result = await resolve(null, { first: 10 }, hitContext, { fieldNodes: [] });
		const edges = await result.edges();

		assert.deepEqual(calls[0]._source, ['data', 'systemId']);
		assert.equal(JSON.stringify(edges).includes('SECRETORG'), false);
		assert.equal(JSON.stringify(edges).includes('"organization"'), false);
	});
});
