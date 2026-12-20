import type { SqonFieldFilter, SqonScalar, SqonScalarOrArray } from '#builder/utils.js';
import { asArray, isFieldFilter, isGroupNode } from '#builder/utils.js';
import type { SqonCombination, SqonNode } from '#schema/index.js';

/**
 * Ops merged by unioning their value arrays, under `or` only.
 *
 * `in`: OR(in:['A'], in:['B']) ≡ in:['A','B'], both meaning "matches any of these values", so union
 * is correct. Under `and`, the correct merge is the values' *intersection*, not their union, which
 * this does not compute; two same-field `in` clauses under `and` are left unmerged instead.
 * Elasticsearch already evaluates two separate `terms` clauses under `bool.must` as an intersection
 * on its own, so nothing is lost.
 */
const MERGE_VALUES_UNDER_OR_OPS = new Set(['in']);

/**
 * Ops where value-array merging is correct under `and` but must not happen under `or` (or `not`,
 * see `shouldReduceLeaf` below).
 *
 * `some-not-in`: under `and`, merging tightens the exclusion correctly: no item holding a value from
 * either list is the same as no item holding one from their union, on a flat field or a nested one.
 * Under `or`, the two clauses have independent exclusion semantics: merging would produce a stricter
 * combined exclusion than OR implies, so the clauses must stay as separate nodes.
 *
 * `all`: under `and`, AND(all:['A'], all:['B']) ≡ all:['A','B'] (field must contain both), when
 * each value may sit on a different nested item. Under `or`, OR(all:['A'], all:['B']) means "field
 * contains A OR field contains B"; merging to all:['A','B'] would require BOTH values to be present,
 * which reverses the OR semantics. An `all` with a pivot never merges, see `shouldReduceLeaf`.
 *
 * `not-in` never merges. On a nested field it means at least one item's value lies outside the list,
 * so two `not-in` clauses under `and` may each be met by a different item, where one clause listing
 * both values needs one item outside both lists. The reducer cannot tell a nested field from a flat one.
 */
const MERGE_VALUES_UNDER_AND_OPS = new Set(['some-not-in', 'all']);

/**
 * Ops where two filters on the same field under `and` keep the greater bound
 * (and under `or` keep the lesser bound: the weaker constraint wins). Never merged under `not`,
 * see `shouldReduceLeaf` below.
 */
const KEEP_MAX_UNDER_AND_OPS = new Set(['gt', 'gte']);

/**
 * Ops where two filters on the same field under `and` keep the lesser bound
 * (and under `or` keep the greater bound: the weaker constraint wins). Never merged under `not`,
 * see `shouldReduceLeaf` below.
 */
const KEEP_MIN_UNDER_AND_OPS = new Set(['lt', 'lte']);

/** Whether a leaf carries a pivot naming a nested path. `null`, `''` and `'.'` name none, as the router reads them. */
const carriesPivot = (leaf: SqonFieldFilter): boolean =>
	typeof leaf.pivot === 'string' && leaf.pivot !== '' && leaf.pivot !== '.';

/**
 * Returns true if `leaf` has a defined reduction rule when two filters on the same field appear
 * under `combinationOp`. Range ops always have a rule under `and`/`or`; value-merge ops are
 * combination-type-dependent (see the `MERGE_VALUES_*` sets above).
 *
 * Never merges under `not`: `not[A, B]` means `¬A ∧ ¬B`, so a correct merge there needs to flip the
 * operator itself (e.g. two `not-in` clauses combine to an `in` of their intersection, not a
 * `not-in` of their union), which none of these rules do. Refusing to merge costs a missed
 * normalization, not correctness.
 *
 * Never merges an `all` with a pivot. Over a field within the pivot's path, the pivot holds the leaf's
 * values to one nested item, so two such leaves may each be met by a different item, where one leaf
 * listing both values needs one item holding them all. Whether the pivot lies over the field depends on
 * the mapping, which the reducer cannot see, so every pivoted `all` stays as written.
 */
const shouldReduceLeaf = (leaf: SqonFieldFilter, combinationOp: string): boolean => {
	if (combinationOp === 'not' || (leaf.op === 'all' && carriesPivot(leaf))) {
		return false;
	}

	if (MERGE_VALUES_UNDER_OR_OPS.has(leaf.op)) {
		return combinationOp === 'or';
	}

	if (MERGE_VALUES_UNDER_AND_OPS.has(leaf.op)) {
		return combinationOp === 'and';
	}

	return KEEP_MAX_UNDER_AND_OPS.has(leaf.op) || KEEP_MIN_UNDER_AND_OPS.has(leaf.op);
};

