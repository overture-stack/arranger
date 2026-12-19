import { css } from '@emotion/react';
import cx from 'classnames';
import { take } from 'lodash-es';
import { Fragment, useEffect, useMemo } from 'react';

import { withData } from '#DataContext/index.js';
import { useThemeContext } from '#ThemeContext/index.js';
import noopFn, { emptyObj } from '#utils/noops.js';

import EmptyMessage from './EmptyMessage.js';
import { Op, SQONGroup, SQONValueGroup, SQONWrapper, useDataBubbles } from './helpers.js';
import { conditionPhrase, getValueSQONValues, isWildcardFilter, readViewableSqon, removeValueSQON } from './utils.js';

const separator = ',';

/**
 * What a `not` shows as, named by what it requires of a document. Its conditions are the ones it shows
 * within its brackets, which are its only child's when that child is an `and` or an `or`, so that the
 * brackets are not doubled.
 * - two or more children: `none of` (it excludes a document matching any one of them), or `not all of` when
 *   the `not` has a pivot (it excludes a document only when one nested item meets all of them);
 * - one child that is an `and`: `not all of`, over that group's children;
 * - one child that is an `or`: `none of`, over that group's children;
 * - one child that is anything else, a condition or another `not`: `not`, over that child.
 *
 * `pivots` lists the pivots to name after the brackets, the unwrapped child's first, then the `not`'s own.
 * `suffix` says how to name them: `same` after `not all of`, where one nested item has to meet all of the
 * conditions, and `any` after `none of` and `not`, where any one item meeting any one of them excludes the
 * document.
 *
 * @param {import('@overture-stack/sqon').SqonReading} reading
 * @param {import('@overture-stack/sqon').SqonVisit} visit a group whose operator is `not`
 * @returns {{ childIndexes: readonly number[], label: string, pivots: (string | null)[], suffix: 'any' | 'same' }}
 */
const shapeOfNot = (reading, visit) => {
	const [onlyChildIndex] = visit.childIndexes.length === 1 ? visit.childIndexes : [];
	const onlyChild = onlyChildIndex === undefined ? undefined : reading.visits[onlyChildIndex];
	const unwrapped = onlyChild?.kind === 'group' && (onlyChild.op === 'and' || onlyChild.op === 'or');

	const label = unwrapped
		? onlyChild.op === 'and'
			? 'not all of'
			: 'none of'
		: visit.childIndexes.length > 1
			? visit.pivot === null
				? 'none of'
				: 'not all of'
			: 'not';

	return {
		childIndexes: unwrapped ? onlyChild.childIndexes : visit.childIndexes,
		label,
		pivots: unwrapped ? [onlyChild.pivot, visit.pivot] : [visit.pivot],
		suffix: label === 'not all of' ? 'same' : 'any',
	};
};

/**
 * Shows a SQON as bubbles, one set per condition, with each nested group and every `not` in brackets. The
 * SQON is read through `readSqon`, so whatever `SqonSchema` accepts shows: a single condition at the root,
 * groups at any depth, operator aliases and empty groups.
 *
 * A condition reads `<field> is F`, `is one of ( F, M )`, `has x`, `has all of ( x, y )`, `is not F` or `is
 * none of ( F, M )` (see `conditionPhrase`), by the canonical operator, so an alias is worded as the operator it stands for; an operator with no wording, such as `>=`, shows as written. `and` and `or` stay infix, and
 * a `not` is named by what it requires, `none of`, `not all of` or plain `not` (see `shapeOfNot`), with commas
 * between its conditions. A pivoted group ends with the pivot's item: `on the same <pivot> item` for an `and`, an `or`
 * and a `not all of`, where one nested item has to meet all the conditions, and `on any <pivot> item` for a `none of` and
 * a `not`, where any one item meeting a condition excludes the document. A SQON the schema refuses shows the empty message, and the rule it breaks
 * is logged as a warning.
 *
 * @param {import('./types.js').SQONViewerProps} props
 */
