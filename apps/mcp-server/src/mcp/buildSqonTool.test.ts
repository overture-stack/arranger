import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { type McpServer } from '@modelcontextprotocol/server';
import { getSqonFieldOperatorDetails } from '@overture-stack/sqon';
import type { z as zod } from 'zod';

import { ArrangerRequestError, type ArrangerClient } from '#arranger/client.js';
import { BUILD_SQON_OPERATORS, describeOperators, registerBuildSqonTool } from '#mcp/buildSqonTool.js';
import { createConfirmationCodec } from '#mcp/requestState.js';
import { type ArrangerMcpConfig } from '#utils/config.js';

/** Fixed HMAC key so the confirmation codec is deterministic and does not warn about a per-process one. */
const TEST_SIGNING_KEY = 'arranger-mcp-test-request-state-signing-key';

const config: ArrangerMcpConfig = {
	arrangerBaseUrl: 'https://arranger.test',
	catalogues: ['participants', 'files'],
	requestTimeoutMs: 10_000,
	mcp: {
		host: '0.0.0.0',
		port: 3100,
		path: '/mcp',
		pingPath: '/ping',
		allowedHosts: ['arranger-mcp'],
		allowedOrigins: [],
		requestStateSecret: TEST_SIGNING_KEY,
		maxBodyBytes: 102_400,
	},
};

const requestStateCodec = createConfirmationCodec(config);

const introspection = {
	catalogId: 'participants',
	documentType: 'participant',
	generatedAt: '2026-01-01T00:00:00.000Z',
	meta: { authFiltered: false },
	operators: {
		keyword: ['in', 'not-in', 'some-not-in', 'all', 'filter'],
		long: ['in', 'not-in', 'gt', 'gte', 'lt', 'lte', 'between'],
		date: ['gt', 'gte', 'lt', 'lte', 'between'],
	},
	fields: {
		study: { displayName: 'Study', isArray: false, type: 'keyword' },
		'donor.sex': { displayName: 'Biological Sex', isArray: false, type: 'keyword' },
		'donor.age_at_diagnosis': { displayName: 'Age at Diagnosis', isArray: false, type: 'long', unit: 'years' },
		'donor.enrolled_on': { displayName: 'Enrolment Date', isArray: false, type: 'date' },
		biomarkers: { displayName: 'Biomarkers', isArray: true, type: 'keyword' },
		'donor.legacy_tag': { displayName: 'Legacy Tag', isArray: null, type: 'keyword' },
	},
};

type ToolResult = {
	content: { type: string; text: string }[];
	structuredContent?: Record<string, unknown>;
	isError?: boolean;
};

type CapturedTool = {
	name: string;
	config: {
		description: string;
		// A `ZodObject` rather than a raw shape: SDK v2 deprecates the raw-shape overloads of
		// `registerTool`, so the tool passes a wrapped schema and this parses with it directly.
		inputSchema: zod.ZodObject<Record<string, zod.ZodType>>;
		outputSchema: zod.ZodType;
		title: string;
	};
	handler: (args: Record<string, unknown>) => Promise<ToolResult>;
};

/**
 * A stub client exposing only `getCatalogueIntrospection`: the sole Arranger call `build_sqon`
 * makes. The rest throw so an unexpected request fails loudly rather than returning undefined.
 */
const stubClient = (getCatalogueIntrospection: (catalogueId: string) => Promise<unknown>): ArrangerClient => {
	const unused = (name: string) => (): never => {
		throw new Error(`build_sqon should not call ${name}`);
	};
	return {
		getCatalogueIntrospection,
		getServerIntrospection: unused('getServerIntrospection'),
		getSqonIntrospection: unused('getSqonIntrospection'),
		executeQuery: unused('executeQuery'),
	} as unknown as ArrangerClient;
};

const healthyClient = stubClient(() => Promise.resolve(introspection));

const captureTool = (client: ArrangerClient): CapturedTool => {
	const registered: CapturedTool[] = [];
	const server = {
		registerTool: (name: string, toolConfig: unknown, handler: unknown) => {
			registered.push({ name, config: toolConfig, handler } as unknown as CapturedTool);
		},
	};

	registerBuildSqonTool(server as unknown as McpServer, { client, config, requestStateCodec });

	const tool = registered[0];
	if (!tool) {
		throw new Error('registerBuildSqonTool registered no tool');
	}
	return tool;
};

/** Parses input through the registered input schema, exactly as the SDK does, then runs the handler. */
const invoke = async (client: ArrangerClient, input: Record<string, unknown>): Promise<ToolResult> => {
	const tool = captureTool(client);
	return tool.handler(tool.config.inputSchema.parse(input) as Record<string, unknown>);
};

const buildSqon = async (input: Record<string, unknown>, client: ArrangerClient = healthyClient) => {
	const result = await invoke(client, input);
	if (result.isError === true) {
		throw new Error(`expected a built SQON, got an error result: ${result.content[0]?.text}`);
	}
	if (!result.structuredContent) {
		throw new Error('expected structuredContent on a successful result');
	}
	return { result, output: result.structuredContent };
};

const expectError = async (input: Record<string, unknown>, client: ArrangerClient = healthyClient): Promise<string> => {
	const result = await invoke(client, input);
	assert.equal(result.isError, true, 'expected an error result');
	return result.content[0]?.text ?? '';
};

const inCondition = (fieldName: string, value: unknown) => ({ fieldName, operator: 'in', value });

