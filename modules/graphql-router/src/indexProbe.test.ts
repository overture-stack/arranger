import assert from 'node:assert/strict';
import { mock, suite, test } from 'node:test';

import type { SqonNode } from '@overture-stack/sqon';

import type { SearchClient } from '#searchClient/index.js';

import type { IndexProbe } from './indexProbe.js';
import arrangerRouter from './router.js';

type EngineRequest = Record<string, unknown>;
type EngineAnswer = (request: EngineRequest) => Promise<{ body: Record<string, unknown> }>;

const ES_INDEX = 'donor_index';
const CATALOGUE_CONFIGS = { documentType: 'donor', esIndex: ES_INDEX, nestingPrefix: 'data', rootFields: [] };
const INDEX_MAPPING = {
	data: {
		properties: {
			donor_id: { type: 'keyword' },
			samples: { properties: { sample_type: { type: 'keyword' } }, type: 'nested' },
			study: { type: 'keyword' },
		},
	},
};

const NESTED_CONDITION = {
	content: [{ content: { fieldName: 'samples.sample_type', value: ['blood'] }, op: 'in' }],
	op: 'and',
} satisfies SqonNode;
const COMPILED_NESTED_CONDITION = {
	bool: {
		must: [
			{
				nested: {
					path: 'data.samples',
					query: { bool: { must: [{ terms: { boost: 0, 'data.samples.sample_type': ['blood'] } }] } },
				},
			},
		],
	},
};
const UNCOMPILABLE_CONDITION = { content: { fieldName: 'study', value: ['A'] }, op: 'near' } as unknown as SqonNode;

/** The search counting the records holding a value at `fieldPath`, and the values they hold there. */
const recordsAndValuesSearch = (fieldPath: string) => ({
	body: {
		aggs: { values: { value_count: { field: fieldPath } } },
		query: { exists: { field: fieldPath } },
		track_total_hits: true,
	},
	index: ES_INDEX,
	size: 0,
});

/**
 * A search response counting `total` records, with `failedShards` of its two shards failing, and `values`
 * values when given.
 */
const countResponse = ({
	failedShards = 0,
	total,
	values,
}: {
	failedShards?: number;
	total: number;
	values?: number;
}) => ({
	body: {
		_shards: { failed: failedShards, successful: 2 - failedShards, total: 2 },
		...(values === undefined ? {} : { aggregations: { values: { value: values } } }),
		hits: { hits: [], total: { relation: 'eq', value: total } },
		timed_out: false,
		took: 1,
	},
});

/** A search engine holding `mapping`, answering searches and query validations as told and recording each. */
const createSearchEngine = ({
	getMapping,
	mapping = INDEX_MAPPING,
	search = async () => countResponse({ total: 3 }),
	validateQuery = async () => ({ body: { valid: true } }),
}: {
	getMapping?: EngineAnswer;
	mapping?: Record<string, unknown>;
	search?: EngineAnswer;
	validateQuery?: EngineAnswer;
} = {}) => {
	const mappingReads: EngineRequest[] = [];
	const searches: EngineRequest[] = [];
	const validations: EngineRequest[] = [];
	const client = {
		cat: { aliases: async () => ({ body: [] }) },
		indices: {
			getMapping: async (request: EngineRequest) => {
				mappingReads.push(request);
				return getMapping
					? getMapping(request)
					: { body: { [String(request.index)]: { mappings: { properties: mapping } } } };
			},
			validateQuery: async (request: EngineRequest) => {
				validations.push(request);
				return validateQuery(request);
			},
		},
		search: async (request: EngineRequest) => {
			searches.push(request);
			return search(request);
		},
	} as unknown as SearchClient;

	return { client, mappingReads, searches, validations };
};

const CONSOLE_METHODS = ['debug', 'error', 'info', 'log', 'warn'] as const;

/** Runs `work` with console output captured instead of printed. */
const withConsoleCaptured = async <Result>(work: () => Promise<Result>): Promise<Result> => {
	const mocks = CONSOLE_METHODS.map((method) => mock.method(console, method, () => undefined));

	try {
		return await work();
	} finally {
		mocks.forEach((mocked) => mocked.mock.restore());
	}
};

