import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { SqonBuilder } from '#builder/index.js';
import { reduceSqon } from '#builder/reduce.js';
import { isGroupNode } from '#builder/utils.js';
import type { SqonNode } from '#schema/index.js';
import { evaluate } from '#testing/peripherals/modelledSearchEngine.js';
import type { ModelledDocument, ModelledFieldValues } from '#testing/peripherals/modelledSearchEngine.js';

/**
 * Generated SQONs hold `in`, `not-in`, `gt`, `gte`, `lt`, `lte`, `between`, `all` and `some-not-in`, under
 * `and`, `or` and `not`, with `pivot` on every node. A combinator may be empty, under any kind of parent. They are
 * matched by the modelled search engine in `#testing/peripherals/modelledSearchEngine.js`.
 *
 * `all`/`some-not-in` use a dedicated multi-valued field pool (`m`/`n`). A leaf's own pivot places its field in that
 * pivot's scope, so same field, same op, different pivot must never merge. Each pivot has one item here, so a
 * pivoted group's scoping is scored, while correlation across several items of one path is scored by the suite
 * on documents holding several items per nested path, at the end of this file.
 */

type ModeledLeaf =
	| { op: 'in' | 'not-in'; content: { fieldName: string; value: string[] }; pivot?: string }
	| { op: 'gt' | 'gte' | 'lt' | 'lte'; content: { fieldName: string; value: number }; pivot?: string }
	| { op: 'between'; content: { fieldName: string; value: [number, number] }; pivot?: string }
	| { op: 'all' | 'some-not-in'; content: { fieldName: string; value: string[] }; pivot?: string };

type ModeledCombination = { op: 'and' | 'or' | 'not'; content: ModeledNode[]; pivot?: string };
type ModeledNode = ModeledLeaf | ModeledCombination;

const FIELDS = ['a', 'b'];
const MULTI_FIELDS = ['m', 'n'];
const PIVOTS = ['p1', 'p2'];
const VALUES = ['1', '2', '3'];

const fieldName = fastCheck.constantFrom(...FIELDS);
const multiFieldName = fastCheck.constantFrom(...MULTI_FIELDS);
const scalarValue = fastCheck.constantFrom(...VALUES);
const rangeValue = fastCheck.integer({ min: 0, max: 4 });
const pivot = fastCheck.option(fastCheck.constantFrom(...PIVOTS), { nil: undefined });

const membershipLeaf = fastCheck.record({
	op: fastCheck.constantFrom('in', 'not-in'),
	content: fastCheck.record({ fieldName, value: fastCheck.array(scalarValue, { maxLength: 2 }) }),
	pivot,
});

const rangeLeaf = fastCheck.record({
	op: fastCheck.constantFrom('gt', 'gte', 'lt', 'lte'),
	content: fastCheck.record({ fieldName, value: rangeValue }),
	pivot,
});

const betweenLeaf = fastCheck.record({
	op: fastCheck.constant('between'),
	content: fastCheck.record({
		fieldName,
		value: fastCheck.tuple(rangeValue, rangeValue).map(([x, y]): [number, number] => (x <= y ? [x, y] : [y, x])),
	}),
	pivot,
});

const multiValueLeaf = fastCheck.record({
	op: fastCheck.constantFrom('all', 'some-not-in'),
	content: fastCheck.record({
		fieldName: multiFieldName,
		value: fastCheck.array(scalarValue, { minLength: 1, maxLength: 2 }),
	}),
	pivot,
});

const leaf: fastCheck.Arbitrary<ModeledLeaf> = fastCheck.oneof(membershipLeaf, rangeLeaf, betweenLeaf, multiValueLeaf);

const sqonTreeOf = (minimumChildren: number): fastCheck.Arbitrary<ModeledNode> =>
	fastCheck.letrec<{
		node: ModeledNode;
		combination: ModeledCombination;
	}>((tie) => ({
		node: fastCheck.oneof({ depthSize: 'small', withCrossShrink: true }, leaf, tie('combination')),
		combination: fastCheck.record({
			op: fastCheck.constantFrom('and', 'or', 'not'),
			content: fastCheck.array(tie('node'), { minLength: minimumChildren, maxLength: 3 }),
			pivot,
		}),
	})).node;

