import { normalizeSqonNode } from '#builder/normalize.js';
import { reduceSqon } from '#builder/reduce.js';
import { asArray, checkMatchingFilter, emptySqon, isFieldFilter, isGroupNode } from '#builder/utils.js';
import type { SqonFieldFilter, SqonScalar, SqonScalarOrArray } from '#builder/utils.js';
import { readSqon } from '#reader/readSqon.js';
import { SqonScalarValueSchema } from '#schema/constants.js';
import { checkSqonDepth, SQON_MAX_DEPTH } from '#schema/depth.js';
import { SqonSchema } from '#schema/index.js';
import type { SqonCombination, SqonNode } from '#schema/index.js';

export type { SqonFieldFilter, SqonScalar, SqonScalarOrArray };

/**
 * Maps each field-based SQON operator to the TypeScript type of its `value`.
 * Used to type-check calls to `setFilter`. A range bound may be a `Date`, which the builder writes as its ISO 8601 string.
 */
type SqonFieldFilterTypeMap = {
	all: SqonScalar[];
	between: [SqonScalar | Date, SqonScalar | Date];
	gt: SqonScalar | Date;
	gte: SqonScalar | Date;
	in: SqonScalarOrArray;
	lt: SqonScalar | Date;
	lte: SqonScalar | Date;
	'not-in': SqonScalarOrArray;
	'some-not-in': SqonScalarOrArray;
};

/** The set of SQON operators that operate on a single `fieldName`. */
export type SqonFieldFilterKey = keyof SqonFieldFilterTypeMap;

const ARRAY_VALUE_OPS = new Set<string>(['all', 'in', 'not-in', 'some-not-in']);

const RANGE_BOUND_OPS = new Set<string>(['between', 'gt', 'gte', 'lt', 'lte']);

const FIELD_FILTER_OPS = new Set<string>([...ARRAY_VALUE_OPS, ...RANGE_BOUND_OPS]);

/** Whether `node` has no pivot. A `null` pivot is none, as it is to the schema and to the query compiler. */
const isUnpivoted = (node: SqonNode): boolean => node.pivot === undefined || node.pivot === null;

/** Whether `node` is an `and` without a pivot: the one root whose members must each hold on their own. */
const isUnpivotedAnd = (node: SqonNode): node is SqonCombination =>
	isGroupNode(node) && node.op === 'and' && isUnpivoted(node);

/** Whether `value` is a value `SqonSchema` accepts in a filter: a string, a finite number or a boolean. */
const isScalar = (value: unknown): value is SqonScalar => SqonScalarValueSchema.safeParse(value).success;

const isNonEmptyString = (value: unknown): value is string => typeof value === 'string' && value.length > 0;

/** Whether `value` can bound a range: a finite number, a non-empty string such as a date, or a valid `Date`. */
const isBound = (value: unknown): boolean =>
	(typeof value === 'number' && Number.isFinite(value)) ||
	isNonEmptyString(value) ||
	(value instanceof Date && !Number.isNaN(value.getTime()));

/** Whether a range clause's value is buildable: `between` takes exactly two bounds, the others a bound or a non-empty list of them. */
const isBuildableRange = (op: string, value: unknown): boolean => {
	if (op === 'between') {
		return Array.isArray(value) && value.length === 2 && value.every(isBound);
	}

	return Array.isArray(value) ? value.length > 0 && value.every(isBound) : isBound(value);
};

/** A bound as `SqonSchema` holds it: a `Date` as its ISO 8601 string, and anything else as given. */
const toSchemaBound = (bound: unknown): unknown => (bound instanceof Date ? bound.toISOString() : bound);

/** @throws {TypeError} unless `fieldName` is a non-empty string. */
const assertFieldName: (fieldName: unknown) => asserts fieldName is string = (fieldName) => {
	if (isNonEmptyString(fieldName)) {
		return;
	}

	throw new TypeError("A filter's fieldName must be a non-empty string.");
};

/** @throws {TypeError} unless `pivot` is absent, `null`, or a string naming a nested field. */
const assertPivot: (pivot: unknown) => asserts pivot is string | null | undefined = (pivot) => {
	if (pivot === undefined || pivot === null || typeof pivot === 'string') {
		return;
	}

	throw new TypeError('A pivot must be a string naming a nested field, or null for none.');
};

