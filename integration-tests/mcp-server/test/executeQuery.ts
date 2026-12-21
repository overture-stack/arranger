import assert from 'node:assert/strict';
import { test } from 'node:test';

import type { Client, ElicitRequest, ElicitResult } from '@modelcontextprotocol/client';

import { connectMcpClient } from './mcpClient.js';

export type ExecuteQueryEnv = {
	getClient: () => Client;
	getServerUrl: () => string;
};

const EMPTY_ROOT_SQON = { op: 'and', content: [] };

type AggregationBucket = { key: string; doc_count: number };
type AggregationValue = {
	bucket_count?: number;
	buckets?: AggregationBucket[];
	stats?: { min: number; max: number; avg: number; sum: number; count: number };
};

/** The structured output shape declared by the execute_query tool. */
type ExecuteQueryStructured = {
	catalogueId: string;
	documentType: string;
	queryType: string;
	executed: boolean;
	endpoint: string;
	total?: number;
	hits?: Record<string, unknown>[];
	aggregations?: Record<string, AggregationValue>;
	message?: string;
};

const callExecuteQuery = (mcpClient: Client, args: Record<string, unknown>) =>
	mcpClient.callTool({ name: 'execute_query', arguments: args });

const getStructured = (result: Awaited<ReturnType<Client['callTool']>>): ExecuteQueryStructured => {
	// Not `notEqual(result.isError, true)`: under node:assert/strict that is notStrictEqual, which
	// lets a truthy-but-not-`true` isError through. Negating covers every truthy value.
	assert.ok(!result.isError, `tool call returned isError: ${JSON.stringify(result)}`);
	const structured = result.structuredContent as ExecuteQueryStructured | undefined;
	assert.ok(structured, 'expected execute_query to return structuredContent');
	return structured;
};

const getErrorText = (result: Awaited<ReturnType<Client['callTool']>>): string => {
	assert.equal(result.isError, true, `expected tool call to return isError, got: ${JSON.stringify(result)}`);
	const [first] = result.content as { type: string; text?: string }[];
	assert.ok(first, 'expected at least one content entry in error result');
	assert.equal(first.type, 'text');
	return first.text as string;
};

/**
 * Connects a client that answers the confirmation with whatever the test decides.
 *
 * The shared suite client always approves, so a test that needs a decline, or that wants to read the
 * prompt it was shown, brings its own client and its own handler.
 *
 * @param serverUrl - The MCP endpoint to connect to.
 * @param handleElicit - Answers the confirmation request the tool emits.
 * @returns The connected client.
 */
const connectElicitingClient = (
	serverUrl: string,
	handleElicit: (request: ElicitRequest) => ElicitResult,
): Promise<Client> =>
	connectMcpClient(
		serverUrl,
		'arranger-mcp-server-integration-tests-eliciting',
		{ capabilities: { elicitation: {} } },
		(client) => client.setRequestHandler('elicitation/create', async (request) => handleElicit(request)),
	);

