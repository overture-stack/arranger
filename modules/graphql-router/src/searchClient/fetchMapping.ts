import type { CatAliasesAliasesRecord } from '@elastic/elasticsearch/api/types';
import { sanitizeGraphqlNameSegment } from '@overture-stack/arranger-types/tools';

import {
	NESTING_PREFIX_NOT_FOUND_ERROR_NAME,
	ROOT_FIELD_NAME_CONFLICT_ERROR_NAME,
	ROOT_FIELDS_INVALID_ERROR_NAME,
} from './classifyCatalogueFailureReason.js';
import type { SearchClient } from './types.js';

const REQUEST_TIMEOUT = 10000;

/** The engine's own metadata fields. An exposed `_name` must never be one of these, or it would shadow the engine's. */
const ENGINE_METADATA_FIELD_NAMES = new Set([
	'_id',
	'_index',
	'_source',
	'_routing',
	'_field_names',
	'_ignored',
	'_meta',
	'_tier',
	'_doc_count',
	'_score',
	'_version',
	'_seq_no',
	'_primary_term',
	'_size',
	'_data_stream_timestamp',
]);

/**
 * Awaits a promise and logs warnings to the console if it is taking longer than expected.
 * Two warnings are emitted: one at 1.5x the threshold and one at 3x the threshold.
 * Timers are always cleared when the promise settles.
 *
 * @param promise - The promise to await.
 * @param label - A human-readable name for the operation, used in warning messages.
 * @param thresholdMs - Duration in milliseconds before slow-log warnings begin firing. Defaults to one quarter of `REQUEST_TIMEOUT`.
 * @returns The resolved value of the promise.
 */
const withSlowLog = async <T>(promise: Promise<T>, label: string, thresholdMs = REQUEST_TIMEOUT / 4): Promise<T> => {
	const firstTimeoutId = setTimeout(() => {
		console.warn(`    Still waiting for ${label}`);
	}, thresholdMs * 1.5);
	const secondTimeoutId = setTimeout(() => {
		console.warn(`    Will wait ${thresholdMs / 1000} seconds longer`);
	}, thresholdMs * 3);

	try {
		return await promise;
	} finally {
		clearTimeout(firstTimeoutId);
		clearTimeout(secondTimeoutId);
	}
};

export const getESAliases = async (esClient: SearchClient, requestTimeout?: number) => {
	const { body } = await withSlowLog(
		esClient.cat.aliases({ error_trace: false, format: 'json' }, { requestTimeout }),
		'ES aliases',
	);

	return body;
};

export const checkESAlias = (aliases: CatAliasesAliasesRecord[], possibleAlias: string) =>
	aliases?.find((foundIndex = { alias: undefined }) => foundIndex.alias === possibleAlias)?.index;

/**
 * Fetches the search engine field mappings for a given index, resolving aliases if present.
 *
 * Resolves the index alias if one exists, then retrieves the index mapping from the search engine.
 * Throws if the search client is missing, the index cannot be found, or the response cannot be parsed.
 *
 * @param searchClient - The SearchClient used to perform requests of the search engine.
 * @param esIndex - The index name or alias to fetch the mapping for.
 * @returns An object containing the resolved `index` name, full `mappings` response for the index, field-level `mapping` properties, and the `alias` if one was found.
 */
export const fetchMapping = async ({
	searchClient,
	esIndex,
}: {
	searchClient: SearchClient;
	esIndex: string;
}) => {
	if (searchClient) {
		console.log(`  - Fetching ES mapping for "${esIndex}"`);

		try {
			const aliases = await getESAliases(searchClient, REQUEST_TIMEOUT);
			const alias = checkESAlias(aliases, esIndex);
			alias && console.log(`    Found it as an alias for index "${alias}"`);

			const accessor = alias || esIndex;

			const mapping = await withSlowLog(
				searchClient?.indices.getMapping(
					{
						index: accessor,
					},
					{
						requestTimeout: REQUEST_TIMEOUT,
					},
				),
				`ES mapping for "${accessor}"`,
			).then((response) => {
				const mappings = response?.body?.[accessor];

				if (mappings) {
					const mapping = mappings?.mappings?.properties;
					return { index: accessor, mappings, mapping, alias };
				}

				console.info(`    Response could not be used to map "${accessor}":`, response?.body);
				throw new Error('cannot use response');
			});

			return mapping;
		} catch (err) {
			// Not logged here: this rethrow's `cause` carries the original error up to the caller
			// that already prints it (router.ts's own catch, alongside the boot-log divider). Logging
			// it here too printed the same failure twice, and printed the first copy before the
			// divider that's supposed to introduce it, since this fires deeper in the call stack.
			throw new Error(`Could not create a mapping`, { cause: err });
		}
	}

	throw new Error('fetchMapping did not receive an esClient');
};