/** Builds a router over `engine` from `configs`, returning the probe its onIndexMapping hook was handed. */
const probeOf = async (
	engine: ReturnType<typeof createSearchEngine>,
	configs: Record<string, unknown> = CATALOGUE_CONFIGS,
): Promise<IndexProbe> => {
	const probes: IndexProbe[] = [];

	await withConsoleCaptured(() =>
		arrangerRouter({
			configs,
			esClient: engine.client,
			onIndexMapping: (mappingFromIndex, indexProbe) => {
				probes.push(indexProbe);
			},
		}),
	);

	const [probe] = probes;
	assert.ok(probe, 'The onIndexMapping hook was handed no probe');

	return probe;
};

const messageChainOf = (error: unknown): string =>
	error instanceof Error ? [error.message, messageChainOf(error.cause)].filter(Boolean).join(' <- ') : '';

/** Asserts `promise` rejects, with `engineMessage` somewhere in its chain of causes. */
const assertRejectsCarrying = async (promise: Promise<unknown>, engineMessage: string): Promise<void> => {
	await assert.rejects(promise, (error: unknown) => {
		assert.match(messageChainOf(error), new RegExp(engineMessage));
		return true;
	});
};

suite("arrangerRouter's onIndexMapping hook receives a probe of the catalogue's index", () => {
	test('hands the hook a probe beside the mapping, still usable after the router resolves', async () => {
		// Given a hook keeping both arguments it is handed
		const engine = createSearchEngine();
		const received: { mappingFromIndex: Record<string, unknown>; indexProbe: IndexProbe }[] = [];

		await withConsoleCaptured(() =>
			arrangerRouter({
				configs: CATALOGUE_CONFIGS,
				esClient: engine.client,
				onIndexMapping: (mappingFromIndex, indexProbe) => {
					received.push({ indexProbe, mappingFromIndex });
				},
			}),
		);

		// Then it saw the unwrapped mapping and a probe once
		const [first, ...others] = received;
		assert.ok(first);
		assert.deepEqual(others, []);
		assert.deepEqual(first.mappingFromIndex, INDEX_MAPPING.data.properties);

		// And once the router has resolved, the probe still asks the engine
		assert.equal(await first.indexProbe.countMatching(NESTED_CONDITION), 3);
	});

	test('builds the router for a hook that takes only the mapping', async () => {
		// Given a hook declaring the mapping as its one parameter
		const received: Record<string, unknown>[] = [];
		const takesOnlyTheMapping = (mappingFromIndex: Record<string, unknown>): void => {
			received.push(mappingFromIndex);
		};

		// When the router is built with it
		const router = await withConsoleCaptured(() =>
			arrangerRouter({
				configs: CATALOGUE_CONFIGS,
				esClient: createSearchEngine().client,
				onIndexMapping: takesOnlyTheMapping,
			}),
		);

		// Then the router resolved, and the hook saw the mapping
		assert.equal(typeof router, 'function');
		assert.deepEqual(received, [INDEX_MAPPING.data.properties]);
	});
});

