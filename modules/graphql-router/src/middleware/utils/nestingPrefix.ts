import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

/**
 * Key under which a catalogue's root field names travel with its config (`type.config` in the resolvers, the
 * `configs` the request middleware reads). Set at startup from the index mapping, never by a user: it is not a
 * configuration property, so it is absent from `configOptionalProperties`.
 */
export const NESTING_ROOT_FIELD_NAMES = 'nestingRootFieldNames';

/**
 * Key under which a catalogue's top-level fields beside the envelope that are NOT listed in `rootFields` travel with
 * its config. Set at startup, never by a user. They are never exposed, so resolving one fails closed rather than
 * prefixing it into the envelope, where `data._x` would name a path that does not exist.
 */
export const NESTING_UNLISTED_ROOT_FIELD_NAMES = 'nestingUnlistedRootFieldNames';

/**
 * `Error.name` of the two refusals a field name gets when it cannot be resolved under a prefix: its catalogue's root
 * fields are unknown, or it names a root field the catalogue does not list. The export tells this apart from a caller's
 * mistake, since a deployment's own filter can name a root field it does not expose.
 */
export const ROOT_FIELD_RESOLUTION_ERROR_NAME = 'RootFieldResolutionError';

/** The first path segment of a name such as `_organization.name`, without its marker. */
const rootFieldHead = (fieldName: string) => fieldName.slice(1).split('.')[0] ?? '';

/**
 * Resolves one Arranger field name to the engine path it reads, in the order the rules below apply:
 *
 * - `_id` is the engine's own id, so it passes through unchanged.
 * - `_name`, or `_name.rest`, where `name` is a listed root field of the catalogue, resolves to `name` or `name.rest`,
 *   with no prefix. A listed root field is exposed under its `_name`; see `resolveRootFields` in
 *   `searchClient/fetchMapping.ts`.
 * - `_name`, or `_name.rest`, where `name` is a top-level field beside the envelope that the catalogue does not list,
 *   throws a plain `Error`. It is never prefixed into the envelope. A client's own input is refused earlier, by
 *   `assertListedRootFields`, with an `InvalidFilterError`; a plain `Error` here means the deployment's own filter
 *   named such a field, and the request fails closed with the server's fixed text.
 * - Every other name gets the envelope prefix, exactly as before. That includes a name starting with `_` that is not
 *   a root field.
 *
 * @param fieldName - The Arranger field name, as the schema and configs spell it.
 * @param nestingPrefix - The catalogue's envelope path, if any.
 * @param rootFieldNames - The names listed in `rootFields`, exposed as `_name` beside the envelope, without their marker.
 * @param unlistedRootFieldNames - The top-level names beside the envelope that no `rootFields` entry lists.
 */
export const applyNestingPrefix = (
	fieldName?: string,
	nestingPrefix?: string,
	rootFieldNames?: readonly string[],
	unlistedRootFieldNames: readonly string[] = [],
): string | undefined => {
	if (!fieldName || fieldName === '_id') {
		return fieldName;
	}

	if (nestingPrefix && fieldName.startsWith('_')) {
		if (rootFieldNames === undefined) {
			// Without the root field names, an underscore name cannot be told apart from an envelope field, and
			// guessing would send a root field to the envelope path, where a server-side deny could match every document.
			throw Object.assign(
				new Error(
					`Cannot resolve the field "${fieldName}": this catalogue's root fields are unknown, so the name cannot be told apart from an envelope field under "${nestingPrefix}".`,
				),
				{ name: ROOT_FIELD_RESOLUTION_ERROR_NAME },
			);
		}

		const path = fieldName.slice(1);

		if (rootFieldNames.includes(path.split('.')[0] ?? '')) {
			return path;
		}

		if (unlistedRootFieldNames.includes(rootFieldHead(fieldName))) {
			// Fail closed: the name is a root field the catalogue does not expose, so it has no path to read.
			throw Object.assign(
				new Error(`Cannot resolve the field "${fieldName}": it is a root field this catalogue does not list in rootFields.`),
				{ name: ROOT_FIELD_RESOLUTION_ERROR_NAME },
			);
		}
	}

	return nestingPrefix ? `${nestingPrefix}.${fieldName}` : fieldName;
};

