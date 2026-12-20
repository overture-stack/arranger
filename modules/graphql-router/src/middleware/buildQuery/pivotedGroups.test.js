import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import buildQuery, { collapseNestedFilters } from '#middleware/buildQuery/index.js';

const nestedFieldNames = ['files'];
const compile = (filters) => buildQuery({ filters, nestedFieldNames });

const clause = (fieldName, value) => ({ content: { fieldName, value }, op: 'in' });
const group = (op, content, pivot) => ({ content, op, ...(pivot && { pivot }) });

const bamFile = clause('files.file_type', ['bam']);
const bigFile = clause('files.size', ['big']);
const kindA = clause('kind', ['a']);
const kindB = clause('kind', ['b']);

/** The nested clauses on `files` among a compiled bool's clauses of one kind. */
const nestedOnFiles = (compiled, kind) => compiled.bool[kind].filter((clause) => clause.nested?.path === 'files');

/** The conditions a nested clause holds for one item, whichever kind of clause holds them. */
const itemConditions = (nested) => Object.values(nested.nested.query.bool).flat();

/** The bounds of every range among some conditions, sorted. */
const boundsOf = (conditions) =>
	conditions
		.flatMap((condition) =>
			condition.range
				? Object.values(condition.range).map(({ boost: _boost, ...bound }) => Object.values(bound))
				: [],
		)
		.flat()
		.sort();

const compileOnTwoPaths = (filters) => buildQuery({ filters, nestedFieldNames: ['donors', 'files'] });

const female = clause('donors.sex', ['female']);
const donorD1 = clause('donors.donor_id', ['D1']);
const stageI = clause('donors.stage', ['I']);
const notIn = (fieldName, value) => ({ content: { fieldName, value }, op: 'not-in' });

const terms = (fieldName, value) => ({ terms: { boost: 0, [fieldName]: value } });
const nestedMust = (path, ...conditions) => ({ nested: { path, query: { bool: { must: conditions } } } });
const nestedMustNot = (path, ...conditions) => ({ nested: { path, query: { bool: { must_not: conditions } } } });
const negated = (...clauses) => ({ bool: { must_not: clauses } });

/** A clause as text with its keys sorted at every depth, so two clauses compare by content alone. */
const canonical = (value) =>
	JSON.stringify(value, (_key, held) =>
		held && typeof held === 'object' && !Array.isArray(held)
			? Object.fromEntries(Object.entries(held).sort(([one], [other]) => one.localeCompare(other)))
			: held,
	);

/** The kinds of clause a compiled group holds, and the clauses it negates, in an order set by their content. */
const negatedClauses = ({ bool }) => ({
	clauses: bool.must_not.map(canonical).sort(),
	kinds: Object.keys(bool),
});

