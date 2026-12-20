import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SQON_OP_ALIASES } from '#operators/index.js';
import type { SqonCanonicalOp, SqonOpAlias } from '#operators/index.js';
import { readSqon } from '#reader/index.js';
import type { SqonScalar } from '#schema/index.js';

import { describeSqon } from './describeSqon.js';
import type {
	SqonDescribedPivot,
	SqonDescription,
	SqonDescriptionOptions,
	SqonGroupDescription,
	SqonGroupWords,
	SqonLeafDescription,
	SqonLeafPhrase,
} from './types.js';

type TestLeaf = { content: Record<string, unknown>; op: string; pivot?: string | null };
type TestGroup = { content: TestNode[]; op: 'and' | 'not' | 'or'; pivot?: string | null };
type TestNode = TestGroup | TestLeaf;

const condition = (fieldName: string, value: unknown, op = 'in'): TestLeaf => ({ content: { fieldName, value }, op });
const wildcard = (fieldNames: string[], value: string, op = 'wildcard'): TestLeaf => ({
	content: { fieldNames, value },
	op,
});

const describe = (sqon: TestNode, options?: SqonDescriptionOptions): SqonDescription =>
	describeSqon(readSqon(sqon), options);

const leafSaying = (
	index: number,
	fieldName: string,
	phrase: SqonLeafPhrase,
	writtenOp: string,
	values: SqonScalar[],
	pivots: SqonDescribedPivot[] = [],
): SqonLeafDescription => ({ fieldNames: [fieldName], index, kind: 'leaf', phrase, pivots, values, writtenOp });

const groupSaying = (
	index: number,
	words: SqonGroupWords,
	children: SqonDescription[],
	{ bracketed = true, pivots = [] }: { bracketed?: boolean; pivots?: SqonDescribedPivot[] } = {},
): SqonGroupDescription => ({ bracketed, children, index, kind: 'group', pivots, words });

// The fields of the viewer's tests: `status` flat, `specimens.tissue` under a nested field.
const isFlatField = (fieldName: string): boolean => fieldName === 'status';

// Fields within the nested `donors`, and within `donors.specimens` under it, so a pivot on either path scopes them
const alive = condition('donors.status', ['alive']);
const female = condition('donors.sex', ['F']);
const over90 = condition('donors.age', [90], '>=');
const lung = condition('donors.specimens.tissue', ['lung']);
const large = condition('donors.specimens.size', [90], '>=');

const aliveSaid = (index: number): SqonLeafDescription => leafSaying(index, 'donors.status', 'is', 'in', ['alive']);
const femaleSaid = (index: number): SqonLeafDescription => leafSaying(index, 'donors.sex', 'is', 'in', ['F']);
const over90Said = (index: number): SqonLeafDescription => leafSaying(index, 'donors.age', 'asWritten', '>=', [90]);
const lungSaid = (index: number): SqonLeafDescription =>
	leafSaying(index, 'donors.specimens.tissue', 'is', 'in', ['lung']);
const largeSaid = (index: number): SqonLeafDescription =>
	leafSaying(index, 'donors.specimens.size', 'asWritten', '>=', [90]);