/**
 * Unwraps a mapping's fields from beneath a configured `nestingPrefix` (e.g. "data"), so a
 * catalogue whose real documents wrap all their content inside one top-level property (a data
 * source's own envelope shape, not something Arranger's own config should have to mirror) can
 * still be configured with clean, unprefixed field names in extended.json/facets.json/table.json.
 * A dotted prefix (e.g. "envelope.payload") walks down through that many nested levels.
 *
 * A configured `nestingPrefix` that doesn't match the real mapping throws rather than silently
 * falling back to the unwrapped mapping: the resulting schema would build fine but show every
 * field as null, the exact symptom this feature exists to fix, now self-inflicted by a config
 * typo with nothing but a log line as a clue. Throwing instead surfaces it as a real catalogue
 * failure (`nesting_prefix_not_found`) through the same partial-availability mechanism other
 * mapping problems already use.
 *
 * Unwrapping here, before schema generation, also keeps every field's real query depth one level
 * shallower per prefix segment than it would be if the envelope were left in the schema as its
 * own GraphQL type. That's a real, confirmed security-relevant side effect, not just tidiness:
 * `GRAPHQL_MAX_DEPTH` (a DoS guard) is already tight against genuinely nested schemas, and an
 * unremoved envelope layer would tax that same budget on every field. See
 * `.dev/docs/nesting-prefix.md` for the full rationale and confirmed depth numbers.
 *
 * @param mapping - The raw ES mapping properties tree, as returned by `fetchMapping`. Untyped (`any`) to match `fetchMapping`'s own current return typing; see its `TODO`.
 * @param nestingPrefix - The dotted path, if any, that the mapping's real fields are nested under.
 * @returns The mapping properties found at `nestingPrefix`, or `mapping` unchanged if no prefix is configured.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const unwrapMapping = (mapping: any, nestingPrefix?: string) => {
	if (!nestingPrefix || !mapping) {
		return mapping;
	}

	const unwrapped = nestingPrefix
		.split('.')
		// eslint-disable-next-line @typescript-eslint/no-explicit-any
		.reduce((node: any, segment) => node?.[segment]?.properties, mapping);

	if (!unwrapped) {
		throw Object.assign(new Error(`Configured nestingPrefix "${nestingPrefix}" was not found in the index mapping.`), {
			name: NESTING_PREFIX_NOT_FOUND_ERROR_NAME,
		});
	}

	return unwrapped;
};

export type RootFieldOptions = {
	/** Names the catalogue in refusal messages. Left out, the messages read without a name. */
	catalogue?: string;
	/** The top-level fields beside the envelope to expose as `_name`. Required with `nestingPrefix`. */
	rootFields?: readonly string[];
};

/**
 * The name a field takes in GraphQL. Collisions are compared on this name, since the schema build fails on two fields
 * that sanitize to one name, whatever their raw names are.
 */
const graphqlNameOf = (name: string) => sanitizeGraphqlNameSegment(name);

/**
 * A copy of a mapping entry without `copy_to`. An exposed root field is a second name for the same value, so it must
 * not copy that value a second time: `copy_to` would feed the copy target twice, and point at a path the engine does not
 * hold under the exposed name.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const withoutCopyTo = (definition: any) =>
	Object.fromEntries(Object.entries(definition ?? {}).filter(([key]) => key !== 'copy_to'));

/**
 * Why a listed root field cannot be exposed under its `_name` beside an envelope, or undefined when it can. `taken`
 * holds the GraphQL names already claimed by the envelope and by the root fields before this one.
 */
const listedRootFieldRefusal = (name: string, taken: ReadonlySet<string>) => {
	const exposed = `_${name}`;

	return [
		[
			/^\d/.test(name),
			`"${name}" starts with a digit, which would collide with the rule that turns an envelope field "1x" into "_1x"`,
		],
		[
			name.startsWith('_'),
			`"${name}" starts with an underscore, which would expose "${exposed}", a name GraphQL reserves`,
		],
		[ENGINE_METADATA_FIELD_NAMES.has(exposed), `"${name}" would expose "${exposed}", an engine metadata field`],
		[taken.has(graphqlNameOf(exposed)), `"${name}" would expose "${exposed}", which another field already has`],
	].find(([applies]) => applies)?.[1] as string | undefined;
};

