/**
 * One field's extended configuration as the GraphQL router builds it: the entry a catalogue provided for the
 * field, if any, with every key it left out filled from the index mapping or a default. The effective counterpart
 * of `ExtendedConfigs`, which is what a catalogue provides.
 *
 * The GraphQL `configs` query serves it to every requester, and serves `extended` whole as a JSON scalar (see
 * `createConnectionResolvers`), so every key added here reaches every requester. It must hold nothing a requester
 * may not see.
 */
export type EffectiveExtendedConfigs = {
	displayName: string;
	displayType: string;
	displayValues: Record<string, any>;
	fieldName: string;
	/** The provided value, served unchanged though it has no effect and is deprecated; `false` where none was provided. */
	isActive: boolean;
	/** `null` when nothing declared whether the field holds many values, which is not the same as `false`. */
	isArray: boolean | null;
	primaryKey: boolean;
	quickSearchEnabled: boolean;
	rangeStep: number;
	/** The index mapping's own type for the field, such as `keyword` or `nested`, never a provided one. */
	type: string;
	/** `null` when no unit was provided. */
	unit: string | null;
};

/**
 * One aggregation (facet) as the GraphQL router builds it: the entry a catalogue provided, or one derived from the
 * `extended` fields where it provided none, with `displayName` and `displayType` taken from the field's effective
 * extended entry where left out. The effective counterpart of `AggConfigs`.
 *
 * The GraphQL `configs` query serves it to every requester, so it must hold nothing a requester may not see.
 */
export type EffectiveAggConfigs = {
	displayName?: string;
	displayType?: string;
	fieldName: string;
	isActive: boolean;
	show: boolean;
};

/**
 * One table column as the GraphQL router builds it: the entry a catalogue provided, or one derived from the
 * `extended` fields where it provided none, with every key left out filled. The effective counterpart of
 * `ColumnConfigs`.
 *
 * The GraphQL `configs` query serves it to every requester, so it must hold nothing a requester may not see.
 */
export type EffectiveColumnConfigs = {
	accessor: string;
	canChangeShow: boolean;
	displayFormat?: string;
	displayName: string;
	displayType?: string;
	displayValues: Record<string, any>;
	fieldName: string;
	/** The provided column's own, else the field's effective extended `isArray`, `null` included. */
	isArray: boolean | null;
	jsonPath: string;
	query: string;
	show: boolean;
	sortable?: boolean;
};

/**
 * A catalogue's `facets` configuration as the GraphQL router builds it, with its aggregations extended. The
 * effective counterpart of `FacetsConfigs`.
 *
 * The GraphQL `configs` query serves it to every requester, so it must hold nothing a requester may not see.
 */
export type EffectiveFacetsConfigs = {
	aggregations: EffectiveAggConfigs[];
};

/**
 * One default sort as the GraphQL router passes it through, with nothing filled in, and as the GraphQL `configs`
 * query serves it: `fieldName` and `desc` only. The effective counterpart of `SortingConfigs`.
 *
 * The query serves it to every requester, so it must hold nothing a requester may not see.
 */
export type EffectiveSortingConfigs = {
	desc?: boolean;
	fieldName: string;
};

/**
 * A catalogue's `table` configuration as the GraphQL router builds it, with its columns extended and the rest
 * passed through. The effective counterpart of `TableConfigs`.
 *
 * The GraphQL `configs` query serves it to every requester, so it must hold nothing a requester may not see.
 */
export type EffectiveTableConfigs = {
	columns: EffectiveColumnConfigs[];
	defaultSorting?: EffectiveSortingConfigs[];
	maxResultsWindow?: number;
	rowIdFieldName?: string;
};
