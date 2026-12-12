import { test } from 'node:test';
import assert from 'node:assert/strict';

import { inReadingOrder } from '../../src/formats/onenote-file/semantic/map';
import type { Element } from '../../src/formats/onenote-file/semantic/content';

const block = (text: string): Element => ({ kind: 'paragraph', runs: [{ text }], children: [] });
const names = (elements: Element[]) => elements.map(element => element.kind === 'paragraph' ? element.runs[0].text : '?');

test('blocks are read top to bottom, not in the order they were made', () => {
	assert.deepEqual(names(inReadingOrder([
		{ element: block('pasted email'), left: 1, top: 8 },
		{ element: block('notes from the call'), left: 1, top: 2.4 },
	])), ['notes from the call', 'pasted email']);
});

test('blocks at nearly the same height are one row, read left to right', () => {
	assert.deepEqual(names(inReadingOrder([
		{ element: block('right column'), left: 20, top: 1.4 },
		{ element: block('left column'), left: 1, top: 2 },
		{ element: block('below'), left: 1, top: 6 },
	])), ['left column', 'right column', 'below']);
});

test('blocks without a place keep their order, ahead of the placed ones', () => {
	assert.deepEqual(names(inReadingOrder([
		{ element: block('placed'), left: 1, top: 1 },
		{ element: block('first unplaced') },
		{ element: block('second unplaced') },
	])), ['first unplaced', 'second unplaced', 'placed']);
});
