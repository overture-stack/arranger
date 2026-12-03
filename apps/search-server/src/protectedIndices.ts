import {
	ACCESS_ENFORCEMENT_REFUSED_ERROR_NAME,
	buildSearchClient,
	type IndexProbe,
	type SearchClient,
} from '@overture-stack/arranger-graphql-router';
import { logEvent } from '@overture-stack/arranger-graphql-router/utils';
import {
	configFeatureFlagProperties,
	configRequiredProperties,
	configRootProperties,
	setsProperties,
} from '@overture-stack/arranger-types/configs/constants';

import { startupRefusal } from '#configs/fromEnv/accessEnforcement.js';
import type { ProtectedSearchAccount } from '#configs/fromEnv/protectedSearchAccount.js';
import type { CataloguesMap } from '#configs/types/index.js';
import {
	type MarkedCatalogueAccess,
	type UsherMarkerOutcome,
	type UsherMarkerRule,
	usherMarkerOf,
	usherMarkerVerdictOf,
} from '#usherMarker.js';

/**
 * The indices a catalogue's saved sets may be kept in, with saved sets enabled: its own `sets.index` where configured,
 * otherwise the legacy shared index where one is named, beside the default `arranger-sets-<catalogue id>`, since which
 * of those two the router resolves depends on whether the shared index exists. Empty with saved sets off.
 *
 * @param catalogueId the catalogue.
 * @param configs its configuration.
 */
export const setsIndicesOf = (catalogueId: string, configs: CataloguesMap[string]): string[] => {
	if (configs[configFeatureFlagProperties.ENABLE_SETS] !== true) {
		return [];
	}

	const configured = configs.sets?.[setsProperties.INDEX];
	const legacyShared = configs.sets?.[setsProperties.LEGACY_SHARED_INDEX];

	return configured ? [configured] : [...(legacyShared ? [legacyShared] : []), `arranger-sets-${catalogueId}`];
};

/**
 * Refuses startup when an enforced catalogue's saved-sets index may also be a catalogue's that is not enforced. That
 * catalogue reads it with ES_USER, so the index could not be kept behind the protected account, while it holds record
 * ids and filters from protected data. Logged as `access_enforcement.startup_refused`.
 *
 * @param details every catalogue, and those enforced.
 * @throws {Error} naming each shared index and the catalogues sharing it.
 */
export const refuseSetsIndexSharedAcrossEnforcement = ({
	catalogs,
	enforced,
}: {
	catalogs: CataloguesMap;
	enforced: readonly string[];
}): void => {
	const indicesOf = (catalogueIds: string[]) =>
		catalogueIds.flatMap((catalogueId) =>
			setsIndicesOf(catalogueId, catalogs[catalogueId] as CataloguesMap[string]).map((index) => ({
				catalogueId,
				index,
			})),
		);
	const catalogueIds = Object.keys(catalogs);
	const enforcedIndices = indicesOf(catalogueIds.filter((catalogueId) => enforced.includes(catalogueId)));
	const otherIndices = indicesOf(catalogueIds.filter((catalogueId) => !enforced.includes(catalogueId)));
	const shared = enforcedIndices.flatMap(({ catalogueId, index }) =>
		otherIndices
			.filter((other) => other.index === index)
			.map((other) => `"${index}", of catalogue "${catalogueId}" and of catalogue "${other.catalogueId}"`),
	);

	if (shared.length > 0) {
		throw startupRefusal(
			`An enforced catalogue's saved-sets index may also be one whose catalogue is not enforced: ${[...new Set(shared)].join('; ')}. That catalogue reads it with ES_USER, so it could not be protected, while it holds record ids and filters from protected data. Give each enforced catalogue a sets index of its own, with "sets": { "index": ... } in its base.json.`,
		);
	}
};

/**
 * Each enforced catalogue's configuration reading with the protected search account, where one is set, so its router,
 * building its own search client, reads its index and its saved-sets index with that account. Every other catalogue
 * keeps ES_USER. The password is handled as ES_PASS is.
 *
 * @param catalogs every catalogue the image serves.
 * @param enforced the enforced catalogues.
 * @param account the protected search account, as the environment sets it.
 */