/** Trees that may hold an empty group anywhere, under every kind of parent. */
const sqonTree = sqonTreeOf(0);

/** Trees holding no empty group, the shape every caller that never adds one passes the builder. */
const sqonTreeWithoutEmptyGroups = sqonTreeOf(1);

const fieldValues: fastCheck.Arbitrary<ModelledFieldValues> = fastCheck.record({
	a: fastCheck.oneof(scalarValue, rangeValue),
	b: fastCheck.oneof(scalarValue, rangeValue),
	m: fastCheck.array(scalarValue, { maxLength: 3 }),
	n: fastCheck.array(scalarValue, { maxLength: 3 }),
});

/** Root field values plus one item per pivot; every tree in a run shares the same document set. */
const document: fastCheck.Arbitrary<ModelledDocument> = fastCheck
	.tuple(fieldValues, fieldValues, fieldValues)
	.map(([root, p1, p2]) => ({
		nested: { p1: [{ nested: {}, values: p1 }], p2: [{ nested: {}, values: p2 }] },
		values: root,
	}));

/**
 * Two same-field range bounds, modelled the way the search engine compares them: `level` is a
 * numeric field, which reads a quoted number as that number, and `day` is a date field holding
 * YYYY-MM-DD days. Bounds on `level` mix numbers with quoted numbers, since the reducer sees only
 * the value and never the field's type.
 */
type RangeOp = 'gt' | 'gte' | 'lt' | 'lte';
type RangeFieldName = 'day' | 'level';
type RangeLeaf = { op: RangeOp; content: { fieldName: RangeFieldName; value: number | string } };
type RangeCombination = { op: 'and' | 'or'; content: RangeNode[] };
type RangeNode = RangeLeaf | RangeCombination;
type RangeDocument = Record<RangeFieldName, number | string>;

const RANGE_OPS: RangeOp[] = ['gt', 'gte', 'lt', 'lte'];

const levelValue = fastCheck.integer({ min: -12, max: 20 });
const calendarDay = fastCheck
	.date({ max: new Date('2020-01-10T00:00:00Z'), min: new Date('2019-12-25T00:00:00Z'), noInvalidDate: true })
	.map((date) => date.toISOString().slice(0, 10));

const sameFieldRangePair: fastCheck.Arbitrary<RangeNode> = fastCheck
	.record({
		combination: fastCheck.constantFrom('and' as const, 'or' as const),
		fieldName: fastCheck.constantFrom<RangeFieldName>('day', 'level'),
		op: fastCheck.constantFrom(...RANGE_OPS),
	})
	.chain(({ combination, fieldName, op }) => {
		const bound = fieldName === 'level' ? fastCheck.oneof(levelValue, levelValue.map(String)) : calendarDay;
		return fastCheck.tuple(bound, bound).map(
			([first, second]): RangeNode => ({
				op: combination,
				content: [
					{ op, content: { fieldName, value: first } },
					{ op, content: { fieldName, value: second } },
				],
			}),
		);
	});

const rangeDocument: fastCheck.Arbitrary<RangeDocument> = fastCheck.record({ day: calendarDay, level: levelValue });

const compareToBound = (fieldName: RangeFieldName, fieldValue: number | string, bound: number | string): number => {
	if (fieldName === 'level') {
		return Number(fieldValue) - Number(bound);
	}
	return fieldValue < bound ? -1 : fieldValue > bound ? 1 : 0;
};

const isRangeCombination = (node: RangeNode): node is RangeCombination => node.op === 'and' || node.op === 'or';

const evaluateRange = (node: RangeNode, doc: RangeDocument): boolean => {
	if (isRangeCombination(node)) {
		return node.op === 'and'
			? node.content.every((child) => evaluateRange(child, doc))
			: node.content.some((child) => evaluateRange(child, doc));
	}

	const { fieldName, value } = node.content;
	const difference = compareToBound(fieldName, doc[fieldName], value);
	if (node.op === 'gt') {
		return difference > 0;
	}
	if (node.op === 'gte') {
		return difference >= 0;
	}
	if (node.op === 'lt') {
		return difference < 0;
	}
	return difference <= 0; // lte
};

