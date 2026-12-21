import type { SqonReading } from '#reader/index.js';
import type { SqonScalar } from '#schema/index.js';

import { SQON_DESCRIPTION_WORDS } from './constants.js';
import { describeSqon } from './describeSqon.js';
import type {
	SqonDescribedPivot,
	SqonDescription,
	SqonDescriptionTextOptions,
	SqonDescriptionWords,
	SqonGroupDescription,
	SqonLeafDescription,
} from './types.js';

type TextFormat = Readonly<{
	fieldLabel: (fieldName: string) => string;
	formatValue: (value: SqonScalar) => string;
	words: SqonDescriptionWords;
}>;

// Quoting keeps a name or value from reading as part of the words around it, as `a is "1 or b is 2"` would without
const PLAIN_NAME = /^[A-Za-z0-9_.-]+$/;

// JSON escapes C0 controls but passes these through raw: C1 and DEL controls, format characters such as bidi controls
// and zero-width spaces, and the line and paragraph separators. Raw, they reorder or hide text around them.
const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/gu;

const unicodeEscape = (character: string): string =>
	character
		.split('')
		.map((codeUnit) => `\\u${codeUnit.charCodeAt(0).toString(16).padStart(4, '0')}`)
		.join('');

const quoted = (text: string): string => JSON.stringify(text).replace(INVISIBLE, unicodeEscape);

const quotedWhereNeeded = (name: string): string => (PLAIN_NAME.test(name) ? name : quoted(name));

const quotedIfText = (value: SqonScalar): string => (typeof value === 'string' ? quoted(value) : String(value));

const inBrackets = (parts: readonly string[]): string => (parts.length > 0 ? `( ${parts.join(', ')} )` : '( )');

const withPath = (wording: string, path: string, { fieldLabel }: TextFormat): string =>
	wording.split('{path}').join(fieldLabel(path));

// A marked pivot ends with ", or with no <path> item" after an `and`, an `or` or a leaf, and ", nor …" after a `not`
const pivotText = ({ metWithNoItem, path, scope }: SqonDescribedPivot, format: TextFormat, isNegated = false): string =>
	withPath(format.words[scope === 'same' ? 'onTheSameItem' : 'onAnyItem'], path, format) +
	(metWithNoItem ? withPath(format.words[isNegated ? 'norWithNoItem' : 'orWithNoItem'], path, format) : '');

// A word given as anything but text with something in it, such as `undefined` or a blank string, keeps the default,
// so a translation never drops words that carry meaning, nor brings back an empty group's "( )"
const withDefaults = (words: Partial<SqonDescriptionWords> | undefined): SqonDescriptionWords => ({
	...SQON_DESCRIPTION_WORDS,
	...Object.fromEntries(
		Object.entries(words ?? {}).filter(([, word]) => typeof word === 'string' && word.trim() !== ''),
	),
});

const leafText = (
	{ fieldNames, phrase, pivots, values, writtenOp }: SqonLeafDescription,
	format: TextFormat,
): string => {
	const labels = fieldNames.map(format.fieldLabel);
	const formattedValues = values.map(format.formatValue);

	return [
		labels.length > 1 ? inBrackets(labels) : labels.join(''),
		phrase === 'asWritten' ? writtenOp : format.words[phrase],
		formattedValues.length === 1 ? formattedValues.join('') : inBrackets(formattedValues),
		...pivots.map((pivot) => pivotText(pivot, format)),
	]
		.filter((part) => part !== '')
		.join(' ');
};

const groupText = (
	{ bracketed, pivots, words: groupWords }: SqonGroupDescription,
	childTexts: readonly string[],
	format: TextFormat,
): string => {
	// An empty group matches every document whatever its words, so it shows these in place of them, never "( )", which
	// would read as an empty list of values
	if (childTexts.length === 0) {
		return `( ${format.words.matchesEverything} )`;
	}

	if (groupWords === 'and' || groupWords === 'or') {
		const joined = childTexts.join(` ${format.words[groupWords]} `);
		return bracketed ? [`( ${joined} )`, ...pivots.map((pivot) => pivotText(pivot, format))].join(' ') : joined;
	}

	return [
		format.words[groupWords],
		inBrackets(childTexts),
		...pivots.map((pivot) => pivotText(pivot, format, true)),
	].join(' ');
};

const descriptionText = (description: SqonDescription, format: TextFormat): string =>
	description.kind === 'leaf'
		? leafText(description, format)
		: groupText(
				description,
				description.children.map((child) => descriptionText(child, format)),
				format,
			);

/**
 * Describes a SQON as one line of plain text, worded as `describeSqon` describes it: each group's conditions within
 * brackets but the root `and` or `or`'s, commas between a `not`'s conditions, a leaf's values within brackets unless
 * it has exactly one, and each pivot after its group or leaf as "on the same <path> item" or "on any <path> item". An
 * empty group reads "( matches anything )", whatever its operator. A SQON whose root is a group with no nodes requires nothing, so it
 * describes as the empty string.
 *
 * By default a string value is quoted, JSON-style, so a quote within it is escaped, while a number or a boolean shows
 * as `String` gives it; and a field name or pivot path holding anything but letters, digits, `_`, `.` and `-` is
 * quoted the same way. Within the quotes, every control and format character, such as a bidi control or a
 * zero-width space, and the line and paragraph separators, are escaped as `\uXXXX`. So no value or name reads as
 * part of the words around it, reorders the text after it, or hides what it holds.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param options - `isFlatField` as for `describeSqon`; `fieldLabel` shows a field name, and each pivot's path;
 *   `formatValue` shows a value; `words` replaces any of `SQON_DESCRIPTION_WORDS`, and an entry given as anything
 *   but a non-blank string, such as `undefined` or `''`, keeps the default.
 * @returns The description, as text.
 * @throws {TypeError} when `reading` was not returned by `readSqon`.
 */
export const describeSqonAsText = (
	reading: SqonReading,
	{ fieldLabel = quotedWhereNeeded, formatValue = quotedIfText, isFlatField, words }: SqonDescriptionTextOptions = {},
): string => {
	const description = describeSqon(reading, { isFlatField });
	const [root] = reading.visits;
	const requiresNothing = root?.kind === 'group' && root.childIndexes.length === 0;

	return requiresNothing ? '' : descriptionText(description, { fieldLabel, formatValue, words: withDefaults(words) });
};
