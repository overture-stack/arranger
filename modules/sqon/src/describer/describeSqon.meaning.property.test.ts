import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { readSqon } from '#reader/index.js';
import type { SqonScalar } from '#schema/index.js';
import { evaluate, fieldPathOf, reachableScopes, valuesHeld } from '#testing/peripherals/modelledSearchEngine.js';
import type {
	ModelledBindings,
	ModelledDocument,
	ModelledFieldValues,
	ModelledScope,
} from '#testing/peripherals/modelledSearchEngine.js';

import { describeSqon } from './describeSqon.js';
import type { SqonDescription, SqonDescriptionOptions, SqonGroupDescription, SqonLeafDescription } from './types.js';

/**
 * Whether a description's words, read as a person would read them, say a document matches the SQON described, and
 * whether that agrees with the modelled search engine matching the SQON itself.
 *
 * Generated SQONs hold `in`, `not-in`, `some-not-in`, `all`, the ranges and `between`, under their aliases too, on
 * root fields (`a`, `b`, and `m` holding a list) and on the same fields of nested items (`p.*` and, nested in each
 * `p` item, `p.q.*`), under `and`, `or` and `not` with zero to three children. A list of values may be empty. Each
 * group's pivot is absent, `null`, `''`, `'.'`, `p` or `p.q`, whether or not it holds a condition on that path, and
 * so is each leaf's on a nested field. A leaf on a root field has no pivot naming a path: the model reads a field
 * named without a path in its leaf's pivot's scope, for the reducer's suite, where the router leaves that pivot
 * unread. Documents hold zero to two `p` items, each holding zero to two `q` items.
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

// A `not` of one group is drawn on its own as well, so the groups a `not` unwraps, and their pivots, come up often.
const sqonTreeOn = (paths: readonly string[]): fastCheck.Arbitrary<GeneratedNode> =>
	fastCheck.letrec<{ group: GeneratedGroup; node: GeneratedNode; notOfOneGroup: GeneratedGroup }>((tie) => {
		const pivot = fastCheck.constantFrom(...paths.filter((path) => path !== ''), null, '', '.');
		return {
			group: fastCheck.record(
				{
					content: fastCheck.array(tie('node'), { maxLength: 3 }),
					op: fastCheck.constantFrom('and', 'not', 'or'),
					pivot,
				},
				{ requiredKeys: ['content', 'op'] },
			),
			node: fastCheck.oneof(
				{ depthSize: 'small', withCrossShrink: true },
				leafOn(paths),
				tie('group'),
				tie('notOfOneGroup'),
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

/** Every binding of the paths, outermost first, through the items each reaches. */
const bindingsThrough = (
	[path, ...innerPaths]: readonly string[],
	document: ModelledDocument,
	bindings: ModelledBindings,
): readonly ModelledBindings[] =>
	path === undefined
		? [bindings]
		: reachableScopes(path, document, bindings).flatMap((item) =>
				bindingsThrough(innerPaths, document, new Map([...bindings, [path, item]])),
			);

const leafWordsSay = (
	{ fieldNames, phrase, values, writtenOp }: SqonLeafDescription,
	document: ModelledDocument,
	bindings: ModelledBindings,
): boolean => {
	const [fieldName, ...otherFieldNames] = fieldNames;

	if (fieldName === undefined || otherFieldNames.length > 0) {
		throw new Error('A leaf on several fields is a wildcard, which the model cannot read.');
	}

	// "As written" says no more than the operator itself, so it means what the operator means.
	if (phrase === 'asWritten') {
		return evaluate({ content: { fieldName, value: [...values] }, op: writtenOp }, document, bindings);
	}

	const isOne = phrase === 'is' || phrase === 'isNot' || phrase === 'has';

	if (isOne !== (values.length === 1)) {
		throw new Error(`"${phrase}" cannot be read with ${values.length} value(s).`);
	}

	// The words speak of the field's values wherever its path reaches, pooled: "the donors' tags have all of".
	const held = reachableScopes(fieldPathOf(fieldName), document, bindings).flatMap((scope) =>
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

const leafSays = (leaf: SqonLeafDescription, document: ModelledDocument, bindings: ModelledBindings): boolean => {
	if (leaf.pivots.length === 0) {
		return leafWordsSay(leaf, document, bindings);
	}

	if (leaf.pivots.some(({ scope }) => scope !== 'same')) {
		throw new Error("A leaf's pivot can only be read on the same item.");
	}

	// "has all of ( x, y ) on the same p item": one item meets the words.
	const outermostFirst = leaf.pivots.map(({ path }) => path).reverse();
	return bindingsThrough(outermostFirst, document, bindings).some((each) => leafWordsSay(leaf, document, each));
};

const groupSays = (
	{ children, pivots, words }: SqonGroupDescription,
	document: ModelledDocument,
	bindings: ModelledBindings,
	descriptionSays: (child: SqonDescription, document: ModelledDocument, bindings: ModelledBindings) => boolean,
): boolean => {
	// An empty group, as written, matches every document.
	if (children.length === 0 && (words === 'and' || words === 'or' || words === 'not')) {
		return true;
	}

	const childSays = (childBindings: ModelledBindings) => (child: SqonDescription) =>
		descriptionSays(child, document, childBindings);
	const wordsSay = (wordBindings: ModelledBindings): boolean => {
		switch (words) {
			case 'and':
				return children.every(childSays(wordBindings));
			case 'or':
				return children.some(childSays(wordBindings));
			case 'noneOf':
				return !children.some(childSays(wordBindings));
			case 'notAllOf':
				return !children.every(childSays(wordBindings));
			case 'not': {
				const [onlyChild, ...others] = children;
				if (onlyChild === undefined || others.length > 0) {
					throw new Error(`"not" cannot be read over ${children.length} conditions.`);
				}
				return !childSays(wordBindings)(onlyChild);
			}
		}
	};

	if (pivots.length === 0) {
		return wordsSay(bindings);
	}

	const scopes = new Set(pivots.map(({ scope }) => scope));
	const outermostFirst = pivots.map(({ path }) => path).reverse();
	const itemBindings = bindingsThrough(outermostFirst, document, bindings);

	// "( A and B ) on the same p item": one item meets the group.
	if (scopes.size === 1 && scopes.has('same') && (words === 'and' || words === 'or')) {
		return itemBindings.some(wordsSay);
	}

	// "not all of ( A, B ) on the same p item": no one item meets all of them.
	if (scopes.size === 1 && scopes.has('same') && words === 'notAllOf') {
		return !itemBindings.some((each) => children.every(childSays(each)));
	}

	// "none of ( A, B ) on any p item" and "not ( A ) on any p item": whichever item, the words hold on it.
	if (scopes.size === 1 && scopes.has('any') && (words === 'noneOf' || words === 'not')) {
		return itemBindings.every(wordsSay);
	}

	throw new Error(`"${words}" cannot be read on ${[...scopes].join(' and ')} items.`);
};

/**
 * What a description says of a document, reading its words: "is one of" any of the values, "has all of" every
 * value, "is none of" none of them, "none of" no condition, "not all of" not every condition, and so on, with "on
 * the same <path> item" binding one item of that path for the whole group, and "on any <path> item" asking it of
 * every item.
 */
const descriptionSays = (
	description: SqonDescription,
	document: ModelledDocument,
	bindings: ModelledBindings = new Map(),
): boolean =>
	description.kind === 'leaf'
		? leafSays(description, document, bindings)
		: groupSays(description, document, bindings, descriptionSays);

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