/**
 * Deduplicates values within an in-like filter's value array. Excludes `between`: its value is a
 * fixed-position `[min, max]` pair, not a set of interchangeable options, and deduplicating it
 * collapses to a single element whenever `min === max`, producing a value the schema itself
 * requires to have exactly two.
 */
const deduplicateValues = (node: SqonNode): SqonNode => {
	if (!isFieldFilter(node) || node.op === 'between' || !Array.isArray(node.content.value)) return node;
	return { ...node, content: { ...node.content, value: [...new Set(node.content.value)] } } as unknown as SqonNode;
};

const CALENDAR_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * True for a YYYY-MM-DD string naming a real day. Checked by round trip, since `Date.parse` rolls
 * an impossible day such as 2024-02-30 over into the next month.
 */
const isCalendarDate = (value: string): boolean => {
	if (CALENDAR_DATE_PATTERN.test(value)) {
		const time = Date.parse(value);
		return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
	}
	return false;
};

/**
 * Orders two range bounds: negative when `a` sorts before `b`, positive when it sorts after, `0`
 * when they are equivalent, and `undefined` when merging them is not safe.
 *
 * Range ops apply to numeric and date fields, and on those only three pairs have an order the
 * search engine is certain to share: two identical bounds, two numbers, and two YYYY-MM-DD calendar
 * dates, whose text order is their date order. Every other pair returns `undefined`, because how a
 * string bound sorts depends on the field's mapping, which the reducer cannot see: a quoted number,
 * date math, another date format, a datetime, or one bound of each type. The caller then keeps
 * both clauses, which is always correct, since the engine applies each one.
 *
 * Merging only saves a clause. A bound in any date format is accepted and reaches the engine
 * unchanged, so declining to merge never refuses a value or changes what a filter matches.
 */
const compareBounds = (a: SqonScalarOrArray, b: SqonScalarOrArray): number | undefined => {
	if (a === b) {
		return 0;
	}

	if (typeof a === 'number' && typeof b === 'number') {
		return a - b;
	}

	if (typeof a === 'string' && typeof b === 'string' && isCalendarDate(a) && isCalendarDate(b)) {
		return a < b ? -1 : a > b ? 1 : 0;
	}

	return undefined;
};

/**
 * Returns a new node that merges `incoming` into `existing` per the applicable reduction rule, or
 * `undefined` when the rule cannot be applied because the two range bounds are not safe to merge. Only
 * the range rules can decline; the value-merge rules concatenate and always apply.
 */
const mergeIntoExisting = (
	existing: SqonFieldFilter,
	incoming: SqonFieldFilter,
	combinationOp: string,
): SqonNode | undefined => {
	if (MERGE_VALUES_UNDER_OR_OPS.has(incoming.op) || MERGE_VALUES_UNDER_AND_OPS.has(incoming.op)) {
		const merged = [
			...asArray(existing.content.value as SqonScalar[]),
			...asArray(incoming.content.value as SqonScalar[]),
		];
		return { ...existing, content: { ...existing.content, value: merged } } as unknown as SqonNode;
	}

	const a = existing.content.value;
	const b = incoming.content.value;
	const comparison = compareBounds(a, b);
	if (comparison === undefined) {
		return undefined;
	}

	// Under `and` the stricter bound wins; under `or` the looser one does. `not` never reaches here:
	// `shouldReduceLeaf` excludes range ops from `not` combinations before `mergeIntoExisting` is
	// called. Which of the two is stricter flips with the operator: a greater floor is stricter for
	// `gt`/`gte`, a lesser ceiling is stricter for `lt`/`lte`.
	const stricterIsGreater = combinationOp === 'and';
	const keepGreater = KEEP_MAX_UNDER_AND_OPS.has(incoming.op) ? stricterIsGreater : !stricterIsGreater;
	const greater = comparison >= 0 ? a : b;
	const lesser = comparison >= 0 ? b : a;

	return {
		...existing,
		content: { ...existing.content, value: keepGreater ? greater : lesser },
	} as unknown as SqonNode;
};

/**
 * Folds `reduced`, already the result of `reduceSqon`, into `output.content`: merging it into an
 * existing same-op/same-field entry when a reduction rule applies, flattening it if it shares
 * `output`'s op and pivot, or pushing it as-is otherwise. `reduced` must already be fully reduced,
 * so a child that only collapsed to a leaf via its own internal merge still gets the same treatment.
 */
