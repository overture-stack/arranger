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

const asIs = (fieldName: string): string => fieldName;

const inBrackets = (parts: readonly string[]): string => (parts.length > 0 ? `( ${parts.join(', ')} )` : '( )');

const pivotText = ({ path, scope }: SqonDescribedPivot, words: SqonDescriptionWords): string =>
	words[scope === 'same' ? 'onTheSameItem' : 'onAnyItem'].split('{path}').join(path);

const leafText = (
	{ fieldNames, phrase, pivots, values, writtenOp }: SqonLeafDescription,
	{ fieldLabel, formatValue, words }: TextFormat,
): string => {
	const labels = fieldNames.map(fieldLabel);
	const formattedValues = values.map(formatValue);

	return [
		labels.length > 1 ? inBrackets(labels) : labels.join(''),
		phrase === 'asWritten' ? writtenOp : words[phrase],
		formattedValues.length === 1 ? formattedValues.join('') : inBrackets(formattedValues),
		...pivots.map((pivot) => pivotText(pivot, words)),
	]
		.filter((part) => part !== '')
		.join(' ');
};

const groupText = (
	{ bracketed, pivots, words: groupWords }: SqonGroupDescription,
	childTexts: readonly string[],
	format: TextFormat,
): string => {
	if (groupWords === 'and' || groupWords === 'or') {
		const joined = childTexts.join(` ${format.words[groupWords]} `);
		return bracketed
			? [
					childTexts.length > 0 ? `( ${joined} )` : '( )',
					...pivots.map((pivot) => pivotText(pivot, format.words)),
				].join(' ')
			: joined;
	}

	return [
		format.words[groupWords],
		inBrackets(childTexts),
		...pivots.map((pivot) => pivotText(pivot, format.words)),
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
 * it has exactly one, and each pivot after its group or leaf as "on the same <path> item" or "on any <path> item". A
 * SQON whose root is a group with no nodes requires nothing, so it describes as the empty string.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param options - `isFlatField` as for `describeSqon`; `fieldLabel` and `formatValue` show a field name and a
 *   value, as written and through `String` by default; `words` replaces any of `SQON_DESCRIPTION_WORDS`.
 * @returns The description, as text.
 * @throws {TypeError} when `reading` was not returned by `readSqon`.
 */
export const describeSqonAsText = (
	reading: SqonReading,
	{ fieldLabel = asIs, formatValue = String, isFlatField, words = {} }: SqonDescriptionTextOptions = {},
): string => {
	const description = describeSqon(reading, { isFlatField });
	const [root] = reading.visits;
	const requiresNothing = root?.kind === 'group' && root.childIndexes.length === 0;

	return requiresNothing
		? ''
		: descriptionText(description, { fieldLabel, formatValue, words: { ...SQON_DESCRIPTION_WORDS, ...words } });
};
