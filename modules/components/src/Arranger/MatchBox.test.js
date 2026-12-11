import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import MatchBox, { inputValue, joinFileContents, readUploadedText } from './MatchBox.js';

describe('inputValue', () => {
	it('reads the value of the element that fired the change', () => {
		expect(inputValue({ target: { value: 'ABC-1' } })).toBe('ABC-1');
	});
});

describe('joinFileContents', () => {
	it('puts each file on its own line, ending with a newline', () => {
		expect(joinFileContents([{ content: 'a' }, { content: 'b' }])).toBe('a\nb\n');
	});

	it('is empty when no file was read', () => {
		expect(joinFileContents(undefined)).toBe('');
		expect(joinFileContents([])).toBe('');
	});
});

describe('readUploadedText', () => {
	it('parses the chosen files and returns their joined text', async () => {
		const files = ['file-handle'];
		const parse = jest.fn(async () => [{ content: 'ABC-1', name: 'ids.csv' }]);

		await expect(readUploadedText(files, parse)).resolves.toBe('ABC-1\n');
		expect(parse.mock.calls).toEqual([[{ files }]]);
	});
});

describe('MatchBox', () => {
	const renderMatchBox = (props = {}) =>
		renderToStaticMarkup(
			createElement(
				MatchBox,
				{
					apiUrl: 'http://localhost:1/graphql',
					documentType: 'donor',
					instructionText: 'Paste identifiers',
					setSQON: jest.fn(),
					sqon: undefined,
					uploadableFieldNames: ['donor_id'],
					uploadInstructionText: 'Or choose a file',
					...props,
				},
				() => null,
			),
		);

	it('shows the instruction text and the file upload instruction', () => {
		const markup = renderMatchBox();

		expect(markup).toContain('Paste identifiers');
		expect(markup).toContain('Or choose a file');
	});

	it('shows the browse button text', () => {
		expect(renderMatchBox({ browseButtonText: 'Choose' })).toContain('Choose');
	});

	it('keeps the browse button disabled until an entity field is active', () => {
		expect(renderMatchBox()).toMatch(/<button[^>]*disabled/);
	});
});
