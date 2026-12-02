import fs from 'fs';
import path from 'path';

import { logEvent } from '@overture-stack/arranger-graphql-router/utils';

import { CATALOGUE_FILE_REFUSAL } from './catalogueFileSchema.js';
import { resolveCatalogueId } from './catalogueId.js';
import { resolveConfigsLocation } from './configsLocation.js';
import aggregateConfigsFromEnv from './fromEnv/index.js';
import getConfigFromFiles, { AUTH_PLACEMENT_REFUSAL } from './fromFiles/fileHandlers.js';
import { type LegacyNetworkEnv, resolveLegacyNetwork } from './legacyNetwork.js';
import type { AllServerConfigs, CataloguesMap, UsherRegistrations } from './types/index.js';

/** An entry's kind as its symbolic links resolve, so a linked file or folder is classified by its target. */
type ResolvedEntry = { isDirectory: boolean; isFile: boolean; name: string };

/** The warning for an entry of the configs folder that was skipped because it could not be read. */
export type UnreadableEntryReport = {
	details: { code?: string; entry: string; reason: 'unreadable' };
	message: string;
};

/** Says what a single error code means for the entry, in plain terms, or what the error message says when it has no code. */
const unreadableReason = ({ code, message }: { code?: string; message: string }): string => {
	if (code === 'ENOENT') {
		return 'it no longer exists, or is a link to something that does not exist';
	}

	if (code === 'EACCES' || code === 'EPERM') {
		return 'the server has no permission to reach it';
	}

	if (code) {
		return `it could not be reached (${code})`;
	}

	return `it could not be reached: ${message.replace(/\.$/, '')}`;
};

/**
 * Reports an entry of the configs folder that could not be read, from the error it failed with. The code is
 * carried in the details only when the error has one.
 */
export const describeUnreadableEntry = (
	name: string,
	error: { code?: string; message: string },
): UnreadableEntryReport => ({
	details: { ...(error.code ? { code: error.code } : {}), entry: name, reason: 'unreadable' },
	message: `Skipped "${name}" in the configs folder: ${unreadableReason(error)}.`,
});

/**
 * Resolves one entry of the configs folder by following its symbolic links. Returns undefined, with a warning,
 * for an entry that cannot be read or is a dot-prefixed folder, which can never be a catalogue.
 */
const resolveEntry = async (folderPath: string, name: string): Promise<ResolvedEntry | undefined> => {
	const stats = await fs.promises.stat(path.join(folderPath, name)).then(
		(found) => found,
		(error: NodeJS.ErrnoException) => {
			const { details, message } = describeUnreadableEntry(name, error);
			logEvent('warn', 'configs.entry_skipped', { ...details, message });
			return undefined;
		},
	);

	if (!stats) {
		return undefined;
	}

	if (stats.isDirectory() && name.startsWith('.')) {
		logEvent('warn', 'configs.entry_skipped', {
			entry: name,
			message: `Skipped "${name}" in the configs folder: a catalogue folder's name cannot start with a dot.`,
			reason: 'dot_prefixed_folder',
		});
		return undefined;
	}

	return { isDirectory: stats.isDirectory(), isFile: stats.isFile(), name };
};

/**
 * Lists the entries of a folder, resolving symbolic links. Entries prefixed with two dots are the Kubernetes
 * volume's own bookkeeping on every ConfigMap mount, so they are dropped silently.
 */
const readResolvedEntries = async (folderPath: string): Promise<ResolvedEntry[]> => {
	const entries = await fs.promises.readdir(folderPath, { withFileTypes: true });
	const resolved = await Promise.all(
		entries.filter((entry) => !entry.name.startsWith('..')).map((entry) => resolveEntry(folderPath, entry.name)),
	);

	return resolved.filter((entry): entry is ResolvedEntry => entry !== undefined);
};

/** The errors that refuse startup rather than skip the catalogue they come from. */
const startupRefusalNames: readonly string[] = [AUTH_PLACEMENT_REFUSAL, CATALOGUE_FILE_REFUSAL];