/** @throws {TypeError} unless `op` is one of the field operators `setFilter` builds. */
const assertSetFilterOp: (op: unknown) => asserts op is SqonFieldFilterKey = (op) => {
	if (typeof op === 'string' && FIELD_FILTER_OPS.has(op)) {
		return;
	}

	throw new TypeError("setFilter's op must be one of all, between, gt, gte, in, lt, lte, not-in or some-not-in.");
};

/** @throws {RangeError} when a range operator's value is not a bound, or `between` is not given exactly two. */
const toRangeValue = (op: string, value: unknown): unknown => {
	if (isBuildableRange(op, value)) {
		return Array.isArray(value) ? value.map(toSchemaBound) : toSchemaBound(value);
	}

	throw new RangeError(
		op === 'between'
			? 'between takes exactly two bounds, each a finite number, a non-empty string such as a date, or a valid Date.'
			: `A ${op} bound must be a finite number, a non-empty string such as a date, or a valid Date.`,
	);
};

/**
 * @throws {TypeError} when a value is not a string, a finite number or a boolean.
 * @throws {RangeError} when an `all` lists no value.
 */
const toListedValues = (op: string, value: unknown): SqonScalar[] => {
	const values: unknown[] = asArray(value);

	if (values.every(isScalar)) {
		if (op === 'all' && values.length === 0) {
			throw new RangeError('An all filter takes at least one value.');
		}

		return values;
	}

	throw new TypeError("Each value in a filter's value list must be a string, a finite number or a boolean.");
};

/**
 * Builds a leaf for one of the operators in `FIELD_FILTER_OPS`, holding only what `SqonSchema` accepts.
 *
 * @throws {TypeError} when `fieldName` is not a non-empty string, or a listed value is not a string, a finite number or a boolean.
 * @throws {RangeError} when an `all` lists no value, a range operator's value is not a bound, or `between` is not given exactly two.
 */
const makeFieldLeaf = (op: string, fieldName: unknown, value: unknown): SqonNode => {
	assertFieldName(fieldName);
	const content = { fieldName, value: RANGE_BOUND_OPS.has(op) ? toRangeValue(op, value) : toListedValues(op, value) };

	// `op` first, as every node the builder writes holds it, so `toString` gives the same text for the same SQON.
	return { op, content } as unknown as SqonNode;
};

/** @throws {TypeError} unless `fieldNames` lists at least one non-empty string, and `value` is a non-empty string. */
const makeWildcardLeaf = (fieldNames: unknown, value: unknown): SqonNode => {
	const names: unknown[] = asArray(fieldNames);

	if (names.length > 0 && names.every(isNonEmptyString)) {
		if (isNonEmptyString(value)) {
			return { op: 'wildcard', content: { fieldNames: names, value } };
		}

		throw new TypeError("A wildcard filter's pattern must be a non-empty string.");
	}

	throw new TypeError("A wildcard filter's fieldNames must list at least one field name, each a non-empty string.");
};

/**
 * `node` read whole, as a list holding it alone: a reading's first visit is its root, typed.
 *
 * @throws {SqonReadError} for a node `SqonSchema` refuses, naming the rule broken and where, counted from that node.
 */
const asCheckedNode = (node: unknown): SqonNode[] => {
	const { visits } = readSqon(node);
	return visits.slice(0, 1).map((visit) => visit.node);
};

/**
 * The nodes given to `and`, `or` or `not`, each read whole.
 *
 * @throws {SqonReadError} for a node `SqonSchema` refuses, naming the rule broken and where, counted from that node.
 */
const toCheckedNodes = (content: unknown): SqonNode[] => asArray(content).flatMap(asCheckedNode);

/** @throws {RangeError} when `sqon` nests deeper than `SqonSchema` accepts. */
const withinDepth = (sqon: SqonNode): SqonNode => {
	if (checkSqonDepth(sqon)) {
		return sqon;
	}

	throw new RangeError(
		`A SQON may nest at most ${SQON_MAX_DEPTH} JSON levels deep, about twice its number of nested groups, and this one would nest deeper.`,
	);
};

