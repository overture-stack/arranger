import { applyNestingPrefix } from '#middleware/utils/nestingPrefix.js';

/** A catalogue's root fields beside its nestingPrefix envelope, as the router's config carries them. */
export type RootFieldNames = Readonly<{
	/** The names listed in `rootFields`, exposed as `_name`, without their marker. */
	rootFieldNames?: string[];
	/** The top-level names beside the envelope that no `rootFields` entry lists. */
	unlistedRootFieldNames?: string[];
}>;

/**
 * The engine field a saved set's values are matched on, for a path given in SQON's dotted form: `_id` is never
 * prefixed, since it is an engine meta field, a listed root field `_name` is read at `name`, and any other path is
 * read under the catalogue's nesting prefix.
 *
 * @param args.fieldName the saved path, dotted.
 * @param args.nestingPrefix the catalogue's nesting prefix, if it has one.
 * @param args.rootFieldNames the catalogue's listed root fields, without their marker.
 * @param args.unlistedRootFieldNames the catalogue's root fields that no `rootFields` entry lists.
 * @throws {Error} named `RootFieldResolutionError` when the path names a root field the catalogue does not list, or
 *   names an underscore field under a prefix whose root fields are not given.
 */
export const setValuesFieldOf = ({
	fieldName,
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
}: {
	fieldName: string;
	nestingPrefix: string | undefined;
} & RootFieldNames): string =>
	fieldName === '_id'
		? '_id'
		: (applyNestingPrefix(fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames) ?? fieldName);

/**
 * A terms clause holding a saved set's `values` on its path, built the one way every reader of a saved set builds it,
 * so a check and a read of the same set cannot match different fields.
 *
 * @param args.fieldName the saved path, dotted.
 * @param args.nestingPrefix the catalogue's nesting prefix, if it has one.
 * @param args.rootFieldNames the catalogue's listed root fields, without their marker.
 * @param args.unlistedRootFieldNames the catalogue's root fields that no `rootFields` entry lists.
 * @param args.values the saved values to match.
 */
export const setValuesTermsOf = ({
	fieldName,
	nestingPrefix,
	rootFieldNames,
	unlistedRootFieldNames,
	values,
}: {
	fieldName: string;
	nestingPrefix: string | undefined;
	values: readonly string[];
} & RootFieldNames): { terms: Record<string, readonly string[]> } => ({
	terms: { [setValuesFieldOf({ fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames })]: values },
});

/**
 * The values split into consecutive chunks of at most `size`, in order.
 *
 * @param values the values to split.
 * @param size the most values a chunk holds.
 */
export const chunksOf = <Value>(values: readonly Value[], size: number): Value[][] =>
	Array.from({ length: Math.ceil(values.length / size) }, (_, index) =>
		values.slice(index * size, (index + 1) * size),
	);
