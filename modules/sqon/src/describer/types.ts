import type { SqonScalar } from '#schema/index.js';

/**
 * What follows a leaf's field name, chosen by its canonical operator. `asWritten` shows the operator as the SQON
 * writes it, for an operator with no words of its own, and for `not-in` or `some-not-in` on a field not known to
 * be flat. Every other phrase has its words in `SQON_DESCRIPTION_WORDS`.
 */
export type SqonLeafPhrase = 'asWritten' | 'has' | 'hasAllOf' | 'is' | 'isNoneOf' | 'isNot' | 'isOneOf';

/**
 * What a group requires of its children. `and` and `or` stand between them; `noneOf`, `notAllOf` and `not` come
 * before them, as a `not` is worded.
 */
export type SqonGroupWords = 'and' | 'noneOf' | 'not' | 'notAllOf' | 'or';

/**
 * How a pivot reads after its group or leaf: `same` as "on the same <path> item", where one nested item has to meet
 * all of the conditions, and `any` as "on any <path> item", where any one item meeting one of them counts.
 */
export type SqonPivotScope = 'any' | 'same';

/**
 * A pivot named after a group's conditions or a leaf's values: its path as written, and how it reads. A pivot is
 * named only where it changes what the SQON means: over a condition on a field within its path other than a
 * `some-not-in`, which no pivot narrows, and never for `''` or `'.'`, which name no nested field. Its group is tested
 * one item of its path at a time, and its conditions on the path must be met by that same item.
 */
export type SqonDescribedPivot = Readonly<{
	/**
	 * True where the conditions this pivot is named over can be met where its path holds no item, which its words then
	 * say: ", or with no <path> item", or ", nor with no <path> item" after a `not`. False where they need an item of
	 * the path.
	 */
	metWithNoItem: boolean;
	path: string;
	scope: SqonPivotScope;
}>;

/** One leaf, as words: its field names, the phrase after them, and its values. */
export type SqonLeafDescription = Readonly<{
	/** The fields tested, as written: one, or several for a `wildcard`. */
	fieldNames: readonly string[];
	/** The leaf's visit index in the reading it was described from. */
	index: number;
	kind: 'leaf';
	phrase: SqonLeafPhrase;
	/**
	 * The leaf's own pivot, where it changes what the leaf means: on an `all` of several values on a field within
	 * the pivot's path, which one nested item then has to hold together. Empty otherwise.
	 */
	pivots: readonly SqonDescribedPivot[];
	/** The leaf's values as a list, one value given alone included. */
	values: readonly SqonScalar[];
	/** The operator as the SQON writes it, alias or not, shown when `phrase` is `asWritten`. */
	writtenOp: string;
}>;

/**
 * One group, as words: what it requires of its children, and the pivots named after them. A group with no children
 * matches every document, whatever its words, and reads "( matches anything )".
 */
export type SqonGroupDescription = Readonly<{
	/** False only for a root `and` or `or` naming no pivot, whose conditions are the whole description. */
	bracketed: boolean;
	/**
	 * The conditions within the group's brackets, in written order. For a `not` whose only node is an `and` or an
	 * `or` holding nodes, these are that group's nodes, so the brackets are not doubled.
	 */
	children: readonly SqonDescription[];
	/**
	 * The group's visit index in the reading it was described from; for an unwrapped `not`, the `not`'s own. A
	 * pivoted `not` split into an `and` of two `not`s gives all three its own index, and a pivoted `or` split into an
	 * `or` of its nodes within its path and the others gives both `or`s its own.
	 */
	index: number;
	kind: 'group';
	/**
	 * In reading order: an unwrapped group's pivot, then the `not`'s own. A pivot is named only when the group holds
	 * a condition on a field within its path, so never for a group with no conditions.
	 */
	pivots: readonly SqonDescribedPivot[];
	words: SqonGroupWords;
}>;

/** A SQON as words, as data: a tree of leaves and groups, so every consumer words a SQON the same way. */
export type SqonDescription = SqonGroupDescription | SqonLeafDescription;

/**
 * The English words for every phrase and group that has words, keyed as `SqonLeafPhrase` and `SqonGroupWords` are,
 * and for a pivot of each scope, `onTheSameItem` and `onAnyItem`, where `{path}` stands for the pivot's path. A pivot
 * marked `metWithNoItem` adds `orWithNoItem` after an `and` or an `or`, and `norWithNoItem` after a group worded "not",
 * "none of" or "not all of". A group with no nodes reads `matchesEverything` within its brackets, so it never reads as
 * an empty list of values, which matches nothing.
 */
export type SqonDescriptionWords = Readonly<
	Record<
		| Exclude<SqonLeafPhrase, 'asWritten'>
		| SqonGroupWords
		| 'matchesEverything'
		| 'norWithNoItem'
		| 'onAnyItem'
		| 'onTheSameItem'
		| 'orWithNoItem',
		string
	>
>;

/**
 * Options for `describeSqon`. `isFlatField` says whether a field is flat for certain, neither nested nor under a
 * nested field. Without it no field is known to be flat, so `not-in` and `some-not-in` read as written.
 */
export type SqonDescriptionOptions = Readonly<{ isFlatField?: (fieldName: string) => boolean }>;

/**
 * Options for `describeSqonAsText`: those of `describeSqon`, and how the text shows a field's name or pivot path, a
 * value, and the words. By default a string value is quoted, JSON-style, and so is a name or path holding anything
 * but letters, digits, `_`, `.` and `-`. `words` replaces any of `SQON_DESCRIPTION_WORDS`, such as for a translation,
 * which can place `{path}` anywhere in a pivot's words; an entry that is not a non-blank string keeps the default.
 */
export type SqonDescriptionTextOptions = SqonDescriptionOptions &
	Readonly<{
		fieldLabel?: (fieldName: string) => string;
		formatValue?: (value: SqonScalar) => string;
		words?: Partial<SqonDescriptionWords>;
	}>;
