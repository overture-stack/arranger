import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { readSqon, type SqonNode } from '@overture-stack/sqon';

import { filterAtLevel, withoutConjunctsOn } from './facetFilters.js';

const condition = (op: string, fieldName: string, value: unknown[], pivot?: string): SqonNode =>
	({ content: { fieldName, value }, op, ...(pivot && { pivot }) }) as SqonNode;
const group = (op: string, content: SqonNode[], pivot?: string): SqonNode =>
	({ content, op, ...(pivot && { pivot }) }) as SqonNode;

const D1 = condition('in', 'donors.donor_id', ['D1']);
const D5 = condition('in', 'donors.donor_id', ['D5']);
const FEMALE = condition('in', 'donors.sex', ['female']);
const SOLID = condition('in', 'donors.specimens.tissue', ['Solid']);
const BLOOD = condition('in', 'donors.specimens.tissue', ['Blood']);
const NAME_F1 = condition('in', 'name', ['f1']);
const NAME_F2 = condition('in', 'name', ['f2']);

/** What the filter means for one item at `path`, read as facet building reads it. */
const atLevel = (sqon: SqonNode, path: string) => filterAtLevel(readSqon(sqon), path);

suite('filterAtLevel: what the client filter means for one item at a facet level', () => {
	test('keeps a condition at the level as written', () => {
		// Given a lone condition on a donor's own field
		// When it is read at the donors level
		// Then it is that condition
		assert.deepEqual(atLevel(FEMALE, 'donors'), FEMALE);
	});

	test('reads a bare root condition as the same condition it is inside an and', () => {
		// Given the same condition bare and inside an and
		// When each is read at the donors level
		// Then each keeps the condition, the and around it included
		assert.deepEqual(atLevel(FEMALE, 'donors'), FEMALE);
		assert.deepEqual(atLevel(group('and', [FEMALE]), 'donors'), group('and', [FEMALE]));
	});

	test('keeps the not around a condition at the level', () => {
		// Given a negated condition on a donor's own field
		// When it is read at the donors level
		// Then the donor must not meet it, rather than meet it
		assert.deepEqual(atLevel(group('not', [FEMALE]), 'donors'), group('not', [FEMALE]));
	});

	test('keeps an or around conditions at the level', () => {
		// Given either of two conditions on a donor's own fields
		// When it is read at the donors level
		// Then a donor meeting either counts
		assert.deepEqual(atLevel(group('or', [D1, FEMALE]), 'donors'), group('or', [D1, FEMALE]));
	});

	test('reaches a condition inside a group', () => {
		// Given a condition at the level two groups down
		const sqon = group('and', [group('or', [FEMALE, D1])]);

		// When it is read at the donors level
		// Then the condition and both groups around it are kept
		assert.deepEqual(atLevel(sqon, 'donors'), sqon);
	});

	test('treats a condition outside the level as met where it is not negated', () => {
		// Given a condition on the record, beside one on the donor, and alone
		// When each is read at the donors level
		// Then the record's condition drops out, and alone it leaves the level unfiltered
		assert.deepEqual(atLevel(group('and', [FEMALE, NAME_F1]), 'donors'), group('and', [FEMALE]));
		assert.equal(atLevel(NAME_F1, 'donors'), null);
		assert.equal(atLevel(group('or', [FEMALE, NAME_F2]), 'donors'), null);
	});

	test('treats a condition outside the level as unmet where it is negated, so its not holds', () => {
		// Given a negated condition on the record, beside a condition on the donor, alone, and under one not with it
		// When each is read at the donors level
		// Then its not holds for every donor, so it drops out beside the donor condition and alone leaves the level
		// unfiltered, and the unmet condition drops out of the not it shares
		assert.deepEqual(atLevel(group('and', [FEMALE, group('not', [NAME_F2])]), 'donors'), group('and', [FEMALE]));
		assert.equal(atLevel(group('not', [NAME_F2]), 'donors'), null);
		assert.equal(atLevel(group('or', [FEMALE, group('not', [NAME_F2])]), 'donors'), null);
		assert.deepEqual(atLevel(group('not', [FEMALE, NAME_F2]), 'donors'), group('not', [FEMALE]));
	});

	test('joins several unpivoted conditions on one level as any of them, since each may be met by another item', () => {
		// Given two unpivoted conditions on the donors' level under and
		// When the filter is read at the donors level
		// Then a donor meeting either one counts
		assert.deepEqual(atLevel(group('and', [D5, FEMALE]), 'donors'), group('or', [D5, FEMALE]));
	});

	test('keeps an and under a not as an and, since the not asks no item to meet any of them', () => {
		// Given two unpivoted conditions on the donors' level under and, under not
		const sqon = group('not', [group('and', [D1, FEMALE])]);

		// When it is read at the donors level
		// Then the and is kept as it is written
		assert.deepEqual(atLevel(sqon, 'donors'), sqon);
	});

	test('counts a condition on a level below as a condition on the level', () => {
		// Given a condition on the donors' specimens beside one on the donor
		// When it is read at the donors level
		// Then both join as any of them, the specimen condition tested within each donor
		assert.deepEqual(atLevel(group('and', [SOLID, FEMALE]), 'donors'), group('or', [SOLID, FEMALE]));
	});

	test('holds a group pivoted on the level to one item, its pivot implied by the level itself', () => {
		// Given two conditions pivoted on the donors
		// When it is read at the donors level
		// Then one donor must meet both
		assert.deepEqual(atLevel(group('and', [D1, FEMALE], 'donors'), 'donors'), {
			...group('and', [D1, FEMALE]),
			pivot: null,
		});
	});

	test('holds a pivoted not on the level as no item meeting all of its conditions there', () => {
		// Given a not pivoted on the donors over two donor conditions
		// When it is read at the donors level
		// Then a donor counts unless it meets both
		assert.deepEqual(atLevel(group('not', [D1, FEMALE], 'donors'), 'donors'), {
			content: [{ content: [D1, FEMALE], op: 'and', pivot: null }],
			op: 'not',
			pivot: null,
		});
	});

	test('negates on its own each child of a pivoted not that the compiler keeps apart from the pivot', () => {
		// Given a pivoted not holding a condition the compiler holds to the pivot, and an all it does not
		const ALL_D1 = condition('all', 'donors.donor_id', ['D1']);

		// When it is read at the donors level
		// Then the all is negated beside the conditions held together
		assert.deepEqual(atLevel(group('not', [FEMALE, ALL_D1], 'donors'), 'donors'), {
			content: [{ content: [FEMALE], op: 'and', pivot: null }, ALL_D1],
			op: 'not',
			pivot: null,
		});
	});

	test('drops a condition outside the level from a pivoted not on the level', () => {
		// Given a pivoted not on the donors holding a record condition, which it negates on its own
		// When it is read at the donors level
		// Then the record condition drops out, unmet, and the donor condition stays
		assert.deepEqual(atLevel(group('not', [FEMALE, NAME_F1], 'donors'), 'donors'), {
			content: [{ content: [FEMALE], op: 'and', pivot: null }],
			op: 'not',
			pivot: null,
		});
	});

	test('drops each condition on another nested path from a pivoted not on the level', () => {
		// Given a pivoted not on the donors holding a donor condition and two conditions on the files, which it negates
		// each on its own
		const sqon = group(
			'not',
			[FEMALE, condition('in', 'files.file_type', ['bam']), condition('in', 'files.size', ['big'])],
			'donors',
		);

		// When it is read at the donors level
		// Then both file conditions drop out, unmet, and the donor condition stays
		assert.deepEqual(atLevel(sqon, 'donors'), {
			content: [{ content: [FEMALE], op: 'and', pivot: null }],
			op: 'not',
			pivot: null,
		});
	});

	test('decides a pivoted not at document level for a facet on another nested path', () => {
		// Given a pivoted not on the donors holding a donor condition and two conditions on the files
		const sqon = group(
			'not',
			[FEMALE, condition('in', 'files.file_type', ['bam']), condition('in', 'files.size', ['big'])],
			'donors',
		);

		// When it is read at the files level
		// Then it is met for every file, since the search query applies it to the record
		assert.equal(atLevel(sqon, 'files'), null);
	});

	test('keeps a group pivoted below the level whole, with its pivot', () => {
		// Given two specimen conditions pivoted on the specimens
		const sqon = group('and', [SOLID, BLOOD], 'donors.specimens');

		// When it is read at the donors level
		// Then it is kept as written, so one specimen of the donor must meet both
		assert.deepEqual(atLevel(sqon, 'donors'), sqon);
	});

	test('decides a group pivoted on a level above at document level, by its polarity', () => {
		// Given a group pivoted on the donors, read at the specimens level, alone and under a not beside a specimen condition
		const pivotedOnDonors = group('and', [FEMALE, SOLID], 'donors');

		// When each is read at the specimens level
		// Then alone it is met, and negated it is unmet so its not holds
		assert.equal(atLevel(pivotedOnDonors, 'donors.specimens'), null);
		assert.deepEqual(
			atLevel(group('and', [group('not', [pivotedOnDonors]), BLOOD]), 'donors.specimens'),
			group('and', [BLOOD]),
		);
	});

	test('drops a condition pivot naming the level or a level above, which the item context already implies', () => {
		// Given an all on the specimens pivoted on the donors
		const pivotedAll = condition('all', 'donors.specimens.tissue', ['Solid', 'Blood'], 'donors');

		// When it is read at the specimens level
		// Then the condition is kept, without its pivot
		assert.deepEqual(atLevel(pivotedAll, 'donors.specimens'), { ...pivotedAll, pivot: null });
	});

	test('keeps every empty group as written', () => {
		// Given an empty group at the root, and one beside a condition under or
		// When each is read at the donors level
		// Then each empty group is kept
		for (const op of ['and', 'or', 'not']) {
			assert.deepEqual(atLevel(group(op, []), 'donors'), group(op, []));
			assert.deepEqual(
				atLevel(group('or', [FEMALE, group(op, [])]), 'donors'),
				group('or', [FEMALE, group(op, [])]),
			);
		}
	});

	test('selects a field by its nested path, not by a path sharing its first characters', () => {
		// Given a condition on donorsX, a path that starts with the characters of donors
		// When it is read at the donors level
		// Then it is outside the level, and leaves it unfiltered
		assert.equal(atLevel(condition('in', 'donorsX.y', ['a']), 'donors'), null);
	});

	test('leaves its reading unchanged', () => {
		// Given a frozen filter mixing levels and polarities
		const sqon = Object.freeze(group('and', [FEMALE, group('not', [NAME_F2]), group('or', [SOLID, NAME_F1])]));
		const before = structuredClone(sqon);

		// When it is read at both levels
		atLevel(sqon, 'donors');
		atLevel(sqon, 'donors.specimens');

		// Then the filter is as it was
		assert.deepEqual(sqon, before);
	});
});