suite('IndexProbe.validate', () => {
	test("asks the engine to validate, on every shard, the condition compiled with the catalogue's nested fields and nesting prefix", async () => {
		// Given a probe of a catalogue whose records nest samples beneath a "data" envelope
		const engine = createSearchEngine();
		const probe = await probeOf(engine);

		// When a condition on a nested field is validated
		const validation = await probe.validate(NESTED_CONDITION);

		// Then the engine was asked, across all its shards, about the query the router would send for it,
		// since a shard holding none of a field's values may accept a bound it never parses
		assert.deepEqual(engine.validations, [
			{ all_shards: true, body: { query: COMPILED_NESTED_CONDITION }, explain: true, index: ES_INDEX },
		]);
		assert.deepEqual(validation, { valid: true });
	});

	test("resolves as not valid, with the engine's explanation, when the engine refuses the query", async () => {
		// Given an engine refusing the query, explaining why
		const explanation = 'failed to parse date field [someday] with format [yyyy-MM-dd]';
		const probe = await probeOf(
			createSearchEngine({
				validateQuery: async () => ({
					body: { explanations: [{ error: explanation, index: ES_INDEX, valid: false }], valid: false },
				}),
			}),
		);

		// When a condition is validated, Then it is not valid, for the engine's reason
		assert.deepEqual(await probe.validate(NESTED_CONDITION), { explanation, valid: false });
	});

	test("resolves as not valid, with the compiler's message, for a condition the compiler refuses", async () => {
		// Given a probe, and a condition naming an operator SQON does not define
		const engine = createSearchEngine();
		const probe = await probeOf(engine);

		// When it is validated
		const validation = await probe.validate(UNCOMPILABLE_CONDITION);

		// Then it is not valid, for the compiler's reason, and the engine was never asked
		assert.deepEqual(validation, {
			explanation: 'Each filter node must name an operator SQON defines, such as and, or, not, in or gte.',
			valid: false,
		});
		assert.deepEqual(engine.validations, []);
	});

	test('rejects when the engine fails to answer', async () => {
		// Given an engine that cannot be reached
		const probe = await probeOf(
			createSearchEngine({
				validateQuery: async () => {
					throw new Error('connect ECONNREFUSED');
				},
			}),
		);

		// Then validating a condition rejects, carrying the engine's failure
		await assertRejectsCarrying(probe.validate(NESTED_CONDITION), 'connect ECONNREFUSED');
	});
});

suite('IndexProbe.countMatching', () => {
	test("counts the records matching the condition compiled with the catalogue's nested fields and nesting prefix", async () => {
		// Given an engine counting 3 records for any query
		const engine = createSearchEngine();
		const probe = await probeOf(engine);

		// When the records matching a condition on a nested field are counted
		const count = await probe.countMatching(NESTED_CONDITION);

		// Then the engine counted the query the router would send for it, every match tracked
		assert.equal(count, 3);
		assert.deepEqual(engine.searches, [
			{ body: { query: COMPILED_NESTED_CONDITION, track_total_hits: true }, index: ES_INDEX, size: 0 },
		]);
	});

	test('rejects a condition the compiler refuses, sending the engine nothing', async () => {
		// Given a probe, and a condition naming an operator SQON does not define
		const engine = createSearchEngine();
		const probe = await probeOf(engine);

		// Then counting its records rejects, for the compiler's reason, before any search
		await assertRejectsCarrying(probe.countMatching(UNCOMPILABLE_CONDITION), 'must name an operator SQON defines');
		assert.deepEqual(engine.searches, []);
	});

	test('rejects when the engine fails the search', async () => {
		// Given an engine refusing the search
		const probe = await probeOf(
			createSearchEngine({
				search: async () => {
					throw new Error('search_phase_execution_exception');
				},
			}),
		);

		// Then counting rejects, carrying the engine's failure
		await assertRejectsCarrying(probe.countMatching(NESTED_CONDITION), 'search_phase_execution_exception');
	});

	test('rejects a count that some shards failed to contribute to', async () => {
		// Given an engine whose count is missing a failed shard's records
		const probe = await probeOf(
			createSearchEngine({ search: async () => countResponse({ failedShards: 1, total: 1 }) }),
		);

		// Then counting rejects rather than resolving to the partial count
		await assert.rejects(probe.countMatching(NESTED_CONDITION));
	});
});

