export { SqonBuilder, type SqonBuilderHandle, type SqonFieldFilter, type SqonFieldFilterKey } from './builder/index.js';
export { asCombination } from './builder/asCombination.js';
export { addFilterClause, type ScalarFilter, type TextFilter } from './builder/filter.js';
export { normalizeSqonNode } from './builder/normalize.js';
export { checkMatchingArrays, checkMatchingFilter, emptySqon, isFieldFilter, isGroupNode } from './builder/utils.js';
export { describeSqon, describeSqonAsText, SQON_DESCRIPTION_WORDS } from './describer/index.js';
export type {
	SqonDescribedPivot,
	SqonDescription,
	SqonDescriptionOptions,
	SqonDescriptionTextOptions,
	SqonDescriptionWords,
	SqonGroupDescription,
	SqonGroupWords,
	SqonLeafDescription,
	SqonLeafPhrase,
	SqonPivotScope,
} from './describer/index.js';
export { getSqonJsonSchema, getVersionedSqonJsonSchema } from './jsonSchema/index.js';
export type { JsonSchemaObject, SqonJsonSchema, VersionedSqonJsonSchema } from './jsonSchema/index.js';
export {
	getSqonFieldOperatorDetails,
	isSqonCanonicalOp,
	isSqonOpAlias,
	normalizeSqonOp,
	SQON_COMBINATION_OPS,
	SQON_FIELD_OPS,
	SQON_OP_ALIASES,
} from './operators/index.js';
export type {
	SqonAcceptedOp,
	SqonCanonicalOp,
	SqonCombinationOp,
	SqonFieldOp,
	SqonOpAlias,
} from './operators/index.js';
export { foldSqon, readSqon, SqonReadError } from './reader/index.js';
export type { SqonEnclosingGroup, SqonReading, SqonVisit, SqonVisitKind } from './reader/index.js';
export {
	AllFilterSchema,
	BetweenFilterSchema,
	InLikeFilterSchema,
	RangeLikeFilterSchema,
	SqonCombinationSchema,
	SqonLeafSchema,
	SqonSchema,
	WildcardFilterSchema,
} from './schema/index.js';
export {
	SqonScalarValueSchema as SqonScalarSchema,
	SqonScalarOrArrayValueSchema as SqonScalarOrArraySchema,
} from './schema/constants.js';
export type { SqonCombination, SqonLeaf, SqonNode, SqonScalar, SqonScalarOrArray } from './schema/index.js';
export { checkSqonDepth, SQON_MAX_DEPTH } from './schema/depth.js';
export { SQON_SCHEMA_VERSION } from './version/index.js';
