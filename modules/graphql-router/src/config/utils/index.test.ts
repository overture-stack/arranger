import assert from 'node:assert/strict';
import { format } from 'node:util';
import { mock, suite, test } from 'node:test';

import { initializeSets } from './index.js';

const makeEsClient = (existsStatusCode: number) =>
	({
		indices: {
			create: async () => ({ acknowledged: true }),
			exists: async () => ({ statusCode: existsStatusCode }),
		},
	}) as any;

const ATTRIBUTION_KEYWORD = { type: 'keyword' };
const CATALOGUE_KEYWORD = { type: 'keyword' };

/**
 * The mapping the engine answers for `indexName`, its `sqon`, `attribution` and `catalogue` properties as given, null
 * leaving a mark out.
 */
const mappingAnswer = (
	indexName: string,
	sqon: unknown,
	attribution: unknown = ATTRIBUTION_KEYWORD,
	catalogue: unknown = CATALOGUE_KEYWORD,
) => ({
	body: {
		[indexName]: {
			mappings: {
				properties: {
					ids: { type: 'keyword' },
					sqon,
					...(attribution === null ? {} : { attribution }),
					...(catalogue === null ? {} : { catalogue }),
				},
			},
		},
	},
});

const FILTER_AS_DATA = { enabled: false, type: 'object' };

/** Runs `work` with console.warn captured, returning each line it wrote. */
const withWarningsCaptured = async (work: () => Promise<unknown>): Promise<string[]> => {
	const lines: string[] = [];
	const warnings = mock.method(console, 'warn', (...args: unknown[]) => {
		lines.push(format(...args));
	});

	try {
		await work();
		return lines;
	} finally {
		warnings.mock.restore();
	}
};

