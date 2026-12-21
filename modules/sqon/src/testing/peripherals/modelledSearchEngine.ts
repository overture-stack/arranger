import { isSqonOpAlias, SQON_OP_ALIASES } from '#operators/index.js';
import type { SqonScalar, SqonScalarOrArray } from '#schema/index.js';

/** The values one scope of a document holds, by field: one value, or a list for a multi-valued field. */
export type ModelledFieldValues = Readonly<Record<string, SqonScalar | readonly SqonScalar[]>>;

/** One scope of a document: its own field values, and the items of each nested field directly under it. */
export type ModelledScope = Readonly<{
	nested: Readonly<Record<string, readonly ModelledScope[]>>;
	values: ModelledFieldValues;
}>;

/** A whole document: its root scope. */
export type ModelledDocument = ModelledScope;

/** A leaf the model can match, under its canonical operator or an alias. */
export type ModelledLeaf = Readonly<{
	content: Readonly<{ fieldName: string; value: SqonScalarOrArray }>;
	op: string;
	pivot?: string | null;
}>;

/** A group the model can match. */
export type ModelledCombination = Readonly<{
	content: readonly ModelledNode[];
	op: 'and' | 'not' | 'or';
	pivot?: string | null;
}>;

/** A node the model can match. */
export type ModelledNode = ModelledCombination | ModelledLeaf;

/** The item under test where a pivot's path holds none: conditions on the path then read no values. */
export const NO_ITEM = null;

/** The item under test for each enclosing pivot, by pivot path, or `NO_ITEM` where its path holds none. */
export type ModelledItemsUnderTest = ReadonlyMap<string, ModelledScope | typeof NO_ITEM>;

const noItemsUnderTest: ModelledItemsUnderTest = new Map();

const isCombination = (node: ModelledNode): node is ModelledCombination =>
	node.op === 'and' || node.op === 'or' || node.op === 'not';

const canonicalOp = (op: string): string => (isSqonOpAlias(op) ? SQON_OP_ALIASES[op] : op);

const segmentsOf = (path: string): readonly string[] => (path === '' ? [] : path.split('.'));

/** The path of the scopes a dotted field name is read in: every segment but its last, so `''` for the root. */
export const fieldPathOf = (fieldName: string): string => segmentsOf(fieldName).slice(0, -1).join('.');

const fieldKeyOf = (fieldName: string): string => segmentsOf(fieldName).at(-1) ?? fieldName;

// A pivot names a nested field, and `''` and `'.'` name none, so neither is a pivot.
const pivotPathOf = (pivot: string | null | undefined): string | null =>
	pivot === null || pivot === undefined || pivot === '' || pivot === '.' ? null : pivot;

const scopePathOf = (leaf: ModelledLeaf): string => {
	const fieldPath = fieldPathOf(leaf.content.fieldName);
	const pivot = pivotPathOf(leaf.pivot);
	return fieldPath === '' && pivot !== null ? pivot : fieldPath;
};

const isWithin = (path: string, pivot: string): boolean => path === pivot || path.startsWith(`${pivot}.`);

/**
 * The scopes a path reaches in a document: for each segment, the item under test there, none where no item is under
 * test there, or else every item of that name in the scopes reached so far.
 *
 * @param path - A path of nested fields, `''` for the root.
 * @param document - The document.
 * @param itemsUnderTest - The item under test for each enclosing pivot.
 * @returns The scopes, the root alone for `''`.
 */
export const reachableScopes = (
	path: string,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest = noItemsUnderTest,
): readonly ModelledScope[] =>
	segmentsOf(path).reduce<{ prefix: string; scopes: readonly ModelledScope[] }>(
		({ prefix, scopes }, segment) => {
			const reached = prefix === '' ? segment : `${prefix}.${segment}`;
			const itemUnderTest = itemsUnderTest.get(reached);
			return {
				prefix: reached,
				scopes: itemsUnderTest.has(reached)
					? itemUnderTest
						? [itemUnderTest]
						: []
					: scopes.flatMap((scope) => scope.nested[segment] ?? []),
			};
		},
		{ prefix: '', scopes: [document] },
	).scopes;

