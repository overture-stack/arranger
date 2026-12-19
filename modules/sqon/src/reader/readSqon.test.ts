import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import { SQON_OP_ALIASES } from '#operators/index.js';
import { SQON_MAX_DEPTH } from '#schema/depth.js';
import { SqonSchema } from '#schema/index.js';

import { SqonReadError } from './errors.js';
import { readSqon } from './readSqon.js';

type Problem = SqonReadError['problem'];

const leaf = (fieldName: string, extra: Record<string, unknown> = {}) => ({
	content: { fieldName, value: ['a'] },
	op: 'in',
	...extra,
});

const nestInAnds = (depth: number, innermost: unknown): unknown =>
	Array.from({ length: depth }).reduce((node) => ({ content: [node], op: 'and' }), innermost);

/** Deepest JSON level of `value`, counted as `checkSqonDepth` counts it: the root at 0. */
const jsonDepth = (value: unknown): number => {
	const children = Array.isArray(value)
		? value
		: value !== null && typeof value === 'object'
			? Object.values(value)
			: [];
	return children.length > 0 ? 1 + Math.max(...children.map(jsonDepth)) : 0;
};

const deepFreeze = <Value>(value: Value): Value => {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		return Object.freeze(value);
	}
	return value;
};

/** The error thrown by `readSqon` for `sqon`; fails the test if it reads it or throws anything else. */
const refusalOf = (sqon: unknown): SqonReadError => {
	try {
		readSqon(sqon);
	} catch (error) {
		if (error instanceof SqonReadError) {
			return error;
		}
		throw error;
	}
	return assert.fail('readSqon returned a reading for a SQON it should refuse');
};

