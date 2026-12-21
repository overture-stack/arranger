import { readSqon, SQON_OP_ALIASES, SqonReadError } from '@overture-stack/sqon';

import { AccessControlError } from './AccessControlError.js';

const INTENT_ADVICE =
	'To allow a request without restricting it, return `includeEverything(context)`. ' +
	'A deployment with no access control passes nothing to the GraphQL router as `getServerSideFilter`.';

const DENY_ADVICE = 'To deny a request, return a filter that matches nothing (an `in` with an empty value list).';

const ABSENT_FILTER_REFUSAL =
	'A server-side filter is required. A `getServerSideFilter` callback must return a SQON node for every ' +
	`request, including unauthenticated ones. ${INTENT_ADVICE}`;

/**
 * A part of a filter that would match broadly where nobody meant it to: its kind, its operator, and its
 * path from the root, such as `content[1].content[0]`. `usesField` says whether a clause naming no field
 * holds the key `field` instead.
 */
export type BroadPart = {
	kind: 'all' | 'combination' | 'field' | 'node' | 'range' | 'value';
	operator: unknown;
	position: string;
	usesField?: boolean;
};

const refusalFor = ({ kind, operator, position, usesField }: BroadPart): string => {
	const problem = {
		all:
			`holds an 'all' condition with an empty value list at ${position}, which the compiler reads as an ` +
			'empty group, matching every document.',
		combination: `holds an empty '${String(operator)}' group at ${position}, and an empty group matches every document. Remove it.`,
		field: usesField
			? `holds a condition naming no field at ${position}: it uses \`field\`, where SQON names a condition's field \`fieldName\`. A condition naming no field restricts nothing.`
			: `holds a condition naming no field at ${position}, and a condition naming no field restricts nothing.`,
		node: `holds an entry at ${position} that is not a SQON node, which the compiler drops, leaving an empty group.`,
		range: `holds a '${String(operator)}' condition with no bound at ${position}, and a range with no bound matches every document that has the field.`,
		value: `holds a '${String(operator)}' condition with no value list at ${position}, which compiles to excluding only empty values and so matches nearly every document.`,
	}[kind];

	return `The server-side filter ${problem} ${DENY_ADVICE} ${INTENT_ADVICE}`;
};

/** `undefined` and `null` are no filter at all, so are told one is required; any other value, the rule it broke. */
const schemaRefusalMessageFor = (serverSideFilter: unknown, schemaRefusal: SqonReadError): string =>
	serverSideFilter === undefined || serverSideFilter === null
		? ABSENT_FILTER_REFUSAL
		: `The server-side filter does not follow SQON's schema. ${schemaRefusal.message} ${DENY_ADVICE} ${INTENT_ADVICE}`;

/** The schema's refusal of `serverSideFilter`, or `undefined` where it accepts it. Anything else thrown is rethrown. */
const schemaRefusalOf = (serverSideFilter: unknown): SqonReadError | undefined => {
	try {
		readSqon(serverSideFilter);
	} catch (error) {
		if (error instanceof SqonReadError) {
			return error;
		}

		throw error;
	}

	return undefined;
};

const CANONICAL_OPERATORS: ReadonlyMap<string, string> = new Map(Object.entries(SQON_OP_ALIASES));

const COMBINATION_OPERATORS = new Set(['and', 'not', 'or']);

/** The exclusion operators, which compile to excluding only empty values when their value list is lost. */
const EXCLUSION_OPERATORS = new Set(['not-in', 'some-not-in']);

/** The range operators, which compile to a range with no bound unless their value holds a bound. */
const RANGE_OPERATORS = new Set(['between', 'gt', 'gte', 'lt', 'lte']);

const isObject = (value: unknown): value is object => typeof value === 'object' && value !== null;

const isFilterNode = (filter: unknown): filter is { op: unknown } =>
	isObject(filter) && 'op' in filter && Boolean(filter.op);

const contentOf = (node: unknown): unknown => (isObject(node) && 'content' in node ? node.content : undefined);

const operatorOf = (node: unknown): unknown => (isObject(node) && 'op' in node ? node.op : undefined);

const canonicalOperatorOf = (node: unknown): unknown => {
	const operator = operatorOf(node);

	return typeof operator === 'string' ? (CANONICAL_OPERATORS.get(operator) ?? operator) : operator;
};

const isNonEmptyArray = (value: unknown): boolean => Array.isArray(value) && value.length > 0;

/**
 * A value the search engine can use as a range bound: a finite number, a non-empty string, or a valid
 * date. `null`, `Infinity` and `NaN` reach the engine as no bound at all.
 */
const isBound = (value: unknown): boolean =>
	(typeof value === 'number' && Number.isFinite(value)) ||
	(typeof value === 'string' && value.length > 0) ||
	(value instanceof Date && !Number.isNaN(value.getTime()));

