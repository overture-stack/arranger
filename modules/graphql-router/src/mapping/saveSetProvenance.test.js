import assert from 'node:assert/strict';
import { mock, suite, test } from 'node:test';

import { AccessControlError } from '#accessControl/AccessControlError.js';
import getDefaultServerSideFilter from '#accessControl/getDefaultServerSideFilter.js';

import { provenanceEngine } from '#testing/peripherals/provenanceEngine.js';
import { saveSet } from './resolveSets.js';

const SETS_INDEX = 'arranger-sets';

const SET_TYPES = [['donor', { name: 'donor', index: 'donor', nested_fieldNames: [], config: undefined }]];

/** A category test as the adapter builds it: its condition alone. */
const testOn = (fieldName, value) => ({ content: { fieldName, value: [value] }, op: 'in' });

/** What the fixtures' category tests mean, as a provenance option names it in `testSemantics`. */
const TEST_SEMANTICS = 'semantics-r7';

/** A provenance option of two global-or-resource categories over the `consent` field, resources in `study`. */
const PROVENANCE = {
	categories: [
		{ filter: testOn('consent', 'controlled'), name: 'global.controlled' },
		{ filter: testOn('consent', 'yes'), name: 'resource.consented', resourceId: 'HEART_STUDY' },
	],
	fieldName: 'study',
	testSemantics: TEST_SEMANTICS,
	unmatched: 'global.unmarked',
};

const NO_CATEGORIES = {
	categories: [],
	fieldName: 'study',
	testSemantics: TEST_SEMANTICS,
	unmatched: 'global.unmarked',
};

/** The provenance option with its testSemantics left out. */
const WITHOUT_TEST_SEMANTICS = Object.fromEntries(
	Object.entries(PROVENANCE).filter(([key]) => key !== 'testSemantics'),
);

/** A view restricting the catalogue to the given studies. */
const viewOf = (studies) => () => ({ content: { fieldName: 'study', value: studies }, op: 'in' });

const donor = (id, study, consent) => ({
	_id: `R-${id}`,
	submitter_donor_id: id,
	study,
	...(consent !== undefined && { consent }),
});

/** A record lacking the saved path, saved by its `_id`. */
const looseRecord = (id, study, consent) => ({ _id: id, study, ...(consent !== undefined && { consent }) });

const PROVENANCE_MAPPING = { provenance: { type: 'keyword' }, provenanceSemantics: { type: 'keyword' } };

/** Saves a donor set through `engine`, with the given provenance option, view and chunk size. */
const saveWith = ({
	artifactCreateChunkSize,
	engine,
	getRequester,
	getServerSideFilter = getDefaultServerSideFilter,
	provenance,
	setsScope,
	types = SET_TYPES,
}) =>
	saveSet({
		artifactCreateChunkSize,
		enableSets: true,
		getRequester,
		getServerSideFilter,
		provenance,
		setsIndex: SETS_INDEX,
		setsScope,
		types,
	})(null, { path: 'submitter_donor_id', type: 'donor', userId: 'user-1' }, { esClient: engine.client });

const provenanceSearchesOf = (searches) => searches.filter((search) => search.size === 0 && search.body?.aggs);

/** Runs `work` with console.error captured, returning the events it logged. */
const eventsLoggedBy = async (work) => {
	const logged = mock.method(console, 'error', () => {});

	try {
		const outcome = await work().then(
			(answer) => ({ answer }),
			(error) => ({ error }),
		);

		return {
			events: logged.mock.calls.map((call) => JSON.parse(String(call.arguments[0])).event),
			...outcome,
		};
	} finally {
		logged.mock.restore();
	}
};

