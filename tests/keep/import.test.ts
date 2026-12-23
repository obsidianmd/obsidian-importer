import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { KeepImporter } from '../../src/formats/keep-json';
import { ImportContext } from '../../src/import-context';
import { SourceFile } from '../shims/picked';
import { MemoryVault, memoryApp } from '../shims/vault';
import { zipOf } from '../shims/zip';

class TestingKeepImporter extends KeepImporter {
	override init(): void {}
}

function importer(vault: MemoryVault): TestingKeepImporter {
	return new TestingKeepImporter(
		memoryApp(vault),
		{ sourceEl: null, outputEl: null, optionsEl: null } as never,
	);
}

test('re-importing an unchanged Keep attachment does not create another copy', async () => {
	const vault = new MemoryVault();
	const attachment = new SourceFile('drawing.png', 'same bytes');

	const first = importer(vault);
	await first.ready;
	first.indexImportedNotes();
	const firstContext = new ImportContext();
	await first.importAttachment(attachment, vault.root, firstContext);

	const second = importer(vault);
	await second.ready;
	second.indexImportedNotes();
	const secondContext = new ImportContext();
	await second.importAttachment(attachment, vault.root, secondContext);

	assert.deepEqual(vault.paths(), ['drawing.png']);
	assert.equal(firstContext.attachments, 1);
	assert.deepEqual(secondContext.skipped, ['drawing.png']);
});

test('same-named Keep attachments with different bytes remain distinct', async () => {
	const vault = new MemoryVault();
	const subject = importer(vault);
	await subject.ready;
	subject.indexImportedNotes();

	await subject.importAttachment(new SourceFile('drawing.png', 'first'), vault.root, new ImportContext());
	await subject.importAttachment(new SourceFile('drawing.png', 'second'), vault.root, new ImportContext());

	assert.deepEqual(vault.paths(), ['drawing.png', 'drawing 1.png']);
});

test('Keep reports unresolved attachments after processing all selected zips', async () => {
	const vault = new MemoryVault();
	const subject = importer(vault);
	await subject.ready;
	subject.indexImportedNotes();
	subject.files = [
		await zipOf({
			'Takeout/Keep/Receipt.json': JSON.stringify({
				createdTimestampUsec: 1690425909718000,
				userEditedTimestampUsec: 0,
				attachments: [
					{ filePath: 'missing.png', mimetype: 'image/png' },
					{ filePath: 'later.png', mimetype: 'image/png' },
				],
			}),
		}, 'Part 1.zip'),
		await zipOf({ 'Takeout/Keep/later.png': 'image bytes' }, 'Part 2.zip'),
	];

	const ctx = new ImportContext();
	await subject.import(ctx);

	assert.equal(ctx.notes, 1);
	assert.equal(ctx.attachments, 1);
	assert.deepEqual(ctx.failed, []);
	assert.deepEqual(ctx.skipped, []);
	assert.match(await vault.read({ path: 'Import/Receipt.md' }), /!\[\[missing\.png\]\]/);
	assert.equal(ctx.log.length, 1);
	assert.equal(ctx.log[0].outcome, 'message');
	assert.match(ctx.log[0].name, /Receipt/);
	assert.match(ctx.log[0].name, /missing\.png/);
	assert.doesNotMatch(ctx.log[0].name, /later\.png/);
});
