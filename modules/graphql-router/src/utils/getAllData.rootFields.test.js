import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';
import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';
import { NESTING_ROOT_FIELD_NAMES, NESTING_UNLISTED_ROOT_FIELD_NAMES } from '#middleware/utils/nestingPrefix.js';

import getAllData, { InvalidExportRequestError } from './getAllData.js';

const rootConfigs = {
	extendedFields: [],
	index: 'donor',
	name: 'donor',
	nested_fieldNames: [],
	config: {
		downloads: { allowCustomMaxRows: false, maxRows: 100 },
		nestingPrefix: 'data',
		[NESTING_ROOT_FIELD_NAMES]: ['systemId'],
		[NESTING_UNLISTED_ROOT_FIELD_NAMES]: ['organization'],
	},
};

const refusingEngine = () => {
	const calls = [];
	return {
		calls,
		esClient: {
			search: async (params) => {
				calls.push(params);
				return { body: { hits: { hits: [], total: { value: 0 } } } };
			},
		},
	};
};

const clientOnOrganization = {
	op: 'and',
	content: [{ op: 'in', content: { fieldName: '_organization', value: ['x'] } }],
};
const isBadUserInput = (error) => error instanceof InvalidExportRequestError;
// The export answers its fixed server text, and keeps the rule on its cause for the log.
const isPlainFailClosed = (error) =>
	error instanceof Error &&
	!(error instanceof InvalidFilterError) &&
	!(error instanceof InvalidExportRequestError) &&
	/does not list in rootFields/.test(String(error.cause?.message));

const exportWith = ({ sqon = null, sort = [], getServerSideFilter = getDefaultServerSideFilter }) => {
	const engine = refusingEngine();
	return getAllData({
		chunkSize: 2,
		ctx: { configs: rootConfigs, esClient: engine.esClient },
		getServerSideFilter,
		sort,
		sqon,
	});
};

suite('getAllData checks the export request against unlisted root fields', () => {
	test('Given a client filter on an unlisted root field, When exporting, Then it refuses with InvalidExportRequestError, which answers 400', async () => {
		await assert.rejects(exportWith({ sqon: clientOnOrganization }), isBadUserInput);
	});

	test('Given a client sort on an unlisted root field, When exporting, Then it refuses with InvalidExportRequestError, which answers 400', async () => {
		await assert.rejects(exportWith({ sort: [{ fieldName: '_organization', order: 'asc' }] }), isBadUserInput);
	});

	test('Given a server-side filter on an unlisted root field, When exporting, Then it fails closed with a plain Error', async () => {
		await assert.rejects(
			exportWith({
				getServerSideFilter: () => ({ op: 'in', content: { fieldName: '_organization', value: ['x'] } }),
			}),
			isPlainFailClosed,
		);
	});
});

suite("getAllData answers a malformed export filter as the caller's mistake", () => {
	test('Given a filter whose content is not a list, When exporting, Then it refuses with InvalidExportRequestError, which answers 400', async () => {
		await assert.rejects(
			exportWith({ sqon: { op: 'and', content: 'x' } }),
			(error) => error instanceof InvalidExportRequestError,
		);
	});
});

suite('getAllData restricts the engine _source of each page to the envelope and listed root fields', () => {
	test('Given an export under a prefix, When a page is read, Then the search asks for only the envelope and listed root fields', async () => {
		const engine = refusingEngine();
		const stream = await getAllData({
			chunkSize: 2,
			ctx: { configs: rootConfigs, esClient: engine.esClient },
			getServerSideFilter: getDefaultServerSideFilter,
			sort: [],
			sqon: null,
		});
		for await (const _chunk of stream) {
			// drain the export
		}

		assert.deepEqual(engine.calls[0]._source, ['data', 'systemId']);
	});
});
