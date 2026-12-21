import type { z as zod } from 'zod';

import { isSqonCanonicalOp, isSqonOpAlias, normalizeSqonOp, SQON_COMBINATION_OPS } from '#operators/index.js';
import type { SqonAcceptedOp, SqonCanonicalOp, SqonCombinationOp, SqonFieldOp } from '#operators/index.js';
import { checkSqonDepth, SQON_MAX_DEPTH } from '#schema/depth.js';
import {
	AllFilterSchema,
	BetweenFilterSchema,
	InLikeFilterSchema,
	RangeLikeFilterSchema,
	SqonGroupShapeSchema,
	WildcardFilterSchema,
} from '#schema/index.js';
import type { SqonCombination, SqonLeaf } from '#schema/index.js';

import { readingBrand } from './constants.js';
import { SqonReadError } from './errors.js';
import type { SqonEnclosingGroup, SqonReading, SqonVisit } from './types.js';

type JsonPath = readonly (number | string)[];

/** A node still to be read, with where it sits. */
type PendingNode = Readonly<{
	ancestors: readonly SqonEnclosingGroup[];
	location: readonly number[];
	negations: number;
	node: unknown;
	parentIndex: number | null;
}>;

/** A node that passed its own checks, narrowed to its kind. */
type CheckedNode =
	| Readonly<{ kind: 'group'; node: SqonCombination; op: SqonCombinationOp }>
	| Readonly<{ kind: 'leaf'; node: SqonLeaf; op: SqonFieldOp }>;

/** The schema a leaf must satisfy, chosen by its canonical operator, and the rule it states. */
type LeafCheck = Readonly<{ rule: string; schema: zod.ZodType<SqonLeaf> }>;

const SCALAR_OR_LIST_RULE =
	'needs a non-empty content.fieldName, and a content.value that is a string, number or boolean, or a list of them';

const IN_LIKE_CHECK: LeafCheck = { rule: SCALAR_OR_LIST_RULE, schema: InLikeFilterSchema };

const RANGE_LIKE_CHECK: LeafCheck = { rule: SCALAR_OR_LIST_RULE, schema: RangeLikeFilterSchema };

// The field operators of `SqonLeafSchema`'s members are disjoint, so dispatching on the operator accepts
// exactly what the union accepts, and names the one rule broken by a leaf rather than every member's.
const LEAF_CHECKS: Readonly<Record<SqonFieldOp, LeafCheck>> = {
	all: {
		rule: 'needs a non-empty content.fieldName, and a content.value listing at least one string, number or boolean',
		schema: AllFilterSchema,
	},
	between: {
		rule: 'needs a non-empty content.fieldName, and a content.value listing exactly two strings, numbers or booleans',
		schema: BetweenFilterSchema,
	},
	gt: RANGE_LIKE_CHECK,
	gte: RANGE_LIKE_CHECK,
	in: IN_LIKE_CHECK,
	lt: RANGE_LIKE_CHECK,
	lte: RANGE_LIKE_CHECK,
	'not-in': IN_LIKE_CHECK,
	'some-not-in': IN_LIKE_CHECK,
	wildcard: {
		rule: 'needs content.fieldNames, listing at least one non-empty field name, and a content.value that is a string',
		schema: WildcardFilterSchema,
	},
};

const COMBINATION_OPS: ReadonlySet<string> = new Set(SQON_COMBINATION_OPS);

const isCombinationOp = (op: SqonCanonicalOp): op is SqonCombinationOp => COMBINATION_OPS.has(op);

const isAcceptedOp = (op: unknown): op is SqonAcceptedOp =>
	typeof op === 'string' && (isSqonCanonicalOp(op) || isSqonOpAlias(op));

const isObjectNode = (value: unknown): value is Readonly<Record<string, unknown>> =>
	typeof value === 'object' && value !== null && !Array.isArray(value);

/** The JSON path of the node at `location`, each index a position in its parent's `content` list. */
const nodePath = (location: readonly number[]): JsonPath => location.flatMap((position) => ['content', position]);

/** `['content', 1, 'op']` as `content[1].op`. */
const describePath = (path: JsonPath): string =>
	path.map((key, position) => (typeof key === 'number' ? `[${key}]` : position === 0 ? key : `.${key}`)).join('');

/** `the root`, or `the <noun> at content[1]`. */
const describeNode = (location: readonly number[], noun: string): string =>
	location.length > 0 ? `the ${noun} at ${describePath(nodePath(location))}` : 'the root';

const toJsonPath = (path: readonly PropertyKey[]): JsonPath =>
	path.map((key) => (typeof key === 'symbol' ? String(key) : key));

const pivotError = (location: readonly number[]): SqonReadError =>
	new SqonReadError(
		`A pivot must be a string or null, and the pivot of ${describeNode(location, 'node')} is neither.`,
		{ location: [...nodePath(location), 'pivot'], problem: 'pivot' },
	);

/**
 * Checks a group's own shape: a list as its content, and a pivot that is a string or `null`. Its children
 * are left to the walk, which reads each as a node of its own before `readSqon` returns, so every group in a
 * returned reading is a whole `SqonCombination`.
 */
const assertGroupShape: (value: unknown, location: readonly number[]) => asserts value is SqonCombination = (
	value,
	location,
) => {
	const result = SqonGroupShapeSchema.safeParse(value);

	if (result.success) {
		return;
	}

	const contentIsWrong = result.error.issues.some(({ path }) => path[0] === 'content');

	throw contentIsWrong
		? new SqonReadError(
				`A group's content must be a list of SQON nodes, and the content of ${describeNode(location, 'group')} is not a list.`,
				{ location: [...nodePath(location), 'content'], problem: 'content' },
			)
		: pivotError(location);
};