type BuilderStep = { content: ModeledNode[]; method: 'and' | 'not' | 'or' };

const builderStep: fastCheck.Arbitrary<BuilderStep> = fastCheck.record({
	content: fastCheck.array(sqonTreeWithoutEmptyGroups, { maxLength: 2, minLength: 1 }),
	method: fastCheck.constantFrom<BuilderStep['method']>('and', 'not', 'or'),
});

/**
 * One builder step, composed with no empty start: the first step's content stands alone, and a later
 * step joins the current value the way the builder's own combine does. `not` adds a negated group
 * under `and`, as the builder's `not` method does.
 */
const combineFromNothing = (current: SqonNode | undefined, { content, method }: BuilderStep): SqonNode => {
	const op = method === 'not' ? 'and' : method;
	const items = (method === 'not' ? [{ op: 'not', content }] : content) as unknown as SqonNode[];

	if (current === undefined) {
		return { op, content: items };
	}
	if (isGroupNode(current) && current.op === op && current.pivot === undefined) {
		return { op, content: [...current.content, ...items] };
	}
	return { op, content: [current, ...items] };
};

suite('reduceSqon (property-based)', () => {
	test('merging two same-field range bounds never changes which documents match', () => {
		fastCheck.assert(
			fastCheck.property(
				sameFieldRangePair,
				fastCheck.array(rangeDocument, { minLength: 1, maxLength: 8 }),
				(pair, docs) => {
					const reduced = reduceSqon(pair as unknown as SqonNode) as unknown as RangeNode;
					for (const doc of docs) {
						assert.equal(evaluateRange(reduced, doc), evaluateRange(pair, doc));
					}
				},
			),
			{ numRuns: 1000 },
		);
	});

	test('is idempotent: a second pass changes nothing a first pass already reduced', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, (tree) => {
				const once = reduceSqon(tree as unknown as SqonNode);
				const twice = reduceSqon(once);
				assert.deepEqual(twice, once);
			}),
		);
	});

	test('preserves meaning: reducing a SQON never changes which documents it matches', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, fastCheck.array(document, { minLength: 1, maxLength: 8 }), (tree, docs) => {
				const reduced = reduceSqon(tree as unknown as SqonNode) as unknown as ModeledNode;
				for (const doc of docs) {
					assert.equal(evaluate(reduced, doc), evaluate(tree, doc));
				}
			}),
			{ numRuns: 5000 },
		);
	});

	test('the builder empty start is invisible: a chain that never adds an empty group builds what the same chain builds from nothing', () => {
		fastCheck.assert(
			fastCheck.property(fastCheck.array(builderStep, { maxLength: 4, minLength: 1 }), (steps) => {
				const built = steps.reduce(
					(builder, { content, method }) => builder[method](content as unknown as SqonNode[]),
					SqonBuilder.empty(),
				);
				const fromNothing = steps.reduce<SqonNode | undefined>(
					(current, step) => reduceSqon(combineFromNothing(current, step)),
					undefined,
				);

				assert.deepEqual(built.toValue(), fromNothing);
			}),
			{ numRuns: 2000 },
		);
	});
});

/**
 * Documents holding several items per nested path, so a test can tell "one item meets every condition" from "each
 * condition is met by some item". Fields are named by dotted path, as the GraphQL router reads them: `a` at the
 * root, `p.x` and the multi-valued `p.m` on each item of the nested path `p`, and `p.q.y` on each item of `p.q`,
 * nested in turn under each `p` item. Only leaves on a nested field carry a pivot, `p` or `p.q`, which may or may
 * not lie over the leaf's field; groups carry either pivot anywhere.
 */
type ItemListLeaf = {
	content: { fieldName: string; value: string[] };
	op: 'in' | 'not-in' | 'some-not-in';
	pivot?: string;
};
type ItemAllLeaf = { content: { fieldName: string; value: string[] }; op: 'all'; pivot?: string };
type ItemRangeLeaf = { content: { fieldName: string; value: number }; op: 'gt' | 'gte' | 'lt' | 'lte'; pivot?: string };
type ItemBetweenLeaf = { content: { fieldName: string; value: [number, number] }; op: 'between'; pivot?: string };
type ItemLeaf = ItemAllLeaf | ItemBetweenLeaf | ItemListLeaf | ItemRangeLeaf;
type ItemCombination = { content: ItemNode[]; op: 'and' | 'not' | 'or'; pivot?: string };
type ItemNode = ItemCombination | ItemLeaf;

