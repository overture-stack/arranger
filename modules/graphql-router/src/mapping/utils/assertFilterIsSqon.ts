import { readSqon, SqonReadError } from '@overture-stack/sqon';

import { InvalidFilterError } from '#middleware/buildQuery/InvalidFilterError.js';

import { applicableClientFilter } from './compileFilter.js';

/**
 * Refuses `filter` as its sender's mistake unless SQON's schema accepts it, reading it node by node with `readSqon`.
 * Every read path checks a client's filter here before compiling it, so a filter the schema refuses is refused the
 * same way on each one, with the rule it broke. Never changes `filter`.
 *
 * @param filter - A filter as a client sent it, of any type.
 * @throws {InvalidFilterError} naming the rule broken and where, with the `SqonReadError` as its cause. The message
 *   never repeats a value from the filter, so it can be shown to the client.
 */
export const assertFilterIsSqon = (filter: unknown): void => {
	try {
		readSqon(filter);
	} catch (error) {
		throw error instanceof SqonReadError ? new InvalidFilterError(error.message, { cause: error }) : error;
	}
};

/**
 * Refuses a client's filter as its own mistake when SQON's schema refuses it, by the one rule every read path
 * follows, which `applicableClientFilter` states: nothing is checked where client filters are disabled; `null`, an
 * absent filter and `{}` mean no filter and are never refused; anything else is read, an object with keys but no
 * `op` included. Reads the client's filter alone, never a server-side filter.
 *
 * @param args.clientSideFilter - The client's filter, as the request carried it.
 * @param args.disableClientFilters - Whether the deployment ignores clients' filters.
 * @throws {InvalidFilterError} as `assertFilterIsSqon` does.
 */
export const assertApplicableFilterIsSqon = ({
	clientSideFilter,
	disableClientFilters = false,
}: {
	clientSideFilter: unknown;
	disableClientFilters?: boolean;
}): void => {
	const applicableFilter: unknown = applicableClientFilter({ clientSideFilter, disableClientFilters });

	if (applicableFilter !== undefined) {
		assertFilterIsSqon(applicableFilter);
	}
};
