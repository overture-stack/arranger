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

/** The nested items enclosing pivoted groups have fixed, by pivot path. */
export type ModelledBindings = ReadonlyMap<string, ModelledScope>;

const noBindings: ModelledBindings = new Map();

const isCombination = (node: ModelledNode): node is ModelledCombination =>
	node.op === 'and' || node.op === 'or' || node.op === 'not';

const canonicalOp = (op: string): string => (isSqonOpAlias(op) ? SQON_OP_ALIASES[op] : op);

const segmentsOf = (path: string): readonly string[] => (path === '' ? [] : path.split('.'));

/** The path of the scopes a dotted field name is read in: every segment but its last, so `''` for the root. */
export const fieldPathOf = (fieldName: string): string => segmentsOf(fieldName).slice(0, -1).join('.');

const fieldKeyOf = (fieldName: string): string => segmentsOf(fieldName).at(-1) ?? fieldName;

// As the router reads them, `''` and `'.'` name no nested field, so they are no pivot.
const pivotPathOf = (pivot: string | null | undefined): string | null =>
	pivot === null || pivot === undefined || pivot === '' || pivot === '.' ? null : pivot;

const scopePathOf = (leaf: ModelledLeaf): string => {
	const fieldPath = fieldPathOf(leaf.content.fieldName);
	const pivot = pivotPathOf(leaf.pivot);
	return fieldPath === '' && pivot !== null ? pivot : fieldPath;
};

const isWithin = (path: string, pivot: string): boolean => path === pivot || path.startsWith(`${pivot}.`);

/**
 * The scopes a path reaches in a document: for each segment, the item bound to it, or else every item of that name in
 * the scopes reached so far.
 *
 * @param path - A path of nested fields, `''` for the root.
 * @param document - The document.
 * @param bindings - The items enclosing pivoted groups have fixed.
 * @returns The scopes, the root alone for `''`.
 */
export const reachableScopes = (
	path: string,
	document: ModelledDocument,
	bindings: ModelledBindings = noBindings,
): readonly ModelledScope[] =>
	segmentsOf(path).reduce<{ prefix: string; scopes: readonly ModelledScope[] }>(
		({ prefix, scopes }, segment) => {
			const reached = prefix === '' ? segment : `${prefix}.${segment}`;
			const bound = bindings.get(reached);
			return {
				prefix: reached,
				scopes: bound ? [bound] : scopes.flatMap((scope) => scope.nested[segment] ?? []),
			};
		},
		{ prefix: '', scopes: [document] },
	).scopes;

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

const leafHolds = (leaf: ModelledLeaf, document: ModelledDocument, bindings: ModelledBindings): boolean => {
	const scopes = reachableScopes(scopePathOf(leaf), document, bindings);
	const listed = [leaf.content.value].flat();
	const heldIn = (scope: ModelledScope): readonly SqonScalar[] => valuesHeld(scope, leaf.content.fieldName);
	const op = canonicalOp(leaf.op);

	switch (op) {
		case 'in':
			return scopes.some((scope) => holdsOneOf(heldIn(scope), listed));
		case 'not-in':
			return scopes.some((scope) => !holdsOneOf(heldIn(scope), listed));
		case 'some-not-in':
			return !scopes.some((scope) => holdsOneOf(heldIn(scope), listed));
		case 'all': {
			const pivot = pivotPathOf(leaf.pivot);
			const holdsEvery = (allBindings: ModelledBindings): boolean => {
				const allScopes = reachableScopes(scopePathOf(leaf), document, allBindings);
				return listed.every((value) => allScopes.some((scope) => heldIn(scope).includes(value)));
			};

			return pivot !== null && isWithin(scopePathOf(leaf), pivot)
				? reachableScopes(pivot, document, bindings).some((item) =>
						holdsEvery(new Map([...bindings, [pivot, item]])),
					)
				: holdsEvery(bindings);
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

const scopesWithin = (node: ModelledNode, pivot: string): boolean =>
	isCombination(node) ? node.content.some((child) => scopesWithin(child, pivot)) : isWithin(scopePathOf(node), pivot);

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
 * reducer's model place a field such as `a` in a nested scope by pivot alone. `''` and `'.'` are no pivot, as the
 * router reads them.
 *
 * On several scopes, a leaf holds as the engine compiles it: `in`, the ranges and `between` when one scope meets
 * them; `not-in` when one scope holds none of its values, so on a nested field "at least one item's value is outside
 * the list"; `some-not-in` when no scope holds one of its values; and `all` when each value is held by some scope.
 * A leaf's own pivot changes only an `all`, as the router compiles it: over a field within the pivot's path, one
 * item of that path has to hold every value.
 *
 * A group with a pivot follows the SQON schema's account of pivots. Its conditions on fields within the pivot's
 * path are tested against one item at a time: a pivoted `and` or `or` matches when one item satisfies it, and a
 * pivoted `not` matches when no item meets all of its conditions. A group whose pivot is already bound by an
 * enclosing group keeps that item. A pivot over no condition on its path has no effect, and an empty group matches
 * every document, whatever its operator or pivot.
 *
 * @param node - The SQON, or a node of it.
 * @param document - The document.
 * @param bindings - The items enclosing pivoted groups have fixed; none at the root.
 * @returns Whether the document matches.
 * @throws {Error} for an operator outside the modelled subset, such as `wildcard`.
 */
export const evaluate = (
	node: ModelledNode,
	document: ModelledDocument,
	bindings: ModelledBindings = noBindings,
): boolean => {
	if (!isCombination(node)) {
		return leafHolds(node, document, bindings);
	}

	if (node.content.length === 0) {
		return true;
	}

	const holdsWith = (itemBindings: ModelledBindings): boolean =>
		node.op === 'or'
			? node.content.some((child) => evaluate(child, document, itemBindings))
			: node.content.every((child) => evaluate(child, document, itemBindings));
	const pivot = pivotPathOf(node.pivot);

	if (pivot !== null && scopesWithin(node, pivot)) {
		const someItemHolds = reachableScopes(pivot, document, bindings).some((item) =>
			holdsWith(new Map([...bindings, [pivot, item]])),
		);
		return node.op === 'not' ? !someItemHolds : someItemHolds;
	}

	return node.op === 'not'
		? node.content.every((child) => !evaluate(child, document, bindings))
		: holdsWith(bindings);
};
