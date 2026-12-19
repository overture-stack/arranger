import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { recordsAttribution, recordsProvenance } from './setsIndexMapping.js';

/** A search client whose sets index mappings answer as given, or whose mapping read fails. */
const answering = (getMapping: () => Promise<unknown>) => ({ indices: { getMapping } }) as never;

const mappingWith = (attribution?: unknown) => ({
	mappings: { properties: { ids: { type: 'keyword' }, ...(attribution !== undefined && { attribution }) } },
});

suite('recordsAttribution', () => {
	test('records marks in a sets index mapping attribution as a keyword', async () => {
		const esClient = answering(async () => ({ body: { 'arranger-sets': mappingWith({ type: 'keyword' }) } }));

		assert.equal(await recordsAttribution({ esClient, setsIndex: 'arranger-sets' }), true);
	});

	for (const [description, body] of [
		['lacking attribution', { 'arranger-sets': mappingWith() }],
		['mapping attribution as text', { 'arranger-sets': mappingWith({ type: 'text' }) }],
		[
			'reached through an alias where one of its indices lacks attribution',
			{ 'arranger-sets-1': mappingWith({ type: 'keyword' }), 'arranger-sets-2': mappingWith() },
		],
		['whose mapping holds no index', {}],
	] as const) {
		test(`records no mark in a sets index ${description}`, async () => {
			const esClient = answering(async () => ({ body }));

			assert.equal(await recordsAttribution({ esClient, setsIndex: 'arranger-sets' }), false);
		});
	}

	test('records no mark where the mapping cannot be read', async () => {
		const esClient = answering(async () => {
			throw new Error('security_exception: action [indices:admin/mappings/get] is unauthorized');
		});

		assert.equal(await recordsAttribution({ esClient, setsIndex: 'arranger-sets' }), false);
	});

	test('records no mark where the search client cannot read mappings at all', async () => {
		assert.equal(
			await recordsAttribution({ esClient: { indices: {} } as never, setsIndex: 'arranger-sets' }),
			false,
		);
	});
});

suite('recordsProvenance', () => {
	const KEYWORD = { type: 'keyword' };

	/** A search client counting its mapping reads, whose sets index maps `properties` beside the set's ids. */
	const countingReads = (properties: Record<string, unknown>) => {
		const reads: unknown[] = [];
		const esClient = answering(async () => {
			reads.push('read');

			return { body: { 'arranger-sets': { mappings: { properties: { ids: KEYWORD, ...properties } } } } };
		});

		return { esClient, reads };
	};

	test('records provenance in a sets index mapping provenance and provenanceSemantics as keywords, in one mapping read', async () => {
		// Given a sets index mapping both fields as keywords
		const { esClient, reads } = countingReads({ provenance: KEYWORD, provenanceSemantics: KEYWORD });

		// When whether it records provenance is read
		const records = await recordsProvenance({ esClient, setsIndex: 'arranger-sets' });

		// Then it does, read from one mapping read
		assert.equal(records, true);
		assert.equal(reads.length, 1);
	});

	for (const [description, properties] of [
		['lacking provenanceSemantics', { provenance: KEYWORD }],
		['lacking provenance', { provenanceSemantics: KEYWORD }],
		['mapping provenanceSemantics as text', { provenance: KEYWORD, provenanceSemantics: { type: 'text' } }],
	] as const) {
		test(`records no provenance in a sets index ${description}`, async () => {
			// Given a sets index that does not map both fields as keywords
			const { esClient } = countingReads(properties);

			// When whether it records provenance is read, Then it does not
			assert.equal(await recordsProvenance({ esClient, setsIndex: 'arranger-sets' }), false);
		});
	}
});
