/**
 * The category fixture's registration as Usher reads it, and each principal's grants rendered as the narrowing
 * description the Bridge answers with. The suites running the fixture through the Usher adapter share these, so each
 * reads the same grants as the same narrowing.
 */
import {
	type HeldResource,
	isCategoryName,
	type RecordKeyRegistration,
	type RecordNarrowingDescription,
	validateRegistration,
} from '@overture-stack/usher-types';

import { type Grants, UNMARKED_CATEGORY } from './categoryChecker.js';
import { CATEGORY_REGISTRATION, CATEGORY_SERVED_RESOURCES } from './categoryFixture.js';

/** The fixture's registration as Usher reads it, typed by the validation it passed. */
const usherRegistrationOf = (registration: unknown): RecordKeyRegistration => {
	const validation = validateRegistration(registration);

	switch (validation.success) {
		case true: {
			if (validation.registration.kind === 'record') {
				return validation.registration;
			}

			throw new Error(`Usher reads the category fixture's registration as a ${validation.registration.kind} key`);
		}
		case false: {
			throw new Error(
				`Usher refuses the category fixture's registration: ${JSON.stringify(validation.problems)}`,
			);
		}
	}
};

export const USHER_REGISTRATION = usherRegistrationOf(CATEGORY_REGISTRATION);

/**
 * The narrowing description for a principal holding `grants`, or `undefined` when it holds no resource, which the
 * Bridge answers with a deny rather than a narrowing. The known resources are the ones the audience serves together
 * with the registration's list; the held resources are the granted ones, every one of them served. Each holds its grants other than
 * `global.unmarked` as its categories, its unmarked records when it holds `global.unmarked`, and the registration's
 * own categories for it. The global categories are every one the registration defines, held or not.
 */
export const descriptionFor = (grants: Grants): RecordNarrowingDescription | undefined => {
	const knownResources = [...new Set([...CATEGORY_SERVED_RESOURCES, ...(USHER_REGISTRATION.resources ?? [])])];
	const [firstHeld, ...otherHeld] = Object.entries(grants)
		.filter(([resource]) => knownResources.includes(resource))
		.map(
			([resource, held]): HeldResource => ({
				heldCategories: held.filter(isCategoryName).filter((name) => name !== UNMARKED_CATEGORY),
				resource,
				resourceCategories: USHER_REGISTRATION.categories.resource?.[resource] ?? {},
				unmarkedHeld: held.includes(UNMARKED_CATEGORY),
			}),
		);

	return firstHeld
		? {
				globalCategories: USHER_REGISTRATION.categories.global,
				heldResources: [firstHeld, ...otherHeld],
				knownResources: [...knownResources],
				resourceFieldName: USHER_REGISTRATION.resourceFieldName,
			}
		: undefined;
};
