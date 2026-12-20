import { SQON_MAX_DEPTH } from '#schema/depth.js';

import { readingBrand } from './constants.js';
import type { SqonReading, SqonVisit } from './types.js';

const notAReading = (): TypeError => new TypeError('foldSqon folds only a reading returned by readSqon.');

// A reading's visits are in pre-order, so each child sits after its group: a forward index can never loop back.
const isVisitAt = (visit: SqonVisit | undefined, position: number, visitCount: number): boolean =>
	visit?.index === position &&
	Array.isArray(visit.childIndexes) &&
	(visit.kind === 'group' || visit.childIndexes.length === 0) &&
	visit.childIndexes.every(
		(childIndex) => Number.isInteger(childIndex) && childIndex > position && childIndex < visitCount,
	);

/**
 * Whether the visits form one tree from the root at index 0: each at its own index, each child after its group, and
 * every visit but the root a child of exactly one group. A list of visits whose `childIndexes` loop, repeat, point
 * nowhere or leave a visit out fails, so a forged reading is refused before anything is folded.
 */
const isTreeOfVisits = (visits: readonly SqonVisit[] | undefined): visits is readonly SqonVisit[] => {
	if (!Array.isArray(visits) || visits.length === 0) {
		return false;
	}

	const childIndexes = visits.flatMap((visit: SqonVisit | undefined) =>
		Array.isArray(visit?.childIndexes) ? visit.childIndexes : [],
	);

	return (
		visits.every((visit: SqonVisit | undefined, position) => isVisitAt(visit, position, visits.length)) &&
		childIndexes.length === visits.length - 1 &&
		new Set(childIndexes).size === childIndexes.length
	);
};

/**
 * Folds a reading bottom-up: every leaf once, and every group once with its children's results in
 * written order. Recurses from the root through each group's children, no deeper than the SQON nests, which
 * `readSqon` has already bounded. Builds new values, and never changes the SQON read.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param fold - What a group becomes given its children's results, and what a leaf becomes.
 * @returns What the root becomes.
 * @throws {TypeError} when `reading` lacks the mark `readSqon` sets, as a copy of it or of its visits does, or its
 *   visits do not form one tree or nest deeper than any SQON `readSqon` accepts.
 */
export const foldSqon = <Result>(
	reading: SqonReading,
	fold: Readonly<{
		group: (visit: Extract<SqonVisit, { kind: 'group' }>, children: readonly Result[]) => Result;
		leaf: (visit: Extract<SqonVisit, { kind: 'leaf' }>) => Result;
	}>,
): Result => {
	const visits = reading?.visits;

	if (reading?.[readingBrand] === true && isTreeOfVisits(visits)) {
		const visitAt = (index: number): SqonVisit => {
			const visit = visits[index];

			if (visit) {
				return visit;
			}

			throw notAReading();
		};

		// Each level of visits is at least one level of the SQON's JSON, so no reading nests deeper than this
		const foldVisit = (visit: SqonVisit, depth: number): Result => {
			if (depth > SQON_MAX_DEPTH) {
				throw notAReading();
			}

			return visit.kind === 'group'
				? fold.group(
						visit,
						visit.childIndexes.map((childIndex) => foldVisit(visitAt(childIndex), depth + 1)),
					)
				: fold.leaf(visit);
		};

		return foldVisit(visitAt(0), 0);
	}

	throw notAReading();
};