/**
 * Why a root field's `_name` clashes with a name already taken, or undefined when it does not. Applies to every
 * top-level field beside the envelope, listed or not, so `_x` can never mean two things.
 */
const rootFieldClashRefusal = (name: string, taken: ReadonlySet<string>) => {
	const exposed = `_${name}`;

	return taken.has(graphqlNameOf(exposed))
		? `"${name}" would expose "${exposed}", which another field already has`
		: undefined;
};

/**
 * Throws the refusal for one root field. `errorName` tells the two kinds apart: a problem with the list itself
 * (`ROOT_FIELDS_INVALID_ERROR_NAME`), or an exposed `_name` that is unsafe or clashes (`ROOT_FIELD_NAME_CONFLICT_ERROR_NAME`).
 */
const refuseRootField = (
	catalogue: string | undefined,
	name: string,
	reason: string,
	errorName: string,
): never => {
	const where = catalogue ? ` in catalogue ${catalogue}` : '';

	throw Object.assign(new Error(`Root field "${name}"${where} is refused: ${reason}.`), { name: errorName });
};

/** Names the catalogue in a refusal, reading the same with a label or without one. */
const subjectOf = (catalogue?: string) => (catalogue ? `Catalogue ${catalogue}` : 'This catalogue');

/** Whether a value is an array of field names, the only shape `rootFields` accepts. */
const isListOfNames = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((name) => typeof name === 'string');

/**
 * Throws when `nestingPrefix` and `rootFields` are not both set, or both left out. The two travel together: a prefix
 * with no list would expose nothing by the rule, and a list with no prefix has no envelope to be beside.
 */
const assertRootFieldsPaired = ({
	catalogue,
	nestingPrefix,
	rootFields,
}: {
	catalogue?: string;
	nestingPrefix?: string;
	rootFields?: unknown;
}) => {
	const subject = subjectOf(catalogue);

	if (rootFields !== undefined && !isListOfNames(rootFields)) {
		throw Object.assign(
			new Error(`${subject} sets rootFields, but rootFields must be an array of field names, such as ["systemId"].`),
			{ name: ROOT_FIELDS_INVALID_ERROR_NAME },
		);
	}

	if (!!nestingPrefix === (rootFields !== undefined)) {
		return;
	}

	const present = nestingPrefix ? 'nestingPrefix' : 'rootFields';
	const missing = nestingPrefix ? 'rootFields' : 'nestingPrefix';

	throw Object.assign(
		new Error(
			`${subject} sets ${present} without ${missing}. nestingPrefix and rootFields must be set together: ` +
				'list the root fields to expose, or leave out both.',
		),
		{ name: ROOT_FIELDS_INVALID_ERROR_NAME },
	);
};

