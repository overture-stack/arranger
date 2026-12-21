import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { readSqon } from '#reader/index.js';
import type { SqonReading } from '#reader/index.js';

import { describeSqon } from './describeSqon.js';
import { describeSqonAsText } from './describeSqonAsText.js';
import type { SqonDescription, SqonDescriptionOptions, SqonGroupDescription, SqonLeafDescription } from './types.js';

/**
 * Generated SQONs cover every field operator and alias, `wildcard` with its `filter` alias, and `and`, `or` and
 * `not` with zero to three children, each node with its pivot absent, `null`, `''`, `'.'`, or a path that some of
 * the fields are within and others are not. Each is described with no
 * `isFlatField`, with one saying every field is flat, with one saying none is, and with one answering at random.
 */
type GeneratedLeaf = { content: Record<string, unknown>; op: string; pivot?: string | null };
type GeneratedGroup = { content: GeneratedNode[]; op: 'and' | 'not' | 'or'; pivot?: string | null };
type GeneratedNode = GeneratedGroup | GeneratedLeaf;

const IN_LIKE_OPS = ['!=', '!==', '=', '==', '===', 'in', 'not-in', 'some-not-in'];
const RANGE_LIKE_OPS = ['<', '<=', '>', '>=', 'gt', 'gte', 'lt', 'lte'];

const fieldName = fastCheck.constantFrom('donors.sex', 'donors.specimens.tissue', 'name');
const scalar = fastCheck.oneof(
	fastCheck.constantFrom('', 'a', 'b'),
	fastCheck.integer({ max: 3, min: -3 }),
	fastCheck.boolean(),
);
const scalarOrList = fastCheck.oneof(scalar, fastCheck.array(scalar, { maxLength: 3 }));
const pivot = fastCheck.constantFrom('donors', 'donors.specimens', 'samples', '', '.', null);
const pivotOptional = { requiredKeys: ['content' as const, 'op' as const] };

const generatedLeaf: fastCheck.Arbitrary<GeneratedLeaf> = fastCheck.oneof(
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: scalarOrList }),
			op: fastCheck.constantFrom(...IN_LIKE_OPS, ...RANGE_LIKE_OPS),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: fastCheck.array(scalar, { maxLength: 3, minLength: 1 }) }),
			op: fastCheck.constant('all'),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: fastCheck.tuple(scalar, scalar) }),
			op: fastCheck.constant('between'),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({
				fieldNames: fastCheck.array(fieldName, { maxLength: 2, minLength: 1 }),
				value: fastCheck.constantFrom('*a*', 'b'),
			}),
			op: fastCheck.constantFrom('filter', 'wildcard'),
			pivot,
		},
		pivotOptional,
	),
);

const sqonTree: fastCheck.Arbitrary<GeneratedNode> = fastCheck.letrec<{
	group: GeneratedGroup;
	node: GeneratedNode;
}>((tie) => ({
	group: fastCheck.record(
		{
			content: fastCheck.array(tie('node'), { maxLength: 3 }),
			op: fastCheck.constantFrom('and', 'not', 'or'),
			pivot,
		},
		pivotOptional,
	),
	node: fastCheck.oneof({ depthSize: 'small', withCrossShrink: true }, generatedLeaf, tie('group')),
})).node;

const descriptionOptions: fastCheck.Arbitrary<SqonDescriptionOptions> = fastCheck.oneof(
	fastCheck.constant({}),
	fastCheck.constant({ isFlatField: (): boolean => true }),
	fastCheck.constant({ isFlatField: (): boolean => false }),
	fastCheck.func(fastCheck.boolean()).map((answer) => ({ isFlatField: (name: string): boolean => answer(name) })),
);

const leavesOf = (description: SqonDescription): readonly SqonLeafDescription[] =>
	description.kind === 'leaf' ? [description] : description.children.flatMap(leavesOf);

const groupsOf = (description: SqonDescription): readonly SqonGroupDescription[] =>
	description.kind === 'leaf' ? [] : [description, ...description.children.flatMap(groupsOf)];

const leafIndexesOf = (reading: SqonReading): readonly number[] =>
	reading.visits.filter(({ kind }) => kind === 'leaf').map(({ index }) => index);

