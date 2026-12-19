/* @flow */
import { foldSqon, isSqonOpAlias, readSqon, SQON_OP_ALIASES, SqonReadError } from '@overture-stack/sqon';

import { parseSQONParam } from '../utils/uri/index.js';

// import type {
//   TValueContent,
//   TValueSQON,
//   TGroupContent,
//   TGroupSQON,
//   TMergeSQON,
//   TCombineValues,
//   TMergeFns,
//   TMergeQuery,
//   TSortSQON,
//   TFilterByAllowlist,
//   TRemoveSQON,
// } from './types';

// An operator in its canonical form, lower-cased as these helpers always compared them, so that `=` and `in`
// are the same operator. Anything that isn't an operator SQON knows, such as a missing one, comes back
// lower-cased but otherwise unchanged.
const canonicalOp = (op) => {
	const lowerCased = typeof op === 'string' ? op.toLowerCase() : op;
	return isSqonOpAlias(lowerCased) ? SQON_OP_ALIASES[lowerCased] : lowerCased;
};

// A node that groups other nodes, as opposed to one condition on a field.
const isGroup = (node) => Array.isArray(node?.content);

/**
 * The conditions a SQON requires all at once, which is what the merge helpers below combine: the content of a
 * root `and` (copied, so sorting it never reorders the SQON given), or the SQON itself when it is one condition,
 * an `or`, a `not` or a pivoted group. A SQON that requires nothing, such as `null`, `{}` or an empty group, has
 * none.
 */
const conjunctsOf = (sqon) => {
	if (!sqon || typeof sqon !== 'object') return [];
	if (!isGroup(sqon)) return Object.keys(sqon).length ? [sqon] : [];
	if (sqon.content.length === 0) return [];
	return sqon.op === 'and' && !sqon.pivot ? [...sqon.content] : [sqon];
};

function compareTerms(a, b) {
	return (
		!isGroup(a) &&
		!isGroup(b) &&
		canonicalOp(a.op) === canonicalOp(b.op) &&
		(a.content.fieldName ? a.content.fieldName === b.content.fieldName : a.content.entity === b.content.entity)
	);
}

// const sortSQON: TSortSQON = (a, b) => {
const sortSQON = (a, b) => {
	if (a.content.fieldName && b.content.fieldName) {
		return a.content.fieldName.localeCompare(b.content.fieldName);
	} else if (a.content.fieldName || b.content.fieldName) {
		return a.content.fieldName ? -1 : 1;
	} else {
		return 0;
	}
};

// export const combineValues: TCombineValues = (x, y) => {
export const combineValues = (x, y) => {
	const xValue = [].concat(x.content.value || []);
	const yValue = [].concat(y.content.value || []);

	if (xValue.length === 0 && yValue.length === 0) return null;
	if (xValue.length === 0) return y;
	if (yValue.length === 0) return x;

	const merged = {
		op: x.op,
		content: {
			fieldName: x.content.fieldName,
			value: xValue
				.reduce((acc, v) => {
					if (acc.includes(v)) return acc.filter((f) => f !== v);
					return [...acc, v];
				}, yValue)
				.sort(),
		},
	};

	return merged.content.value.length ? merged : null;
};

// export const addInValue: TCombineValues = (x, y) => {
export const addInValue = (x, y) => {
	const xValue = [].concat(x.content.value || []);
	const yValue = [].concat(y.content.value || []);

	if (xValue.length === 0 && yValue.length === 0) return null;
	if (xValue.length === 0) return y;
	if (yValue.length === 0) return x;

	const merged = {
		op: 'in',
		content: {
			fieldName: x.content.fieldName,
			value: xValue
				.reduce((acc, v) => {
					if (acc.includes(v)) return acc;
					return [...acc, v];
				}, yValue)
				.sort(),
		},
	};

	return merged.content.value.length ? merged : null;
};

