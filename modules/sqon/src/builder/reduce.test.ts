import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { reduceSqon } from '#builder/reduce.js';
import type { SqonNode } from '#schema/index.js';
import { evaluate } from '#testing/peripherals/modelledSearchEngine.js';
import type { ModelledDocument, ModelledNode } from '#testing/peripherals/modelledSearchEngine.js';

type ListLeaf = {
	content: { fieldName: string; value: string[] };
	op: 'all' | 'in' | 'not-in' | 'some-not-in';
	pivot?: string;
};
type ListGroup = { content: ListLeaf[]; op: 'and' | 'or' };

const leaf = (op: ListLeaf['op'], fieldName: string, value: string[], pivot?: string): ListLeaf => ({
	content: { fieldName, value },
	op,
	...(pivot === undefined ? {} : { pivot }),
});

/** A record holding two donors, one of each sex, each tagged with one tag of their own. */
const oneDonorOfEachSex: ModelledDocument = {
	nested: {
		donors: [
			{ nested: {}, values: { sex: 'F', tags: ['x'] } },
			{ nested: {}, values: { sex: 'M', tags: ['y'] } },
		],
	},
	values: {},
};

/** A record holding one donor tagged with both tags. */
const oneDonorWithBothTags: ModelledDocument = {
	nested: { donors: [{ nested: {}, values: { sex: 'F', tags: ['x', 'y'] } }] },
	values: {},
};

const matches = (sqon: SqonNode | ListGroup | ListLeaf, document: ModelledDocument): boolean =>
	evaluate(sqon as ModelledNode, document);

suite('reduceSqon', () => {
	suite('not-in filters on one field under and', () => {
		test('keeps two not-in filters on one field as separate clauses', () => {
			// Given two not-in filters on one nested field, under and
			const sqon: ListGroup = {
				content: [leaf('not-in', 'donors.sex', ['F']), leaf('not-in', 'donors.sex', ['M'])],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then both clauses remain as written
			assert.deepEqual(reduced, sqon);
		});

		test('keeps two not-in filters sharing a pivot as separate clauses', () => {
			// Given two not-in filters on one nested field, both pivoted on that field's path, under and
			const sqon: ListGroup = {
				content: [leaf('not-in', 'donors.sex', ['F'], 'donors'), leaf('not-in', 'donors.sex', ['M'], 'donors')],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then both clauses remain as written
			assert.deepEqual(reduced, sqon);
		});

		test('still matches a record whose items each hold a value outside one of the lists', () => {
			// Given a record with one donor of each sex, and a filter requiring a donor other than F and a donor other than M
			const sqon: ListGroup = {
				content: [leaf('not-in', 'donors.sex', ['F']), leaf('not-in', 'donors.sex', ['M'])],
				op: 'and',
			};

			// When the filter is reduced
			const reduced = reduceSqon(sqon);

			// Then the record matches it, as it matches the filter as written
			assert.equal(matches(sqon, oneDonorOfEachSex), true);
			assert.equal(matches(reduced, oneDonorOfEachSex), true);
		});

		test('merges two some-not-in filters on one field into one clause listing both values', () => {
			// Given two some-not-in filters on one nested field, under and
			const sqon: ListGroup = {
				content: [leaf('some-not-in', 'donors.sex', ['F']), leaf('some-not-in', 'donors.sex', ['M'])],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then one clause excludes both values, matching what the two did
			assert.deepEqual(reduced, leaf('some-not-in', 'donors.sex', ['F', 'M']));
			for (const document of [oneDonorOfEachSex, oneDonorWithBothTags]) {
				assert.equal(matches(reduced, document), matches(sqon, document));
			}
		});
	});

	suite('all filters on one field under and', () => {
		test('keeps two all filters with a pivot over their field as separate clauses', () => {
			// Given two all filters on one nested field, each pivoted on that field's path, under and
			const sqon: ListGroup = {
				content: [leaf('all', 'donors.tags', ['x'], 'donors'), leaf('all', 'donors.tags', ['y'], 'donors')],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then both clauses remain as written
			assert.deepEqual(reduced, sqon);
		});

		test('still matches a record whose tags are held by different items', () => {
			// Given a record whose donors each hold one of the tags, and a filter requiring a donor holding x and a donor holding y
			const sqon: ListGroup = {
				content: [leaf('all', 'donors.tags', ['x'], 'donors'), leaf('all', 'donors.tags', ['y'], 'donors')],
				op: 'and',
			};

			// When the filter is reduced
			const reduced = reduceSqon(sqon);

			// Then the record matches it, as it matches the filter as written
			assert.equal(matches(sqon, oneDonorOfEachSex), true);
			assert.equal(matches(reduced, oneDonorOfEachSex), true);
		});

		test('keeps two all filters with a pivot as separate clauses, whatever field the pivot lies over', () => {
			// Given two all filters on a field outside their pivot's path, under and
			const sqon: ListGroup = {
				content: [leaf('all', 'tags', ['x'], 'donors'), leaf('all', 'tags', ['y'], 'donors')],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then both clauses remain as written
			assert.deepEqual(reduced, sqon);
		});

		test('merges two all filters without a pivot into one clause listing both values', () => {
			// Given two unpivoted all filters on one nested field, under and
			const sqon: ListGroup = {
				content: [leaf('all', 'donors.tags', ['x']), leaf('all', 'donors.tags', ['y'])],
				op: 'and',
			};

			// When it is reduced
			const reduced = reduceSqon(sqon);

			// Then one clause requires both values, each on any item, matching what the two did
			assert.deepEqual(reduced, leaf('all', 'donors.tags', ['x', 'y']));
			for (const document of [oneDonorOfEachSex, oneDonorWithBothTags]) {
				assert.equal(matches(reduced, document), matches(sqon, document));
			}
		});
	});
});