suite('describeSqon', () => {
	suite('a leaf, by its operator', () => {
		const phrases: [op: string, values: SqonScalar[], fieldName: string, phrase: SqonLeafPhrase][] = [
			['in', ['F'], 'status', 'is'],
			['in', ['F', 'M'], 'status', 'isOneOf'],
			['in', ['F', 'M', 'X'], 'status', 'isOneOf'],
			['in', [], 'status', 'isOneOf'],
			['=', [], 'status', 'isOneOf'],
			['not-in', [], 'status', 'isNoneOf'],
			['some-not-in', [], 'status', 'isNoneOf'],
			['!=', [], 'status', 'isNoneOf'],
			['not-in', [], 'specimens.tissue', 'asWritten'],
			['gte', [], 'status', 'asWritten'],
			['=', ['F'], 'status', 'is'],
			['=', ['F', 'M'], 'status', 'isOneOf'],
			['==', ['F'], 'status', 'is'],
			['==', ['F', 'M'], 'status', 'isOneOf'],
			['===', ['F'], 'status', 'is'],
			['===', ['F', 'M'], 'status', 'isOneOf'],
			['in', ['F'], 'specimens.tissue', 'is'],
			['in', ['F', 'M'], 'specimens.tissue', 'isOneOf'],
			['all', ['x'], 'status', 'has'],
			['all', ['x', 'y'], 'status', 'hasAllOf'],
			['all', ['x', 'y'], 'specimens.tissue', 'hasAllOf'],
			['not-in', ['F'], 'status', 'isNot'],
			['not-in', ['F', 'M'], 'status', 'isNoneOf'],
			['some-not-in', ['F'], 'status', 'isNot'],
			['some-not-in', ['F', 'M'], 'status', 'isNoneOf'],
			['!=', ['F'], 'status', 'isNot'],
			['!=', ['F', 'M'], 'status', 'isNoneOf'],
			['!==', ['F'], 'status', 'isNot'],
			['!==', ['F', 'M'], 'status', 'isNoneOf'],
			['not-in', ['F'], 'specimens.tissue', 'asWritten'],
			['not-in', ['F', 'M'], 'specimens.tissue', 'asWritten'],
			['some-not-in', ['F'], 'specimens.tissue', 'asWritten'],
			['some-not-in', ['F', 'M'], 'specimens.tissue', 'asWritten'],
			['!=', ['F'], 'specimens.tissue', 'asWritten'],
			['!==', ['F', 'M'], 'specimens.tissue', 'asWritten'],
			['gt', [5], 'status', 'asWritten'],
			['gte', [5], 'status', 'asWritten'],
			['lt', [5], 'status', 'asWritten'],
			['lte', [5], 'status', 'asWritten'],
			['>', [5], 'status', 'asWritten'],
			['>=', [5], 'status', 'asWritten'],
			['<', [5], 'status', 'asWritten'],
			['<=', [5], 'status', 'asWritten'],
			['gte', [5, 7], 'status', 'asWritten'],
			['between', [5, 9], 'status', 'asWritten'],
		];

		phrases.forEach(([op, values, fieldName, phrase]) => {
			test(`says ${phrase} for ${op} with ${values.length} value(s) on ${fieldName}`, () => {
				// Given a SQON that is one leaf, on a field flat or nested as the caller says
				const sqon = condition(fieldName, values, op);

				// When it is described
				const description = describe(sqon, { isFlatField });

				// Then the phrase is the one the README gives its canonical operator, and the rest is as written
				assert.deepEqual(description, leafSaying(0, fieldName, phrase, op, values));
			});
		});

		test('says not-in and some-not-in as written when no caller says the field is flat', () => {
			// Given leaves on a flat field, described with no isFlatField
			// When they are described
			const notIn = describe(condition('status', ['F'], 'not-in'));
			const someNotIn = describe(condition('status', ['F', 'M'], 'some-not-in'));
			const aliased = describe(condition('status', ['F'], '!='));

			// Then each reads as written, since no field is known to be flat
			assert.deepEqual(notIn, leafSaying(0, 'status', 'asWritten', 'not-in', ['F']));
			assert.deepEqual(someNotIn, leafSaying(0, 'status', 'asWritten', 'some-not-in', ['F', 'M']));
			assert.deepEqual(aliased, leafSaying(0, 'status', 'asWritten', '!=', ['F']));
		});

		test('asks isFlatField about the field the leaf tests', () => {
			// Given a caller that records what it is asked
			const asked: string[] = [];
			const recordingIsFlatField = (fieldName: string): boolean => {
				asked.push(fieldName);
				return true;
			};

			// When a not-in on a field is described
			const description = describe(condition('donor.status', ['F'], 'not-in'), {
				isFlatField: recordingIsFlatField,
			});

			// Then it was asked about that field, and its answer chose the words
			assert.deepEqual(asked, ['donor.status']);
			assert.equal(description.kind === 'leaf' && description.phrase, 'isNot');
		});

		test('gives a value written alone as a list of one', () => {
			// Given leaves whose value is not a list
			// When they are described
			const one = describe(condition('status', 'F'));
			const bound = describe(condition('age', 5, 'gte'));

			// Then each value is a list of one, and the phrase is the one for one value
			assert.deepEqual(one, leafSaying(0, 'status', 'is', 'in', ['F']));
			assert.deepEqual(bound, leafSaying(0, 'age', 'asWritten', 'gte', [5]));
		});

		test('says a wildcard as written, naming every field it searches', () => {
			// Given wildcards on several fields, written with the operator and with its alias
			const written = describe(wildcard(['donor.id', 'donor.name'], 'AB*'));
			const aliased = describe(wildcard(['donor.id'], 'AB*', 'filter'));

			// When they are described
			// Then every field is named, the operator shows as written, and the pattern is the one value
			assert.deepEqual(written, {
				fieldNames: ['donor.id', 'donor.name'],
				index: 0,
				kind: 'leaf',
				phrase: 'asWritten',
				pivots: [],
				values: ['AB*'],
				writtenOp: 'wildcard',
			});
			assert.deepEqual(aliased, {
				fieldNames: ['donor.id'],
				index: 0,
				kind: 'leaf',
				phrase: 'asWritten',
				pivots: [],
				values: ['AB*'],
				writtenOp: 'filter',
			});
		});

		suite('every alias in SQON_OP_ALIASES', () => {
			// One valid leaf for each operator an alias stands for
			const leafFor = (op: string, canonical: SqonCanonicalOp, values: SqonScalar[]): TestLeaf =>
				canonical === 'wildcard' ? wildcard(['status'], 'AB*', op) : condition('status', values, op);

			const aliases = Object.entries(SQON_OP_ALIASES) as [SqonOpAlias, SqonCanonicalOp][];

			aliases.forEach(([alias, canonical]) => {
				[[5], [5, 7]].forEach((values) => {
					[true, false].forEach((isFlat) => {
						test(`words ${alias} as ${canonical} with ${values.length} value(s), the field ${isFlat ? 'flat' : 'not known to be flat'}`, () => {
							// Given a leaf written with the alias, and one written with the operator it stands for
							const options = { isFlatField: (): boolean => isFlat };

							// When both are described
							const aliased = describe(leafFor(alias, canonical, values), options);
							const canonicalDescription = describe(leafFor(canonical, canonical, values), options);

							// Then they say the same, and each keeps its operator as written
							assert.equal(aliased.kind, 'leaf');
							assert.equal(canonicalDescription.kind, 'leaf');
							assert.deepEqual(
								{ ...aliased, writtenOp: canonical },
								{ ...canonicalDescription, writtenOp: canonical },
							);
							assert.equal(aliased.kind === 'leaf' && aliased.writtenOp, alias);
						});
					});
				});
			});
		});
	});

	suite('a single condition at the root', () => {
		test('is the leaf alone, at index 0', () => {
			// Given a SQON that is one leaf
			// When it is described
			const description = describe(condition('donor.sex', ['F']));

			// Then the description is that leaf, with no group around it
			assert.deepEqual(description, leafSaying(0, 'donor.sex', 'is', 'in', ['F']));
		});

		test('is a root group holding one condition, its brackets left out', () => {
			// Given a root and holding one leaf
			// When it is described
			const description = describe({ content: [female], op: 'and' });

			// Then the group holds the leaf, and needs no brackets
			assert.deepEqual(description, groupSaying(0, 'and', [femaleSaid(1)], { bracketed: false }));
		});
	});

	suite('an and or an or', () => {
		test('joins the conditions of a root and with and, without brackets', () => {
			// Given a root and of two leaves
			// When it is described
			const description = describe({ content: [female, alive], op: 'and' });

			// Then it is an and of both, not bracketed
			assert.deepEqual(description, groupSaying(0, 'and', [femaleSaid(1), aliveSaid(2)], { bracketed: false }));
		});

		test('joins the conditions of a root or with or, without brackets', () => {
			// Given a root or of two leaves
			// When it is described
			const description = describe({ content: [female, alive], op: 'or' });

			// Then it is an or of both, not bracketed
			assert.deepEqual(description, groupSaying(0, 'or', [femaleSaid(1), aliveSaid(2)], { bracketed: false }));
		});

		test('brackets an or and an and that sit inside a group', () => {
			// Given an and holding an or, and an or holding an and
			const andOfOr = describe({ content: [female, { content: [alive, over90], op: 'or' }], op: 'and' });
			const orOfAnd = describe({ content: [female, { content: [alive, over90], op: 'and' }], op: 'or' });

			// When they are described
			// Then each inner group is bracketed, and the root is not
			assert.deepEqual(
				andOfOr,
				groupSaying(0, 'and', [femaleSaid(1), groupSaying(2, 'or', [aliveSaid(3), over90Said(4)])], {
					bracketed: false,
				}),
			);
			assert.deepEqual(
				orOfAnd,
				groupSaying(0, 'or', [femaleSaid(1), groupSaying(2, 'and', [aliveSaid(3), over90Said(4)])], {
					bracketed: false,
				}),
			);
		});

		test('brackets a pivoted and or or even at the root, naming the same pivot item', () => {
			// Given a root and and a root or, each with a pivot
			const pivotedAnd = describe({ content: [alive, female], op: 'and', pivot: 'donors' });
			const pivotedOr = describe({ content: [alive, female], op: 'or', pivot: 'donors' });

			// When they are described
			// Then each is bracketed, followed by its pivot as the same item
			const pivots: SqonDescribedPivot[] = [{ path: 'donors', scope: 'same' }];
			assert.deepEqual(pivotedAnd, groupSaying(0, 'and', [aliveSaid(1), femaleSaid(2)], { pivots }));
			assert.deepEqual(pivotedOr, groupSaying(0, 'or', [aliveSaid(1), femaleSaid(2)], { pivots }));
		});

		test('names the pivot of a nested group as written, as the same item', () => {
			// Given an and holding a pivoted or whose pivot is a path
			const sqon: TestNode = {
				content: [{ content: [lung, large], op: 'or', pivot: 'donors.specimens' }, over90],
				op: 'and',
			};

			// When it is described
			const description = describe(sqon);

			// Then the or names its whole path, as the same item
			assert.deepEqual(
				description,
				groupSaying(
					0,
					'and',
					[
						groupSaying(1, 'or', [lungSaid(2), largeSaid(3)], {
							pivots: [{ path: 'donors.specimens', scope: 'same' }],
						}),
						over90Said(4),
					],
					{ bracketed: false },
				),
			);
		});
	});

	suite('a not', () => {
		test('says "none of" over two or more conditions without a pivot', () => {
			// Given a not of three leaves, with no pivot
			// When it is described
			const description = describe({ content: [alive, female, over90], op: 'not' });

			// Then it excludes a document matching any one of them
			assert.deepEqual(description, groupSaying(0, 'noneOf', [aliveSaid(1), femaleSaid(2), over90Said(3)]));
		});

		test('says "not all of" over two or more conditions under a pivot, on the same pivot item', () => {
			// Given a not of two leaves, with a pivot
			// When it is described
			const description = describe({ content: [alive, female], op: 'not', pivot: 'donors' });

			// Then it excludes a document only when one nested item meets both
			assert.deepEqual(
				description,
				groupSaying(0, 'notAllOf', [aliveSaid(1), femaleSaid(2)], {
					pivots: [{ path: 'donors', scope: 'same' }],
				}),
			);
		});

		test('unwraps an only and, saying "not all of" over its conditions', () => {
			// Given a not of one and of two leaves
			// When it is described
			const description = describe({ content: [{ content: [alive, female], op: 'and' }], op: 'not' });

			// Then the and's leaves sit within the not's own brackets, at their own indexes
			assert.deepEqual(description, groupSaying(0, 'notAllOf', [aliveSaid(2), femaleSaid(3)]));
		});

		test('unwraps an only or, saying "none of" over its conditions', () => {
			// Given a not of one or of two leaves
			// When it is described
			const description = describe({ content: [{ content: [alive, female], op: 'or' }], op: 'not' });

			// Then the or's leaves sit within the not's own brackets
			assert.deepEqual(description, groupSaying(0, 'noneOf', [aliveSaid(2), femaleSaid(3)]));
		});

		test('unwraps an only and or or holding one condition', () => {
			// Given nots of an and and of an or, each holding one leaf
			const ofAnd = describe({ content: [{ content: [female], op: 'and' }], op: 'not' });
			const ofOr = describe({ content: [{ content: [female], op: 'or' }], op: 'not' });

			// When they are described
			// Then each is named for the group it unwraps
			assert.deepEqual(ofAnd, groupSaying(0, 'notAllOf', [femaleSaid(2)]));
			assert.deepEqual(ofOr, groupSaying(0, 'noneOf', [femaleSaid(2)]));
		});

		test('says "not" over its only condition', () => {
			// Given a not of one leaf
			// When it is described
			const description = describe({ content: [female], op: 'not' });

			// Then it reads "not", with neither "none of" nor "not all of"
			assert.deepEqual(description, groupSaying(0, 'not', [femaleSaid(1)]));
		});

		test('says "not" over an only not, which keeps its own words', () => {
			// Given a not of a not of two leaves, and a not of a not of an and
			const ofConditions = describe({ content: [{ content: [alive, female], op: 'not' }], op: 'not' });
			const ofAnd = describe({
				content: [{ content: [{ content: [alive, female], op: 'and' }], op: 'not' }],
				op: 'not',
			});

			// When they are described
			// Then the inner not is described as it would be alone, inside the outer
			assert.deepEqual(
				ofConditions,
				groupSaying(0, 'not', [groupSaying(1, 'noneOf', [aliveSaid(2), femaleSaid(3)])]),
			);
			assert.deepEqual(ofAnd, groupSaying(0, 'not', [groupSaying(1, 'notAllOf', [aliveSaid(3), femaleSaid(4)])]));
		});

		test('brackets a group among its conditions', () => {
			// Given a not of a leaf and an or of two
			// When it is described
			const description = describe({ content: [alive, { content: [female, over90], op: 'or' }], op: 'not' });

			// Then the or keeps its own brackets
			assert.deepEqual(
				description,
				groupSaying(0, 'noneOf', [aliveSaid(1), groupSaying(2, 'or', [femaleSaid(3), over90Said(4)])]),
			);
		});

		test('is a condition of its own beside others', () => {
			// Given an and of a leaf and a not of two
			// When it is described
			const description = describe({ content: [female, { content: [alive, over90], op: 'not' }], op: 'and' });

			// Then the and joins the leaf to the not
			assert.deepEqual(
				description,
				groupSaying(0, 'and', [femaleSaid(1), groupSaying(2, 'noneOf', [aliveSaid(3), over90Said(4)])], {
					bracketed: false,
				}),
			);
		});

		suite('under a pivot', () => {
			const deceased = condition('donors.status', ['deceased']);
			const deceasedSaid = (index: number): SqonLeafDescription =>
				leafSaying(index, 'donors.status', 'is', 'in', ['deceased']);

			test('names any item for a pivoted not over one condition', () => {
				// Given a pivoted not of one leaf
				// When it is described
				const description = describe({ content: [deceased], op: 'not', pivot: 'donors' });

				// Then any deceased donor excludes the document
				assert.deepEqual(
					description,
					groupSaying(0, 'not', [deceasedSaid(1)], { pivots: [{ path: 'donors', scope: 'any' }] }),
				);
			});

			test('names any item for a pivoted not over one not', () => {
				// Given a pivoted not of an unpivoted not of one leaf
				// When it is described
				const description = describe({
					content: [{ content: [deceased], op: 'not' }],
					op: 'not',
					pivot: 'donors',
				});

				// Then the outer not names any item, and the inner names none
				assert.deepEqual(
					description,
					groupSaying(0, 'not', [groupSaying(1, 'not', [deceasedSaid(2)])], {
						pivots: [{ path: 'donors', scope: 'any' }],
					}),
				);
			});

			test('names the same item for a pivoted not over an unpivoted and', () => {
				// Given a pivoted not of one and
				// When it is described
				const description = describe({
					content: [{ content: [deceased, over90], op: 'and' }],
					op: 'not',
					pivot: 'donors',
				});

				// Then it is "not all of", on the not's own pivot as the same item
				assert.deepEqual(
					description,
					groupSaying(0, 'notAllOf', [deceasedSaid(2), over90Said(3)], {
						pivots: [{ path: 'donors', scope: 'same' }],
					}),
				);
			});

			test('names any item for a pivoted not over an unpivoted or', () => {
				// Given a pivoted not of one or
				// When it is described
				const description = describe({
					content: [{ content: [deceased, over90], op: 'or' }],
					op: 'not',
					pivot: 'donors',
				});

				// Then it is "none of", on any item, since one donor meeting one condition excludes the document
				assert.deepEqual(
					description,
					groupSaying(0, 'noneOf', [deceasedSaid(2), over90Said(3)], {
						pivots: [{ path: 'donors', scope: 'any' }],
					}),
				);
			});

			test('names the pivot of an unwrapped group when only that group has one', () => {
				// Given unpivoted nots of a pivoted and and of a pivoted or
				const ofAnd = describe({
					content: [{ content: [deceased, over90], op: 'and', pivot: 'donors' }],
					op: 'not',
				});
				const ofOr = describe({
					content: [{ content: [deceased, over90], op: 'or', pivot: 'donors' }],
					op: 'not',
				});

				// When they are described
				// Then the unwrapped group's pivot is named, the same item for "not all of", any for "none of"
				assert.deepEqual(
					ofAnd,
					groupSaying(0, 'notAllOf', [deceasedSaid(2), over90Said(3)], {
						pivots: [{ path: 'donors', scope: 'same' }],
					}),
				);
				assert.deepEqual(
					ofOr,
					groupSaying(0, 'noneOf', [deceasedSaid(2), over90Said(3)], {
						pivots: [{ path: 'donors', scope: 'any' }],
					}),
				);
			});

			test('names both pivots, the unwrapped group first, when the not and its group have one each', () => {
				// Given pivoted nots of a pivoted and and of a pivoted or
				const ofAnd = describe({
					content: [{ content: [lung, large], op: 'and', pivot: 'donors.specimens' }],
					op: 'not',
					pivot: 'donors',
				});
				const ofOr = describe({
					content: [{ content: [lung, large], op: 'or', pivot: 'donors.specimens' }],
					op: 'not',
					pivot: 'donors',
				});

				// When they are described
				// Then both pivots are named, the same items for "not all of", any for "none of"
				assert.deepEqual(
					ofAnd,
					groupSaying(0, 'notAllOf', [lungSaid(2), largeSaid(3)], {
						pivots: [
							{ path: 'donors.specimens', scope: 'same' },
							{ path: 'donors', scope: 'same' },
						],
					}),
				);
				assert.deepEqual(
					ofOr,
					groupSaying(0, 'noneOf', [lungSaid(2), largeSaid(3)], {
						pivots: [
							{ path: 'donors.specimens', scope: 'any' },
							{ path: 'donors', scope: 'any' },
						],
					}),
				);
			});
		});
	});

	suite('a pivot, named only where it scopes a condition on a field within its path', () => {
		// Fields outside the nested `donors`, under which a pivot on `donors` scopes nothing
		const outsideStatus = condition('donor.status', ['alive']);
		const outsideSex = condition('donor.sex', ['F']);
		const outsideStatusSaid = (index: number): SqonLeafDescription =>
			leafSaying(index, 'donor.status', 'is', 'in', ['alive']);
		const outsideSexSaid = (index: number): SqonLeafDescription =>
			leafSaying(index, 'donor.sex', 'is', 'in', ['F']);

		test('names no pivot over conditions outside its path, and a not of several reads "none of"', () => {
			// Given a not of two leaves on fields outside its pivot's path
			// When it is described
			const description = describe({ content: [outsideStatus, outsideSex], op: 'not', pivot: 'donors' });

			// Then the pivot scopes nothing, so it is not named, and the not excludes a document matching either
			assert.deepEqual(description, groupSaying(0, 'noneOf', [outsideStatusSaid(1), outsideSexSaid(2)]));
		});

		test('leaves a root and or or whose pivot scopes nothing without brackets', () => {
			// Given root groups pivoted on a path none of their fields is within
			const pivotedAnd = describe({ content: [outsideStatus, outsideSex], op: 'and', pivot: 'donors' });
			const pivotedOr = describe({ content: [outsideStatus, outsideSex], op: 'or', pivot: 'donors' });

			// When they are described
			// Then each reads as the unpivoted group it means
			assert.deepEqual(
				pivotedAnd,
				groupSaying(0, 'and', [outsideStatusSaid(1), outsideSexSaid(2)], { bracketed: false }),
			);
			assert.deepEqual(
				pivotedOr,
				groupSaying(0, 'or', [outsideStatusSaid(1), outsideSexSaid(2)], { bracketed: false }),
			);
		});

		test('names a pivot whose only condition within its path sits deeper in the group', () => {
			// Given a pivoted and of a field outside its path and an or holding one field within it
			const description = describe({
				content: [outsideSex, { content: [alive, outsideStatus], op: 'or' }],
				op: 'and',
				pivot: 'donors',
			});

			// When it is described
			// Then the pivot is named, since it scopes the condition in the or
			assert.deepEqual(
				description,
				groupSaying(0, 'and', [outsideSexSaid(1), groupSaying(2, 'or', [aliveSaid(3), outsideStatusSaid(4)])], {
					pivots: [{ path: 'donors', scope: 'same' }],
				}),
			);
		});

		test('names a pivot over a wildcard searching a field within its path', () => {
			// Given a pivoted or of a wildcard on a field within the pivot's path and one outside it
			const description = describe({
				content: [wildcard(['donor.id', 'donors.name'], 'AB*'), outsideSex],
				op: 'or',
				pivot: 'donors',
			});

			// When it is described
			// Then the pivot is named
			assert.equal(description.kind === 'group' && description.pivots.length, 1);
		});

		test('names no pivot over a group holding only an empty group', () => {
			// Given a pivoted and holding an empty or
			// When it is described
			const description = describe({ content: [{ content: [], op: 'or' }], op: 'and', pivot: 'donors' });

			// Then no condition is under the pivot, so it is not named
			assert.deepEqual(description, groupSaying(0, 'and', [groupSaying(1, 'or', [])], { bracketed: false }));
		});

		test('names no pivot over a field named as the path itself, which is not within it', () => {
			// Given a pivoted and of a condition on the field the pivot names
			// When it is described
			const description = describe({
				content: [condition('donors', ['x']), outsideSex],
				op: 'and',
				pivot: 'donors',
			});

			// Then the pivot is not named
			assert.deepEqual(
				description,
				groupSaying(0, 'and', [leafSaying(1, 'donors', 'is', 'in', ['x']), outsideSexSaid(2)], {
					bracketed: false,
				}),
			);
		});

		test("names only the pivot that scopes the unwrapped group's conditions", () => {
			// Given an unpivoted not of an and pivoted outside its fields' path, and a not pivoted outside its fields'
			// path holding an and pivoted on it
			const unscopedAnd = describe({
				content: [{ content: [outsideStatus, outsideSex], op: 'and', pivot: 'donors' }],
				op: 'not',
			});
			const unscopedNot = describe({
				content: [{ content: [alive, female], op: 'and', pivot: 'donors' }],
				op: 'not',
				pivot: 'samples',
			});

			// When they are described
			// Then each names only the pivot scoping a condition
			assert.deepEqual(unscopedAnd, groupSaying(0, 'notAllOf', [outsideStatusSaid(2), outsideSexSaid(3)]));
			assert.deepEqual(
				unscopedNot,
				groupSaying(0, 'notAllOf', [aliveSaid(2), femaleSaid(3)], {
					pivots: [{ path: 'donors', scope: 'same' }],
				}),
			);
		});

		['', '.'].forEach((pivot) => {
			test(`reads the pivot ${JSON.stringify(pivot)} as no pivot, since it names no nested field`, () => {
				// Given groups and a leaf with a pivot that names no nested field, over fields whose names begin with
				// that pivot and a dot, as a field within a real pivot's path would
				const status = condition(`${pivot}.status`, ['alive']);
				const sex = condition(`${pivot}.sex`, ['F']);
				const statusSaid = leafSaying(1, `${pivot}.status`, 'is', 'in', ['alive']);
				const sexSaid = leafSaying(2, `${pivot}.sex`, 'is', 'in', ['F']);
				const notOfTwo = describe({ content: [status, sex], op: 'not', pivot });
				const rootAnd = describe({ content: [status, sex], op: 'and', pivot });
				const pivotedAll = describe({
					content: { fieldName: `${pivot}.tags`, value: ['x', 'y'] },
					op: 'all',
					pivot,
				});

				// When they are described
				// Then each reads as it would with no pivot
				assert.deepEqual(notOfTwo, groupSaying(0, 'noneOf', [statusSaid, sexSaid]));
				assert.deepEqual(rootAnd, groupSaying(0, 'and', [statusSaid, sexSaid], { bracketed: false }));
				assert.deepEqual(pivotedAll, leafSaying(0, `${pivot}.tags`, 'hasAllOf', 'all', ['x', 'y']));
			});
		});
	});

	suite("a leaf's own pivot", () => {
		const pivotedLeaf = (fieldName: string, value: SqonScalar[], op: string, pivot: string): TestLeaf => ({
			content: { fieldName, value },
			op,
			pivot,
		});

		test('names the pivot of an all of several values on a field within its path, as the same item', () => {
			// Given pivoted alls of two values, on a field within the pivot's path, a deeper path, and an outer one
			const own = describe(pivotedLeaf('donors.tags', ['x', 'y'], 'all', 'donors'));
			const inner = describe(pivotedLeaf('donors.specimens.tags', ['x', 'y'], 'all', 'donors.specimens'));
			const outer = describe(pivotedLeaf('donors.specimens.tags', ['x', 'y'], 'all', 'donors'));

			// When they are described
			// Then each names its pivot, since one item of that path has to hold both values
			assert.deepEqual(
				own,
				leafSaying(0, 'donors.tags', 'hasAllOf', 'all', ['x', 'y'], [{ path: 'donors', scope: 'same' }]),
			);
			assert.deepEqual(
				inner,
				leafSaying(
					0,
					'donors.specimens.tags',
					'hasAllOf',
					'all',
					['x', 'y'],
					[{ path: 'donors.specimens', scope: 'same' }],
				),
			);
			assert.deepEqual(
				outer,
				leafSaying(
					0,
					'donors.specimens.tags',
					'hasAllOf',
					'all',
					['x', 'y'],
					[{ path: 'donors', scope: 'same' }],
				),
			);
		});

		test('names no pivot for an all whose pivot changes nothing', () => {
			// Given an unpivoted all, a pivoted all of one value, and a pivoted all on a field outside its path
			const unpivoted = describe(condition('donors.tags', ['x', 'y'], 'all'));
			const oneValue = describe(pivotedLeaf('donors.tags', ['x'], 'all', 'donors'));
			const outside = describe(pivotedLeaf('donor.tags', ['x', 'y'], 'all', 'donors'));

			// When they are described
			// Then none names a pivot: each value may sit on its own item, one value needs one item anyway, and a
			// field outside the path is not scoped by it
			assert.deepEqual(unpivoted, leafSaying(0, 'donors.tags', 'hasAllOf', 'all', ['x', 'y']));
			assert.deepEqual(oneValue, leafSaying(0, 'donors.tags', 'has', 'all', ['x']));
			assert.deepEqual(outside, leafSaying(0, 'donor.tags', 'hasAllOf', 'all', ['x', 'y']));
		});

		const unreadPivots: [op: string, values: SqonScalar[], phrase: SqonLeafPhrase][] = [
			['in', ['x', 'y'], 'isOneOf'],
			['not-in', ['x', 'y'], 'isNoneOf'],
			['some-not-in', ['x', 'y'], 'isNoneOf'],
			['gte', [1, 2], 'asWritten'],
			['between', [1, 2], 'asWritten'],
		];

		unreadPivots.forEach(([op, values, phrase]) => {
			test(`names no pivot for ${op}, whose pivot the router leaves unread`, () => {
				// Given a pivoted leaf on a field within the pivot's path
				// When it is described, with every field flat
				const description = describe(pivotedLeaf('donors.tags', values, op, 'donors'), {
					isFlatField: () => true,
				});

				// Then it names no pivot
				assert.deepEqual(description, leafSaying(0, 'donors.tags', phrase, op, values));
			});
		});

		test('names no pivot for a wildcard', () => {
			// Given a pivoted wildcard on a field within the pivot's path
			// When it is described
			const description = describe({ ...wildcard(['donors.name'], 'AB*'), pivot: 'donors' });

			// Then it names no pivot
			assert.equal(description.kind === 'leaf' && description.pivots.length, 0);
		});
	});

	suite('an empty group', () => {
		test('is described at the root, of every operator, with nothing in it', () => {
			// Given empty root groups of each operator
			// When they are described
			// Then each holds nothing, and only the not is bracketed
			assert.deepEqual(describe({ content: [], op: 'and' }), groupSaying(0, 'and', [], { bracketed: false }));
			assert.deepEqual(describe({ content: [], op: 'or' }), groupSaying(0, 'or', [], { bracketed: false }));
			assert.deepEqual(describe({ content: [], op: 'not' }), groupSaying(0, 'not', []));
		});

		test('names no pivot, since it matches every document whatever its pivot', () => {
			// Given empty pivoted groups, at the root and nested
			const root = describe({ content: [], op: 'and', pivot: 'donors' });
			const nested = describe({ content: [female, { content: [], op: 'or', pivot: 'donors' }], op: 'and' });
			const pivotedNot = describe({ content: [], op: 'not', pivot: 'donors' });

			// When they are described
			// Then none names its pivot, and the root and, naming none, needs no brackets
			assert.deepEqual(root, groupSaying(0, 'and', [], { bracketed: false }));
			assert.deepEqual(
				nested,
				groupSaying(0, 'and', [femaleSaid(1), groupSaying(2, 'or', [])], { bracketed: false }),
			);
			assert.deepEqual(pivotedNot, groupSaying(0, 'not', []));
		});

		test('is kept where it sits among conditions, bracketed', () => {
			// Given an or of a leaf and an empty and
			// When it is described
			const description = describe({ content: [female, { content: [], op: 'and' }], op: 'or' });

			// Then the empty and is described after the leaf, holding nothing
			assert.deepEqual(
				description,
				groupSaying(0, 'or', [femaleSaid(1), groupSaying(2, 'and', [])], { bracketed: false }),
			);
		});

		test('is not unwrapped by a not, which reads "not" over it', () => {
			// Given nots of an empty or, of an empty and, and of an empty pivoted and, the not pivoted too
			const ofOr = describe({ content: [{ content: [], op: 'or' }], op: 'not' });
			const ofAnd = describe({ content: [{ content: [], op: 'and' }], op: 'not' });
			const ofPivotedAnd = describe({
				content: [{ content: [], op: 'and', pivot: 'donors.specimens' }],
				op: 'not',
				pivot: 'donors',
			});

			// When they are described
			// Then each is "not" over the empty group in its own brackets, since "none of ( )" would say every
			// document and the not of an empty group matches none; and no pivot is named, as no condition is under it
			assert.deepEqual(ofOr, groupSaying(0, 'not', [groupSaying(1, 'or', [])]));
			assert.deepEqual(ofAnd, groupSaying(0, 'not', [groupSaying(1, 'and', [])]));
			assert.deepEqual(ofPivotedAnd, groupSaying(0, 'not', [groupSaying(1, 'and', [])]));
		});
	});

	suite('deep nesting', () => {
		test('describes each level by its own rules, every leaf at its own index', () => {
			// Given an or holding an and that holds an or, beside a pivoted not of a not of an and
			const sqon: TestNode = {
				content: [
					condition('a', ['1']),
					{
						content: [
							condition('b', ['2']),
							{ content: [condition('c', ['3']), condition('d', ['4', '5'])], op: 'or' },
						],
						op: 'and',
					},
					{
						content: [
							{
								content: [
									{ content: [condition('p.e', ['6']), condition('p.f', [7], 'lt')], op: 'and' },
								],
								op: 'not',
							},
						],
						op: 'not',
						pivot: 'p',
					},
				],
				op: 'or',
			};

			// When it is described
			const description = describe(sqon);

			// Then every group is described by its own rules, and every leaf keeps its visit index
			assert.deepEqual(
				description,
				groupSaying(
					0,
					'or',
					[
						leafSaying(1, 'a', 'is', 'in', ['1']),
						groupSaying(2, 'and', [
							leafSaying(3, 'b', 'is', 'in', ['2']),
							groupSaying(4, 'or', [
								leafSaying(5, 'c', 'is', 'in', ['3']),
								leafSaying(6, 'd', 'isOneOf', 'in', ['4', '5']),
							]),
						]),
						groupSaying(
							7,
							'not',
							[
								groupSaying(8, 'notAllOf', [
									leafSaying(10, 'p.e', 'is', 'in', ['6']),
									leafSaying(11, 'p.f', 'asWritten', 'lt', [7]),
								]),
							],
							{ pivots: [{ path: 'p', scope: 'any' }] },
						),
					],
					{ bracketed: false },
				),
			);
		});

		test('describes a chain of groups many levels deep, down to its one leaf', () => {
			// Given a leaf under ten groups, alternating and and or, each holding the next
			const depth = 10;
			const chain = Array.from({ length: depth }).reduce<TestNode>(
				(inner, _unused, level) => ({ content: [inner], op: level % 2 === 0 ? 'and' : 'or' }),
				condition('a', ['1']),
			);

			// When it is described
			const description = describe(chain);

			// Then each group holds the next, bracketed below the root, and the leaf is at the last index
			const expected = Array.from({ length: depth }).reduce<SqonDescription>(
				(inner, _unused, level) =>
					groupSaying(depth - 1 - level, level % 2 === 0 ? 'and' : 'or', [inner], {
						bracketed: level !== depth - 1,
					}),
				leafSaying(depth, 'a', 'is', 'in', ['1']),
			);
			assert.deepEqual(description, expected);
		});
	});
});
