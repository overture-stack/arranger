import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SqonReadError, type SqonNode } from '@overture-stack/sqon';

import { countFilterConditions, summarizeSqon, type SummaryFields } from '#arranger/sqonSummary.js';

const fields: SummaryFields = {
	donor: { displayName: 'Donor', type: 'nested' },
	'donor.age_at_diagnosis': { displayName: 'Age at Diagnosis', type: 'long' },
	'donor.sex': { displayName: 'Biological Sex', type: 'keyword' },
	'specimen.kind': { displayName: 'Specimen Kind', type: 'keyword' },
	study: { displayName: 'Study', type: 'keyword' },
};

const condition = (op: string, fieldName: string, value: unknown): SqonNode =>
	({ op, content: { fieldName, value } }) as unknown as SqonNode;

const group = (op: 'and' | 'or' | 'not', content: SqonNode[], pivot?: string): SqonNode =>
	({ op, content, ...(pivot === undefined ? {} : { pivot }) }) as unknown as SqonNode;

const studyA = condition('in', 'study', ['A']);
const male = condition('in', 'donor.sex', ['Male']);
const olderThan70 = condition('gt', 'donor.age_at_diagnosis', 70);

suite('summarizeSqon', () => {
	suite('wording', () => {
		test('words a SQON as modules/sqon describes it, so the model reads back what every consumer shows', () => {
			const sqon = group('and', [
				condition('in', 'study', ['A', 'B']),
				condition('gte', 'donor.age_at_diagnosis', 40),
			]);
			assert.equal(summarizeSqon(sqon, fields), 'Study is one of ( "A", "B" ) and Age at Diagnosis gte 40');
		});

		test('words a lone condition at the root', () => {
			assert.equal(summarizeSqon(studyA, fields), 'Study is "A"');
		});

		test('brackets a group within a group, so a mixed filter reads one way', () => {
			const sqon = group('and', [studyA, group('or', [male, olderThan70])]);
			assert.equal(
				summarizeSqon(sqon, fields),
				'Study is "A" and ( Biological Sex is "Male" or Age at Diagnosis gt 70 )',
			);
		});

		test('words a not over several conditions as excluding a document that meets any of them', () => {
			assert.equal(
				summarizeSqon(group('not', [studyA, male]), fields),
				'none of ( Study is "A", Biological Sex is "Male" )',
			);
		});

		test('quotes a string value, escaping a quote within it, and shows a number or a boolean bare', () => {
			assert.equal(summarizeSqon(condition('in', 'study', ['a"b']), fields), 'Study is "a\\"b"');
			assert.equal(summarizeSqon(condition('in', 'study', [1]), fields), 'Study is 1');
			assert.equal(summarizeSqon(condition('in', 'study', [true]), fields), 'Study is true');
		});

		test("refuses a SQON outside SQON's schema", () => {
			assert.throws(() => summarizeSqon(condition('made-up', 'study', ['A']), fields), SqonReadError);
		});
	});

	suite('field labels', () => {
		test('labels each field by its catalogue display name', () => {
			assert.equal(summarizeSqon(male, fields), 'Biological Sex is "Male"');
		});

		test('shows the field name where the catalogue does not list the field', () => {
			assert.equal(summarizeSqon(condition('in', 'donor.unlisted', ['x']), fields), 'donor.unlisted is "x"');
		});

		test('shows field names when given no catalogue fields', () => {
			assert.equal(summarizeSqon(studyA), 'study is "A"');
		});

		test('labels a pivot path by its display name', () => {
			assert.equal(
				summarizeSqon(group('and', [male, olderThan70], 'donor'), fields),
				'( Biological Sex is "Male" and Age at Diagnosis gt 70 ) on the same Donor item',
			);
		});
	});

	suite('not-in, by whether the catalogue settles that a field is flat', () => {
		test('words not-in on a field the catalogue lists, with no nested field enclosing it', () => {
			assert.equal(summarizeSqon(condition('not-in', 'study', ['A']), fields), 'Study is not "A"');
		});

		test('keeps not-in as written on a field within a nested field', () => {
			assert.equal(
				summarizeSqon(condition('not-in', 'donor.sex', ['Male']), fields),
				'Biological Sex not-in "Male"',
			);
		});

		test('keeps not-in as written where the catalogue does not list a field enclosing it', () => {
			assert.equal(
				summarizeSqon(condition('not-in', 'specimen.kind', ['Blood']), fields),
				'Specimen Kind not-in "Blood"',
			);
		});

		test('keeps not-in as written on a field the catalogue does not list', () => {
			assert.equal(summarizeSqon(condition('not-in', 'unlisted', ['x']), fields), 'unlisted not-in "x"');
		});
	});

	suite('groups holding nothing', () => {
		for (const op of ['and', 'or', 'not'] as const) {
			test(`words an empty ${op} at the root as matching every document`, () => {
				assert.equal(summarizeSqon(group(op, []), fields), 'no filters (matches every document)');
			});
		}

		test('words an empty group within a filter as matching anything, never as nothing', () => {
			assert.equal(
				summarizeSqon(group('or', [studyA, group('or', [])]), fields),
				'Study is "A" or ( matches anything )',
			);
		});
	});
});

suite('countFilterConditions', () => {
	test('counts a lone condition as one', () => {
		assert.equal(countFilterConditions(studyA), 1);
	});

	test('counts an empty root SQON as no conditions', () => {
		assert.equal(countFilterConditions(group('and', [])), 0);
	});

	test('counts every condition in a flat group', () => {
		assert.equal(countFilterConditions(group('and', [studyA, male])), 2);
	});

	test('counts conditions nested at any depth', () => {
		const sqon = group('and', [studyA, group('or', [male, group('not', [olderThan70])])]);
		assert.equal(countFilterConditions(sqon), 3);
	});

	test('counts a negated condition once, not twice for its "not" wrapper', () => {
		assert.equal(countFilterConditions(group('not', [olderThan70])), 1);
	});
});