const ITEM_VALUES = ['1', '2', '3'];
const NESTED_FIELD_NAMES = ['p.x', 'p.m', 'p.q.y'];
const NESTED_PATHS = ['p', 'p.q'];

const itemValue = fastCheck.constantFrom(...ITEM_VALUES);
const itemValues = fastCheck.array(itemValue, { maxLength: 2 });
const itemPivot = fastCheck.option(fastCheck.constantFrom(...NESTED_PATHS), { nil: undefined });

/** A field name and the pivot its leaf may carry: none on the root field, either nested path on a nested one. */
const placedField = fastCheck.oneof(
	fastCheck.record({ fieldName: fastCheck.constant('a'), pivot: fastCheck.constant(undefined) }),
	fastCheck.record({ fieldName: fastCheck.constantFrom(...NESTED_FIELD_NAMES), pivot: itemPivot }),
);

const itemListLeaf: fastCheck.Arbitrary<ItemLeaf> = fastCheck
	.tuple(placedField, fastCheck.constantFrom('in' as const, 'not-in' as const, 'some-not-in' as const), itemValues)
	.map(([{ fieldName, pivot: leafPivot }, op, value]) => ({ content: { fieldName, value }, op, pivot: leafPivot }));

const itemAllLeaf: fastCheck.Arbitrary<ItemLeaf> = fastCheck
	.tuple(placedField, fastCheck.array(itemValue, { maxLength: 2, minLength: 1 }))
	.map(([{ fieldName, pivot: leafPivot }, value]) => ({
		content: { fieldName, value },
		op: 'all',
		pivot: leafPivot,
	}));

const itemRangeLeaf: fastCheck.Arbitrary<ItemLeaf> = fastCheck
	.tuple(
		placedField,
		fastCheck.constantFrom('gt' as const, 'gte' as const, 'lt' as const, 'lte' as const),
		fastCheck.integer({ max: 4, min: 0 }),
	)
	.map(([{ fieldName, pivot: leafPivot }, op, value]) => ({ content: { fieldName, value }, op, pivot: leafPivot }));

const itemBetweenLeaf: fastCheck.Arbitrary<ItemLeaf> = fastCheck
	.tuple(placedField, fastCheck.integer({ max: 4, min: 0 }), fastCheck.integer({ max: 4, min: 0 }))
	.map(([{ fieldName, pivot: leafPivot }, low, high]) => ({
		content: { fieldName, value: low <= high ? [low, high] : [high, low] },
		op: 'between',
		pivot: leafPivot,
	}));

const itemLeaf = fastCheck.oneof(itemListLeaf, itemAllLeaf, itemRangeLeaf, itemBetweenLeaf);

const itemTree: fastCheck.Arbitrary<ItemNode> = fastCheck.letrec<{ combination: ItemCombination; node: ItemNode }>(
	(tie) => ({
		combination: fastCheck.record({
			content: fastCheck.array(tie('node'), { maxLength: 4 }),
			op: fastCheck.constantFrom('and' as const, 'not' as const, 'or' as const),
			pivot: itemPivot,
		}),
		node: fastCheck.oneof({ depthSize: 'small', withCrossShrink: true }, itemLeaf, tie('combination')),
	}),
).node;

const qItem: fastCheck.Arbitrary<ModelledDocument> = itemValue.map((y) => ({ nested: {}, values: { y } }));

const pItem: fastCheck.Arbitrary<ModelledDocument> = fastCheck
	.record({
		m: fastCheck.array(itemValue, { maxLength: 3 }),
		q: fastCheck.array(qItem, { maxLength: 3 }),
		x: fastCheck.option(itemValue, { nil: undefined }),
	})
	.map(({ m, q, x }): ModelledDocument => ({ nested: { q }, values: x === undefined ? { m } : { m, x } }));