suite('middleware/buildQuery: pivoted groups', () => {
	// A pivot requires the conditions under it on that path to hold for the same nested item, so
	// every condition on files lands in one nested clause, whichever child comes first.
	suite('a pivoted and holds its nested conditions to one item, whatever its first child', () => {
		const firstChildren = [
			['a nested condition', null],
			['a condition on another field', kindA],
			['an empty and', group('and', [])],
			['an empty or', group('or', [])],
			['an empty not', group('not', [])],
		];

		for (const [description, first] of firstChildren) {
			test(`when the first child is ${description}`, () => {
				const content = first ? [first, bamFile, bigFile] : [bamFile, bigFile];
				const nested = nestedOnFiles(compile(group('and', content, 'files')), 'must');

				assert.equal(nested.length, 1);
				assert.equal(itemConditions(nested[0]).length, 2);
			});
		}
	});

	// A not negates each child independently, so two children that are not nested on the pivot path
	// must stay two clauses: merged into one, "not A and not B" would read as "not (A or B)".
	suite('a pivoted not keeps every child that is not nested on its path as its own clause', () => {
		for (const [description, inner] of [
			['not', (child) => group('not', [child])],
			['and', (child) => group('and', [child])],
		]) {
			test(`for children that are ${description} groups`, () => {
				const compiled = compile(group('not', [bamFile, inner(kindA), inner(kindB)], 'files'));

				assert.equal(compiled.bool.must_not.length, 3);
				assert.equal(nestedOnFiles(compiled, 'must_not').length, 1);
			});
		}

		test('for an empty group beside one, which keeps meaning every document', () => {
			const compiled = compile(group('not', [bamFile, group('not', []), group('not', [kindB])], 'files'));

			assert.equal(compiled.bool.must_not.length, 3);
			assert.ok(
				compiled.bool.must_not.some((clause) => clause.bool && Object.values(clause.bool).flat().length === 0),
			);
		});

		test('while its nested conditions still hold for the same item', () => {
			const nested = nestedOnFiles(compile(group('not', [bamFile, bigFile], 'files')), 'must_not');

			assert.equal(nested.length, 1);
			assert.equal(itemConditions(nested[0]).length, 2);
		});
	});

	// A condition under a pivoted group on a field outside the pivot's path is tested on the document as a whole, so
	// under a not it is negated on its own, whichever nested path it lies on.
	suite("a pivoted not negates on its own each condition on a nested path other than the pivot's", () => {
		test("for two conditions on another nested path, beside one on the pivot's path", () => {
			// Given a not pivoted on the files, over a file condition and two donor conditions
			const filters = group('not', [bamFile, female, donorD1], 'files');

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then each donor condition is a clause of its own, beside the file condition
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.file_type', ['bam'])),
						nestedMust('donors', terms('donors.sex', ['female'])),
						nestedMust('donors', terms('donors.donor_id', ['D1'])),
					),
				),
			);
		});

		test('whichever child comes first', () => {
			// Given the same conditions, the donor conditions written before the file condition
			const filters = group('not', [female, donorD1, bamFile], 'files');

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then each donor condition is still a clause of its own
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.file_type', ['bam'])),
						nestedMust('donors', terms('donors.sex', ['female'])),
						nestedMust('donors', terms('donors.donor_id', ['D1'])),
					),
				),
			);
		});

		test("for three conditions on another nested path, mixed with conditions on the pivot's path and on root fields", () => {
			// Given a not pivoted on the files, over two file conditions, three donor conditions and two root conditions
			const filters = group('not', [kindA, bamFile, female, bigFile, donorD1, kindB, stageI], 'files');

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then the file conditions hold for one file, and each donor and root condition is a clause of its own
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						terms('kind', ['a']),
						nestedMust('files', terms('files.file_type', ['bam']), terms('files.size', ['big'])),
						nestedMust('donors', terms('donors.sex', ['female'])),
						nestedMust('donors', terms('donors.donor_id', ['D1'])),
						terms('kind', ['b']),
						nestedMust('donors', terms('donors.stage', ['I'])),
					),
				),
			);
		});

		test('for not-in conditions on another nested path', () => {
			// Given a not pivoted on the files, over a file condition and two donor exclusions
			const filters = group(
				'not',
				[bamFile, notIn('donors.sex', ['female']), notIn('donors.donor_id', ['D1'])],
				'files',
			);

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then each donor exclusion is a clause of its own
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.file_type', ['bam'])),
						nestedMustNot('donors', terms('donors.sex', ['female'])),
						nestedMustNot('donors', terms('donors.donor_id', ['D1'])),
					),
				),
			);
		});

		test('in a pivoted not inside it, as in the outer one', () => {
			// Given a not pivoted on the files, holding a donor condition and a second not pivoted on the files that
			// holds a file condition and two donor conditions
			const filters = group('not', [bamFile, female, group('not', [bigFile, donorD1, stageI], 'files')], 'files');

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then at both depths each donor condition is a clause of its own
			const inner = compiled.bool.must_not.find((clause) => clause.bool);
			assert.deepEqual(
				negatedClauses(inner),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.size', ['big'])),
						nestedMust('donors', terms('donors.donor_id', ['D1'])),
						nestedMust('donors', terms('donors.stage', ['I'])),
					),
				),
			);
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.file_type', ['bam'])),
						nestedMust('donors', terms('donors.sex', ['female'])),
						inner,
					),
				),
			);
		});

		test('beside an unpivoted not inside it, which negates each of its own conditions', () => {
			// Given a not pivoted on the files, holding a donor condition and an unpivoted not over two donor conditions
			const filters = group('not', [bamFile, female, group('not', [donorD1, stageI])], 'files');

			// When it is compiled
			const compiled = compileOnTwoPaths(filters);

			// Then the donor condition is a clause of its own, and so is each condition of the inner not
			assert.deepEqual(
				negatedClauses(compiled),
				negatedClauses(
					negated(
						nestedMust('files', terms('files.file_type', ['bam'])),
						nestedMust('donors', terms('donors.sex', ['female'])),
						negated(
							nestedMust('donors', terms('donors.donor_id', ['D1'])),
							nestedMust('donors', terms('donors.stage', ['I'])),
						),
					),
				),
			);
		});
	});

	// The rule above changes only a pivoted not: these pin the compiled queries of a pivoted and and a pivoted or
	// holding the same conditions.
	suite(
		"a pivoted and and a pivoted or keep their compiled queries for conditions on a nested path other than the pivot's",
		() => {
			const content = [kindA, bamFile, female, bigFile, donorD1, kindB, stageI];

			test('for a pivoted and', () => {
				// Given an and pivoted on the files, over the same mix of file, donor and root conditions
				// When it is compiled
				const compiled = compileOnTwoPaths(group('and', content, 'files'));

				// Then its query is as pinned
				assert.deepEqual(compiled, {
					bool: {
						must: [
							terms('kind', ['a']),
							nestedMust('files', terms('files.file_type', ['bam']), terms('files.size', ['big'])),
							terms('kind', ['b']),
							nestedMust(
								'donors',
								terms('donors.sex', ['female']),
								terms('donors.donor_id', ['D1']),
								terms('donors.stage', ['I']),
							),
						],
					},
				});
			});

			test('for a pivoted or', () => {
				// Given an or pivoted on the files, over the same mix of file, donor and root conditions
				// When it is compiled
				const compiled = compileOnTwoPaths(group('or', content, 'files'));

				// Then its query is as pinned
				assert.deepEqual(compiled, {
					bool: {
						should: [
							terms('kind', ['a']),
							nestedMust('files', terms('files.file_type', ['bam'])),
							nestedMust('donors', terms('donors.sex', ['female'])),
							nestedMust('files', terms('files.size', ['big'])),
							nestedMust('donors', terms('donors.donor_id', ['D1'])),
							terms('kind', ['b']),
							nestedMust('donors', terms('donors.stage', ['I'])),
						],
					},
				});
			});
		},
	);

	// some-not-in is universal on a nested field: no item holds any listed value. With __missing__
	// listed, that is "no item lacks the field", which a document with no items meets.
	suite('some-not-in with __missing__ on a nested field', () => {
		test('compiles to no item lacking the field', () => {
			assert.deepEqual(
				compile({ content: { fieldName: 'files.file_type', value: ['__missing__'] }, op: 'some-not-in' }),
				{
					bool: {
						must_not: [
							{
								nested: {
									path: 'files',
									query: { bool: { must_not: [{ exists: { boost: 0, field: 'files.file_type' } }] } },
								},
							},
						],
					},
				},
			);
		});

		test('on a flat field, compiles the same as not-in', () => {
			const someNotIn = compile({ content: { fieldName: 'kind', value: ['__missing__'] }, op: 'some-not-in' });
			const notIn = compile({ content: { fieldName: 'kind', value: ['__missing__'] }, op: 'not-in' });

			assert.deepEqual(someNotIn, notIn);
		});
	});

	// No client filter beside an access filter reaches inside the access filter's pivoted group: the
	// access filter compiles exactly as it does alone, whatever sits next to it.
	suite('an access filter with a pivoted group compiles the same beside any client filter', () => {
		const pivotedAnd = group('and', [bamFile, bigFile], 'files');
		const pivotedNot = group('not', [bamFile, group('not', [kindA])], 'files');

		const compositions = [
			['a plain clause before a pivoted and', pivotedAnd, (access) => group('and', [kindB, access])],
			[
				'a pivoted client and before a pivoted and',
				pivotedAnd,
				(access) => group('and', [group('and', [kindB], 'files'), access]),
			],
			[
				'a pivoted client and holding an empty or',
				pivotedAnd,
				(access) => group('and', [group('and', [group('or', [])], 'files'), access]),
			],
			[
				'a pivoted client and after a pivoted and',
				pivotedAnd,
				(access) => group('and', [access, group('and', [kindB], 'files')]),
			],
			[
				'a client or of nested and plain clauses',
				pivotedAnd,
				(access) => group('and', [group('or', [clause('files.size', ['small']), kindB]), access]),
			],
			[
				'a plain client not before a pivoted not',
				pivotedNot,
				(access) => group('and', [group('not', [kindB]), access]),
			],
			[
				'a pivoted client not before a pivoted not',
				pivotedNot,
				(access) =>
					group('and', [
						group('not', [clause('files.size', ['small']), group('not', [kindB])], 'files'),
						access,
					]),
			],
		];

		for (const [description, access, compose] of compositions) {
			test(`with ${description}`, () => {
				const alone = compile(access);
				const composed = compile(compose(access));

				assert.ok(
					composed.bool.must.some((clause) => JSON.stringify(clause) === JSON.stringify(alone)),
					`the access filter's compiled form is missing from ${JSON.stringify(composed)}`,
				);
			});
		}
	});

	// A clause can hold several conditions for its one item, such as a range given several bounds that are not all
	// numbers, and a pivot merging it into a sibling on the same path keeps every one of them.
	suite(
		'a pivoted group keeps every bound of a range clause on its path, whichever position the clause holds',
		() => {
			const createdSince = {
				content: { fieldName: 'files.created', value: ['2024-01-01', '2024-06-01'] },
				op: 'gte',
			};

			for (const [op, kind] of [
				['and', 'must'],
				['not', 'must_not'],
			]) {
				for (const [position, content] of [
					['first', [createdSince, bamFile]],
					['later', [bamFile, createdSince]],
				]) {
					test(`in a pivoted ${op}, with the range ${position}`, () => {
						const nested = nestedOnFiles(compile(group(op, content, 'files')), kind);

						assert.equal(nested.length, 1);
						assert.deepEqual(boundsOf(itemConditions(nested[0])), ['2024-01-01', '2024-06-01']);
						assert.equal(itemConditions(nested[0]).filter((condition) => condition.terms).length, 1);
					});
				}
			}
		},
	);

	suite('merging a nested clause into a sibling on its path', () => {
		const condition = (name) => ({ term: { [`files.${name}`]: name } });
		const onFiles = (bool) => ({ nested: { path: 'files', query: { bool } } });

		test('keeps every condition it holds, under must and must_not alike', () => {
			// Given a sibling on files, and a clause on files holding conditions under must and must_not
			const sibling = onFiles({ must: [condition('a')] });
			const holdingBoth = onFiles({ must: [condition('b'), condition('c')], must_not: [condition('d')] });

			// When the clause merges into the sibling
			const merged = collapseNestedFilters({ bools: [sibling], esFilter: holdingBoth });

			// Then one clause on files holds every condition, each under its own kind
			assert.deepEqual(merged, [
				onFiles({ must: [condition('a'), condition('b'), condition('c')], must_not: [condition('d')] }),
			]);
		});
	});
});
