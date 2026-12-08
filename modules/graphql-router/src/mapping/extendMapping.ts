import type { ExtendedConfigs, FacetsConfigs, TableConfigs } from '@overture-stack/arranger-types/configs';
import {
	dataFieldProperties,
	facetsProperties,
	tableProperties,
} from '@overture-stack/arranger-types/configs/constants';
import { sanitizeGraphqlFlatName } from '@overture-stack/arranger-types/tools';
import { startCase } from 'lodash-es';

import { MIGRATION_GUIDE_URL } from '#utils/migrationGuide.js';

import type {
	EffectiveAggConfigs,
	EffectiveColumnConfigs,
	EffectiveExtendedConfigs,
	EffectiveFacetsConfigs,
	EffectiveTableConfigs,
} from './effectiveConfigs.js';
import flattenMapping from './flattenMapping.js';
import type { FieldFromMapping } from './types.js';
import { toQuery } from './utils/columnsToGraphql.js';

/**
 * Matches a `facets.json` aggregation entry's `fieldName` against an extended field's raw ES path.
 * Prefers a direct raw-path match; falls back to un-escaping the legacy `__`-flattened form some
 * existing `facets.json` files still use for nested fields, from before configs could reference
 * them by their natural raw path the same way `extended.json`/`table.json` already do.
 * TODO: remove the deprecated legacy `__` fallback once existing `facets.json` files have migrated.
 */
const matchesExtendedField = (aggFieldName: string, extendedFieldName: string): boolean =>
	extendedFieldName === aggFieldName || extendedFieldName === aggFieldName.replace(/__/g, '.');

const isPresent = <Item>(item: Item | null): item is Item => item !== null;

/**
 * Builds the effective table configuration: the provided one with its columns extended from the effective extended
 * fields, or, where none are provided, the first ten of those fields as columns.
 *
 * @param providedTable - The catalogue's provided `table` configuration.
 * @param effectiveExtended - The effective extended fields the columns are extended from.
 */
export const extendColumns = (
	providedTable: TableConfigs,
	effectiveExtended: EffectiveExtendedConfigs[],
): EffectiveTableConfigs => {
	const providedColumns = providedTable?.[tableProperties.COLUMNS] ?? [];
	const hasProvidedColumns = providedColumns?.length > 0;

	hasProvidedColumns || console.log('  - No Columns config present. Defaulting to first 10 extended fields.');

	// TODO: D.R.Y. this thing -> invert by going through the mapping, then reaching into the configs' "extended"

	const effectiveColumns = (
		hasProvidedColumns
			? providedColumns
					.map((column) => {
						const effectiveExtendedField = effectiveExtended?.find(
							(obj) => obj.fieldName === column?.fieldName,
						);

						return column.fieldName
							? {
									...column,
									// This property is how React-Table finds the data
									[dataFieldProperties.ACCESSOR]:
										column[dataFieldProperties.ACCESSOR] ?? column[dataFieldProperties.FIELD_NAME],
									// is this column selectable in the table Columns dropdown
									[dataFieldProperties.CAN_CHANGE_SHOW]:
										column[dataFieldProperties.CAN_CHANGE_SHOW] ?? true,
									// to be used as the column's "Header"
									[dataFieldProperties.DISPLAY_NAME]:
										column[dataFieldProperties.DISPLAY_NAME] ??
										effectiveExtendedField?.[dataFieldProperties.DISPLAY_NAME] ??
										'* ' + column[dataFieldProperties.FIELD_NAME],
									// used to format the values in the cell differently from their type set in the mapping
									[dataFieldProperties.DISPLAY_TYPE]:
										column[dataFieldProperties.DISPLAY_TYPE] ??
										effectiveExtendedField?.[dataFieldProperties.DISPLAY_TYPE],
									// these likely are human readable values e.g. false means "no", true means "yes", etc.
									[dataFieldProperties.DISPLAY_VALUES]:
										column[dataFieldProperties.DISPLAY_VALUES] ??
										effectiveExtendedField?.[dataFieldProperties.DISPLAY_VALUES] ??
										{},
									// should the cell be understood as a list of items, or a mere string
									[dataFieldProperties.IS_ARRAY]:
										column[dataFieldProperties.IS_ARRAY] ??
										effectiveExtendedField?.[dataFieldProperties.IS_ARRAY] ??
										null,
									////////// TODO!!!!!!!!!! (field) JSON_PATH configs
									[dataFieldProperties.JSON_PATH]:
										column[dataFieldProperties.JSON_PATH] ??
										`$.${column[dataFieldProperties.FIELD_NAME].replace(/\[\d*\]/g, '[*]')}`,
									////////// TODO!!!!!!!!!! (field) QUERY configs
									[dataFieldProperties.QUERY]:
										column[dataFieldProperties.QUERY] ??
										toQuery(column[dataFieldProperties.FIELD_NAME]),
									// should the column be shown by default
									[dataFieldProperties.SHOW]: column[dataFieldProperties.SHOW] ?? false,
									// self-descriptive, hopefully
									[dataFieldProperties.SORTABLE]: column[dataFieldProperties.SORTABLE],
								}
							: null;
					})
					.filter(isPresent)
			: // Provides baseline configs in case none are given from file/props
				effectiveExtended
					?.map((column) => {
						return ['nested', 'object'].includes(column[dataFieldProperties.DISPLAY_TYPE])
							? null
							: {
									[dataFieldProperties.FIELD_NAME]: column[dataFieldProperties.FIELD_NAME],
									// This field is how React-Table finds the data
									[dataFieldProperties.ACCESSOR]: column[dataFieldProperties.FIELD_NAME],
									[dataFieldProperties.CAN_CHANGE_SHOW]: true,
									// to be used as the column's "Header"
									[dataFieldProperties.DISPLAY_NAME]:
										column[dataFieldProperties.DISPLAY_NAME] ??
										'* ' + column[dataFieldProperties.FIELD_NAME],
									// used to format the values in the cell differently from their type set in the mapping
									[dataFieldProperties.DISPLAY_TYPE]: column[dataFieldProperties.DISPLAY_TYPE],
									// these likely are human readable values e.g. false means "no", true means "yes", etc.
									[dataFieldProperties.DISPLAY_VALUES]:
										column[dataFieldProperties.DISPLAY_VALUES] ?? {},
									// should the cell be understood as a list of items, or a mere string
									[dataFieldProperties.IS_ARRAY]: column[dataFieldProperties.IS_ARRAY],
									////////// TODO!!!!!!!!!! (field) JSON_PATH configs
									[dataFieldProperties.JSON_PATH]: `$.${column[dataFieldProperties.FIELD_NAME].replace(/\[\d*\]/g, '[*]')}`,
									////////// TODO!!!!!!!!!! (field) QUERY configs
									[dataFieldProperties.QUERY]: toQuery(column[dataFieldProperties.FIELD_NAME]),
									// should the column be shown by default
									[dataFieldProperties.SHOW]: true,
									// self-descriptive, hopefully
									[dataFieldProperties.SORTABLE]: false,
								};
					})
					.filter(isPresent)
					.slice(0, 10)
	) satisfies EffectiveColumnConfigs[];

	return {
		...providedTable,
		[tableProperties.COLUMNS]: effectiveColumns,
	};
};