/** A document whose nested path `p` holds up to four items, and each of those up to three `p.q` items. */
const multiItemDocument: fastCheck.Arbitrary<ModelledDocument> = fastCheck
	.record({ a: itemValue, p: fastCheck.array(pItem, { maxLength: 4 }) })
	.map(({ a, p }) => ({ nested: { p }, values: { a } }));

/** Two same-op leaves on one nested field under `and`, beside up to two other nodes, in either order. */
const sameFieldPairUnderAnd = (pair: fastCheck.Arbitrary<[ItemLeaf, ItemLeaf]>): fastCheck.Arbitrary<ItemCombination> =>
	fastCheck
		.tuple(pair, fastCheck.array(itemTree, { maxLength: 2 }), fastCheck.boolean())
		.map(([[first, second], others, isSwapped]) => ({
			content: isSwapped ? [second, ...others, first] : [first, ...others, second],
			op: 'and',
		}));

const assertReductionKeepsMeaning = (tree: ItemNode, documents: readonly ModelledDocument[]): void => {
	const reduced = reduceSqon(tree);

	for (const document of documents) {
		assert.equal(evaluate(reduced as ItemNode, document), evaluate(tree, document));
	}
};

suite('reduceSqon on documents holding several items per nested path (property-based)', () => {
	test('preserves meaning: reducing a SQON never changes which documents it matches', () => {
		fastCheck.assert(
			fastCheck.property(
				itemTree,
				fastCheck.array(multiItemDocument, { maxLength: 8, minLength: 1 }),
				(tree, documents) => {
					// Given a SQON and documents holding several items per nested path
					// When the SQON is reduced
					// Then every document matches the reduced SQON exactly when it matches the original
					assertReductionKeepsMeaning(tree, documents);
				},
			),
			{ numRuns: 5000 },
		);
	});

	test('keeps the meaning of two not-in filters on one nested field under and', () => {
		const notInPair = fastCheck
			.tuple(fastCheck.constantFrom(...NESTED_FIELD_NAMES), itemPivot, itemValues, itemValues)
			.map(([fieldName, leafPivot, first, second]): [ItemLeaf, ItemLeaf] => [
				{ content: { fieldName, value: first }, op: 'not-in', pivot: leafPivot },
				{ content: { fieldName, value: second }, op: 'not-in', pivot: leafPivot },
			]);

		fastCheck.assert(
			fastCheck.property(
				sameFieldPairUnderAnd(notInPair),
				fastCheck.array(multiItemDocument, { maxLength: 8, minLength: 1 }),
				(tree, documents) => {
					// Given two not-in filters on one nested field, under one and
					// When the SQON is reduced
					// Then every document matches the reduced SQON exactly when it matches the original
					assertReductionKeepsMeaning(tree, documents);
				},
			),
			{ numRuns: 2000 },
		);
	});

	test('keeps the meaning of two all filters on one nested field under and, each with a pivot over its field', () => {
		const scopedAllPair = fastCheck
			.constantFrom<[string, string]>(['p.m', 'p'], ['p.q.y', 'p'], ['p.q.y', 'p.q'])
			.chain(([fieldName, leafPivot]) =>
				fastCheck
					.tuple(
						fastCheck.array(itemValue, { maxLength: 2, minLength: 1 }),
						fastCheck.array(itemValue, { maxLength: 2, minLength: 1 }),
					)
					.map(([first, second]): [ItemLeaf, ItemLeaf] => [
						{ content: { fieldName, value: first }, op: 'all', pivot: leafPivot },
						{ content: { fieldName, value: second }, op: 'all', pivot: leafPivot },
					]),
			);

		fastCheck.assert(
			fastCheck.property(
				sameFieldPairUnderAnd(scopedAllPair),
				fastCheck.array(multiItemDocument, { maxLength: 8, minLength: 1 }),
				(tree, documents) => {
					// Given two all filters on one nested field, under one and, each pivoted over that field
					// When the SQON is reduced
					// Then every document matches the reduced SQON exactly when it matches the original
					assertReductionKeepsMeaning(tree, documents);
				},
			),
			{ numRuns: 2000 },
		);
	});
});
