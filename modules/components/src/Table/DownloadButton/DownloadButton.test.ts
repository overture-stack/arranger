import { SqonBuilder } from '@overture-stack/sqon';

import { useDataContext } from '#DataContext/index.js';
import { useTableContext } from '#Table/helpers/index.js';
import { useThemeContext } from '#ThemeContext/index.js';

import DownloadButton from './DownloadButton.js';
import { useExporters } from './helpers.js';

jest.mock('#DataContext/index.js', () => ({
	...jest.requireActual('#DataContext/index.js'),
	useDataContext: jest.fn(),
}));
jest.mock('#Table/helpers/index.js', () => ({
	...jest.requireActual('#Table/helpers/index.js'),
	useTableContext: jest.fn(),
}));
jest.mock('#ThemeContext/index.js', () => ({
	...jest.requireActual('#ThemeContext/index.js'),
	useThemeContext: jest.fn(),
}));
jest.mock('./helpers.js', () => ({ ...jest.requireActual('./helpers.js'), useExporters: jest.fn() }));

const SQON_VALUE = { op: 'and', content: [] };

/** Renders the button's single-exporter element and runs its click handler, returning the SQON the exporter received. */
const clickedSqon = (
	themeDownloadButton: Record<string, unknown> = {},
	tableOptions: { rowIdFieldName?: string } = { rowIdFieldName: 'analysis.analysis_id' },
) => {
	const exporterFunction = jest.fn();

	(useDataContext as jest.Mock).mockReturnValue({});
	(useTableContext as jest.Mock).mockReturnValue({
		allColumnsDict: {},
		currentColumnsDict: {},
		documentType: 'donor',
		hasSelectedRows: true,
		hasVisibleColumns: true,
		isLoading: false,
		missingProvider: false,
		rowIdFieldName: tableOptions.rowIdFieldName,
		selectedRows: ['DO_1', 'DO_2'],
		sqon: SQON_VALUE,
		total: 2,
	});
	(useThemeContext as jest.Mock).mockReturnValue({
		components: { Table: { DownloadButton: themeDownloadButton } },
	});
	(useExporters as jest.Mock).mockReturnValue({
		exporterDetails: { exporterFunction, exporterLabel: 'TSV' },
		hasMultipleExporters: false,
	});

	// eslint-disable-next-line @typescript-eslint/no-explicit-any
	const element = (DownloadButton as any)({ theme: {} });
	element.props.clickHandler();

	return exporterFunction.mock.calls[0][0].sqon;
};

describe('DownloadButton', () => {
	it('filters a selected-rows export on the table row id field by default', () => {
		// Given a table whose row id field is analysis.analysis_id and two selected rows
		// When the export is clicked with no theme override
		// Then the export is filtered on that same field, not a hard-coded one
		expect(clickedSqon()).toEqual(SqonBuilder.in('analysis.analysis_id', ['DO_1', 'DO_2']).toValue());
	});

	it('uses the theme exportSelectedRowsField when one is configured', () => {
		// Given a theme that sets exportSelectedRowsField
		// When the export is clicked
		// Then the theme's field wins over the row id field
		expect(clickedSqon({ exportSelectedRowsField: 'file_autocomplete' })).toEqual(
			SqonBuilder.in('file_autocomplete', ['DO_1', 'DO_2']).toValue(),
		);
	});

	it('falls back to file_autocomplete for a selected-rows export when the table has no row id field', () => {
		// Given a table with no rowIdFieldName, and no theme override
		// When the export is clicked
		// Then the export is filtered on file_autocomplete, as before the row id default
		expect(clickedSqon({}, {})).toEqual(SqonBuilder.in('file_autocomplete', ['DO_1', 'DO_2']).toValue());
	});
});