suite('initializeSets', () => {
	test('skips all index operations when enableSets is false', async () => {
		let called = false;
		const esClient = {
			indices: {
				create: async () => {
					called = true;
				},
				exists: async () => {
					called = true;
				},
			},
		} as any;

		await initializeSets({ enableSets: false, esClient, setsIndex: 'arranger-sets' });

		assert.equal(called, false);
	});

	test('skips all index operations when enableSets is omitted', async () => {
		let called = false;
		const esClient = {
			indices: {
				create: async () => {
					called = true;
				},
				exists: async () => {
					called = true;
				},
			},
		} as any;

		await initializeSets({ esClient, setsIndex: 'arranger-sets' });

		assert.equal(called, false);
	});

	test('creates the index when it does not exist', async () => {
		let created = false;
		const esClient = {
			indices: {
				create: async () => {
					created = true;
					return { acknowledged: true };
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		await initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' });

		assert.equal(created, true);
	});

	test('skips creation when the index already exists', async () => {
		let created = false;
		const esClient = {
			indices: {
				create: async () => {
					created = true;
				},
				exists: async () => ({ statusCode: 200 }),
				getMapping: async () => mappingAnswer('arranger-sets', FILTER_AS_DATA),
			},
		} as any;

		await initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' });

		assert.equal(created, false);
	});

	test('throws when index creation fails', async () => {
		const esClient = makeEsClient(404);
		(esClient.indices as any).create = async () => null;

		await assert.rejects(
			() => initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
			/Problem creating arranger-sets index/,
		);
	});

	test('treats resource_already_exists_exception as success', async () => {
		const raceError = Object.assign(new Error('race'), {
			meta: { body: { error: { type: 'resource_already_exists_exception' } } },
		});
		const esClient = {
			indices: {
				create: async () => {
					throw raceError;
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		await assert.doesNotReject(() => initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }));
	});

	test('rethrows non-race errors from index creation', async () => {
		const networkError = Object.assign(new Error('connection refused'), {
			meta: { body: { error: { type: 'connection_error' } } },
		});
		const esClient = {
			indices: {
				create: async () => {
					throw networkError;
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		await assert.rejects(
			() => initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
			/connection refused/,
		);
	});

	test("creates the sets index storing each saved set's filter as data, never indexed", async () => {
		// Given an engine holding no sets index, recording what it is asked to create
		const created: unknown[] = [];
		const esClient = {
			indices: {
				create: async (request: unknown) => {
					created.push(request);
					return { acknowledged: true };
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		// When the router initializes its sets
		await initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' });

		// Then the index it creates stores each set's filter as data
		assert.deepEqual(
			created.map((request: any) => request.body.mappings.properties.sqon),
			[FILTER_AS_DATA],
		);
	});

	for (const [description, indexName] of [
		['by its own name', 'arranger-sets'],
		['through an alias to another index', 'arranger-sets-2024'],
	] as const) {
		test(`warns, naming the index and the migration section, when an existing sets index reached ${description} does not store each set's filter as data`, async () => {
			// Given an existing sets index whose filter property holds mapped fields
			const esClient = {
				indices: {
					exists: async () => ({ statusCode: 200 }),
					getMapping: async () => mappingAnswer(indexName, { properties: { op: { type: 'text' } } }),
				},
			} as any;

			// When the router initializes its sets
			const lines = await withWarningsCaptured(() =>
				initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
			);

			// Then it warns once, naming the index it read and the migration section, and starts
			assert.equal(lines.length, 1, JSON.stringify(lines));
			assert.match(lines[0] ?? '', /sets\.index_mapping_outdated/u);
			assert.match(lines[0] ?? '', new RegExp(indexName, 'u'));
			assert.match(lines[0] ?? '', /#sets-index-filter-as-data/u);
		});
	}

	test("starts without a warning beside an existing sets index storing each set's filter as data", async () => {
		const esClient = {
			indices: {
				exists: async () => ({ statusCode: 200 }),
				getMapping: async () => mappingAnswer('arranger-sets', FILTER_AS_DATA),
			},
		} as any;

		assert.deepEqual(
			await withWarningsCaptured(() =>
				initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
			),
			[],
		);
	});

	test('creates the sets index mapping provenance and provenanceSemantics as keywords', async () => {
		// Given no sets index yet
		const created: unknown[] = [];
		const esClient = {
			indices: {
				create: async (request: unknown) => {
					created.push(request);
					return { acknowledged: true };
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		// When the router initializes its sets
		await initializeSets({ enableSets: true, esClient, recordsProvenance: true, setsIndex: 'arranger-sets' });

		// Then the index is created mapping both as keywords
		assert.deepEqual(
			created.map((request: any) => {
				const { provenance, provenanceSemantics } = request.body.mappings.properties;

				return { provenance, provenanceSemantics };
			}),
			[{ provenance: { type: 'keyword' }, provenanceSemantics: { type: 'keyword' } }],
		);
	});

	test('creates the sets index recording how each set was saved, as a keyword', async () => {
		const created: unknown[] = [];
		const esClient = {
			indices: {
				create: async (request: unknown) => {
					created.push(request);
					return { acknowledged: true };
				},
				exists: async () => ({ statusCode: 404 }),
			},
		} as any;

		await initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' });

		assert.deepEqual(
			created.map((request: any) => request.body.mappings.properties.attribution),
			[ATTRIBUTION_KEYWORD],
		);
	});

	/** An existing sets index storing filters as data, its marks mapped as given, recording each mapping added. */
	const existingIndexWith = (
		attribution: unknown,
		putMapping?: (request: unknown) => Promise<unknown>,
		catalogue: unknown = CATALOGUE_KEYWORD,
	) => {
		const added: unknown[] = [];
		const esClient = {
			indices: {
				exists: async () => ({ statusCode: 200 }),
				getMapping: async () => mappingAnswer('arranger-sets', FILTER_AS_DATA, attribution, catalogue),
				...(putMapping && {
					putMapping: async (request: unknown) => {
						added.push(request);
						return putMapping(request);
					},
				}),
			},
		} as any;

		return { added, esClient };
	};

	test('adds nothing to an existing sets index mapping attribution as a keyword, warning nothing', async () => {
		const { added, esClient } = existingIndexWith(ATTRIBUTION_KEYWORD, async () => ({ acknowledged: true }));

		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
		);

		assert.deepEqual(added, []);
		assert.deepEqual(lines, []);
	});

	test('adds catalogue as a keyword to an existing sets index lacking it, warning nothing', async () => {
		const { added, esClient } = existingIndexWith(ATTRIBUTION_KEYWORD, async () => ({ acknowledged: true }), null);

		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
		);

		assert.deepEqual(added, [{ body: { properties: { catalogue: CATALOGUE_KEYWORD } }, index: 'arranger-sets' }]);
		assert.deepEqual(lines, []);
	});

	test('warns of an existing sets index whose catalogue cannot be added, naming the migration section, and starts', async () => {
		const { esClient } = existingIndexWith(
			ATTRIBUTION_KEYWORD,
			async () => {
				throw new Error('security_exception: action [indices:admin/mapping/put] is unauthorized');
			},
			null,
		);

		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
		);

		assert.equal(lines.length, 1, JSON.stringify(lines));
		assert.match(lines[0] ?? '', /sets\.index_mapping_outdated/u);
		assert.match(lines[0] ?? '', /#sets-index-per-catalogue/u);
	});

	test('adds attribution as a keyword to an existing sets index lacking it, warning nothing', async () => {
		const { added, esClient } = existingIndexWith(null, async () => ({ acknowledged: true }));

		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
		);

		assert.deepEqual(added, [
			{ body: { properties: { attribution: ATTRIBUTION_KEYWORD } }, index: 'arranger-sets' },
		]);
		assert.deepEqual(lines, []);
	});

	for (const [description, attribution, putMapping] of [
		[
			'lacking attribution, where adding it is refused',
			null,
			async () => {
				throw new Error('security_exception: action [indices:admin/mapping/put] is unauthorized');
			},
		],
		['mapping attribution as text', { type: 'text' }, async () => ({ acknowledged: true })],
	] as const) {
		test(`warns of an existing sets index ${description}, naming the migration section, and starts`, async () => {
			const { added, esClient } = existingIndexWith(attribution, putMapping);

			const lines = await withWarningsCaptured(() =>
				initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
			);

			assert.equal(lines.length, 1, JSON.stringify(lines));
			assert.match(lines[0] ?? '', /sets\.index_mapping_outdated/u);
			assert.match(lines[0] ?? '', /#sets-index-attribution/u);
			if (attribution !== null) {
				assert.deepEqual(added, []);
			}
		});
	}

	test("warns that the sets index's mapping went unchecked, and starts, when the engine will not show it", async () => {
		// Given an engine refusing to show the existing sets index's mapping, as a role without permission to does
		const esClient = {
			indices: {
				exists: async () => ({ statusCode: 200 }),
				getMapping: async () => {
					throw new Error('security_exception: action [indices:admin/mappings/get] is unauthorized');
				},
			},
		} as any;

		// When the router initializes its sets, Then it starts, warning once that the mapping was not checked
		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }),
		);
		assert.equal(lines.length, 1, JSON.stringify(lines));
		assert.match(lines[0] ?? '', /sets\.index_mapping_unchecked/u);
		assert.match(lines[0] ?? '', /arranger-sets/u);
	});
	/** An existing sets index storing filters as data, mapping its marks as `mappingAnswer` gives them, recording each mapping added. */
	const existingIndexRecording = (putMapping: (request: unknown) => Promise<unknown>) => {
		const added: unknown[] = [];
		const esClient = {
			indices: {
				exists: async () => ({ statusCode: 200 }),
				getMapping: async () => mappingAnswer('arranger-sets', FILTER_AS_DATA),
				putMapping: async (request: unknown) => {
					added.push(request);
					return putMapping(request);
				},
			},
		} as any;

		return { added, esClient };
	};

	test('adds provenance and provenanceSemantics as keywords to an existing sets index lacking them when the router records provenance, warning nothing', async () => {
		// Given an existing sets index lacking provenance and provenanceSemantics, whose other marks are mapped
		const { added, esClient } = existingIndexRecording(async () => ({ acknowledged: true }));

		// When the router initializes its sets with provenance recorded
		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, recordsProvenance: true, setsIndex: 'arranger-sets' }),
		);

		// Then each is added as a keyword, with no reindex, and nothing is warned
		assert.deepEqual(added, [
			{ body: { properties: { provenance: { type: 'keyword' } } }, index: 'arranger-sets' },
			{ body: { properties: { provenanceSemantics: { type: 'keyword' } } }, index: 'arranger-sets' },
		]);
		assert.deepEqual(lines, []);
	});

	test('adds nothing for provenance to an existing sets index lacking it when the router does not record provenance', async () => {
		// Given an existing sets index lacking provenance
		const { added, esClient } = existingIndexRecording(async () => ({ acknowledged: true }));

		// When the router initializes its sets with no provenance recorded
		await withWarningsCaptured(() => initializeSets({ enableSets: true, esClient, setsIndex: 'arranger-sets' }));

		// Then nothing is added
		assert.deepEqual(added, []);
	});

	test('warns of an existing sets index whose provenance and provenanceSemantics cannot be added, once for each, naming the migration section, and starts', async () => {
		// Given an existing sets index lacking provenance and provenanceSemantics, which the engine refuses to change
		const { esClient } = existingIndexRecording(async () => {
			throw new Error('security_exception: action [indices:admin/mapping/put] is unauthorized');
		});

		// When the router initializes its sets with provenance recorded
		const lines = await withWarningsCaptured(() =>
			initializeSets({ enableSets: true, esClient, recordsProvenance: true, setsIndex: 'arranger-sets' }),
		);

		// Then it starts, warning once for each field, naming the field and the migration section
		assert.equal(lines.length, 2, JSON.stringify(lines));
		for (const [line, field] of [
			[lines[0], 'provenance'],
			[lines[1], 'provenanceSemantics'],
		]) {
			assert.match(line ?? '', /sets\.index_mapping_outdated/u);
			assert.ok((line ?? '').includes(`\`${field}\` as a keyword`), line);
			assert.match(line ?? '', /#sets-index-provenance/u);
		}
	});
});
