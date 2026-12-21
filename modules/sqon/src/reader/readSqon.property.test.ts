import assert from 'node:assert/strict';
import { suite, test } from 'node:test';

import fastCheck from 'fast-check';

import { SqonSchema } from '#schema/index.js';

import { SqonReadError } from './errors.js';
import { readSqon } from './readSqon.js';

/**
 * Generated SQONs cover every field operator and alias, `wildcard` with its `filter` alias, and `and`,
 * `or` and `not` with zero to three children, each node with its pivot absent, `null` or a path.
 */
type GeneratedLeaf = { content: Record<string, unknown>; op: string; pivot?: string | null };
type GeneratedGroup = { content: GeneratedNode[]; op: 'and' | 'not' | 'or'; pivot?: string | null };
type GeneratedNode = GeneratedGroup | GeneratedLeaf;

type ExpectedVisit = {
	ancestors: { op: string; pivot: string | null }[];
	location: number[];
	negations: number;
	node: GeneratedNode;
	pivot: string | null;
};

/** One change to a node: what a sender could get wrong in it, or a value that is no node at all. */
type Mutation =
	| { content: unknown; kind: 'content' }
	| { kind: 'fieldNameAbsent' }
	| { kind: 'fieldNameAsField' }
	| { kind: 'nullValue' }
	| { kind: 'op'; op: unknown }
	| { kind: 'pivot'; pivot: unknown }
	| { kind: 'replaced'; replacement: unknown };

const IN_LIKE_OPS = ['!=', '!==', '=', '==', '===', 'in', 'not-in', 'some-not-in'];
const RANGE_LIKE_OPS = ['<', '<=', '>', '>=', 'gt', 'gte', 'lt', 'lte'];

const fieldName = fastCheck.constantFrom('donors.sex', 'donors.specimens.tissue', 'name');
const scalar = fastCheck.oneof(
	fastCheck.constantFrom('', 'a', 'b'),
	fastCheck.integer({ max: 3, min: -3 }),
	fastCheck.boolean(),
);
const scalarOrList = fastCheck.oneof(scalar, fastCheck.array(scalar, { maxLength: 3 }));
const pivot = fastCheck.constantFrom('donors', 'donors.specimens', null);
const pivotOptional = { requiredKeys: ['content' as const, 'op' as const] };

const generatedLeaf: fastCheck.Arbitrary<GeneratedLeaf> = fastCheck.oneof(
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: scalarOrList }),
			op: fastCheck.constantFrom(...IN_LIKE_OPS, ...RANGE_LIKE_OPS),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: fastCheck.array(scalar, { maxLength: 3, minLength: 1 }) }),
			op: fastCheck.constant('all'),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({ fieldName, value: fastCheck.tuple(scalar, scalar) }),
			op: fastCheck.constant('between'),
			pivot,
		},
		pivotOptional,
	),
	fastCheck.record(
		{
			content: fastCheck.record({
				fieldNames: fastCheck.array(fieldName, { maxLength: 2, minLength: 1 }),
				value: fastCheck.constantFrom('*a*', 'b'),
			}),
			op: fastCheck.constantFrom('filter', 'wildcard'),
			pivot,
		},
		pivotOptional,
	),
);

const sqonTree: fastCheck.Arbitrary<GeneratedNode> = fastCheck.letrec<{
	group: GeneratedGroup;
	node: GeneratedNode;
}>((tie) => ({
	group: fastCheck.record(
		{
			content: fastCheck.array(tie('node'), { maxLength: 3 }),
			op: fastCheck.constantFrom('and', 'not', 'or'),
			pivot,
		},
		pivotOptional,
	),
	node: fastCheck.oneof({ depthSize: 'small', withCrossShrink: true }, generatedLeaf, tie('group')),
})).node;

