import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { readSqon } from '#reader/index.js';
import type { SqonScalar } from '#schema/index.js';
import {
	evaluate,
	fieldPathOf,
	itemsToTest,
	reachableScopes,
	valuesHeld,
} from '#testing/peripherals/modelledSearchEngine.js';
import type {
	ModelledItemsUnderTest,
	ModelledDocument,
	ModelledFieldValues,
	ModelledScope,
} from '#testing/peripherals/modelledSearchEngine.js';

import { describeSqon } from './describeSqon.js';
import type {
	SqonDescribedPivot,
	SqonDescription,
	SqonDescriptionOptions,
	SqonGroupDescription,
	SqonLeafDescription,
} from './types.js';

/**
 * Whether a description's words, read as a person would read them, say a document matches the SQON described, and
 * whether that agrees with the modelled search engine, which matches the SQON itself by SQON's own rules.
 *
 * Generated SQONs hold `in`, `not-in`, `some-not-in`, `all`, the ranges and `between`, under their aliases too, on
 * root fields (`a`, `b`, and `m` holding a list) and on the same fields of nested items (`p.*` and, nested in each
 * `p` item, `p.q.*`), under `and`, `or` and `not` with zero to three children. A list of values may be empty. Each
 * group's pivot is absent, `null`, `''`, `'.'`, `p` or `p.q`, whether or not it holds a condition on that path, and
 * so is each leaf's on a nested field. A pivoted `and`, `or` or `not` holding nodes both within and outside its path
 * is drawn too. A leaf on a root field has no pivot naming a path: for the reducer's suite, the model reads a field
 * named without a path in its leaf's pivot's scope, where SQON tests a field outside the pivot's path on the document
 * as a whole. Documents hold zero to two `p` items, each holding zero to two `q` items.
 *
 * What the model cannot express is covered by example in `describeSqon.test.ts` instead: a `wildcard`, which the
 * model does not match.
 */
type GeneratedLeaf = {
	content: { fieldName: string; value: SqonScalar | SqonScalar[] };
	op: string;
	pivot?: string | null;
};
type GeneratedGroup = { content: GeneratedNode[]; op: 'and' | 'not' | 'or'; pivot?: string | null };
type GeneratedNode = GeneratedGroup | GeneratedLeaf;

const IN_LIKE_OPS = ['!=', '!==', '=', '==', '===', 'in', 'not-in', 'some-not-in'];
const RANGE_LIKE_OPS = ['<', '<=', '>', '>=', 'gt', 'gte', 'lt', 'lte'];
const VALUES = ['1', '2', '3'];
const PATHS = ['', 'p', 'p.q'];

const fieldIn = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);
const isFlatField = (fieldName: string): boolean => fieldPathOf(fieldName) === '';

const listedValue = fastCheck.constantFrom(...VALUES);
const bound = fastCheck.integer({ max: 4, min: 0 });