suite('BUILD_SQON_OPERATORS', () => {
	test('offers every operator modules/sqon implements except the text operator it cannot build', () => {
		assert.deepEqual(
			[...BUILD_SQON_OPERATORS],
			['in', 'not-in', 'some-not-in', 'gt', 'gte', 'lt', 'lte', 'between', 'all', 'wildcard'],
		);
	});

	// `fuzzy` has no implementation in modules/sqon, and addFilterClause's text branch ignores
	// `operator` and builds a wildcard condition regardless, so offering it would silently run a
	// different query than the one asked for.
	test('excludes the text operator that has no implementation', () => {
		assert.ok(!BUILD_SQON_OPERATORS.includes('fuzzy' as never));
	});

	test('excludes every operator alias', () => {
		for (const alias of ['=', '==', '>=', '<=', '>', '<', '!=', 'filter']) {
			assert.ok(!BUILD_SQON_OPERATORS.includes(alias as never), `${alias} should not be offered`);
		}
	});

	test('names only operators the SQON module actually implements', () => {
		const known = new Set(getSqonFieldOperatorDetails().map(({ op }) => op));
		for (const operator of BUILD_SQON_OPERATORS) {
			assert.ok(known.has(operator), `${operator} has no operator detail in @overture-stack/sqon`);
		}
	});
});

suite('describeOperators', () => {
	test('describes each requested operator on its own line, under one lead sentence', () => {
		const lines = describeOperators(['gt', 'lt']).split('\n');
		assert.equal(lines.length, 3);
		assert.ok(lines[0].startsWith('The comparison this condition applies.'));
		assert.ok(lines[1].startsWith('- "gt": '));
		assert.ok(lines[2].startsWith('- "lt": '));
	});

	test('describes an operator exactly once', () => {
		const description = describeOperators(BUILD_SQON_OPERATORS);
		for (const operator of BUILD_SQON_OPERATORS) {
			const occurrences = description.split(`- "${operator}": `).length - 1;
			assert.equal(occurrences, 1, `${operator} should be described once`);
		}
	});

	test('says nothing about operators that were not requested', () => {
		const description = describeOperators(['in', 'not-in']);
		assert.ok(!description.includes('"wildcard"'));
		assert.ok(!description.includes('"between"'));
	});

	// modules/sqon reports these operators as applying to every field type, but a catalogue
	// withholds them from some types, and `validateConditionInputs` enforces the catalogue. Claiming "any
	// field type" here would advertise a condition the tool then rejects, so the description says
	// nothing about field types and lets the `conditions` array description name the catalogue instead.
	test('claims no field types for an operator modules/sqon does not restrict', () => {
		for (const operator of ['in', 'wildcard', 'all', 'some-not-in']) {
			const description = describeOperators([operator]);
			assert.ok(!description.includes('any field type'), `${operator} should not claim any field type`);
			assert.ok(!description.includes('applies to'), `${operator} should not name field types at all`);
			assert.ok(description.includes('value is'), `${operator} should still name its value type`);
		}
	});

	test('names the field types for an operator modules/sqon does restrict', () => {
		for (const operator of ['gt', 'between']) {
			const description = describeOperators([operator]);
			assert.ok(description.includes('applies to '), `${operator} should name its field types`);
			assert.ok(description.includes('date'), `${operator} should list date among them`);
		}
	});

	test('names the applicable field types for a type-restricted operator', () => {
		const description = describeOperators(['between']);
		assert.ok(!description.includes('any field type'));
		assert.ok(description.includes('value is'));
	});

	test('returns just the lead sentence when no operator matches', () => {
		assert.equal(describeOperators(['not-an-operator']).split('\n').length, 1);
	});
});

suite('build_sqon registration', () => {
	test('registers under the name execute_query and the server instructions point at', () => {
		assert.equal(captureTool(healthyClient).name, 'build_sqon');
	});

	test('tells the caller to read field metadata first and to hand the result to execute_query', () => {
		const { description } = captureTool(healthyClient).config;
		assert.ok(description.includes('get_catalogue_fields'));
		assert.ok(description.includes('execute_query'));
	});

	test('documents the empty SQON shortcut so an unfiltered query skips this tool', () => {
		assert.ok(captureTool(healthyClient).config.description.includes('{"op":"and","content":[]}'));
	});
});

