import { css } from '@emotion/react';
import { describeSqon, SQON_DESCRIPTION_WORDS } from '@overture-stack/sqon';
import cx from 'classnames';
import { take } from 'lodash-es';
import { Fragment, useEffect, useMemo } from 'react';

import { withData } from '#DataContext/index.js';
import { useThemeContext } from '#ThemeContext/index.js';
import noopFn, { emptyObj } from '#utils/noops.js';

import EmptyMessage from './EmptyMessage.js';
import { Op, SQONGroup, SQONValueGroup, SQONWrapper, useDataBubbles } from './helpers.js';
import { isWildcardFilter, readViewableSqon, removeValueSQON } from './utils.js';

const separator = ',';

const withPath = (wording, path) => wording.split('{path}').join(path);

// A pivot after its group or leaf, in the words `@overture-stack/sqon` gives every consumer, its path labelled as the
// fields are. A pivot whose group can also hold with no item ends with ", or with no <path> item", or ", nor …" after
// a `not`.
const showPivots = (pivots, fieldLabel, isNegated = false) =>
	pivots.map(({ metWithNoItem, path, scope }, position) => (
		<span
			className="sqon-pivot"
			key={position}
		>
			{withPath(SQON_DESCRIPTION_WORDS[scope === 'same' ? 'onTheSameItem' : 'onAnyItem'], fieldLabel(path))}
			{metWithNoItem &&
				withPath(SQON_DESCRIPTION_WORDS[isNegated ? 'norWithNoItem' : 'orWithNoItem'], fieldLabel(path))}
		</span>
	));

/**
 * Shows a SQON as bubbles, one set per condition, with each nested group and every `not` in brackets. The
 * SQON is read through `readSqon`, so whatever `SqonSchema` accepts shows: a single condition at the root,
 * groups at any depth, operator aliases and empty groups.
 *
 * The words are `describeSqon`'s, so the viewer words a SQON as every other consumer of
 * `@overture-stack/sqon` does: see its README's "Describing a SQON in words". The catalogue's extended
 * mapping says which fields are flat, so `not-in` and `some-not-in` read in words only on those. A SQON the
 * schema refuses shows the empty message, and the rule it breaks is logged as a warning.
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
	const { Clear, fieldLabel, FieldNameCrumb, isExpanded, isFlatField, LessOrMore, ValueCrumb } = useDataBubbles({
		dateFormat,
		onClear,
		setSQON,
		translateSQONValue,
		valueCharacterLimit,
	});
	const description = useMemo(() => reading && describeSqon(reading, { isFlatField }), [isFlatField, reading]);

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

	const showLeaf = (reading, leaf, followingOp) => {
		const { node, op } = reading.visits[leaf.index];
		const {
			content: { entity, fieldName },
			op: writtenOp,
		} = node;

		const value = leaf.values;
		const hasMultipleValues = value.length > 1;
		const isList = value.length !== 1;
		const valuesToDisplay = isExpanded(node) ? value : take(value, 2);

		return (
			<SQONGroup
				css={sectionCSS}
				{...themeSQONGroupProps}
			>
				{FieldNameCrumb({
					fieldName: isWildcardFilter(op) ? (entity ? `${entity}.${writtenOp}` : writtenOp) : fieldName,
				})}

				<Op
					css={css`
						margin-right: 0.3rem;
					`}
					{...themeSQONOpProps}
				>
					{leaf.phrase === 'asWritten' ? leaf.writtenOp : SQON_DESCRIPTION_WORDS[leaf.phrase]}
				</Op>

				{isList && (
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
							nextSQON: removeValueSQON({ index: leaf.index, reading, value: shownValue }),
							value: shownValue,
						})}

						{position < valuesToDisplay.length - 1 && showFollowing(separator)}
					</Fragment>
				))}

				{hasMultipleValues && value.length > 2 && <LessOrMore valueSQON={node} />}

				{isList && (
					<SQONValueGroup
						className="sqon-value-group-end"
						{...themeSQONVaueGroupProps}
					>
						)
					</SQONValueGroup>
				)}

				{showPivots(leaf.pivots, fieldLabel)}

				{showFollowing(followingOp)}
			</SQONGroup>
		);
	};

	const showDescription = (reading, shown, followingOp) => {
		if (shown.kind === 'leaf') {
			return showLeaf(reading, shown, followingOp);
		}

		const { bracketed, children, pivots, words } = shown;
		const isInfix = words === 'and' || words === 'or';
		// An empty group matches every document whatever its words, so it shows none, and says so within its brackets
		const showsWords = !isInfix && children.length > 0;
		const joiningOp = isInfix ? SQON_DESCRIPTION_WORDS[words] : separator;
		// The two nots a pivoted not splits into share its index, so their place tells them apart
		const conditions = children.map((child, position) => (
			<Fragment key={`${child.index}:${position}`}>
				{showDescription(reading, child, position < children.length - 1 ? joiningOp : null)}
			</Fragment>
		));

		// The root and or or, unless it has a pivot, is the list itself: its conditions need no brackets
		return bracketed ? (
			<SQONGroup
				className={cx('sqon-group-nested', { 'sqon-group-empty': children.length === 0 })}
				css={sectionCSS}
				{...themeSQONGroupProps}
			>
				{showsWords ? <Op {...themeSQONOpProps}>{SQON_DESCRIPTION_WORDS[words]}</Op> : null}

				<SQONValueGroup
					className="sqon-group-start"
					{...themeSQONVaueGroupProps}
				>
					(
				</SQONValueGroup>

				{children.length > 0 ? (
					conditions
				) : (
					<Op {...themeSQONOpProps}>{SQON_DESCRIPTION_WORDS.matchesEverything}</Op>
				)}

				<SQONValueGroup
					className="sqon-group-end"
					{...themeSQONVaueGroupProps}
				>
					)
				</SQONValueGroup>

				{showPivots(pivots, fieldLabel, !isInfix)}

				{showFollowing(followingOp)}
			</SQONGroup>
		) : (
			conditions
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

					{reading && description && showDescription(reading, description, null)}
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
