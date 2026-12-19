import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { isFieldFilter } from '#builder/utils.js';

import { foldSqon } from './foldSqon.js';
import { readSqon } from './readSqon.js';

const leaf = (fieldName: string) => ({ content: { fieldName, value: ['a'] }, op: 'in' });

// not[A, or[B, C], and[]], with a pivot on the or
const sample = () => ({
	content: [leaf('a'), { content: [leaf('b'), leaf('c')], op: 'or', pivot: 'donors' }, { content: [], op: 'and' }],
	op: 'not',
});

const deepFreeze = <Value>(value: Value): Value => {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		return Object.freeze(value);
	}
	return value;
};

suite('foldSqon', () => {
	test('folds each node once, every child before its group', () => {
		// Given a reading of a SQON holding leaves, a nested group and an empty group
		const reading = readSqon(sample());
		const folded: number[] = [];

		// When it is folded, recording the index of each visit folded
		foldSqon(reading, {
			group: (visit) => {
				folded.push(visit.index);
			},
			leaf: (visit) => {
				folded.push(visit.index);
			},
		});

		// Then every visit is folded exactly once
		assert.deepEqual(
			[...folded].sort((first, second) => first - second),
			reading.visits.map((visit) => visit.index),
		);

		// And each group after all of its children
		for (const visit of reading.visits) {
			visit.childIndexes.forEach((childIndex) =>
				assert.ok(
					folded.indexOf(childIndex) < folded.indexOf(visit.index),
					`${childIndex} before ${visit.index}`,
				),
			);
		}
	});

	test("gives each group its children's results in written order", () => {
		// Given a reading
		const reading = readSqon(sample());

		// When it is folded into the field names under each node, in written order
		const fieldNames = foldSqon<string>(reading, {
			group: (visit, children) => `${visit.op}(${children.join(',')})`,
			leaf: (visit) => (isFieldFilter(visit.node) ? visit.node.content.fieldName : ''),
		});

		// Then each group received its children's results in the order they were written
		assert.equal(fieldNames, 'not(a,or(b,c),and())');
	});

	test('gives an empty group an empty list of results', () => {
		// Given a reading of an empty or
		const reading = readSqon({ content: [], op: 'or' });

		// When it is folded
		const childCounts = foldSqon<number[]>(reading, {
			group: (_visit, children) => [children.length],
			leaf: () => [],
		});

		// Then the group is folded once, with no results to combine
		assert.deepEqual(childCounts, [0]);
	});

	test('folds a single leaf at the root with the leaf fold alone', () => {
		// Given a reading of a bare leaf
		const reading = readSqon(leaf('a'));

		// When it is folded
		const result = foldSqon(reading, {
			group: () => 'group',
			leaf: (visit) => `leaf at ${visit.index}`,
		});

		// Then the leaf fold gives the result
		assert.equal(result, 'leaf at 0');
	});

	test('builds an equal SQON that is a new object with an identity fold', () => {
		// Given a SQON and its reading
		const sqon = sample();
		const reading = readSqon(sqon);

		// When it is folded back into a SQON, copying each node
		const rebuilt = foldSqon<object>(reading, {
			group: (visit, children) => ({ ...visit.node, content: children }),
			leaf: (visit) => ({ ...visit.node }),
		});

		// Then the result equals the input, and shares none of its nodes
		assert.deepEqual(rebuilt, sqon);
		assert.notEqual(rebuilt, sqon);
		assert.ok('content' in rebuilt && Array.isArray(rebuilt.content));
		rebuilt.content.forEach((child: unknown, position: number) => assert.notEqual(child, sqon.content[position]));
	});

	test('never changes the SQON read', () => {
		// Given a reading of a SQON frozen at every level, so any write to it throws
		const sqon = deepFreeze(sample());
		const before = structuredClone(sqon);
		const reading = readSqon(sqon);

		// When it is folded
		foldSqon(reading, { group: (_visit, children) => children.length, leaf: () => 1 });

		// Then nothing was written to it
		assert.deepEqual(sqon, before);
	});

	test('refuses to fold anything but a reading returned by readSqon', () => {
		// Given a list of visits copied out of a reading, without the reading itself
		const { visits } = readSqon(sample());
		const counterfeit = { visits };

		// When an untyped caller folds it
		const fold = () => Reflect.apply(foldSqon, undefined, [counterfeit, { group: () => 1, leaf: () => 1 }]);

		// Then it is refused
		assert.throws(fold, TypeError);
	});
});
