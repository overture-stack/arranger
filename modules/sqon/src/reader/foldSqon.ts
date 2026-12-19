import { readingBrand } from './constants.js';
import type { SqonReading, SqonVisit } from './types.js';

const notAReading = (): TypeError => new TypeError('foldSqon folds only a reading returned by readSqon.');

/**
 * Folds a reading bottom-up: every leaf once, and every group once with its children's results in
 * written order. Recurses from the root through each group's children, no deeper than the SQON nests, which
 * `readSqon` has already bounded. Builds new values, and never changes the SQON read.
 *
 * @param reading - A reading returned by `readSqon`.
 * @param fold - What a group becomes given its children's results, and what a leaf becomes.
 * @returns What the root becomes.
 * @throws {TypeError} when `reading` was not returned by `readSqon`, such as a copy of its visits.
 */
export const foldSqon = <Result>(
	reading: SqonReading,
	fold: Readonly<{
		group: (visit: Extract<SqonVisit, { kind: 'group' }>, children: readonly Result[]) => Result;
		leaf: (visit: Extract<SqonVisit, { kind: 'leaf' }>) => Result;
	}>,
): Result => {
	if (reading?.[readingBrand] === true) {
		const visitAt = (index: number): SqonVisit => {
			const visit = reading.visits[index];

			if (visit) {
				return visit;
			}

			throw notAReading();
		};

		const foldVisit = (visit: SqonVisit): Result =>
			visit.kind === 'group'
				? fold.group(
						visit,
						visit.childIndexes.map((childIndex) => foldVisit(visitAt(childIndex))),
					)
				: fold.leaf(visit);

		return foldVisit(visitAt(0));
	}

	throw notAReading();
};