suite('build_sqon input schema', () => {
	const schema = captureTool(healthyClient).config.inputSchema;
	const parse = (input: Record<string, unknown>) => schema.safeParse(input);
	const oneCondition = (condition: Record<string, unknown>) => ({
		catalogueId: 'participants',
		combination: 'and',
		conditions: [condition],
	});

	test('accepts a scalar value for an in-like operator', () => {
		assert.equal(parse(oneCondition(inCondition('study', 'A'))).success, true);
	});

	test('accepts an array of values for an in-like operator', () => {
		assert.equal(parse(oneCondition(inCondition('study', ['A', 'B']))).success, true);
	});

	test('rejects an empty value array, which would filter on nothing', () => {
		assert.equal(parse(oneCondition(inCondition('study', []))).success, false);
	});

	test('accepts a number or a date string as a range bound', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'gte', value: 40 })).success, true);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'gte', value: '2020-01-01' })).success, true);
	});

	test('rejects an operator alias, which would silently drop the condition when folded', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: '>=', value: 40 })).success, false);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: '=', value: 'A' })).success, false);
	});

	test('accepts a wildcard condition naming its fields with fieldNames', () => {
		assert.equal(parse(oneCondition({ fieldNames: ['a', 'b'], operator: 'wildcard', value: '*A*' })).success, true);
		assert.equal(parse(oneCondition({ fieldNames: ['a'], operator: 'wildcard', value: '*A*' })).success, true);
	});

	// The union discriminates on `operator`, so each branch carries only the field property its own
	// operator takes. That enforces the fieldName/fieldNames split structurally, with no refinement.
	test('rejects a wildcard condition that names its field with the singular fieldName', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'wildcard', value: '*A*' })).success, false);
	});

	test('rejects a scalar condition that names its fields with the plural fieldNames', () => {
		assert.equal(parse(oneCondition({ fieldNames: ['a'], operator: 'in', value: 'A' })).success, false);
	});

	test('rejects an empty fieldNames array, and an empty name within it', () => {
		assert.equal(parse(oneCondition({ fieldNames: [], operator: 'wildcard', value: '*A*' })).success, false);
		assert.equal(parse(oneCondition({ fieldNames: [''], operator: 'wildcard', value: '*A*' })).success, false);
	});

	test('rejects a non-string or empty wildcard value', () => {
		assert.equal(parse(oneCondition({ fieldNames: ['a'], operator: 'wildcard', value: 40 })).success, false);
		assert.equal(parse(oneCondition({ fieldNames: ['a'], operator: 'wildcard', value: '' })).success, false);
	});

	test('rejects "fuzzy", which has no implementation to build', () => {
		assert.equal(parse(oneCondition({ fieldNames: ['a'], operator: 'fuzzy', value: 'jon' })).success, false);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'fuzzy', value: 'jon' })).success, false);
	});

	test('requires an array value for "all", which cannot take a bare scalar', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'all', value: ['A', 'B'] })).success, true);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'all', value: 'A' })).success, false);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'all', value: [] })).success, false);
	});

	test('accepts "some-not-in" on the in-like branch', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'some-not-in', value: ['A'] })).success, true);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'some-not-in', value: 'A' })).success, true);
	});

	test('requires exactly two bounds for "between"', () => {
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'between', value: [40, 60] })).success, true);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'between', value: [40] })).success, false);
		assert.equal(parse(oneCondition({ fieldName: 'a', operator: 'between', value: [40, 60, 80] })).success, false);
	});

	test('accepts an optional negate flag', () => {
		assert.equal(parse(oneCondition({ ...inCondition('study', 'A'), negate: true })).success, true);
	});

	test('rejects a batch with no conditions', () => {
		assert.equal(parse({ catalogueId: 'participants', combination: 'and', conditions: [] }).success, false);
	});

	test('rejects an empty catalogueId or fieldName', () => {
		assert.equal(
			parse({ catalogueId: '', combination: 'and', conditions: [inCondition('a', 'A')] }).success,
			false,
		);
		assert.equal(parse(oneCondition(inCondition('', 'A'))).success, false);
	});

	test('rejects a combination other than and/or', () => {
		assert.equal(
			parse({ catalogueId: 'participants', combination: 'xor', conditions: [inCondition('a', 'A')] }).success,
			false,
		);
	});

	test('reports every invalid condition in a batch, not just the first', () => {
		const result = parse({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				inCondition('a', 'A'),
				{ fieldName: 'b', operator: 'between', value: [1] },
				inCondition('c', []),
			],
		});
		assert.equal(result.success, false);
		const failedIndexes = new Set(!result.success ? result.error.issues.map((issue) => issue.path[1]) : []);
		assert.deepEqual([...failedIndexes].sort(), [1, 2]);
	});
});

suite('build_sqon catalogue resolution', () => {
	test('rejects a catalogue that is not in the configured allowlist, without calling Arranger', async () => {
		const client = stubClient(() => {
			throw new Error('the allowlist must be checked before any request');
		});
		const message = await expectError(
			{ catalogueId: 'secret', combination: 'and', conditions: [inCondition('a', 'A')] },
			client,
		);
		assert.ok(message.includes('is not configured on this server'));
		assert.ok(message.includes('participants, files'));
		assert.ok(message.includes('list_catalogues'));
	});

	test('distinguishes a catalogue Arranger does not have from one this server does not allow', async () => {
		const client = stubClient(() =>
			Promise.reject(
				new ArrangerRequestError({
					message: 'not found',
					url: 'https://arranger.test/introspection/files',
					status: 404,
				}),
			),
		);
		const message = await expectError(
			{ catalogueId: 'files', combination: 'and', conditions: [inCondition('a', 'A')] },
			client,
		);
		assert.ok(message.includes('the Arranger server does not have it'));
		assert.ok(message.includes('list_catalogues'));
	});

	test('reports a failed catalogue as unavailable, relaying what Arranger said', async () => {
		const client = stubClient(() =>
			Promise.resolve({
				catalogueId: 'participants',
				documentType: '',
				status: 'failed',
				error: { code: 'index_not_found', message: 'Index "participants" does not exist.' },
			}),
		);
		const message = await expectError(
			{ catalogueId: 'participants', combination: 'and', conditions: [inCondition('study', 'A')] },
			client,
		);
		assert.ok(message.includes('is not currently available'));
		assert.ok(message.includes('index_not_found'));
		assert.ok(message.includes('Index "participants" does not exist.'));
		assert.ok(message.includes('Rewriting the query will not help'));
	});

	test('reports a failed catalogue that carries no error detail', async () => {
		const client = stubClient(() =>
			Promise.resolve({ catalogueId: 'participants', documentType: '', status: 'failed' }),
		);
		const message = await expectError(
			{ catalogueId: 'participants', combination: 'and', conditions: [inCondition('study', 'A')] },
			client,
		);
		assert.ok(message.includes('is not currently available'));
		assert.ok(message.includes('Arranger reports') === false);
	});

	test('surfaces a non-404 Arranger failure rather than misreporting it as a missing catalogue', async () => {
		const client = stubClient(() =>
			Promise.reject(
				new ArrangerRequestError({
					message: 'Request to https://arranger.test/introspection/participants timed out after 10000ms.',
					url: 'https://arranger.test/introspection/participants',
					isTimeout: true,
				}),
			),
		);
		const message = await expectError(
			{ catalogueId: 'participants', combination: 'and', conditions: [inCondition('study', 'A')] },
			client,
		);
		assert.ok(message.startsWith('Unexpected error while building the sqon:'));
		assert.ok(message.includes('timed out'));
		assert.ok(!message.includes('does not have it'));
	});

	test('does not crash on an introspection payload it cannot parse', async () => {
		const client = stubClient(() => Promise.resolve({ catalogId: 'participants' }));
		const message = await expectError(
			{ catalogueId: 'participants', combination: 'and', conditions: [inCondition('study', 'A')] },
			client,
		);
		assert.ok(message.startsWith('Unexpected error while building the sqon:'));
	});
});

