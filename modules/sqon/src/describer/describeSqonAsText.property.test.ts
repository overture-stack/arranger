import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { readSqon } from '#reader/index.js';

import { describeSqonAsText } from './describeSqonAsText.js';

/**
 * Generated SQONs hold names, values and pivots drawn from any string, mixed with the characters that reorder or hide
 * text when shown raw: bidi controls, zero-width characters, the line and paragraph separators, C0 and C1 controls,
 * and a format character beyond the first plane. Field names and values are also drawn plain, so names go unquoted.
 */
type GeneratedNode = { content: unknown; op: string; pivot?: string | null };

const INVISIBLE = /[\p{Cc}\p{Cf}\u2028\u2029]/u;

const hiding = fastCheck.constantFrom(
	'\u202a',
	'\u202b',
	'\u202c',
	'\u202d',
	'\u202e',
	'\u2066',
	'\u2067',
	'\u2068',
	'\u2069',
	'\u200b',
	'\u200e',
	'\u200f',
	'\ufeff',
	'\u2028',
	'\u2029',
	'\u0000',
	'\u001b',
	'\u007f',
	'\u0085',
	'\u009b',
	'\u{e0001}',
);

const anyText = fastCheck
	.array(fastCheck.oneof(hiding, fastCheck.string({ maxLength: 3, unit: 'binary' })), { maxLength: 4 })
	.map((parts) => parts.join(''));

const name = fastCheck.oneof(
	fastCheck.constantFrom('donors', 'donors.age', 'study'),
	anyText.filter((text) => text.length > 0),
);
const value = fastCheck.oneof(anyText, fastCheck.integer(), fastCheck.boolean());
const pivot = fastCheck.oneof(fastCheck.constant(null), fastCheck.constantFrom('donors'), name);

const leaf: fastCheck.Arbitrary<GeneratedNode> = fastCheck.oneof(
	fastCheck.record({
		content: fastCheck.record({ fieldName: name, value: fastCheck.array(value, { maxLength: 3 }) }),
		op: fastCheck.constantFrom('in', 'not-in', 'some-not-in', '!=', 'gte'),
		pivot,
	}),
	fastCheck.record({
		content: fastCheck.record({ fieldName: name, value: fastCheck.array(value, { maxLength: 3, minLength: 1 }) }),
		op: fastCheck.constant('all'),
		pivot,
	}),
	fastCheck.record({
		content: fastCheck.record({
			fieldNames: fastCheck.array(name, { maxLength: 2, minLength: 1 }),
			value: anyText,
		}),
		op: fastCheck.constantFrom('wildcard', 'filter'),
		pivot,
	}),
);

const sqonTree: fastCheck.Arbitrary<GeneratedNode> = fastCheck.letrec<{ group: GeneratedNode; node: GeneratedNode }>(
	(tie) => ({
		group: fastCheck.record({
			content: fastCheck.array(tie('node'), { maxLength: 3 }),
			op: fastCheck.constantFrom('and', 'not', 'or'),
			pivot,
		}),
		node: fastCheck.oneof({ depthSize: 'small', withCrossShrink: true }, leaf, tie('group')),
	}),
).node;

suite('describeSqonAsText (property-based)', () => {
	test('shows no control or format character, nor a line or paragraph separator, outside the words given', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, fastCheck.boolean(), (sqon, isFlat) => {
				// Given any SQON whose names, values and pivots may hold characters that reorder or hide text
				const reading = readSqon(sqon);

				// When it is described as text, with the default words, labels and formats
				const text = describeSqonAsText(reading, { isFlatField: () => isFlat });

				// Then none of those characters appears raw
				assert.equal(INVISIBLE.test(text), false, JSON.stringify(text));
			}),
			{ numRuns: 3000 },
		);
	});
});
