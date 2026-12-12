import { test } from 'node:test';
import assert from 'node:assert/strict';

import { liftHyperlinkFields, replaceAutoCorrectSymbols } from '../../src/formats/onenote-file/semantic/map';
import type { TextRun } from '../../src/formats/onenote-file/semantic/content';

function lift(runs: TextRun[]): TextRun[] {
	liftHyperlinkFields(runs);
	return runs;
}

test('a HYPERLINK field links the text after it and leaves no code behind', () => {
	assert.deepEqual(
		lift([{ text: 'see ﷟HYPERLINK "https://example.com/"' }, { text: 'the site', bold: true }, { text: ' for more' }]),
		[{ text: 'see ' }, { text: 'the site', bold: true, hyperlinkUrl: 'https://example.com/' }, { text: ' for more' }]);
});

test('a field code without its U+FDDF marker is lifted too', () => {
	assert.deepEqual(
		lift([
			{ text: 'a third party ' },
			{ text: 'HYPERLINK "http://example.com/tool.htm"' },
			{ text: 'backup tool', color: '#0000ff' },
			{ text: ' or Windows Backup.' },
		]),
		[
			{ text: 'a third party ' },
			{ text: 'backup tool', color: '#0000ff', hyperlinkUrl: 'http://example.com/tool.htm' },
			{ text: ' or Windows Backup.' },
		]);
});

test('a field code split over runs by formatting inside the address is read whole', () => {
	assert.deepEqual(
		lift([
			{ text: '﷟HYPERLINK "onenote:https://d.docs.live.net/x/Kitchen.one#' },
			{ text: '✔', bold: true },
			{ text: '%20Shelves&section-id={B}&page-id={9}&end"' },
			{ text: 'Wall cupboard' },
			{ text: ' big drawer' },
		]),
		[
			{ text: 'Wall cupboard', hyperlinkUrl: 'onenote:https://d.docs.live.net/x/Kitchen.one#✔%20Shelves&section-id={B}&page-id={9}&end' },
			{ text: ' big drawer' },
		]);
});

test('text before a field code in the same run stays unlinked', () => {
	assert.deepEqual(
		lift([{ text: 'go to HYPERLINK "https://example.com/"here' }]),
		[{ text: 'go to ' }, { text: 'here', hyperlinkUrl: 'https://example.com/' }]);
});

test('runs without a field are left as they are', () => {
	const runs = [{ text: 'HYPERLINK is a word here', italic: true }];
	assert.deepEqual(lift(runs), [{ text: 'HYPERLINK is a word here', italic: true }]);
});

test('a space that starts the next run stays outside the field code', () => {
	assert.deepEqual(
		lift([{ text: 'round the corner is the' }, { text: '\uFDDFHYPERLINK "http://example.com/"' }, { text: ' Harbour Café' }]),
		[{ text: 'round the corner is the' }, { text: ' Harbour Café', hyperlinkUrl: 'http://example.com/' }]);
	assert.deepEqual(
		lift([{ text: 'HYPERLINK "http://example.com/"' }, { text: 'tool', color: '#0000ff' }, { text: 'HYPERLINK "http://example.com/"' }, { text: ' ', color: '#0000ff' }, { text: 'or Windows' }]),
		[{ text: 'tool', color: '#0000ff', hyperlinkUrl: 'http://example.com/' }, { text: ' ', color: '#0000ff', hyperlinkUrl: 'http://example.com/' }, { text: 'or Windows' }]);
});

test('AutoCorrect arrows and faces from Wingdings become the characters they show', () => {
	assert.equal(replaceAutoCorrectSymbols('collaboration\uF0E0 next \uF0DF back \uF04A \uF193'), 'collaboration→ next ← back ☺ \uF193');
});
