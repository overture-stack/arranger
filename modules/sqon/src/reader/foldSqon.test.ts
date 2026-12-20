import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { isFieldFilter } from '#builder/utils.js';

import { foldSqon } from './foldSqon.js';
import { readSqon } from './readSqon.js';
import type { SqonReading } from './types.js';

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

// A reading made outside readSqon: the brand another copy of this package registers, over visits given by hand
const forged = (visits: readonly unknown[]): SqonReading =>
	Object.defineProperty({ visits }, Symbol.for('@overture-stack/sqon/SqonReading'), { value: true }) as SqonReading;

// The visits of a reading, with the child indexes of the visit at one position replaced
const withChildIndexes = (visits: readonly object[], position: number, childIndexes: number[]): object[] =>
	visits.map((visit, at) => (at === position ? { ...visit, childIndexes } : visit));

// Counts every visit folded
const countAll = {
	group: (_visit: unknown, children: readonly number[]) => children.reduce((sum, count) => sum + count, 1),
	leaf: () => 1,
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

	test('refuses a copy of a reading, which leaves the mark of readSqon behind', () => {
		// Given a reading, and a copy of it made by spreading it
		const reading = readSqon(sample());
		const copy = { ...reading };

		// When the copy is folded
		// Then it is refused, while the reading itself folds
		assert.throws(() => foldSqon(copy, countAll), TypeError);
		assert.equal(foldSqon(reading, countAll), 6);
	});

	test('folds a reading marked by another copy of this package, which registers the same mark', () => {
		// Given the visits of a reading, marked as another build of the package marks a reading
		const { visits } = readSqon(sample());

		// When it is folded
		// Then every visit is folded
		assert.equal(foldSqon(forged(visits), countAll), 6);
	});

	suite('refuses a reading whose visits do not form one tree, as a TypeError', () => {
		// The visits of not[A, or[B, C], and[]]: 0 not, 1 A, 2 or, 3 B, 4 C, 5 and
		const { visits } = readSqon(sample());

		const forgeries: [description: string, visits: unknown[]][] = [
			['a group listing itself', withChildIndexes(visits, 2, [2])],
			['a group listing its own group', withChildIndexes(visits, 2, [3, 0])],
			['a group listing a visit before it', withChildIndexes(visits, 2, [1])],
			['a child index past the last visit', withChildIndexes(visits, 2, [3, 6])],
			['a child index that is not a whole number', withChildIndexes(visits, 2, [3, 3.5])],
			['a group listing a child twice', withChildIndexes(visits, 2, [3, 3])],
			['two groups sharing a child', withChildIndexes(visits, 5, [4])],
			['a visit no group holds', withChildIndexes(visits, 2, [3])],
			['a leaf holding children', withChildIndexes(withChildIndexes(visits, 2, [3]), 3, [4])],
			[
				'a visit at another index than its own',
				visits.map((visit, at) => (at === 1 ? { ...visit, index: 4 } : visit)),
			],
			['a visit that is not an object', visits.map((visit, at) => (at === 4 ? null : visit))],
			['no visits', []],
		];

		forgeries.forEach(([description, forgedVisits]) => {
			test(`such as ${description}`, () => {
				// Given a forged reading
				const reading = forged(forgedVisits);

				// When it is folded
				// Then it is refused as not a reading, before anything is folded
				let folded = 0;
				assert.throws(
					() =>
						foldSqon(reading, {
							group: () => {
								folded += 1;
							},
							leaf: () => {
								folded += 1;
							},
						}),
					TypeError,
				);
				assert.equal(folded, 0);
			});
		});

		test('such as a chain of groups nested deeper than any SQON readSqon accepts, never a RangeError', () => {
			// Given a forged reading of a hundred thousand groups, each holding the next
			const depth = 100_000;
			const chain = Array.from({ length: depth + 1 }, (_unused, index) =>
				index < depth
					? { ...visits[0], childIndexes: [index + 1], index }
					: { ...visits[1], childIndexes: [], index },
			);

			// When it is folded
			// Then it is refused as not a reading, rather than overflowing the stack
			assert.throws(
				() => foldSqon(forged(chain), countAll),
				(error) => error instanceof TypeError,
			);
		});
	});
});
