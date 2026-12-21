import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { readSqon } from '#reader/index.js';

import { SQON_DESCRIPTION_WORDS } from './constants.js';
import { describeSqonAsText } from './describeSqonAsText.js';
import type { SqonDescriptionTextOptions } from './types.js';

type TestLeaf = { content: Record<string, unknown>; op: string; pivot?: string | null };
type TestGroup = { content: TestNode[]; op: 'and' | 'not' | 'or'; pivot?: string | null };
type TestNode = TestGroup | TestLeaf;

const condition = (fieldName: string, value: unknown, op = 'in'): TestLeaf => ({ content: { fieldName, value }, op });

const textOf = (sqon: TestNode, options?: SqonDescriptionTextOptions): string =>
	describeSqonAsText(readSqon(sqon), options);

// The fields of the SQONViewer's tests: `status` flat, and `specimens.tissue` under a nested field.
const isFlatField = (fieldName: string): boolean => fieldName === 'status' || fieldName === 'donor.status';

const alive = condition('donor.status', ['alive']);
const female = condition('donor.sex', ['F']);
const over90 = condition('donor.age', [90], '>=');
// Fields within the nested `donors`, and within `donors.specimens` under it, so a pivot on either path scopes them
const donorsAlive = condition('donors.status', ['alive']);
const donorsFemale = condition('donors.sex', ['F']);
const deceased = condition('donors.status', ['deceased']);
const donorsOver90 = condition('donors.age', [90], '>=');
const lung = condition('donors.specimens.tissue', ['lung']);
const large = condition('donors.specimens.size', [90], '>=');