const leafOn = (paths: readonly string[]): fastCheck.Arbitrary<GeneratedLeaf> => {
	const path = fastCheck.constantFrom(...paths);
	const leafPivot = (fieldPath: string): fastCheck.Arbitrary<string | null | undefined> =>
		fieldPath === ''
			? fastCheck.constantFrom(undefined, null, '', '.')
			: fastCheck.constantFrom(undefined, null, '', '.', ...PATHS.filter((pivot) => pivot !== ''));
	const withPivot = (leaf: GeneratedLeaf, fieldPath: string): fastCheck.Arbitrary<GeneratedLeaf> =>
		leafPivot(fieldPath).map((pivot) => (pivot === undefined ? leaf : { ...leaf, pivot }));

	return fastCheck.oneof(
		fastCheck
			.record({
				key: fastCheck.constantFrom('a', 'b', 'm'),
				op: fastCheck.constantFrom(...IN_LIKE_OPS),
				path,
				value: fastCheck.oneof(listedValue, fastCheck.array(listedValue, { maxLength: 3 })),
			})
			.chain(({ key, op, path: fieldPath, value }) =>
				withPivot({ content: { fieldName: fieldIn(fieldPath, key), value }, op }, fieldPath),
			),
		fastCheck
			.record({ path, value: fastCheck.array(listedValue, { maxLength: 3, minLength: 1 }) })
			.chain(({ path: fieldPath, value }) =>
				withPivot({ content: { fieldName: fieldIn(fieldPath, 'm'), value }, op: 'all' }, fieldPath),
			),
		fastCheck
			.record({
				key: fastCheck.constantFrom('a', 'b'),
				op: fastCheck.constantFrom(...RANGE_LIKE_OPS),
				path,
				value: fastCheck.oneof(bound, fastCheck.array(bound, { maxLength: 2, minLength: 1 })),
			})
			.chain(({ key, op, path: fieldPath, value }) =>
				withPivot({ content: { fieldName: fieldIn(fieldPath, key), value }, op }, fieldPath),
			),
		fastCheck
			.record({ bounds: fastCheck.tuple(bound, bound), key: fastCheck.constantFrom('a', 'b'), path })
			.chain(({ bounds: [first, second], key, path: fieldPath }) =>
				withPivot(
					{
						content: {
							fieldName: fieldIn(fieldPath, key),
							value: first <= second ? [first, second] : [second, first],
						},
						op: 'between',
					},
					fieldPath,
				),
			),
	);
};

// Drawn on their own as well, so each comes up often: a `not` of one group, for the groups a `not` unwraps and their
// pivots; and, where there are nested paths, a pivoted group of conditions within its path and nodes outside it, in
// any order, whose nodes outside its path SQON tests on the document as a whole.
const sqonTreeOn = (paths: readonly string[]): fastCheck.Arbitrary<GeneratedNode> =>
	fastCheck.letrec<{
		group: GeneratedGroup;
		mixedPivotedGroup: GeneratedGroup;
		node: GeneratedNode;
		notOfOneGroup: GeneratedGroup;
	}>((tie) => {
		const pivotPaths = paths.filter((path) => path !== '');
		const pivot = fastCheck.constantFrom(...pivotPaths, null, '', '.');
		return {
			group: fastCheck.record(
				{
					content: fastCheck.array(tie('node'), { maxLength: 3 }),
					op: fastCheck.constantFrom('and', 'not', 'or'),
					pivot,
				},
				{ requiredKeys: ['content', 'op'] },
			),
			mixedPivotedGroup:
				pivotPaths.length === 0
					? tie('group')
					: fastCheck.constantFrom(...pivotPaths).chain((groupPivot) =>
							fastCheck
								.record({
									inside: fastCheck.array(leafOn([groupPivot]), { maxLength: 2, minLength: 1 }),
									outside: fastCheck.array(fastCheck.oneof(leafOn(['']), tie('group')), {
										maxLength: 2,
										minLength: 1,
									}),
								})
								.chain(({ inside, outside }) =>
									fastCheck.shuffledSubarray([...inside, ...outside], {
										minLength: inside.length + outside.length,
									}),
								)
								.chain((content) =>
									fastCheck
										.constantFrom('and' as const, 'not' as const, 'or' as const)
										.map((op): GeneratedGroup => ({ content, op, pivot: groupPivot })),
								),
						),
			node: fastCheck.oneof(
				{ depthSize: 'small', withCrossShrink: true },
				leafOn(paths),
				tie('group'),
				tie('notOfOneGroup'),
				tie('mixedPivotedGroup'),
			),
			notOfOneGroup: fastCheck.record(
				{ content: tie('group').map((group) => [group]), op: fastCheck.constant('not' as const), pivot },
				{ requiredKeys: ['content', 'op'] },
			),
		};
	}).node;

const fieldValues: fastCheck.Arbitrary<ModelledFieldValues> = fastCheck.record({
	a: fastCheck.oneof(listedValue, bound),
	b: fastCheck.oneof(listedValue, bound),
	m: fastCheck.array(listedValue, { maxLength: 3 }),
});

