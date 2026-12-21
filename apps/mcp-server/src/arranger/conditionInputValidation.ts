import { normalizeSqonOp, type SqonAcceptedOp } from '@overture-stack/sqon';

import { checkFieldOperator, type CatalogueQueryContext } from './queryValidation.js';

/**
 * A `build_sqon` condition naming one field, after Zod parsing and before it is folded into a SQON.
 */
export type SqonScalarConditionInput = {
	fieldName: string;
	operator: string;
	value: unknown;
	negate?: boolean;
};

/**
 * A `build_sqon` text-search condition, which names several fields at once and matches a document when
 * any one of them matches. `fieldNames` (plural) is what distinguishes it from a scalar condition, in
 * the tool input and in the SQON condition it becomes.
 */
export type SqonTextConditionInput = {
	fieldNames: string[];
	operator: string;
	value: unknown;
	negate?: boolean;
};

export type SqonConditionInput = SqonScalarConditionInput | SqonTextConditionInput;

/**
 * Operators that already express exclusion, so `negate: true` on them is a double negative.
 */
const SELF_NEGATING_OPERATORS = new Set(['not-in', 'some-not-in']);

/**
 * Operators whose value is compared as a range, and so must match the field's value type.
 */
const RANGE_OPERATORS = new Set(['gt', 'gte', 'lt', 'lte', 'between']);

/**
 * Operators whose values Arranger matches as whole terms, and where an asterisk therefore changes
 * how the query runs rather than what it matches.
 */
const TERM_MATCHING_OPERATORS = new Set(['in', 'not-in', 'some-not-in', 'all']);

const isTextCondition = (condition: SqonConditionInput): condition is SqonTextConditionInput =>
	'fieldNames' in condition;

/**
 * Validates the fields a text-search condition names, reporting every one that fails rather than the
 * first. A text-search condition spans several fields but is still one condition, so a single message
 * listing each failure keeps the batch readable: one broken condition reads as one broken condition,
 * however many of its fields are at fault.
 * @param fieldNames - The fields the condition searches across.
 * @param operator - The operator as submitted, used in the message so it matches what was written.
 * @param canonicalOperator - The same operator, normalized, for checking against the catalogue.
 * @param context - Catalogue fields and per-type operator rules from introspection.
 * @returns One message covering every invalid field, or undefined when all of them are valid.
 */
const validateFieldNames = (
	fieldNames: string[],
	operator: string,
	canonicalOperator: string,
	context: CatalogueQueryContext,
): string | undefined => {
	const problems = fieldNames.flatMap((fieldName) => {
		const problem = checkFieldOperator(fieldName, canonicalOperator, context);
		if (problem === undefined) {
			return [];
		}

		return [
			problem.kind === 'unknown-field'
				? `unknown field "${fieldName}"`
				: `operator "${operator}" is not valid for field "${fieldName}" (type "${problem.fieldType}"), which accepts: ${problem.validOperators.join(', ')}`,
		];
	});

	if (problems.length === 0) {
		return undefined;
	}

	return `${problems.join('; ')}. Use get_catalogue_fields to list valid field names and the operators each field type accepts; do not guess.`;
};

/**
 * Validates one condition against the catalogue, returning the first problem found or `undefined`
 * when the condition is valid. Ordered cheapest-first, and stops at the first failure: a condition with
 * two problems is fixed by re-reading the same field metadata either way, and two messages for one
 * condition reads as two broken conditions.
 * @remarks Every message returned here is a sentence fragment completing the `conditions[i]: ` prefix
 * added by `validateConditionInputs`, so none of them capitalize their first word.
 * @param condition - `build_sqon` condition to be validated
 * @param context - the relevant catalogue's fields, including their types and valid SQON operators
 * @returns The first validation error found, or undefined if the condition is valid.
 */