/**
 * True when the builder holds no clause yet: its empty start, or a group whose last clause a removal
 * took. Whatever its op or pivot, combining with it yields just the incoming content.
 */
const holdsNoClause = (node: SqonNode): boolean => isGroupNode(node) && node.content.length === 0;

/**
 * Joins `incoming` to `current` under `op`. A pivot scopes the incoming nodes only: they go in a group of their own
 * under it, beside the conditions `current` holds, which stay outside it. On a builder holding no clause, the
 * incoming nodes are the whole value, under the pivot.
 */
const combine = (
	op: 'and' | 'or',
	current: SqonNode,
	incoming: readonly SqonNode[],
	pivot?: string | null,
): SqonCombination => {
	if (holdsNoClause(current)) {
		return { op, content: [...incoming], ...(pivot === undefined ? {} : { pivot }) };
	}

	const added = typeof pivot === 'string' && incoming.length > 0 ? [{ op, content: [...incoming], pivot }] : incoming;

	return isGroupNode(current) && current.op === op && isUnpivoted(current)
		? { op, content: [...current.content, ...added] }
		: { op, content: [current, ...added] };
};

/**
 * A chainable builder for constructing SQON queries programmatically.
 * Obtain an instance via the `SQON` factory (e.g. `SQON.in(...)`, `SQON.from(...)`, `SQON.empty()`).
 * Call `toValue()` to extract the underlying `SqonNode` for serialization or use in a query.
 *
 * Every method returns a value `SqonSchema` accepts, or throws a refusal naming the rule broken: a `TypeError` or
 * `RangeError` for an argument, a `SqonReadError` for a node given to `and`, `or` or `not`, and a `RangeError`
 * when the result would nest deeper than `SQON_MAX_DEPTH` JSON levels.
 */
