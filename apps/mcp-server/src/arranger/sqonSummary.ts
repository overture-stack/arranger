import { describeSqonAsText, isGroupNode, readSqon, type SqonNode } from '@overture-stack/sqon';

/** The slice of a catalogue's field metadata the summary needs: each field's display name and type, by field name. */
export type SummaryFields = Record<string, { displayName: string; type: string }>;

/**
 * Whether the catalogue settles that a field is flat: it lists the field and every field enclosing it, and none of
 * them is `nested`. Anything it leaves unsettled is not flat, so `not-in` and `some-not-in` keep their own names
 * wherever they might mean different things.
 */
const isFlatFieldIn =
	(fields: SummaryFields): ((fieldName: string) => boolean) =>
	(fieldName) => {
		const steps = fieldName.split('.');

		return steps.every((_step, position) => {
			const type = fields[steps.slice(0, position + 1).join('.')]?.type;
			return typeof type === 'string' && type !== 'nested';
		});
	};

/**
 * Renders a SQON as one line of plain English for the model to read back before the query runs, worded as
 * `describeSqonAsText` words it for every consumer, with each field and pivot path labelled by its display name.
 *
 * Describes the final SQON rather than the conditions that produced it: `reduceSqon` merges conditions on the same field
 * and operator, so the summary has to describe what will actually be queried. A root group holding nothing matches
 * every document, and says so.
 *
 * @param sqon - The built SQON.
 * @param fields - Catalogue field metadata: display names label fields, and types settle which fields are flat.
 * @example
 * ```ts
 * summarizeSqon(sqon, fields);
 * // 'Study is one of ( "A", "B" ) and Biological Sex is "Male" and not ( Age gt 70 )'
 * ```
 * @returns A plain-English summary of the provided SQON.
 * @throws {SqonReadError} when `sqon` is outside SQON's schema.
 */
export const summarizeSqon = (sqon: SqonNode, fields: SummaryFields = {}): string =>
	isGroupNode(sqon) && sqon.content.length === 0
		? 'no filters (matches every document)'
		: describeSqonAsText(readSqon(sqon), {
				fieldLabel: (fieldName) => fields[fieldName]?.displayName || fieldName,
				isFlatField: isFlatFieldIn(fields),
			});

/**
 * Counts the conditions in a SQON. Used to detect that `reduceSqon` merged conditions, so
 * the response can say so instead of silently returning fewer conditions than the caller submitted.
 * @param sqon - The built SQON.
 * @returns The number of conditions in the SQON.
 */
export const countFilterConditions = (sqon: SqonNode): number =>
	isGroupNode(sqon) ? sqon.content.reduce((total, child) => total + countFilterConditions(child), 0) : 1;
