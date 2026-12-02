/**
 * The harness the secured-OpenSearch suites share: an engine with its security plugin on, two accounts whose roles
 * reach exactly their own indices, and four seeded indices. `scripts/secured-opensearch.ts` starts that engine and
 * passes its passwords in through the `SECURED_*` environment variables.
 */
import { buildSearchClient } from '../../../modules/graphql-router/src/index.js';
import { setsMapping } from '../../../modules/graphql-router/src/schema/index.js';
import { type CatalogueRecord, INDEX_MAPPING, RECORDS } from '../../../modules/usher-adapter/src/testing/index.js';

import { seedIndex, type SearchClient } from './parity.js';

/** The indices the secured suites read: each catalogue's records, and its saved sets beside them. */
export const SECURED_INDICES = {
	enforced: 'testing-secured-enforced',
	enforcedSets: 'testing-secured-enforced-sets',
	open: 'testing-secured-open',
	openSets: 'testing-secured-open-sets',
} as const;

/** The accounts the suites sign in as, beside the engine's own admin account. */
export const SECURED_ACCOUNTS = {
	esUser: 'arranger-it-es-user',
	protected: 'arranger-it-protected',
} as const;

/** Two records in the open index, shaped like `RECORDS` and carrying no access condition. */
export const OPEN_RECORDS: readonly CatalogueRecord[] = [
	{
		data_category: 'general',
		files: [{ file_type: 'bam' }],
		name: 'o1',
		sample_type: 'blood',
		study_id: 'OPEN_STUDY',
	},
	{
		data_category: 'general',
		files: [{ file_type: 'bam' }],
		name: 'o2',
		sample_type: 'blood',
		study_id: 'OPEN_STUDY',
	},
];

/** An account the harness signs in as: the engine's admin, or one of `SECURED_ACCOUNTS`. */
export type SecuredAccount = 'admin' | 'esUser' | 'protected';

/** The engine's address, and the password the script generated for each account. */
export type SecuredEngineEnv = {
	adminPassword: string;
	esUserPassword: string;
	host: string;
	protectedPassword: string;
};

/** The roles' action lists, shared by both accounts. */
const CLUSTER_PERMISSIONS = ['cluster_composite_ops_ro', 'cluster:monitor/health', 'cluster:monitor/main'];
const READ_ACTIONS = ['read', 'crud', 'create_index', 'indices:admin/get', 'indices:admin/mappings/get'];
const ALIASES_ACTIONS = ['indices:admin/aliases/get'];

/** ES_USER's role, reaching the open catalogue's indices and, through `extraPatterns`, whatever else they match. */
const esUserRole = (extraPatterns: readonly string[] = []) => ({
	cluster_permissions: CLUSTER_PERMISSIONS,
	index_permissions: [
		{
			allowed_actions: READ_ACTIONS,
			index_patterns: [SECURED_INDICES.open, SECURED_INDICES.openSets, ...extraPatterns],
		},
		{ allowed_actions: ALIASES_ACTIONS, index_patterns: ['*'] },
	],
});

/** The roles, by name, each granting its account exactly the indices it may reach. */
const ROLES = {
	[`${SECURED_ACCOUNTS.esUser}-role`]: esUserRole(),
	[`${SECURED_ACCOUNTS.protected}-role`]: {
		cluster_permissions: CLUSTER_PERMISSIONS,
		index_permissions: [
			{
				allowed_actions: [...READ_ACTIONS, 'indices:admin/validate/query'],
				index_patterns: [SECURED_INDICES.enforced, SECURED_INDICES.enforcedSets],
			},
			{ allowed_actions: ALIASES_ACTIONS, index_patterns: ['*'] },
		],
	},
};

/** Which role each account holds, by account name. */
const ROLE_MAPPINGS = {
	[`${SECURED_ACCOUNTS.esUser}-role`]: SECURED_ACCOUNTS.esUser,
	[`${SECURED_ACCOUNTS.protected}-role`]: SECURED_ACCOUNTS.protected,
};

/** The fields of a search answer the verification reads. */
type SearchAnswer = { hits?: { total?: { value?: number } } };

/** Reads one environment variable the secured run must set, naming it when it is missing. */
const requiredEnv = (name: string): string => {
	const value = process.env[name];

	if (!value) {
		throw new Error(`${name} is unset: run the suites through scripts/secured-opensearch.ts`);
	}

	return value;
};

/**
 * Reads the secured engine's address and passwords from the `SECURED_*` environment, or gives `undefined` when
 * `SECURED_ES_HOST` is unset, so a suite can skip rather than fail outside the secured run.
 */
export const securedEngineEnv = (): SecuredEngineEnv | undefined => {
	const host = process.env.SECURED_ES_HOST;

	return host
		? {
				adminPassword: requiredEnv('SECURED_ADMIN_PASSWORD'),
				esUserPassword: requiredEnv('SECURED_ES_USER_PASSWORD'),
				host,
				protectedPassword: requiredEnv('SECURED_PROTECTED_PASSWORD'),
			}
		: undefined;
};

