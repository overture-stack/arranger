import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, suite, test } from 'node:test';
import path from 'path';

import { SqonBuilder } from '@overture-stack/sqon';
import axios from 'axios';
import dotenv from 'dotenv';
import express from 'express';

import arrangerRouter, { buildSearchClient } from '../../../modules/graphql-router/src/index.js';

dotenv.config({ path: path.resolve('../../.env.test') });

const esHost = process.env.ES_HOST || 'http://127.0.0.1:9200';
const esPass = process.env.ES_PASS;
const esUser = process.env.ES_USER;

const esClient = await buildSearchClient({
	client: process.env.SEARCH_ENGINE || 'elasticsearch',
	node: esHost,
	...(esPass && esUser && { password: esPass, username: esUser }),
});

const DOCUMENT_TYPE = 'record';
const NAME_COLUMN = {
	accessor: 'name',
	displayName: 'Name',
	fieldName: 'name',
	jsonPath: null,
	show: true,
	type: 'keyword',
};
const SYSTEM_ID_COLUMN = {
	accessor: '_systemId',
	displayName: 'System id',
	fieldName: '_systemId',
	jsonPath: null,
	show: true,
	type: 'keyword',
};
const INDEX = 'testing-root-fields';
const REFUSED_INDEX = 'testing-root-fields-refused';

/** Records as a submission system writes them: an envelope `data` holding the content, with root fields beside it. */
const RECORDS = [
	{
		id: 'r1',
		data: { name: 'alpha', bmi: 21 },
		organization: 'OICR',
		isValid: true,
		submission: { batch: 'B1' },
		systemId: 'SYS1',
	},
	{
		id: 'r2',
		data: { name: 'bravo', bmi: 27 },
		organization: 'OICR',
		isValid: true,
		submission: { batch: 'B2' },
		systemId: 'SYS2',
	},
	{
		id: 'r3',
		data: { name: 'charlie', bmi: 33 },
		organization: 'Other',
		isValid: false,
		submission: { batch: 'B3' },
		systemId: 'SYS3',
	},
];

const MAPPING = {
	mappings: {
		properties: {
			data: { properties: { bmi: { type: 'float' }, name: { type: 'keyword' } } },
			entityName: { type: 'keyword' },
			isValid: { type: 'boolean' },
			organization: { type: 'keyword' },
			submission: { properties: { batch: { type: 'keyword' } } },
			systemId: { type: 'keyword' },
		},
	},
};

const startRouter = async (configs: Record<string, unknown>) => {
	const router = await arrangerRouter({ configs: { documentType: DOCUMENT_TYPE, ...configs }, esClient });
	const server = express().use(router).listen(0, '127.0.0.1');
	await new Promise((resolve) => server.once('listening', resolve));
	const { port } = server.address() as AddressInfo;

	return { port, server };
};

/** Posts one TSV export of the name column, filtered by an SQON, the way the stock download route is called. */
const exportNames = async (downloadUrl: string, sqon: unknown, column: Record<string, unknown> = NAME_COLUMN) => {
	const response = await axios.post(
		downloadUrl,
		new URLSearchParams({
			downloadKey: 'root-fields-download',
			httpHeaders: '{}',
			params: JSON.stringify({
				fileName: '',
				files: [
					{
						columns: [column],
						documentType: DOCUMENT_TYPE,
						fileName: 'records.tsv',
						fileType: 'tsv',
						maxRows: 0,
						sqon,
					},
				],
			}),
		}),
		{ responseType: 'text', transformResponse: (body) => body, validateStatus: () => true },
	);

	assert.equal(response.status, 200, `expected a 200, got ${response.status}: ${response.data}`);

	return response.data.split('\n').slice(1).filter(Boolean).sort();
};