export const applyNestingPrefixToFieldNames = (
	fieldNames?: string[],
	nestingPrefix?: string,
	rootFieldNames?: readonly string[],
	unlistedRootFieldNames: readonly string[] = [],
): string[] | undefined =>
	nestingPrefix && fieldNames
		? fieldNames.map(
				(fieldName) => applyNestingPrefix(fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames) as string,
			)
		: fieldNames;

/**
 * Every field name a SQON filter or a list of names reads, at any depth: each `fieldName`, each `fieldNames` entry and
 * each non-root `pivot`.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const fieldNamesIn = (sqon: any): string[] => {
	if (!sqon || typeof sqon !== 'object') {
		return [];
	}

	const { content, pivot } = sqon;
	const own = [
		pivot && pivot !== '.' ? pivot : undefined,
		content?.fieldName,
		...(Array.isArray(content?.fieldNames) ? content.fieldNames : []),
	].filter((name): name is string => typeof name === 'string');

	return [...own, ...(Array.isArray(content) ? content.flatMap(fieldNamesIn) : [])];
};

/**
 * Refuses a client's own input that names a top-level field the catalogue does not list, before anything is merged or
 * resolved. Covers a filter (`sqon`, which may be a single SQON or a list), a sort or export field list (`fieldNames`).
 * Listed root fields, plain fields and `_id` pass.
 *
 * @throws {InvalidFilterError} naming the first unlisted root field, with the rule.
 */
export const assertListedRootFields = ({
	fieldNames = [],
	nestingPrefix,
	sqon,
	unlistedRootFieldNames = [],
}: {
	fieldNames?: readonly string[];
	nestingPrefix?: string;
	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	sqon?: any;
	unlistedRootFieldNames?: readonly string[];
}): void => {
	if (!nestingPrefix || unlistedRootFieldNames.length === 0) {
		return;
	}

	const names = [...fieldNamesIn(sqon), ...fieldNames];
	const refused = names.find(
		(name) => name.startsWith('_') && name !== '_id' && unlistedRootFieldNames.includes(rootFieldHead(name)),
	);

	if (refused !== undefined) {
		throw new InvalidFilterError(
			`The field "${refused}" is not a listed root field, so it cannot be filtered, sorted or aggregated on. ` +
				'Only the root fields named in rootFields are exposed.',
		);
	}
};

/**
 * Recursively prefixes every `fieldName`/`fieldNames`/`pivot` in a SQON filter tree. Applied once,
 * at the entry point of query/aggregation building, so every filter-op builder downstream keeps
 * operating on real ES paths exactly as it always has, with no `nestingPrefix` awareness of its own.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const applyNestingPrefixToSqon = (
	sqon: any,
	nestingPrefix?: string,
	rootFieldNames?: readonly string[],
	unlistedRootFieldNames: readonly string[] = [],
): any => {
	if (!nestingPrefix || !sqon) {
		return sqon;
	}

	const { content, pivot } = sqon;
	const prefixedPivot =
		pivot && pivot !== '.' ? applyNestingPrefix(pivot, nestingPrefix, rootFieldNames, unlistedRootFieldNames) : pivot;

	return Array.isArray(content)
		? {
				...sqon,
				pivot: prefixedPivot,
				// eslint-disable-next-line @typescript-eslint/no-explicit-any
				content: content.map((child: any) =>
					applyNestingPrefixToSqon(child, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
				),
			}
		: {
				...sqon,
				pivot: prefixedPivot,
				content: {
					...content,
					...(content?.fieldName
						? {
								fieldName: applyNestingPrefix(content.fieldName, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
							}
						: {}),
					...(content?.fieldNames
						? {
								fieldNames: applyNestingPrefixToFieldNames(
									content.fieldNames,
									nestingPrefix,
									rootFieldNames,
									unlistedRootFieldNames,
								),
							}
						: {}),
				},
			};
};

/**
 * Unwraps one ES `_source` object for response-reading code, which operates on clean field names.
 *
 * Under a `nestingPrefix`, the envelope's contents are merged onto the top level, so response-reading code finds real
 * values, and each listed root field is also added as its `_name`. The top-level keys of unlisted root fields are dropped
 * first, so an unlisted root field's value never reaches a response, even from a read that fetched the whole document.
 * The envelope key and the listed root fields' raw names stay in place. Without a prefix there are no root fields, and
 * the source is returned as it is.
 */
