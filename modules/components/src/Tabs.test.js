import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import Tabs, { keyTabs, selectedTabAfterChange } from './Tabs.js';

describe('keyTabs', () => {
	it('keys each tab by its given key when one is given', () => {
		expect(keyTabs([{ key: 'matched', title: 'Matched' }])[0].key).toBe('matched');
	});

	it('keys each tab by its title when no key is given', () => {
		expect(keyTabs([{ title: 'Matched' }])[0].key).toBe('Matched');
	});

	it('keeps the content and title of each tab', () => {
		const [tab] = keyTabs([{ content: 'body', title: 'Matched' }]);

		expect(tab.content).toBe('body');
		expect(tab.title).toBe('Matched');
	});

	it('gives no tabs when none are given', () => {
		expect(keyTabs(undefined)).toBeUndefined();
	});
});

describe('selectedTabAfterChange', () => {
	it('selects the first tab when no tab is active and tabs arrive', () => {
		expect(selectedTabAfterChange(null, keyTabs([{ title: 'One' }, { title: 'Two' }]))).toBe('One');
	});

	it('keeps the active tab when tabs change, even if it is no longer among them', () => {
		expect(selectedTabAfterChange('Two', keyTabs([{ title: 'Three' }]))).toBe('Two');
	});

	it('keeps no tab active while there are no tabs', () => {
		expect(selectedTabAfterChange(null, keyTabs([]))).toBeNull();
		expect(selectedTabAfterChange(null, undefined)).toBeNull();
	});
});

describe('Tabs', () => {
	it('renders the title of each tab', () => {
		const markup = renderToStaticMarkup(
			createElement(Tabs, {
				tabs: [
					{ content: 'first body', title: 'One' },
					{ content: 'second body', title: 'Two' },
				],
			}),
		);

		expect(markup).toContain('One');
		expect(markup).toContain('Two');
	});

	it("shows no other tab's content before any tab is clicked", () => {
		const markup = renderToStaticMarkup(
			createElement(Tabs, {
				tabs: [
					{ content: 'first body', title: 'One' },
					{ content: 'second body', title: 'Two' },
				],
			}),
		);

		expect(markup).not.toContain('second body');
	});

	it('renders nothing when there are no tabs', () => {
		expect(renderToStaticMarkup(createElement(Tabs, { tabs: [] }))).toBe('');
	});
});
