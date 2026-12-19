import type { RecordKeyRegistration } from '@overture-stack/usher-bridge--express';
import {
	CATEGORY_TEST_SEMANTICS,
	type CategoryCondition,
	categoryTest,
	fieldNamesReadBy,
	RECORD_NARROWING_RULES,
	UsherContractError,
} from '@overture-stack/usher-types';

import type { CatalogueProvenance, ProvenanceCategory } from './types.js';

const UNMATCHED_CATEGORY = 'global.unmarked';

/**
 * One category as a provenance entry, its test built as narrowing builds it. A condition the grammar refuses is
 * refused with the rule it breaks, and a category whose condition reads the resource field is refused, since a record
 * belongs to its resource by that field and never by a condition. Neither error carries a value of the condition.
 *
 * @throws {UsherContractError} naming the rule broken; for the resource field's rule, positioned at the category.
 */
const categoryOf = ({
	catalogueId,
	condition,
	name,
	resourceFieldName,
	resourceId,
}: {
	catalogueId: string;
	condition: CategoryCondition;
	name: string;
	resourceFieldName: string;
	resourceId?: string;
}): ProvenanceCategory => {
	const filter = categoryTest(condition);

	if (fieldNamesReadBy(condition).includes(resourceFieldName)) {
		const where = resourceId === undefined ? '' : `resource "${resourceId}", `;
		const rule = RECORD_NARROWING_RULES.resourceFieldUnread;

		throw new UsherContractError(rule, [
			{ position: `catalogue "${catalogueId}", ${where}category "${name}"`, rule },
		]);
	}

	return { filter, name, ...(resourceId !== undefined && { resourceId }) };
};

/** Every category the registration defines: global ones first, then each resource's own under its resource. */
const categoriesOf = (
	catalogueId: string,
	{ categories, resourceFieldName }: RecordKeyRegistration,
): ProvenanceCategory[] => [
	...Object.entries(categories.global).flatMap(([name, condition]) =>
		condition ? [categoryOf({ catalogueId, condition, name, resourceFieldName })] : [],
	),
	...Object.entries(categories.resource ?? {}).flatMap(([resourceId, conditions]) =>
		Object.entries(conditions ?? {}).flatMap(([name, condition]) =>
			condition ? [categoryOf({ catalogueId, condition, name, resourceFieldName, resourceId })] : [],
		),
	),
];

/**
 * What a saved set records about its records' resources under a record-key registration: each category's test, the
 * field holding a record's resource, what the tests mean, and the category recorded for a record matching none of the
 * categories that apply to it. The tests are built by usher-types' `categoryTest`, so their semantics are its
 * `CATEGORY_TEST_SEMANTICS`, stored beside each saved set's provenance.
 *
 * @param catalogueId the catalogue's key, which the error for a refused category names.
 * @param registration a record-key registration as configured. Each category's condition is checked here, so a
 *   catalogue's provenance is never read from a condition the grammar refuses or one reading the resource field.
 * @throws {UsherContractError} for a condition the grammar refuses, or a category reading the resource field.
 */
export const provenanceOf = (catalogueId: string, registration: RecordKeyRegistration): CatalogueProvenance => ({
	categories: categoriesOf(catalogueId, registration),
	fieldName: registration.resourceFieldName,
	testSemantics: CATEGORY_TEST_SEMANTICS,
	unmatched: UNMATCHED_CATEGORY,
});