const KIND_A = condition('in', 'kind', ['a']);
const KIND_B = condition('in', 'kind', ['b']);
const NAME_R2 = condition('in', 'name', ['r2']);
const BAM = condition('in', 'files.file_type', ['bam']);
const BIG = condition('in', 'files.size', ['big']);

/** The client's filter less the root conjuncts naming only `fieldName`. */
const without = (sqon: SqonNode, fieldName: string) => withoutConjunctsOn(readSqon(sqon), fieldName);

suite("withoutConjunctsOn: a facet that does not filter itself drops what names only the facet's field", () => {
	test("drops a bare root condition on the facet's field, leaving no client filter", () => {
		// Given a lone condition on the facet's field
		// When the facet's own field is lifted
		// Then no client filter is left
		assert.deepEqual(without(KIND_A, 'kind'), { droppedCount: 1, remaining: null });
	});

	test('drops each root conjunct naming only that field, an or, a not and a pivoted group included', () => {
		// Given conjuncts naming only the files' type in each shape, beside one on the record
		const sqon = group('and', [
			NAME_R2,
			condition('in', 'files.file_type', ['vcf']),
			group('or', [BAM, condition('in', 'files.file_type', ['cram'])]),
			group('not', [condition('in', 'files.file_type', ['vcf'])]),
			group('and', [BAM], 'files'),
		]);

		// When the facet's own field is lifted
		// Then only the record conjunct is left
		assert.deepEqual(without(sqon, 'files.file_type'), {
			droppedCount: 4,
			remaining: group('and', [NAME_R2]),
		});
	});

	test("drops a regex or a wildcard naming only the facet's field", () => {
		// Given a regex value and a wildcard on the facet's field alone
		// When the facet's own field is lifted
		// Then both are dropped
		assert.deepEqual(without(group('and', [condition('in', 'kind', ['a*'])]), 'kind'), {
			droppedCount: 1,
			remaining: null,
		});
		assert.deepEqual(
			without({ content: { fieldNames: ['kind'], value: 'a*' }, op: 'wildcard' } as SqonNode, 'kind'),
			{ droppedCount: 1, remaining: null },
		);
	});

	test('keeps whole a group mixing that field with another, under or, not or a pivot', () => {
		// Given the facet's field mixed with another under each of or, not and a pivot
		for (const [sqon, fieldName] of [
			[group('or', [KIND_A, NAME_R2]), 'kind'],
			[group('not', [group('and', [KIND_A, NAME_R2])]), 'kind'],
			[group('and', [BAM, BIG], 'files'), 'files.file_type'],
		] as const) {
			// When the facet's own field is lifted
			// Then nothing is dropped, and the filter is kept as it is
			assert.deepEqual(without(sqon, fieldName), { droppedCount: 0, remaining: sqon });
		}
	});

	test('keeps a wildcard naming the facet field beside another field', () => {
		// Given a wildcard over the facet's field and another
		const sqon = { content: { fieldNames: ['kind', 'name'], value: 'a*' }, op: 'wildcard' } as SqonNode;

		// When the facet's own field is lifted
		// Then the wildcard is kept
		assert.deepEqual(without(sqon, 'kind'), { droppedCount: 0, remaining: sqon });
	});

	test('never drops an empty group, which names no field', () => {
		// Given an empty group beside a condition on the facet's field, and an empty group alone
		// When the facet's own field is lifted
		// Then the empty group stays, alone or beside what is left
		assert.deepEqual(without(group('and', [group('or', []), KIND_A]), 'kind'), {
			droppedCount: 1,
			remaining: group('and', [group('or', [])]),
		});
		assert.deepEqual(without(group('and', []), 'kind'), { droppedCount: 0, remaining: group('and', []) });
	});

	test('leaves no client filter when every conjunct named the field', () => {
		// Given two conjuncts on the facet's field
		// When the facet's own field is lifted
		// Then no client filter is left, rather than an empty group
		assert.deepEqual(without(group('and', [KIND_A, KIND_B]), 'kind'), { droppedCount: 2, remaining: null });
	});

	test('keeps whole a conjunct holding an empty group anywhere, since it can match nothing whatever the field holds', () => {
		// Given a not around a condition on the facet's field and an empty and, which matches no document, as the
		// whole filter, beside a record condition, and two levels down
		const matchesNothing = group('not', [KIND_A, group('and', [])]);

		// When the facet's own field is lifted from each
		// Then nothing is dropped, so the facet counts no record the filter excludes
		for (const sqon of [
			matchesNothing,
			group('and', [NAME_R2, matchesNothing]),
			group('and', [group('or', [KIND_B, matchesNothing])]),
		]) {
			assert.deepEqual(without(sqon, 'kind'), { droppedCount: 0, remaining: sqon });
		}
	});

	test('reads a pivoted root and as one conjunct', () => {
		// Given a pivoted and naming the files' type alone
		// When the facet's own field is lifted
		// Then the whole group is dropped
		assert.deepEqual(without(group('and', [BAM], 'files'), 'files.file_type'), {
			droppedCount: 1,
			remaining: null,
		});
	});
});
