import { requireServerSideFilter } from './requireServerSideFilter.js';

/**
 * Where network search hands a local node's hits and aggregations resolvers the server-side filter it evaluated.
 * A symbol, so no client can set it: GraphQL arguments and JSON values carry string keys alone. Internal: the
 * package root does not export it.
 */
export const NETWORK_SERVER_SIDE_FILTER: unique symbol = Symbol('networkServerSideFilter');

/**
 * A local node's arguments: the client's own, as a new object, with network search's server-side filter in
 * `NETWORK_SERVER_SIDE_FILTER`. The filter never reaches JSON, so a remote request built from these carries none.
 *
 * @param args - The arguments the client sent, left unchanged.
 * @param networkServerSideFilter - The server-side filter network search evaluated for this request.
 */
export const withNetworkServerSideFilter = <Args extends object>(
	args: Args,
	networkServerSideFilter: unknown,
): Args & { readonly [NETWORK_SERVER_SIDE_FILTER]: unknown } => ({
	...args,
	[NETWORK_SERVER_SIDE_FILTER]: networkServerSideFilter,
});

/**
 * The server-side filter a catalogue's read applies. A local node in network search applies the server-side filter
 * evaluated for network search as well as its catalogue's own, and checks only the client's filter: where `args`
 * carry network search's filter, both apply under an `and`, each whole and unchanged, after each passes
 * `requireServerSideFilter`, which holds each to SQON's schema on its own. Anywhere else, the catalogue's own
 * filter is returned as given.
 *
 * @param args.args - The read's arguments, which carry network search's filter only when network search built them.
 * @param args.serverSideFilter - The catalogue's own server-side filter, as its callback returned it.
 * @throws {AccessControlError} where network search's filter is present and either filter is absent, breaks SQON's
 *   schema or would match broadly.
 */
export const serverSideFilterFor = <Filter>({
	args,
	serverSideFilter,
}: {
	args: object;
	serverSideFilter: Filter;
}): Filter | { content: unknown[]; op: 'and' } => {
	// An own property only: a slot inherited from a prototype is not one network search set.
	const networkSlot = Object.getOwnPropertyDescriptor(args, NETWORK_SERVER_SIDE_FILTER);

	return networkSlot
		? {
				content: [requireServerSideFilter(serverSideFilter), requireServerSideFilter(networkSlot.value)],
				op: 'and',
			}
		: serverSideFilter;
};