// export const toggleSQON: TMergeSQON = (q, ctxq) => {
export const toggleSQON = (q, ctxq) => {
	if (!ctxq && !q) return null;
	if (!ctxq) return q;
	if (!q) return ctxq;

	const merged = {
		op: 'and',
		content: conjunctsOf(ctxq)
			.reduce((acc, ctx) => {
				const found = acc.find((a) => compareTerms(a, ctx));
				if (!found) return [...acc, ctx];
				return [...acc.filter((y) => !compareTerms(y, found)), combineValues(found, ctx)].filter(Boolean);
			}, conjunctsOf(q))
			.sort(sortSQON),
	};

	return merged.content.length ? merged : null;
};

// export const replaceSQON: TMergeSQON = (q, ctxq) => {
export const replaceSQON = (q, ctxq) => {
	if (!ctxq && !q) return null;
	if (!ctxq) return q;
	if (!q) return ctxq;

	const merged = {
		op: 'and',
		content: conjunctsOf(ctxq)
			.reduce((acc, ctx) => {
				const found = acc.find((a) => compareTerms(a, ctx));
				if (!found) return [...acc, ctx];
				return acc;
			}, conjunctsOf(q))
			.sort(sortSQON),
	};

	return merged.content.length ? merged : null;
};

// export const addInSQON: TMergeSQON = (q, ctxq) => {
export const addInSQON = (q, ctxq) => {
	if (!ctxq && !q) return null;
	if (!ctxq) return q;
	if (!q) return ctxq;

	const merged = {
		op: 'and',
		content: conjunctsOf(ctxq)
			.reduce((acc, ctx) => {
				const found = acc.find((a) => compareTerms(a, ctx));
				if (!found) return [...acc, ctx];
				return [
					...acc.filter((y) => isGroup(y) || y.content.fieldName !== found.content.fieldName),
					addInValue(found, ctx),
				].filter(Boolean);
			}, conjunctsOf(q))
			.sort(sortSQON),
	};

	return merged.content.length ? merged : null;
};

// export const replaceFieldSQON: TMergeSQON = (fieldName, q, ctxq) => {
export const replaceFieldSQON = (fieldName, q, ctxq) => {
	if (!ctxq && !q) return null;
	if (!ctxq) return q;
	if (!q) return ctxq;

	const merged = {
		op: 'and',
		content: conjunctsOf(ctxq)
			.filter((condition) => condition?.content?.fieldName !== fieldName)
			.concat(conjunctsOf(q))
			.sort(sortSQON),
	};

	return merged.content.length ? merged : null;
};

// export const replaceFilterSQON: TMergeSQON = (q, ctxq) => {
export const isWildcardFilter = (op) => op === 'wildcard' || op === 'filter';

export const replaceFilterSQON = (q, ctxq) => {
	const newConjuncts = conjunctsOf(q);
	const { entity, fieldNames, value } = newConjuncts[0]?.content || {};
	const merged = {
		op: 'and',
		content: [
			...conjunctsOf(ctxq).filter((x) =>
				entity ? !(isWildcardFilter(x.op) && x.content.entity === entity) : !isWildcardFilter(x.op),
			),
			...(!fieldNames?.length || !value?.length ? [] : newConjuncts),
		].sort(sortSQON),
	};
	return merged.content.length ? merged : null;
};

// Normalizes a leaf value-SQON's value(s) to an array, whether the underlying value is a bare
// scalar or already an array, matching the pattern already used everywhere else in this file
// (combineValues, addInValue, setSQON, makeSQON).
export const getValueSQONValues = (valueSQON) => [].concat(valueSQON?.content?.value ?? []);

export const currentFilterValue = (sqon, entity = null) =>
	conjunctsOf(sqon).find(({ op, content }) => isWildcardFilter(op) && (!entity || entity === content.entity))?.content
		?.value || '';

// const mergeFns: TMergeFns = (v) => {
const mergeFns = (v) => {
	switch (v) {
		case 'toggle':
			return toggleSQON;
		case 'add':
			return addInSQON;
		default:
			return replaceSQON;
	}
};

// const filterByAllowlist: TFilterByAllowlist = (obj, wls) =>
const filterByAllowlist = (obj, wls) =>
	Object.keys(obj || {}).reduce((acc, k) => (wls.includes(k) ? { ...acc, [k]: obj[k] } : acc), {});

