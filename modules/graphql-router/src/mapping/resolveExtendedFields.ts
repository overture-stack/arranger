import type { ExtendedConfigs } from '@overture-stack/arranger-types/configs';

import type { EffectiveExtendedConfigs } from './effectiveConfigs.js';
import { extendFields, warnOfIgnoredExtendedDeclarations } from './extendMapping.js';
import type { FieldFromMapping } from './types.js';

/**
 * Combines a catalogue's `extended` configuration with its index mapping, separating the two
 * situations that previously shared one handler and one message.
 *
 * A catalogue configured without `extended.json` is supported and reports nothing. A failure to
 * extend the mapping is a fault, reports at error level, and names what degrades. Both still fall
 * back rather than stopping startup: what is lost is display configuration, not filtering, since
 * nested-field handling is read from the mapping. Each key declared with no effect, `type` or
 * `isActive`, gets one warning for the catalogue.
 *
 * @param providedExtended - The catalogue's provided `extended` configuration, absent when it has none.
 * @param label - The catalogue's name, so an operator knows which one reported.
 * @param mappingFields - The index mapping flattened to fields, which owns each field's `type`.
 * @returns The effective extended fields, or an empty list where there is nothing to extend. Where extending the
 * mapping fails, the provided entries stand in for them, as the error logged says.
 */
export const resolveExtendedFields = ({
	label,
	providedExtended,
	mappingFields,
}: {
	label: string;
	mappingFields: FieldFromMapping[];
	providedExtended: ExtendedConfigs[] | undefined;
}): EffectiveExtendedConfigs[] => {
	if (!providedExtended) {
		return [];
	}

	try {
		warnOfIgnoredExtendedDeclarations(mappingFields, providedExtended);
		return extendFields(mappingFields, providedExtended);
	} catch (error) {
		const message = error instanceof Error ? error.message : `${error}`;

		console.error(
			`Could not extend the index mapping for catalogue "${label}".\n` +
				`  Its facet, table and field display configuration falls back to the raw file contents and may be incomplete.\n` +
				`  This also reaches the GraphQL schema: \`isArray\` decides whether a field is published as [String] or String,\n` +
				`  so clients may see a different field type than they expect.\n` +
				`  Filtering is unaffected: nested-field handling is read from the mapping.\n` +
				`  Cause: ${message}`,
		);

		// Provided entries stand in, without the keys extending would have filled: the error above says so.
		return Array.isArray(providedExtended) ? (providedExtended as EffectiveExtendedConfigs[]) : [];
	}
};
