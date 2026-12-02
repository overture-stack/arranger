import { buildSearchClient, type SearchClient } from '@overture-stack/arranger-graphql-router';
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
			const client = await (esClient
				? Promise.resolve(esClient)
				: buildSearchClient({
						client: configs[configRootProperties.SEARCH_ENGINE],
						node: configs[configRootProperties.ES_HOST],
						password: configs[configRequiredProperties.ES_PASS],
						username: configs[configRequiredProperties.ES_USER],
					}).catch(() => undefined));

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
