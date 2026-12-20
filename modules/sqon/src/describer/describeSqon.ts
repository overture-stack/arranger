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

/** The group a `not` shows within its own brackets when its only node is an `and` or an `or` holding nodes. */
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

const holdsConditionWithin = (descriptions: readonly SqonDescription[], path: string): boolean =>
	descriptions.some((description) =>
		description.kind === 'leaf'
			? description.fieldNames.some((fieldName) => isWithin(fieldName, path))
			: holdsConditionWithin(description.children, path),
	);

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

// Only an `all` of several values changes meaning under its own pivot: one item must then hold them all.
const leafPivots = (visit: LeafVisit, fieldName: string, values: readonly SqonScalar[]): SqonDescribedPivot[] =>
	visit.op === 'all' && values.length > 1 && isPivotPath(visit.pivot) && isWithin(fieldName, visit.pivot)
		? [{ path: visit.pivot, scope: 'same' }]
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

const unwrappedGroupOf = (
	reading: SqonReading,
	visit: GroupVisit,
	children: readonly SqonDescription[],
): UnwrappedGroup | undefined => {
	const [onlyChildIndex, ...otherChildIndexes] = visit.childIndexes;
	const onlyChild = onlyChildIndex === undefined ? undefined : reading.visits[onlyChildIndex];
	const [onlyChildDescription] = children;

	return visit.op === 'not' &&
		otherChildIndexes.length === 0 &&
		onlyChild?.kind === 'group' &&
		onlyChild.op !== 'not' &&
		onlyChild.childIndexes.length > 0 &&
		onlyChildDescription?.kind === 'group'
		? { children: onlyChildDescription.children, op: onlyChild.op, pivot: onlyChild.pivot }
		: undefined;
};

const groupWords = (
	visit: GroupVisit,
	unwrapped: UnwrappedGroup | undefined,
	ownPivot: string | null,
): SqonGroupWords => {
	if (visit.op !== 'not') {
		return visit.op;
	}

	if (unwrapped) {
		return unwrapped.op === 'and' ? 'notAllOf' : 'noneOf';
	}

	if (visit.childIndexes.length > 1) {
		return ownPivot === null ? 'noneOf' : 'notAllOf';
	}

	return 'not';
};

// "none of" and "not" exclude a document where any one item meets one condition; the other words need one item to
// meet them all.
const pivotScope = (words: SqonGroupWords): SqonPivotScope => (words === 'noneOf' || words === 'not' ? 'any' : 'same');

const describeGroup = (
	reading: SqonReading,
	visit: GroupVisit,
	children: readonly SqonDescription[],
): SqonGroupDescription => {
	const unwrapped = unwrappedGroupOf(reading, visit, children);
	const shownChildren = unwrapped?.children ?? children;
	const ownPivot = scopingPivot(visit.pivot, shownChildren);
	const words = groupWords(visit, unwrapped, ownPivot);
	const pivotPaths = [scopingPivot(unwrapped?.pivot ?? null, shownChildren), ownPivot].filter(
		(pivot): pivot is string => pivot !== null,
	);

	return {
		bracketed: visit.parentIndex !== null || visit.op === 'not' || ownPivot !== null,
		children: shownChildren,
		index: visit.index,
		kind: 'group',
		pivots: pivotPaths.map((path) => ({ path, scope: pivotScope(words) })),
		words,
	};
};

/**
 * Describes a SQON in words, as data, by the rules in the package README's "Describing a SQON in words": each leaf
 * by its canonical operator, so an alias is worded as the operator it stands for, and each group by what it
 * requires. Every leaf of the reading appears once, in written order, under its visit index; a `not` whose only
 * node is an `and` or an `or` holding nodes holds that group's nodes in its place. A pivot is named, and changes a
 * `not`'s words, only where it scopes a condition on a field within its path; `''` and `'.'`
 * are no pivot. Never throws for a reading.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param options - `isFlatField` says whether a field is flat for certain; without it, `not-in` and
 *   `some-not-in` read as written.
 * @returns The root's description: a leaf for a SQON that is one leaf, otherwise a group.
 * @throws {TypeError} when `reading` was not returned by `readSqon`.
 */
export const describeSqon = (
	reading: SqonReading,
	{ isFlatField = isNeverKnownFlat }: SqonDescriptionOptions = {},
): SqonDescription =>
	foldSqon<SqonDescription>(reading, {
		group: (visit, children) => describeGroup(reading, visit, children),
		leaf: (visit) => describeLeaf(visit, isFlatField),
	});