/**
 * The items a pivot tests in turn: each item its path reaches, or no item alone where it reaches none. A path
 * already under test keeps its item under test.
 *
 * @param pivot - The pivot's path.
 * @param document - The document.
 * @param itemsUnderTest - The item under test for each enclosing pivot.
 * @returns The items, or `[NO_ITEM]`.
 */
export const itemsToTest = (
	pivot: string,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest = noItemsUnderTest,
): readonly (ModelledScope | typeof NO_ITEM)[] => {
	const items = reachableScopes(pivot, document, itemsUnderTest);
	return items.length > 0 ? items : [NO_ITEM];
};

/**
 * The values a field holds in one scope, as a list: none when the scope lacks it.
 *
 * @param scope - The scope.
 * @param fieldName - The field's name; only its last segment is read in the scope.
 * @returns The values.
 */
export const valuesHeld = (scope: ModelledScope, fieldName: string): readonly SqonScalar[] => {
	const held = scope.values[fieldKeyOf(fieldName)];
	return held === undefined ? [] : [held].flat();
};

const holdsOneOf = (held: readonly SqonScalar[], listed: readonly SqonScalar[]): boolean =>
	held.some((value) => listed.includes(value));

const meetsEveryBound = (
	held: readonly SqonScalar[],
	listed: readonly SqonScalar[],
	meets: (value: number, bound: number) => boolean,
): boolean => held.some((value) => listed.every((bound) => meets(Number(value), Number(bound))));

const leafHolds = (leaf: ModelledLeaf, document: ModelledDocument, itemsUnderTest: ModelledItemsUnderTest): boolean => {
	const scopes = reachableScopes(scopePathOf(leaf), document, itemsUnderTest);
	const listed = [leaf.content.value].flat();
	const heldIn = (scope: ModelledScope): readonly SqonScalar[] => valuesHeld(scope, leaf.content.fieldName);
	const op = canonicalOp(leaf.op);

	switch (op) {
		case 'in':
			return scopes.some((scope) => holdsOneOf(heldIn(scope), listed));
		case 'not-in':
			return scopes.some((scope) => !holdsOneOf(heldIn(scope), listed));
		case 'some-not-in':
			// No pivot narrows `some-not-in`: it reads every item of its path, as it does without one
			return !reachableScopes(scopePathOf(leaf), document).some((scope) => holdsOneOf(heldIn(scope), listed));
		case 'all': {
			const pivot = pivotPathOf(leaf.pivot);
			const holdsEvery = (allItemsUnderTest: ModelledItemsUnderTest): boolean => {
				const allScopes = reachableScopes(scopePathOf(leaf), document, allItemsUnderTest);
				return listed.every((value) => allScopes.some((scope) => heldIn(scope).includes(value)));
			};

			return pivot !== null && isWithin(scopePathOf(leaf), pivot)
				? itemsToTest(pivot, document, itemsUnderTest).some((item) =>
						holdsEvery(new Map([...itemsUnderTest, [pivot, item]])),
					)
				: holdsEvery(itemsUnderTest);
		}
		case 'gt':
			return scopes.some((scope) => meetsEveryBound(heldIn(scope), listed, (value, bound) => value > bound));
		case 'gte':
			return scopes.some((scope) => meetsEveryBound(heldIn(scope), listed, (value, bound) => value >= bound));
		case 'lt':
			return scopes.some((scope) => meetsEveryBound(heldIn(scope), listed, (value, bound) => value < bound));
		case 'lte':
			return scopes.some((scope) => meetsEveryBound(heldIn(scope), listed, (value, bound) => value <= bound));
		case 'between': {
			const [low, high] = listed.map(Number);
			return scopes.some((scope) =>
				heldIn(scope).some((value) => Number(value) >= (low ?? NaN) && Number(value) <= (high ?? NaN)),
			);
		}
		default:
			throw new Error(`The modelled search engine does not match ${op}.`);
	}
};

// A condition is on a pivot's path when its field lies within that path, `some-not-in` excepted, as no pivot narrows it
const holdsConditionOnPath = (node: ModelledNode, pivot: string): boolean =>
	isCombination(node)
		? node.content.some((child) => holdsConditionOnPath(child, pivot))
		: canonicalOp(node.op) !== 'some-not-in' && isWithin(scopePathOf(node), pivot);