// export const mergeQuery: TMergeQuery = (q, c, mergeType, allowlist) => {
export const mergeQuery = (q, c, mergeType, allowlist) => {
	const ctx = c || {};
	const query = q || {};
	const wlCtx = allowlist ? filterByAllowlist(ctx, allowlist) : ctx;

	// const mQs: Object = {
	const mQs = {
		...wlCtx,
		...query,
	};

	return {
		...mQs,
		sqon: mergeFns(mergeType)(query.sqon, parseSQONParam(wlCtx.sqon, null)),
	};
};

// export const setSQON = ({ value, field }: TValueContent) => ({
export const setSQON = ({ value, fieldName }) => ({
	op: 'and',
	content: [
		{
			op: 'in',
			content: { fieldName, value: [].concat(value || []) },
		},
	],
});

// export const setSQONContent = (sqonContent: Array<TValueSQON>): ?TGroupSQON =>
export const setSQONContent = (sqonContent) =>
	sqonContent.length
		? {
			op: 'and',
			content: sqonContent,
		}
		: null;

// returns current value for a given field / operation
export const currentFieldValue = ({ sqon, dotFieldName, op }) =>
	conjunctsOf(sqon).find(
		(filter) => filter.content?.fieldName === dotFieldName && canonicalOp(filter.op) === canonicalOp(op),
	)?.content.value;

// true if field and value in
export const inCurrentSQON = ({
	currentSQON,
	value,
	dotFieldName,
	// }: {
	//   currentSQON: TGroupSQON,
	//   dotFieldName: string,
	//   value: string,
	// }): boolean => {
}) => {
	const content = currentSQON?.content;
	return (Array.isArray(content) ? content : [].concat(currentSQON || [])).some(
		(filter) => filter.content?.fieldName === dotFieldName && [].concat(filter.content.value || []).includes(value),
	);
};

// true if field in
export const fieldInCurrentSQON = ({
	currentSQON = [],
	fieldName,
	// }: {
	//   currentSQON: TGroupContent,
	//   fieldName: string,
}) => {
	return currentSQON.some((f) => f?.content?.fieldName === fieldName);
};

export const getSQONValue = ({
	currentSQON,
	dotFieldName,
	// }: {
	//   currentSQON: TGroupContent,
	// dotFieldName: string,
}) => currentSQON.find((f) => f.content.fieldName === dotFieldName);

// type TMakeSQON = (fields: [{ fieldName: string, value: string }]) => Object | string;
// export const makeSQON: TMakeSQON = (fields) => {
export const makeSQON = (fields) => {
	if (!fields.length) return {};
	return {
		op: 'and',
		content: fields.map((field) => {
			return {
				op: 'in',
				content: {
					fieldName: field.fieldName,
					value: [].concat(field.value || []),
				},
			};
		}),
	};
};

// export const removeSQON: TRemoveSQON = (fieldName, sqon) => {
export const removeSQON = (fieldName, sqon) => {
	if (!sqon) return null;
	if (!fieldName) return sqon;
	if (Object.keys(sqon).length === 0) return sqon;

	if (!Array.isArray(sqon.content)) {
		const fieldFilter = typeof fieldName === 'function' ? fieldName : (input) => input === fieldName;
		return fieldFilter(sqon.content.fieldName) ? null : sqon;
	}

	const filteredContent = sqon.content.map((q) => removeSQON(fieldName, q)).filter(Boolean);

	return filteredContent.length
		? {
			...sqon,
			content: filteredContent,
		}
		: null;
};

// Operators whose value is a list of values, each of which can be taken out of it on its own.
const valueListOps = ['all', 'in', 'not-in', 'some-not-in'];

/**
 * What the SQON becomes when a viewer's value bubble is clicked: the value is taken out of its condition,
 * wherever that condition sits, and the condition itself goes when no value is left. Any other condition (a
 * range, a `between` that would be left with one bound, a `wildcard`) goes whole. A group left empty by the
 * removal goes too, while a group that was empty already stays. This is an edit, not a rewrite that keeps
 * meaning, so it drops a group under `or` or `not` too, as the AdvancedSqonBuilder does when its last
 * condition is deleted. Nothing else changes: the operator of each group, its order and its pivot stay as
 * written.
 *
 * @param {object} args
 * @param {number} args.index position, in the reading, of the condition the clicked value belongs to
 * @param {import('@overture-stack/sqon').SqonReading} args.reading a reading returned by `readSqon`
 * @param {*} [args.value] the value clicked
 * @returns {object | null} the next SQON, or `null` when nothing is left
 */
