/**
 * Starts OpenSearch with its security plugin on, through Testcontainers, sets up the secured accounts and indices, then
 * runs the suites that prove each account reaches exactly its own indices. Pass --setup-only to stop after the setup
 * and its verification. Testcontainers finds Docker as the Docker CLI does, `DOCKER_HOST` included, and removes the
 * container when the run ends, or through its Ryuk container when the run is killed.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { GenericContainer, Wait } from 'testcontainers';

import { SECURED_ACCOUNTS } from '../harness/securedEngine.js';

const ENGINE_IMAGE =
	'opensearchproject/opensearch:2.17.1@sha256:1193b7c29c5d63028523728243cc4da047ac49f697a8f8105e5aeee2f89bcc4c';
const ENGINE_PORT = 9200;
const READY_TIMEOUT_MS = 120_000;
const SETUP_EXPRESSION = "import('./harness/securedEngine.ts').then((harness) => harness.setUpSecuredEngine())";
const SUITE_ROOT = fileURLToPath(new URL('..', import.meta.url));

// OpenSearch refuses an initial admin password lacking upper and lower case, a digit or a symbol.
const generatePassword = (): string => `Aa1!${randomBytes(16).toString('hex')}`;

const runTsx = (args: readonly string[], env: NodeJS.ProcessEnv): Promise<number> =>
	new Promise((resolve, reject) => {
		const child = spawn('tsx', args, { cwd: SUITE_ROOT, env, stdio: 'inherit' });

		child.on('error', reject);
		child.on('exit', (code) => resolve(code ?? 1));
	});

const setupOnly = process.argv.includes('--setup-only');
const passwords = { admin: generatePassword(), esUser: generatePassword(), protected: generatePassword() };

const container = await new GenericContainer(ENGINE_IMAGE)
	.withEnvironment({
		'discovery.type': 'single-node',
		OPENSEARCH_INITIAL_ADMIN_PASSWORD: passwords.admin,
		OPENSEARCH_JAVA_OPTS: '-Xms512m -Xmx512m',
		'plugins.security.ssl.http.enabled': 'false',
	})
	.withExposedPorts(ENGINE_PORT)
	.withStartupTimeout(READY_TIMEOUT_MS)
	.withWaitStrategy(
		Wait.forHttp('/_cluster/health', ENGINE_PORT).withBasicCredentials('admin', passwords.admin).forStatusCode(200),
	)
	.start();

const host = `http://${container.getHost()}:${container.getMappedPort(ENGINE_PORT)}`;

// The suite reading with ES_USER alone must not inherit a protected account from the caller's environment.
const env: NodeJS.ProcessEnv = {
	...Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('SEARCH_ENGINE_PROTECTED_'))),
	ES_HOST: host,
	ES_PASS: passwords.esUser,
	ES_USER: SECURED_ACCOUNTS.esUser,
	SEARCH_ENGINE: 'opensearch',
	SECURED_ADMIN_PASSWORD: passwords.admin,
	SECURED_ES_HOST: host,
	SECURED_ES_USER_PASSWORD: passwords.esUser,
	SECURED_PROTECTED_PASSWORD: passwords.protected,
};

// Both suites run, whichever fails, and the run fails if either does.
const runBothSuites = async (): Promise<number> => {
	const protectedStatus = await runTsx(['--test', 'test/securedEngine.protectedAccount.test.ts'], {
		...env,
		SEARCH_ENGINE_PROTECTED_PASSWORD: passwords.protected,
		SEARCH_ENGINE_PROTECTED_USER: SECURED_ACCOUNTS.protected,
	});
	const esUserStatus = await runTsx(['--test', 'test/securedEngine.esUser.test.ts'], env);

	return protectedStatus === 0 && esUserStatus === 0 ? 0 : 1;
};

const run = async (): Promise<number> => {
	const setupStatus = await runTsx(['-e', SETUP_EXPRESSION], env);

	if (setupStatus === 0) {
		console.log('Secured engine setup and verification passed.');

		return setupOnly ? 0 : runBothSuites();
	}

	console.error('Secured engine setup failed.');

	return 1;
};

try {
	process.exitCode = await run();
} finally {
	await container.stop();
}