/**
 * Whether a document matches a SQON, in a model of a search engine, written apart from the package's own code, so a test
 * can judge what a SQON means.
 *
 * Modelled subset: `in`, `not-in`, `some-not-in`, `all`, `gt`, `gte`, `lt`, `lte` and `between`, under their
 * aliases too; `and`, `or` and `not`; and `pivot` on every node. `wildcard` is not modelled, so it throws.
 *
 * A document is a scope holding its own field values and, by name, the items of each nested field directly under
 * it, each item a scope of its own. A leaf reads its field in the scopes its path reaches: the root for a name
 * without a dot, and every item along the path for a dotted one, so `p.q.a` reads `a` in each `q` item of each `p`
 * item. A field named without a path is read in its leaf's own pivot's scope when the leaf has one, which lets the
 * reducer's model place a field such as `a` in a nested scope by pivot alone. `''` and `'.'` are no pivot, since a
 * pivot names a nested field.
 *
 * On several scopes, a leaf holds as SQON defines its operator: `in`, the ranges and `between` when one scope meets
 * them; `not-in` when one scope holds none of its values, so on a nested field "at least one item's value is outside
 * the list"; `some-not-in` when no scope holds one of its values; and `all` when each value is held by some scope.
 * On no scope, such as under a pivot testing no item, `in`, `not-in`, `all`, the ranges and `between` are unmet.
 * A leaf's own pivot changes only an `all`, whose values are each a condition: over a field within the pivot's path,
 * the item under test has to hold every value.
 *
 * A pivoted group is tested one item of its path at a time, or with no item where its path holds none, and its
 * conditions on the path, at any depth under the group, must be met by that same item; a condition off the path
 * reads the document as a whole. No pivot narrows `some-not-in`, which reads every item of its path and counts as off
 * the path. A pivoted `and` matches when, for one item under test, every node holds; a pivoted `or` when, for one,
 * any node holds; a pivoted `not` when no one item under test meets all of its nodes holding a condition on the path,
 * and none of its other nodes holds. A pivot on a path inside one under test ranges over the items of its path inside
 * the item under test; a pivot tests its own path only, and a path already under test keeps its item. An empty group matches every
 * document, whatever its operator or pivot.
 *
 * @param node - The SQON, or a node of it.
 * @param document - The document.
 * @param itemsUnderTest - The item under test for each enclosing pivot; none at the root.
 * @returns Whether the document matches.
 * @throws {Error} for an operator outside the modelled subset, such as `wildcard`.
 */
export const evaluate = (
	node: ModelledNode,
	document: ModelledDocument,
	itemsUnderTest: ModelledItemsUnderTest = noItemsUnderTest,
): boolean => {
	if (!isCombination(node)) {
		return leafHolds(node, document, itemsUnderTest);
	}

	if (node.content.length === 0) {
		return true;
	}

	const pivot = pivotPathOf(node.pivot);

	if (pivot !== null) {
		const items = itemsToTest(pivot, document, itemsUnderTest);
		const holdsForItem =
			(item: ModelledScope | typeof NO_ITEM) =>
			(child: ModelledNode): boolean =>
				evaluate(child, document, new Map([...itemsUnderTest, [pivot, item]]));

		if (node.op === 'and') {
			return items.some((item) => node.content.every(holdsForItem(item)));
		}

		if (node.op === 'or') {
			return items.some((item) => node.content.some(holdsForItem(item)));
		}

		const onPath = node.content.filter((child) => holdsConditionOnPath(child, pivot));
		const offPath = node.content.filter((child) => !holdsConditionOnPath(child, pivot));
		const oneItemMeetsAll = onPath.length > 0 && items.some((item) => onPath.every(holdsForItem(item)));

		return !oneItemMeetsAll && !offPath.some((child) => evaluate(child, document, itemsUnderTest));
	}

	if (node.op === 'or') {
		return node.content.some((child) => evaluate(child, document, itemsUnderTest));
	}

	return node.op === 'not'
		? node.content.every((child) => !evaluate(child, document, itemsUnderTest))
		: node.content.every((child) => evaluate(child, document, itemsUnderTest));
};