const mutation: fastCheck.Arbitrary<Mutation> = fastCheck.oneof(
	fastCheck
		.constantFrom<unknown>('', 'AND', 'IN', '__proto__', 'constructor', 'nand', 'toString', 7, undefined)
		.map((op): Mutation => ({ kind: 'op', op })),
	fastCheck
		.constantFrom<unknown>({}, [], [null], 'text', 7, null, true)
		.map((content): Mutation => ({ content, kind: 'content' })),
	fastCheck.constantFrom<Mutation>({ kind: 'fieldNameAbsent' }, { kind: 'fieldNameAsField' }, { kind: 'nullValue' }),
	fastCheck.constantFrom<unknown>(7, true, {}, []).map((badPivot): Mutation => ({ kind: 'pivot', pivot: badPivot })),
	fastCheck
		.oneof(
			fastCheck.constantFrom<unknown>(null, 'in', 3, [], true, undefined),
			fastCheck.jsonValue({ maxDepth: 3 }),
		)
		.map((replacement): Mutation => ({ kind: 'replaced', replacement })),
);

const isGeneratedGroup = (node: GeneratedNode): node is GeneratedGroup =>
	node.op === 'and' || node.op === 'not' || node.op === 'or';

const isRecord = (value: unknown): value is Record<string, unknown> =>
	value !== null && typeof value === 'object' && !Array.isArray(value);

/** A recursive oracle, independent of the reader's own walk: every node in pre-order, with its place. */
const expectedVisits = (
	node: GeneratedNode,
	ancestors: ExpectedVisit['ancestors'] = [],
	location: number[] = [],
	negations = 0,
): ExpectedVisit[] => {
	const own: ExpectedVisit = { ancestors, location, negations, node, pivot: node.pivot ?? null };

	if (isGeneratedGroup(node)) {
		const childAncestors = [...ancestors, { op: node.op, pivot: node.pivot ?? null }];
		const childNegations = negations + (node.op === 'not' ? 1 : 0);
		return [
			own,
			...node.content.flatMap((child, position) =>
				expectedVisits(child, childAncestors, [...location, position], childNegations),
			),
		];
	}

	return [own];
};

const withoutFieldName = (content: Record<string, unknown>): Record<string, unknown> =>
	Object.fromEntries(Object.entries(content).filter(([key]) => key !== 'fieldName'));

const mutated = (node: GeneratedNode, change: Mutation): unknown => {
	const content = isRecord(node.content) ? node.content : {};

	switch (change.kind) {
		case 'content':
			return { ...node, content: change.content };
		case 'fieldNameAbsent':
			return { ...node, content: withoutFieldName(content) };
		case 'fieldNameAsField':
			return { ...node, content: { ...withoutFieldName(content), field: content.fieldName } };
		case 'nullValue':
			return { ...node, content: { ...content, value: null } };
		case 'op':
			return { ...node, op: change.op };
		case 'pivot':
			return { ...node, pivot: change.pivot };
		case 'replaced':
			return change.replacement;
	}
};

/** A copy of `tree` with the node at `location` changed, every node off that path shared with `tree`. */
const mutatedAt = (tree: GeneratedNode, location: readonly number[], change: Mutation): unknown => {
	const [position, ...rest] = location;

	if (position !== undefined && isGeneratedGroup(tree)) {
		return {
			...tree,
			content: tree.content.map((child, childPosition) =>
				childPosition === position ? mutatedAt(child, rest, change) : child,
			),
		};
	}

	return mutated(tree, change);
};

/** Whether `readSqon` read or refused `sqon`; anything thrown besides a `SqonReadError` fails the test. */
const readOutcome = (sqon: unknown): 'read' | 'refused' => {
	try {
		readSqon(sqon);
		return 'read';
	} catch (error) {
		if (error instanceof SqonReadError) {
			return 'refused';
		}
		throw error;
	}
};

/**
 * A deep copy keeping each object's prototype, since generated records may have none and `structuredClone`
 * would give them one. Keys are defined rather than assigned, so a key named `__proto__` stays a key.
 */