export const unwrapSource = (
	source?: Record<string, unknown>,
	nestingPrefix?: string,
	rootFieldNames?: readonly string[],
	unlistedRootFieldNames: readonly string[] = [],
): Record<string, unknown> | undefined => {
	if (!source || !nestingPrefix) {
		return source;
	}

	const aliases = Object.fromEntries(
		(rootFieldNames ?? [])
			.filter((name) => Object.hasOwn(source, name))
			.map((name) => [`_${name}`, source[name]]),
	);

	const envelope = nestingPrefix
		.split('.')
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		.reduce((node: any, segment) => node?.[segment], source);
	const hasEnvelope = !!envelope && typeof envelope === 'object';
	const unlistedKeys = unlistedRootFieldNames.filter((name) => Object.hasOwn(source, name));

	if (!hasEnvelope && Object.keys(aliases).length === 0 && unlistedKeys.length === 0) {
		return source;
	}

	const withoutUnlisted = Object.fromEntries(
		Object.entries(source).filter(([key]) => !unlistedRootFieldNames.includes(key)),
	);

	return { ...withoutUnlisted, ...(hasEnvelope ? envelope : {}), ...aliases };
};

/**
 * Unwraps every hit's `_source` in an ES hits response (`{ hits: [...] }`), immutably.
 */
export const unwrapHits = <T extends { hits: { _source?: Record<string, unknown> }[] }>(
	hits?: T,
	nestingPrefix?: string,
	rootFieldNames?: readonly string[],
	unlistedRootFieldNames: readonly string[] = [],
): T | undefined => {
	if (!nestingPrefix || !hits?.hits) {
		return hits;
	}

	return {
		...hits,
		hits: hits.hits.map((hit) => ({
			...hit,
			_source: unwrapSource(hit._source, nestingPrefix, rootFieldNames, unlistedRootFieldNames),
		})),
	};
};

/**
 * The `_source` a search under a prefix asks for: the envelope and each listed root field, and nothing else. Every search
 * under a prefix sends it, so the engine returns no unlisted root field. Without a prefix there is no restriction.
 */
export const restrictedSourceOf = (nestingPrefix?: string, rootFieldNames?: readonly string[]): string[] | undefined =>
	nestingPrefix ? [nestingPrefix, ...(rootFieldNames ?? [])] : undefined;

/**
 * Refuses a path a saved set reads from each hit, when the path's first segment is a `_name` for an unlisted root field.
 * A raw name is accepted and reads the envelope's own field, as every raw name does. Unlisted root keys are already
 * dropped from the unwrapped source, so the path cannot read one.
 *
 * @throws {InvalidFilterError} naming the root field, with the rule.
 */
export const assertListedPath = ({
	nestingPrefix,
	path,
	unlistedRootFieldNames = [],
}: {
	nestingPrefix?: string;
	path?: string;
	unlistedRootFieldNames?: readonly string[];
}): void => {
	if (!nestingPrefix || !path) {
		return;
	}

	const first = path.split('__').join('.').split('.')[0] ?? '';

	// A raw name is read as the envelope path, as a filter reads it, so only a `_name` can name a root field.
	if (!first.startsWith('_')) {
		return;
	}

	const head = first.slice(1);

	if (unlistedRootFieldNames.includes(head)) {
		throw new InvalidFilterError(
			`The path "${path}" names "${head}", which is not a listed root field. Only the root fields named in rootFields are exposed.`,
		);
	}
};