suite('IndexProbe.countRecordsAndValues', () => {
	test('counts, in one search with no script, the records holding the prefixed field and the values they hold in it', async () => {
		// Given an engine counting 3 records holding the field and 5 values among them
		const engine = createSearchEngine({ search: async () => countResponse({ total: 3, values: 5 }) });
		const probe = await probeOf(engine);

		// When the records and values of "study" are counted
		const counts = await probe.countRecordsAndValues('study');

		// Then both counts are the engine's, from one search on "data.study"
		assert.deepEqual(counts, { records: 3, values: 5 });
		assert.deepEqual(engine.searches, [recordsAndValuesSearch('data.study')]);
	});

	test('rejects when the engine refuses the count', async () => {
		// Given an engine refusing to count a field's values, as it does for a field without doc values
		const probe = await probeOf(
			createSearchEngine({
				search: async () => {
					throw new Error("Can't load fielddata on [data.study]");
				},
			}),
		);

		// Then counting rejects, carrying the engine's refusal
		await assertRejectsCarrying(probe.countRecordsAndValues('study'), "Can't load fielddata on \\[data.study\\]");
	});

	test('rejects counts some shards failed to give', async () => {
		// Given an engine whose shard holding records failed, the other answering with none
		const probe = await probeOf(
			createSearchEngine({ search: async () => countResponse({ failedShards: 1, total: 0, values: 0 }) }),
		);

		// Then counting rejects rather than resolving to the other shard's counts
		await assert.rejects(probe.countRecordsAndValues('study'));
	});

	test('rejects an answer giving no count of values', async () => {
		// Given an engine counting the records but answering no value count
		const probe = await probeOf(createSearchEngine({ search: async () => countResponse({ total: 3 }) }));

		// Then counting rejects rather than resolving to a count of values it never gave
		await assert.rejects(probe.countRecordsAndValues('study'));
	});

	test('rejects a field inside a nested field, whose values the record itself never holds, asking the engine nothing', async () => {
		// Given a probe of a catalogue whose samples are nested objects
		const engine = createSearchEngine({ search: async () => countResponse({ total: 0, values: 0 }) });
		const probe = await probeOf(engine);

		// Then counting the records and values of the sample types rejects, before any search
		await assertRejectsCarrying(probe.countRecordsAndValues('samples.sample_type'), 'nested field "samples"');
		assert.deepEqual(engine.searches, []);
	});
});

suite('IndexProbe over root fields beside a nestingPrefix envelope', () => {
	/** A catalogue whose records hold study_id and organization beside the data envelope, listing study_id alone. */
	const ROOT_FIELDS_MAPPING = {
		...INDEX_MAPPING,
		organization: { type: 'keyword' },
		study_id: { type: 'keyword' },
	};
	const ROOT_FIELDS_CONFIGS = { ...CATALOGUE_CONFIGS, rootFields: ['study_id'] };

	const conditionOn = (fieldName: string): SqonNode => ({
		content: [{ content: { fieldName, value: ['A'] }, op: 'in' }],
		op: 'and',
	});
	const COMPILED_ROOT_CONDITION = { bool: { must: [{ terms: { boost: 0, study_id: ['A'] } }] } };

	test('validates a condition on a listed root field compiled against the root path, not the envelope', async () => {
		// Given a probe of a catalogue listing study_id as a root field
		const engine = createSearchEngine({ mapping: ROOT_FIELDS_MAPPING });
		const probe = await probeOf(engine, ROOT_FIELDS_CONFIGS);

		// When a condition on _study_id is validated
		const validation = await probe.validate(conditionOn('_study_id'));

		// Then the engine was asked about the query on study_id itself
		assert.deepEqual(engine.validations, [
			{ all_shards: true, body: { query: COMPILED_ROOT_CONDITION }, explain: true, index: ES_INDEX },
		]);
		assert.deepEqual(validation, { valid: true });
	});

	test('counts the records matching a condition on a listed root field at the root path', async () => {
		// Given a probe of a catalogue listing study_id as a root field
		const engine = createSearchEngine({ mapping: ROOT_FIELDS_MAPPING });
		const probe = await probeOf(engine, ROOT_FIELDS_CONFIGS);

		// When the records matching a condition on _study_id are counted
		const count = await probe.countMatching(conditionOn('_study_id'));

		// Then the search sent the condition on study_id itself
		assert.equal(count, 3);
		assert.deepEqual(engine.searches.at(-1)?.body, { query: COMPILED_ROOT_CONDITION, track_total_hits: true });
	});

	test("counts a listed root field's records and values at the root path", async () => {
		// Given a probe of a catalogue listing study_id as a root field
		const engine = createSearchEngine({
			mapping: ROOT_FIELDS_MAPPING,
			search: async () => countResponse({ total: 4, values: 4 }),
		});
		const probe = await probeOf(engine, ROOT_FIELDS_CONFIGS);

		// When the records and values of _study_id are counted
		const counts = await probe.countRecordsAndValues('_study_id');

		// Then the one search asked about study_id itself, not data._study_id
		assert.deepEqual(counts, { records: 4, values: 4 });
		assert.deepEqual(engine.searches.at(-1), recordsAndValuesSearch('study_id'));
	});

	test('resolves a condition on an unlisted root field as not valid, naming the field, and asks the engine nothing', async () => {
		// Given a probe of a catalogue that does not list organization
		const engine = createSearchEngine({ mapping: ROOT_FIELDS_MAPPING });
		const probe = await probeOf(engine, ROOT_FIELDS_CONFIGS);

		// When a condition on _organization is validated
		const validation = await probe.validate(conditionOn('_organization'));

		// Then it is not valid, naming the field and the rule, and the engine was never asked
		assert.equal(validation.valid, false);
		assert.match(validation.valid ? '' : validation.explanation, /"_organization".*does not list in rootFields/u);
		assert.deepEqual(engine.validations, []);
	});

	test('rejects counting an unlisted root field, asking the engine nothing', async () => {
		// Given a probe of a catalogue that does not list organization
		const engine = createSearchEngine({ mapping: ROOT_FIELDS_MAPPING });
		const probe = await probeOf(engine, ROOT_FIELDS_CONFIGS);
		const searchesBefore = engine.searches.length;

		// When the records and values of _organization are counted, Then it rejects naming the field
		await assertRejectsCarrying(probe.countRecordsAndValues('_organization'), '"_organization"');
		assert.equal(engine.searches.length, searchesBefore);
	});
});