const snapshot = (value: unknown): unknown => {
	if (Array.isArray(value)) {
		return value.map(snapshot);
	}
	if (value !== null && typeof value === 'object') {
		const descriptors = Object.fromEntries(
			Object.entries(value).map(([key, child]) => [
				key,
				{ configurable: true, enumerable: true, value: snapshot(child), writable: true },
			]),
		);
		return Object.defineProperties(Object.create(Object.getPrototypeOf(value)), descriptors);
	}
	return value;
};

const deepFreeze = <Value>(value: Value): Value => {
	if (value !== null && typeof value === 'object') {
		Object.values(value).forEach(deepFreeze);
		return Object.freeze(value);
	}
	return value;
};

const mutatedTree = fastCheck.tuple(sqonTree, fastCheck.nat(), mutation).map(([tree, choice, change]) => {
	const targets = expectedVisits(tree);
	const target = targets[choice % targets.length];
	return target ? mutatedAt(tree, target.location, change) : tree;
});

suite('readSqon (property-based)', () => {
	test('visits every node of any SQON exactly once, in written order', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, (tree) => {
				// Given any SQON, and its nodes in pre-order from a recursive oracle
				const expected = expectedVisits(tree);

				// When it is read
				const { visits } = readSqon(tree);

				// Then the visits are those nodes, by identity, in that order, each at its own index
				assert.equal(visits.length, expected.length);
				visits.forEach((visit, position) => {
					assert.equal(visit.node, expected[position]?.node);
					assert.equal(visit.index, position);
				});

				// And each group lists exactly its own children, in written order, and each child its parent
				visits.forEach((visit) => {
					const children = visit.childIndexes.map((childIndex) => visits[childIndex]);
					assert.deepEqual(
						children.map((child) => child?.node),
						visit.kind === 'group' ? visit.node.content : [],
					);
					children.forEach((child) => assert.equal(child?.parentIndex, visit.index));
				});
				assert.equal(visits[0]?.parentIndex, null);
			}),
			{ numRuns: 2000 },
		);
	});

	test('reports, for every node, the groups enclosing it, how many are not, and its own pivot', () => {
		fastCheck.assert(
			fastCheck.property(sqonTree, (tree) => {
				// Given any SQON, and the place of each node from a recursive oracle
				const expected = expectedVisits(tree).map(({ ancestors, location, negations, pivot: ownPivot }) => ({
					ancestors,
					location,
					negations,
					pivot: ownPivot,
				}));

				// When it is read
				const { visits } = readSqon(tree);

				// Then every visit reports the same place
				assert.deepEqual(
					visits.map(({ ancestors, location, negations, pivot: ownPivot }) => ({
						ancestors,
						location,
						negations,
						pivot: ownPivot,
					})),
					expected,
				);
			}),
			{ numRuns: 2000 },
		);
	});

	test('accepts exactly the values accepted by SqonSchema', () => {
		fastCheck.assert(
			fastCheck.property(mutatedTree, (sqon) => {
				// Given any SQON with one node changed, which SqonSchema accepts or refuses
				const accepted = SqonSchema.safeParse(sqon).success;

				// When it is read
				const outcome = readOutcome(sqon);

				// Then the reader reads it exactly when SqonSchema accepts it, and otherwise throws a SqonReadError
				assert.equal(outcome, accepted ? 'read' : 'refused');
			}),
			{ numRuns: 5000 },
		);
	});

	test('leaves every input unchanged, whether it reads it or refuses it', () => {
		fastCheck.assert(
			fastCheck.property(fastCheck.oneof(sqonTree, mutatedTree), (sqon) => {
				// Given any value, a copy of it, and a second copy frozen at every level, so any write to it throws
				const before = snapshot(sqon);
				const frozen = deepFreeze(snapshot(sqon));

				// When each is read
				readOutcome(sqon);
				readOutcome(frozen);

				// Then neither was written to, and the value still equals its copy
				assert.deepEqual(sqon, before);
			}),
			{ numRuns: 2000 },
		);
	});
});