export const withProtectedSearchAccount = (
	catalogs: CataloguesMap,
	enforced: readonly string[],
	account: ProtectedSearchAccount | undefined,
): CataloguesMap =>
	account?.kind === 'present'
		? Object.fromEntries(
				Object.entries(catalogs).map(([catalogueId, configs]) => [
					catalogueId,
					enforced.includes(catalogueId)
						? {
								...configs,
								[configRequiredProperties.ES_PASS]: account.password,
								[configRequiredProperties.ES_USER]: account.username,
							}
						: configs,
				]),
			)
		: catalogs;

/** The HTTP status a search client's rejection carries, as both supported clients hold it. */
const statusOf = (error: unknown): number | undefined => {
	const record = typeof error === 'object' && error !== null ? (error as Record<string, unknown>) : {};
	const meta =
		typeof record.meta === 'object' && record.meta !== null ? (record.meta as Record<string, unknown>) : {};
	const status = meta.statusCode ?? record.statusCode;

	return typeof status === 'number' ? status : undefined;
};

/** How one read with ES_USER of a protected index went. */
type ReadOutcome =
	| Readonly<{ kind: 'absent' | 'protected' | 'readable' }>
	| Readonly<{ kind: 'unchecked'; status: string }>;

const readOutcomeOf = (esClient: SearchClient, index: string): Promise<ReadOutcome> =>
	Promise.resolve()
		.then(() => esClient.search({ body: { query: { match_all: {} }, track_total_hits: false }, index, size: 0 }))
		.then(
			(): ReadOutcome => ({ kind: 'readable' }),
			(error: unknown): ReadOutcome => {
				const status = statusOf(error);

				return status === 401 || status === 403
					? { kind: 'protected' }
					: status === 404
						? { kind: 'absent' }
						: { kind: 'unchecked', status: status === undefined ? 'no answer' : String(status) };
			},
		);

/**
 * ES_USER's search client: the host's own where it gave one, otherwise one built from a catalogue's configuration as
 * read before any change to the protected account. Undefined where none can be built.
 */
const esUserClientOf = (configs: CataloguesMap[string], esClient?: SearchClient): Promise<SearchClient | undefined> =>
	esClient
		? Promise.resolve(esClient)
		: buildSearchClient({
				client: configs[configRootProperties.SEARCH_ENGINE],
				node: configs[configRootProperties.ES_HOST],
				password: configs[configRequiredProperties.ES_PASS],
				username: configs[configRequiredProperties.ES_USER],
			}).catch(() => undefined);

/**
 * Logs a catalogue's refusal under `access_enforcement.catalogue_refused`, naming the rule, and returns the error
 * failing that catalogue alone, which its public status reports as `access_enforcement_refused` without the detail.
 */
const catalogueRefusal = ({
	catalogueId,
	indexNames,
	reason,
	rule,
}: {
	catalogueId: string;
	indexNames: readonly string[];
	reason: string;
	rule: UsherMarkerRule;
}): Error => {
	logEvent('error', 'access_enforcement.catalogue_refused', {
		catalogue: catalogueId,
		indices: [...indexNames],
		message: reason,
		rule,
	});

	return Object.assign(new Error(reason), { name: ACCESS_ENFORCEMENT_REFUSED_ERROR_NAME });
};

/**
 * Reads a catalogue's `usher` value from its indices' mappings, as its router builds, and fails the catalogue where
 * the value and its configuration disagree (see `usherMarkerVerdictOf`). A `protected` catalogue enforced with the
 * protected account also has every index it may read refused to ES_USER: the indices its configured index covers, that
 * name itself, and its saved-sets indices. Only a `401` or `403` confirms that, so a read answered, an index missing,
 * or any other failure fails the catalogue, since a check that cannot confirm protection must not pass. An unset value
 * is warned of under `access_enforcement.usher_marker_unset` and changes nothing; a read of the mappings that fails is
 * logged under `access_enforcement.usher_marker_unread` and fails the catalogue. Never logs a credential.
 *
 * @param details the catalogue, how it is served, its configuration as read before any change to the protected
 *   account, the host's ES_USER client where it gave one, the probe its router handed its hook, whether the protected
 *   account is set, and where to record its `usher` value once read.
 * @throws {Error} failing the catalogue, on any refusal above.
 */
