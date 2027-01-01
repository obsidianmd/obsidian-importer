import { test } from 'node:test';
import assert from 'node:assert/strict';

import nodeFs from 'node:fs';
import nodePath from 'node:path';

import { OneNoteFormatError } from '../../src/formats/onenote-file/errors';
import { DEFAULT_READER_OPTIONS } from '../../src/formats/onenote-file/onestore/options';
import { groupsOf, readSections } from '../../src/formats/onenote-file/package';
function fixture(name: string): Uint8Array {
	return new Uint8Array(nodeFs.readFileSync(nodePath.join(__dirname, 'fixtures', name)));
}

test('standalone sections use the caller’s asset size limit', () => {
	const name = 'testOneNoteEmbeddedWordDoc.one';
	const data = fixture(name);
	const [withDefaults] = readSections(data, name);
	assert.ok(withDefaults.read().pages.length > 0);

	const [withLimit] = readSections(data, name, undefined, undefined, { ...DEFAULT_READER_OPTIONS, maxAssetBytes: 1 });
	assert.throws(
		withLimit.read,
		(error: unknown) => error instanceof OneNoteFormatError && error.code === 'ONENOTE_ASSET_LIMIT');
});

test('packaged sections use the caller’s page graph limit', () => {
	const name = 'makecab-lzx-notebook.onepkg';
	const data = fixture(name);
	const [withDefaults] = readSections(data, name);
	assert.ok(withDefaults.read().pages.length > 0);

	const [withLimit] = readSections(data, name, undefined, undefined, { ...DEFAULT_READER_OPTIONS, maxPageGraphNodes: 0 });
	assert.deepEqual(withLimit.read().pages, []);
});


test('a section at the top of a notebook is in no group', () => {
	assert.deepEqual(groupsOf('Week 1.one'), []);
	assert.deepEqual(groupsOf('.\\Week 1.one'), []);
});

test('a section inside section groups keeps them, outermost first', () => {
	// A Cabinet records a directory on the entry, with either separator.
	assert.deepEqual(groupsOf('Projects\\Roadmap.one'), ['Projects']);
	assert.deepEqual(groupsOf('Projects/Roadmap.one'), ['Projects']);
	assert.deepEqual(groupsOf('Work\\Projects\\Roadmap.one'), ['Work', 'Projects']);
});

test('an empty path segment is not a group', () => {
	assert.deepEqual(groupsOf('Work\\\\Roadmap.one'), ['Work']);
});