export const removeValueSQON = ({ index, reading, value }) =>
	foldSqon(reading, {
		group: (visit, children) => {
			const kept = children.filter(Boolean);
			return visit.childIndexes.length > 0 && kept.length === 0 ? null : { ...visit.node, content: kept };
		},
		leaf: (visit) => {
			if (visit.index !== index) return visit.node;

			const remaining = valueListOps.includes(visit.op)
				? getValueSQONValues(visit.node).filter((current) => current !== value)
				: [];

			return remaining.length ? { ...visit.node, content: { ...visit.node.content, value: remaining } } : null;
		},
	});

/**
 * Reads a SQON for the viewer. Nothing to show, such as `null` or the `{}` that `makeSQON` gives for no
 * fields, returns no reading and no failure. A SQON the schema refuses returns no reading and the
 * `SqonReadError`, whose message holds no value from the SQON, so the viewer shows its empty state instead
 * of failing to render.
 *
 * @param {*} sqon
 * @returns {{ failure?: SqonReadError, reading: import('@overture-stack/sqon').SqonReading | null }}
 */
export const readViewableSqon = (sqon) => {
	if (!sqon || (typeof sqon === 'object' && Object.keys(sqon).length === 0)) return { reading: null };

	try {
		return { reading: readSqon(sqon) };
	} catch (error) {
		if (error instanceof SqonReadError) return { failure: error, reading: null };
		throw error;
	}
};

/**
 * Whether a field is flat for certain: the extended mapping lists the field and every field enclosing it, and
 * none of them is `nested`. On a flat field `not-in` and `some-not-in` mean the same thing; on a nested one
 * they quantify over the nested items differently. Anything the mapping does not settle, such as no mapping,
 * a field it does not list, or an enclosing field it does not list, is not flat, so the caller never
 * guesses.
 *
 * @param {{ fieldName: string, type?: string }[]} extendedMapping the catalogue's extended mapping
 * @param {string} [fieldName] dotted path of the field
 * @returns {boolean}
 */
export const isFlatField = (extendedMapping, fieldName) => {
	if (typeof fieldName !== 'string' || !Array.isArray(extendedMapping)) return false;

	const steps = fieldName.split('.');
	const paths = steps.map((_step, position) => steps.slice(0, position + 1).join('.'));

	return paths.every((path) => {
		const type = extendedMapping.find((mapping) => mapping?.fieldName === path)?.type;
		return typeof type === 'string' && type !== 'nested';
	});
};

/**
 * What follows a condition's field name, chosen by the canonical operator, so that an alias is worded as the
 * operator it stands for: `in` (`=`, `==`, `===`), `all`, and `not-in` or `some-not-in` (`!=`, `!==`) on a flat
 * field are worded. Any other operator, including `not-in` or `some-not-in` where the field is not known to be
 * flat, shows in the form written.
 *
 * | canonical operator      | one value | several values       |
 * | ----------------------- | --------- | -------------------- |
 * | `in`                    | is        | is one of            |
 * | `all`                   | has       | has all of           |
 * | `not-in`, `some-not-in` | is not    | is none of           |
 *
 * @param {object} args
 * @param {boolean} args.hasMultipleValues
 * @param {boolean} args.isFlat whether the field is flat for certain, see `isFlatField`
 * @param {string} args.op the canonical operator, as a reading gives it
 * @param {string} args.writtenOp the operator as written in the SQON, shown when `op` has no wording
 * @returns {string}
 */
export const conditionPhrase = ({ hasMultipleValues, isFlat, op, writtenOp }) => {
	const phrases = {
		all: ['has', 'has all of'],
		in: ['is', 'is one of'],
		...(isFlat && { 'not-in': ['is not', 'is none of'], 'some-not-in': ['is not', 'is none of'] }),
	};

	return phrases[op]?.[hasMultipleValues ? 1 : 0] ?? writtenOp;
};

export default makeSQON;
