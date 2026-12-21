import {
	foldSqon,
	type SqonCombination,
	type SqonLeaf,
	type SqonNode,
	type SqonReading,
	type SqonVisit,
} from '@overture-stack/sqon';

type GroupVisit = Extract<SqonVisit, { kind: 'group' }>;
type LeafVisit = Extract<SqonVisit, { kind: 'leaf' }>;

/**
 * What one node of the client's filter means for an item at a facet's nested level: met by every item, met by
 * none, or met by the items `node` selects when compiled inside that level.
 */
type ItemMeaning =
	| Readonly<{ kind: 'met' }>
	| Readonly<{ kind: 'selects'; node: Readonly<SqonNode> }>
	| Readonly<{ kind: 'unmet' }>;

const MET: ItemMeaning = { kind: 'met' };
const UNMET: ItemMeaning = { kind: 'unmet' };
const selects = (node: Readonly<SqonNode>): ItemMeaning => ({ kind: 'selects', node });

/** The pivot the router's compiler reads as no pivot at all. */
const NO_PIVOT = '.';

/**
 * Leaf operators the compiler never holds to a pivot's item, because each compiles to a group of its own rather than
 * to one nested query: a pivoted `not` negates each of them apart from its other conditions.
 */
const KEPT_APART_IN_A_PIVOT: ReadonlySet<string> = new Set(['all', 'some-not-in', 'wildcard']);

/**
 * Where a pivot sits relative to a facet's level: none at all, on the level, below it, or elsewhere, which is a level
 * above it or an unrelated path.
 */
type PivotPlace = 'below' | 'elsewhere' | 'level' | 'none';

/** Whether `fieldName` lies under `path`, at a dot boundary, so `donorsX.y` is not under `donors`. */
const isUnder = (fieldName: string, path: string): boolean => fieldName.startsWith(`${path}.`);

const hasNoPivot = (pivot: string | null | undefined): boolean =>
	pivot === null || pivot === undefined || pivot === NO_PIVOT;

const pivotPlace = (pivot: string | null | undefined, path: string): PivotPlace => {
	if (pivot === null || pivot === undefined || hasNoPivot(pivot)) {
		return 'none';
	}

	if (pivot === path) {
		return 'level';
	}

	return isUnder(pivot, path) ? 'below' : 'elsewhere';
};

/** The fields a leaf names: a wildcard's `fieldNames`, or any other leaf's `fieldName`. */
const fieldNamesOf = ({ content }: Readonly<SqonLeaf>): readonly string[] => {
	const named: unknown = 'fieldNames' in content ? content.fieldNames : content.fieldName;

	return [named].flat().filter((fieldName): fieldName is string => typeof fieldName === 'string');
};

/** A leaf at a level names only fields under it; anything else cannot be tested inside the level's nested context. */
const isAtLevel = (leaf: Readonly<SqonLeaf>, path: string): boolean => {
	const fieldNames = fieldNamesOf(leaf);

	return fieldNames.length > 0 && fieldNames.every((fieldName) => isUnder(fieldName, path));
};

/**
 * `node` as it compiles inside the level's nested context. A pivot below the level is kept, since that context still
 * nests it; one naming the level, a level above it or another path is dropped, since the context already holds every
 * condition to one item at the level, and the compiler refuses a pivot it cannot nest.
 */
const inItemContext = (node: Readonly<SqonNode>, path: string): Readonly<SqonNode> =>
	['elsewhere', 'level'].includes(pivotPlace(node.pivot, path)) ? { ...node, pivot: null } : node;

/**
 * A node decided at document level, where the search query already applies it, takes the value that drops no item for
 * its polarity: met where an even number of `not` groups enclose it, and unmet where an odd number do.
 */
const byPolarity = ({ negations }: SqonVisit): ItemMeaning => (negations % 2 === 0 ? MET : UNMET);

const isMet = (meaning: ItemMeaning): boolean => meaning.kind === 'met';
const isUnmet = (meaning: ItemMeaning): boolean => meaning.kind === 'unmet';

const selectedNodes = (meanings: readonly ItemMeaning[]): Readonly<SqonNode>[] =>
	meanings.flatMap((meaning) => (meaning.kind === 'selects' ? [meaning.node] : []));

const groupInItem = (
	visit: GroupVisit,
	path: string,
	op: SqonCombination['op'],
	content: readonly Readonly<SqonNode>[],
): Readonly<SqonNode> => inItemContext({ ...visit.node, content: [...content], op }, path);

