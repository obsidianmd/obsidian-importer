/**
 * Exports can repeat a column name. Jira writes one "Labels" column per label.
 */
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { defaultNoteTemplate, sanitizeYAMLKey } from '../../src/formats/csv/convert';
import { parseCSV } from '../../src/formats/csv/parse';

test('columns of the same name keep their own values', () => {
	const { headers, rows } = parseCSV('Summary,Labels,Labels,Labels\nFix it,ui,bug,\n', true);
	assert.deepEqual(headers, ['Summary', 'Labels', 'Labels 2', 'Labels 3']);
	assert.deepEqual(rows, [{ 'Summary': 'Fix it', 'Labels': 'ui', 'Labels 2': 'bug', 'Labels 3': '' }]);

	const properties = [...defaultNoteTemplate(headers, sanitizeYAMLKey).matchAll(/yaml_property:"([^"]*)"/g)].map(match => match[1]);
	assert.deepEqual(properties, ['Summary', 'Labels', 'Labels 2', 'Labels 3']);
});

test('a number that is taken by another column is skipped', () => {
	assert.deepEqual(
		parseCSV('Phone,Phone,Phone 2,Phone\n1,2,3,4\n', true).rows,
		[{ 'Phone': '1', 'Phone 3': '2', 'Phone 2': '3', 'Phone 4': '4' }]);
});

test('columns without a name stay without a name', () => {
	assert.deepEqual(parseCSV('a,,\n1,,\n', true).headers, ['a', '', '']);
});
