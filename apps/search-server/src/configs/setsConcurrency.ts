import { logEvent } from '@overture-stack/arranger-graphql-router/utils';
import { configRootProperties, setsDefaults, setsProperties } from '@overture-stack/arranger-types/configs/constants';

import type { CataloguesMap } from '#configs/types/index.js';

/** The event a refused saved-set cap is logged under, beside the other configuration refusals. */
const CONFIGS_REFUSAL_EVENT = 'configs.startup_refused';

/**
 * A catalogue's cap on concurrent saved-set searches per request, from `sets.maxConcurrentSearches`.
 *
 * @param catalogueId the catalogue, named in the refusal.
 * @param configs its configuration.
 * @returns the configured cap, or 5 where none is configured.
 * @throws {Error} naming the catalogue and `sets.maxConcurrentSearches` when the cap is not a positive integer.
 */
export const maxConcurrentSearchesOf = (catalogueId: string, configs: CataloguesMap[string]): number => {
	const configured = configs[configRootProperties.SETS]?.[setsProperties.MAX_CONCURRENT_SEARCHES];

	if (configured === undefined) {
		return setsDefaults.MAX_CONCURRENT_SEARCHES;
	}

	if (typeof configured !== 'number' || !Number.isInteger(configured) || configured < 1) {
		const message = `Catalogue "${catalogueId}": sets.${setsProperties.MAX_CONCURRENT_SEARCHES} must be a positive integer. Set it to a whole number of 1 or more, or leave it out for ${setsDefaults.MAX_CONCURRENT_SEARCHES}.`;

		logEvent('error', CONFIGS_REFUSAL_EVENT, {
			catalogue: catalogueId,
			key: `sets.${setsProperties.MAX_CONCURRENT_SEARCHES}`,
			message,
		});

		throw new Error(message);
	}

	return configured;
};

/**
 * Refuses startup when any catalogue's `sets.maxConcurrentSearches` is not a positive integer.
 *
 * @param catalogs every catalogue's configuration, by catalogue id.
 * @throws {Error} naming the first catalogue whose cap is not a positive integer.
 */
export const refuseMalformedSetsCaps = (catalogs: CataloguesMap): void => {
	Object.entries(catalogs).forEach(([catalogueId, configs]) => maxConcurrentSearchesOf(catalogueId, configs));
};