suite('build_sqon SQON building', () => {
	test('folds several "and" conditions into one flat group', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				inCondition('donor.sex', ['Male']),
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gte', value: 40 },
				inCondition('study', ['A', 'B']),
			],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
				{ op: 'gte', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
				{ op: 'in', content: { fieldName: 'study', value: ['A', 'B'] } },
			],
		});
	});

	test('folds several "or" conditions into one flat group', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [inCondition('donor.sex', ['Male']), inCondition('study', ['A'])],
		});
		assert.deepEqual(output.sqon, {
			op: 'or',
			content: [
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
				{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
			],
		});
	});

	test('leaves a negated condition under its own "not", which is already a group root', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: 70, negate: true }],
		});
		assert.deepEqual(output.sqon, {
			op: 'not',
			content: [{ op: 'gt', content: { fieldName: 'donor.age_at_diagnosis', value: 70 } }],
		});
	});

	test('negates only the condition it was asked to, not the whole batch', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				inCondition('donor.sex', ['Male']),
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: 70, negate: true },
			],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
				{ op: 'not', content: [{ op: 'gt', content: { fieldName: 'donor.age_at_diagnosis', value: 70 } }] },
			],
		});
	});

	test('wraps a scalar in-like value in an array', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', 'A')],
		});
		assert.deepEqual(output.sqon, { op: 'in', content: { fieldName: 'study', value: ['A'] } });
	});

	test('keeps "between" bounds as a two-element range', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.age_at_diagnosis', operator: 'between', value: [40, 60] }],
		});
		assert.deepEqual(output.sqon, {
			op: 'between',
			content: { fieldName: 'donor.age_at_diagnosis', value: [40, 60] },
		});
	});

	test('keeps a quoted range bound on a date field', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.enrolled_on', operator: 'gte', value: '2020-01-01' }],
		});
		assert.deepEqual(output.sqon, { op: 'gte', content: { fieldName: 'donor.enrolled_on', value: '2020-01-01' } });
	});
});

