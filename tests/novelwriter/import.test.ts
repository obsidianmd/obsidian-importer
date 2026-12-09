/**
 * The novelWriter importer, run against the in-memory vault.
 *
 * "The Lighthouse Keeper" is a small invented project covering what the
 * importer has to handle: a novel root with a FOLDER, a chapter FILE with its
 * own scene FILEs, a name that is not a valid file name, a name ending in
 * ".md", a document missing from content/, and the Archive, Template and Trash
 * roots. Its default import is recorded under expected/.
 */
import '../shims/dom';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { parseYaml, TFile } from 'obsidian';

import { NodePickedFile, NodePickedFolder, PickedFile, PickedFolder, provideNodeModules } from '../../src/filesystem';
import { NovelWriterImporter } from '../../src/formats/novelwriter';
import { convertBody, documentTitle, longformScenes, readDocument } from '../../src/formats/novelwriter/convert';
import { ImportContext } from '../../src/import-context';
import { expectTree } from '../helpers';
import { indexedApp, MemoryVault } from '../shims/vault';

provideNodeModules({ fs: nodeFs as never, os: nodeOs, path: nodePath });

const PROJECT = nodePath.join(__dirname, 'The Lighthouse Keeper');

type Options = Partial<Record<'numberChapters' | 'includeArchive' | 'codex' | 'projectIndex', boolean>>;

async function importing(
	chosen: (PickedFile | PickedFolder)[] = [new NodePickedFolder(PROJECT)],
	options: Options = {},
	vault = new MemoryVault(),
): Promise<{ vault: MemoryVault, ctx: ImportContext }> {
	const subject = new NovelWriterImporter(indexedApp(vault) as never, { sourceEl: null, outputEl: null, optionsEl: null } as never);
	await subject.ready;
	Object.assign(subject, options);
	subject.chosen = chosen;
	subject.outputLocation = 'Import';

	const ctx = new ImportContext();
	subject.indexImportedNotes();
	await subject.import(ctx);
	await subject.finalizeMarkdownOutput(ctx);
	return { vault, ctx };
}

function frontmatter(vault: MemoryVault, path: string): Record<string, unknown> {
	const content = vault.contents.get(path);
	assert.equal(typeof content, 'string', `${path} was not written`);
	const match = /^---\n([\s\S]*?)\n---\n/.exec(content as string);
	assert.ok(match, `${path} has no frontmatter`);
	return parseYaml(match[1]) as Record<string, unknown>;
}

const INDEX = 'Import/The Lighthouse Keeper/The Lighthouse Keeper.md';

test('the project is imported as recorded', async () => {
	const { vault } = await importing();

	const produced = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'novelwriter-'));
	try {
		for (const path of vault.paths()) {
			const content = vault.contents.get(path);
			if (typeof content !== 'string') continue;
			const target = nodePath.join(produced, path);
			nodeFs.mkdirSync(nodePath.dirname(target), { recursive: true });
			nodeFs.writeFileSync(target, content);
		}
		expectTree(produced, nodePath.join(__dirname, 'expected'), 'The Lighthouse Keeper');
	}
	finally {
		nodeFs.rmSync(produced, { recursive: true, force: true });
	}
});