/**
 * Builds the effective facets configuration: the provided one with its aggregations extended from the effective
 * extended fields, or, where none are provided, the first ten of those fields as aggregations.
 *
 * @param providedFacets - The catalogue's provided `facets` configuration.
 * @param effectiveExtended - The effective extended fields the aggregations are extended from.
 */
export const extendFacets = (
	providedFacets: FacetsConfigs,
	effectiveExtended: EffectiveExtendedConfigs[],
): EffectiveFacetsConfigs => {
	const providedAggs = providedFacets?.[facetsProperties.AGGS] ?? [];
	const hasProvidedAggs = providedAggs?.length > 0;

	hasProvidedAggs || console.log('  - No Aggregations config present. Defaulting to first 10 extended fields.');

	// TODO: D.R.Y. this thing

	const effectiveAggs: EffectiveAggConfigs[] = hasProvidedAggs
		? providedAggs
				.map((agg) => {
					const effectiveExtendedField = effectiveExtended?.find((obj) =>
						matchesExtendedField(agg.fieldName, obj.fieldName),
					);

					return agg.fieldName
						? {
								...agg,
								[dataFieldProperties.DISPLAY_NAME]:
									agg[dataFieldProperties.DISPLAY_NAME] ??
									effectiveExtendedField?.[dataFieldProperties.DISPLAY_NAME],
								// defines aggregation type (component used in facets)
								[dataFieldProperties.DISPLAY_TYPE]:
									agg[dataFieldProperties.DISPLAY_TYPE] ??
									effectiveExtendedField?.[dataFieldProperties.DISPLAY_TYPE],
								// How `isActive` differs from `show`: see .dev/tech-debt.md, the `LiveAdvancedFacetView`/`MatchBoxState` entry
								[dataFieldProperties.IS_ACTIVE]: agg[dataFieldProperties.IS_ACTIVE] || false,
								// should it be shown in the facets panel
								[dataFieldProperties.SHOW]: agg[dataFieldProperties.SHOW] || false,
							}
						: null;
				})
				.filter(isPresent)
		: effectiveExtended
				?.map((agg) => {
					return agg[dataFieldProperties.FIELD_NAME].includes('_id') ||
						['nested', 'object'].includes(agg[dataFieldProperties.DISPLAY_TYPE])
						? null
						: {
								[dataFieldProperties.FIELD_NAME]: sanitizeGraphqlFlatName(
									agg[dataFieldProperties.FIELD_NAME],
								),
								// defines aggregation type (component used in facets)
								[dataFieldProperties.DISPLAY_TYPE]: agg[dataFieldProperties.DISPLAY_TYPE],
								// How `isActive` differs from `show`: see .dev/tech-debt.md, the `LiveAdvancedFacetView`/`MatchBoxState` entry
								[dataFieldProperties.IS_ACTIVE]: true,
								// should it be shown in the facets panel
								[dataFieldProperties.SHOW]: true,
							};
				})
				.filter(isPresent)
				.slice(0, 10);

	return {
		...providedFacets,
		[facetsProperties.AGGS]: effectiveAggs,
	};
};