/** Checks a leaf against its operator's own schema, its pivot first. */
const assertLeaf: (value: unknown, op: SqonFieldOp, location: readonly number[]) => asserts value is SqonLeaf = (
	value,
	op,
	location,
) => {
	const { rule, schema } = LEAF_CHECKS[op];
	const result = schema.safeParse(value);

	if (result.success) {
		return;
	}

	const pivotIsWrong = result.error.issues.some(({ path }) => path[0] === 'pivot');
	const issuePath = toJsonPath(result.error.issues[0]?.path ?? []);
	const where = issuePath.length > 0 ? ` at ${describePath(issuePath)}` : '';

	throw pivotIsWrong
		? pivotError(location)
		: new SqonReadError(
				`Every ${op} condition ${rule}, and ${describeNode(location, 'condition')} breaks that rule${where}.`,
				{ location: [...nodePath(location), ...issuePath], problem: 'leaf' },
			);
};

/** Checks one node on its own, its children aside, and narrows it to its kind. */
const checkNode = (value: unknown, location: readonly number[]): CheckedNode => {
	if (isObjectNode(value)) {
		const { op } = value;

		if (isAcceptedOp(op)) {
			const canonicalOp = normalizeSqonOp(op);

			if (isCombinationOp(canonicalOp)) {
				assertGroupShape(value, location);
				return { kind: 'group', node: value, op: canonicalOp };
			}

			assertLeaf(value, canonicalOp, location);
			return { kind: 'leaf', node: value, op: canonicalOp };
		}

		throw new SqonReadError(
			`A SQON node's op must name one of SQON's operators or their aliases, and the op of ${describeNode(location, 'node')} does not.`,
			{ location: [...nodePath(location), 'op'], problem: 'operator' },
		);
	}

	throw new SqonReadError(`Every SQON node must be an object, and ${describeNode(location, 'node')} is not one.`, {
		location: nodePath(location),
		problem: 'node',
	});
};

/** Reads every node in pre-order, checking each as it is reached. Throws at the first that fails. */
const visitAll = (root: unknown): readonly SqonVisit[] => {
	const checkedNodes: Readonly<{ checked: CheckedNode; place: PendingNode }>[] = [];
	const childIndexes: number[][] = [];
	const pending: PendingNode[] = [
		{ ancestors: Object.freeze([]), location: Object.freeze([]), negations: 0, node: root, parentIndex: null },
	];

	// A stack rather than recursion: a child's index depends on the size of every earlier sibling's subtree.
	// Carrying that through a recursion copies the visits read so far once per sibling, which is quadratic in a
	// group's width, and a client's filter can hold tens of thousands of siblings.
	for (let place = pending.pop(); place !== undefined; place = pending.pop()) {
		const index = checkedNodes.length;
		const checked = checkNode(place.node, place.location);

		checkedNodes.push({ checked, place });
		childIndexes.push([]);

		if (place.parentIndex !== null) {
			childIndexes[place.parentIndex]?.push(index);
		}

		if (checked.kind === 'group') {
			const ancestors = Object.freeze([
				...place.ancestors,
				Object.freeze({ op: checked.op, pivot: checked.node.pivot ?? null }),
			]);
			const negations = place.negations + (checked.op === 'not' ? 1 : 0);

			// Last child first, so the first child is the next one taken off the stack.
			for (let position = checked.node.content.length - 1; position >= 0; position -= 1) {
				pending.push({
					ancestors,
					location: Object.freeze([...place.location, position]),
					negations,
					node: checked.node.content[position],
					parentIndex: index,
				});
			}
		}
	}

	return Object.freeze(
		checkedNodes.map(({ checked, place: { ancestors, location, negations, parentIndex } }, index) =>
			Object.freeze({
				ancestors,
				childIndexes: Object.freeze(childIndexes[index] ?? []),
				index,
				location,
				negations,
				parentIndex,
				pivot: checked.node.pivot ?? null,
				...checked,
			}),
		),
	);
};

// The brand is not enumerable, so a spread or other copy of a reading leaves it behind and `foldSqon` refuses the copy.
// TypeScript cannot type a property added by `defineProperty`, so the result is asserted to carry it.
const asReading = (visits: readonly SqonVisit[]): SqonReading =>
	Object.freeze(Object.defineProperty({ visits }, readingBrand, { value: true })) as SqonReading;

/**
 * Reads a SQON node by node, groups and leaves alike, and checks each against `SqonSchema`'s own
 * vocabulary: it accepts exactly what `SqonSchema` accepts, operator aliases included. Visits every node
 * exactly once, in written order, and returns the whole reading or throws. Takes no options: nothing can be
 * skipped, filtered or stopped early. Reads raw and normalized SQONs alike, reports an empty group as written,
 * and never changes its input.
 *
 * @param sqon - Any value, typically an unvalidated SQON from a request.
 * @returns The frozen reading, each visit carrying its node by reference, so the reading no longer describes the
 *   SQON once the SQON is changed.
 * @throws {SqonReadError} for anything refused by `SqonSchema`, naming the problem and where. Depth is checked
 *   before any node is read.
 */
export const readSqon = (sqon: unknown): SqonReading => {
	if (checkSqonDepth(sqon)) {
		return asReading(visitAll(sqon));
	}

	throw new SqonReadError(
		`A SQON may nest at most ${SQON_MAX_DEPTH} JSON levels deep, about twice its number of nested groups, and this one nests deeper.`,
		{ location: [], problem: 'depth' },
	);
};
