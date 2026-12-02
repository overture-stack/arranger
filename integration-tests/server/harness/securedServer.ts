import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { createFakeBridge, type FakeBridgeTable } from '../../../modules/usher-adapter/src/testing/createFakeBridge.js';
import { createRecordingLogger, RECORDS_REGISTRATION, ROWS } from '../../../modules/usher-adapter/src/testing/index.js';

import { SECURED_INDICES } from './securedEngine.js';

/** The catalogue whose index only the protected account may read, keyed as the fake Bridge's results key it. */
export const ENFORCED_CATALOGUE = 'records';

/** The catalogue ES_USER reads. */
export const OPEN_CATALOGUE = 'open';

/** The principal granted every record of the enforced catalogue but x1, whose resource no registration names. */
export const GRANTED_PRINCIPAL = 'everyGrant';

/** What the fake Bridge answers: the granted principal's results, and a denial for anyone anonymous. */
const TABLE: FakeBridgeTable = {
	anonymous: { [ENFORCED_CATALOGUE]: { kind: 'deny', reason: 'no-grants' } },
	principals: {
		[GRANTED_PRINCIPAL]: {
			results: { [ENFORCED_CATALOGUE]: ROWS.everyGrant.result },
			subject: `subject-${GRANTED_PRINCIPAL}`,
		},
	},
};

/** A catalogue's base.json, reading `index` and keeping saved sets in `setsIndex`. */
const baseFor = (catalogueId: string, index: string, setsIndex: string, extra: Record<string, unknown> = {}) => ({
	catalogId: catalogueId,
	documentType: 'record',
	enableSets: true,
	esIndex: index,
	sets: { index: setsIndex },
	...extra,
});

/**
 * Writes a configs folder holding the open catalogue and the catalogue over the enforced index, the latter with an
 * auth.json when `enforced`, and the open one declared unenforced when `declareOpen`, as Usher's settings require.
 */
export const writeSecuredCatalogues = async ({
	declareOpen,
	enforced,
}: {
	declareOpen: boolean;
	enforced: boolean;
}): Promise<string> => {
	const root = await mkdtemp(path.join(os.tmpdir(), 'arranger-secured-engine-'));
	const files: Record<string, Record<string, unknown>> = {
		[ENFORCED_CATALOGUE]: {
			'base.json': baseFor(ENFORCED_CATALOGUE, SECURED_INDICES.enforced, SECURED_INDICES.enforcedSets),
			...(enforced && { 'auth.json': { auth: RECORDS_REGISTRATION } }),
		},
		[OPEN_CATALOGUE]: {
			'base.json': baseFor(
				OPEN_CATALOGUE,
				SECURED_INDICES.open,
				SECURED_INDICES.openSets,
				declareOpen ? { access: 'unenforced' } : {},
			),
		},
	};

	await Promise.all(
		Object.entries(files).map(async ([catalogueId, catalogueFiles]) => {
			await mkdir(path.join(root, catalogueId), { recursive: true });
			await Promise.all(
				Object.entries(catalogueFiles).map(([fileName, content]) =>
					writeFile(path.join(root, catalogueId, fileName), JSON.stringify(content)),
				),
			);
		}),
	);

	return root;
};

/** A started search server, where to reach it, and how to stop it once its work has ended. */
export type SecuredServer = Readonly<{ base: string; close: () => Promise<void> }>;

/**
 * Starts the search server image's own `arrangerServer` over `catalogueConfigsPath`, reading its search engine and
 * accounts from the environment, with the fake Bridge as Usher when `withUsher`.
 */
export const startSecuredServer = async ({
	catalogueConfigsPath,
	withUsher,
}: {
	catalogueConfigsPath: string;
	withUsher: boolean;
}): Promise<SecuredServer> => {
	const { default: arrangerServer } = await import('../../../apps/search-server/src/server.js');
	const server: Server = await arrangerServer({
		catalogueConfigsPath,
		serverPort: 0,
		...(withUsher && { usher: { bridge: createFakeBridge(TABLE).core, logger: createRecordingLogger().logger } }),
	});

	return {
		base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
		close: () => new Promise((resolve) => server.close(() => resolve())),
	};
};

/** A GraphQL read of every record name a catalogue serves, as `credential` when given, answered whole. */
export const hitsQuery = async (
	server: SecuredServer,
	catalogueId: string,
	credential?: string,
): Promise<{ body: unknown; status: number; text: string }> => {
	const response = await fetch(`${server.base}/${catalogueId}/graphql`, {
		body: JSON.stringify({ query: '{ record { hits(first: 100) { total edges { node { name } } } } }' }),
		headers: {
			'content-type': 'application/json',
			...(credential && { authorization: `Bearer ${credential}` }),
		},
		method: 'POST',
	});
	const text = await response.text();
	const body: unknown = (() => {
		try {
			return JSON.parse(text);
		} catch {
			return undefined;
		}
	})();

	return { body, status: response.status, text };
};

/** The record names a successful hits answer holds, sorted. */
export const namesOf = (body: unknown): string[] => {
	const edges = (body as { data?: { record?: { hits?: { edges?: { node?: { name?: string } }[] } } } })?.data?.record
		?.hits?.edges;

	return (edges ?? []).map(({ node }) => String(node?.name)).sort();
};