suite('build_sqon existingSqon', () => {
	const andRootedSqon = {
		op: 'and',
		content: [{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } }],
	};

	test('adds a condition to an and-rooted SQON returned by an earlier call', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: andRootedSqon,
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
				{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
			],
		});
	});

	test('widens an earlier "in" condition on the same field instead of ANDing an unsatisfiable second one', async () => {
		// "also include study B": reduceSqon deliberately no longer merges same-field "in" under
		// "and" (doing so would silently turn an intersection into a union), so build_sqon has to
		// widen the existing condition itself rather than relying on normalization to do it.
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', 'B')],
			existingSqon: { op: 'in', content: { fieldName: 'study', value: ['A'] } },
		});
		assert.deepEqual(output.sqon, { op: 'in', content: { fieldName: 'study', value: ['A', 'B'] } });
		assert.equal(output.conditionCount, 1);
	});

	// A later condition applies to the whole earlier filter, so it widens a branch only when the call
	// combines the same way that filter's root does.
	test('narrows an "or" built by an earlier call, rather than widening one of its branches', async () => {
		const { output: first } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [inCondition('study', ['A']), inCondition('donor.sex', ['Female'])],
		});
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['B'])],
			existingSqon: first.sqon,
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [first.sqon, { op: 'in', content: { fieldName: 'study', value: ['B'] } }],
		});
	});

	test('narrows an "or" holding an empty group, rather than widening its condition', async () => {
		const existingSqon = {
			op: 'or',
			content: [
				{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
				{ op: 'and', content: [] },
			],
		};
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['B'])],
			existingSqon,
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [existingSqon, { op: 'in', content: { fieldName: 'study', value: ['B'] } }],
		});
	});

	test('widens a branch of an "or" when the call also combines with "or"', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [inCondition('study', ['B'])],
			existingSqon: {
				op: 'or',
				content: [
					{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
					{ op: 'in', content: { fieldName: 'donor.sex', value: ['Female'] } },
				],
			},
		});
		assert.deepEqual(output.sqon, {
			op: 'or',
			content: [
				{ op: 'in', content: { fieldName: 'study', value: ['A', 'B'] } },
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Female'] } },
			],
		});
	});

	test('preserves an existing multi-condition "and" as one branch when combining with "or"', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [inCondition('study', ['A'])],
			existingSqon: {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
					{ op: 'gte', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
				],
			},
		});
		assert.deepEqual(output.sqon, {
			op: 'or',
			content: [
				{
					op: 'and',
					content: [
						{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
						{ op: 'gte', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
					],
				},
				{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
			],
		});
	});

	test('treats an empty root SQON as no filter at all', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: { op: 'and', content: [] },
		});
		assert.deepEqual(output.sqon, { op: 'in', content: { fieldName: 'study', value: ['A'] } });
		assert.equal(output.conditionCount, 1);
	});

	// An empty group means every document, so folding a condition into an existingSqon keeps one wherever
	// removing it would change what the filter matches.
	const studyA = { op: 'in', content: { fieldName: 'study', value: ['A'] } };
	const excludesEverything = 'none of ( Study is "A", ( matches anything ) ) and Biological Sex is "Male"';
	const includesEverything = '( Study is "A" or ( matches anything ) ) and Biological Sex is "Male"';
	for (const [description, existingSqon, summary] of [
		[
			'an empty and beside a condition under not',
			{ op: 'not', content: [studyA, { op: 'and', content: [] }] },
			excludesEverything,
		],
		[
			'an empty not beside a condition under not',
			{ op: 'not', content: [studyA, { op: 'not', content: [] }] },
			excludesEverything,
		],
		[
			'an empty and beside a condition under or',
			{ op: 'or', content: [studyA, { op: 'and', content: [] }] },
			includesEverything,
		],
		[
			'an empty or beside a condition under or',
			{ op: 'or', content: [studyA, { op: 'or', content: [] }] },
			includesEverything,
		],
	] as const) {
		test(`keeps ${description} when folding a condition into an existingSqon`, async () => {
			const { output } = await buildSqon({
				catalogueId: 'participants',
				combination: 'and',
				conditions: [inCondition('donor.sex', ['Male'])],
				existingSqon,
			});
			assert.deepEqual(output.sqon, {
				op: 'and',
				content: [existingSqon, { op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } }],
			});
			assert.equal(output.summary, summary);
		});
	}

	test('describes an empty group inside a filter as matching anything, not as the absence of a filter', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
			existingSqon: { op: 'or', content: [studyA, { op: 'or', content: [] }] },
		});
		assert.equal(output.summary, includesEverything);
	});

	// The alias is normalized before the catalogue check, not just before the fold: an existing SQON
	// spelling `gte` as `>=` must not be reported as an operator this catalogue does not accept.
	test('normalizes an operator alias in an existing SQON rather than rejecting it', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: { op: '>=', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'gte', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
				{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
			],
		});
	});

	test('rejects an existing SQON that is not a SQON, naming the offending path', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: { op: 'in', value: ['A'] },
		});
		assert.ok(message.includes('existingSqon is not a valid SQON'));
		assert.ok(message.includes('- at '));
	});

	test('rejects an existing SQON built against a different catalogue, and says to rebuild', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: { op: 'in', content: { fieldName: 'file.size', value: ['A'] } },
		});
		assert.ok(message.startsWith('No SQON was built.'));
		assert.ok(message.includes('existingSqon references unknown field "file.size"'));
		assert.ok(message.includes('rebuild the query for "participants"'));
	});

	test('rejects an existing SQON whose operator does not fit the field it names in this catalogue', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: { op: 'gt', content: { fieldName: 'donor.sex', value: 40 } },
		});
		assert.ok(message.includes('existingSqon operator "gt" is not valid for field "donor.sex"'));
	});

	// The regression this batching exists for: before it, validateConditionInputs returned first and the
	// existingSqon mismatch only surfaced on a second call, after the conditions had been fixed.
	test('reports an unusable existingSqon and an invalid condition in the same response', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.sex', operator: 'gt', value: 40 }],
			existingSqon: { op: 'in', content: { fieldName: 'file.size', value: ['A'] } },
		});
		assert.ok(message.includes('existingSqon references unknown field "file.size"'));
		assert.ok(message.includes('conditions[0]: '));
		assert.ok(message.includes('rebuild the query for "participants"'));
	});

	test('reports a structurally invalid existingSqon alongside an invalid condition, not instead of it', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('not.a.field', ['A'])],
			existingSqon: { op: 'in', value: ['A'] },
		});
		assert.ok(message.includes('existingSqon is not a valid SQON'));
		assert.ok(message.includes('conditions[0]: unknown field "not.a.field"'));
		// The rebuild advice speaks to a SQON built for another catalogue. A value that is not a SQON
		// at all already carries its own remedy, so pointing at catalogues would be misdirection.
		assert.ok(!message.includes('rebuild the query'));
	});

	test('lists existingSqon before the conditions, since a base query from another catalogue has to go first', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.sex', operator: 'gt', value: 40 }],
			existingSqon: { op: 'in', content: { fieldName: 'file.size', value: ['A'] } },
		});
		assert.ok(message.indexOf('existingSqon references') < message.indexOf('conditions[0]: '));
	});

	test('does not offer the rebuild advice when only the conditions are at fault', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.sex', operator: 'gt', value: 40 }],
			existingSqon: andRootedSqon,
		});
		assert.ok(message.includes('conditions[0]: '));
		assert.ok(!message.includes('rebuild the query'));
	});
});

