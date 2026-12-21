import React, { Fragment, useCallback, useState } from 'react';
import { capitalize, difference, get, uniqBy } from 'lodash-es';
import { css } from '@emotion/react';

import Input from '#Input/index.js';
import { toggleSQON } from '#SQONViewer/utils.js';

import Tabs, { TabsTable } from '../Tabs.js';
import { MatchBoxState, MATCHBOX_CHILD } from '../MatchBox/index.js';
import saveSet from '../utils/saveSet.js';
import formatNumber from '../utils/formatNumber.js';
import parseInputFiles from '../utils/parseInputFiles.js';

import QuickSearchQuery from '../QuickSearch/QuickSearchQuery.js';

const layoutStyle = css`
	&.match-box {
		display: flex;
		flex-direction: column;
		.match-box-results-table {
			display: flex;
			flex-direction: column;
		}
		.tabs {
			display: flex;
			flex-direction: column;
		}
		.tabs .tabs-content {
			display: flex;
			flex-direction: column;
		}
		.tabs .tabs-titles {
			display: block;
		}
		.tabs .tabs-titles .tabs-title {
			float: left;
		}
	}
`;

/**
 * Reads the value of the element that fired a change event.
 *
 * @param {{ target: { value: string } }} event
 * @returns {string} The element's value.
 */
export const inputValue = ({ target: { value } }) => value;

/**
 * Joins the content of each uploaded file, one file per line.
 *
 * @param {Array<{ content: string }> | undefined} contents The parsed files.
 * @returns {string} The content of every file, each followed by a newline.
 */
export const joinFileContents = (contents) =>
	(contents || []).map((file) => file.content).reduce((joined, content) => `${joined}${content}\n`, ``);

/**
 * Reads the text of the files a user chose to upload.
 *
 * @param {FileList | File[]} files The chosen files.
 * @param {(args: { files: FileList | File[] }) => Promise<Array<{ content: string }>>} [parse] Parses the files, defaulting to parseInputFiles.
 * @returns {Promise<string>} The joined text of the files.
 */
export const readUploadedText = async (files, parse = parseInputFiles) => joinFileContents(await parse({ files }));

const EntitySelectionSection = ({
	entitySelectText,
	onEntityChange,
	entitySelectPlaceholder,
	activeFields,
	uploadableFieldNames,
}) => (
	<div className="match-box-select-entity-form">
		<div className="match-box-entity-select-text">{entitySelectText}</div>
		<select onChange={onEntityChange}>
			<option value={null}>{entitySelectPlaceholder}</option>
			{activeFields
				.filter(({ keyField: { fieldName } }) =>
					uploadableFieldNames ? uploadableFieldNames.includes(fieldName) : true,
				)
				.map(({ fieldName, displayName }) => (
					<option key={fieldName} value={fieldName}>
						{capitalize(displayName)}
					</option>
				))}
		</select>
	</div>
);

