import type { GetServerSideFilterFn } from '@overture-stack/arranger-types/configs';

import type { GetRequesterFn } from '#sets/setsAccess.js';

import includeEverything from './includeEverything.js';

/**
 * The request-context key a router records its access-control decision under. A registry symbol,
 * so a record survives a spread copy of the context and no JSON body can carry or forge one.
 */
export const ACCESS_CONTROL_RECORD: unique symbol = Symbol.for('@overture-stack/arranger-graphql-router/accessControl');

/**
 * The access-control decision a router made at construction: the filter callback it applies, whether a function was
 * `configured` or nothing was passed and `includeEverything` was `defaulted`, and the `getRequester` its saved sets
 * are owned by, absent where they have no owner.
 */
export type AccessControlRecord<Context> = Readonly<{
	getRequester?: GetRequesterFn<Context>;
	getServerSideFilter: GetServerSideFilterFn<Context>;
	source: 'configured' | 'defaulted';
}>;

/**
 * Records the filter callback and the requester callback a router was constructed with, frozen so nothing downstream
 * can swap or drop either.
 *
 * @param configuredFilter the callback the router was given, or undefined when it was given none.
 * @param getRequester the router's answer to who made a request, or undefined when its saved sets have no owner.
 */
export const createAccessControlRecord = <Context>(
	configuredFilter: GetServerSideFilterFn<Context> | undefined,
	getRequester?: GetRequesterFn<Context>,
): AccessControlRecord<Context> =>
	Object.freeze({
		...(getRequester !== undefined && { getRequester }),
		...(configuredFilter === undefined
			? { getServerSideFilter: includeEverything, source: 'defaulted' as const }
			: { getServerSideFilter: configuredFilter, source: 'configured' as const }),
	});

/**
 * How a record reads in the startup log. `includeEverything` is recognized by identity alone, for
 * reporting only: a wrapper around it reads as a configured filter, since behaviour is never inspected.
 *
 * @param record the record a router made at construction.
 */
export const describeAccessControlRecord = <Context>(record: AccessControlRecord<Context>): string =>
	record.source === 'defaulted'
		? 'none (defaulted)'
		: record.getServerSideFilter === includeEverything
			? 'none (explicit)'
			: 'configured';

/**
 * The record a router left on a request context, or undefined for any context no router built,
 * including an absent one.
 *
 * @param context the request context, as an integration hands it over.
 */
export const readAccessControlRecord = (context: unknown): AccessControlRecord<unknown> | undefined =>
	(context as { [ACCESS_CONTROL_RECORD]?: AccessControlRecord<unknown> } | null | undefined)?.[ACCESS_CONTROL_RECORD];