/**
 * Resolves a catalogue's root fields: top-level mapping properties beside an envelope. Only the names listed in
 * `rootFields` are exposed, as `_name`, beside the envelope's own fields.
 *
 * Startup refuses with `RootFieldsInvalidError` (code `root_fields_invalid`) when the list itself is wrong: a listed
 * name is the envelope key, a duplicate, or not a top-level property beside the envelope. It refuses with
 * `RootFieldNameConflictError` (code `root_field_name_conflict`) when an exposed `_name` is unsafe or clashes: a listed
 * name starts with a digit or `_` or would expose an engine metadata name, or any top-level field, listed or not, would
 * expose a `_name` already held by an envelope field or another root field.
 *
 * `nestingPrefix` and `rootFields` must be set together (see `assertRootFieldsPaired`). Without a prefix, there are no
 * root fields and the mapping is returned unchanged.
 *
 * @param mapping - The raw index mapping properties, with the envelope still in place.
 * @param nestingPrefix - The dotted path, if any, that the mapping's real fields are nested under.
 * @returns The names exposed as `_name` (`rootFieldNames`), the top-level names left unexposed
 *   (`unlistedRootFieldNames`), and the fields to build the schema from (`fields`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export const resolveRootFields = (mapping: any, nestingPrefix?: string, options: RootFieldOptions = {}) => {
	const { catalogue, rootFields } = options;

	assertRootFieldsPaired({ catalogue, nestingPrefix, rootFields });

	if (!mapping || !nestingPrefix || rootFields === undefined) {
		return { rootFieldNames: [] as string[], unlistedRootFieldNames: [] as string[], fields: mapping };
	}

	const envelope = unwrapMapping(mapping, nestingPrefix);
	const envelopeKey = nestingPrefix.split('.')[0] ?? nestingPrefix;
	const topLevelNames = Object.keys(mapping).filter((name) => name !== envelopeKey);
	const listed = new Set(rootFields);

	// A listed name must be a real top-level field, not the envelope key, and not repeated.
	rootFields.reduce((seen, name) => {
		const reason =
			name === envelopeKey
				? `"${name}" is the envelope key itself`
				: seen.has(name)
					? `"${name}" is a duplicate entry in rootFields`
					: !Object.hasOwn(mapping, name)
						? `"${name}" is not a top-level property beside the envelope`
						: undefined;

		if (reason) {
			refuseRootField(catalogue, name, reason, ROOT_FIELDS_INVALID_ERROR_NAME);
		}

		return new Set([...seen, name]);
	}, new Set<string>());

	// Every top-level field's `_name` must be free, listed or not. Listed fields also pass the name-form checks.
	topLevelNames.reduce(
		(taken, name) => {
			const reason = listed.has(name) ? listedRootFieldRefusal(name, taken) : rootFieldClashRefusal(name, taken);

			if (reason) {
				refuseRootField(catalogue, name, reason, ROOT_FIELD_NAME_CONFLICT_ERROR_NAME);
			}

			return new Set([...taken, graphqlNameOf(`_${name}`)]);
		},
		new Set(Object.keys(envelope).map(graphqlNameOf)),
	);

	return {
		rootFieldNames: [...rootFields],
		unlistedRootFieldNames: topLevelNames.filter((name) => !listed.has(name)),
		fields: {
			...envelope,
			...Object.fromEntries(rootFields.map((name) => [`_${name}`, withoutCopyTo(mapping[name])])),
		},
	};
};

/**
 * Removes the reserved `id` field from a mapping, since every GraphQL node already has an `id` holding the engine's own
 * `_id`, and the mapping's `id` cannot be exposed beside it. Mutates and returns the mapping.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const dropReservedId = (mapping: any, enableDebug?: boolean) => {
	if (mapping && Object.hasOwn(mapping, 'id')) {
		// FIXME: Figure out a solution to map this to something else rather than dropping it
		enableDebug && console.debug('    DEBUG: Detected reserved field "id" in mapping, dropping it from GraphQL...');
		delete mapping.id;
	}
	return mapping;
};

/**
 * Fetches the ES index mapping, unwraps it from beneath an optional `nestingPrefix`, and strips the reserved "id" field.
 * This is the main entry point for any code that needs an index mapping: it owns the ES I/O and the GraphQL-specific
 * pre-processing steps. It returns no root fields, unlike `getIndexMappingWithRootFields`.
 *
 * TODO: Return type definition once SearchClient response types are merged
 */
export const getIndexMapping = async ({
	enableDebug,
	nestingPrefix,
	searchClient,
	esIndex,
}: {
	enableDebug?: boolean;
	nestingPrefix?: string;
	searchClient: SearchClient;
	esIndex: string;
}) => {
	if (searchClient && esIndex) {
		const { mapping: mappingFromIndex } = await fetchMapping({
			searchClient,
			esIndex,
		});

		const mapping = unwrapMapping(mappingFromIndex, nestingPrefix);

		return dropReservedId(mapping, enableDebug);
	}

	throw new Error(`  Could not get ES mappings for ${esIndex}`);
};

/**
 * Fetches the ES index mapping, resolves its root fields (see `resolveRootFields`), unwraps it from beneath an
 * optional `nestingPrefix`, and drops the reserved "id" field. Used by the router, which exposes the listed root fields.
 *
 * @returns The fields to build the schema from, the names exposed as `_name` (`rootFieldNames`), and the top-level
 *   names not exposed (`unlistedRootFieldNames`).
 */
export const getIndexMappingWithRootFields = async ({
	catalogue,
	enableDebug,
	nestingPrefix,
	rootFields,
	searchClient,
	esIndex,
}: {
	catalogue?: string;
	enableDebug?: boolean;
	nestingPrefix?: string;
	rootFields?: readonly string[];
	searchClient: SearchClient;
	esIndex: string;
}) => {
	if (searchClient && esIndex) {
		const { mapping: mappingFromIndex } = await fetchMapping({
			searchClient,
			esIndex,
		});

		const resolved = resolveRootFields(mappingFromIndex, nestingPrefix, {
			catalogue: catalogue ?? esIndex,
			rootFields,
		});

		return {
			mapping: dropReservedId(resolved.fields, enableDebug),
			rootFieldNames: resolved.rootFieldNames,
			unlistedRootFieldNames: resolved.unlistedRootFieldNames,
		};
	}

	throw new Error(`  Could not get ES mappings for ${esIndex}`);
};
