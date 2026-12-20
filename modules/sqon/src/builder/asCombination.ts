import { isGroupNode } from '#builder/utils.js';
import type { SqonCombination, SqonNode } from '#schema/index.js';

/**
 * Wraps `node` in an `and` or an `or` if it isn't already a combination. An already-combination node is
 * returned unchanged, regardless of `op`. Unlike `SqonBuilder`, this never collapses a single-item
 * combination back to its sole child, so the result's `content` is always an array.
 *
 * @param node - The node to wrap.
 * @param op - `and` or `or`. Never `not`, which would negate the node rather than wrap it.
 * @returns `node` itself when it is a combination, and otherwise a combination of `op` holding it alone.
 * @throws {TypeError} when `op` is anything but `and` or `or`, as from code the type checker does not see.
 */
export const asCombination = (node: SqonNode, op: 'and' | 'or' = 'and'): SqonCombination => {
	if (op === 'and' || op === 'or') {
		return isGroupNode(node) ? node : { op, content: [node] };
	}

	throw new TypeError("asCombination's op must be and or or: a not would negate the node rather than wrap it.");
};