const itemsOf = (nested: fastCheck.Arbitrary<ModelledScope['nested']>): fastCheck.Arbitrary<ModelledScope[]> =>
	fastCheck.array(fastCheck.record({ nested, values: fieldValues }), { maxLength: 2 });

const nestedDocument: fastCheck.Arbitrary<ModelledDocument> = fastCheck.record({
	nested: fastCheck.record({ p: itemsOf(fastCheck.record({ q: itemsOf(fastCheck.constant({})) })) }),
	values: fieldValues,
});

const flatDocument: fastCheck.Arbitrary<ModelledDocument> = fastCheck.record({
	nested: fastCheck.constant({}),
	values: fieldValues,
});

/**
 * Every way of testing the pivots, outermost first, one item each of those their paths reach. A pivot marked
 * `metWithNoItem` tests its items, or no item where its path holds none; an unmarked one, its items only.
 */
const itemsUnderTestThrough = (
	[pivot, ...innerPivots]: readonly SqonDescribedPivot[],
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest,
): readonly ModelledItemsUnderTest[] =>
	pivot === undefined
		? [itemsUnderTest]
		: (pivot.metWithNoItem
				? itemsToTest(pivot.path, document, itemsUnderTest)
				: reachableScopes(pivot.path, document, itemsUnderTest)
			).flatMap((item) =>
				itemsUnderTestThrough(innerPivots, document, new Map([...itemsUnderTest, [pivot.path, item]])),
			);

const leafWordsSay = (
	{ fieldNames, phrase, values, writtenOp }: SqonLeafDescription,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest,
): boolean => {
	const [fieldName, ...otherFieldNames] = fieldNames;

	if (fieldName === undefined || otherFieldNames.length > 0) {
		throw new Error('A leaf on several fields is a wildcard, which the model cannot read.');
	}

	// "As written" says no more than the operator itself, so it means what the operator means.
	if (phrase === 'asWritten') {
		return evaluate({ content: { fieldName, value: [...values] }, op: writtenOp }, document, itemsUnderTest);
	}

	const isOne = phrase === 'is' || phrase === 'isNot' || phrase === 'has';

	if (isOne !== (values.length === 1)) {
		throw new Error(`"${phrase}" cannot be read with ${values.length} value(s).`);
	}

	// The words speak of the field's values wherever its path reaches, pooled: "the donors' tags have all of".
	const held = reachableScopes(fieldPathOf(fieldName), document, itemsUnderTest).flatMap((scope) =>
		valuesHeld(scope, fieldName),
	);
	const holdsOne = values.some((value) => held.includes(value));

	switch (phrase) {
		case 'is':
		case 'isOneOf':
			return holdsOne;
		case 'isNot':
		case 'isNoneOf':
			return !holdsOne;
		case 'has':
		case 'hasAllOf':
			return values.every((value) => held.includes(value));
	}
};

const leafSays = (
	leaf: SqonLeafDescription,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest,
): boolean => {
	if (leaf.pivots.length === 0) {
		return leafWordsSay(leaf, document, itemsUnderTest);
	}

	if (leaf.pivots.some(({ scope }) => scope !== 'same')) {
		throw new Error("A leaf's pivot can only be read on the same item.");
	}

	// "has all of ( x, y ) on the same p item": one item meets the words.
	return itemsUnderTestThrough([...leaf.pivots].reverse(), document, itemsUnderTest).some((each) =>
		leafWordsSay(leaf, document, each),
	);
};

