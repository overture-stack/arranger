import type { SqonCombinationOp, SqonFieldOp } from '#operators/index.js';
import type { SqonCombination, SqonLeaf } from '#schema/index.js';

import type { readingBrand } from './constants.js';

/**
 * What a visited node is: a `group` holds a list of nodes under `and`, `or` or `not` (a `SqonCombination`),
 * and a `leaf` tests one or more fields (a `SqonLeaf`).
 */
export type SqonVisitKind = 'group' | 'leaf';

/** A group enclosing a visited node: its operator, and its pivot as written, `null` when it has none. */
export type SqonEnclosingGroup = Readonly<{ op: SqonCombinationOp; pivot: string | null }>;

/** One node of a SQON, and where it sits. `kind` tells a group from a leaf, and narrows `node` and `op`. */
export type SqonVisit = Readonly<{
	/** The groups enclosing this node, root first; empty for the root. */
	ancestors: readonly SqonEnclosingGroup[];
	/** Indexes in `visits` of this group's children, in written order; empty for a leaf and for an empty group. */
	childIndexes: readonly number[];
	/** Position in `visits`: pre-order, children in written order. The root is 0. */
	index: number;
	/** Index path through `content` lists: `[]` for the root, `[1, 0]` for `content[1].content[0]`. */
	location: readonly number[];
	/**
	 * How many enclosing groups are `not`. Odd means the node counts against the document. A `not-in` or
	 * `some-not-in` leaf's own exclusion is in `op`, not here.
	 */
	negations: number;
	/** Index in `visits` of the group enclosing this node; `null` for the root. */
	parentIndex: number | null;
	/** The node's own pivot as written; `null` when it has none. */
	pivot: string | null;
}> &
	(
		| Readonly<{
				kind: 'group';
				/** The node as given, by reference: the reader never copies or changes it. */
				node: Readonly<SqonCombination>;
				op: SqonCombinationOp;
		  }>
		| Readonly<{
				kind: 'leaf';
				/** The node as given, by reference: the reader never copies or changes it. */
				node: Readonly<SqonLeaf>;
				/** The canonical operator: an alias is reported in its canonical form, and `node.op` keeps what was written. */
				op: SqonFieldOp;
		  }>
	);

/**
 * A whole SQON, read and checked: a visit for every node, in pre-order. Only `readSqon` makes one, so nothing
 * unread can be folded.
 */
export type SqonReading = Readonly<{ visits: readonly SqonVisit[] }> & { readonly [readingBrand]: true };