const SQONViewer = ({
	dateFormat = undefined,
	emptyMessage = 'Start by selecting filters',
	onClear = noopFn,
	setSQON = noopFn,
	sqon = null, // : SqonNode | null;
	translateSQONValue = undefined,
	valueCharacterLimit = undefined,
}) => {
	const {
		components: {
			SQONViewer: {
				SQONGroup: {
					margin: themeSQONGroupMargin = '0.1rem 0',
					padding: themeSQONGroupPadding,
					...themeSQONGroupProps
				} = emptyObj,
				SQONOp: themeSQONOpProps = emptyObj,
				SQONValueGroup: themeSQONVaueGroupProps = emptyObj,
				SQONWrapper: themeSQONWrapperProps = emptyObj,
			} = emptyObj,
		} = emptyObj,
	} = useThemeContext({ callerName: 'SQONViewer' });
	const { failure, reading } = useMemo(() => readViewableSqon(sqon), [sqon]);
	const [root] = reading?.visits || [];
	const isEmpty = !root || (root.kind === 'group' && root.childIndexes.length === 0);
	const { Clear, FieldNameCrumb, isExpanded, isFlatField, LessOrMore, ValueCrumb } = useDataBubbles({
		dateFormat,
		onClear,
		setSQON,
		translateSQONValue,
		valueCharacterLimit,
	});

	useEffect(() => {
		failure && console.warn(`SQONViewer cannot read its SQON, so it shows the empty message: ${failure.message}`);
	}, [failure]);

	const sectionCSS = css`
		min-height: 1.2em;
		margin: ${themeSQONGroupMargin};
		padding: ${themeSQONGroupPadding};
		width: fit-content;
	`;

	// Each node's bubbles end with the operator after it, if any, so the operator stays beside the node, as
	// before.
	const showFollowing = (followingOp) =>
		followingOp === separator ? (
			<span className="sqon-separator">{separator}</span>
		) : (
			followingOp && <Op {...themeSQONOpProps}>{followingOp}</Op>
		);

	const showLeaf = (reading, visit, followingOp) => {
		const {
			content: { fieldName, entity },
			op: writtenOp,
		} = visit.node;

		const value = getValueSQONValues(visit.node);
		const hasMultipleValues = value.length > 1;
		const valuesToDisplay = isExpanded(visit.node) ? value : take(value, 2);

		return (
			<SQONGroup
				css={sectionCSS}
				{...themeSQONGroupProps}
			>
				{FieldNameCrumb({
					fieldName: isWildcardFilter(visit.op) ? (entity ? `${entity}.${writtenOp}` : writtenOp) : fieldName,
				})}

				<Op
					css={css`
						margin-right: 0.3rem;
					`}
					{...themeSQONOpProps}
				>
					{conditionPhrase({ hasMultipleValues, isFlat: isFlatField(fieldName), op: visit.op, writtenOp })}
				</Op>

				{hasMultipleValues && (
					<SQONValueGroup
						className="sqon-value-group-start"
						{...themeSQONVaueGroupProps}
					>
						(
					</SQONValueGroup>
				)}

				{valuesToDisplay.map((shownValue, position) => (
					<Fragment key={shownValue}>
						{ValueCrumb({
							className: cx({ 'sqon-value-single': !hasMultipleValues }),
							fieldName,
							nextSQON: removeValueSQON({ index: visit.index, reading, value: shownValue }),
							value: shownValue,
						})}

						{position < valuesToDisplay.length - 1 && showFollowing(separator)}
					</Fragment>
				))}

				{hasMultipleValues && value.length > 2 && <LessOrMore valueSQON={visit.node} />}

				{hasMultipleValues && (
					<SQONValueGroup
						className="sqon-value-group-end"
						{...themeSQONVaueGroupProps}
					>
						)
					</SQONValueGroup>
				)}

				{showFollowing(followingOp)}
			</SQONGroup>
		);
	};

	const showVisit = (reading, index, followingOp) => {
		const visit = reading.visits[index];

		if (visit?.kind !== 'group') return visit && showLeaf(reading, visit, followingOp);

		const isNot = visit.op === 'not';
		const { childIndexes, label, pivots, suffix } = isNot
			? shapeOfNot(reading, visit)
			: { childIndexes: visit.childIndexes, pivots: [visit.pivot], suffix: 'same' };
		const joiningOp = isNot ? separator : visit.op;
		const conditions = childIndexes.map((childIndex, position) => (
			<Fragment key={childIndex}>
				{showVisit(reading, childIndex, position < childIndexes.length - 1 ? joiningOp : null)}
			</Fragment>
		));

		// The root, unless it is a `not` or has a pivot, is the list itself: its conditions need no brackets
		return visit.parentIndex === null && !isNot && visit.pivot === null ? (
			conditions
		) : (
			<SQONGroup
				className={cx('sqon-group-nested', { 'sqon-group-empty': childIndexes.length === 0 })}
				css={sectionCSS}
				{...themeSQONGroupProps}
			>
				{isNot && <Op {...themeSQONOpProps}>{label}</Op>}

				<SQONValueGroup
					className="sqon-group-start"
					{...themeSQONVaueGroupProps}
				>
					(
				</SQONValueGroup>

				{conditions}

				<SQONValueGroup
					className="sqon-group-end"
					{...themeSQONVaueGroupProps}
				>
					)
				</SQONValueGroup>

				{childIndexes.length > 0 &&
					pivots
						.filter((pivot) => pivot !== null)
						.map((pivot, position) => (
							<span
								className="sqon-pivot"
								key={position}
							>{`on ${suffix === 'same' ? 'the same' : 'any'} ${pivot} item`}</span>
						))}

				{showFollowing(followingOp)}
			</SQONGroup>
		);
	};

	return (
		<SQONWrapper
			className={cx('sqon-view', { 'sqon-view-empty': isEmpty })}
			{...themeSQONWrapperProps}
		>
			{isEmpty ? (
				<EmptyMessage message={emptyMessage} />
			) : (
				<>
					<Clear nextSQON={null} />

					{reading && showVisit(reading, 0, null)}
				</>
			)}
		</SQONWrapper>
	);
};

export default withData(SQONViewer);

export const CurrentSQON = (props) => {
	console.warn(
		'Arranger deprecation warning --\n This component has been renamed to `SQONViewer` for declarativeness. ' +
			'Please update your integration accordingly to prevent errors, ' +
			'as the old name will be deprecated in a future Arranger version.',
	);

	return <SQONViewer {...props} />;
};

export const SQONView = CurrentSQON;

export { Bubble, FieldName, Op, SQONGroup, SQONWrapper, useDataBubbles, Value } from './helpers.js';
