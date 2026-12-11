import {
	type ArrangerBaseContext,
	type GetRequesterFn,
	type GetSetProvenanceFn,
	type SearchClient,
} from '@overture-stack/arranger-graphql-router';
import {
	type configArrangerNetworkProperties,
	type AllFeatureFlagConfigs,
	type ConfigsObject as ArrangerConfigs,
	type configRootProperties,
	type GetServerSideFilterFn,
	type NetworkConfig,
	type RemoteNodeConfig,
	type RuntimeFeatureFlagConfigs,
	type SearchEngineType,
} from '@overture-stack/arranger-types/configs';
import type { BridgeCore, BridgeLogger } from '@overture-stack/usher-bridge--express';

import type { ProtectedSearchAccount } from '#configs/fromEnv/protectedSearchAccount.js';

import {
	type serverNetworkConfigExtendedProperties,
	type serverNetworkRemoteRequestCustomizationConfigProperties,
	type serverConfigProperties,
} from './constants.js';

/**
 * One catalogue's configuration, as its GraphQL router is built from it, with who made a request where the host or
 * the Usher adapter names it, for saved sets under a filter callback, and what each saved set records of its
 * provenance where the adapter names it.
 */
export type CatalogueConfigs = Partial<ArrangerConfigs<ArrangerBaseContext>> & {
	getRequester?: GetRequesterFn<ArrangerBaseContext>;
	provenance?: GetSetProvenanceFn;
};

export type CataloguesMap = Record<string, CatalogueConfigs>;

export type HealthConfigs = {
	[serverConfigProperties.PING_MS]: number;
	[serverConfigProperties.PING_PATH]: string;
	[serverConfigProperties.READY_PATH]: string;
};

export type BaseServerConfigs = {
	[serverConfigProperties.ALLOWED_CORS_ORIGINS]?: string[];
	[serverConfigProperties.SERVER_PORT]: number;
} & RuntimeFeatureFlagConfigs;

/**
 * Properties to customzie remote requests by adding additional properties:
 * - headers: pass headers from in the incoming query to requests to the remote node
 */
export type ExternalNetworkRequestsCustomizationConfig = Partial<{
	[serverNetworkRemoteRequestCustomizationConfigProperties.HEADERS]: string[];
}>;

/**
 * Extend the Remote Node Config to allow config files to specify customizations for individual nodes:
 * - requests: Remote request customization properties. properties included here will overwrite the properties
 *             set at the network config level for this individual node. Leave properties undefined to use the
 *             shared network config.
 *
 */
export type ExternalRemoteNodeConfig = Partial<{
	requests: ExternalNetworkRequestsCustomizationConfig;
}> &
	RemoteNodeConfig;

/**
 * Extend the NetworkConfig to allow config files to specify additional properties:
 * - remoteRequests: customize all remote requests. applies to all remote nodes.
 * - remoteNodes: uses the ExtendedRemoteNodeConfig which has additional properties for customizing individual nodes
 */
export type ExternalNetworkConfig = Partial<{
	[serverNetworkConfigExtendedProperties.REMOTE_REQUESTS]?: ExternalNetworkRequestsCustomizationConfig;
	[configArrangerNetworkProperties.REMOTE_NODES]: ExternalRemoteNodeConfig[];
}> &
	NetworkConfig<ArrangerBaseContext>;

/**
 * The Usher Bridge a host hands the image, with the logger it writes to, in place of one built from the
 * environment. Read only while ENABLE_ACCESS_ENFORCEMENT is true.
 */
export type UsherSeam = Readonly<{ bridge: BridgeCore; logger: BridgeLogger }>;

/** Each catalogue's registration with Usher's Bridge, as its `auth.json` holds it, by catalogue id. */
export type UsherRegistrations = Record<string, unknown>;

export type ExternalConfigs = Partial<
	{
		[serverConfigProperties.CONFIGS_PATH]: string;
		currentDirectory: string;
		esClient: SearchClient;
		filters: GetServerSideFilterFn<any>;
		/** Who made a request, for saved sets under the host's own `filters`: see the GraphQL router's `getRequester`. */
		getRequester: GetRequesterFn<any>;
		/** The search client an enforced catalogue's indices are read with, in place of `esClient`, where a host builds its own. */
		protectedSearchClient: SearchClient;
		searchEngine: SearchEngineType;
		setsIndex: string;
		[configRootProperties.NETWORK_AGGREGATION]: ExternalNetworkConfig;
		usher: UsherSeam;
	} & BaseServerConfigs &
		AllFeatureFlagConfigs &
		HealthConfigs
>;

export type AllServerConfigs = {
	catalogs: CataloguesMap;
	/** Where the catalogues were configured: a configs folder, or the environment alone when none was found. */
	catalogueSource?: 'environment' | 'folder';
	health: HealthConfigs;
	/** The search engine account an enforced catalogue's indices are read with, where the environment sets one. */
	protectedSearchAccount?: ProtectedSearchAccount;
	/** Whether the environment sets any of Usher's settings, which make access possible for a catalogue with an `auth.json`. */
	usherSettingsPresent: boolean;
	/** Each catalogue's `auth.json`, for those holding one. */
	usherRegistrations?: UsherRegistrations;
} & BaseServerConfigs;
