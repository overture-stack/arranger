import { startupRefusal } from './accessEnforcement.js';

/** The variables naming the search engine account an enforced catalogue's indices are read with. */
export const PROTECTED_SEARCH_ACCOUNT_VARIABLES = [
	'SEARCH_ENGINE_PROTECTED_USER',
	'SEARCH_ENGINE_PROTECTED_PASSWORD',
] as const;

/**
 * The search engine account an enforced catalogue's indices are read with, as the environment sets it: `absent` where
 * neither variable is set, `incomplete` where only one is, so startup can refuse it, and `present` with both values.
 * Blank counts as unset. The password is never part of what is logged or refused.
 */
export type ProtectedSearchAccount =
	| Readonly<{ kind: 'absent' }>
	| Readonly<{ kind: 'incomplete' }>
	| Readonly<{ kind: 'present'; password: string; username: string }>;

/**
 * Reads the protected search account from the environment.
 *
 * @param env the environment to read.
 */
export const protectedSearchAccountIn = (env: NodeJS.ProcessEnv): ProtectedSearchAccount => {
	const username = env.SEARCH_ENGINE_PROTECTED_USER?.trim() ?? '';
	const password = env.SEARCH_ENGINE_PROTECTED_PASSWORD?.trim() ?? '';

	if (username !== '' && password !== '') {
		return { kind: 'present', password, username };
	}

	return username === '' && password === '' ? { kind: 'absent' } : { kind: 'incomplete' };
};

/**
 * Refuses startup when only one of the protected search account's variables is set, naming both and never a value.
 *
 * @param account the account as `protectedSearchAccountIn` read it.
 * @throws {Error} logged as `access_enforcement.startup_refused`, when the account is incomplete.
 */
export const refuseIncompleteProtectedSearchAccount = (account: ProtectedSearchAccount): void => {
	if (account.kind === 'incomplete') {
		throw startupRefusal(
			`${PROTECTED_SEARCH_ACCOUNT_VARIABLES.join(' and ')} are set together or not at all, and only one is set. Set both to read enforced catalogues' indices with that account, or neither to read them with ES_USER.`,
		);
	}
};