suite('describeSqonAsText', () => {
	suite("matches the SQONViewer's text for the same SQON, values shown as its bubbles show them", () => {
		// The viewer's bubbles show each value as it is, so these compare with String in place of the quoting default
		const viewerTextOf = (sqon: TestNode, options: SqonDescriptionTextOptions = {}): string =>
			textOf(sqon, { ...options, formatValue: String });

		// Each SQON and the text the SQONViewer's own tests expect of it, after its Clear button
		const shown: [name: string, sqon: TestNode, expected: string][] = [
			['a single condition', condition('donor.sex', ['F']), 'donor.sex is F'],
			['a single range condition', condition('donor.age', [5], '>='), 'donor.age >= 5'],
			['a single condition with two values', condition('donor.sex', ['F', 'M']), 'donor.sex is one of ( F, M )'],
			[
				'an and of two',
				{ content: [female, condition('donor.status', ['alive'])], op: 'and' },
				'donor.sex is F and donor.status is alive',
			],
			[
				'an or of two',
				{ content: [female, condition('donor.status', ['alive'])], op: 'or' },
				'donor.sex is F or donor.status is alive',
			],
			['an and of one', { content: [female], op: 'and' }, 'donor.sex is F'],
			['= with one value', condition('donor.sex', ['F'], '='), 'donor.sex is F'],
			['= with two values', condition('donor.sex', ['F', 'M'], '='), 'donor.sex is one of ( F, M )'],
			['!= on a field not known to be flat', condition('donor.sex', ['F'], '!='), 'donor.sex != F'],
			[
				'an empty group among conditions',
				{ content: [female, { content: [], op: 'and' }], op: 'or' },
				'donor.sex is F or ( matches anything )',
			],
			[
				'a nested or',
				{
					content: [
						female,
						{
							content: [condition('donor.status', ['alive']), condition('donor.age', [5], '>=')],
							op: 'or',
						},
					],
					op: 'and',
				},
				'donor.sex is F and ( donor.status is alive or donor.age >= 5 )',
			],
			[
				'groups nested more than one deep',
				{
					content: [
						condition('a', ['1']),
						{
							content: [
								condition('b', ['2']),
								{ content: [condition('c', ['3']), condition('d', ['4'])], op: 'or' },
							],
							op: 'and',
						},
					],
					op: 'or',
				},
				'a is 1 or ( b is 2 and ( c is 3 or d is 4 ) )',
			],
			[
				'the same condition twice',
				{
					content: [
						{ content: [condition('a', ['1']), condition('b', ['2'])], op: 'and' },
						{ content: [condition('a', ['1']), condition('c', ['3'])], op: 'and' },
					],
					op: 'or',
				},
				'( a is 1 and b is 2 ) or ( a is 1 and c is 3 )',
			],
			[
				'a not of three',
				{ content: [alive, female, over90], op: 'not' },
				'none of ( donor.status is alive, donor.sex is F, donor.age >= 90 )',
			],
			[
				'a pivoted not of two',
				{ content: [donorsAlive, donorsFemale], op: 'not', pivot: 'donors' },
				'not all of ( donors.status is alive, donors.sex is F ) on the same donors item',
			],
			[
				'a not beside a condition',
				{ content: [female, { content: [alive, over90], op: 'not' }], op: 'and' },
				'donor.sex is F and none of ( donor.status is alive, donor.age >= 90 )',
			],
			[
				'a not of an and',
				{ content: [{ content: [alive, female], op: 'and' }], op: 'not' },
				'not all of ( donor.status is alive, donor.sex is F )',
			],
			[
				'a not of an or',
				{ content: [{ content: [alive, female], op: 'or' }], op: 'not' },
				'none of ( donor.status is alive, donor.sex is F )',
			],
			[
				'a not of a pivoted and',
				{ content: [{ content: [donorsAlive, donorsFemale], op: 'and', pivot: 'donors' }], op: 'not' },
				'not all of ( donors.status is alive, donors.sex is F ) on the same donors item',
			],
			[
				'a pivoted not of a pivoted and',
				{
					content: [{ content: [lung, large], op: 'and', pivot: 'donors.specimens' }],
					op: 'not',
					pivot: 'donors',
				},
				'not all of ( donors.specimens.tissue is lung, donors.specimens.size >= 90 ) on the same donors.specimens item on the same donors item',
			],
			[
				'a pivoted not of an or',
				{ content: [{ content: [deceased, donorsOver90], op: 'or' }], op: 'not', pivot: 'donors' },
				'none of ( donors.status is deceased, donors.age >= 90 ) on any donors item',
			],
			[
				'a pivoted not of two',
				{ content: [deceased, donorsOver90], op: 'not', pivot: 'donors' },
				'not all of ( donors.status is deceased, donors.age >= 90 ) on the same donors item',
			],
			[
				'a pivoted not of one',
				{ content: [deceased], op: 'not', pivot: 'donors' },
				'not ( donors.status is deceased ) on any donors item',
			],
			[
				'a pivoted not of a not',
				{ content: [{ content: [deceased], op: 'not' }], op: 'not', pivot: 'donors' },
				'not ( not ( donors.status is deceased ) ) on any donors item, nor with no donors item',
			],
			[
				'a not of a pivoted or',
				{ content: [{ content: [deceased, donorsOver90], op: 'or', pivot: 'donors' }], op: 'not' },
				'none of ( donors.status is deceased, donors.age >= 90 ) on any donors item',
			],
			[
				'a pivoted not of a pivoted or',
				{
					content: [{ content: [lung, large], op: 'or', pivot: 'donors.specimens' }],
					op: 'not',
					pivot: 'donors',
				},
				'none of ( donors.specimens.tissue is lung, donors.specimens.size >= 90 ) on any donors.specimens item on any donors item',
			],
			[
				'a pivoted and',
				{ content: [deceased, donorsOver90], op: 'and', pivot: 'donors' },
				'( donors.status is deceased and donors.age >= 90 ) on the same donors item',
			],
			[
				'a pivoted or',
				{ content: [deceased, donorsOver90], op: 'or', pivot: 'donors' },
				'( donors.status is deceased or donors.age >= 90 ) on the same donors item',
			],
			['a not of one', { content: [female], op: 'not' }, 'not ( donor.sex is F )'],
			[
				'a not of a not of two',
				{ content: [{ content: [alive, female], op: 'not' }], op: 'not' },
				'not ( none of ( donor.status is alive, donor.sex is F ) )',
			],
			[
				'a not of a not of an and',
				{ content: [{ content: [{ content: [alive, female], op: 'and' }], op: 'not' }], op: 'not' },
				'not ( not all of ( donor.status is alive, donor.sex is F ) )',
			],
			[
				'a not of a condition and an or',
				{ content: [alive, { content: [female, over90], op: 'or' }], op: 'not' },
				'none of ( donor.status is alive, ( donor.sex is F or donor.age >= 90 ) )',
			],
			[
				'a not of an empty or',
				{ content: [{ content: [], op: 'or' }], op: 'not' },
				'not ( ( matches anything ) )',
			],
			[
				'a pivoted and at the root',
				{ content: [donorsAlive, donorsFemale], op: 'and', pivot: 'donors' },
				'( donors.status is alive and donors.sex is F ) on the same donors item',
			],
			[
				'a nested pivoted or',
				{
					content: [
						{ content: [donorsAlive, donorsFemale], op: 'or', pivot: 'donors' },
						condition('donor.age', [90], '>='),
					],
					op: 'and',
				},
				'( donors.status is alive or donors.sex is F ) on the same donors item and donor.age >= 90',
			],
			[
				'an empty pivoted group',
				{ content: [female, { content: [], op: 'or', pivot: 'donors' }], op: 'and' },
				'donor.sex is F and ( matches anything )',
			],
			[
				'a pivot that is a path',
				{ content: [lung, large], op: 'or', pivot: 'donors.specimens' },
				'( donors.specimens.tissue is lung or donors.specimens.size >= 90 ) on the same donors.specimens item',
			],
			[
				"a not pivoted outside its fields' path",
				{ content: [alive, female], op: 'not', pivot: 'donors' },
				'none of ( donor.status is alive, donor.sex is F )',
			],
			[
				'a pivoted all of two values',
				{ content: { fieldName: 'donors.tags', value: ['x', 'y'] }, op: 'all', pivot: 'donors' },
				'donors.tags has all of ( x, y ) on the same donors item',
			],
			['a condition with no values', condition('status', []), 'status is one of ( )'],
			[
				'an empty not beside a condition',
				{ content: [condition('a', ['1']), { content: [], op: 'not' }], op: 'and' },
				'a is 1 and ( matches anything )',
			],
			[
				'a pivoted not holding a condition outside its path',
				{ content: [condition('p.a', ['1']), condition('b', ['2'])], op: 'not', pivot: 'p' },
				'not ( p.a is 1 ) on any p item and not ( b is 2 )',
			],
			[
				'a pivoted or holding a condition outside its path',
				{ content: [condition('p.a', ['1']), condition('b', ['2'])], op: 'or', pivot: 'p' },
				'( p.a is 1 ) on the same p item or b is 2',
			],
			[
				'a pivoted not holding a condition outside its path, inside an or',
				{
					content: [
						condition('x', ['0']),
						{ content: [condition('p.a', ['1']), condition('b', ['2'])], op: 'not', pivot: 'p' },
					],
					op: 'or',
				},
				'x is 0 or ( not ( p.a is 1 ) on any p item and not ( b is 2 ) )',
			],
		];

		shown.forEach(([name, sqon, expected]) => {
			test(`for ${name}`, () => {
				// Given a SQON from the SQONViewer's tests, which give no mapping
				// When it is described as text
				const text = viewerTextOf(sqon);

				// Then the text is the viewer's
				assert.equal(text, expected);
			});
		});

		const byOperator: [op: string, values: unknown[], fieldName: string, expected: string][] = [
			['in', ['F'], 'status', 'status is F'],
			['in', ['F', 'M'], 'status', 'status is one of ( F, M )'],
			['==', ['F', 'M'], 'status', 'status is one of ( F, M )'],
			['===', ['F'], 'status', 'status is F'],
			['all', ['x'], 'status', 'status has x'],
			['all', ['x', 'y'], 'status', 'status has all of ( x, y )'],
			['not-in', ['F'], 'status', 'status is not F'],
			['not-in', ['F', 'M'], 'status', 'status is none of ( F, M )'],
			['some-not-in', ['F'], 'status', 'status is not F'],
			['some-not-in', ['F', 'M'], 'status', 'status is none of ( F, M )'],
			['!=', ['F'], 'status', 'status is not F'],
			['!==', ['F', 'M'], 'status', 'status is none of ( F, M )'],
			['not-in', ['F'], 'specimens.tissue', 'specimens.tissue not-in F'],
			['not-in', ['F', 'M'], 'specimens.tissue', 'specimens.tissue not-in ( F, M )'],
			['some-not-in', ['F'], 'specimens.tissue', 'specimens.tissue some-not-in F'],
			['some-not-in', ['F', 'M'], 'specimens.tissue', 'specimens.tissue some-not-in ( F, M )'],
			['!=', ['F'], 'specimens.tissue', 'specimens.tissue != F'],
			['!==', ['F', 'M'], 'specimens.tissue', 'specimens.tissue !== ( F, M )'],
			['>=', ['F'], 'status', 'status >= F'],
			['<', ['F'], 'status', 'status < F'],
			['gt', ['F'], 'status', 'status gt F'],
			['lte', ['F'], 'status', 'status lte F'],
			['between', [5, 9], 'status', 'status between ( 5, 9 )'],
		];

		byOperator.forEach(([op, values, fieldName, expected]) => {
			test(`for ${op} with ${values.length} value(s) on ${fieldName}`, () => {
				// Given a condition on a field the caller says is flat, or is not
				// When it is described as text
				const text = viewerTextOf(condition(fieldName, values, op), { isFlatField });

				// Then the text is the viewer's for the same mapping
				assert.equal(text, expected);
			});
		});

		test('for not-in under an enclosing field the caller says is not nested', () => {
			// Given a not-in on a field the caller says is flat
			// When it is described as text
			const text = viewerTextOf(condition('donor.status', ['F'], 'not-in'), { isFlatField });

			// Then it reads in words
			assert.equal(text, 'donor.status is not F');
		});
	});

	suite('where the viewer chooses its own look', () => {
		test('shows every value, where the viewer hides all but two behind a button', () => {
			// Given a condition of three values
			// When it is described as text
			const text = textOf(condition('status', ['A', 'B', 'C']));

			// Then every value is in the brackets
			assert.equal(text, 'status is one of ( "A", "B", "C" )');
		});

		test('names every field of a wildcard, in brackets when there are several', () => {
			// Given wildcards on one field and on two
			const one = textOf({ content: { fieldNames: ['donor.id'], value: 'AB*' }, op: 'filter' });
			const two = textOf({ content: { fieldNames: ['donor.id', 'donor.name'], value: 'AB*' }, op: 'wildcard' });

			// When they are described as text
			// Then each names its fields, followed by the operator as written and the pattern
			assert.equal(one, 'donor.id filter "AB*"');
			assert.equal(two, '( donor.id, donor.name ) wildcard "AB*"');
		});

		test('is empty for a root group with no nodes, which requires nothing', () => {
			// Given empty root groups of each operator, one of them pivoted
			// When they are described as text
			// Then each is the empty string, where the viewer shows its empty message
			assert.equal(textOf({ content: [], op: 'and' }), '');
			assert.equal(textOf({ content: [], op: 'or' }), '');
			assert.equal(textOf({ content: [], op: 'not' }), '');
			assert.equal(textOf({ content: [], op: 'and', pivot: 'donors' }), '');
		});
	});

	suite('a leaf with no values', () => {
		test('shows an empty list of values within brackets, after the words for several', () => {
			// Given an in, a not-in on a flat field, and a not-in on a field not known to be flat, each with no values
			const inNothing = textOf(condition('status', []));
			const notInNothing = textOf(condition('status', [], 'not-in'), { isFlatField });
			const asWritten = textOf(condition('specimens.tissue', [], 'not-in'), { isFlatField });

			// When they are described as text
			// Then each list stands empty in its brackets
			assert.equal(inNothing, 'status is one of ( )');
			assert.equal(notInNothing, 'status is none of ( )');
			assert.equal(asWritten, 'specimens.tissue not-in ( )');
		});
	});

	suite('a group with no nodes', () => {
		test('reads as matching everything, never as the empty list of a leaf with no values', () => {
			// Given an and of an in with no values, which matches nothing, and an empty or, which matches everything
			// When it is described as text
			const text = textOf({ content: [condition('status', []), { content: [], op: 'or' }], op: 'and' });

			// Then the two read differently
			assert.equal(text, 'status is one of ( ) and ( matches anything )');
		});

		test('takes its words from those given, such as a translation', () => {
			// Given an or of a condition and an empty and, and words replacing those for an empty group
			// When it is described as text
			const text = textOf(
				{ content: [female, { content: [], op: 'and' }], op: 'or' },
				{ words: { matchesEverything: 'correspond à tout' } },
			);

			// Then the empty group's brackets hold the words given
			assert.equal(text, 'donor.sex is "F" or ( correspond à tout )');
		});
	});

	suite('a pivot whose group can hold with no item', () => {
		const mixedOr = { content: [condition('p.a', ['1']), condition('b', ['2'])], op: 'or' as const };

		test('reads ", or with no <path> item" after an and or an or', () => {
			// Given a pivoted or over a mixed or, and a pivoted and over a not of a condition on the path
			const pivotedOr = textOf({ content: [mixedOr], op: 'or', pivot: 'p' });
			const pivotedAnd = textOf({
				content: [{ content: [condition('p.a', ['1'])], op: 'not' }],
				op: 'and',
				pivot: 'p',
			});

			// When they are described as text
			// Then each pivot is followed by its marker words
			assert.equal(pivotedOr, '( ( p.a is "1" or b is "2" ) ) on the same p item, or with no p item');
			assert.equal(pivotedAnd, '( not ( p.a is "1" ) ) on the same p item, or with no p item');
		});

		test('reads ", nor with no <path> item" after a not', () => {
			// Given a pivoted not over a mixed or
			// When it is described as text
			const text = textOf({ content: [mixedOr], op: 'not', pivot: 'p' });

			// Then the pivot is followed by the not's marker words
			assert.equal(text, 'none of ( p.a is "1", b is "2" ) on any p item, nor with no p item');
		});

		test('places the path where the words given put it, labelled as a field name is', () => {
			// Given a pivoted or over a mixed or on a path holding a space, and words putting the path first
			const text = textOf(
				{
					content: [{ content: [condition('my p.a', ['1']), condition('b', ['2'])], op: 'or' }],
					op: 'or',
					pivot: 'my p',
				},
				{ words: { orWithNoItem: ' [{path}: or none]' } },
			);

			// When it is described as text
			// Then the marker words carry the quoted path where they put it
			assert.equal(text, '( ( "my p.a" is "1" or b is "2" ) ) on the same "my p" item ["my p": or none]');
		});
	});

	suite('options', () => {
		test('quotes a string value by default, and shows a number or a boolean as it is', () => {
			// Given values that are a number, a boolean and a string
			// When they are described as text
			const text = textOf(condition('flag', [1, true, 'x']));

			// Then the string alone is quoted
			assert.equal(text, 'flag is one of ( 1, true, "x" )');
		});

		test('quotes a value holding words, so it cannot read as more conditions, and escapes its own quotes', () => {
			// Given values written to look like the words around them, one holding a quote and a backslash
			const disguised = textOf(condition('a', ['1 or b is 2']));
			const quoting = textOf(condition('a', ['say "hi" \\ bye', 'x']));

			// When they are described as text
			// Then each is one quoted value, its quotes and backslash escaped
			assert.equal(disguised, 'a is "1 or b is 2"');
			assert.equal(quoting, 'a is one of ( "say \\"hi\\" \\\\ bye", "x" )');
		});

		test('escapes control and format characters within quotes, so none reorders or hides the text', () => {
			// Given a value holding a right-to-left override, a zero-width space, the line and paragraph separators, a
			// C1 control, DEL and a format character beyond the first plane, on a field and under a pivot holding an
			// override too
			const text = textOf({
				content: [
					condition('a\u202eb.c', ['x\u202ey', 'z\u200b', '\u2028\u2029\u0085\u007f', '\u{E0001}']),
					condition('a\u202eb.d', ['tab\there']),
				],
				op: 'and',
				pivot: 'a\u202eb',
			});

			// When it is described as text
			// Then each shows as its escape, as JSON shows the controls it escapes itself
			assert.equal(
				text,
				'( "a\\u202eb.c" is one of ( "x\\u202ey", "z\\u200b", "\\u2028\\u2029\\u0085\\u007f", "\\udb40\\udc01" ) and "a\\u202eb.d" is "tab\\there" ) on the same "a\\u202eb" item',
			);
		});

		test('shows an empty string value as a quoted empty string, rather than nothing', () => {
			// Given a condition on an empty string, alone and beside another value
			const alone = textOf(condition('status', ['']));
			const beside = textOf(condition('status', ['', 'x']));

			// When they are described as text
			// Then the empty string shows
			assert.equal(alone, 'status is ""');
			assert.equal(beside, 'status is one of ( "", "x" )');
		});

		test('quotes a field name or pivot path holding anything but letters, digits, _, . and -', () => {
			// Given conditions on plain names and on names holding a space, a quote and a bracket, one under a pivot
			const plain = textOf(condition('donor_2.sub-type.A9', [1]));
			const spaced = textOf(condition('donor status', [1]));
			const pivoted = textOf({ content: [condition('the items.name', ['a'])], op: 'not', pivot: 'the items' });
			const bracketed = textOf({
				content: { fieldNames: ['a', 'b ( c'], value: 'x*' },
				op: 'wildcard',
			});

			// When they are described as text
			// Then only the names holding something else are quoted
			assert.equal(plain, 'donor_2.sub-type.A9 is 1');
			assert.equal(spaced, '"donor status" is 1');
			assert.equal(pivoted, 'not ( "the items.name" is "a" ) on any "the items" item');
			assert.equal(bracketed, '( a, "b ( c" ) wildcard "x*"');
		});

		test('shows each field name and each value through the functions given', () => {
			// Given a SQON over two fields, one of them a wildcard over two more
			const sqon: TestNode = {
				content: [
					condition('donor.sex', ['F', 'M']),
					{ content: { fieldNames: ['donor.id', 'donor.name'], value: 'AB*' }, op: 'wildcard' },
				],
				op: 'and',
			};

			// When it is described with a label and a format
			const text = textOf(sqon, {
				fieldLabel: (fieldName) => fieldName.toUpperCase(),
				formatValue: (value) => `<${String(value)}>`,
			});

			// Then every field name and every value went through them
			assert.equal(text, 'DONOR.SEX is one of ( <F>, <M> ) and ( DONOR.ID, DONOR.NAME ) wildcard <AB*>');
		});

		test("labels each pivot's path through the field label given", () => {
			// Given a pivoted and and a pivoted all
			const group = textOf(
				{ content: [condition('donors.sex', [1]), condition('donors.age', [2])], op: 'and', pivot: 'donors' },
				{ fieldLabel: (fieldName) => fieldName.toUpperCase() },
			);
			const leaf = textOf(
				{ content: { fieldName: 'donors.tags', value: [1, 2] }, op: 'all', pivot: 'donors' },
				{ fieldLabel: (fieldName) => fieldName.toUpperCase() },
			);

			// When they are described with a label
			// Then each pivot's path is labelled as a field name is
			assert.equal(group, '( DONORS.SEX is 1 and DONORS.AGE is 2 ) on the same DONORS item');
			assert.equal(leaf, 'DONORS.TAGS has all of ( 1, 2 ) on the same DONORS item');
		});

		test('replaces the words given, and keeps the rest', () => {
			// Given a SQON using several words, and French for two of them
			const sqon: TestNode = {
				content: [condition('sexe', ['F', 'M']), { content: [condition('statut', ['vivant'])], op: 'not' }],
				op: 'and',
			};

			// When it is described with those words
			const text = textOf(sqon, { words: { and: 'et', isOneOf: 'est un de' } });

			// Then the two are replaced, and the others are the English ones
			assert.equal(text, `sexe est un de ( "F", "M" ) et ${SQON_DESCRIPTION_WORDS.not} ( statut is "vivant" )`);
		});

		test('keeps the default for a word given as undefined, or as anything but a string', () => {
			// Given words given as undefined, and as null by a caller unchecked by types
			const sqon: TestNode = {
				content: [condition('p.a', [1, 2]), condition('p.b', [3])],
				op: 'not',
				pivot: 'p',
			};
			const words = { isOneOf: undefined, notAllOf: null, onTheSameItem: undefined } as unknown as Partial<
				Record<string, string>
			>;

			// When it is described with them
			const text = textOf(sqon, { words });

			// Then each falls back to its default, never "undefined" or "null", and nothing throws
			assert.equal(text, 'not all of ( p.a is one of ( 1, 2 ), p.b is 3 ) on the same p item');
		});

		test('keeps the default for a word given as blank text, so no words drop out', () => {
			// Given an or of a condition and an empty and, and words giving the or and the empty group's words as blank text
			const sqon: TestNode = { content: [condition('a', ['1']), { content: [], op: 'and' }], op: 'or' };

			// When it is described with them
			const text = textOf(sqon, { words: { matchesEverything: '', or: '  ' } });

			// Then each falls back to its default, so the empty group never reads as an empty list of values
			assert.equal(text, 'a is "1" or ( matches anything )');
		});

		test('words every phrase and group with SQON_DESCRIPTION_WORDS by default', () => {
			// Given one SQON holding every phrase that has words, and every group
			const sqon: TestNode = {
				content: [
					condition('a', ['1']),
					condition('b', ['1', '2']),
					condition('c', ['x'], 'all'),
					condition('d', ['x', 'y'], 'all'),
					condition('e', ['1'], 'not-in'),
					condition('f', ['1', '2'], 'not-in'),
					{ content: [condition('g', ['1']), condition('h', ['1'])], op: 'or' },
					{ content: [condition('i', ['1']), condition('j', ['1'])], op: 'not' },
					{ content: [condition('p.k', ['1']), condition('p.l', ['1'])], op: 'not', pivot: 'p' },
					{ content: [condition('p.m', ['1'])], op: 'not', pivot: 'p' },
					{ content: { fieldName: 'p.n', value: ['x', 'y'] }, op: 'all', pivot: 'p' },
					{ content: [], op: 'or' },
				],
				op: 'and',
			};

			// When it is described as text, with every field flat
			const text = textOf(sqon, { isFlatField: () => true });

			// Then each reads in the words the constant gives it
			const words = SQON_DESCRIPTION_WORDS;
			assert.equal(
				text,
				[
					`a ${words.is} "1"`,
					`b ${words.isOneOf} ( "1", "2" )`,
					`c ${words.has} "x"`,
					`d ${words.hasAllOf} ( "x", "y" )`,
					`e ${words.isNot} "1"`,
					`f ${words.isNoneOf} ( "1", "2" )`,
					`( g ${words.is} "1" ${words.or} h ${words.is} "1" )`,
					`${words.noneOf} ( i ${words.is} "1", j ${words.is} "1" )`,
					`${words.notAllOf} ( p.k ${words.is} "1", p.l ${words.is} "1" ) ${words.onTheSameItem.replace('{path}', 'p')}`,
					`${words.not} ( p.m ${words.is} "1" ) ${words.onAnyItem.replace('{path}', 'p')}`,
					`p.n ${words.hasAllOf} ( "x", "y" ) ${words.onTheSameItem.replace('{path}', 'p')}`,
					`( ${words.matchesEverything} )`,
				].join(` ${words.and} `),
			);
		});

		test("places a pivot's path where the words given put it", () => {
			// Given a pivoted not over one condition, a pivoted not of two, and words putting the path first
			const anyItem = textOf(
				{ content: [condition('donors.sex', ['F'])], op: 'not', pivot: 'donors' },
				{
					words: { onAnyItem: '[{path}: any]' },
				},
			);
			const sameItem = textOf(
				{ content: [condition('donors.sex', ['F']), condition('donors.age', [5])], op: 'not', pivot: 'donors' },
				{ words: { onTheSameItem: '[{path}: same, {path}]' } },
			);

			// When they are described as text
			// Then the path stands wherever the words place it, as often as they place it
			assert.equal(anyItem, 'not ( donors.sex is "F" ) [donors: any]');
			assert.equal(sameItem, 'not all of ( donors.sex is "F", donors.age is 5 ) [donors: same, donors]');
		});

		test('reads not-in as written without isFlatField', () => {
			// Given a not-in on any field
			// When it is described as text with no isFlatField
			const text = textOf(condition('status', ['F'], 'not-in'));

			// Then it reads as written
			assert.equal(text, 'status not-in "F"');
		});
	});

	test('refuses anything but a reading', () => {
		// Given a copy of a reading's visits, which is not a reading
		const { visits } = readSqon(condition('a', ['1']));

		// When it is described
		// Then it is refused, as foldSqon refuses it
		assert.throws(() => describeSqonAsText({ visits } as never), TypeError);
	});
});