test('excluded roots and missing documents are reported, not written', async () => {
	const { vault, ctx } = await importing();

	assert.ok(!vault.paths().some(path => /\/(Archive|Templates|Trash)\//.test(path)));
	assert.ok(ctx.skipped.some(entry => entry.includes('Missing Harbour')));
	assert.equal(ctx.failed.length, 0);
});

test('every Longform scene resolves to a written note', async () => {
	const { vault } = await importing();

	const { longform } = frontmatter(vault, INDEX) as { longform: { sceneFolder: string, scenes: unknown[] } };
	const scenes = longform.scenes.flat(Infinity) as string[];
	assert.equal(scenes.length, 6);
	for (const scene of scenes) {
		const path = `Import/The Lighthouse Keeper/${longform.sceneFolder}/${scene}.md`;
		assert.ok(vault.getAbstractFileByPath(path) instanceof TFile, `${scene} does not resolve`);
	}
});

test('importing again updates the same notes', async () => {
	const { vault } = await importing();
	const before = vault.paths();

	const { ctx } = await importing(undefined, {}, vault);

	assert.deepEqual(vault.paths(), before);
	assert.equal(ctx.failed.length, 0);
});

test('the chosen options reach the import', async () => {
	const { vault } = await importing(undefined, { numberChapters: false, includeArchive: true, codex: true, projectIndex: false });

	assert.ok(vault.getAbstractFileByPath('Import/The Lighthouse Keeper/Novel/Title Page.md'));
	assert.ok(vault.getAbstractFileByPath('Import/The Lighthouse Keeper/Archive/Cut Scene.md'));
	assert.ok(!vault.getAbstractFileByPath(INDEX));
	assert.equal(frontmatter(vault, 'Import/The Lighthouse Keeper/Characters/Mara Quill.md')['codex'], 'character');
});

test('choosing nwProject.nwx imports its project', async () => {
	const { vault } = await importing([new NodePickedFile(nodePath.join(PROJECT, 'nwProject.nwx'))]);

	assert.ok(vault.getAbstractFileByPath(INDEX));
});

test('a scripted import of nwProject.nwx finds its project', async () => {
	const vault = new MemoryVault();
	const subject = new NovelWriterImporter(indexedApp(vault) as never, { sourceEl: null, outputEl: null, optionsEl: null } as never);
	await subject.ready;
	// What ImporterPlugin.runImport does: files, not chosen.
	subject.files = [new NodePickedFile(nodePath.join(PROJECT, 'nwProject.nwx'))];
	subject.outputLocation = 'Import';
	subject.indexImportedNotes();
	await subject.import(new ImportContext());

	assert.ok(vault.getAbstractFileByPath(INDEX));
});

test('a folder of projects imports each one', async () => {
	const { vault } = await importing([new NodePickedFolder(__dirname)]);

	assert.ok(vault.getAbstractFileByPath(INDEX));
});

test('novelWriter markup becomes Markdown', () => {
	assert.equal(
		convertBody('#! Title\n##! Unnumbered\n%Synopsis: A summary.\n% note\n%~ ignored\n%\n[b]bold[/b] [i]it[/i] [s]gone[/s] [m]mark[/m] x[sup]2[/sup]'),
		'# Title\n## Unnumbered\n%% Synopsis: A summary. %%\n%% note %%\n%% ignored %%\n\n**bold** *it* ~~gone~~ ==mark== x<sup>2</sup>',
	);
});

test('the header is removed and its dates kept', () => {
	assert.deepEqual(readDocument('%%~name: A\r\n%%~date: 2026-01-01 10:00:00/2026-01-02 11:00:00\r\n\r\nText\r\n'), {
		body: 'Text\n', created: '2026-01-01 10:00:00', modified: '2026-01-02 11:00:00',
	});
	assert.deepEqual(readDocument('%%~date: 2026-01-01 10:00:00\nText'), {
		body: 'Text', created: '2026-01-01 10:00:00', modified: '2026-01-01 10:00:00',
	});
});

test('document titles keep manuscript order', () => {
	assert.equal(documentTitle('notes.md'), 'notes');
	assert.equal(documentTitle('Prologue', 0, 12), '01 Prologue');
	assert.equal(documentTitle('Prologue', 0, 3), '1 Prologue');
});

test('scenes nest the way Longform encodes them', () => {
	assert.deepEqual(longformScenes('Book/Novel', [
		{ path: 'Book/Novel/1 Title.md', indent: 0 },
		{ path: 'Book/Novel/Part/1 Chapter.md', indent: 1 },
		{ path: 'Book/Novel/Part/1 Chapter/1 Scene.md', indent: 2 },
		{ path: 'Book/Novel/2 End.md', indent: 0 },
	]), ['1 Title', ['Part/1 Chapter', ['Part/1 Chapter/1 Scene']], '2 End']);
});