suite('a catalogue with a nestingPrefix exposes its root fields as _name', { concurrency: false }, () => {
	let server: Server;
	let url: string;
	let downloadUrl: string;

	before(async () => {
		await esClient.indices.delete({ index: INDEX }).catch(() => undefined);
		await esClient.indices.create({ body: MAPPING, index: INDEX });
		await Promise.all(
			RECORDS.map(({ id, ...record }) => esClient.index({ body: record, id, index: INDEX, refresh: 'wait_for' })),
		);

		const started = await startRouter({
			esIndex: INDEX,
			nestingPrefix: 'data',
			rootFields: ['entityName', 'isValid', 'organization', 'submission', 'systemId'],
		});
		server = started.server;
		url = `http://127.0.0.1:${started.port}/graphql`;
		downloadUrl = `http://127.0.0.1:${started.port}/download`;
	});

	after(async () => {
		server?.close();
		await esClient.indices.delete({ index: INDEX }).catch(() => undefined);
	});

	test('a hits query selecting _systemId returns each record with its root field', async () => {
		// Given records whose systemId sits beside their envelope
		// When a hits query selects _systemId beside an envelope field
		const { data } = await axios.post(url, {
			query: `query ($sort: [Sort]) { ${DOCUMENT_TYPE} { hits(first: 10, sort: $sort) { edges { node { name _systemId } } } } }`,
			variables: { sort: [{ fieldName: '_systemId', order: 'asc' }] },
		});

		// Then each node carries its systemId, and the envelope field still resolves
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.deepEqual(
			data.data[DOCUMENT_TYPE].hits.edges.map(({ node }: { node: object }) => node),
			[
				{ name: 'alpha', _systemId: 'SYS1' },
				{ name: 'bravo', _systemId: 'SYS2' },
				{ name: 'charlie', _systemId: 'SYS3' },
			],
		);
	});

	test('a filter on _systemId matches only the record holding that root field', async () => {
		// Given a filter on _systemId
		const filters = SqonBuilder.in('_systemId', ['SYS2']).toValue();

		// When hits are filtered on it
		const { data } = await axios.post(url, {
			query: `query ($filters: JSON) { ${DOCUMENT_TYPE} { hits(first: 10, filters: $filters) { edges { node { name } } } } }`,
			variables: { filters },
		});

		// Then only that record is returned
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.deepEqual(
			data.data[DOCUMENT_TYPE].hits.edges.map(({ node }: { node: { name: string } }) => node.name),
			['bravo'],
		);
	});

	test('a sort on _systemId orders the hits by that root field', async () => {
		// Given a sort on _systemId, descending
		// When hits are sorted on it
		const { data } = await axios.post(url, {
			query: `query ($sort: [Sort]) { ${DOCUMENT_TYPE} { hits(first: 10, sort: $sort) { edges { node { name } } } } }`,
			variables: { sort: [{ fieldName: '_systemId', order: 'desc' }] },
		});

		// Then the records come back in systemId order
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.deepEqual(
			data.data[DOCUMENT_TYPE].hits.edges.map(({ node }: { node: { name: string } }) => node.name),
			['charlie', 'bravo', 'alpha'],
		);
	});

	test('a facet on _organization counts the records per root field value', async () => {
		// Given a facet on the root field organization
		// When the aggregations are read
		const { data } = await axios.post(url, {
			query: `{ ${DOCUMENT_TYPE} { aggregations { _organization { buckets { key doc_count } } } } }`,
		});

		// Then each value is counted once per record holding it
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		const buckets = data.data[DOCUMENT_TYPE].aggregations._organization.buckets
			.map(({ key, doc_count }: { key: string; doc_count: number }) => `${key}:${doc_count}`)
			.sort();
		assert.deepEqual(buckets, ['OICR:2', 'Other:1']);
	});

	test('an export filtered on _systemId contains only the records holding those root field values', async () => {
		// Given an export filtered on _systemId
		const sqon = SqonBuilder.in('_systemId', ['SYS1', 'SYS3']).toValue();

		// When the export is requested through the download route
		const rows = await exportNames(downloadUrl, sqon);

		// Then only the matching records are exported
		assert.deepEqual(rows, ['alpha', 'charlie']);
	});

	test("an export with a _systemId column carries each record's root field value", async () => {
		// Given a column reading the root field _systemId
		// When the export is requested with that column
		const rows = await exportNames(downloadUrl, null, SYSTEM_ID_COLUMN);

		// Then every record's systemId is in the export
		assert.deepEqual(rows, ['SYS1', 'SYS2', 'SYS3']);
	});

	test("an export with a column under a root object carries each record's value", async () => {
		// Given a column reading _submission.batch, a field of the root object submission
		// When the export is requested with that column
		const rows = await exportNames(downloadUrl, null, {
			...SYSTEM_ID_COLUMN,
			accessor: '_submission.batch',
			fieldName: '_submission.batch',
		});

		// Then every record's batch is in the export
		assert.deepEqual(rows, ['B1', 'B2', 'B3']);
	});
});

