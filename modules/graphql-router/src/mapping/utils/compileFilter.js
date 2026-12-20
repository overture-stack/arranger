import { requireServerSideFilter } from '#accessControl/requireServerSideFilter.js';

const isPlainObject = (value) =>
	typeof value === 'object' && value !== null && [Object.prototype, null].includes(Object.getPrototypeOf(value));

/** Whether a client sent no filter: `null`, nothing at all, or `{}`, an object with no keys of its own. */
const isNoFilter = (filter) =>
	filter === null || filter === undefined || (isPlainObject(filter) && Reflect.ownKeys(filter).length === 0);

// TODO: when filtering separates from the GraphQL layer, move to its vocabulary; see
// `.dev/docs/atlas/layers-and-vocabulary.md`. `serverSideFilter` becomes `constraint`, and
// `clientSideFilter` and `disableClientFilters` take the requested filter's name once that is
// settled. The TSDoc below then has to define a constraint outright, since the one used when nothing
// is configured matches every document and reads as permissive. The error messages keep the router's
// names on purpose: a deployment author can only act through `getServerSideFilter`, so translate there.

/**
 * The caller's filter as a query applies it, by the one rule every read path follows: none where client
 * filters are disabled, none for `null`, an absent filter or `{}`, and anything else as given. Every read
 * path checks what this returns against SQON's schema (see `assertApplicableFilterIsSqon`), so a value
 * the check passes is never dropped here.
 *
 * @template Filter
 * @param {object} args
 * @param {Filter} [args.clientSideFilter] The caller's filter, as parsed, of any type.
 * @param {boolean} [args.disableClientFilters] Whether the deployment ignores callers' filters.
 * @returns {Filter | undefined} The filter to apply, as given, or undefined where none applies.
 */
export const applicableClientFilter = ({ clientSideFilter, disableClientFilters = false }) =>
	disableClientFilters || isNoFilter(clientSideFilter) ? undefined : clientSideFilter;

/**
 * Composes the caller's filter with the deployment's access-control filter.
 *
 * Only the server-side filter is checked here, against SQON's schema and then for parts that would
 * match broadly; the client's filter was checked against SQON's schema at its read path's boundary. A
 * client filter restricting nothing is an ordinary unfiltered query, while a server-side one
 * restricting nothing is an access-control failure of the same shape. Throwing beats denying, which
 * would look like a query that matched nothing.
 *
 * `disableClientFilters` drops the caller's filter here rather than at the request handler, which
 * can only guess which variable holds one. By this point it is a parsed SQON however it arrived.
 *
 * @throws {AccessControlError} when the server-side filter is absent or SQON's schema refuses it, with
 *   the `SqonReadError` as its cause, or when it holds anywhere a part that would match broadly where
 *   nobody meant it to: an empty combination, an `all` with no values, a range with no bound, an
 *   exclusion with no value list, a clause naming no field, or an entry that is not a SQON node.
 */
export default ({ clientSideFilter, disableClientFilters = false, serverSideFilter }) => {
	const checkedServerSideFilter = requireServerSideFilter(serverSideFilter);
	const clientFilter = applicableClientFilter({ clientSideFilter, disableClientFilters });

	return {
		content: clientFilter === undefined ? [checkedServerSideFilter] : [clientFilter, checkedServerSideFilter],
		op: 'and',
	};
};
