import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import nodeFs from 'node:fs';
import nodePath from 'node:path';
import { Platform } from 'obsidian';

import { DuplicateHandling } from '../../src/format-importer';
import { OneNoteFileImporter } from '../../src/formats/onenote-file';
import type { Page } from '../../src/formats/onenote-file/semantic/content';
import { ImportContext } from '../../src/import-context';
import { parseFrontMatterBlock } from '../../src/util';
import { SourceFile } from '../shims/picked';
import { MemoryVault, memoryApp } from '../shims/vault';

async function setup(parent = 'Section') {
	const vault = new MemoryVault();
	const importer = new OneNoteFileImporter(memoryApp(vault), { sourceEl: null, optionsEl: null } as never);
	await importer.ready;
	const folder = await vault.createFolder(parent);
	const ctx = new ImportContext();

	async function write(title: string, body = '') {
		const page: Page = {
			id: `page-${ctx.notes}`,
			title,
			level: 0,
			isConflictPage: false,
			isDeleted: false,
			outlines: [],
			directContent: body ? [{ kind: 'paragraph', runs: [{ text: body }], children: [] }] : [],
		};
		await importer['importPage'](ctx, page, folder);
		assert.deepEqual(ctx.failed, []);
	}

	async function read(name: string) {
		const file = vault.getMarkdownFiles().find(file => file.name === name);
		assert.ok(file, `Missing ${name}`);
		const note = parseFrontMatterBlock(await vault.read(file));
		assert.ok(note?.frontMatter['onenote-id']);
		return note.body.trim();
	}

	return { importer, ctx, write, read, vault };
}

test('a title-only page keeps its text even when the filename fits', async () => {
	const { write, read, ctx } = await setup();
	await write('Read this');
	assert.equal(await read('Read this.md'), '# Read this');
	assert.deepEqual(ctx.log, []);
});

test('different titles shortened to the same Windows filename keep both originals and report the actual filenames', async t => {
	const was = Platform.isWin;
	Platform.isWin = true;
	t.after(() => { Platform.isWin = was; });

	const { importer, write, read, ctx } = await setup('p'.repeat(127));
	importer['inlineTemplate'] = '{{content}}';
	const first = 'First step change habits!';
	const second = 'First step change mindset and more';
	await write(first);
	await write(second, 'Keep this paragraph');
	assert.equal(await read('First step change.md'), `# ${first}`);
	assert.equal(await read('First step change 1.md'), `# ${second}\n\nKeep this paragraph`);
	assert.equal(ctx.notes, 2);
	assert.deepEqual(ctx.log.map(entry => entry.name), [
		`Imported "${first}" as "First step change.md".`,
		`Imported "${second}" as "First step change 1.md".`,
	]);
});

test('a title that just fits the Windows budget leaves the body and log alone', async t => {
	const was = Platform.isWin;
	Platform.isWin = true;
	t.after(() => { Platform.isWin = was; });

	for (const [length, title] of [[126, 'First step change habits!'], [127, 'First step change habits']] as const) {
		const { write, read, ctx } = await setup('p'.repeat(length));
		await write(title, 'Text');
		assert.equal(await read(title + '.md'), 'Text');
		assert.deepEqual(ctx.log, []);
	}
});

test('characters removed from the filename survive in the note and import log', async () => {
	const { write, read, ctx } = await setup();
	await write('Distance: ds^2', 'Example');
	assert.equal(await read('Distance ds2.md'), '# Distance: ds^2\n\nExample');
	assert.deepEqual(ctx.log, [{ outcome: 'message', name: 'Imported "Distance: ds^2" as "Distance ds2.md".' }]);
});

test('a custom template with a custom note title gets the page title from source.title', async () => {
	const { importer, write, read } = await setup();
	importer['inlineTemplate'] = 'Original = {{source.title}}\n\n{{content}}';
	importer.noteTitleTemplate = 'Fixed';
	await write('Distance: ds^2', 'Example');
	assert.equal(await read('Fixed.md'), 'Original = Distance: ds^2\n\nExample');
});