suite('a catalogue whose root field conflicts with the rule is refused at startup', { concurrency: false }, () => {
	before(async () => {
		await esClient.indices.delete({ index: REFUSED_INDEX }).catch(() => undefined);
		await esClient.indices.create({
			body: {
				mappings: {
					properties: {
						data: { properties: { name: { type: 'keyword' } } },
						id: { type: 'keyword' },
					},
				},
			},
			index: REFUSED_INDEX,
		});
	});

	after(async () => {
		await esClient.indices.delete({ index: REFUSED_INDEX }).catch(() => undefined);
	});

	test('a root field id, which would expose the engine metadata field _id, refuses the catalogue naming the field', async () => {
		// Given a catalogue with a root field id, which would expose _id
		// When the router starts for it
		const error = await startRouter({ esIndex: REFUSED_INDEX, nestingPrefix: 'data', rootFields: ['id'] }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		// Then startup fails with the root-field refusal, naming the field
		const causes: unknown[] = [];
		for (let cause = error; cause instanceof Error; cause = cause.cause) {
			causes.push(cause);
		}
		const refusal = causes.find((cause) => (cause as Error).name === 'RootFieldNameConflictError') as Error;

		assert.ok(refusal, `expected a RootFieldNameConflictError in the cause chain, got ${String(error)}`);
		assert.match(refusal.message, /"id"/);
	});

	test('a nestingPrefix with no rootFields refuses the catalogue, naming the rule that both are set together', async () => {
		// Given a catalogue with a nestingPrefix and no rootFields
		// When the router starts for it
		const error = await startRouter({ esIndex: REFUSED_INDEX, nestingPrefix: 'data' }).then(
			() => undefined,
			(reason: unknown) => reason,
		);

		// Then startup fails with the pairing refusal, which states the rule
		const causes: unknown[] = [];
		for (let cause = error; cause instanceof Error; cause = cause.cause) {
			causes.push(cause);
		}
		const refusal = causes.find((cause) => (cause as Error).name === 'RootFieldsInvalidError') as Error;

		assert.ok(refusal, `expected a RootFieldsInvalidError in the cause chain, got ${String(error)}`);
		assert.match(refusal.message, /set together/);
	});
});

suite('a catalogue listing some root fields serves them and refuses the rest', { concurrency: false }, () => {
	const LISTED_INDEX = 'testing-root-fields-listed';

	let server: Server;
	let url: string;

	before(async () => {
		await esClient.indices.delete({ index: LISTED_INDEX }).catch(() => undefined);
		await esClient.indices.create({ body: MAPPING, index: LISTED_INDEX });
		await Promise.all(
			RECORDS.map(({ id, ...record }) =>
				esClient.index({ body: record, id, index: LISTED_INDEX, refresh: 'wait_for' }),
			),
		);

		const started = await startRouter({
			esIndex: LISTED_INDEX,
			nestingPrefix: 'data',
			rootFields: ['systemId', 'submission'],
		});
		server = started.server;
		url = `http://127.0.0.1:${started.port}/graphql`;
	});

	after(async () => {
		server?.close();
		await esClient.indices.delete({ index: LISTED_INDEX }).catch(() => undefined);
	});

	test('a hits query selecting a listed root field returns it', async () => {
		// Given rootFields lists systemId
		// When a hits query selects _systemId
		const { data } = await axios.post(url, {
			query: `{ ${DOCUMENT_TYPE} { hits(first: 10) { edges { node { name _systemId } } } } }`,
		});

		// Then the listed root field is served
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.ok(
			data.data[DOCUMENT_TYPE].hits.edges.every(({ node }: { node: { _systemId: string } }) => node._systemId),
		);
	});

	test('a hits query selecting an unlisted root field is refused, since it is not in the schema', async () => {
		// Given rootFields does not list organization
		// When a hits query selects _organization
		// GraphQL validation answers 400 for a field the schema does not have, so the status is not an error here.
		const { data } = await axios.post(
			url,
			{ query: `{ ${DOCUMENT_TYPE} { hits(first: 10) { edges { node { name _organization } } } } }` },
			{ validateStatus: () => true },
		);

		// Then the query is refused, naming the field
		assert.ok(data.errors?.length, 'expected the query to be refused');
		assert.match(JSON.stringify(data.errors), /_organization/);
	});

	test('a filter on an unlisted root field answers BAD_USER_INPUT, naming the field', async () => {
		// Given a client filter on _organization, which is not listed
		const filters = SqonBuilder.in('_organization', ['OICR']).toValue();

		// When hits are filtered on it
		const { data } = await axios.post(url, {
			query: `query ($filters: JSON) { ${DOCUMENT_TYPE} { hits(first: 10, filters: $filters) { edges { node { name } } } } }`,
			variables: { filters },
		});

		// Then the client is refused with a bad-input error naming the field
		assert.equal(data.errors?.[0]?.extensions?.code, 'BAD_USER_INPUT', JSON.stringify(data.errors));
		assert.match(data.errors[0].message, /_organization/);
	});
});

suite('a catalogue with no nestingPrefix exposes no underscore names, as main does', { concurrency: false }, () => {
	const FLAT_INDEX = 'testing-root-fields-flat';

	let server: Server;
	let url: string;

	before(async () => {
		await esClient.indices.delete({ index: FLAT_INDEX }).catch(() => undefined);
		await esClient.indices.create({
			body: {
				mappings: { properties: { name: { type: 'keyword' }, systemId: { type: 'keyword' } } },
			},
			index: FLAT_INDEX,
		});
		await esClient.index({
			body: { name: 'alpha', systemId: 'SYS1' },
			id: 'f1',
			index: FLAT_INDEX,
			refresh: 'wait_for',
		});

		const started = await startRouter({ esIndex: FLAT_INDEX });
		server = started.server;
		url = `http://127.0.0.1:${started.port}/graphql`;
	});

	after(async () => {
		server?.close();
		await esClient.indices.delete({ index: FLAT_INDEX }).catch(() => undefined);
	});

	test('a hits query selecting _systemId is refused, since the catalogue has no such field', async () => {
		// Given a catalogue with no prefix and a top-level systemId
		// When a query selects _systemId
		const { data } = await axios.post(
			url,
			{ query: `{ ${DOCUMENT_TYPE} { hits(first: 1) { edges { node { _systemId } } } } }` },
			{ validateStatus: () => true },
		);

		// Then the query is refused: no underscore alias exists
		assert.ok(data.errors?.length > 0, 'expected a validation error for _systemId');
	});

	test('a filter on _systemId passes the name to the engine unchanged, so it matches no record', async () => {
		// Given a filter on _systemId in a catalogue with no prefix
		const filters = SqonBuilder.in('_systemId', ['SYS1']).toValue();

		// When hits are filtered on it
		const { data } = await axios.post(url, {
			query: `query ($filters: JSON) { ${DOCUMENT_TYPE} { hits(first: 10, filters: $filters) { total } } }`,
			variables: { filters },
		});

		// Then no record matches, since the engine has no field named _systemId
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.equal(data.data[DOCUMENT_TYPE].hits.total, 0);
	});
});

/** Records whose unlisted root field holds a value no response may show: SECRETORG. */
const LEAK_INDEX = 'testing-root-fields-leak';
const LEAK_SETS_INDEX = 'testing-root-fields-leak-sets';

/** Serves a router on an ephemeral port. */
const listen = async (router: ReturnType<typeof arrangerRouter> extends Promise<infer R> ? R : never) => {
	const server = express().use(router).listen(0, '127.0.0.1');
	await new Promise((resolve) => server.once('listening', resolve));
	return { port: (server.address() as AddressInfo).port, server };
};
const LEAK_VALUE = 'SECRETORG';
const LEAK_RECORDS = [
	{
		id: 'k1',
		data: { name: 'alpha', bmi: 21 },
		organization: LEAK_VALUE,
		isValid: true,
		submission: { batch: 'B1' },
		systemId: 'SYS1',
	},
	{
		id: 'k2',
		data: { name: 'bravo', bmi: 27 },
		organization: 'OICR',
		isValid: true,
		submission: { batch: 'B2' },
		systemId: 'SYS2',
	},
];

/** Posts one export and returns its status and body, whatever the status. */
const postExport = async (downloadUrl: string, sqon: unknown, column: Record<string, unknown> = NAME_COLUMN) =>
	axios.post(
		downloadUrl,
		new URLSearchParams({
			downloadKey: 'root-fields-download',
			httpHeaders: '{}',
			params: JSON.stringify({
				fileName: '',
				files: [
					{
						columns: [column],
						documentType: DOCUMENT_TYPE,
						fileName: 'records.tsv',
						fileType: 'tsv',
						maxRows: 0,
						sqon,
					},
				],
			}),
		}),
		{ responseType: 'text', transformResponse: (body) => body, validateStatus: () => true },
	);

suite('an unlisted root field never reaches a response, on any read path', { concurrency: false }, () => {
	let server: Server;
	let url: string;
	let downloadUrl: string;

	before(async () => {
		await esClient.indices.delete({ index: LEAK_INDEX }).catch(() => undefined);
		await esClient.indices.create({ body: MAPPING, index: LEAK_INDEX });
		await Promise.all(
			LEAK_RECORDS.map(({ id, ...record }) =>
				esClient.index({ body: record, id, index: LEAK_INDEX, refresh: 'wait_for' }),
			),
		);

		const router = await arrangerRouter({
			configs: {
				documentType: DOCUMENT_TYPE,
				enableSets: true,
				esIndex: LEAK_INDEX,
				nestingPrefix: 'data',
				rootFields: ['entityName', 'isValid', 'submission', 'systemId'],
				sets: { index: LEAK_SETS_INDEX },
			},
			esClient,
		});
		const started = await listen(router);
		server = started.server;
		url = `http://127.0.0.1:${started.port}/graphql`;
		downloadUrl = `http://127.0.0.1:${started.port}/download`;
	});

	after(async () => {
		server?.close();
		await esClient.indices.delete({ index: LEAK_INDEX }).catch(() => undefined);
		await esClient.indices.delete({ index: LEAK_SETS_INDEX }).catch(() => undefined);
	});

	test('a top_hits bucket with no _source holds no unlisted root field value', async () => {
		// Given a top_hits request naming no _source
		const { data } = await axios.post(
			url,
			{
				query: `{ ${DOCUMENT_TYPE} { aggregations { name { buckets { key top_hits(size: 1) } } } } }`,
			},
			{ validateStatus: () => true },
		);

		// Then the value of the unlisted root field appears nowhere in the response
		assert.equal(JSON.stringify(data).includes(LEAK_VALUE), false, JSON.stringify(data));
	});

	test('a saved set on the raw path organization holds no value of the unlisted root field', async () => {
		// Given a set whose path is the raw name organization, which reads the envelope's own field
		const sqon = SqonBuilder.in('name', ['alpha', 'bravo']).toValue();

		// When the set is saved
		const { data } = await axios.post(
			url,
			{
				query: `mutation ($sqon: JSON!) { saveSet(type: ${DOCUMENT_TYPE}, sqon: $sqon, path: "organization", refresh: FALSE) { ids } }`,
				variables: { sqon },
			},
			{ validateStatus: () => true },
		);

		// Then no member id holds the unlisted root field's value
		assert.equal(JSON.stringify(data).includes(LEAK_VALUE), false, JSON.stringify(data));
	});

	test('a saved set with no path is refused, and the unlisted value is not returned', async () => {
		// Given a save that leaves out the path
		const sqon = SqonBuilder.in('name', ['alpha']).toValue();

		// When the set is saved
		const { data } = await axios.post(
			url,
			{
				query: `mutation ($sqon: JSON!) { saveSet(type: ${DOCUMENT_TYPE}, sqon: $sqon, refresh: FALSE) { ids } }`,
				variables: { sqon },
			},
			{ validateStatus: () => true },
		);

		// Then the request is refused, and the unlisted value is not returned
		assert.ok(data.errors?.length, 'expected the save to be refused');
		assert.equal(JSON.stringify(data).includes(LEAK_VALUE), false, JSON.stringify(data));
	});

	test('an export column reading an unlisted root field carries no value of it', async () => {
		// Given an export column that reads organization
		const column = {
			accessor: 'organization',
			displayName: 'Organization',
			fieldName: 'organization',
			jsonPath: null,
			show: true,
			type: 'keyword',
		};

		// When the records are exported
		const lines = await exportNames(downloadUrl, SqonBuilder.in('name', ['alpha']).toValue(), column);

		// Then no exported row holds the unlisted value
		assert.equal(
			lines.some((line) => line.includes(LEAK_VALUE)),
			false,
			JSON.stringify(lines),
		);
	});

	test('a filter_by_term naming an unlisted root field with an underscore is refused', async () => {
		// Given a term filter on _organization
		const filter = { op: 'and', content: [SqonBuilder.in('_organization', [LEAK_VALUE]).toValue()] };

		// When the bucket's term filter is requested
		const { data } = await axios.post(
			url,
			{
				query: `query ($filter: JSON) { ${DOCUMENT_TYPE} { aggregations { name { buckets { key filter_by_term(filter: $filter) } } } } }`,
				variables: { filter },
			},
			{ validateStatus: () => true },
		);

		// Then the request is refused, naming the field
		assert.ok(data.errors?.length, 'expected the term filter to be refused');
		assert.match(JSON.stringify(data.errors), /_organization/);
	});

	test('a filter_by_term naming the raw unlisted name matches no record', async () => {
		// Given a term filter on the raw name organization, which is an envelope path under a prefix
		const filter = { op: 'and', content: [SqonBuilder.in('organization', [LEAK_VALUE]).toValue()] };

		// When the bucket's term filter is requested
		const { data } = await axios.post(
			url,
			{
				query: `query ($filter: JSON) { ${DOCUMENT_TYPE} { aggregations { name { buckets { key filter_by_term(filter: $filter) } } } } }`,
				variables: { filter },
			},
			{ validateStatus: () => true },
		);

		// Then no bucket counts a record holding the unlisted value
		assert.equal(data.errors, undefined, JSON.stringify(data.errors));
		assert.equal(JSON.stringify(data).includes(LEAK_VALUE), false, JSON.stringify(data));
		assert.equal(JSON.stringify(data).includes('"doc_count":1'), false, JSON.stringify(data));
	});

	test("a malformed export filter answers 400, as the caller's mistake", async () => {
		// Given a client's export filter whose content is not a list
		const response = await postExport(downloadUrl, { op: 'and', content: 'x' });

		// Then the client is told its filter is at fault, not that the server failed
		assert.equal(response.status, 400, String(response.data));
	});

	test('an export filter naming an unlisted root field answers 400, not a server fault', async () => {
		// Given a client's export filter on _organization
		const response = await postExport(downloadUrl, SqonBuilder.in('_organization', [LEAK_VALUE]).toValue());

		// Then the client is told its request is at fault, and the answer names the field
		assert.equal(response.status, 400, String(response.data));
		assert.match(String(response.data), /_organization/);
	});
});

suite(
	'a server-side filter naming an unlisted root field fails closed as a server fault',
	{ concurrency: false },
	() => {
		let server: Server;
		let downloadUrl: string;

		before(async () => {
			await esClient.indices.delete({ index: LEAK_INDEX }).catch(() => undefined);
			await esClient.indices.create({ body: MAPPING, index: LEAK_INDEX });
			await Promise.all(
				LEAK_RECORDS.map(({ id, ...record }) =>
					esClient.index({ body: record, id, index: LEAK_INDEX, refresh: 'wait_for' }),
				),
			);

			const router = await arrangerRouter({
				configs: {
					documentType: DOCUMENT_TYPE,
					esIndex: LEAK_INDEX,
					nestingPrefix: 'data',
					rootFields: ['systemId'],
				},
				esClient,
				getServerSideFilter: () => SqonBuilder.in('_organization', ['OICR']).toValue(),
			});
			server = express().use(router).listen(0, '127.0.0.1');
			await new Promise((resolve) => server.once('listening', resolve));
			const { port } = server.address() as AddressInfo;
			downloadUrl = `http://127.0.0.1:${port}/download`;
		});

		after(async () => {
			server?.close();
			await esClient.indices.delete({ index: LEAK_INDEX }).catch(() => undefined);
		});

		test('an export whose server-side filter names an unlisted root field answers 500 with the server fixed text', async () => {
			// Given a deployment whose own filter names _organization
			// When an export is requested
			const response = await postExport(downloadUrl, SqonBuilder.in('name', ['alpha']).toValue());

			// Then the answer is the server's fixed fault text, not a 400 blaming the caller
			assert.equal(response.status, 500, String(response.data));
			assert.match(
				String(response.data),
				/The download failed because of a problem on the server, not in the request\./,
			);
		});
	},
);