export type SqonBuilderHandle = {
	/**
	 * Combine the current SQON with `content` using an `and` operator. A `pivot` scopes `content` only: it goes in a
	 * pivoted `and` of its own, beside the conditions already held, which the pivot never reaches.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	and: (content: SqonNode | SqonNode[], pivot?: string) => SqonBuilderHandle;
	/**
	 * Negate `content` and combine with the current SQON under an `and`. A `pivot` goes on the `not`.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	not: (content: SqonNode | SqonNode[], pivot?: string) => SqonBuilderHandle;
	/**
	 * Combine the current SQON with `content` using an `or` operator. A `pivot` scopes `content` only: it goes in a
	 * pivoted `or` of its own, beside the conditions already held, which the pivot never reaches.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	or: (content: SqonNode | SqonNode[], pivot?: string) => SqonBuilderHandle;

	/**
	 * Add an `all` filter requiring every listed value to be present on `fieldName`.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 * @throws {RangeError} when `value` lists no value.
	 */
	all: (fieldName: string, value: SqonScalar[]) => SqonBuilderHandle;
	/**
	 * Add a `between` filter on `fieldName` with an inclusive `[min, max]` range. A `Date` bound is written as its
	 * ISO 8601 string. Multiple `between` filters on the same field are kept as separate clauses (non-reducible).
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} unless `value` is a pair of bounds; a boolean, an empty string, a number that is not finite or an invalid `Date` cannot bound a range.
	 */
	between: (fieldName: string, value: [SqonScalar | Date, SqonScalar | Date]) => SqonBuilderHandle;
	/**
	 * Add a `gt` (greater-than) filter on `fieldName`. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	gt: (fieldName: string, value: SqonScalar | Date) => SqonBuilderHandle;
	/**
	 * Add a `gte` (greater-than-or-equal) filter on `fieldName`. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	gte: (fieldName: string, value: SqonScalar | Date) => SqonBuilderHandle;
	/**
	 * Add an `in` filter for `fieldName` with the given value(s).
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	in: (fieldName: string, value: SqonScalarOrArray) => SqonBuilderHandle;
	/**
	 * Add an `lt` (less-than) filter on `fieldName`. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	lt: (fieldName: string, value: SqonScalar | Date) => SqonBuilderHandle;
	/**
	 * Add an `lte` (less-than-or-equal) filter on `fieldName`. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	lte: (fieldName: string, value: SqonScalar | Date) => SqonBuilderHandle;
	/**
	 * Add a `not-in` filter for `fieldName` with the given value(s).
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	notIn: (fieldName: string, value: SqonScalarOrArray) => SqonBuilderHandle;
	/**
	 * Add a `some-not-in` filter for `fieldName` with the given value(s).
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	someNotIn: (fieldName: string, value: SqonScalarOrArray) => SqonBuilderHandle;
	/**
	 * Add a wildcard text filter across one or more field names.
	 * Translates to a case-insensitive ES/OS wildcard query; use `*` in `value` for substring matching.
	 * `fieldNames` may be a single string or an array of strings.
	 *
	 * @throws {TypeError} unless `fieldNames` lists at least one non-empty field name and `value` is a non-empty string.
	 */
	wildcard: (fieldNames: string | string[], value: string) => SqonBuilderHandle;

	/**
	 * Remove filters on `fieldName`, of `op` when given, from the root conjuncts: the members of a root `and`
	 * without a pivot, or the root itself when it is a filter. Any other root, such as an `or`, a `not` or a
	 * pivoted group, is left whole, and so is every filter nested in a root conjunct. Matches pivoted and
	 * unpivoted filters alike: a bulk, field-scoped removal. Use `removeExactFilter` to target one pivot.
	 *
	 * - `removeFilter('field')`: removes every filter on `field`
	 * - `removeFilter('field', 'in')`: removes every `in` filter on `field`
	 * - `removeFilter('field', 'in', ['x'])`: removes `'x'` from each `in` filter on `field`, leaving its other
	 *   values. A filter goes when the call names every value it holds, whatever else it names. A filter holding
	 *   no value, such as a `matchNothing` deny, is never removed by a call naming values, even none; only the two
	 *   forms above remove it. A range or `between` filter keeps every bound unless the call names them all.
	 */
	removeFilter: (fieldName: string, op?: SqonFieldFilterKey, value?: SqonScalarOrArray) => SqonBuilderHandle;

	/**
	 * Remove a field filter that exactly matches the given node's `op`, `fieldName`, `pivot`, and value set
	 * (value order is ignored), from the root conjuncts as `removeFilter` reads them. Any other root is left whole.
	 *
	 * @throws {TypeError} when `filter` is not a field filter, a leaf naming its field with `content.fieldName`.
	 */
	removeExactFilter: (filter: SqonFieldFilter) => SqonBuilderHandle;

	/**
	 * Add or replace an unpivoted field filter, always narrowing the match. When the current SQON is an
	 * unpivoted `and`, an unpivoted filter among its conditions with the same `fieldName` and `op` is
	 * replaced; otherwise the new filter is appended to it. Any other root, such as an `or`, a `not`, a
	 * pivoted group or a filter on another field, is one condition: it is kept whole, in an `and` with
	 * the new filter. Never touches a pivoted filter on the same field and op: this always constructs
	 * an unpivoted leaf, so replacing a pivoted one would silently drop its nested scope.
	 *
	 * @throws {TypeError} when `op` is not one of the operators in the type map, `fieldName` is not a non-empty
	 *   string, or a listed value is not a string, a finite number or a boolean.
	 * @throws {RangeError} when `op` is `all` and `value` lists no value, or when `op` is `gt`, `gte`, `lt`, `lte`
	 *   or `between` and `value` cannot bound it: a boolean, an empty string, a number that is not finite or an
	 *   invalid `Date`, or for `between` anything but a pair of bounds.
	 */
	setFilter: <K extends SqonFieldFilterKey>(
		fieldName: string,
		op: K,
		value: SqonFieldFilterTypeMap[K],
	) => SqonBuilderHandle;

	/** Returns a JSON string of the underlying `SqonNode`. */
	toString: () => string;
	/** Returns the underlying `SqonNode`. The returned value has no builder methods attached. */
	toValue: () => SqonNode;
};