suite('IndexProbe.readMappingMeta', () => {
	/** An engine whose configured index is an alias over two indices, one carrying `_meta` and one without. */
	const aliasedEngine = (meta: unknown = { owner: 'genomics', usher: 'protected' }) =>
		createSearchEngine({
			getMapping: async () => ({
				body: {
					[ES_INDEX]: { mappings: { _meta: meta, properties: INDEX_MAPPING } },
					[`${ES_INDEX}_previous`]: { mappings: { properties: INDEX_MAPPING } },
				},
			}),
		});

	test("resolves each covered index's _meta under its own name, undefined where its mapping has none", async () => {
		// Given a probe of a catalogue whose configured name covers two indices
		const engine = aliasedEngine();
		const probe = await probeOf(engine);
		const readsBefore = engine.mappingReads.length;

		// When the mapping's metadata is read
		const metaByIndex = await probe.readMappingMeta();

		// Then each index answers with its own _meta, read once through the configured name
		assert.deepEqual(metaByIndex, {
			[ES_INDEX]: { owner: 'genomics', usher: 'protected' },
			[`${ES_INDEX}_previous`]: undefined,
		});
		assert.deepEqual(engine.mappingReads.slice(readsBefore), [{ index: ES_INDEX }]);
	});

	test('reads the engine again on every call', async () => {
		// Given a probe, and an engine whose _meta changes with every mapping read, the router's own included
		const metas = [{ usher: 'unset by the router' }, { usher: 'unprotected' }, { usher: 'protected' }];
		const engine = createSearchEngine({
			getMapping: async () => ({
				body: { [ES_INDEX]: { mappings: { _meta: metas.shift(), properties: INDEX_MAPPING } } },
			}),
		});
		const probe = await probeOf(engine);

		// When the metadata is read twice, Then each read answers with the engine's value at that moment
		assert.deepEqual(await probe.readMappingMeta(), { [ES_INDEX]: { usher: 'unprotected' } });
		assert.deepEqual(await probe.readMappingMeta(), { [ES_INDEX]: { usher: 'protected' } });
	});

	test('rejects when the engine refuses the read, carrying its reason', async () => {
		// Given a probe, and an engine refusing every mapping read after the router's own
		const reads = { count: 0 };
		const engine = createSearchEngine({
			getMapping: async () => {
				reads.count += 1;
				if (reads.count === 1) {
					return { body: { [ES_INDEX]: { mappings: { properties: INDEX_MAPPING } } } };
				}
				throw new Error('security_exception: no permissions for [indices:admin/mappings/get]');
			},
		});
		const probe = await probeOf(engine);

		// When the metadata is read, Then it rejects with the engine's reason in its causes
		await assertRejectsCarrying(probe.readMappingMeta(), 'indices:admin/mappings/get');
	});
});