export const checkUsherMarker = async ({
	access,
	catalogueId,
	configs,
	esClient,
	onMarker,
	probe,
	protectedAccountSet,
}: {
	access: MarkedCatalogueAccess;
	catalogueId: string;
	configs: CataloguesMap[string];
	esClient?: SearchClient;
	onMarker: (outcome: UsherMarkerOutcome) => void;
	probe: Pick<IndexProbe, 'readMappingMeta'>;
	protectedAccountSet: boolean;
}): Promise<void> => {
	const metaByIndex = await probe.readMappingMeta().catch((error: unknown) => {
		logEvent('error', 'access_enforcement.usher_marker_unread', {
			catalogue: catalogueId,
			message: `Catalogue "${catalogueId}"'s "usher" value could not be read from its index's mapping, so the catalogue is not served: ${error instanceof Error ? error.message : String(error)}`,
		});
		throw error;
	});
	const reading = usherMarkerOf(metaByIndex);

	if (reading.kind === 'invalid') {
		onMarker('invalid');
		throw catalogueRefusal({
			catalogueId,
			indexNames: reading.indexNames,
			reason: `Catalogue "${catalogueId}" is not served: ${reading.reason}.`,
			rule: 'usher_marker_invalid',
		});
	}

	onMarker(reading.marker);

	if (reading.marker === 'unset') {
		logEvent('warn', 'access_enforcement.usher_marker_unset', {
			catalogue: catalogueId,
			indices: [...reading.indexNames],
			message: `Catalogue "${catalogueId}"'s index does not declare whether its content needs Usher's enforcement. Set "_meta": { "usher": "protected" } in its mapping if it does, or "_meta": { "usher": "unprotected" } if it does not.`,
		});
	}

	const verdict = usherMarkerVerdictOf({ access, catalogueId, marker: reading.marker, protectedAccountSet });

	if (verdict.kind === 'refuse') {
		throw catalogueRefusal({
			catalogueId,
			indexNames: reading.indexNames,
			reason: verdict.reason,
			rule: verdict.rule,
		});
	}

	if (verdict.kind === 'confirmProtection') {
		const indexNames = [
			...new Set([
				configs[configRootProperties.ES_INDEX],
				...reading.indexNames,
				...setsIndicesOf(catalogueId, configs),
			]),
		].filter((index): index is string => typeof index === 'string' && index !== '');
		const client = await esUserClientOf(configs, esClient);
		const outcomes = await Promise.all(
			indexNames.map(async (index) => ({
				index,
				outcome: client
					? await readOutcomeOf(client, index)
					: { kind: 'unchecked' as const, status: 'no search client' },
			})),
		);
		const readable = outcomes.filter(({ outcome }) => outcome.kind === 'readable').map(({ index }) => index);
		const setsIndices = setsIndicesOf(catalogueId, configs);
		// Narrowing ES_USER's role would also take a shared saved-sets index from the unenforced catalogues reading it.
		const ownSetsIndexFix = (indices: readonly string[]): string =>
			indices.some((index) => setsIndices.includes(index))
				? ' Where the index is one of its saved-sets indices, give the catalogue a saved-sets index of its own instead, with "sets": { "index": ... } in its base.json, since unenforced catalogues may read a shared one with ES_USER.'
				: '';
		const unconfirmed = outcomes
			.filter(({ outcome }) => outcome.kind === 'absent' || outcome.kind === 'unchecked')
			.map(({ index }) => index);

		if (readable.length > 0) {
			throw catalogueRefusal({
				catalogueId,
				indexNames: readable,
				reason: `Catalogue "${catalogueId}"'s index declares "usher": "protected", and ${readable.map((index) => `"${index}"`).join(', ')} can be read with ES_USER. Narrow ES_USER's role so it reaches none of the catalogue's indices, its saved-sets index included.${ownSetsIndexFix(readable)}`,
				rule: 'marked_protected_readable_with_es_user',
			});
		}

		if (unconfirmed.length > 0) {
			throw catalogueRefusal({
				catalogueId,
				indexNames: unconfirmed,
				reason: `Catalogue "${catalogueId}"'s index declares "usher": "protected", and the search engine did not refuse ES_USER a read of ${unconfirmed.map((index) => `"${index}"`).join(', ')}, which confirms protection only with a 401 or 403. Narrow ES_USER's role so it reaches none of the catalogue's index names, whether or not an index exists under them yet, and check that the engine refuses forbidden indices rather than leaving them out of the answer.${ownSetsIndexFix(unconfirmed)}`,
				rule: 'marked_protected_unconfirmed',
			});
		}
	}
};

