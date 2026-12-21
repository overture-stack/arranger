import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { DataContext } from '../DataContext/index.js';

import SQONViewer from './index.js';

const inFilter = (fieldName, value, op = 'in') => ({ op, content: { fieldName, value } });

// What a reader of the page sees: the text of the viewer, without its markup or the styles beside it. The
// SQON goes in the data context as well as in the props, as the context's SQON is the one the viewer gets.
const shownText = (sqon, extendedMapping = []) =>
	renderToStaticMarkup(
		createElement(
			DataContext.Provider,
			{ value: { documentType: 'donor', extendedMapping, setSQON: () => undefined, sqon } },
			createElement(SQONViewer, { sqon }),
		),
	)
		.replace(/<style[^>]*>[^<]*<\/style>/g, ' ')
		.replace(/<[^>]*>/g, ' ')
		.replace(/\s+,/g, ',')
		.replace(/&gt;/g, '>')
		.replace(/&lt;/g, '<')
		.replace(/\s+/g, ' ')
		.trim();

const emptyMessage = '\u2190 Start by selecting filters';

describe('SQONViewer', () => {
	describe('a SQON that is one condition', () => {
		it('shows the condition, with no operator joining it to anything', () => {
			// Given a SQON that is a single condition at its root
			const sqon = inFilter('donor.sex', ['F']);

			// When it is shown
			const text = shownText(sqon);

			// Then the one condition shows, after the button that clears it
			expect(text).toBe('Clear donor.sex is F');
		});

		it('shows a single range condition', () => {
			// Given a SQON that is a single range condition at its root
			// When it is shown
			const text = shownText(inFilter('donor.age', [5], '>='));

			// Then the operator shows as written
			expect(text).toBe('Clear donor.age >= 5');
		});

		it('shows a single condition with several values as a list of values', () => {
			// Given a single condition holding two values
			// When it is shown
			const text = shownText(inFilter('donor.sex', ['F', 'M']));

			// Then both values show within brackets, after "is one of"
			expect(text).toBe('Clear donor.sex is one of ( F, M )');
		});
	});

	describe('a SQON that is a group of conditions', () => {
		it('shows each condition, with the root operator after all but the last', () => {
			// Given an `and` of two conditions
			const sqon = { op: 'and', content: [inFilter('donor.sex', ['F']), inFilter('donor.status', ['alive'])] };

			// When it is shown
			const text = shownText(sqon);

			// Then both show, joined by `and`
			expect(text).toBe('Clear donor.sex is F and donor.status is alive');
		});

		it('joins the conditions of an or with or', () => {
			// Given an `or` of two conditions
			const sqon = { op: 'or', content: [inFilter('donor.sex', ['F']), inFilter('donor.status', ['alive'])] };

			// When it is shown
			const text = shownText(sqon);

			// Then both show, joined by `or`
			expect(text).toBe('Clear donor.sex is F or donor.status is alive');
		});

		it('shows a group that holds one condition as that condition', () => {
			// Given an `and` of one condition
			// When it is shown
			const text = shownText({ op: 'and', content: [inFilter('donor.sex', ['F'])] });

			// Then the condition shows, with no operator
			expect(text).toBe('Clear donor.sex is F');
		});
	});

	describe('a condition written with an operator alias', () => {
		it('shows `=` as the operator it stands for', () => {
			// Given a condition written with `=`, holding one value
			// When it is shown
			const text = shownText(inFilter('donor.sex', ['F'], '='));

			// Then it reads as `in` does, as "is"
			expect(text).toBe('Clear donor.sex is F');
		});

		it('shows `=` with several values as `in` does', () => {
			// Given a condition written with `=`, holding two values
			// When it is shown
			const text = shownText(inFilter('donor.sex', ['F', 'M'], '='));

			// Then it reads as `in` does, as "is one of"
			expect(text).toBe('Clear donor.sex is one of ( F, M )');
		});

		it('shows `!=` as written when the field is not known to be flat', () => {
			// Given a condition written with `!=`
			// When it is shown
			const text = shownText(inFilter('donor.sex', ['F'], '!='));

			// Then the operator shows as written
			expect(text).toBe('Clear donor.sex != F');
		});

		it('shows the filter alias of wildcard as written, under the entity', () => {
			// Given a wildcard condition written with its alias `filter`
			const sqon = { op: 'filter', content: { entity: 'donor', fieldNames: ['donor.id'], value: 'AB*' } };

			// When it is shown
			const text = shownText(sqon);

			// Then the entity and operator name the filter, and its value shows
			expect(text).toBe('Clear donor.filter filter AB*');
		});
	});

	describe('an empty group', () => {
		it('shows the empty message for an empty root group', () => {
			// Given a root `and` holding nothing
			// When it is shown
			const text = shownText({ op: 'and', content: [] });

			// Then it shows the message, with no button to clear
			expect(text).toBe(emptyMessage);
		});

		it('shows the empty message for an empty root group of any operator', () => {
			expect(shownText({ op: 'or', content: [] })).toBe(emptyMessage);
			expect(shownText({ op: 'not', content: [] })).toBe(emptyMessage);
		});

		it('shows an empty group among conditions as matching everything, within its brackets', () => {
			// Given an `or` of a condition and an empty group
			const sqon = { op: 'or', content: [inFilter('donor.sex', ['F']), { op: 'and', content: [] }] };

			// When it is shown
			const text = shownText(sqon);

			// Then the condition shows, and the empty group after it, saying it matches anything
			expect(text).toBe('Clear donor.sex is F or ( matches anything )');
		});
	});

	describe('a nested group', () => {
		it('shows a nested group within brackets, joined by its own operator', () => {
			// Given an `and` of a condition and an `or` of two
			const sqon = {
				op: 'and',
				content: [
					inFilter('donor.sex', ['F']),
					{ op: 'or', content: [inFilter('donor.status', ['alive']), inFilter('donor.age', [5], '>=')] },
				],
			};

			// When it is shown
			const text = shownText(sqon);

			// Then the `or` reads inside its brackets, and the `and` joins the condition to it
			expect(text).toBe('Clear donor.sex is F and ( donor.status is alive or donor.age >= 5 )');
		});

		it('shows groups nested more than one deep', () => {
			// Given an `or` holding an `and` that holds an `or`
			const sqon = {
				op: 'or',
				content: [
					inFilter('a', ['1']),
					{
						op: 'and',
						content: [
							inFilter('b', ['2']),
							{ op: 'or', content: [inFilter('c', ['3']), inFilter('d', ['4'])] },
						],
					},
				],
			};

			// When it is shown
			const text = shownText(sqon);

			// Then each level has its own brackets
			expect(text).toBe('Clear a is 1 or ( b is 2 and ( c is 3 or d is 4 ) )');
		});

		it('shows the same condition twice when a SQON holds it twice', () => {
			// Given the same condition in two groups
			const sqon = {
				op: 'or',
				content: [
					{ op: 'and', content: [inFilter('a', ['1']), inFilter('b', ['2'])] },
					{ op: 'and', content: [inFilter('a', ['1']), inFilter('c', ['3'])] },
				],
			};

			// When it is shown
			const text = shownText(sqon);

			// Then it shows in both
			expect(text).toBe('Clear ( a is 1 and b is 2 ) or ( a is 1 and c is 3 )');
		});
	});

	describe('a condition, by operator', () => {
		const flat = [{ fieldName: 'status', type: 'keyword' }];
		const nested = [
			{ fieldName: 'specimens', type: 'nested' },
			{ fieldName: 'specimens.tissue', type: 'keyword' },
		];

		it.each([
			['in', ['F'], 'Clear status is F'],
			['in', ['F', 'M'], 'Clear status is one of ( F, M )'],
			['=', ['F'], 'Clear status is F'],
			['=', ['F', 'M'], 'Clear status is one of ( F, M )'],
			['==', ['F'], 'Clear status is F'],
			['==', ['F', 'M'], 'Clear status is one of ( F, M )'],
			['===', ['F'], 'Clear status is F'],
			['===', ['F', 'M'], 'Clear status is one of ( F, M )'],
			['all', ['x'], 'Clear status has x'],
			['all', ['x', 'y'], 'Clear status has all of ( x, y )'],
			['not-in', ['F'], 'Clear status is not F'],
			['not-in', ['F', 'M'], 'Clear status is none of ( F, M )'],
			['some-not-in', ['F'], 'Clear status is not F'],
			['some-not-in', ['F', 'M'], 'Clear status is none of ( F, M )'],
			['!=', ['F'], 'Clear status is not F'],
			['!=', ['F', 'M'], 'Clear status is none of ( F, M )'],
			['!==', ['F'], 'Clear status is not F'],
			['!==', ['F', 'M'], 'Clear status is none of ( F, M )'],
		])('shows %s with %j on a flat field in words', (op, values, expected) => {
			// Given a condition on a field the mapping says is flat
			// When it is shown
			const text = shownText(inFilter('status', values, op), flat);

			// Then the operator reads in words
			expect(text).toBe(expected);
		});

		it.each([
			['not-in', ['F'], 'Clear specimens.tissue not-in F'],
			['not-in', ['F', 'M'], 'Clear specimens.tissue not-in ( F, M )'],
			['some-not-in', ['F'], 'Clear specimens.tissue some-not-in F'],
			['some-not-in', ['F', 'M'], 'Clear specimens.tissue some-not-in ( F, M )'],
			['!=', ['F'], 'Clear specimens.tissue != F'],
			['!==', ['F', 'M'], 'Clear specimens.tissue !== ( F, M )'],
		])('shows %s with %j on a nested field as written', (op, values, expected) => {
			// Given a condition on a field under a nested one, where the two operators differ in meaning
			// When it is shown
			const text = shownText(inFilter('specimens.tissue', values, op), nested);

			// Then the operator shows as written
			expect(text).toBe(expected);
		});

		it('shows not-in as written when the mapping cannot say the field is flat', () => {
			// Given conditions on a field the mapping lacks, on a field whose enclosing field it lacks, and no mapping
			const lacksField = shownText(inFilter('status', ['F'], 'not-in'), [
				{ fieldName: 'other', type: 'keyword' },
			]);
			const lacksEnclosing = shownText(inFilter('donor.status', ['F'], 'not-in'), [
				{ fieldName: 'donor.status', type: 'keyword' },
			]);
			const lacksType = shownText(inFilter('status', ['F'], 'not-in'), [{ fieldName: 'status' }]);
			const noMapping = shownText(inFilter('status', ['F'], 'not-in'));

			// When they are shown
			// Then each shows the operator as written, rather than guess
			expect(lacksField).toBe('Clear status not-in F');
			expect(lacksEnclosing).toBe('Clear donor.status not-in F');
			expect(lacksType).toBe('Clear status not-in F');
			expect(noMapping).toBe('Clear status not-in F');
		});

		it('shows not-in in words under enclosing fields that are not nested', () => {
			// Given a mapping listing an enclosing object and the field
			const mapping = [
				{ fieldName: 'donor', type: 'object' },
				{ fieldName: 'donor.status', type: 'keyword' },
			];

			// When a not-in on the field is shown
			const text = shownText(inFilter('donor.status', ['F'], 'not-in'), mapping);

			// Then it reads in words
			expect(text).toBe('Clear donor.status is not F');
		});

		it.each([
			['>=', 'Clear status >= F'],
			['<', 'Clear status < F'],
			['gt', 'Clear status gt F'],
			['lte', 'Clear status lte F'],
		])('shows the range operator %s as written, flat field or not', (op, expected) => {
			// Given a condition with an operator that has no wording of its own
			// When it is shown on a flat field
			const text = shownText(inFilter('status', ['F'], op), flat);

			// Then the operator shows as written
			expect(text).toBe(expected);
		});

		it('shows between as written, with its bounds separated by a comma', () => {
			// Given a between condition
			// When it is shown
			const text = shownText(inFilter('status', [5, 9], 'between'), flat);

			// Then the operator shows as written
			expect(text).toBe('Clear status between ( 5, 9 )');
		});

		it('shows a condition with no values as an empty list', () => {
			// Given an `in` holding no values
			// When it is shown
			const text = shownText(inFilter('status', []), flat);

			// Then its words are those for several values, over an empty list
			expect(text).toBe('Clear status is one of ( )');
		});

		it('shows more than two values with the rest hidden behind the more button', () => {
			// Given a condition of three values
			// When it is shown
			const text = shownText(inFilter('status', ['A', 'B', 'C']), flat);

			// Then two show, separated by a comma, and the rest wait behind the button
			expect(text).toBe('Clear status is one of ( A, B \u2026 )');
		});
	});

	describe('a not', () => {
		const alive = inFilter('donor.status', ['alive']);
		const female = inFilter('donor.sex', ['F']);
		const over90 = inFilter('donor.age', [90], '>=');
		// Fields within the nested `donors`, and within `donors.specimens` under it, so a pivot on either scopes them
		const donorsAlive = inFilter('donors.status', ['alive']);
		const donorsFemale = inFilter('donors.sex', ['F']);
		const lung = inFilter('donors.specimens.tissue', ['lung']);
		const large = inFilter('donors.specimens.size', [90], '>=');

		it('shows two or more conditions as "none of", separated by commas', () => {
			// Given a `not` of three conditions, with no pivot
			// When it is shown
			const text = shownText({ op: 'not', content: [alive, female, over90] });

			// Then it is named for excluding a document that matches any one of them
			expect(text).toBe('Clear none of ( donor.status is alive, donor.sex is F, donor.age >= 90 )');
		});

		it('shows two or more conditions under a pivot as "not all of", naming the pivot', () => {
			// Given a `not` of two conditions on fields within its pivot's path
			// When it is shown
			const text = shownText({ op: 'not', pivot: 'donors', content: [donorsAlive, donorsFemale] });

			// Then it is named for excluding a document only when one nested item meets all of them
			expect(text).toBe('Clear not all of ( donors.status is alive, donors.sex is F ) on the same donors item');
		});

		it('names no pivot over conditions outside its path, and reads two or more as "none of"', () => {
			// Given a `not` of two conditions on fields outside its pivot's path, which it therefore does not scope
			// When it is shown
			const text = shownText({ op: 'not', pivot: 'donors', content: [alive, female] });

			// Then it reads as an unpivoted `not`, as a pivot over no condition on its path means it
			expect(text).toBe('Clear none of ( donor.status is alive, donor.sex is F )');
		});

		it('shows a not beside other conditions as a condition of its own', () => {
			// Given an `and` of a condition and a `not` of two
			const sqon = { op: 'and', content: [female, { op: 'not', content: [alive, over90] }] };

			// When it is shown
			const text = shownText(sqon);

			// Then the `and` joins the condition to the `not`
			expect(text).toBe('Clear donor.sex is F and none of ( donor.status is alive, donor.age >= 90 )');
		});

		it('shows a not whose only child is an and as "not all of" over that group\'s conditions', () => {
			// Given a `not` of one `and` of two conditions
			// When it is shown
			const text = shownText({ op: 'not', content: [{ op: 'and', content: [alive, female] }] });

			// Then the group is unwrapped, so its brackets are not doubled
			expect(text).toBe('Clear not all of ( donor.status is alive, donor.sex is F )');
		});

		it('shows a not whose only child is an or as "none of" over that group\'s conditions', () => {
			// Given a `not` of one `or` of two conditions
			// When it is shown
			const text = shownText({ op: 'not', content: [{ op: 'or', content: [alive, female] }] });

			// Then the group is unwrapped, so its brackets are not doubled
			expect(text).toBe('Clear none of ( donor.status is alive, donor.sex is F )');
		});

		it('names an unwrapped group by its own operator, and names the pivots of both', () => {
			// Given an unpivoted `not` of one pivoted `and`, and a pivoted `not` of one pivoted `and`, each over
			// fields within every pivot's path
			const pivotedAnd = {
				op: 'not',
				content: [{ op: 'and', pivot: 'donors', content: [donorsAlive, donorsFemale] }],
			};
			const bothPivoted = {
				op: 'not',
				pivot: 'donors',
				content: [{ op: 'and', pivot: 'donors.specimens', content: [lung, large] }],
			};

			// When they are shown
			// Then each is "not all of", and every pivot is named as the same item
			expect(shownText(pivotedAnd)).toBe(
				'Clear not all of ( donors.status is alive, donors.sex is F ) on the same donors item',
			);
			expect(shownText(bothPivoted)).toBe(
				'Clear not all of ( donors.specimens.tissue is lung, donors.specimens.size >= 90 ) on the same donors.specimens item on the same donors item',
			);
		});

		describe('under a pivot, naming which nested items it excludes on', () => {
			// Given a document with two donors: a deceased one aged 50, and a living one aged 92. Each of the
			// two conditions below is met by one of the donors, and no donor meets both.
			const deceased = inFilter('donors.status', ['deceased']);
			const over90 = inFilter('donors.age', [90], '>=');

			it('names "any" item for "none of", which excludes the document as one donor meets one condition', () => {
				// Given a pivoted `not` of two conditions beside the pivoted `not` of an `or` of the same two
				// When they are shown
				// Then "none of" names any item, as the deceased 50-year-old alone excludes the document
				expect(
					shownText({ op: 'not', pivot: 'donors', content: [{ op: 'or', content: [deceased, over90] }] }),
				).toBe('Clear none of ( donors.status is deceased, donors.age >= 90 ) on any donors item');
			});

			it('names the "same" item for "not all of", which keeps the document as no donor meets both', () => {
				// Given a pivoted `not` of the same two conditions
				// When it is shown
				const text = shownText({ op: 'not', pivot: 'donors', content: [deceased, over90] });

				// Then "not all of" names the same item, as only a donor both deceased and 90 or over excludes the document
				expect(text).toBe(
					'Clear not all of ( donors.status is deceased, donors.age >= 90 ) on the same donors item',
				);
			});

			it('names "any" item for a pivoted not over one condition', () => {
				// Given a pivoted `not` of one condition
				// When it is shown
				const text = shownText({ op: 'not', pivot: 'donors', content: [deceased] });

				// Then it names any item, as any deceased donor excludes the document
				expect(text).toBe('Clear not ( donors.status is deceased ) on any donors item');
			});

			it('names "any" item for a pivoted not over one not', () => {
				// Given a pivoted `not` of an unpivoted `not` of one condition
				const sqon = { op: 'not', pivot: 'donors', content: [{ op: 'not', content: [deceased] }] };

				// When it is shown
				const text = shownText(sqon);

				// Then the outer `not` names any item, and also no item, as the inner `not` is met where there is none
				expect(text).toBe(
					'Clear not ( not ( donors.status is deceased ) ) on any donors item, nor with no donors item',
				);
			});

			it('names "any" item for an unpivoted none of whose unwrapped or carries the pivot', () => {
				// Given an unpivoted `not` of one pivoted `or`
				const sqon = { op: 'not', content: [{ op: 'or', pivot: 'donors', content: [deceased, over90] }] };

				// When it is shown
				const text = shownText(sqon);

				// Then the pivot reads "any", as the `not` excludes a document where any one item meets any one condition
				expect(text).toBe('Clear none of ( donors.status is deceased, donors.age >= 90 ) on any donors item');
			});

			it('names "any" item when the not and its unwrapped or are both pivoted', () => {
				// Given a pivoted `not` of one pivoted `or`
				const sqon = {
					op: 'not',
					pivot: 'donors',
					content: [{ op: 'or', pivot: 'donors.specimens', content: [lung, large] }],
				};

				// When it is shown
				const text = shownText(sqon);

				// Then both pivots read "any"
				expect(text).toBe(
					'Clear none of ( donors.specimens.tissue is lung, donors.specimens.size >= 90 ) on any donors.specimens item on any donors item',
				);
			});

			it('keeps "the same" item for a pivoted and and a pivoted or', () => {
				// Given a pivoted `and` and a pivoted `or`
				// When they are shown
				// Then each names the same item
				expect(shownText({ op: 'and', pivot: 'donors', content: [deceased, over90] })).toBe(
					'Clear ( donors.status is deceased and donors.age >= 90 ) on the same donors item',
				);
				expect(shownText({ op: 'or', pivot: 'donors', content: [deceased, over90] })).toBe(
					'Clear ( donors.status is deceased or donors.age >= 90 ) on the same donors item',
				);
			});
		});

		it('shows a not whose only child is a condition as "not" over that condition', () => {
			// Given a `not` of one condition
			// When it is shown
			const text = shownText({ op: 'not', content: [female] });

			// Then it reads "not", with no "none of" or "not all of"
			expect(text).toBe('Clear not ( donor.sex is F )');
		});

		it('shows a not whose only child is a not by the same rules, within its own brackets', () => {
			// Given a `not` of a `not` of two conditions, and a `not` of a `not` of an `and`
			const ofConditions = { op: 'not', content: [{ op: 'not', content: [alive, female] }] };
			const ofAnd = { op: 'not', content: [{ op: 'not', content: [{ op: 'and', content: [alive, female] }] }] };

			// When they are shown
			// Then the inner `not` is named as it would be alone, within the outer `not`'s brackets
			expect(shownText(ofConditions)).toBe('Clear not ( none of ( donor.status is alive, donor.sex is F ) )');
			expect(shownText(ofAnd)).toBe('Clear not ( not all of ( donor.status is alive, donor.sex is F ) )');
		});

		it('shows a child that is a group within its own brackets', () => {
			// Given a `not` of a condition and an `or` of two
			const sqon = { op: 'not', content: [alive, { op: 'or', content: [female, over90] }] };

			// When it is shown
			const text = shownText(sqon);

			// Then the `or` has its own brackets, and joins its conditions with `or`
			expect(text).toBe('Clear none of ( donor.status is alive, ( donor.sex is F or donor.age >= 90 ) )');
		});

		it('shows an empty not as matching everything, since an empty group matches every document', () => {
			// Given an `and` of a condition and an empty `not`
			// When it is shown
			const text = shownText({ op: 'and', content: [female, { op: 'not', content: [] }] });

			// Then the `not` shows as an empty group, with no words of its own
			expect(text).toBe('Clear donor.sex is F and ( matches anything )');
		});

		it('shows a pivoted not holding a condition outside its path as a not of each side', () => {
			// Given a pivoted `not` of a condition within its path and one outside it
			// When it is shown
			const text = shownText({ op: 'not', pivot: 'donors', content: [donorsAlive, female] });

			// Then the condition outside the path is negated on its own, as a pivot means it
			expect(text).toBe('Clear not ( donors.status is alive ) on any donors item and not ( donor.sex is F )');
		});

		it('shows a not around an empty group as the empty group in its brackets', () => {
			// Given a `not` of an empty `or`
			// When it is shown
			const text = shownText({ op: 'not', content: [{ op: 'or', content: [] }] });

			// Then the empty group keeps its own brackets within the `not`'s, so the `not` reads as matching nothing
			expect(text).toBe('Clear not ( ( matches anything ) )');
		});
	});

	describe('a pivoted group', () => {
		const alive = inFilter('donors.status', ['alive']);
		const female = inFilter('donors.sex', ['F']);
		const outsideFemale = inFilter('donor.sex', ['F']);

		it('ends a pivoted and with the pivot it holds for, in brackets even at the root', () => {
			// Given a root `and` with a pivot
			// When it is shown
			const text = shownText({ op: 'and', pivot: 'donors', content: [alive, female] });

			// Then it shows in brackets, followed by its pivot
			expect(text).toBe('Clear ( donors.status is alive and donors.sex is F ) on the same donors item');
		});

		it('ends a nested pivoted or with its pivot, before the operator that follows it', () => {
			// Given an `and` of a pivoted `or` and a condition
			const sqon = {
				op: 'and',
				content: [{ op: 'or', pivot: 'donors', content: [alive, female] }, inFilter('donor.age', [90], '>=')],
			};

			// When it is shown
			const text = shownText(sqon);

			// Then the pivot comes after the closing bracket
			expect(text).toBe(
				'Clear ( donors.status is alive or donors.sex is F ) on the same donors item and donor.age >= 90',
			);
		});

		it('names no pivot for an empty group, which matches everything whatever its pivot', () => {
			// Given a pivoted group holding nothing, beside a condition
			const sqon = { op: 'and', content: [outsideFemale, { op: 'or', pivot: 'donors', content: [] }] };

			// When it is shown
			const text = shownText(sqon);

			// Then it shows as matching everything, with no pivot named
			expect(text).toBe('Clear donor.sex is F and ( matches anything )');
		});

		it('names the pivot as written', () => {
			// Given a pivot that is a path, over fields within it
			// When it is shown
			const text = shownText({
				op: 'or',
				pivot: 'donors.specimens',
				content: [inFilter('donors.specimens.tissue', ['lung']), inFilter('donors.specimens.size', [90], '>=')],
			});

			// Then the path shows whole
			expect(text).toBe(
				'Clear ( donors.specimens.tissue is lung or donors.specimens.size >= 90 ) on the same donors.specimens item',
			);
		});

		it('shows a pivoted or holding a condition outside its path with its pivot on those within it', () => {
			// Given a pivoted `or` of a condition within its path and one outside it
			// When it is shown
			const text = shownText({ op: 'or', pivot: 'donors', content: [alive, outsideFemale] });

			// Then the condition outside the path holds on its own, as a pivot means it
			expect(text).toBe('Clear ( donors.status is alive ) on the same donors item or donor.sex is F');
		});

		it('marks a pivot whose group can hold with no item', () => {
			// Given a pivoted `and` over a `not` of a condition on the path
			// When it is shown
			const text = shownText({ op: 'and', pivot: 'donors', content: [{ op: 'not', content: [alive] }] });

			// Then the pivot also names no item, as a condition on the path reads no values where there is none
			expect(text).toBe(
				'Clear ( not ( donors.status is alive ) ) on the same donors item, or with no donors item',
			);
		});

		it('shows a pivoted all of several values as held by the same item', () => {
			// Given an `all` of two values, pivoted on the path of its field
			// When it is shown
			const text = shownText({
				op: 'all',
				pivot: 'donors',
				content: { fieldName: 'donors.tags', value: ['x', 'y'] },
			});

			// Then the pivot follows the values, since one donor has to hold both
			expect(text).toBe('Clear donors.tags has all of ( x, y ) on the same donors item');
		});
	});

	describe("a pivot's path", () => {
		const donorsAlive = inFilter('donors.status', ['alive']);
		const donorsFemale = inFilter('donors.sex', ['F']);

		it('shows the display name the mapping gives the path, as it does for each field', () => {
			// Given a mapping labelling the nested path and its field, and a pivoted `and` that can be met with no item
			const mapping = [
				{ displayName: 'Donors', fieldName: 'donors', type: 'nested' },
				{ displayName: 'Donor Status', fieldName: 'donors.status', type: 'keyword' },
			];
			const sqon = { op: 'and', pivot: 'donors', content: [{ op: 'not', content: [donorsAlive] }] };

			// When it is shown
			const text = shownText(sqon, mapping);

			// Then the pivot reads by the path's display name, in each place its words name the path
			expect(text).toBe(
				'Clear ( not ( Donor Status is alive ) ) on the same Donors item, or with no Donors item',
			);
		});

		it('shows the path as written where the mapping gives it no display name', () => {
			// Given a mapping that lists the nested path with no display name
			const mapping = [{ fieldName: 'donors', type: 'nested' }];

			// When a pivoted `not` over the path is shown
			const text = shownText({ op: 'not', pivot: 'donors', content: [donorsAlive, donorsFemale] }, mapping);

			// Then the pivot names the path itself
			expect(text).toBe('Clear not all of ( donors.status is alive, donors.sex is F ) on the same donors item');
		});
	});

	describe('a SQON with nothing to show', () => {
		it('shows the empty message for no SQON', () => {
			expect(shownText(null)).toBe(emptyMessage);
			expect(shownText(undefined)).toBe(emptyMessage);
		});

		it('shows the empty message for the empty object that makeSQON gives for no fields', () => {
			expect(shownText({})).toBe(emptyMessage);
		});

		it('shows the empty message, rather than failing, for a SQON the schema refuses', () => {
			// Given a SQON whose operator SQON does not have
			// When it is shown
			const text = shownText({ op: 'nand', content: [inFilter('donor.sex', ['F'])] });

			// Then the page still renders, with the empty message
			expect(text).toBe(emptyMessage);
		});
	});
});
