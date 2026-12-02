import { logEvent } from '@overture-stack/arranger-graphql-router/utils';
import { merge } from 'lodash-es';

import type { LegacyNetworkEnv } from '#configs/legacyNetwork.js';
import type { AllServerConfigs, ExternalConfigs } from '#configs/types/index.js';

import { refuseRetiredAccessVariables } from './accessEnforcement.js';
import { refuseIncompleteProtectedSearchAccount } from './protectedSearchAccount.js';
import configsFromLocalEnv from './localEnvs.js';

/**
 * Overlays the host's programmatic options on the environment's configuration, refusing startup before any catalogue
 * loads when a variable that once decided access enforcement is still set. The host's `filters` is every catalogue's
 * server-side filter; where it gives none, each catalogue's router applies its own default. Whether a catalogue is
 * enforced is decided once its `auth.json` is read (see `catalogueAccessOf`).
 *
 * @param externalConfigs the host's programmatic options.
 * @throws {Error} when ENABLE_ACCESS_CONTROL or ENABLE_ACCESS_ENFORCEMENT is set, or when only one of
 *   SEARCH_ENGINE_PROTECTED_USER and SEARCH_ENGINE_PROTECTED_PASSWORD is.
 */
const configsAggregator = (
	externalConfigs: ExternalConfigs = {},
): AllServerConfigs & { catalogueConfigsPath: string; legacyNetwork: LegacyNetworkEnv } => {
	const {
		allowedCorsOrigins,
		catalogueConfigsPath,
		disableDownloads,
		disableFilters,
		disableGraphQLIntrospection,
		disablePlayground,
		enableAdmin,
		enableDebug,
		enableGraphQLBatching,
		enableLogs,
		enableSets,
		filters,
		getRequester,
		pingMs,
		pingPath,
		readyPath,
		serverPort,
		setsIndex,
	} = externalConfigs;

	const { retiredAccessEnforcementVariables, ...envConfigs } = configsFromLocalEnv;

	refuseRetiredAccessVariables(retiredAccessEnforcementVariables);
	refuseIncompleteProtectedSearchAccount(envConfigs.protectedSearchAccount);

	logEvent('info', 'server_side_filter.image_source', {
		message: `server-side filter source: ${filters === undefined ? 'none' : 'the embedding application'}`,
	});

	// lodash merge skips missing externalConfigs values, falling back to the localEnvs default.
	// and first empty {} prevents mutating the configsFromLocalEnv module singleton.
	const aggregatedEnvConfigs = merge({}, envConfigs, {
		allowedCorsOrigins,
		catalogueConfigsPath,
		catalogs: {
			fromEnv: {
				disableDownloads,
				disableFilters,
				disableGraphQLIntrospection,
				disablePlayground,
				enableAdmin,
				enableGraphQLBatching,
				enableSets,
				...(getRequester && { getRequester }),
				...(filters !== undefined && { getServerSideFilter: filters }),
				sets: {
					index: setsIndex,
				},
			},
		},
		enableDebug,
		enableLogs,
		health: {
			pingMs,
			pingPath,
			readyPath,
		},
		serverPort,
	});

	return aggregatedEnvConfigs;
};

export default configsAggregator;