suite('readSqon', () => {
	suite('reads every node of a SQON', () => {
		test('reads a single leaf at the root as one leaf with no ancestors', () => {
			// Given a SQON that is one leaf, with no group around it
			const sqon = leaf('donors.sex');

			// When it is read
			const { visits } = readSqon(sqon);

			// Then it is the one visit: a leaf at the root, enclosed by nothing
			assert.equal(visits.length, 1);
			assert.deepEqual(visits[0], {
				ancestors: [],
				childIndexes: [],
				index: 0,
				kind: 'leaf',
				location: [],
				negations: 0,
				node: sqon,
				op: 'in',
				parentIndex: null,
				pivot: null,
			});
			assert.equal(visits[0]?.node, sqon);
		});

		test('visits a group and each of its children in written order, with their locations', () => {
			// Given and[A, or[B, C], D]
			const [a, b, c, d] = [leaf('a'), leaf('b'), leaf('c'), leaf('d')];
			const inner = { content: [b, c], op: 'or' };
			const sqon = { content: [a, inner, d], op: 'and' };

			// When it is read
			const { visits } = readSqon(sqon);

			// Then the visits are pre-order, children in written order, each node the input's own object
			assert.deepEqual(
				visits.map((visit) => visit.node),
				[sqon, a, inner, b, c, d],
			);
			visits.forEach((visit, position) => {
				assert.equal(visit.node, [sqon, a, inner, b, c, d][position]);
				assert.equal(visit.index, position);
			});
			assert.deepEqual(
				visits.map((visit) => visit.location),
				[[], [0], [1], [1, 0], [1, 1], [2]],
			);
			assert.deepEqual(
				visits.map((visit) => visit.kind),
				['group', 'leaf', 'group', 'leaf', 'leaf', 'leaf'],
			);

			// And each group lists its children's indexes in written order, and each child its parent's
			assert.deepEqual(
				visits.map((visit) => visit.childIndexes),
				[[1, 2, 5], [], [3, 4], [], [], []],
			);
			assert.deepEqual(
				visits.map((visit) => visit.parentIndex),
				[null, 0, 0, 2, 2, 0],
			);
		});

		test('reports every operator alias in its canonical form, and the node keeps what was written', () => {
			// Given every alias SQON accepts, with the canonical operator each stands for
			const aliases: [string, string, Record<string, unknown>][] = [
				['!=', 'not-in', { fieldName: 'a', value: ['x'] }],
				['!==', 'not-in', { fieldName: 'a', value: ['x'] }],
				['<', 'lt', { fieldName: 'a', value: 1 }],
				['<=', 'lte', { fieldName: 'a', value: 1 }],
				['=', 'in', { fieldName: 'a', value: ['x'] }],
				['==', 'in', { fieldName: 'a', value: ['x'] }],
				['===', 'in', { fieldName: 'a', value: ['x'] }],
				['>', 'gt', { fieldName: 'a', value: 1 }],
				['>=', 'gte', { fieldName: 'a', value: 1 }],
				['filter', 'wildcard', { fieldNames: ['a'], value: '*x*' }],
			];
			assert.deepEqual(
				aliases.map(([alias]) => alias).sort(),
				Object.keys(SQON_OP_ALIASES).sort(),
				'the list above names every alias the module accepts',
			);

			for (const [alias, canonical, content] of aliases) {
				const sqon = { content, op: alias };

				// When a leaf written with the alias is read
				const [visit] = readSqon(sqon).visits;

				// Then its operator is the canonical one, and the node still holds the alias
				assert.equal(visit?.op, canonical, alias);
				assert.equal(visit?.node.op, alias);
				assert.equal(sqon.op, alias);
			}
		});

		test('reports every canonical operator as itself', () => {
			// Given a leaf for each field operator inside a group for each group operator
			const leaves = [
				{ content: { fieldName: 'a', value: ['x'] }, op: 'all' },
				{ content: { fieldName: 'a', value: [1, 2] }, op: 'between' },
				{ content: { fieldName: 'a', value: 1 }, op: 'gt' },
				{ content: { fieldName: 'a', value: 1 }, op: 'gte' },
				{ content: { fieldName: 'a', value: ['x'] }, op: 'in' },
				{ content: { fieldName: 'a', value: 1 }, op: 'lt' },
				{ content: { fieldName: 'a', value: 1 }, op: 'lte' },
				{ content: { fieldName: 'a', value: ['x'] }, op: 'not-in' },
				{ content: { fieldName: 'a', value: ['x'] }, op: 'some-not-in' },
				{ content: { fieldNames: ['a'], value: '*x*' }, op: 'wildcard' },
			];
			const sqon = { content: [{ content: [{ content: leaves, op: 'or' }], op: 'not' }], op: 'and' };

			// When it is read
			const { visits } = readSqon(sqon);

			// Then each operator is reported as written
			assert.deepEqual(
				visits.map((visit) => visit.op),
				['and', 'not', 'or', ...leaves.map(({ op }) => op)],
			);
		});

		test('counts, for each node, the not groups enclosing it', () => {
			// Given not[A, not[B, or[C]]]
			const [a, b, c] = [leaf('a'), leaf('b'), leaf('c')];
			const sqon = { content: [a, { content: [b, { content: [c], op: 'or' }], op: 'not' }], op: 'not' };

			// When it is read
			const { visits } = readSqon(sqon);

			// Then A sits under one not, and B and C under two; a not does not count itself
			const negationsOf = (node: unknown) => visits.find((visit) => visit.node === node)?.negations;
			assert.equal(negationsOf(a), 1);
			assert.equal(negationsOf(b), 2);
			assert.equal(negationsOf(c), 2);
			assert.deepEqual(
				visits.map((visit) => visit.negations),
				[0, 1, 1, 2, 2, 2],
			);
		});

		test('counts negations at odd and even depths, through groups that are not not', () => {
			// Given a leaf under three nots, and one under two nots separated by ands
			const odd = leaf('odd');
			const even = leaf('even');
			const sqon = {
				content: [
					{ content: [{ content: [{ content: [odd], op: 'not' }], op: 'not' }], op: 'not' },
					{ content: [{ content: [{ content: [even], op: 'not' }], op: 'and' }], op: 'not' },
				],
				op: 'and',
			};

			// When it is read
			const { visits } = readSqon(sqon);

			// Then the first counts three, and the second two
			assert.equal(visits.find((visit) => visit.node === odd)?.negations, 3);
			assert.equal(visits.find((visit) => visit.node === even)?.negations, 2);
		});

		test("counts a not-in leaf's own exclusion in its operator, never in its negations", () => {
			// Given a not-in leaf at the root, and one under a not
			const bare = { content: { fieldName: 'a', value: ['x'] }, op: 'not-in' };
			const negated = { content: { fieldName: 'a', value: ['x'] }, op: 'some-not-in' };

			// When each is read
			const [bareVisit] = readSqon(bare).visits;
			const negatedVisit = readSqon({ content: [negated], op: 'not' }).visits[1];

			// Then only the enclosing not counts
			assert.equal(bareVisit?.negations, 0);
			assert.equal(negatedVisit?.negations, 1);
		});

		test('gives each node the operator and pivot of every group enclosing it, root first', () => {
			// Given an and pivoted on donors, around an or with an explicit null pivot, around a not
			const pivotedLeaf = leaf('donors.sex', { pivot: 'donors' });
			const sqon = {
				content: [{ content: [{ content: [pivotedLeaf], op: 'not' }], op: 'or', pivot: null }],
				op: 'and',
				pivot: 'donors',
			};

			// When it is read
			const { visits } = readSqon(sqon);

			// Then the leaf's ancestors are those three groups, outermost first, a missing pivot as null
			assert.deepEqual(visits[3]?.ancestors, [
				{ op: 'and', pivot: 'donors' },
				{ op: 'or', pivot: null },
				{ op: 'not', pivot: null },
			]);
			assert.deepEqual(
				visits.map((visit) => visit.ancestors.length),
				[0, 1, 2, 3],
			);
		});

		test("reports a node's own pivot, and leaves it out of the node's own ancestors", () => {
			// Given a pivoted leaf inside a pivoted group, and an unpivoted leaf beside it
			const pivoted = leaf('donors.specimens.tissue', { pivot: 'donors.specimens' });
			const unpivoted = leaf('name');
			const sqon = { content: [pivoted, unpivoted], op: 'and', pivot: 'donors' };

			// When it is read
			const { visits } = readSqon(sqon);

			// Then each node's pivot is its own, a missing one as null, and its ancestors hold only the group's
			assert.deepEqual(
				visits.map((visit) => visit.pivot),
				['donors', 'donors.specimens', null],
			);
			assert.deepEqual(visits[1]?.ancestors, [{ op: 'and', pivot: 'donors' }]);
		});

		test('accepts keys the schema does not name, as SqonSchema does', () => {
			// Given a leaf whose content and node carry keys outside SQON's vocabulary
			const sqon = { content: { entity: 'file', fieldName: 'a', value: ['x'] }, note: 'kept', op: 'in' };

			// When it is read
			const [visit] = readSqon(sqon).visits;

			// Then it is read, the node unchanged
			assert.equal(visit?.node, sqon);
			assert.equal(SqonSchema.safeParse(sqon).success, true);
		});

		test('visits a node object written at two places once for each place', () => {
			// Given one leaf object written twice in a group
			const shared = leaf('a');
			const sqon = { content: [shared, shared], op: 'or' };

			// When it is read
			const { visits } = readSqon(sqon);

			// Then each place is its own visit
			assert.equal(visits.length, 3);
			assert.deepEqual(
				visits.map((visit) => visit.location),
				[[], [0], [1]],
			);
		});

		test('reads a SQON exactly at the depth limit', () => {
			// Given and-groups nested around a scalar-valued leaf until its deepest JSON level is the limit
			const sqon = nestInAnds((SQON_MAX_DEPTH - 2) / 2, { content: { fieldName: 'a', value: 'x' }, op: 'in' });
			assert.equal(jsonDepth(sqon), SQON_MAX_DEPTH);

			// When it is read
			const { visits } = readSqon(sqon);

			// Then every group and the leaf are visited, as SqonSchema accepts it
			assert.equal(visits.length, (SQON_MAX_DEPTH - 2) / 2 + 1);
			assert.equal(visits.at(-1)?.kind, 'leaf');
			assert.equal(SqonSchema.safeParse(sqon).success, true);
		});
	});

	suite('reports empty groups as they are', () => {
		const placements: {
			description: string;
			emptyLocation: number[];
			place: (empty: object) => object;
			visitCount: number;
		}[] = [
			{ description: 'at the root', emptyLocation: [], place: (empty) => empty, visitCount: 1 },
			{
				description: 'under an and',
				emptyLocation: [1],
				place: (empty) => ({ content: [leaf('a'), empty], op: 'and' }),
				visitCount: 3,
			},
			{
				description: 'under an or',
				emptyLocation: [1],
				place: (empty) => ({ content: [leaf('a'), empty], op: 'or' }),
				visitCount: 3,
			},
			{
				description: 'under a not',
				emptyLocation: [1],
				place: (empty) => ({ content: [leaf('a'), empty], op: 'not' }),
				visitCount: 3,
			},
			{
				description: 'under a pivoted and',
				emptyLocation: [1],
				place: (empty) => ({ content: [leaf('donors.sex'), empty], op: 'and', pivot: 'donors' }),
				visitCount: 3,
			},
		];

		for (const op of ['and', 'or', 'not']) {
			for (const { description, emptyLocation, place, visitCount } of placements) {
				test(`reports an empty ${op} ${description} as one empty group, the input's own object unchanged`, () => {
					// Given an empty group in that place
					const emptyContent: unknown[] = [];
					const empty = { content: emptyContent, op };
					const sqon = place(empty);
					const before = structuredClone(sqon);

					// When it is read
					const { visits } = readSqon(sqon);

					// Then it is one group with no children, where it was written, and nothing was dropped
					const emptyVisit = visits.find((visit) => visit.node === empty);
					assert.equal(visits.length, visitCount);
					assert.equal(emptyVisit?.kind, 'group');
					assert.equal(emptyVisit?.op, op);
					assert.deepEqual(emptyVisit?.childIndexes, []);
					assert.deepEqual(emptyVisit?.location, emptyLocation);

					// And the node is the input's own, its content the same empty list
					assert.equal(emptyVisit?.node.content, emptyContent);
					assert.equal(emptyContent.length, 0);
					assert.deepEqual(sqon, before);
				});
			}
		}
	});

	suite('refuses what SqonSchema refuses, naming the problem and where', () => {
		// A root with an unknown operator, around groups nesting a list-valued leaf one level too deep
		const deeperThanTheLimit = {
			content: [nestInAnds((SQON_MAX_DEPTH - 4) / 2, leaf('a'))],
			op: 'nand',
		};

		const cases: { description: string; location: (number | string)[]; problem: Problem; sqon: unknown }[] = [
			{
				description: 'an operator outside the vocabulary, nand at content[1]',
				location: ['content', 1, 'op'],
				problem: 'operator',
				sqon: { content: [leaf('a'), { content: [], op: 'nand' }], op: 'and' },
			},
			{
				description: 'a group operator in the wrong case',
				location: ['op'],
				problem: 'operator',
				sqon: { content: [], op: 'AND' },
			},
			{
				description: 'a field operator in the wrong case',
				location: ['content', 0, 'op'],
				problem: 'operator',
				sqon: { content: [{ content: { fieldName: 'a', value: ['x'] }, op: 'IN' }], op: 'or' },
			},
			{
				description: 'a node with no operator',
				location: ['op'],
				problem: 'operator',
				sqon: { content: { fieldName: 'a', value: ['x'] } },
			},
			{
				description: 'an operator that is not a string',
				location: ['op'],
				problem: 'operator',
				sqon: { content: [], op: 7 },
			},
			...['__proto__', 'constructor', 'hasOwnProperty', 'toString'].map((op) => ({
				description: `an operator named like an inherited object property, ${op}`,
				location: ['op'],
				problem: 'operator' as const,
				sqon: { content: { fieldName: 'a', value: ['x'] }, op },
			})),
			{
				description: 'a group whose content is not a list',
				location: ['content', 0, 'content'],
				problem: 'content',
				sqon: { content: [{ content: leaf('a'), op: 'or' }], op: 'and' },
			},
			{
				description: 'a group with no content',
				location: ['content'],
				problem: 'content',
				sqon: { op: 'not' },
			},
			{
				description: 'a leaf whose content is a list',
				location: ['content'],
				problem: 'leaf',
				sqon: { content: [leaf('a')], op: 'in' },
			},
			{
				description: 'a leaf whose value is null',
				location: ['content', 'value'],
				problem: 'leaf',
				sqon: { content: { fieldName: 'a', value: null }, op: 'in' },
			},
			{
				description: 'a leaf whose value list holds null',
				location: ['content', 0, 'content', 'value'],
				problem: 'leaf',
				sqon: { content: [{ content: { fieldName: 'a', value: ['x', null] }, op: 'in' }], op: 'and' },
			},
			{
				description: 'a range with a null bound',
				location: ['content', 'value'],
				problem: 'leaf',
				sqon: { content: { fieldName: 'a', value: null }, op: 'gt' },
			},
			{
				description: 'a between with one value',
				location: ['content', 'value'],
				problem: 'leaf',
				sqon: { content: { fieldName: 'a', value: [1] }, op: 'between' },
			},
			{
				description: 'an all with an empty list',
				location: ['content', 'value'],
				problem: 'leaf',
				sqon: { content: { fieldName: 'a', value: [] }, op: 'all' },
			},
			{
				description: 'a leaf with no fieldName',
				location: ['content', 'fieldName'],
				problem: 'leaf',
				sqon: { content: { value: ['x'] }, op: 'in' },
			},
			{
				description: 'a leaf with an empty fieldName',
				location: ['content', 'fieldName'],
				problem: 'leaf',
				sqon: { content: { fieldName: '', value: ['x'] }, op: 'in' },
			},
			{
				description: 'a leaf keyed by field instead of fieldName',
				location: ['content', 'fieldName'],
				problem: 'leaf',
				sqon: { content: { field: 'a', value: ['x'] }, op: 'in' },
			},
			{
				description: 'a wildcard without fieldNames',
				location: ['content', 'fieldNames'],
				problem: 'leaf',
				sqon: { content: { fieldName: 'a', value: '*x*' }, op: 'wildcard' },
			},
			{
				description: 'a wildcard written with its filter alias, without fieldNames',
				location: ['content', 'fieldNames'],
				problem: 'leaf',
				sqon: { content: { value: '*x*' }, op: 'filter' },
			},
			{
				description: 'a leaf with no content',
				location: ['content'],
				problem: 'leaf',
				sqon: { op: 'lte' },
			},
			{
				description: 'a group pivot that is a number',
				location: ['pivot'],
				problem: 'pivot',
				sqon: { content: [], op: 'and', pivot: 7 },
			},
			{
				description: 'a leaf pivot that is a number',
				location: ['content', 0, 'pivot'],
				problem: 'pivot',
				sqon: { content: [leaf('a', { pivot: 7 })], op: 'and' },
			},
			...[null, 'in', ['and']].flatMap((node) => [
				{
					description: `a node that is ${JSON.stringify(node)} at the root`,
					location: [],
					problem: 'node' as const,
					sqon: node,
				},
				{
					description: `a node that is ${JSON.stringify(node)} inside a group`,
					location: ['content', 1],
					problem: 'node' as const,
					sqon: { content: [leaf('a'), node], op: 'or' },
				},
			]),
			{
				description: 'a SQON one level past the depth limit, before any node is read',
				location: [],
				problem: 'depth',
				sqon: deeperThanTheLimit,
			},
		];

		for (const { description, location, problem, sqon } of cases) {
			test(`refuses ${description}`, () => {
				// Given a SQON refused by SqonSchema
				assert.equal(SqonSchema.safeParse(sqon).success, false);

				// When it is read
				const refusal = refusalOf(sqon);

				// Then it is refused, naming the problem and where it is
				assert.equal(refusal.problem, problem);
				assert.deepEqual(refusal.location, location);
			});
		}

		test('measures the SQON refused for depth as exactly one level past the limit', () => {
			// Given the SQON refused above for depth rather than for its root's unknown operator
			// When its deepest JSON level is measured
			const depth = jsonDepth(deeperThanTheLimit);

			// Then it is one past the limit, so that refusal came before the root node was read
			assert.equal(depth, SQON_MAX_DEPTH + 1);
		});

		test('refuses a SQON 100,000 levels deep with a SqonReadError, not a RangeError', () => {
			// Given and-groups nested 100,000 deep
			const sqon = nestInAnds(100_000, leaf('a'));

			// When it is read
			const refusal = refusalOf(sqon);

			// Then it is refused for depth
			assert.equal(refusal.problem, 'depth');
		});

		test('refuses a SQON that contains itself, for depth', () => {
			// Given a group listing itself among its children
			const content: unknown[] = [leaf('a')];
			const sqon = { content, op: 'or' };
			content.push(sqon);

			// When it is read
			const refusal = refusalOf(sqon);

			// Then it is refused for depth rather than read forever
			assert.equal(refusal.problem, 'depth');
		});

		test('refuses at the first problem in written order', () => {
			// Given an unknown operator deep in the first child, and a null value in the second
			const sqon = {
				content: [
					{ content: [leaf('a'), { content: [], op: 'xor' }], op: 'or' },
					{ content: { fieldName: 'b', value: null }, op: 'in' },
				],
				op: 'and',
			};

			// When it is read
			const refusal = refusalOf(sqon);

			// Then the refusal names the one met first in pre-order
			assert.equal(refusal.problem, 'operator');
			assert.deepEqual(refusal.location, ['content', 0, 'content', 1, 'op']);
		});

		test('reports a group whose content and pivot are both wrong as a content problem', () => {
			// Given a group with neither a content list nor a valid pivot
			const sqon = { content: 'a', op: 'or', pivot: 3 };

			// When it is read
			const refusal = refusalOf(sqon);

			// Then content, checked first, is the problem named
			assert.equal(refusal.problem, 'content');
		});

		test('reports a leaf whose pivot and value are both wrong as a pivot problem', () => {
			// Given a leaf with a numeric pivot and a null value
			const sqon = { content: { fieldName: 'a', value: null }, op: 'in', pivot: 3 };

			// When it is read
			const refusal = refusalOf(sqon);

			// Then the pivot, checked first, is the problem named
			assert.equal(refusal.problem, 'pivot');
			assert.deepEqual(refusal.location, ['pivot']);
		});

		test('names the location in its message and never repeats a value it was given', () => {
			// Given refusals whose operator, field name and pivot carry a distinctive value
			const marker = 'sensitive-marker';
			const sqons = [
				{ content: [{ content: [], op: marker }], op: 'and' },
				{ content: [{ content: { fieldName: marker, value: [marker, null] }, op: 'in' }], op: 'and' },
				{ content: [{ content: { fieldNames: [marker, ''], value: marker }, op: 'wildcard' }], op: 'and' },
				{ content: [{ content: marker, op: 'not' }], op: 'and' },
				{ content: [marker], op: 'and' },
			];

			for (const sqon of sqons) {
				// When each is read
				const refusal = refusalOf(sqon);

				// Then the message names where, and holds none of what was sent
				assert.match(refusal.message, /content\[0\]/);
				assert.doesNotMatch(refusal.message, new RegExp(marker));
			}
		});

		test('is an Error named SqonReadError, with its location frozen', () => {
			// Given an unknown operator at the root
			// When it is read
			const refusal = refusalOf({ content: [], op: 'nand' });

			// Then the refusal is recognizable by class and by name
			assert.ok(refusal instanceof Error);
			assert.equal(refusal.name, 'SqonReadError');
			assert.equal(Object.isFrozen(refusal.location), true);
		});
	});

	suite('leaves its input as it was', () => {
		const sample = () => ({
			content: [
				leaf('donors.sex', { pivot: 'donors' }),
				{ content: [{ content: { fieldNames: ['name'], value: '*a*' }, op: 'filter' }], op: 'not' },
				{ content: [], op: 'or' },
				{ content: { fieldName: 'age', value: 3 }, op: '>=' },
			],
			op: 'and',
			pivot: null,
		});

		test('reads a deep-frozen SQON without error', () => {
			// Given a SQON frozen at every level, so any write to it throws
			const sqon = deepFreeze(sample());

			// When it is read
			const { visits } = readSqon(sqon);

			// Then every node is visited
			assert.equal(visits.length, 6);
		});

		test('leaves the input equal to a copy taken before, and does not freeze it', () => {
			// Given a SQON and a copy of it
			const sqon = sample();
			const before = structuredClone(sqon);

			// When it is read
			readSqon(sqon);

			// Then the input is unchanged, aliases and all, and still as writable as it was
			assert.deepEqual(sqon, before);
			assert.equal(Object.isFrozen(sqon), false);
			assert.equal(Object.isFrozen(sqon.content), false);
		});

		test('returns a reading whose visits cannot be changed', () => {
			// Given a reading
			const reading = readSqon(sample());

			// When its parts are checked
			// Then the reading, its visits list, each visit and each list a visit holds are frozen
			assert.equal(Object.isFrozen(reading), true);
			assert.equal(Object.isFrozen(reading.visits), true);
			for (const visit of reading.visits) {
				assert.equal(Object.isFrozen(visit), true);
				assert.equal(Object.isFrozen(visit.ancestors), true);
				assert.equal(Object.isFrozen(visit.childIndexes), true);
				assert.equal(Object.isFrozen(visit.location), true);
				visit.ancestors.forEach((ancestor) => assert.equal(Object.isFrozen(ancestor), true));
			}

			// And an attempt to change one is refused
			assert.equal(Reflect.set(reading.visits, 0, undefined), false);
			assert.equal(Reflect.set(reading, 'visits', []), false);
		});
	});
});