suite('build_sqon text search', () => {
	const wildcard = (fieldNames: string[], value: string) => ({ fieldNames, operator: 'wildcard', value });

	test('builds a wildcard condition carrying every field it searches', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study', 'donor.sex'], '*A*')],
		});
		assert.deepEqual(output.sqon, {
			op: 'wildcard',
			content: { fieldNames: ['study', 'donor.sex'], value: '*A*' },
		});
	});

	test('negates a wildcard condition, which is how "does not contain" is expressed', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ ...wildcard(['study'], '*A*'), negate: true }],
		});
		assert.deepEqual(output.sqon, {
			op: 'not',
			content: [{ op: 'wildcard', content: { fieldNames: ['study'], value: '*A*' } }],
		});
	});

	test('folds a wildcard condition alongside scalar conditions in one group', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male']), wildcard(['study'], '*A*')],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
				{ op: 'wildcard', content: { fieldNames: ['study'], value: '*A*' } },
			],
		});
	});

	// reduceSqon has no merge rule for wildcard, so two text searches on the same fields stay
	// separate rather than being collapsed the way two `in` conditions would be.
	test('keeps two wildcard conditions on the same fields separate', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study'], '*A*'), wildcard(['study'], '*B*')],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'wildcard', content: { fieldNames: ['study'], value: '*A*' } },
				{ op: 'wildcard', content: { fieldNames: ['study'], value: '*B*' } },
			],
		});
	});

	test('summarizes a wildcard condition by the display names of every field it searches', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study', 'donor.sex'], '*A*')],
		});
		assert.equal(output.summary, '( Study, Biological Sex ) wildcard "*A*"');
	});

	test('rejects a wildcard on a field type the catalogue withholds it from', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['donor.age_at_diagnosis'], '*4*')],
		});
		assert.ok(message.includes('operator "wildcard" is not valid for field "donor.age_at_diagnosis"'));
		assert.ok(message.includes('(type "long")'));
	});

	test('reports every invalid field in one wildcard condition, as one condition error', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study', 'not.a.field', 'donor.age_at_diagnosis'], '*A*')],
		});
		assert.ok(message.includes('unknown field "not.a.field"'));
		assert.ok(message.includes('operator "wildcard" is not valid for field "donor.age_at_diagnosis"'));
		assert.equal(message.split('conditions[').length - 1, 1, 'one condition should report one error');
	});

	test('notes that a wildcard value without "*" matches the whole field, not a substring', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study'], 'A')],
		});
		const notes = output.notes as string[];
		assert.ok(notes.some((note) => note.includes('contain no "*"')));
	});

	test('adds no such note when the value carries a wildcard character', async () => {
		const withStar = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study'], '*A*')],
		});
		assert.equal(withStar.output.notes, undefined);

		const withQuestionMark = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study'], 'A?')],
		});
		assert.equal(withQuestionMark.output.notes, undefined);
	});

	test('notes that a text search listing several fields matches a document when any one of them matches', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study', 'donor.sex'], '*A*')],
		});
		assert.deepEqual(output.notes, [
			'A text search listing several fields, such as ( Study, Biological Sex ) wildcard "*A*", matches a document when any one of those fields matches.',
		]);
	});

	test('adds no several-field note when each text search lists one field', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [wildcard(['study'], '*A*'), wildcard(['donor.sex'], '*M*')],
		});
		assert.equal(output.notes, undefined);
	});

	test('notes a several-field text search that arrives in existingSqon', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
			existingSqon: { op: 'wildcard', content: { fieldNames: ['study', 'donor.sex'], value: '*A*' } },
		});
		assert.deepEqual(output.notes, [
			'A text search listing several fields, such as ( Study, Biological Sex ) wildcard "*A*", matches a document when any one of those fields matches.',
		]);
	});

	test('adds the several-field note once however many such searches the filter holds', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [
				{ ...wildcard(['study', 'donor.sex'], '*A*'), negate: true },
				wildcard(['donor.sex', 'study'], '*B*'),
			],
		});
		assert.deepEqual(output.notes, [
			'A text search listing several fields, such as ( Study, Biological Sex ) wildcard "*A*", matches a document when any one of those fields matches.',
		]);
	});

	test('accepts a wildcard condition inside existingSqon and extends it', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			existingSqon: { op: 'wildcard', content: { fieldNames: ['study'], value: '*A*' } },
			conditions: [inCondition('donor.sex', ['Male'])],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'wildcard', content: { fieldNames: ['study'], value: '*A*' } },
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
			],
		});
	});
});

suite('build_sqon set-membership operators', () => {
	test('builds an "all" condition requiring every value', async () => {
		// `study` is declared single-valued (`isArray: false`), so `all` with more than one value
		// would trip the cardinality gate below: use a field confirmed multi-valued instead.
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'biomarkers', operator: 'all', value: ['A', 'B'] }],
		});
		assert.deepEqual(output.sqon, { op: 'all', content: { fieldName: 'biomarkers', value: ['A', 'B'] } });
		assert.equal(output.summary, 'Biomarkers has all of ( "A", "B" )');
	});

	test('builds a "some-not-in" condition', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'study', operator: 'some-not-in', value: ['A'] }],
		});
		assert.deepEqual(output.sqon, { op: 'some-not-in', content: { fieldName: 'study', value: ['A'] } });
	});

	test('rejects negate on "some-not-in", which is already negative', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'study', operator: 'some-not-in', value: ['A'], negate: true }],
		});
		assert.ok(message.includes('double negative'));
	});

	test('rejects "all" and "some-not-in" on a field type the catalogue withholds them from', async () => {
		for (const operator of ['all', 'some-not-in']) {
			const message = await expectError({
				catalogueId: 'participants',
				combination: 'and',
				conditions: [{ fieldName: 'donor.age_at_diagnosis', operator, value: [40] }],
			});
			assert.ok(
				message.includes(`operator "${operator}" is not valid for field "donor.age_at_diagnosis"`),
				`${operator} should be rejected on a long field`,
			);
		}
	});
});