const validateConditionInput = (condition: SqonConditionInput, context: CatalogueQueryContext): string | undefined => {
	const { negate, operator, value } = condition;

	if (negate === true && SELF_NEGATING_OPERATORS.has(operator)) {
		return `"${operator}" already means "not equal to", so combining it with negate: true is a double negative. Drop negate, or switch to "in" if you meant to include these values rather than exclude them.`;
	}

	// Normalizing both sides matches validateCondition in queryValidation.ts. The input enum is
	// canonical-only, so the condition operator is already canonical; the introspected list is not,
	// because the GraphQL router still advertises the legacy `filter` name (tracked tech-debt).
	const canonicalOperator = normalizeSqonOp(operator as SqonAcceptedOp);

	// An asterisk in a term-matched value is not matched literally: the GraphQL router routes such a
	// value to a regex query instead of a terms query, so the model gets substring behaviour it did
	// not ask for and cannot see. `wildcard` is the operator that expresses this deliberately.
	if (TERM_MATCHING_OPERATORS.has(canonicalOperator)) {
		const values = Array.isArray(value) ? value : [value];
		const asterisked = values.find((entry) => typeof entry === 'string' && entry.includes('*'));
		if (asterisked !== undefined) {
			return `value "${String(asterisked)}" contains "*", which Arranger runs as a regular expression rather than matching the value literally. For substring search use the "wildcard" operator with fieldNames; for an exact match, drop the "*".`;
		}
	}

	if (isTextCondition(condition)) {
		return validateFieldNames(condition.fieldNames, operator, canonicalOperator, context);
	}

	const { fieldName } = condition;
	const problem = checkFieldOperator(fieldName, canonicalOperator, context);
	if (problem?.kind === 'unknown-field') {
		return `unknown field "${fieldName}". Use get_catalogue_fields to list valid field names; do not guess.`;
	}
	if (problem?.kind === 'invalid-operator') {
		return `operator "${operator}" is not valid for field "${fieldName}" (type "${problem.fieldType}"). Valid operators for this field: ${problem.validOperators.join(', ')}.`;
	}

	const fieldType = context.fields[fieldName]?.type;

	// A range bound on a non-date field is numeric. A quoted number passes both the input schema
	// and the SQON schema, then relies on ES/OS numeric coercion, which a mapping can turn off.
	// Rejecting it here is safer than depending on a per-deployment mapping setting.
	if (RANGE_OPERATORS.has(canonicalOperator) && fieldType !== 'date') {
		const bounds = Array.isArray(value) ? value : [value];
		if (bounds.some((bound) => typeof bound !== 'number')) {
			return `operator "${operator}" on field "${fieldName}" (type "${fieldType}") needs a number, not a quoted string. Quote a bound only for a date field.`;
		}
	}

	// An empty string bounds nothing, and the SQON builder refuses it, so it is reported here with the
	// condition it belongs to.
	if (RANGE_OPERATORS.has(canonicalOperator) && fieldType === 'date') {
		const bounds = Array.isArray(value) ? value : [value];
		if (bounds.some((bound) => bound === '')) {
			return `operator "${operator}" on field "${fieldName}" (type "date") needs a date for every bound, not an empty string.`;
		}
	}

	if (canonicalOperator === 'between' && Array.isArray(value)) {
		const [min, max] = value;
		if (typeof min === 'number' && typeof max === 'number' && min > max) {
			return `"between" takes [min, max] in ascending order, but got [${min}, ${max}]. Swap the two values.`;
		}
	}

	return undefined;
};

/**
 * Validates every condition in a `build_sqon` batch, reporting one error per invalid condition rather
 * than stopping at the first.
 * @param conditions - Parsed conditions, in the order supplied.
 * @param context - Catalogue fields and per-type operator rules from introspection.
 * @returns One `conditions[i]: ...` message per invalid condition; empty when the batch is valid.
 */
export const validateConditionInputs = (conditions: SqonConditionInput[], context: CatalogueQueryContext): string[] =>
	conditions.flatMap((condition, index) => {
		const error = validateConditionInput(condition, context);
		return error ? [`conditions[${index}]: ${error}`] : [];
	});