suite('describeSqon (property-based)', () => {
	test('describes every valid SQON without throwing', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON the schema accepts, read
				const reading = readSqon(sqon);

				// When it is described, as data and as text
				// Then neither throws
				describeSqon(reading, options);
				describeSqonAsText(reading, options);
			}),
			{ numRuns: 2000 },
		);
	});

	test('describes every leaf of the reading exactly once, under its own index', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const leaves = leavesOf(describeSqon(reading, options));

				// Then its leaves are the reading's leaves, one for one, none missing and none invented
				assert.deepEqual(
					leaves.map(({ index }) => index).sort((first, second) => first - second),
					leafIndexesOf(reading),
				);
			}),
			{ numRuns: 2000 },
		);
	});

	test("keeps each group's children in written order", () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const groups = groupsOf(describeSqon(reading, options));

				// Then within every group, each child comes no earlier in the reading than the one before it; the two
				// halves of a split pivoted not share its index
				groups.forEach(({ children }) =>
					children.forEach((child, position) =>
						assert.ok(position === 0 || (children[position - 1]?.index ?? Infinity) <= child.index),
					),
				);
			}),
			{ numRuns: 2000 },
		);
	});

	test("describes each leaf with its visit's fields, values and operator as written", () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const leaves = leavesOf(describeSqon(reading, options));

				// Then each leaf says what its visit's node holds
				leaves.forEach(({ fieldNames, index, values, writtenOp }) => {
					const visit = reading.visits[index];
					assert.equal(visit?.kind, 'leaf');
					const content = visit?.node.content ?? {};
					const expectedFieldNames = 'fieldNames' in content ? content.fieldNames : [content.fieldName];

					assert.equal(writtenOp, visit?.node.op);
					assert.deepEqual(fieldNames, expectedFieldNames);
					assert.deepEqual(values, [content.value].flat());
				});
			}),
			{ numRuns: 2000 },
		);
	});

	test("describes each group under a group visit's index, the root's first", () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const description = describeSqon(reading, options);
				const groupIndexes = groupsOf(description).map(({ index }) => index);

				// Then the root is index 0, and every group is a group visit of the reading, described once, or three
				// times for a pivoted not split into an and of two nots, or twice for a pivoted or split in two
				assert.equal(description.index, 0);
				groupIndexes.forEach((index) => {
					const visit = reading.visits[index];
					const timesDescribed = groupIndexes.filter((other) => other === index).length;
					assert.equal(visit?.kind, 'group');
					const splitTimes = visit?.kind === 'group' && visit.op === 'not' ? 3 : 2;
					const isSplit = visit?.kind === 'group' && visit.pivot !== null && visit.op !== 'and';
					assert.ok(timesDescribed === 1 || (isSplit && timesDescribed === splitTimes));
				});
			}),
			{ numRuns: 2000 },
		);
	});

	test('brackets every group but a root and or or naming no pivot, and names pivots only after conditions', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const description = describeSqon(reading, options);

				// Then only a root and or or naming no pivot is left unbracketed, and an empty group names no pivot
				groupsOf(description).forEach((group) => {
					const { bracketed, children, pivots, words } = group;
					const isBareRoot =
						group === description && (words === 'and' || words === 'or') && pivots.length === 0;
					assert.equal(bracketed, !isBareRoot);
					assert.ok(children.length > 0 || pivots.length === 0);
				});
			}),
			{ numRuns: 2000 },
		);
	});

	test('names a pivot only over a condition on a field within its path, and never one naming no nested field', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, descriptionOptions, (sqon, options) => {
				// Given any SQON, read
				const reading = readSqon(sqon);

				// When it is described
				const description = describeSqon(reading, options);

				// Then each pivot named, on a group or a leaf, has a field within its path under it
				const fieldNamesUnder = (shown: SqonDescription): readonly string[] =>
					shown.kind === 'leaf' ? shown.fieldNames : shown.children.flatMap(fieldNamesUnder);
				const named = [description, ...groupsOf(description), ...leavesOf(description)];

				named.forEach((shown) => {
					shown.pivots.forEach(({ path }) => {
						assert.notEqual(path, '');
						assert.notEqual(path, '.');
						assert.ok(fieldNamesUnder(shown).some((fieldName) => fieldName.startsWith(`${path}.`)));
					});
				});
			}),
			{ numRuns: 2000 },
		);
	});

	test('words the same SQON the same way every time, whether read once or again', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, (sqon) => {
				// Given any SQON, and a second reading of a copy of it
				const reading = readSqon(sqon);
				const readAgain = readSqon(structuredClone(sqon));

				// When each is described as text, the first twice
				const first = describeSqonAsText(reading);
				const second = describeSqonAsText(reading);
				const fromCopy = describeSqonAsText(readAgain);

				// Then the three texts are the same
				assert.equal(second, first);
				assert.equal(fromCopy, first);
			}),
			{ numRuns: 1000 },
		);
	});
});