// Dataset reference (test/assets/catalogue_a.data.json):
//   a-001 age 34 Alive | a-002 age 51 Deceased | a-003 age 62 Alive | a-004 age 8 Unknown | a-005 age 45 Deceased
export default ({ getClient, getServerUrl }: ExecuteQueryEnv) => {
	test('1.hits query with the empty root SQON returns every document, compacted to flat objects', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: EMPTY_ROOT_SQON,
			fields: ['analysis_id', 'age_at_diagnosis', 'vital_status'],
		});
		const structured = getStructured(result);

		assert.equal(structured.catalogueId, 'catalogue-a');
		assert.equal(structured.documentType, 'modelA');
		assert.equal(structured.queryType, 'hits');
		assert.equal(structured.executed, true);
		assert.equal(structured.endpoint, '/catalogue-a/graphql');
		assert.equal(structured.total, 5);
		assert.equal(structured.hits?.length, 5);

		for (const hit of structured.hits ?? []) {
			// No GraphQL edges/node nesting: each hit is the flat document itself.
			assert.deepEqual(Object.keys(hit).sort(), ['age_at_diagnosis', 'analysis_id', 'vital_status']);
		}

		// The text content mirrors the structured content.
		const [first] = result.content as { type: string; text?: string }[];
		assert.equal(first?.type, 'text');
		assert.deepEqual(JSON.parse(first?.text ?? ''), structured);
	});

	test("2.hits query with an 'in' condition returns only matching documents", async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'in', content: { fieldName: 'vital_status', value: ['Deceased'] } },
			fields: ['analysis_id'],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 2);
		const ids = (structured.hits ?? []).map((hit) => hit.analysis_id).sort();
		assert.deepEqual(ids, ['a-002', 'a-005']);
	});

	test('3.hits query with a group SQON applies all its conditions', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'vital_status', value: ['Alive'] } },
					{ op: 'gt', content: { fieldName: 'age_at_diagnosis', value: 40 } },
				],
			},
			fields: ['analysis_id'],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 1);
		assert.deepEqual(
			(structured.hits ?? []).map((hit) => hit.analysis_id),
			['a-003'],
		);
	});

	test('4.omitting fields returns a count-only result without hits', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: EMPTY_ROOT_SQON,
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 5);
		assert.ok(!('hits' in structured), 'expected no hits key on a count-only result');
		assert.ok(!('aggregations' in structured), 'expected no aggregations key on a hits query');
	});

	test('5.sort, first, and offset paginate the hits in order', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: EMPTY_ROOT_SQON,
			fields: ['analysis_id', 'age_at_diagnosis'],
			sort: [{ fieldName: 'age_at_diagnosis', order: 'asc' }],
			first: 2,
			offset: 1,
		});
		const structured = getStructured(result);

		// Ages ascending are 8, 34, 45, 51, 62: offset 1, first 2 selects 34 and 45.
		assert.equal(structured.total, 5);
		assert.deepEqual(
			(structured.hits ?? []).map((hit) => hit.analysis_id),
			['a-001', 'a-005'],
		);
	});

	test('6.aggregations query returns buckets for keyword fields and stats for numeric fields', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: EMPTY_ROOT_SQON,
			queryType: 'aggregations',
			aggregationFields: ['vital_status', 'age_at_diagnosis'],
		});
		const structured = getStructured(result);

		assert.equal(structured.queryType, 'aggregations');
		assert.ok(!('total' in structured), 'expected no total on an aggregations-only result');
		assert.ok(!('hits' in structured), 'expected no hits on an aggregations-only result');

		const vitalStatus = structured.aggregations?.vital_status;
		assert.ok(vitalStatus?.buckets, 'expected buckets for vital_status');
		assert.equal(vitalStatus.bucket_count, 3);
		const docCountsByKey = Object.fromEntries(vitalStatus.buckets.map((bucket) => [bucket.key, bucket.doc_count]));
		assert.deepEqual(docCountsByKey, { Alive: 2, Deceased: 2, Unknown: 1 });

		const ageStats = structured.aggregations?.age_at_diagnosis?.stats;
		assert.ok(ageStats, 'expected stats for age_at_diagnosis');
		assert.deepEqual(ageStats, { min: 8, max: 62, avg: 40, sum: 200, count: 5 });
	});

	test("7.queryType 'both' returns hits and aggregations narrowed by the same SQON", async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'and', content: [{ op: 'gt', content: { fieldName: 'age_at_diagnosis', value: 40 } }] },
			queryType: 'both',
			fields: ['analysis_id'],
			aggregationFields: ['vital_status'],
		});
		const structured = getStructured(result);

		assert.equal(structured.queryType, 'both');
		assert.equal(structured.total, 3);
		assert.equal(structured.hits?.length, 3);

		const vitalStatus = structured.aggregations?.vital_status;
		assert.ok(vitalStatus?.buckets, 'expected buckets for vital_status');
		const docCountsByKey = Object.fromEntries(vitalStatus.buckets.map((bucket) => [bucket.key, bucket.doc_count]));
		assert.deepEqual(docCountsByKey, { Alive: 1, Deceased: 2 });
	});

	test('8.executes against the requested catalogue in multi-catalogue mode', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: EMPTY_ROOT_SQON,
			fields: ['sample_id'],
		});
		const structured = getStructured(result);

		assert.equal(structured.catalogueId, 'catalogue-b');
		assert.equal(structured.documentType, 'modelB');
		assert.equal(structured.endpoint, '/catalogue-b/graphql');
		assert.equal(structured.total, 2);
		const ids = (structured.hits ?? []).map((hit) => hit.sample_id).sort();
		assert.deepEqual(ids, ['b-001', 'b-002']);
	});

	test('9.unknown catalogue returns an error listing the available catalogues', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'this-catalogue-does-not-exist',
			sqon: EMPTY_ROOT_SQON,
		});
		const text = getErrorText(result);

		assert.match(text, /not configured/);
		assert.match(text, /catalogue-a/);
		assert.match(text, /catalogue-b/);
	});

	test("10.SQON referencing another catalogue's field fails validation for this catalogue", async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: { op: 'in', content: { fieldName: 'vital_status', value: ['Alive'] } },
			fields: ['sample_id'],
		});
		const text = getErrorText(result);

		assert.match(text, /SQON references unknown field "vital_status"/);
		assert.match(text, /get_catalogue_fields/);
	});

	test('11.SQON operator invalid for the field type fails validation', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'gt', content: { fieldName: 'vital_status', value: 40 } },
			fields: ['analysis_id'],
		});
		const text = getErrorText(result);

		assert.match(text, /"gt" is not valid for field "vital_status"/);
	});

	test('12.missing SQON returns an error pointing at the empty root SQON', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			fields: ['analysis_id'],
		});
		const text = getErrorText(result);

		assert.match(text, /A SQON is required/);
	});

	test("13.queryType 'aggregations' without aggregationFields returns an error", async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: EMPTY_ROOT_SQON,
			queryType: 'aggregations',
		});
		const text = getErrorText(result);

		assert.match(text, /requires at least one entry in aggregationFields/);
	});

	// Confirmation is now a two-request exchange: the tool returns `input_required`, the client
	// fulfils the embedded elicitation and re-invokes with the answer attached. The client driver
	// does that automatically, so `callTool` still resolves with the final result and these
	// assertions are unchanged from the pre-migration flow.
	test('14.declining the elicitation confirmation skips execution', async () => {
		const elicitMessages: string[] = [];
		const elicitingClient = await connectElicitingClient(getServerUrl(), (request) => {
			elicitMessages.push(request.params.message);
			return { action: 'decline' };
		});

		try {
			const result = await callExecuteQuery(elicitingClient, {
				catalogueId: 'catalogue-a',
				sqon: EMPTY_ROOT_SQON,
				fields: ['analysis_id'],
			});
			const structured = getStructured(result);

			assert.equal(elicitMessages.length, 1, 'expected exactly one elicitation request');
			assert.match(elicitMessages[0], /catalogue-a/);
			assert.match(elicitMessages[0], /ArrangerMcpExecuteQuery/);

			assert.equal(structured.executed, false);
			assert.ok(!('total' in structured), 'expected no query results when execution was declined');
			assert.match(structured.message ?? '', /declined/);
		} finally {
			await elicitingClient.close();
		}
	});

	test('15.accepting the elicitation confirmation executes the query', async () => {
		const elicitingClient = await connectElicitingClient(getServerUrl(), () => ({
			action: 'accept',
			content: { confirm: true },
		}));

		try {
			const result = await callExecuteQuery(elicitingClient, {
				catalogueId: 'catalogue-a',
				sqon: EMPTY_ROOT_SQON,
				fields: ['analysis_id'],
			});
			const structured = getStructured(result);

			assert.equal(structured.executed, true);
			assert.equal(structured.total, 5);
		} finally {
			await elicitingClient.close();
		}
	});

	test('16.hits query with a canonical wildcard condition matches case-insensitively', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'wildcard', content: { fieldNames: ['vital_status'], value: 'ali*' } },
			fields: ['analysis_id'],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 2);
		const ids = (structured.hits ?? []).map((hit) => hit.analysis_id).sort();
		assert.deepEqual(ids, ['a-001', 'a-003']);
	});

	test("17.hits query with the legacy 'filter' alias behaves as a wildcard condition", async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'filter', content: { fieldNames: ['vital_status'], value: 'ali*' } },
			fields: ['analysis_id'],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 2);
		const ids = (structured.hits ?? []).map((hit) => hit.analysis_id).sort();
		assert.deepEqual(ids, ['a-001', 'a-003']);
	});

	// Catalogue B carries three fields whose raw ES names GraphQL disallows: `ca19-9_level`,
	// `2020_baseline`, and the object path `donor-info.age-at-diagnosis`. The generated schema
	// exposes them under sanitized names, so these tests pin the MCP server to the same rules the
	// schema was built with. Before that, execute_query rejected all three outright.
	//
	// Both halves of the round trip are asserted: the sanitized names the response is keyed by,
	// and the values behind them. The values matter as much as the keys, because the two are
	// resolved by different code with different needs. This server sanitizes names on the way into
	// the query document, while Arranger has to send Elasticsearch the *raw* names to read the
	// values back. A regression in either direction is quiet, showing up as a `null` value or an
	// empty aggregation under a key that still looks correct.
	//
	// Dataset reference (test/assets/catalogue_b.data.json):
	//   b-001 ca19-9 12.5 low  age 47 | b-002 ca19-9 37.5 high age 61
	test('18.hits query addresses fields whose raw names GraphQL disallows', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: EMPTY_ROOT_SQON,
			fields: ['sample_id', 'ca19-9_level', '2020_baseline'],
			sort: [{ fieldName: 'sample_id', order: 'asc' }],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 2);
		// Hits come back under the schema's names, not the raw introspection names: a hyphen
		// becomes `_`, and a leading digit gets an `_` prefix. A name the server had not sanitized
		// the same way would not appear in the response at all.
		assert.deepEqual(structured.hits, [
			{ sample_id: 'b-001', ca19_9_level: 12.5, _2020_baseline: 'low' },
			{ sample_id: 'b-002', ca19_9_level: 37.5, _2020_baseline: 'high' },
		]);
	});

	test('19.hits query traverses an object container whose name GraphQL disallows', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: EMPTY_ROOT_SQON,
			fields: ['sample_id', 'donor-info.age-at-diagnosis'],
			sort: [{ fieldName: 'sample_id', order: 'asc' }],
		});
		const structured = getStructured(result);

		assert.equal(structured.total, 2);
		// The container segment is sanitized too, not just the scalar field: the selection set has to nest
		// `age_at_diagnosis` under `donor_info` for the schema to accept the query at all, and the
		// object nesting has to survive into the compacted hit.
		assert.deepEqual(structured.hits, [
			{ sample_id: 'b-001', donor_info: { age_at_diagnosis: 47 } },
			{ sample_id: 'b-002', donor_info: { age_at_diagnosis: 61 } },
		]);
	});

	test('20.aggregations key off the sanitized flat name, not just dot-to-underscore', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: EMPTY_ROOT_SQON,
			queryType: 'aggregations',
			aggregationFields: ['ca19-9_level', '2020_baseline', 'donor-info.age-at-diagnosis'],
		});
		const structured = getStructured(result);

		// Dots become `__` and every other disallowed character becomes `_`, so both rules show
		// up in one key: `donor-info.age-at-diagnosis` -> `donor_info__age_at_diagnosis`.
		assert.deepEqual(Object.keys(structured.aggregations ?? {}).sort(), [
			'_2020_baseline',
			'ca19_9_level',
			'donor_info__age_at_diagnosis',
		]);

		// `stats` for the two numerics, `buckets` for the keyword. A non-zero `count` is the part
		// that proves the agg ran against the real ES field: aggregating on a name Elasticsearch
		// does not have still returns a well-formed, empty result.
		assert.deepEqual(structured.aggregations?.ca19_9_level?.stats, {
			min: 12.5,
			max: 37.5,
			avg: 25,
			sum: 50,
			count: 2,
		});
		assert.deepEqual(structured.aggregations?.donor_info__age_at_diagnosis?.stats, {
			min: 47,
			max: 61,
			avg: 54,
			sum: 108,
			count: 2,
		});

		const baseline = structured.aggregations?._2020_baseline;
		assert.ok(baseline?.buckets, 'expected buckets for 2020_baseline');
		assert.deepEqual(Object.fromEntries(baseline.buckets.map((bucket) => [bucket.key, bucket.doc_count])), {
			high: 1,
			low: 1,
		});
	});

	// A SQON travels as a GraphQL variable, never inside the query document, so its field names are
	// never parsed as GraphQL identifiers and stay raw. This is the asymmetry with the sanitized
	// `fields`/`aggregationFields` above, and the reason build_sqon needed no change.
	test('21.SQON conditions keep the raw field name a sanitized selection cannot use', async () => {
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-b',
			sqon: { op: 'gt', content: { fieldName: 'ca19-9_level', value: 20 } },
			fields: ['sample_id', 'ca19-9_level'],
		});
		const structured = getStructured(result);

		// b-001 is 12.5 and b-002 is 37.5, so filtering on the raw hyphenated name selects b-002.
		assert.equal(structured.total, 1);
		assert.deepEqual(structured.hits, [{ sample_id: 'b-002', ca19_9_level: 37.5 }]);
	});

	test('23.aggregations query with a lone condition at the root counts within that condition', async () => {
		// Ages are 34, 51, 62, 8, 45, so three documents are over 40: one Alive, two Deceased.
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'gt', content: { fieldName: 'age_at_diagnosis', value: 40 } },
			queryType: 'aggregations',
			aggregationFields: ['vital_status'],
		});
		const structured = getStructured(result);

		const vitalStatus = structured.aggregations?.vital_status;
		assert.ok(vitalStatus?.buckets, 'expected buckets for vital_status');
		const docCountsByKey = Object.fromEntries(vitalStatus.buckets.map((bucket) => [bucket.key, bucket.doc_count]));
		assert.deepEqual(docCountsByKey, { Alive: 1, Deceased: 2 });
	});

	test('24.aggregations query with a lone condition on the aggregated field counts every document', async () => {
		// A facet does not filter itself by default, so a lone condition on its own field is lifted whole.
		const result = await callExecuteQuery(getClient(), {
			catalogueId: 'catalogue-a',
			sqon: { op: 'in', content: { fieldName: 'vital_status', value: ['Deceased'] } },
			queryType: 'aggregations',
			aggregationFields: ['vital_status'],
		});
		const structured = getStructured(result);

		const vitalStatus = structured.aggregations?.vital_status;
		assert.ok(vitalStatus?.buckets, 'expected buckets for vital_status');
		const docCountsByKey = Object.fromEntries(vitalStatus.buckets.map((bucket) => [bucket.key, bucket.doc_count]));
		assert.deepEqual(docCountsByKey, { Alive: 2, Deceased: 2, Unknown: 1 });
	});

	// With 2025-era serving gone, a client that cannot elicit is the only remaining route to running
	// a query nobody approved. Refusing is what makes confirm-before-execute an invariant of the tool
	// rather than something the caller can opt out of by omitting a capability.
	test('22.refuses a client that did not declare elicitation, rather than executing unconfirmed', async () => {
		const silentClient = await connectMcpClient(getServerUrl(), 'arranger-mcp-server-integration-tests-no-elicit');

		try {
			const result = await callExecuteQuery(silentClient, {
				catalogueId: 'catalogue-a',
				sqon: EMPTY_ROOT_SQON,
				fields: ['analysis_id'],
			});
			const text = getErrorText(result);

			assert.match(text, /elicitation/);
			// Points at the tool that inspects a filter without running it, so the refusal is
			// actionable rather than a dead end.
			assert.match(text, /build_sqon/);
		} finally {
			await silentClient.close();
		}
	});
};