/** The user name and password `account` signs in with. */
const credentialsOf = (account: SecuredAccount, env: SecuredEngineEnv): { password: string; username: string } =>
	({
		admin: { password: env.adminPassword, username: 'admin' },
		esUser: { password: env.esUserPassword, username: SECURED_ACCOUNTS.esUser },
		protected: { password: env.protectedPassword, username: SECURED_ACCOUNTS.protected },
	})[account];

/**
 * A search client signed in as `account`, against the secured engine. The engine must be up, as the script leaves it.
 */
export const clientAs = async (account: SecuredAccount): Promise<SearchClient> => {
	const env = securedEngineEnv();

	if (!env) {
		throw new Error('SECURED_ES_HOST is unset: run the suites through scripts/secured-opensearch.ts');
	}

	const { password, username } = credentialsOf(account, env);

	return buildSearchClient({ client: 'opensearch', node: env.host, password, username });
};

/** Parses a response body, giving `undefined` for a body that is not JSON. */
const parseJson = (text: string): unknown => {
	try {
		return JSON.parse(text);
	} catch {
		return undefined;
	}
};

/** Sends one REST request to the secured engine as `account`, answering its status and parsed body. */
const send = async (
	env: SecuredEngineEnv,
	{
		account,
		body,
		method,
		path,
	}: { account: SecuredAccount; body?: unknown; method: 'GET' | 'POST' | 'PUT'; path: string },
): Promise<{ json: unknown; status: number }> => {
	const { password, username } = credentialsOf(account, env);
	const response = await fetch(`${env.host}/${path}`, {
		body: body === undefined ? undefined : JSON.stringify(body),
		headers: {
			authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`,
			'content-type': 'application/json',
		},
		method,
	});
	const text = await response.text();

	return { json: parseJson(text), status: response.status };
};

/** Throws naming the step, its subject and the HTTP status when a security request did not succeed. */
const requireSuccess = (status: number, step: string, subject: string): void => {
	if (status < 200 || status > 299) {
		throw new Error(`${step} failed for ${subject}: HTTP ${status}`);
	}
};

/** Creates or replaces each role in `ROLES`. */
const putRoles = async (env: SecuredEngineEnv): Promise<void> => {
	for (const [name, body] of Object.entries(ROLES)) {
		const { status } = await send(env, {
			account: 'admin',
			body,
			method: 'PUT',
			path: `_plugins/_security/api/roles/${name}`,
		});

		requireSuccess(status, 'PUT role', name);
	}
};

/** Creates or replaces each account, with its password. */
const putAccounts = async (env: SecuredEngineEnv): Promise<void> => {
	const passwords = {
		[SECURED_ACCOUNTS.esUser]: env.esUserPassword,
		[SECURED_ACCOUNTS.protected]: env.protectedPassword,
	};

	for (const [account, password] of Object.entries(passwords)) {
		const { status } = await send(env, {
			account: 'admin',
			body: { password },
			method: 'PUT',
			path: `_plugins/_security/api/internalusers/${account}`,
		});

		requireSuccess(status, 'PUT internal user', account);
	}
};

/** Maps each account to its role. */
const putRoleMappings = async (env: SecuredEngineEnv): Promise<void> => {
	for (const [role, account] of Object.entries(ROLE_MAPPINGS)) {
		const { status } = await send(env, {
			account: 'admin',
			body: { users: [account] },
			method: 'PUT',
			path: `_plugins/_security/api/rolesmapping/${role}`,
		});

		requireSuccess(status, 'PUT role mapping', role);
	}
};

/** The saved-set document a seeded sets index holds for the catalogue whose records are `names`. */
const setDocument = (catalogue: 'open' | 'records', names: string[]): Record<string, unknown> => ({
	attribution: 'unattributed',
	catalogue,
	createdAt: new Date().toISOString(),
	ids: names,
	path: 'name',
	setId: 'secured-set',
	size: names.length,
	sqon: null,
	type: 'record',
	userId: null,
});

/** Seeds the four indices through the admin client, each recreated afresh. */
const seedIndices = async (esClient: SearchClient): Promise<void> => {
	await seedIndex({
		esClient,
		esIndex: SECURED_INDICES.enforced,
		idField: 'name',
		mappings: { mappings: { properties: INDEX_MAPPING } },
		records: [...RECORDS],
	});
	await seedIndex({
		esClient,
		esIndex: SECURED_INDICES.open,
		idField: 'name',
		mappings: { mappings: { properties: INDEX_MAPPING } },
		records: [...OPEN_RECORDS],
	});
	await seedIndex({
		esClient,
		esIndex: SECURED_INDICES.enforcedSets,
		idField: 'setId',
		mappings: { mappings: { properties: setsMapping } },
		records: [
			setDocument(
				'records',
				RECORDS.map(({ name }) => name),
			),
		],
	});
	await seedIndex({
		esClient,
		esIndex: SECURED_INDICES.openSets,
		idField: 'setId',
		mappings: { mappings: { properties: setsMapping } },
		records: [
			setDocument(
				'open',
				OPEN_RECORDS.map(({ name }) => name),
			),
		],
	});
};

/** Throws when `account` cannot authenticate against the engine. */
const expectAuthenticated = async (env: SecuredEngineEnv, account: SecuredAccount): Promise<void> => {
	const { status } = await send(env, { account, method: 'GET', path: '_plugins/_security/authinfo' });

	if (status !== 200) {
		throw new Error(`authinfo as ${account}: expected HTTP 200, got ${status}`);
	}
};

/** Throws unless `account` searches `index` and finds `expected` hits. */
const expectHits = async (
	env: SecuredEngineEnv,
	account: SecuredAccount,
	index: string,
	expected: number,
): Promise<void> => {
	const { json, status } = await send(env, {
		account,
		body: { query: { match_all: {} } },
		method: 'POST',
		path: `${index}/_search`,
	});
	const total = (json as SearchAnswer | undefined)?.hits?.total?.value;

	if (status !== 200) {
		throw new Error(`_search on ${index} as ${account}: expected HTTP 200, got ${status}`);
	}

	if (total !== expected) {
		throw new Error(`_search on ${index} as ${account}: expected ${expected} hits, got ${total}`);
	}
};

/** Throws unless `account` is refused a search of `index` with HTTP 403. */
const expectDenied = async (env: SecuredEngineEnv, account: SecuredAccount, index: string): Promise<void> => {
	const { status } = await send(env, {
		account,
		body: { query: { match_all: {} } },
		method: 'POST',
		path: `${index}/_search`,
	});

	if (status !== 403) {
		throw new Error(`_search on ${index} as ${account}: expected HTTP 403, got ${status}`);
	}
};

/** Checks that each account authenticates and reaches exactly its own indices. */
const verifyAccounts = async (env: SecuredEngineEnv): Promise<void> => {
	await expectAuthenticated(env, 'esUser');
	await expectAuthenticated(env, 'protected');

	await expectHits(env, 'esUser', SECURED_INDICES.open, OPEN_RECORDS.length);
	await expectHits(env, 'esUser', SECURED_INDICES.openSets, 1);
	await expectDenied(env, 'esUser', SECURED_INDICES.enforced);
	await expectDenied(env, 'esUser', SECURED_INDICES.enforcedSets);

	await expectHits(env, 'protected', SECURED_INDICES.enforced, RECORDS.length);
	await expectHits(env, 'protected', SECURED_INDICES.enforcedSets, 1);
	await expectDenied(env, 'protected', SECURED_INDICES.open);
	await expectDenied(env, 'protected', SECURED_INDICES.openSets);
};

/**
 * Replaces ES_USER's role with one also granting `patterns`, as a deployment's role can reach a protected index through
 * a wildcard. `setUpSecuredEngine` restores the role as set up.
 */
export const widenEsUserRole = async (patterns: readonly string[]): Promise<void> => {
	const env = securedEngineEnv();

	if (!env) {
		throw new Error('SECURED_ES_HOST is unset: run the suites through scripts/secured-opensearch.ts');
	}

	const name = `${SECURED_ACCOUNTS.esUser}-role`;
	const { status } = await send(env, {
		account: 'admin',
		body: esUserRole(patterns),
		method: 'PUT',
		path: `_plugins/_security/api/roles/${name}`,
	});

	requireSuccess(status, 'PUT role', name);
};

/**
 * Sets `index`'s `usher` value in its mapping's `_meta`, as an operator does, through the admin account.
 * `setUpSecuredEngine` recreates every index, leaving each value unset again.
 */
export const setUsherValue = async (index: string, value: unknown): Promise<void> => {
	const env = securedEngineEnv();

	if (!env) {
		throw new Error('SECURED_ES_HOST is unset: run the suites through scripts/secured-opensearch.ts');
	}

	const { status } = await send(env, {
		account: 'admin',
		body: { _meta: { usher: value } },
		method: 'PUT',
		path: `${index}/_mapping`,
	});

	requireSuccess(status, 'PUT mapping _meta', index);
};

/**
 * Sets up the secured engine: the two accounts, their roles and mappings, the four seeded indices, then verifies that
 * each account reaches exactly its own indices. Safe to run again on an engine it already set up.
 */
export const setUpSecuredEngine = async (): Promise<void> => {
	const env = securedEngineEnv();

	if (!env) {
		throw new Error('SECURED_ES_HOST is unset: run the suites through scripts/secured-opensearch.ts');
	}

	await putRoles(env);
	await putAccounts(env);
	await putRoleMappings(env);
	await seedIndices(await clientAs('admin'));
	await verifyAccounts(env);
};