/**
 * An `and`: unmet if any child is; otherwise its met children drop out, and none left is met. Without a pivot, at an
 * even number of negations, each condition may be met by a different item, and the filter means only that each is met
 * by some item, so an item meeting any of them accounts for the match: two or more left join under `or`.
 */
const andInItem = (
	visit: GroupVisit,
	children: readonly ItemMeaning[],
	path: string,
	place: PivotPlace,
): ItemMeaning => {
	if (children.some(isUnmet)) {
		return UNMET;
	}

	const selected = selectedNodes(children);
	const joinsAnyWitness = place === 'none' && visit.negations % 2 === 0 && selected.length > 1;

	return selected.length > 0 ? selects(groupInItem(visit, path, joinsAnyWitness ? 'or' : 'and', selected)) : MET;
};

/** An `or`: met if any child is; otherwise its unmet children drop out, and none left is unmet. */
const orInItem = (visit: GroupVisit, children: readonly ItemMeaning[], path: string): ItemMeaning => {
	if (children.some(isMet)) {
		return MET;
	}

	const selected = selectedNodes(children);

	return selected.length > 0 ? selects(groupInItem(visit, path, 'or', selected)) : UNMET;
};

/** A `not`, meaning none of its children: unmet if any child is met; otherwise its unmet children drop out, and none left is met. */
const notInItem = (visit: GroupVisit, children: readonly ItemMeaning[], path: string): ItemMeaning => {
	if (children.some(isMet)) {
		return UNMET;
	}

	const selected = selectedNodes(children);

	return selected.length > 0 ? selects(groupInItem(visit, path, 'not', selected)) : MET;
};

/**
 * A `not` pivoted on the level, as the compiler reads one: the item does not meet all of its conditions at the level
 * together, and each of its other children follows the unpivoted `not`.
 */
const pivotedNotInItem = (
	reading: SqonReading,
	visit: GroupVisit,
	children: readonly ItemMeaning[],
	path: string,
): ItemMeaning => {
	const isHeldToPivot = visit.childIndexes.map((childIndex) => {
		const childVisit = reading.visits[childIndex];

		return (
			childVisit?.kind === 'leaf' && isAtLevel(childVisit.node, path) && !KEPT_APART_IN_A_PIVOT.has(childVisit.op)
		);
	});
	const apart = children.filter((_meaning, position) => !isHeldToPivot[position]);

	if (apart.some(isMet)) {
		return UNMET;
	}

	const heldTogether = selectedNodes(children.filter((_meaning, position) => isHeldToPivot[position]));
	const heldTogetherGroup: SqonCombination = { content: [...heldTogether], op: 'and', pivot: null };
	const content = [...(heldTogether.length > 0 ? [heldTogetherGroup] : []), ...selectedNodes(apart)];

	return content.length > 0 ? selects(groupInItem(visit, path, 'not', content)) : MET;
};

const groupAtLevel =
	(reading: SqonReading, path: string) =>
	(visit: GroupVisit, children: readonly ItemMeaning[]): ItemMeaning => {
		const place = pivotPlace(visit.pivot, path);

		// An empty group means every document, and so every item, under any pivot: kept, so it compiles as hits compile it.
		if (children.length === 0) {
			return selects(inItemContext(visit.node, path));
		}

		if (place === 'elsewhere') {
			return byPolarity(visit);
		}

		if (visit.op === 'and') {
			return andInItem(visit, children, path, place);
		}

		if (visit.op === 'or') {
			return orInItem(visit, children, path);
		}

		return place === 'level' ? pivotedNotInItem(reading, visit, children, path) : notInItem(visit, children, path);
	};

const leafAtLevel =
	(path: string) =>
	(visit: LeafVisit): ItemMeaning =>
		isAtLevel(visit.node, path) ? selects(inItemContext(visit.node, path)) : byPolarity(visit);