/** Emits the deprecation warning for one key a catalogue declares where it has no effect, naming where. */
const warnOfNoEffect = ({
	fieldNames,
	key,
	reason,
	where,
}: {
	fieldNames: string[];
	key: string;
	reason: string;
	where: string;
}): void => {
	if (fieldNames.length > 0) {
		process.emitWarning(
			`Ignoring the "${key}" declared in ${where} for: ${fieldNames.join(', ')}. ${reason} ` +
				`See ${MIGRATION_GUIDE_URL}#deprecated-config-keys`,
			{ code: 'ARRANGER_CONFIG_NO_EFFECT', type: 'DeprecationWarning' },
		);
	}
};

/**
 * Warns once for the catalogue about each key its extended config declares with no effect, `type` and `isActive`,
 * naming the fields that declare it.
 *
 * @param mappingFields - The index mapping flattened to fields, which owns each field's `type`.
 * @param providedExtended - The catalogue's provided `extended` configuration.
 */
export const warnOfIgnoredExtendedDeclarations = (
	mappingFields: FieldFromMapping[],
	providedExtended: ExtendedConfigs[],
): void => {
	// Reported once for the whole catalogue rather than per field: the fix is a single edit to a
	// single file, so the field list is detail rather than a finding each, and a per-field warning
	// would bury the rest of startup output under it.
	const fieldsDeclaring = (key: string): string[] =>
		mappingFields
			.map(({ fieldName }) => fieldName)
			.filter((fieldName) => {
				const providedField = providedExtended.find((customData) => customData.fieldName === fieldName);
				return providedField !== undefined && key in providedField;
			});

	// A field's type belongs to the index mapping: the search engine decides storage from it, and
	// `nested` in particular decides whether a filter has to compile as a nested query.
	warnOfNoEffect({
		fieldNames: fieldsDeclaring(dataFieldProperties.TYPE),
		key: dataFieldProperties.TYPE,
		reason: "A field's type comes from the index mapping, and a declaration here has no effect.",
		where: 'the extended config',
	});
	warnOfNoEffect({
		fieldNames: fieldsDeclaring(dataFieldProperties.IS_ACTIVE),
		key: dataFieldProperties.IS_ACTIVE,
		reason: 'Nothing reads it, so a declaration here has no effect.',
		where: 'the extended config',
	});
};

/**
 * Warns once for the catalogue when its table config's default sort declares `isActive`, which has no effect,
 * naming the sort fields that declare it.
 *
 * @param providedTable - The catalogue's provided `table` configuration, absent when it has none.
 */
export const warnOfIgnoredSortDeclarations = (providedTable: TableConfigs | undefined): void => {
	warnOfNoEffect({
		fieldNames: (providedTable?.[tableProperties.DEFAULT_SORTING] ?? [])
			.filter((sort) => dataFieldProperties.IS_ACTIVE in sort)
			.map((sort) => sort[dataFieldProperties.FIELD_NAME]),
		key: dataFieldProperties.IS_ACTIVE,
		reason: 'Nothing reads it, so a declaration here has no effect.',
		where: `the table config's ${tableProperties.DEFAULT_SORTING}`,
	});
};

/**
 * Builds the effective extended configuration of every field in the index mapping: the entry the catalogue
 * provided for it, if any, with each key left out filled from the mapping or a default.
 *
 * @param mappingFields - The index mapping flattened to fields, which decides the fields and their types.
 * @param providedExtended - The catalogue's provided `extended` configuration.
 */
export const extendFields = (
	mappingFields: FieldFromMapping[],
	providedExtended: ExtendedConfigs[],
): EffectiveExtendedConfigs[] => {
	return mappingFields.map<EffectiveExtendedConfigs>(({ fieldName, type, ...rest }) => {
		const providedField = providedExtended.find((customData) => customData.fieldName === fieldName);

		const {
			displayName = startCase(fieldName.replace(/\./g, ' ')),
			displayType = type,
			displayValues = {},
			isActive = false, // deprecated, and served unchanged
			isArray = null, // null rather than false: undeclared is not a confirmed single-value
			primaryKey = false,
			quickSearchEnabled = false,
			rangeStep = 0,
			unit = null,
		} = providedField || {};

		return {
			displayName,
			displayType,
			displayValues,
			fieldName,
			isActive,
			isArray,
			primaryKey,
			quickSearchEnabled,
			rangeStep,
			type,
			unit,
			...rest,
		};
	});
};

export const flattenMappingToFields = (mapping: Record<string, unknown> = {}): FieldFromMapping[] =>
	flattenMapping(mapping).map(({ fieldName = '', type = 'keyword', ...rest }) => ({
		fieldName,
		type,
		...rest,
	}));

// TODO: disabled because its purpose is unclear
// export default (mapping) => extendFields(flattenMapping(mapping));