suite('build_sqon field cardinality gate', () => {
	test('refuses to guess when two "in" conditions collide on a genuinely multi-valued field', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA1'] },
				{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA2'] },
			],
		});
		assert.ok(message.includes('Field "biomarkers" can hold more than one value'));
		assert.ok(message.includes('matches either'));
		assert.ok(message.includes('matches both'));
		assert.ok(message.includes('"all" operator'));
	});

	test("refuses to guess when the field's cardinality was never declared", async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'donor.legacy_tag', operator: 'in', value: ['A'] },
				{ fieldName: 'donor.legacy_tag', operator: 'in', value: ['B'] },
			],
		});
		assert.ok(message.includes('Field "donor.legacy_tag"\'s cardinality is not declared'));
		// An undeclared field is not a confirmed multi-valued one: "all" could be just as
		// unsatisfiable as "in", so the message must not recommend it outright the way the
		// isArray: true case does.
		assert.ok(!message.includes('use the "all" operator'));
		assert.ok(message.includes('confirm with the data owner'));
	});

	test('refuses the same collision when it arrives via existingSqon instead of one call', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA2'] }],
			existingSqon: { op: 'in', content: { fieldName: 'biomarkers', value: ['BRCA1'] } },
		});
		assert.ok(message.includes('Field "biomarkers" can hold more than one value'));
	});

	// existingSqon is reduced (via SqonBuilder.from().toValue()) before the gate scans it, not just
	// normalized. A single-item nested group unwraps to a lone condition on reduction, the same shape
	// addFilterClause folds against later; scanning the raw, pre-reduction shape would miss this
	// collision entirely, since the gate's top-level scan sees a group, not a condition, at that point.
	test('refuses a collision hiding inside a nested single-item group in existingSqon', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA2'] }],
			existingSqon: {
				op: 'and',
				content: [
					{ op: 'and', content: [{ op: 'in', content: { fieldName: 'biomarkers', value: ['BRCA1'] } }] },
				],
			},
		});
		assert.ok(message.includes('Field "biomarkers" can hold more than one value'));
	});

	test('reports one collision per field, not once per extra colliding condition', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA1'] },
				{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA2'] },
				{ fieldName: 'biomarkers', operator: 'in', value: ['BRCA3'] },
			],
		});
		assert.equal(message.split('Field "biomarkers" can hold more than one value').length - 1, 1);
	});

	test('still merges freely on a field declared single-valued', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'study', operator: 'in', value: ['A'] },
				{ fieldName: 'study', operator: 'in', value: ['B'] },
			],
		});
		assert.deepEqual(output.sqon, { op: 'in', content: { fieldName: 'study', value: ['A', 'B'] } });
	});

	test('refuses an "all" condition with more than one value on a field declared single-valued', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'study', operator: 'all', value: ['A', 'B'] }],
		});
		assert.ok(message.includes('Field "study" is declared single-valued'));
		assert.ok(message.includes('can never match'));
	});

	test('refuses an "all" condition with more than one value when cardinality is undeclared', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.legacy_tag', operator: 'all', value: ['A', 'B'] }],
		});
		assert.ok(message.includes('Field "donor.legacy_tag"\'s cardinality is not declared'));
		assert.ok(message.includes('will never match on a single-valued field'));
	});

	test('allows an "all" condition with more than one value on a field confirmed multi-valued', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'biomarkers', operator: 'all', value: ['BRCA1', 'BRCA2'] }],
		});
		assert.deepEqual(output.sqon, { op: 'all', content: { fieldName: 'biomarkers', value: ['BRCA1', 'BRCA2'] } });
	});

	test('exempts a single-value "all" condition regardless of cardinality', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'study', operator: 'all', value: ['A'] }],
		});
		assert.deepEqual(output.sqon, { op: 'all', content: { fieldName: 'study', value: ['A'] } });
	});

	// reduceSqon merges same-field "all" under "and", so the check has to be on the combined total.
	test('refuses two single-value "all" conditions on the same field that would fold into a multi-value one', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'study', operator: 'all', value: ['A'] },
				{ fieldName: 'study', operator: 'all', value: ['B'] },
			],
		});
		assert.ok(message.includes('Field "study" is declared single-valued'));
	});

	test('refuses a single-value "all" condition that would fold against an existing "all" condition on the same field', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'study', operator: 'all', value: ['B'] }],
			existingSqon: { op: 'all', content: { fieldName: 'study', value: ['A'] } },
		});
		assert.ok(message.includes('Field "study" is declared single-valued'));
	});

	// Two single-value conditions repeating the same value fold to one distinct value (deduplicated),
	// not two: still satisfiable regardless of cardinality, so this must not be flagged.
	test('does not flag two single-value "all" conditions naming the same value', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'study', operator: 'all', value: ['A'] },
				{ fieldName: 'study', operator: 'all', value: ['A'] },
			],
		});
		assert.deepEqual(output.sqon, { op: 'all', content: { fieldName: 'study', value: ['A'] } });
	});

	test('does not flag a negated single-value "all" condition colliding with an unnegated one, matching the fold', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'study', operator: 'all', value: ['A'] },
				{ fieldName: 'study', operator: 'all', value: ['B'], negate: true },
			],
		});
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'all', content: { fieldName: 'study', value: ['A'] } },
				{ op: 'not', content: [{ op: 'all', content: { fieldName: 'study', value: ['B'] } }] },
			],
		});
	});
});

suite('build_sqon asterisk in a term-matched value', () => {
	test('rejects an asterisk in an in-like value and points at the wildcard operator', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['*TP53*'])],
		});
		assert.ok(message.includes('contains "*"'));
		assert.ok(message.includes('regular expression'));
		assert.ok(message.includes('"wildcard"'));
	});

	test('checks every value, not only the first', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A', 'B*'])],
		});
		assert.ok(message.includes('value "B*"'));
	});

	test('applies to every term-matched operator', async () => {
		for (const operator of ['in', 'not-in', 'some-not-in', 'all']) {
			const message = await expectError({
				catalogueId: 'participants',
				combination: 'and',
				conditions: [{ fieldName: 'study', operator, value: ['*A*'] }],
			});
			assert.ok(message.includes('contains "*"'), `${operator} should reject an asterisked value`);
		}
	});

	// A set reference and a missing-field sentinel are the other two magic in-like values, and
	// neither contains an asterisk, so neither is caught by this check.
	test('leaves set references and the missing-field sentinel alone', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['set_id:abc', '__missing__'])],
		});
		assert.deepEqual(output.sqon, {
			op: 'in',
			content: { fieldName: 'study', value: ['set_id:abc', '__missing__'] },
		});
	});

	test('leaves an asterisk in a wildcard value alone, which is where it belongs', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldNames: ['study'], operator: 'wildcard', value: '*TP53*' }],
		});
		assert.equal(output.conditionCount, 1);
	});
});

