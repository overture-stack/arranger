import type { SqonCombinationOp, SqonFieldOp } from '#operators/index.js';
import { foldSqon } from '#reader/index.js';
import type { SqonReading, SqonVisit } from '#reader/index.js';
import type { SqonLeaf, SqonScalar } from '#schema/index.js';

import type {
	SqonDescribedPivot,
	SqonDescription,
	SqonDescriptionOptions,
	SqonGroupDescription,
	SqonGroupWords,
	SqonLeafDescription,
	SqonLeafPhrase,
	SqonPivotScope,
} from './types.js';

type GroupVisit = Extract<SqonVisit, { kind: 'group' }>;
type LeafVisit = Extract<SqonVisit, { kind: 'leaf' }>;
type WildcardLeaf = Readonly<Extract<SqonLeaf, { op: 'filter' | 'wildcard' }>>;

/**
 * The group a `not` shows within its own brackets when its only node is an `and` or an `or` holding nodes, with the
 * pivot that group names: none for a pivoted `or` split in two, whose own pivot covers only part of its nodes.
 */
type UnwrappedGroup = Readonly<{
	children: readonly SqonDescription[];
	op: Exclude<SqonCombinationOp, 'not'>;
	pivot: string | null;
}>;

/** The phrases for one value and for several, by canonical operator, where an operator has words. */
type PhrasePair = readonly [one: SqonLeafPhrase, several: SqonLeafPhrase];

const WORDED_OPS: Readonly<Partial<Record<SqonFieldOp, PhrasePair>>> = {
	all: ['has', 'hasAllOf'],
	in: ['is', 'isOneOf'],
};

// On a nested field, `not-in` and `some-not-in` quantify over its items differently, which these words would blur.
const FLAT_NEGATED_OPS: Readonly<Partial<Record<SqonFieldOp, PhrasePair>>> = {
	'not-in': ['isNot', 'isNoneOf'],
	'some-not-in': ['isNot', 'isNoneOf'],
};

const isNeverKnownFlat = (): boolean => false;

// A pivot of `''` or `'.'` names no nested field, so it is no pivot.
const isPivotPath = (pivot: string | null): pivot is string => pivot !== null && pivot !== '' && pivot !== '.';

const isWithin = (fieldName: string, path: string): boolean => fieldName.startsWith(`${path}.`);

// No pivot narrows `some-not-in`: it reads every item of its path, so it is never a condition on a pivot's path
const isOnPath = ({ fieldNames, writtenOp }: SqonLeafDescription, path: string): boolean =>
	writtenOp !== 'some-not-in' && fieldNames.some((fieldName) => isWithin(fieldName, path));

const holdsConditionWithin = (descriptions: readonly SqonDescription[], path: string): boolean =>
	descriptions.some((description) =>
		description.kind === 'leaf' ? isOnPath(description, path) : holdsConditionWithin(description.children, path),
	);

/** Whether conditions are met, unmet, or unknown without the document's other values. */
type Truth = 'met' | 'unknown' | 'unmet';

const NEGATED_TRUTH: Readonly<Record<Truth, Truth>> = { met: 'unmet', unknown: 'unknown', unmet: 'met' };

const conjunction = (truths: readonly Truth[]): Truth =>
	truths.includes('unmet') ? 'unmet' : truths.every((truth) => truth === 'met') ? 'met' : 'unknown';

const disjunction = (truths: readonly Truth[]): Truth =>
	truths.includes('met') ? 'met' : truths.every((truth) => truth === 'unmet') ? 'unmet' : 'unknown';

// A group with no children is empty, and an empty group is met whatever its words
const truthOfWords = (words: SqonGroupWords, truths: readonly Truth[]): Truth => {
	if (truths.length === 0) {
		return 'met';
	}

	switch (words) {
		case 'and':
			return conjunction(truths);
		case 'or':
			return disjunction(truths);
		case 'noneOf':
			return NEGATED_TRUTH[disjunction(truths)];
		case 'notAllOf':
			return NEGATED_TRUTH[conjunction(truths)];
		case 'not':
			return NEGATED_TRUTH[truths[0] ?? 'met'];
	}
};

// Where a path holds no item, a condition on it reads no values and is unmet, and any other may go either way
const truthWithNoItem = (description: SqonDescription, path: string): Truth =>
	description.kind === 'leaf'
		? isOnPath(description, path) && description.fieldNames.every((fieldName) => isWithin(fieldName, path))
			? 'unmet'
			: 'unknown'
		: truthOfWords(
				description.words,
				description.children.map((child) => truthWithNoItem(child, path)),
			);