/**
 * What the client's filter means for one item at the nested level `path`, as a SQON to compile inside that level's
 * nested context with the nested paths below it. A condition naming only fields under `path` is tested on the item; a
 * group pivoted below the level keeps its pivot. Anything else cannot be tested inside the level, so it is decided at
 * document level, where the search query already applies it, by the value that drops no item for its polarity: met
 * where it is not negated, and unmet where it is. Several unpivoted conditions under `and` count an item meeting any of
 * them, and a `not` pivoted on the level holds its conditions at the level to one item, as the compiler reads one.
 *
 * Builds new nodes and never changes the SQON read. Empty groups are kept as written.
 *
 * @param reading - The client's filter, prefixed and normalized as the search query compiles it, read by `readSqon`.
 * @param path - A nested path the facet's field lies under, as the engine names it.
 * @returns The item-level filter, or `null` when the client's filter holds every item at this level.
 * @throws {Error} if the filter comes out unmet for every item, which the substitution above never produces.
 */
export const filterAtLevel = (reading: SqonReading, path: string): Readonly<SqonNode> | null => {
	const meaning = foldSqon<ItemMeaning>(reading, { group: groupAtLevel(reading, path), leaf: leafAtLevel(path) });

	if (meaning.kind === 'selects') {
		return meaning.node;
	}

	if (meaning.kind === 'met') {
		return null;
	}

	throw new Error(
		`A facet's filter at the nested level "${path}" must keep every item a matching document could count, ` +
			'but it came out matching none; it is refused rather than answered as an empty facet.',
	);
};

/** The client's filter less the root conjuncts naming only a facet's own field. */
export type FacetFilterLift = Readonly<{
	/** How many root conjuncts named only the facet's field, and were dropped. */
	droppedCount: number;
	/** The client's filter without them: the root as given when none was dropped, and `null` when none is left. */
	remaining: Readonly<SqonNode> | null;
}>;

const startsWithLocation = (location: readonly number[], prefix: readonly number[]): boolean =>
	prefix.every((index, depth) => location[depth] === index);

/**
 * Whether dropping `conjunct` lifts only the constraint on `fieldName`: it holds at least one condition, every condition
 * it holds names only `fieldName`, and it holds no empty group anywhere. An empty group matches every document, so under
 * a `not` it can make the conjunct match nothing whatever the field holds, as `not[in(kind, ['a']), and[]]` does.
 */
const liftsOnlyField = (reading: SqonReading, conjunct: SqonVisit, fieldName: string): boolean => {
	const within = reading.visits.filter((visit) => startsWithLocation(visit.location, conjunct.location));
	const leaves = within.filter((visit): visit is LeafVisit => visit.kind === 'leaf');
	const holdsNoEmptyGroup = within.every((visit) => visit.kind === 'leaf' || visit.childIndexes.length > 0);

	return (
		holdsNoEmptyGroup &&
		leaves.length > 0 &&
		leaves.every(({ node }) => fieldNamesOf(node).every((name) => name === fieldName))
	);
};

/**
 * Drops each root conjunct that holds at least one condition, names only `fieldName` in every one, and holds no empty
 * group anywhere: a condition of any operator, a regex or a wildcard on that field alone included, or an `or`, a `not`
 * or a pivoted group holding only such conditions. Such a conjunct's truth depends on the field alone, so dropping it
 * can only lift the field's constraint. Everything else is kept whole, so nothing under an `or`, a `not` or a pivot is
 * cut open. An empty group names no field, so it is never dropped, and neither is a conjunct holding one: under a `not`
 * it can make the conjunct match nothing, and dropping that would count records the filter excludes.
 *
 * The root conjuncts are the children of a root `and` without a pivot, and otherwise the root itself.
 *
 * @param reading - The client's filter, prefixed and normalized as the search query compiles it, read by `readSqon`.
 * @param fieldName - The facet's field, as the engine names it.
 */
export const withoutConjunctsOn = (reading: SqonReading, fieldName: string): FacetFilterLift => {
	const [root] = reading.visits;

	if (root) {
		const rootConjunction = root.kind === 'group' && root.op === 'and' && hasNoPivot(root.pivot) ? root : undefined;
		const conjuncts = rootConjunction
			? rootConjunction.childIndexes.flatMap((index) => reading.visits[index] ?? [])
			: [root];
		const kept = conjuncts.filter((conjunct) => !liftsOnlyField(reading, conjunct, fieldName));
		const droppedCount = conjuncts.length - kept.length;

		if (droppedCount === 0) {
			return { droppedCount, remaining: root.node };
		}

		return {
			droppedCount,
			remaining:
				rootConjunction && kept.length > 0
					? { ...rootConjunction.node, content: kept.map(({ node }) => node) }
					: null,
		};
	}

	throw new TypeError('withoutConjunctsOn reads only a reading returned by readSqon, which always holds a root.');
};