suite('build_sqon condition validation', () => {
	test('builds nothing when a condition is invalid, and asks for the whole batch back', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.sex', operator: 'gt', value: 40 }],
		});
		assert.ok(message.startsWith('No SQON was built.'));
		assert.ok(message.includes('resubmit the whole batch'));
	});

	test('lists every invalid condition in one response so the batch can be fixed in one pass', async () => {
		const message = await expectError({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				inCondition('not.a.field', ['A']),
				inCondition('donor.sex', ['Male']),
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: '40' },
			],
		});
		assert.ok(message.includes('conditions[0]: unknown field "not.a.field"'));
		assert.ok(message.includes('conditions[2]: '));
		assert.ok(!message.includes('conditions[1]: '));
	});

	for (const [operator, value] of [
		['gt', ''],
		['between', ['', '2024-01-01']],
	] as const) {
		test(`reports an empty ${operator} bound on a date field against its condition`, async () => {
			const message = await expectError({
				catalogueId: 'participants',
				combination: 'and',
				conditions: [{ fieldName: 'donor.enrolled_on', operator, value }],
			});
			assert.ok(message.includes('conditions[0]: '));
			assert.ok(!message.includes('Unexpected error'));
		});
	}
});

suite('build_sqon response', () => {
	test('returns structured content matching the declared output schema', async () => {
		const tool = captureTool(healthyClient);
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
		});
		assert.doesNotThrow(() => tool.config.outputSchema.parse(output));
	});

	test('repeats the structured content as text, for clients that ignore structured output', async () => {
		const { result, output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
		});
		assert.equal(result.content[0].type, 'text');
		assert.deepEqual(JSON.parse(result.content[0].text), output);
	});

	test('marks a success result as not an error', async () => {
		const { result } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
		});
		assert.equal(result.isError, undefined);
	});

	test('returns no structured content on an error, so output validation is skipped', async () => {
		const result = await invoke(healthyClient, {
			catalogueId: 'unknown-catalogue',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
		});
		assert.equal(result.isError, true);
		assert.equal(result.structuredContent, undefined);
	});

	test('summarizes the SQON in plain English, using catalogue display names', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				inCondition('donor.sex', ['Male']),
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: 70, negate: true },
			],
		});
		assert.equal(output.summary, 'Biological Sex is "Male" and not ( Age at Diagnosis gt 70 )');
	});

	test('counts every condition in the built SQON, including those from the existing SQON', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A'])],
			existingSqon: {
				op: 'and',
				content: [
					{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
					{ op: 'gte', content: { fieldName: 'donor.age_at_diagnosis', value: 40 } },
				],
			},
		});
		assert.equal(output.conditionCount, 3);
	});

	test('adds no note when nothing was merged', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male']), inCondition('study', ['A'])],
		});
		assert.equal(output.conditionCount, 2);
		assert.ok(!('notes' in output));
	});

	test('reports the merge when two bounds on the same field collapse into one', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: 50 },
				{ fieldName: 'donor.age_at_diagnosis', operator: 'gt', value: 70 },
			],
		});
		assert.equal(output.conditionCount, 1);
		assert.deepEqual(output.sqon, { op: 'gt', content: { fieldName: 'donor.age_at_diagnosis', value: 70 } });
		assert.ok(Array.isArray(output.notes) && output.notes[0].includes('2 conditions reduced to 1'));
		assert.equal(output.summary, 'Age at Diagnosis gt 70');
	});

	// YYYY-MM-DD bounds stay mergeable so that narrowing a date across turns reports one condition.
	test('reports the merge when a date bound narrows one supplied in an existingSqon', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [{ fieldName: 'donor.enrolled_on', operator: 'gte', value: '2021-06-15' }],
			existingSqon: {
				op: 'and',
				content: [{ op: 'gte', content: { fieldName: 'donor.enrolled_on', value: '2020-01-01' } }],
			},
		});
		assert.equal(output.conditionCount, 1);
		assert.deepEqual(output.sqon, { op: 'gte', content: { fieldName: 'donor.enrolled_on', value: '2021-06-15' } });
		assert.ok(Array.isArray(output.notes) && output.notes[0].includes('2 conditions reduced to 1'));
	});

	// The note has to count what was submitted, not what survived the reduction, or it goes silent
	// on exactly the case it exists to explain.
	test('notes a merge inside an existingSqon that reduces on its own', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('donor.sex', ['Male'])],
			existingSqon: {
				op: 'or',
				content: [
					{ op: 'in', content: { fieldName: 'study', value: ['A'] } },
					{ op: 'in', content: { fieldName: 'study', value: ['B'] } },
				],
			},
		});
		assert.equal(output.conditionCount, 2);
		assert.deepEqual(output.sqon, {
			op: 'and',
			content: [
				{ op: 'in', content: { fieldName: 'study', value: ['A', 'B'] } },
				{ op: 'in', content: { fieldName: 'donor.sex', value: ['Male'] } },
			],
		});
		assert.ok(Array.isArray(output.notes) && output.notes[0].includes('3 conditions reduced to 2'));
	});

	test('summarizes two "in" conditions on one field as the single any-of condition they merge into', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'and',
			conditions: [inCondition('study', ['A']), inCondition('study', ['B'])],
		});
		assert.equal(output.conditionCount, 1);
		assert.equal(output.summary, 'Study is one of ( "A", "B" )');
		assert.ok(Array.isArray(output.notes));
	});

	test('keeps separate exclusions on one field separate under "or"', async () => {
		const { output } = await buildSqon({
			catalogueId: 'participants',
			combination: 'or',
			conditions: [
				{ fieldName: 'study', operator: 'not-in', value: ['X'] },
				{ fieldName: 'study', operator: 'not-in', value: ['Y'] },
			],
		});
		assert.equal(output.conditionCount, 2);
		assert.ok(!('notes' in output));
	});
});