// What a group requires of the item under test: a not-family group's children as the and, or or one child it
// excludes a document for
const SAME_ITEM_WORDS: Readonly<Record<SqonGroupWords, SqonGroupWords>> = {
	and: 'and',
	noneOf: 'or',
	not: 'and',
	notAllOf: 'and',
	or: 'or',
};

/**
 * A pivot named over the conditions given, marked where what its group requires of the item under test can be met
 * with no item, as where the path holds none. Unmarked, the pivot reads over its items only, exactly.
 */
const describedPivot = (
	path: string,
	scope: SqonPivotScope,
	words: SqonGroupWords,
	conditions: readonly SqonDescription[],
): SqonDescribedPivot => ({
	metWithNoItem:
		truthOfWords(
			SAME_ITEM_WORDS[words],
			conditions.map((condition) => truthWithNoItem(condition, path)),
		) !== 'unmet',
	path,
	scope,
});

/** A pivot that scopes the conditions given: one naming a nested field, over a condition on a field within it. */
const scopingPivot = (pivot: string | null, conditions: readonly SqonDescription[]): string | null =>
	isPivotPath(pivot) && holdsConditionWithin(conditions, pivot) ? pivot : null;

// The leaf types' index signatures keep `op` from narrowing `node` by itself.
const isWildcardLeaf = (node: Readonly<SqonLeaf>): node is WildcardLeaf =>
	node.op === 'wildcard' || node.op === 'filter';

const leafPhrase = (
	op: SqonFieldOp,
	fieldName: string,
	valueCount: number,
	isFlatField: (fieldName: string) => boolean,
): SqonLeafPhrase => {
	const pair = WORDED_OPS[op] ?? (FLAT_NEGATED_OPS[op] && isFlatField(fieldName) ? FLAT_NEGATED_OPS[op] : undefined);

	return pair?.[valueCount === 1 ? 0 : 1] ?? 'asWritten';
};

// Only an `all` of several values changes meaning under its own pivot: the same item must then hold them all.
// With no item, it reads no values, so it is never met that way.
const leafPivots = (visit: LeafVisit, fieldName: string, values: readonly SqonScalar[]): SqonDescribedPivot[] =>
	visit.op === 'all' && values.length > 1 && isPivotPath(visit.pivot) && isWithin(fieldName, visit.pivot)
		? [{ metWithNoItem: false, path: visit.pivot, scope: 'same' }]
		: [];

const describeLeaf = (visit: LeafVisit, isFlatField: (fieldName: string) => boolean): SqonLeafDescription => {
	const { node } = visit;

	if (isWildcardLeaf(node)) {
		return {
			fieldNames: [...node.content.fieldNames],
			index: visit.index,
			kind: 'leaf',
			phrase: 'asWritten',
			pivots: [],
			values: [node.content.value],
			writtenOp: node.op,
		};
	}

	const values: readonly SqonScalar[] = [node.content.value].flat();

	return {
		fieldNames: [node.content.fieldName],
		index: visit.index,
		kind: 'leaf',
		phrase: leafPhrase(visit.op, node.content.fieldName, values.length, isFlatField),
		pivots: leafPivots(visit, node.content.fieldName, values),
		values,
		writtenOp: node.op,
	};
};

/** A node of a `not`: its visit, and its description. */
type DescribedNode = Readonly<{ description: SqonDescription; visit: SqonVisit }>;

const unwrappedGroupOf = (nodes: readonly DescribedNode[]): UnwrappedGroup | undefined => {
	const [onlyNode, ...otherNodes] = nodes;

	return otherNodes.length === 0 &&
		onlyNode?.visit.kind === 'group' &&
		onlyNode.visit.op !== 'not' &&
		onlyNode.visit.childIndexes.length > 0 &&
		onlyNode.description.kind === 'group'
		? {
				children: onlyNode.description.children,
				op: onlyNode.visit.op,
				pivot: onlyNode.description.pivots[0]?.path ?? null,
			}
		: undefined;
};

// "none of" and "not" exclude a document where any one item meets one condition; the other words need one item to
// meet them all.
const pivotScope = (words: SqonGroupWords): SqonPivotScope => (words === 'noneOf' || words === 'not' ? 'any' : 'same');

const notWords = (
	unwrapped: UnwrappedGroup | undefined,
	nodeCount: number,
	ownPivot: string | null,
): SqonGroupWords => {
	if (unwrapped) {
		return unwrapped.op === 'and' ? 'notAllOf' : 'noneOf';
	}

	if (nodeCount > 1) {
		return ownPivot === null ? 'noneOf' : 'notAllOf';
	}

	return 'not';
};