const buildCataloguesFromFolder = async ({
	catalogueConfigsPath,
	configsFromEnv: { catalogs, enableDebug },
	currentDirectory,
}: {
	catalogueConfigsPath: string;
	configsFromEnv: AllServerConfigs;
	currentDirectory: string;
}): Promise<{ catalogues: CataloguesMap; usherRegistrations: UsherRegistrations }> => {
	const usedIds = new Set<string>();
	const usherRegistrations: UsherRegistrations = {};
	const resolvedBase = path.resolve(currentDirectory, catalogueConfigsPath);
	const entries = await readResolvedEntries(resolvedBase);
	const hasJsonFiles = (entries: ResolvedEntry[]) => entries.some((e) => e.isFile && e.name.endsWith('.json'));
	const getSubdirectories = (entries: ResolvedEntry[]) => entries.filter((e) => e.isDirectory);

	if (hasJsonFiles(entries)) {
		const [configsPath, aggregatedConfigs, usherRegistration] = await getConfigFromFiles({
			// FIXME: TypeScript doesn't believe this won't be undefined.
			baseConfig: catalogs.fromEnv || {},
			catalogueConfigsPath,
			enableDebug,
			currentDirectory,
		});

		const catalogueId = resolveCatalogueId({
			aggregatedConfigs,
			configsPath,
			usedIds,
		});
		console.log(`    Registered catalogue "${catalogueId}"`);

		return {
			catalogues: { [catalogueId]: aggregatedConfigs },
			usherRegistrations: usherRegistration === undefined ? {} : { [catalogueId]: usherRegistration },
		};
	}

	const subdirectories = getSubdirectories(entries);
	const cataloguesMap: CataloguesMap = {};

	if (subdirectories.length === 0) {
		console.log('No JSON files or subdirectories found. Using env defaults.');
		return { catalogues: {}, usherRegistrations };
	}

	console.log(`  - Found ${subdirectories.length} catalogue directories in '${catalogueConfigsPath}'`);

	for (const dir of subdirectories) {
		const subPath = path.join(catalogueConfigsPath, dir.name);
		console.log(`  - Loading catalogue from '${subPath}'...`);

		try {
			const [configsPath, aggregatedConfigs, usherRegistration] = await getConfigFromFiles({
				// FIXME: TypeScript doesn't believe this won't be undefined.
				baseConfig: catalogs.fromEnv || {}, // FIXME why is this necessary?
				catalogueConfigsPath: subPath,
				enableDebug,
				currentDirectory,
			});

			const catalogueId = resolveCatalogueId({
				aggregatedConfigs,
				configsPath,
				usedIds,
			});

			cataloguesMap[catalogueId] = aggregatedConfigs;
			if (usherRegistration !== undefined) {
				usherRegistrations[catalogueId] = usherRegistration;
			}
			console.log(`    Registered catalogue "${catalogueId}"`);
		} catch (err) {
			// A refusal of where a registration is written, or of a configuration value's type, stops startup,
			// rather than skipping the catalogue.
			if (startupRefusalNames.includes((err as Error).name)) {
				throw err;
			}

			console.log(`  Error loading catalogue from ${dir.name}:`, (err as Error).message);
		}
	}

	if (Object.keys(cataloguesMap).length === 0) {
		console.log('No catalogues loaded from subdirectories. Preserving env defaults.');
		const catalogueId = resolveCatalogueId({
			aggregatedConfigs: catalogs.fromEnv || {},
			configsPath: resolvedBase,
			usedIds,
		});

		return {
			catalogues: { [catalogueId]: catalogs.fromEnv || {} },
			usherRegistrations,
		};
	}

	return { catalogues: cataloguesMap, usherRegistrations };
};

/** Reads each catalogue's 3.0 network configuration as 3.1's, warning about each one that sets it. */
const resolveLegacyNetworks = (catalogs: CataloguesMap, legacy: LegacyNetworkEnv): CataloguesMap =>
	Object.fromEntries(
		Object.entries(catalogs).map(([catalogueId, catalogue]) => {
			const { catalogue: resolved, notices } = resolveLegacyNetwork({ catalogue, catalogueId, legacy });
			notices.forEach(({ code, message }) => process.emitWarning(message, { code, type: 'DeprecationWarning' }));

			return [catalogueId, resolved];
		}),
	);

const loadAllConfigs = async ({ currentDirectory = '', ...externalConfigs }): Promise<AllServerConfigs> => {
	console.log('Gathering configuration data:');

	// TODO: validate external configs to prevent undesired items, warn deprecations, etc.
	const { catalogueConfigsPath, legacyNetwork, ...configsFromEnv } = aggregateConfigsFromEnv(externalConfigs);
	const location = resolveConfigsLocation({
		catalogueConfigsPath,
		currentDirectory,
		exists: (candidate) => fs.existsSync(candidate),
	});
	if (location.notice) {
		process.emitWarning(location.notice.message, { code: location.notice.code, type: 'DeprecationWarning' });
	}

	try {
		// TODO: this function should do all the multicatalogue config parsing
		const { catalogues: catalogueConfigs, usherRegistrations } = await buildCataloguesFromFolder({
			catalogueConfigsPath,
			configsFromEnv,
			currentDirectory: location.currentDirectory,
		});

		const aggregatedConfigs = {
			...configsFromEnv,
			catalogs: resolveLegacyNetworks(catalogueConfigs, legacyNetwork),
			catalogueSource: 'folder' as const,
			usherRegistrations,
		};

		// TODO: some form of config validation and logging for it
		// aggregatedConfigs.enableDebug &&
		// 	console.log('\n\nDebugging aggregatedConfigs in configs/index:', aggregatedConfigs, '\n');

		return aggregatedConfigs;
	} catch (err) {
		const isMissingConfigsDirectory = (err as NodeJS.ErrnoException)?.code === 'ENOENT';

		if (!isMissingConfigsDirectory) {
			// A configs directory was found but couldn't be used (e.g. malformed JSON in
			// single-catalogue mode, which has no sibling catalogue to isolate the failure from).
			// Fail loudly rather than silently starting on env-only defaults.
			throw err;
		}

		configsFromEnv.enableDebug && console.log(`\n  DEBUG: ${err}\n`);
		console.log('  - No catalogue config directory found. Defaulting to config values from the environment...');
		return {
			...configsFromEnv,
			catalogs: resolveLegacyNetworks(configsFromEnv.catalogs, legacyNetwork),
			catalogueSource: 'environment',
			usherRegistrations: {},
		};
	}
};

export default loadAllConfigs;