const groupSays = (
	{ children, pivots, words }: SqonGroupDescription,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest,
	descriptionSays: (
		child: SqonDescription,
		document: ModelledDocument,
		itemsUnderTest: ModelledItemsUnderTest,
	) => boolean,
): boolean => {
	// An empty group, as written, matches every document.
	if (children.length === 0 && (words === 'and' || words === 'or' || words === 'not')) {
		return true;
	}

	const childSays = (childItemsUnderTest: ModelledItemsUnderTest) => (child: SqonDescription) =>
		descriptionSays(child, document, childItemsUnderTest);
	const wordsSay = (wordItemsUnderTest: ModelledItemsUnderTest): boolean => {
		switch (words) {
			case 'and':
				return children.every(childSays(wordItemsUnderTest));
			case 'or':
				return children.some(childSays(wordItemsUnderTest));
			case 'noneOf':
				return !children.some(childSays(wordItemsUnderTest));
			case 'notAllOf':
				return !children.every(childSays(wordItemsUnderTest));
			case 'not': {
				const [onlyChild, ...others] = children;
				if (onlyChild === undefined || others.length > 0) {
					throw new Error(`"not" cannot be read over ${children.length} conditions.`);
				}
				return !childSays(wordItemsUnderTest)(onlyChild);
			}
		}
	};

	if (pivots.length === 0) {
		return wordsSay(itemsUnderTest);
	}

	const scopes = new Set(pivots.map(({ scope }) => scope));
	const waysToTest = itemsUnderTestThrough([...pivots].reverse(), document, itemsUnderTest);

	// "( A and B ) on the same p item": one item meets the group.
	if (scopes.size === 1 && scopes.has('same') && (words === 'and' || words === 'or')) {
		return waysToTest.some(wordsSay);
	}

	// "not all of ( A, B ) on the same p item": no one item meets all of them.
	if (scopes.size === 1 && scopes.has('same') && words === 'notAllOf') {
		return !waysToTest.some((each) => children.every(childSays(each)));
	}

	// "none of ( A, B ) on any p item" and "not ( A ) on any p item": whichever item, the words hold on it.
	if (scopes.size === 1 && scopes.has('any') && (words === 'noneOf' || words === 'not')) {
		return waysToTest.every(wordsSay);
	}

	throw new Error(`"${words}" cannot be read on ${[...scopes].join(' and ')} items.`);
};

/**
 * What a description says of a document, reading its words: "is one of" any of the values, "has all of" every
 * value, "is none of" none of them, "none of" no condition, "not all of" not every condition, and so on, with "on
 * the same <path> item" testing the whole group against one item of that path at a time, "on any <path> item"
 * asking it of every item, and ", or with no <path> item" or ", nor with no <path> item" also testing it with no
 * item where the path holds none.
 */
const descriptionSays = (
	description: SqonDescription,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest = new Map(),
): boolean =>
	description.kind === 'leaf'
		? leafSays(description, document, itemsUnderTest)
		: groupSays(description, document, itemsUnderTest, descriptionSays);

const agreesOnEveryDocument = (
	sqon: GeneratedNode,
	documents: readonly ModelledDocument[],
	options: SqonDescriptionOptions,
): void => {
	// Given a SQON and documents, the model's own verdict on each
	// When the SQON is described
	const description = describeSqon(readSqon(sqon), options);

	// Then its words say of each document what the model says
	documents.forEach((document) => {
		assert.equal(descriptionSays(description, document), evaluate(sqon, document));
	});
};

suite('describeSqon (property-based, on meaning)', () => {
	test('says what the SQON means for flat documents, with every flat field known', () => {
		fastCheck.assert(
			fastCheck.property(
				sqonTreeOn(['']),
				fastCheck.array(flatDocument, { maxLength: 6, minLength: 1 }),
				(sqon, documents) => agreesOnEveryDocument(sqon, documents, { isFlatField }),
			),
			{ numRuns: 3000 },
		);
	});

	test('says what the SQON means for nested documents, with every flat field known', () => {
		fastCheck.assert(
			fastCheck.property(
				sqonTreeOn(PATHS),
				fastCheck.array(nestedDocument, { maxLength: 6, minLength: 1 }),
				(sqon, documents) => agreesOnEveryDocument(sqon, documents, { isFlatField }),
			),
			{ numRuns: 5000 },
		);
	});

	test('says what the SQON means for nested documents, with no field known to be flat', () => {
		fastCheck.assert(
			fastCheck.property(
				sqonTreeOn(PATHS),
				fastCheck.array(nestedDocument, { maxLength: 6, minLength: 1 }),
				(sqon, documents) => agreesOnEveryDocument(sqon, documents, {}),
			),
			{ numRuns: 3000 },
		);
	});
});