const foldIntoOutput = (output: SqonCombination, reduced: SqonNode): void => {
	if (!isGroupNode(reduced)) {
		if (isFieldFilter(reduced) && shouldReduceLeaf(reduced, output.op)) {
			const matchIdx = output.content.findIndex(
				(existing): existing is SqonFieldFilter =>
					isFieldFilter(existing) &&
					existing.op === reduced.op &&
					existing.content.fieldName === reduced.content.fieldName &&
					existing.pivot === reduced.pivot,
			);

			if (matchIdx >= 0) {
				const existing = output.content[matchIdx] as SqonFieldFilter;
				const merged = mergeIntoExisting(existing, reduced, output.op);

				// `undefined` means the two range bounds have no order the search engine is certain
				// to share (see `compareBounds`), so both clauses are kept rather than merged on a
				// guess. That is safe under either combination: under `and` applying both is
				// equivalent to applying the stricter one alone, and under `or` applying either is
				// equivalent to the looser one.
				if (merged !== undefined) {
					// mergeIntoExisting doesn't dedupe its own result, so do it here.
					output.content[matchIdx] = deduplicateValues(merged);
					return;
				}
			}
		}

		output.content.push(reduced);
		return;
	}

	// An empty group means every document, so it stays where it is, never flattened into a same-op
	// parent. The one removal is an empty `and` directly under `and`, which changes nothing.
	if (reduced.content.length === 0) {
		if (reduced.op === 'and' && output.op === 'and') {
			return;
		}
		output.content.push(reduced);
		return;
	}

	if (reduced.op === 'not') {
		// not combinations are never flattened into the outer
		output.content.push(reduced);
		return;
	}

	if (reduced.op === output.op && reduced.pivot === output.pivot) {
		// Same op + same pivot: flatten into the outer combination
		reduced.content.forEach((child) => foldIntoOutput(output, child));
		return;
	}

	output.content.push(reduced);
};

/**
 * Reduces a SQON by removing redundant nesting and merging duplicate field filters.
 *
 * **Value-merge rules** (same `op` + `fieldName` + `pivot` under the same combination; never under
 * `not`, see `shouldReduceLeaf` for why). `in` merges under `or` only; `some-not-in` and an `all`
 * without a pivot merge under `and` only; `gt`/`gte` keep the greater bound under `and` and the
 * lesser under `or`; `lt`/`lte` keep the lesser bound under `and` and the greater under `or` (the
 * weaker constraint wins under `or` in both cases); `not-in`, an `all` with a pivot, and `between`
 * are kept as-is. See the `MERGE_VALUES_*`/`KEEP_*` sets above for the per-op reasoning.
 *
 * The four range ops merge two bounds only when both are numbers, both are YYYY-MM-DD calendar
 * dates, or the two are identical. Any other pair (a quoted number, date math, another date
 * format, a datetime, a boolean, an array, or one bound of each type) is left as two separate
 * clauses rather than merged, which preserves the meaning under every combination type. Merging
 * only saves a clause, so a bound in any date format is accepted either way.
 *
 * **Combination-node rules:**
 * - Empty inner combination: means every document, whatever its pivot, so it is kept as written and
 *   never flattened. The exception is an empty `and` directly under `and`, which changes nothing and
 *   is removed.
 * - Single-item `and`/`or` (unpivoted): unwrapped to its sole child.
 * - Inner `not`: never flattened into the outer.
 * - Inner combination with same op and pivot as outer: content flattened into the outer.
 */
export const reduceSqon = (node: SqonNode): SqonNode => {
	if (!isGroupNode(node)) return deduplicateValues(node);

	const output: SqonCombination = { op: node.op, content: [] };
	if (node.pivot !== undefined) output.pivot = node.pivot;

	// Each child is fully reduced before being folded in, so a child that only becomes a leaf (or
	// collapses to a smaller group) via its own internal merge is folded in on this same pass, not
	// left for a second `reduceSqon` call to find.
	node.content.forEach((inner) => foldIntoOutput(output, reduceSqon(inner)));

	// If the outer is a single-item and/or after collection, unwrap it.
	// Never unwrap a pivoted combination: the pivot has semantic meaning and must be preserved.
	const [onlyChild] = output.content;
	if (onlyChild !== undefined && output.content.length === 1 && output.op !== 'not' && output.pivot === undefined) {
		return reduceSqon(onlyChild);
	}

	return output;
};