/** A `not` of the nodes given, under the pivot given, worded by the rules for a `not`. */
const describeNot = (index: number, nodes: readonly DescribedNode[], pivot: string | null): SqonGroupDescription => {
	const unwrapped = unwrappedGroupOf(nodes);
	const shownChildren = unwrapped?.children ?? nodes.map(({ description }) => description);
	const ownPivot = scopingPivot(pivot, shownChildren);
	const words = notWords(unwrapped, nodes.length, ownPivot);
	const pivotPaths = [scopingPivot(unwrapped?.pivot ?? null, shownChildren), ownPivot].filter(
		(path): path is string => path !== null,
	);

	return {
		bracketed: true,
		children: shownChildren,
		index,
		kind: 'group',
		pivots: pivotPaths.map((path) => describedPivot(path, pivotScope(words), words, shownChildren)),
		words,
	};
};

const describeGroup = (
	reading: SqonReading,
	visit: GroupVisit,
	children: readonly SqonDescription[],
): SqonGroupDescription => {
	const ownPivot = scopingPivot(visit.pivot, children);

	const isInPath = (description: SqonDescription): boolean =>
		ownPivot !== null && holdsConditionWithin([description], ownPivot);

	// A pivoted `or` holds a node outside its path on its own, as a pivot means it:
	// "( p.a is 1 ) on the same p item or b is 2". A pivoted `and` needs one item either way, so it stays whole
	if (visit.op === 'or' && ownPivot !== null && !children.every(isInPath)) {
		return {
			bracketed: visit.parentIndex !== null,
			children: [
				{
					bracketed: true,
					children: children.filter(isInPath),
					index: visit.index,
					kind: 'group',
					pivots: [describedPivot(ownPivot, 'same', 'or', children.filter(isInPath))],
					words: 'or',
				},
				...children.filter((description) => !isInPath(description)),
			],
			index: visit.index,
			kind: 'group',
			pivots: [],
			words: 'or',
		};
	}

	if (visit.op !== 'not') {
		return {
			bracketed: visit.parentIndex !== null || ownPivot !== null,
			children,
			index: visit.index,
			kind: 'group',
			pivots: ownPivot === null ? [] : [describedPivot(ownPivot, 'same', visit.op, children)],
			words: visit.op,
		};
	}

	const nodes = visit.childIndexes.flatMap((childIndex, position): DescribedNode[] => {
		const childVisit = reading.visits[childIndex];
		const description = children[position];
		return childVisit && description ? [{ description, visit: childVisit }] : [];
	});
	const isNodeInPath = ({ description }: DescribedNode): boolean => isInPath(description);
	const outside = nodes.filter((node) => !isNodeInPath(node));

	if (ownPivot === null || outside.length === 0) {
		return describeNot(visit.index, nodes, visit.pivot);
	}

	// A pivoted `not` negates each of its nodes holding no condition within its path on its own, as a pivot means it:
	// "not ( p.a is 1 ) on any p item and not ( b is 2 )"
	return {
		bracketed: visit.parentIndex !== null,
		children: [
			describeNot(visit.index, nodes.filter(isNodeInPath), ownPivot),
			describeNot(visit.index, outside, null),
		],
		index: visit.index,
		kind: 'group',
		pivots: [],
		words: 'and',
	};
};

/**
 * Describes a SQON in words, as data, by the rules in the package README's "Describing a SQON in words": each leaf
 * by its canonical operator, so an alias is worded as the operator it stands for, and each group by what it
 * requires. Every leaf of the reading appears once, under its visit index, and each group's children in written
 * order. A `not` whose only node is an `and` or an `or` holding nodes holds that group's nodes in its place. A pivot
 * is named, and changes a `not`'s words, only where it scopes a condition on a field within its path; `''` and
 * `'.'` are no pivot. A pivoted `not` holding nodes both within and outside its pivot's path is described as an
 * `and` of a pivoted `not` of the nodes within the path and an unpivoted `not` of the others, all three under the
 * `not`'s index; a pivoted `or` holding both, as an `or` of a pivoted `or` of the nodes within the path and each of
 * the others, both under its index. Never throws for a reading.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param options - `isFlatField` says whether a field is flat for certain; without it, `not-in` and
 *   `some-not-in` read as written.
 * @returns The root's description: a leaf for a SQON that is one leaf, otherwise a group.
 * @throws {TypeError} when `foldSqon` refuses `reading`.
 */
export const describeSqon = (
	reading: SqonReading,
	{ isFlatField = isNeverKnownFlat }: SqonDescriptionOptions = {},
): SqonDescription =>
	foldSqon<SqonDescription>(reading, {
		group: (visit, children) => describeGroup(reading, visit, children),
		leaf: (visit) => describeLeaf(visit, isFlatField),
	});