const createBuilder = (sqon: SqonNode): SqonBuilderHandle => {
	const _sqon = withinDepth(reduceSqon(sqon));

	const toValue = (): SqonNode => _sqon;
	const toString = (): string => JSON.stringify(_sqon);

	const join = (op: 'and' | 'or', nodes: readonly SqonNode[], pivot?: string | null): SqonBuilderHandle =>
		createBuilder(combine(op, _sqon, nodes, pivot));

	const and = (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle => {
		assertPivot(pivot);
		return join('and', toCheckedNodes(content), pivot);
	};

	const not = (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle => {
		assertPivot(pivot);
		const notNode: SqonCombination = {
			op: 'not',
			content: toCheckedNodes(content),
			...(pivot === undefined ? {} : { pivot }),
		};
		return join('and', [notNode]);
	};

	const or = (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle => {
		assertPivot(pivot);
		return join('or', toCheckedNodes(content), pivot);
	};

	const addLeaf = (op: SqonFieldFilterKey, fieldName: string, value: unknown): SqonBuilderHandle =>
		join('and', [makeFieldLeaf(op, fieldName, value)]);

	const allFilter = (fieldName: string, value: SqonScalar[]): SqonBuilderHandle => addLeaf('all', fieldName, value);

	const between = (fieldName: string, value: [SqonScalar | Date, SqonScalar | Date]): SqonBuilderHandle =>
		addLeaf('between', fieldName, value);

	const gt = (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle => addLeaf('gt', fieldName, value);

	const gte = (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle => addLeaf('gte', fieldName, value);

	const inFilter = (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		addLeaf('in', fieldName, value);

	const lt = (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle => addLeaf('lt', fieldName, value);

	const lte = (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle => addLeaf('lte', fieldName, value);

	const notIn = (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		addLeaf('not-in', fieldName, value);

	const someNotIn = (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		addLeaf('some-not-in', fieldName, value);

	const wildcard = (fieldNames: string | string[], value: string): SqonBuilderHandle =>
		join('and', [makeWildcardLeaf(fieldNames, value)]);

	const removeExactFilter = (filter: SqonFieldFilter): SqonBuilderHandle => {
		if (typeof filter === 'object' && filter !== null && isFieldFilter(filter)) {
			const isMatch = (node: SqonNode): boolean => isFieldFilter(node) && checkMatchingFilter(node, filter);

			if (isUnpivotedAnd(_sqon)) {
				return createBuilder({ ..._sqon, content: _sqon.content.filter((child) => !isMatch(child)) });
			}

			return createBuilder(isMatch(_sqon) ? emptySqon() : _sqon);
		}

		throw new TypeError('removeExactFilter takes a field filter: a leaf naming its field with content.fieldName.');
	};

	const removeFilter = (fieldName: string, op?: SqonFieldFilterKey, value?: SqonScalarOrArray): SqonBuilderHandle => {
		const isTarget = (node: SqonNode): node is SqonFieldFilter =>
			isFieldFilter(node) && node.content.fieldName === fieldName && (op === undefined || node.op === op);

		// What stays of a targeted filter: nothing, the filter as it was, or the filter holding the values not named.
		const remainderOf = (filter: SqonFieldFilter): readonly SqonNode[] => {
			if (value === undefined) {
				return [];
			}

			const held = asArray(filter.content.value);
			const named = asArray(value);
			const remaining = held.filter((heldValue) => !named.includes(heldValue));

			// Nothing named is held. This keeps a filter holding no value, a match-none deny, whatever values are named.
			if (remaining.length === held.length) {
				return [filter];
			}

			if (remaining.length === 0) {
				return [];
			}

			// Only a list of values can lose some of them; a range keeps every bound unless all are named.
			return ARRAY_VALUE_OPS.has(filter.op)
				? [{ ...filter, content: { ...filter.content, value: remaining } } as unknown as SqonNode]
				: [filter];
		};

		if (isUnpivotedAnd(_sqon)) {
			return createBuilder({
				..._sqon,
				content: _sqon.content.flatMap((child) => (isTarget(child) ? remainderOf(child) : [child])),
			});
		}

		if (isTarget(_sqon)) {
			const [remainder = emptySqon()] = remainderOf(_sqon);
			return createBuilder(remainder);
		}

		return createBuilder(_sqon);
	};

	const setFilter = <K extends SqonFieldFilterKey>(
		fieldName: string,
		op: K,
		value: SqonFieldFilterTypeMap[K],
	): SqonBuilderHandle => {
		assertSetFilterOp(op);
		const newLeaf = makeFieldLeaf(op, fieldName, value);

		// newLeaf is always unpivoted, so only an equally-unpivoted existing filter is the same target.
		const matchesTarget = (node: SqonNode): boolean =>
			isFieldFilter(node) && node.op === op && node.content.fieldName === fieldName && isUnpivoted(node);

		// Only an unpivoted and's children are conditions that all must hold, so only they can be replaced. Any
		// other root, such as an or, a not, a pivoted group or a filter on another field, is one condition kept whole
		// beside the new filter.
		if (isUnpivotedAnd(_sqon)) {
			const content = _sqon.content.some(matchesTarget)
				? _sqon.content.map((child) => (matchesTarget(child) ? newLeaf : child))
				: [..._sqon.content, newLeaf];

			return createBuilder({ ..._sqon, content });
		}

		if (matchesTarget(_sqon)) {
			return createBuilder(newLeaf);
		}

		return join('and', [newLeaf]);
	};

	return {
		and,
		not,
		or,

		all: allFilter,
		between,
		gt,
		gte,
		in: inFilter,
		lt,
		lte,
		notIn,
		someNotIn,
		wildcard,

		removeExactFilter,
		removeFilter,
		setFilter,

		toString,
		toValue,
	};
};

/**
 * Factory for building SQON queries programmatically.
 *
 * Static methods start a new query from an empty state or from an existing `SqonNode`.
 * Each method returns a `SqonBuilderHandle` you can chain further operations on.
 * Call `.toValue()` to extract the underlying `SqonNode` when the query is ready.
 *
 * **Prefer `SqonNode` in function signatures.** Accept and return `SqonNode` at API boundaries;
 * use `SqonBuilder` locally within a function to compose or modify the node.
 * See the README for the recommended usage pattern.
 *
 * @see SqonBuilderHandle - type for the chainable handle returned by factory methods
 * @see SqonNode - the plain data type to use in function signatures
 *
 * @example
 * ```ts
 * import { SqonBuilder, type SqonNode } from '@overture-stack/sqon';
 *
 * function addStatusFilter(sqon: SqonNode): SqonNode {
 *   return SqonBuilder.from(sqon).in('status', ['active']).toValue();
 * }
 * ```
 */
export const SqonBuilder = {
	/**
	 * Parse an unknown value (object or JSON string) as a SQON and return a builder. Throws `ZodError` if invalid.
	 * Operator aliases (e.g. `=`, `>=`, `filter`) are normalized to their canonical form (`in`, `gte`, `wildcard`)
	 * before the builder ever sees them, so every leaf's `.op` downstream is guaranteed canonical.
	 */
	from: (input: unknown): SqonBuilderHandle => {
		const parsed = typeof input === 'string' ? JSON.parse(input) : input;
		return createBuilder(normalizeSqonNode(SqonSchema.parse(parsed)));
	},

	/**
	 * Start a builder from an empty and-combination, which is no filter yet: the first clause or
	 * combination added becomes the whole value, whichever of `and`, `or` or `not` adds it. The same
	 * holds for a builder whose last filter was removed, and for one that `from()` built from an empty group.
	 */
	empty: (): SqonBuilderHandle => createBuilder(emptySqon()),

	/**
	 * Start a builder with a match-none filter: an `in` filter on `fieldName` with an empty value
	 * list. This is a leaf, and the builder's reduction never drops a leaf, so this value is stable
	 * under composition and reduction.
	 *
	 * `fieldName` has no effect on the result: an empty `in` matches nothing regardless of which
	 * field it names, including one absent from the mapping. A field name is still required, since
	 * every leaf operator needs one; pick any field already in the mapping.
	 *
	 * Use this to express "match nothing" rather than constructing it by hand as a negated empty
	 * combination.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 */
	matchNothing: (fieldName: string): SqonBuilderHandle => createBuilder(emptySqon()).in(fieldName, []),

	/**
	 * Start a builder from an `and` combination wrapping the given content, under `pivot` when given.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	and: (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle =>
		createBuilder(emptySqon()).and(content, pivot),

	/**
	 * Start a builder from an `or` combination wrapping the given content, under `pivot` when given.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	or: (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle =>
		createBuilder(emptySqon()).or(content, pivot),

	/**
	 * Start a builder from a `not` combination wrapping the given content, under `pivot` when given.
	 *
	 * @throws {SqonReadError} when a node of `content` is one `SqonSchema` refuses.
	 * @throws {TypeError} when `pivot` is neither a string nor `null`.
	 */
	not: (content: SqonNode | SqonNode[], pivot?: string): SqonBuilderHandle =>
		createBuilder(emptySqon()).not(content, pivot),

	/**
	 * Start a builder with an `in` filter.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	in: (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		createBuilder(emptySqon()).in(fieldName, value),

	/**
	 * Start a builder with a `not-in` filter.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	notIn: (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		createBuilder(emptySqon()).notIn(fieldName, value),

	/**
	 * Start a builder with a `some-not-in` filter.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 */
	someNotIn: (fieldName: string, value: SqonScalarOrArray): SqonBuilderHandle =>
		createBuilder(emptySqon()).someNotIn(fieldName, value),

	/**
	 * Start a builder with an `all` filter.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string, or a value is not a string, a finite number or a boolean.
	 * @throws {RangeError} when `value` lists no value.
	 */
	all: (fieldName: string, value: SqonScalar[]): SqonBuilderHandle =>
		createBuilder(emptySqon()).all(fieldName, value),

	/**
	 * Start a builder with a `gt` filter. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	gt: (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle =>
		createBuilder(emptySqon()).gt(fieldName, value),

	/**
	 * Start a builder with a `gte` filter. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	gte: (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle =>
		createBuilder(emptySqon()).gte(fieldName, value),

	/**
	 * Start a builder with an `lt` filter. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	lt: (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle =>
		createBuilder(emptySqon()).lt(fieldName, value),

	/**
	 * Start a builder with an `lte` filter. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} when `value` cannot bound a range: a boolean, an empty string, a number that is not finite, or an invalid `Date`.
	 */
	lte: (fieldName: string, value: SqonScalar | Date): SqonBuilderHandle =>
		createBuilder(emptySqon()).lte(fieldName, value),

	/**
	 * Start a builder with a `between` filter. A `Date` bound is written as its ISO 8601 string.
	 *
	 * @throws {TypeError} when `fieldName` is not a non-empty string.
	 * @throws {RangeError} unless `value` is a pair of bounds; a boolean, an empty string, a number that is not finite or an invalid `Date` cannot bound a range.
	 */
	between: (fieldName: string, value: [SqonScalar | Date, SqonScalar | Date]): SqonBuilderHandle =>
		createBuilder(emptySqon()).between(fieldName, value),

	/**
	 * Start a builder with a wildcard text filter.
	 * Translates to a case-insensitive ES/OS wildcard query; use `*` in `value` for substring matching.
	 * `fieldNames` may be a single string or an array of strings.
	 *
	 * @throws {TypeError} unless `fieldNames` lists at least one non-empty field name and `value` is a non-empty string.
	 */
	wildcard: (fieldNames: string | string[], value: string): SqonBuilderHandle =>
		createBuilder(emptySqon()).wildcard(fieldNames, value),

	/**
	 * Start a builder from an empty state and apply `setFilter`.
	 *
	 * @throws {TypeError} when `op` is not one of the operators in the type map, `fieldName` is not a non-empty
	 *   string, or a listed value is not a string, a finite number or a boolean.
	 * @throws {RangeError} when `op` is `all` and `value` lists no value, or when `op` is `gt`, `gte`, `lt`, `lte`
	 *   or `between` and `value` cannot bound it: a boolean, an empty string, a number that is not finite or an
	 *   invalid `Date`, or for `between` anything but a pair of bounds.
	 */
	setFilter: <K extends SqonFieldFilterKey>(
		fieldName: string,
		op: K,
		value: SqonFieldFilterTypeMap[K],
	): SqonBuilderHandle => createBuilder(emptySqon()).setFilter(fieldName, op, value),
};

/**
 * The type of the `SqonBuilder` factory. Annotate a variable with this only when you need to
 * hold or pass the factory itself (e.g. dependency injection). For the chainable handles returned
 * by factory methods, use `SqonBuilderHandle`. For the plain data type, use `SqonNode`.
 */
export type SqonBuilder = typeof SqonBuilder;