const inputRef = React.createRef();
const MatchBox = ({
	sqon,
	setSQON,
	matchHeaderText,
	instructionText = `Type or copy-and-paste a list of comma delimited identifiers`,
	placeholderText = `e.g. Id\ne.g. Id`,
	entitySelectText = `Select the entity to upload`,
	entitySelectPlaceholder = `Select an Entity`,
	matchedTabTitle = `Matched`,
	unmatchedTabTitle = `Unmatched`,
	matchTableColumnHeaders = {
		inputId: `Input Id`,
		matchedEntity: `Matched Entity`,
		entityId: `Entity Id`,
	},
	browseButtonText = `Browse`,
	ButtonComponent = 'button',
	LoadingComponent = <div>...</div>,
	children,
	searchText,
	searchTextParts,
	searchTextLoading,
	uploadInstructionText = 'Or choose file to upload',
	onTextChange,
	onFileUpload,
	onEntityChange,
	activeEntityField,
	uploadableFieldNames = null,
	setActiveEntityField,
	...props
}) => {
	const selectableEntityType = !(uploadableFieldNames && (uploadableFieldNames || []).length === 1);
	return (
		<div className={`match-box ${layoutStyle}`}>
			<MatchBoxState
				{...props}
				onInitialLoaded={({ activeFields }) => {
					if (!selectableEntityType) {
						const activeFieldToSet = activeFields.find(
							({ keyField: { fieldName } }) => uploadableFieldNames[0] === fieldName,
						);
						if (activeFieldToSet) {
							setActiveEntityField(activeFieldToSet.field);
						} else {
							throw new Error(`no active field found by the path ${uploadableFieldNames[0]}`);
						}
					}
				}}
				render={({
					primaryKeyField,
					activeFields,
					activeField = activeFields.find((x) => x.field === activeEntityField),
				}) => (
					<Fragment>
						{!selectableEntityType ? null : (
							<EntitySelectionSection
								{...{
									entitySelectText,
									onEntityChange,
									entitySelectPlaceholder,
									activeFields,
									uploadableFieldNames,
								}}
							/>
						)}
						<div className="match-box-id-form">
							<div className="match-box-selection-text">{instructionText}</div>
							<Input
								onChange={onTextChange}
								theme={{
									altText: `Match box`,
									Component: 'textarea',
									disabled: !activeField,
									placeholder: placeholderText,
								}}
								value={searchText}
							/>
							<div className="match-box-upload-instruction-text">{uploadInstructionText}</div>
							<div
								className={css`
									display: flex;
								`}
							>
								<input
									type="file"
									className={css`
										position: absolute;
										top: -10000px;
										left: 0px;
									`}
									aria-label={`File upload`}
									accept=".tsv,.csv,text/*"
									ref={inputRef}
									multiple
									onChange={onFileUpload}
								/>
								<ButtonComponent disabled={!activeField} type="submit" onClick={() => inputRef.current.click()}>
									{searchTextLoading ? LoadingComponent : browseButtonText}
								</ButtonComponent>
							</div>
						</div>
						<QuickSearchQuery
							exact
							instanceId={MATCHBOX_CHILD}
							size={9999999} // TODO: pagination - this will currently choke on large input
							{...props}
							searchText={searchText}
							primaryKeyField={activeField?.keyField}
							quickSearchFields={activeField?.searchFields}
							mapResults={({ results, searchTextParts }) => ({
								results: uniqBy(results, 'primaryKey'), // TODO: primaryKey removed from individual fields
								unmatchedKeys: difference(
									searchTextParts,
									results.map((x) => x.input),
								),
							})}
							render={({ results, unmatchedKeys, sqon: quickSearchSqon }) => (
								<div className="match-box-results-table">
									{!!searchText.length && (
										<Fragment>
											{matchHeaderText}
											<Tabs
												tabs={[
													{
														key: 'matched',
														title: `${matchedTabTitle} (${formatNumber(results.length)})`,
														content: (
															<TabsTable
																columns={['inputId', 'matchedEntity', 'entityId'].map((x) => ({
																	Header: matchTableColumnHeaders[x],
																	accessor: x,
																}))}
																data={
																	results.length
																		? results.map(({ input, entityName, primaryKey }) => ({
																				inputId: input,
																				matchedEntity: entityName,
																				entityId: primaryKey,
																			}))
																		: [
																				{
																					inputId: '',
																					matchedEntity: '',
																					entityId: '',
																				},
																			]
																}
															/>
														),
													},
													{
														key: 'unmatched',
														title: `${unmatchedTabTitle} (${formatNumber(unmatchedKeys.length)})`,
														content: (
															<TabsTable
																columns={[
																	{
																		Header: matchTableColumnHeaders.inputId,
																		accessor: 'inputId',
																	},
																]}
																data={
																	unmatchedKeys?.length ? unmatchedKeys.map((x) => ({ inputId: x })) : [{ inputId: '' }]
																}
															/>
														),
													},
												]}
											/>
										</Fragment>
									)}
									{children({
										hasResults: results?.length,
										saveSet: async ({ userId, apiFetcher, dataPath = 'data.data.saveSet' }) => {
											const data = get(
												await saveSet({
													sqon: quickSearchSqon,
													type: props.documentType,
													userId,
													path: primaryKeyField.field,
													apiFetcher,
												}),
												dataPath,
											);
											const nextSQON = toggleSQON(
												{
													op: 'and',
													content: [
														{
															op: 'in',
															content: {
																field: primaryKeyField?.field,
																value: [`set_id:${data.setId}`],
															},
														},
													],
												},
												sqon,
											);
											setSQON?.(nextSQON);
											return { ...data, nextSQON };
										},
									})}
								</div>
							)}
							searchTextParts={searchTextParts}
						/>
					</Fragment>
				)}
			/>
		</div>
	);
};

/**
 * Holds the state of the match box (the chosen entity field, the typed or uploaded text and whether an upload is being read), and renders MatchBox with it.
 *
 * @param {object} props The props of MatchBox.
 * @returns {ReactElement} The match box.
 */
const MatchBoxWithState = (props) => {
	const [activeEntityField, setActiveEntityField] = useState(null);
	const [searchTextLoading, setSearchTextLoading] = useState(false);
	const [searchText, setSearchText] = useState('');

	const onEntityChange = useCallback((event) => setActiveEntityField(inputValue(event)), []);
	const onTextChange = useCallback((event) => setSearchText(inputValue(event)), []);
	const onFileUpload = useCallback(async ({ target: { files } }) => {
		setSearchTextLoading(true);
		setSearchText(await readUploadedText(files));
		setSearchTextLoading(false);
	}, []);

	return (
		<MatchBox
			{...props}
			activeEntityField={activeEntityField}
			onEntityChange={onEntityChange}
			onFileUpload={onFileUpload}
			onTextChange={onTextChange}
			searchText={searchText}
			searchTextLoading={searchTextLoading}
			setActiveEntityField={setActiveEntityField}
			setSearchText={setSearchText}
			setSearchTextLoading={setSearchTextLoading}
		/>
	);
};

export default MatchBoxWithState;