/** Whether a range clause's value bounds it: `between` needs a list holding a bound, the others a bound or a list holding one. */
const isBoundedRange = (operator: string, value: unknown): boolean =>
	Array.isArray(value) ? value.some(isBound) : operator !== 'between' && isBound(value);

const namesAField = (content: object): boolean =>
	('fieldName' in content && typeof content.fieldName === 'string' && content.fieldName.length > 0) ||
	('fieldNames' in content && isNonEmptyArray(content.fieldNames));

/**
 * What, if anything, makes a clause match broadly: no field named, an exclusion that lost its value list,
 * an empty `all`, or a range with no bound.
 */
const broadClauseKind = (node: unknown): BroadPart['kind'] | undefined => {
	const content = contentOf(node);

	if (!isObject(content) || !namesAField(content)) {
		return 'field';
	}

	const operator = canonicalOperatorOf(node);
	const value = 'value' in content ? content.value : undefined;

	if (typeof operator === 'string' && EXCLUSION_OPERATORS.has(operator) && (value === undefined || value === null)) {
		return 'value';
	}

	if (operator === 'all' && Array.isArray(value) && value.length === 0) {
		return 'all';
	}

	if (typeof operator === 'string' && RANGE_OPERATORS.has(operator) && !isBoundedRange(operator, value)) {
		return 'range';
	}

	return undefined;
};

/**
 * The first part of `node` that would match broadly where nobody meant it to, depth first, or `undefined`
 * when it holds none. The parts are an empty combination, an entry that is not a SQON node (a hole, an
 * absent entry, or content that is not a list), a clause naming no field, an exclusion with no value
 * list, an `all` with an empty value list, and a range with no bound. An `in` with an empty value list, as `matchNothing` and
 * `includeEverything` build it, matches nothing and is never counted, and an exclusion with an empty value
 * list excludes nothing as written.
 */
const findBroadPart = (node: unknown, path = ''): BroadPart | undefined => {
	const position = path || 'the root';
	const operator = operatorOf(node);

	if (!isFilterNode(node)) {
		return { kind: 'node', operator, position };
	}

	const content = contentOf(node);

	if (!Array.isArray(content)) {
		if (COMBINATION_OPERATORS.has(String(canonicalOperatorOf(node)))) {
			return { kind: 'node', operator, position };
		}

		const kind = broadClauseKind(node);
		const usesField = isObject(content) && 'field' in content;

		return kind ? { kind, operator, position, ...(kind === 'field' && { usesField }) } : undefined;
	}

	if (content.length === 0) {
		return { kind: 'combination', operator, position };
	}

	// `Array.from` visits holes as undefined, which a plain `reduce` would skip.
	return Array.from(content).reduce<BroadPart | undefined>(
		(found, child, index) => found ?? findBroadPart(child, `${path ? `${path}.` : ''}content[${index}]`),
		undefined,
	);
};

/**
 * The first part of `filter` that would match broadly where nobody meant it to, depth first, or `undefined`
 * when it holds none. Reads any value, so each kind stays checked whatever SQON's schema accepts. The schema
 * refuses every kind but an empty combination and some ranges with no bound, so within `requireServerSideFilter`
 * the rest are found only if the schema comes to accept them. Internal: the package root does not export it.
 *
 * @param filter a server-side filter, as a callback returned it.
 */
export const broadPartOf = (filter: unknown): BroadPart | undefined => findBroadPart(filter);

/**
 * Returns `serverSideFilter` when SQON's schema accepts it and it holds nothing that would match broadly where
 * nobody meant it to. It is read with `readSqon` first, as every read path reads a client's filter, and refused
 * where the schema refuses it. It is then refused for any part that would match broadly: an empty combination,
 * which matches every document, wherever it sits; an `all` with no values, which the compiler reads as one; a
 * range with no bound; an exclusion that lost its value list; a clause naming no field, which restricts nothing;
 * and an entry that is not a SQON node, which the compiler drops. Of these, the schema accepts empty combinations
 * and some ranges with no bound; the rest are checked here too, so each stays refused whatever the schema accepts.
 * The refusal names the rule broken or the problem, and where, never the filter's values, and advises what to return
 * for each intent: denying a request, allowing one, or applying no access control.
 *
 * @param serverSideFilter the filter a callback returned, checked as received, before it is combined
 *   with any client filter.
 * @throws {AccessControlError} when the filter is absent or SQON's schema refuses it, with the `SqonReadError` as
 *   its cause, or when it holds any of those parts at any depth.
 */
export const requireServerSideFilter = <Filter>(serverSideFilter: Filter): Filter => {
	const schemaRefusal = schemaRefusalOf(serverSideFilter);

	if (schemaRefusal) {
		throw new AccessControlError(schemaRefusalMessageFor(serverSideFilter, schemaRefusal), {
			cause: schemaRefusal,
		});
	}

	const broadPart = broadPartOf(serverSideFilter);

	if (broadPart) {
		throw new AccessControlError(refusalFor(broadPart));
	}

	return serverSideFilter;
};