/**
 * Checks, once at startup, that each enforced catalogue's index and saved-sets index are protected at the search
 * engine: one read of each with ES_USER. A read answered is warned of as `access_enforcement.index_unprotected`, which
 * is always so where the protected search account is unset. A read refused with `401` or `403` passes silently. An
 * index that does not exist is logged at info as `access_enforcement.index_protection_unchecked`, since a saved-sets
 * candidate the router does not use always answers `404`, and any other failure is warned of under the same event, so
 * a check that could not run never reads as passed. Never refuses startup, and never logs a credential.
 *
 * @param details every catalogue as configured, before any reads with the protected account, the enforced ones, the
 *   protected search account, and the host's own ES_USER client where it gave one.
 */
export const checkIndexProtection = async ({
	account,
	catalogs,
	enforced,
	esClient,
}: {
	account: ProtectedSearchAccount | undefined;
	catalogs: CataloguesMap;
	enforced: readonly string[];
	esClient?: SearchClient;
}): Promise<void> => {
	const accountUnset = account?.kind !== 'present';

	await Promise.all(
		enforced.map(async (catalogueId) => {
			const configs = catalogs[catalogueId] as CataloguesMap[string];
			const indices = [configs[configRootProperties.ES_INDEX], ...setsIndicesOf(catalogueId, configs)].filter(
				(index): index is string => typeof index === 'string' && index !== '',
			);
			const client = await esUserClientOf(configs, esClient);

			await Promise.all(
				indices.map(async (index) => {
					const outcome: ReadOutcome = client
						? await readOutcomeOf(client, index)
						: { kind: 'unchecked', status: 'no search client' };

					if (outcome.kind === 'readable') {
						logEvent('warn', 'access_enforcement.index_unprotected', {
							catalogue: catalogueId,
							index,
							message: `Catalogue "${catalogueId}" is enforced, and its index "${index}" can be read with ES_USER, so it is not protected at the search engine: whoever holds ES_USER's credentials reads it whatever Usher grants.${accountUnset ? ' SEARCH_ENGINE_PROTECTED_USER is unset, so the catalogue is read with ES_USER.' : ''}`,
						});
					}

					// A saved-sets candidate the router does not use always answers 404, so a missing index is logged at
					// info: it leaves a trace for whoever looks, without a warning on every start.
					if (outcome.kind === 'absent') {
						logEvent('info', 'access_enforcement.index_protection_unchecked', {
							catalogue: catalogueId,
							index,
							message: `Catalogue "${catalogueId}"'s index "${index}" does not exist, so whether it is protected at the search engine was not checked.`,
							status: '404',
						});
					}

					if (outcome.kind === 'unchecked') {
						logEvent('warn', 'access_enforcement.index_protection_unchecked', {
							catalogue: catalogueId,
							index,
							message: `Whether catalogue "${catalogueId}"'s index "${index}" is protected at the search engine could not be checked: a read with ES_USER failed with ${outcome.status}.`,
							status: outcome.status,
						});
					}
				}),
			);
		}),
	);
};