suite('saveSet records a set provenance', () => {
	test('records each resource the saved records hold and each category paired with its resource, distinct and sorted, and withholds it from the answer', async () => {
		// Given records of three resources, one of them a second record of a value already held
		const engine = provenanceEngine({
			documents: [
				donor('DO_1', 'A', 'controlled'),
				donor('DO_2', 'B', 'none'),
				donor('DO_3', 'HEART_STUDY', 'yes'),
				donor('DO_1', 'A', 'controlled'),
			],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved with the provenance option
		const saved = await saveWith({ engine, provenance: () => PROVENANCE });

		// Then the stored set holds each resource and category once, sorted, and the answer omits provenance
		assert.deepEqual(engine.indexes[0].body.provenance, [
			'A',
			'A:global.controlled',
			'B',
			'B:global.unmarked',
			'HEART_STUDY',
			'HEART_STUDY:resource.consented',
		]);
		assert.equal('provenance' in saved, false);
	});

	test("records the semantics each save's option names beside its provenance, and withholds them from the answer", async () => {
		// Given two options whose categories are the same and whose semantics differ
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });
		const otherTestSemantics = { ...PROVENANCE, testSemantics: 'semantics-q4' };

		// When a set is saved under each
		const first = await saveWith({ engine, provenance: () => PROVENANCE });
		const second = await saveWith({ engine, provenance: () => otherTestSemantics });

		// Then each stored set holds its own option's semantics beside its provenance, and neither answer holds them
		assert.deepEqual(
			engine.indexes.map(({ body }) => ({
				provenance: body.provenance,
				provenanceSemantics: body.provenanceSemantics,
			})),
			[
				{ provenance: ['A', 'A:global.controlled'], provenanceSemantics: TEST_SEMANTICS },
				{ provenance: ['A', 'A:global.controlled'], provenanceSemantics: 'semantics-q4' },
			],
		);
		assert.equal('provenanceSemantics' in first, false);
		assert.equal('provenanceSemantics' in second, false);
	});

	test('records a resource category only under its own resource', async () => {
		// Given a record of resource A that matches the test of the resource category of HEART_STUDY
		const engine = provenanceEngine({ documents: [donor('DO_5', 'A', 'yes')], mapping: PROVENANCE_MAPPING });

		// When the set is saved
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then A holds the unmatched name, and no HEART_STUDY category is recorded
		assert.deepEqual(engine.indexes[0].body.provenance, ['A', 'A:global.unmarked']);
	});

	test('records the unmatched name under a resource for its records matching none of the categories that apply to it, with and without categories of its own', async () => {
		// Given HEART_STUDY, which has a category of its own, and B, which has none
		const engine = provenanceEngine({
			documents: [
				donor('DO_3', 'HEART_STUDY', 'yes'),
				donor('DO_6', 'HEART_STUDY', 'none'),
				donor('DO_7', 'HEART_STUDY', 'controlled'),
				donor('DO_2', 'B', 'none'),
				donor('DO_8', 'B', 'controlled'),
			],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then each resource records the categories its records match, and the unmatched name for the rest
		assert.deepEqual(engine.indexes[0].body.provenance, [
			'B',
			'B:global.controlled',
			'B:global.unmarked',
			'HEART_STUDY',
			'HEART_STUDY:global.controlled',
			'HEART_STUDY:global.unmarked',
			'HEART_STUDY:resource.consented',
		]);
	});

	test('records only the unmatched name per resource when no category is registered', async () => {
		// Given records of two resources, and no category registered
		const engine = provenanceEngine({
			documents: [donor('DO_1', 'A', 'controlled'), donor('DO_2', 'B', 'none')],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved with no categories
		await saveWith({ engine, provenance: () => NO_CATEGORIES });

		// Then each resource records only the unmatched name
		assert.deepEqual(engine.indexes[0].body.provenance, ['A', 'A:global.unmarked', 'B', 'B:global.unmarked']);
	});

	test('records a record lacking the field every category reads as global.unmarked', async () => {
		// Given a record of B with no consent, for which no category's condition holds
		const engine = provenanceEngine({ documents: [donor('DO_7', 'B')], mapping: PROVENANCE_MAPPING });

		// When the set is saved
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then B records the unmatched name, and no category
		assert.deepEqual(engine.indexes[0].body.provenance, ['B', 'B:global.unmarked']);
	});

	test('records a record lacking the saved path by its _id', async () => {
		// Given a record lacking the saved path
		const engine = provenanceEngine({
			documents: [looseRecord('LOOSE_1', 'A', 'controlled')],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then the record is counted by its _id, and recorded
		assert.deepEqual(engine.indexes[0].body.provenance, ['A', 'A:global.controlled']);
	});

	test("counts every chunk under the saver's view filter", async () => {
		// Given three saved values checked one to a chunk, and a record of a saved value outside the view
		const engine = provenanceEngine({
			documents: [
				donor('DO_1', 'A', 'controlled'),
				donor('DO_2', 'B', 'none'),
				donor('DO_9', 'A', 'yes'),
				donor('DO_1', 'C', 'none'),
			],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved under a view of A and B, with that chunk size
		await saveWith({
			artifactCreateChunkSize: 1,
			engine,
			getServerSideFilter: viewOf(['A', 'B']),
			provenance: () => PROVENANCE,
		});

		// Then each chunk is searched once, and the record outside the view adds nothing
		assert.equal(provenanceSearchesOf(engine.searches).length, 3);
		assert.deepEqual(engine.indexes[0].body.provenance, [
			'A',
			'A:global.controlled',
			'A:global.unmarked',
			'B',
			'B:global.unmarked',
		]);
	});

	test('asks every provenance search to refuse partial results, under the default view filter', async () => {
		// Given a set with a record and the default view filter
		const engine = provenanceEngine({
			documents: [donor('DO_1', 'A', 'controlled')],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved with provenance recorded
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then every provenance search fails the whole search when a shard refuses it
		const searches = provenanceSearchesOf(engine.searches);
		assert.ok(searches.length > 0);
		assert.ok(searches.every((search) => search.allow_partial_search_results === false));
	});

	test("stores an empty provenance and the option's semantics for a set with no records, without a provenance search", async () => {
		// Given a selection holding no records
		const engine = provenanceEngine({ documents: [], mapping: PROVENANCE_MAPPING });

		// When the set is saved
		await saveWith({ engine, provenance: () => PROVENANCE });

		// Then the set stores an empty provenance beside the option's semantics, and no provenance search runs
		assert.deepEqual(engine.indexes[0].body.provenance, []);
		assert.equal(engine.indexes[0].body.provenanceSemantics, TEST_SEMANTICS);
		assert.equal(provenanceSearchesOf(engine.searches).length, 0);
	});

	test('records an anonymous save too', async () => {
		// Given a host whose requester is anonymous, and an index mapping every mark a principal's save needs
		const engine = provenanceEngine({
			documents: [donor('DO_1', 'A', 'controlled'), donor('DO_2', 'B', 'none')],
			mapping: {
				attribution: { type: 'keyword' },
				catalogue: { type: 'keyword' },
				provenance: { type: 'keyword' },
				provenanceSemantics: { type: 'keyword' },
			},
		});

		// When the set is saved anonymously
		await saveWith({
			engine,
			getRequester: () => ({ kind: 'anonymous' }),
			provenance: () => PROVENANCE,
			setsScope: { catalogue: 'catalogue-a', ownIndex: true },
		});

		// Then the stored set records its provenance, and is marked anonymous
		assert.equal(engine.indexes[0].body.attribution, 'anonymous');
		assert.deepEqual(engine.indexes[0].body.provenance, ['A', 'A:global.controlled', 'B', 'B:global.unmarked']);
	});

	test('refuses a set holding a record with no resource value, storing nothing', async () => {
		// Given a record with no resource value
		const engine = provenanceEngine({
			documents: [donor('DO_1', undefined, 'controlled'), donor('DO_2', 'B', 'none')],
			mapping: PROVENANCE_MAPPING,
		});

		// When the set is saved
		const { error, events } = await eventsLoggedBy(() => saveWith({ engine, provenance: () => PROVENANCE }));

		// Then the save is refused, nothing is stored, and the refusal is logged
		assert.ok(error instanceof Error);
		assert.equal(engine.indexes.length, 0);
		assert.deepEqual(events, ['sets.provenance_failed']);
	});

	const inexactAnswers = [
		['a failed shard', (body) => ({ ...body, _shards: { failed: 1, successful: 0, total: 1 } })],
		['a timeout', (body) => ({ ...body, timed_out: true })],
		['a lower-bound total', (body) => ({ ...body, hits: { hits: [], total: { relation: 'gte', value: 1 } } })],
		[
			'resource buckets left uncounted',
			(body) => ({
				...body,
				aggregations: Object.fromEntries(
					Object.entries(body.aggregations).map(([name, aggregation]) => [
						name,
						'buckets' in aggregation && Array.isArray(aggregation.buckets)
							? { ...aggregation, sum_other_doc_count: 2 }
							: aggregation,
					]),
				),
			}),
		],
		[
			'a bucket key that is not a string',
			(body) => ({
				...body,
				aggregations: Object.fromEntries(
					Object.entries(body.aggregations).map(([name, aggregation]) => [
						name,
						'buckets' in aggregation && Array.isArray(aggregation.buckets)
							? { ...aggregation, buckets: aggregation.buckets.map((bucket) => ({ ...bucket, key: 7 })) }
							: aggregation,
					]),
				),
			}),
		],
	];

	for (const [description, answer] of inexactAnswers) {
		test(`refuses a set whose provenance answer has ${description}, storing nothing and logging the failure`, async () => {
			// Given a provenance answer the engine did not count exactly
			const engine = provenanceEngine({
				answer,
				documents: [donor('DO_1', 'A', 'controlled'), donor('DO_2', 'B', 'none')],
				mapping: PROVENANCE_MAPPING,
			});

			// When the set is saved
			const { error, events } = await eventsLoggedBy(() => saveWith({ engine, provenance: () => PROVENANCE }));

			// Then the save fails as a problem on the server, storing nothing, and the failure is logged
			assert.ok(error instanceof Error);
			assert.equal(engine.indexes.length, 0);
			assert.deepEqual(events, ['sets.provenance_failed']);
		});
	}

	test('refuses a set whose provenance search throws, storing nothing and logging the failure', async () => {
		// Given an engine that refuses the provenance search
		const engine = provenanceEngine({
			documents: [donor('DO_1', 'A', 'controlled')],
			mapping: PROVENANCE_MAPPING,
			searchFails: true,
		});

		// When the set is saved
		const { error, events } = await eventsLoggedBy(() => saveWith({ engine, provenance: () => PROVENANCE }));

		// Then the save fails, storing nothing, and the failure is logged
		assert.ok(error instanceof Error);
		assert.equal(engine.indexes.length, 0);
		assert.deepEqual(events, ['sets.provenance_failed']);
	});

	test('refuses a resource field lying inside a nested field, which the check cannot count per record, storing nothing', async () => {
		// Given a catalogue whose resource field is nested
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });
		const nested = [['donor', { name: 'donor', index: 'donor', nested_fieldNames: ['study'], config: undefined }]];

		// When the set is saved with the provenance option
		const { error, events } = await eventsLoggedBy(() =>
			saveWith({ engine, provenance: () => PROVENANCE, types: nested }),
		);

		// Then the save is refused as an ordinary error, storing nothing, and the failure is logged
		assert.ok(error instanceof Error);
		assert.equal(engine.indexes.length, 0);
		assert.deepEqual(events, ['sets.provenance_failed']);
	});

	for (const [description, mapping] of [
		['maps neither provenance nor provenanceSemantics', {}],
		['maps provenance as a keyword and not provenanceSemantics', { provenance: { type: 'keyword' } }],
		['maps provenanceSemantics as a keyword and not provenance', { provenanceSemantics: { type: 'keyword' } }],
		[
			'maps provenanceSemantics as text',
			{ provenance: { type: 'keyword' }, provenanceSemantics: { type: 'text' } },
		],
	]) {
		test(`refuses a save before any record is read when the sets index ${description}`, async () => {
			// Given a sets index that does not map both provenance and provenanceSemantics as keywords
			const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping });

			// When the set is saved with the provenance option
			const attempt = saveWith({ engine, provenance: () => PROVENANCE });

			// Then the save is refused naming the migration section, and no search runs
			await assert.rejects(attempt, (error) => {
				assert.ok(error instanceof AccessControlError);
				assert.match(error.message, /#sets-index-provenance/u);
				return true;
			});
			assert.equal(engine.searches.length, 0);
			assert.equal(engine.indexes.length, 0);
		});
	}

	test('saves a set exactly as before when no provenance option is given: no provenance mapping check, no extra search and no provenance or semantics field', async () => {
		// Given a sets index mapping no provenance, and no option
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: {} });

		// When the set is saved
		const saved = await saveWith({ engine, provenance: undefined });

		// Then the save proceeds on an index mapping no provenance: its one mapping read is the attribution check every save makes, only the id search runs, and no provenance or semantics is written or answered
		assert.equal(engine.mappingReads.length, 1);
		assert.equal(engine.searches.length, 1);
		assert.equal(engine.searches[0].size, 1000);
		assert.equal('provenance' in engine.indexes[0].body, false);
		assert.equal('provenanceSemantics' in engine.indexes[0].body, false);
		assert.equal('provenance' in saved, false);
		assert.equal('provenanceSemantics' in saved, false);
	});
});

/** Runs `work` with console.error captured, returning the lines it logged and how it settled. */
const linesLoggedBy = async (work) => {
	const logged = mock.method(console, 'error', () => {});

	try {
		const outcome = await work().then(
			(answer) => ({ answer }),
			(error) => ({ error }),
		);

		return { lines: logged.mock.calls.map((call) => String(call.arguments[0])), ...outcome };
	} finally {
		logged.mock.restore();
	}
};

suite('saveSet reads the provenance option as a function, on each save', () => {
	test('calls the provenance function once for each save', async () => {
		// Given a provenance function counting its calls, and a sets index mapping provenance
		const provenance = mock.fn(() => PROVENANCE);
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });

		// When two sets are saved with it
		await saveWith({ engine, provenance });
		await saveWith({ engine, provenance });

		// Then the function was called once for each save
		assert.equal(provenance.mock.callCount(), 2);
	});

	test('refuses a save whose provenance function throws, storing nothing and logging its name and message only', async () => {
		// Given a provenance function that throws an error of its own, and a sets index mapping provenance
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });
		const provenance = () => {
			throw new RangeError('the access registration is not available');
		};

		// When the set is saved
		const { error, lines } = await linesLoggedBy(() => saveWith({ engine, provenance }));
		const records = lines.map((line) => JSON.parse(line));

		// Then the save fails, storing nothing, and the failure is logged with the error's name and message
		assert.ok(error instanceof RangeError);
		assert.equal(engine.indexes.length, 0);
		assert.deepEqual(
			records.map((record) => record.event),
			['sets.provenance_failed'],
		);
		assert.equal(records[0].name, 'RangeError');
		assert.equal(records[0].message, 'the access registration is not available');
	});

	test('logs a failed save of a provenance function without any condition field name or value the option names', async () => {
		// Given an option answered for the save, whose resource field lies inside a nested field, so the save fails once the option is read
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });
		const nested = [['donor', { name: 'donor', index: 'donor', nested_fieldNames: ['study'], config: undefined }]];

		// When the set is saved
		const { lines } = await linesLoggedBy(() => saveWith({ engine, provenance: () => PROVENANCE, types: nested }));

		// Then the failure is logged once, and the log line holds none of the condition field names or values the option names
		assert.equal(lines.length, 1);
		for (const value of [
			'consent',
			'controlled',
			'yes',
			'HEART_STUDY',
			'global.controlled',
			'resource.consented',
		]) {
			assert.equal(lines[0].includes(value), false, `the log line holds ${value}`);
		}
	});

	const malformedOptions = [
		['a value that is not an object', () => 'study'],
		['an array', () => []],
		['an option with no fieldName', () => ({ ...PROVENANCE, fieldName: '' })],
		[
			'an option with a category name holding a colon',
			() => ({
				...PROVENANCE,
				categories: [{ filter: PROVENANCE.categories[0].filter, name: 'global:controlled' }],
			}),
		],
		['an option with no testSemantics', () => WITHOUT_TEST_SEMANTICS],
		[
			'an option whose testSemantics is not a string',
			() => ({ ...PROVENANCE, testSemantics: ['secret-semantics-q9'] }),
		],
		['an option with an empty testSemantics', () => ({ ...PROVENANCE, testSemantics: '' })],
	];

	for (const [description, provenance] of malformedOptions) {
		test(`refuses a save whose provenance function returns ${description}, storing nothing and logging the failure`, async () => {
			// Given a provenance function returning an option the router cannot record
			const engine = provenanceEngine({
				documents: [donor('DO_1', 'A', 'controlled')],
				mapping: PROVENANCE_MAPPING,
			});

			// When the set is saved
			const { error, events } = await eventsLoggedBy(() => saveWith({ engine, provenance }));

			// Then the save fails, storing nothing, and the failure is logged
			assert.ok(error instanceof Error);
			assert.equal(engine.indexes.length, 0);
			assert.deepEqual(events, ['sets.provenance_failed']);
		});
	}

	for (const [description, option] of [
		['no testSemantics', WITHOUT_TEST_SEMANTICS],
		['a testSemantics that is not a string', { ...PROVENANCE, testSemantics: ['secret-semantics-q9'] }],
		['an empty testSemantics', { ...PROVENANCE, testSemantics: '' }],
	]) {
		test(`refuses an option with ${description} as a TypeError naming its testSemantics, and quotes no value of it`, async () => {
			// Given a provenance function answering an option whose testSemantics is not a non-empty string
			const engine = provenanceEngine({
				documents: [donor('DO_1', 'A', 'controlled')],
				mapping: PROVENANCE_MAPPING,
			});

			// When the set is saved
			const { error, lines } = await linesLoggedBy(() => saveWith({ engine, provenance: () => option }));

			// Then the save is refused as a malformed option naming its testSemantics, and neither the error nor the log line holds the value given
			assert.ok(error instanceof TypeError);
			assert.match(error.message, /its testSemantics is not a non-empty string/u);
			assert.equal(engine.indexes.length, 0);
			assert.equal(lines.length, 1);
			for (const text of [error.message, lines[0]]) {
				assert.equal(text.includes('secret-semantics-q9'), false, text);
			}
		});
	}

	test('saves with no provenance field when the provenance function returns undefined, and runs no provenance search', async () => {
		// Given a provenance function returning nothing for the save
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: PROVENANCE_MAPPING });

		// When the set is saved
		const saved = await saveWith({ engine, provenance: () => undefined });

		// Then the set is stored with no provenance or semantics field, and no provenance search ran
		assert.equal(provenanceSearchesOf(engine.searches).length, 0);
		assert.equal('provenance' in engine.indexes[0].body, false);
		assert.equal('provenanceSemantics' in engine.indexes[0].body, false);
		assert.equal('provenance' in saved, false);
	});

	test('saves with no provenance field over a sets index that does not map provenance, when the provenance function returns undefined', async () => {
		// Given a provenance function returning nothing for the save, over a sets index that does not map provenance
		const engine = provenanceEngine({ documents: [donor('DO_1', 'A', 'controlled')], mapping: {} });

		// When the set is saved
		const saved = await saveWith({ engine, provenance: () => undefined });

		// Then the save is not refused for the mapping, the set is stored with no provenance or semantics field, and no provenance search ran
		assert.equal(provenanceSearchesOf(engine.searches).length, 0);
		assert.equal(engine.indexes.length, 1);
		assert.equal('provenance' in engine.indexes[0].body, false);
		assert.equal('provenanceSemantics' in engine.indexes[0].body, false);
		assert.equal('provenance' in saved, false);
	});
});