test('a selected template file containing only {{content}} keeps the heading', async () => {
	const { importer, write, read, vault } = await setup();
	await vault.create('Content only.md', '{{content}}');
	importer.templatePath = 'Content only.md';
	await write('ds^2: x');
	assert.equal(await read('ds2 x.md'), '# ds^2: x');
});

test('the note title expression still receives the sanitized title, so Update finds earlier imports', async () => {
	const { importer, write, ctx, vault } = await setup();
	const existing = await vault.create('Section/ds2 x.md', 'Local');
	importer.noteTitleTemplate = '{{title | replace:":":" plus"}}';
	await write('ds^2: x');
	assert.deepEqual(vault.getMarkdownFiles().map(file => file.path), ['Section/ds2 x.md']);
	assert.notEqual(await vault.read(existing), 'Local');
	assert.equal(ctx.notes, 1);
});

test('the heading shows Markdown characters in the title literally', async () => {
	const { write, read } = await setup();
	await write('#######');
	assert.equal(await read('Untitled.md'), '# \\#######');
	await write('Project *Roadmap* #');
	assert.equal(await read('Project Roadmap.md'), '# Project \\*Roadmap\\* \\#');
});

test('the heading leaves other punctuation unescaped and keeps a multi-line title on one line', async () => {
	const { write, vault } = await setup();
	for (const title of ['R&D 50% C# notes: x^2 = 3', 'Line one\nLine two']) await write(title);
	const bodies = await Promise.all(vault.getMarkdownFiles().map(async file => parseFrontMatterBlock(await vault.read(file))?.body.trim()));
	assert.deepEqual(bodies, ['# R&D 50% C# notes: x^2 = 3', '# Line one Line two']);
});

test('a custom note title alone does not add a heading or a rename entry', async () => {
	const { importer, write, read, ctx } = await setup();
	importer.noteTitleTemplate = '{{title}} (OneNote)';
	await write('Plain', 'Text');
	await write(' Spaced ', 'Text');
	assert.equal(await read('Plain (OneNote).md'), 'Text');
	assert.equal(await read('Spaced (OneNote).md'), 'Text');
	assert.deepEqual(ctx.log, []);
	const preview = await importer['renderTemplatePreview']('{{content}}', {
		title: 'Plain', path: 'Section/Plain.md', content: 'Text', variables: { title: 'Plain' },
	});
	assert.equal(preview.content.trim(), 'Text');
});

test('skipping an existing note does not report a rename', async () => {
	const { importer, write, ctx, vault } = await setup();
	const existing = await vault.create('Section/ds2.md', 'Local');
	importer.duplicateHandling = DuplicateHandling.Skip;
	await write('ds^2');
	assert.equal(await vault.read(existing), 'Local');
	assert.equal(ctx.notes, 0);
	assert.deepEqual(ctx.log.map(entry => entry.outcome), ['skipped']);
});

test('preview and import keep a title-only page from a OneNote file', async () => {
	const { importer, ctx, read } = await setup();
	const file = new SourceFile('testOneNote2016.one');
	// Edit a copy in memory, keeping the lengths and offsets of the original records.
	const data = nodeFs.readFileSync(nodePath.join(__dirname, 'fixtures', file.name));
	const title = 'ds^2: x';
	for (const encoding of ['utf16le', 'ascii'] as const) {
		const original = Buffer.from('So good', encoding);
		for (let at = data.indexOf(original); at !== -1; at = data.indexOf(original, at + original.length)) {
			data.write(title, at, encoding);
		}
	}
	const body = 'This is one note 2016';
	const at = data.indexOf(body);
	assert.notEqual(at, -1);
	data.fill(0x20, at, at + body.length);
	file.read = async () => Uint8Array.from(data).buffer;
	importer.files = [file];

	const [sample] = await importer['templatePreviewSamples'](ctx);
	assert.equal(sample.content.trim(), '');
	const preview = await importer['renderTemplatePreview']('{{content}}', sample);
	await importer.import(ctx);
	assert.equal(await read('ds2 x.md'), '# ds^2: x');
	assert.equal(preview.content.trim(), (await importer.vault.read(importer.vault.getMarkdownFiles()[0])).trim());
	assert.equal(sample.variables?.title, title);
});
