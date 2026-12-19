import { type SearchClient } from '#searchClient/types.js';

import { PROVENANCE_FIELD, PROVENANCE_SEMANTICS_FIELD } from './setProvenance.js';

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null;

/** How an index's mapping holds one field: not at all, as a keyword, or as anything else. */
export type FieldMappingKind = 'absent' | 'keyword' | 'other';

/** How an index's mapping holds `field`, a mark a saved set records. */
export const fieldMappingOf = (indexMapping: unknown, field: string): FieldMappingKind => {
	const mapped =
		isRecord(indexMapping) && isRecord(indexMapping.mappings) && isRecord(indexMapping.mappings.properties)
			? indexMapping.mappings.properties[field]
			: undefined;

	return mapped === undefined ? 'absent' : isRecord(mapped) && mapped.type === 'keyword' ? 'keyword' : 'other';
};

/** How an index's mapping holds `attribution`, the mark recording how a set was saved. */
export const attributionMappingOf = (indexMapping: unknown): FieldMappingKind =>
	fieldMappingOf(indexMapping, 'attribution');

/**
 * Whether the sets index maps each of `fields` as a keyword now, so a mark written to them is recorded and read back.
 * Read at each save rather than once at startup, since an index can be recreated after the router starts. Every index
 * the name reaches must map each so, and a mapping that cannot be read counts as one that does not. One mapping read
 * answers for every field.
 *
 * @param details the search client, the sets index's name, and the fields.
 */
export const recordsKeywordFields = ({
	esClient,
	fields,
	setsIndex,
}: {
	esClient: SearchClient;
	fields: readonly string[];
	setsIndex: string;
}) =>
	Promise.resolve()
		.then(() => esClient.indices.getMapping({ index: setsIndex }))
		.then(
			({ body }) => {
				const indexMappings = Object.values(isRecord(body) ? body : {});

				return (
					indexMappings.length > 0 &&
					indexMappings.every((indexMapping) =>
						fields.every((field) => fieldMappingOf(indexMapping, field) === 'keyword'),
					)
				);
			},
			() => false,
		);

/**
 * Whether the sets index maps `attribution` as a keyword now; see `recordsKeywordFields`.
 *
 * @param details the search client, and the sets index's name.
 */
export const recordsAttribution = ({ esClient, setsIndex }: { esClient: SearchClient; setsIndex: string }) =>
	recordsKeywordFields({ esClient, fields: ['attribution'], setsIndex });

/**
 * Whether the sets index maps `catalogue` as a keyword now, so the catalogue a set was saved from is recorded and read
 * back; see `recordsKeywordFields`.
 *
 * @param details the search client, and the sets index's name.
 */
export const recordsCatalogue = ({ esClient, setsIndex }: { esClient: SearchClient; setsIndex: string }) =>
	recordsKeywordFields({ esClient, fields: ['catalogue'], setsIndex });

/**
 * Whether the sets index maps both `provenance` and `provenanceSemantics` as keywords now, so the records a set holds,
 * and what the category tests that recorded them mean, are recorded together and read back; see
 * `recordsKeywordFields`.
 *
 * @param details the search client, and the sets index's name.
 */
export const recordsProvenance = ({ esClient, setsIndex }: { esClient: SearchClient; setsIndex: string }) =>
	recordsKeywordFields({ esClient, fields: [PROVENANCE_FIELD, PROVENANCE_SEMANTICS_FIELD], setsIndex });
