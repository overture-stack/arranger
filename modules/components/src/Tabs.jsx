import { css } from '@emotion/react';
import cx from 'classnames';
import { useMemo, useState } from 'react';
import ReactTable from 'react-table-old';

import Pagination from './Table/index.js';

/**
 * Gives each tab a key, using its title when it has none.
 *
 * @param {Array<{ key?: string, title: string }>} tabs
 * @returns {Array<{ key: string, title: string }> | undefined} The tabs with keys, or undefined when none are given.
 */
export const keyTabs = (tabs) => tabs?.map((tab) => ({ ...tab, key: tab.key || tab.title }));

/**
 * Works out which tab is active after the tabs change. The first tab becomes active when none is, and an active tab is kept otherwise.
 *
 * @param {string | null} activeTab The key of the currently active tab.
 * @param {Array<{ key: string }> | undefined} keyedTabs The tabs, as returned by keyTabs.
 * @returns {string | null} The key of the tab that should be active.
 */
export const selectedTabAfterChange = (activeTab, keyedTabs) =>
	!activeTab && keyedTabs?.length ? keyedTabs[0].key : activeTab;

/**
 * A striped react-table-old table for a tab's content. Sorting and resizing are off, and pagination shows only when
 * there are more rows than `pageSize`. Any other prop passes on to the table and overrides these.
 *
 * @param {{ className?: string, columns: Array<object>, data?: Array<object>, pageSize?: number }} props
 * @returns {ReactElement} The table.
 */
export const TabsTable = ({ className, columns, data, pageSize = 10, ...props }) => (
	<ReactTable
		{...{
			columns,
			data,
			className: `tabs-table ${className} -striped`,
			minRows: 0,
			sortable: false,
			resizable: false,
			pageSize,
			showPagination: data?.length > pageSize,
			PaginationComponent: (props) => (
				// TODO: this component relied on the old table. needs an update
				<Pagination {...props} showPageSizeOptions={false} paginationStyle={{ justifyContent: 'center' }} />
			),
			...props,
		}}
	/>
);

/**
 * Renders a set of tabs. When tabs arrive and none is active, the first becomes active. After that the active key is
 * kept until another tab is clicked, even when the tabs change, so no tab shows as active while the new tabs lack it.
 *
 * @param {{ tabs?: Array<{ key?: string, title: string, content?: ReactNode }> }} props
 * @returns {ReactElement | null} The tab titles and the active tab's content, or null when there are no tabs.
 */
const Tabs = ({ tabs }) => {
	const keyedTabs = useMemo(() => keyTabs(tabs), [tabs]);
	const [activeTab, setActiveTab] = useState(null);
	const [seenTabs, setSeenTabs] = useState(undefined);

	if (tabs !== seenTabs) {
		setSeenTabs(tabs);
		setActiveTab(selectedTabAfterChange(activeTab, keyedTabs));
	}

	return keyedTabs?.length ? (
		<div className={`tabs`}>
			<div
				className={`tabs-titles`}
				css={css`
					display: flex;
				`}
			>
				{keyedTabs.map(({ key, title }) => (
					<div
						key={key}
						className={cx('tabs-title', { 'active-tab': key === activeTab })}
						onClick={() => setActiveTab(key)}
					>
						{title}
					</div>
				))}
			</div>

			<div className={`tabs-content`}>{keyedTabs.find(({ key }) => key === activeTab)?.content}</div>
		</div>
	) : null;
};

export default Tabs;
