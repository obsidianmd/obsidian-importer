import '../shims/dom';
import '../shims/runtime';

import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodePath from 'node:path';
import { test } from 'node:test';

import { parseYaml, TFile } from 'obsidian';

import { PickedFile } from '../../src/filesystem';
import { DuplicateHandling, NoteTemplateSample, TEMPLATE_PREVIEW_LIMIT } from '../../src/format-importer';
import { ReflectImporter, resolveAttachmentUrl } from '../../src/formats/reflect-json';
import { ReflectExport } from '../../src/formats/reflect/models';
import { ImportContext } from '../../src/import-context';
import { answerRequests } from '../shims/obsidian';
import { indexedApp, memoryApp, MemoryVault } from '../shims/vault';

function reflectFile(name: string, payload: unknown): PickedFile {
	const raw = typeof payload === 'string' ? payload : JSON.stringify(payload);
	const basename = name.replace(/\.json$/i, '');
	return {
		type: 'file',
		fullpath: name,
		name,
		basename,
		extension: 'json',
		readText: async () => raw,
	} as PickedFile;
}

function fixtureFile(filename: string): PickedFile {
	const fullpath = nodePath.join(__dirname, filename);
	return reflectFile(filename, nodeFs.readFileSync(fullpath, 'utf8'));
}

async function createImporter(outputLocation = 'Reflect', vault = new MemoryVault(), indexed = false) {
	const app = indexed ? indexedApp(vault) : memoryApp(vault);
	const subject = new ReflectImporter(app as never, {
		sourceEl: null,
		outputEl: null,
		optionsEl: null,
		plugin: null,
		importerId: 'reflect-json',
		abortController: new AbortController(),
	} as never);
	await subject.ready;
	subject.outputLocation = outputLocation;
	subject.indexImportedNotes();
	return { vault, subject };
}

function httpResponse(status: number, headers: Record<string, string>, arrayBuffer: ArrayBuffer) {
	return { status, headers, arrayBuffer };
}

function pngBytes(): ArrayBuffer {
	return new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]).buffer;
}

function bytes(text: string): ArrayBuffer {
	return new TextEncoder().encode(text).buffer;
}

test('option defaults are set before init() draws toggles', async () => {
	class Probe extends ReflectImporter {
		declare seenInInit: { downloadAttachments: boolean, tagsAsProperties: boolean, idProperty: string | null };

		init() {
			super.init();
			this.seenInInit = {
				downloadAttachments: this.downloadAttachments,
				tagsAsProperties: this.tagsAsProperties,
				idProperty: this.idProperty,
			};
		}
	}

	const subject = new Probe(memoryApp(new MemoryVault()), {
		sourceEl: null,
		outputEl: null,
		optionsEl: null,
		plugin: null,
		importerId: 'reflect-json',
		abortController: new AbortController(),
	} as never);
	await subject.ready;

	assert.deepEqual(subject.seenInInit, {
		downloadAttachments: false,
		tagsAsProperties: true,
		idProperty: 'reflect-id',
	});
	assert.equal(subject.downloadAttachments, false);
	assert.equal(subject.tagsAsProperties, true);
});

test('imports sample export with reflect-id, tags frontmatter, daily note names, and whole-ms timestamps', async () => {
	const { vault, subject } = await createImporter();
	subject.files = [fixtureFile('sample-reflect-export.json')];

	const ctx = new ImportContext();
	await subject.import(ctx);

	assert.equal(ctx.failed.length, 0, `unexpected failures: ${ctx.failed.join(', ')}`);
	assert.equal(ctx.notes, 17);

	// Daily note uses YYYY-MM-DD by default.
	const daily = vault.contents.get('Reflect/2025-01-01.md');
	assert.equal(typeof daily, 'string');
	assert.ok((daily as string).includes('reflect-id: note2'));

	// Tags are moved to properties and reflect-id is included.
	const tagged = vault.contents.get('Reflect/14 Backlinks and Tags Test.md') as string;
	assert.ok(tagged);
	const fmMatch = tagged.match(/^---\n([\s\S]*?)\n---\n/);
	assert.ok(fmMatch);
	assert.deepEqual(parseYaml(fmMatch[1]), {
		'reflect-id': 'note14',
		tags: ['meeting', 'project'],
	});
	assert.ok(!tagged.includes('#meeting'));

	// Timestamps are preserved in whole milliseconds.
	const basicFile = vault.getAbstractFileByPath('Reflect/01 Test Note Basic.md');
	assert.ok(basicFile instanceof TFile);
	assert.equal(basicFile.stat.ctime, Date.parse('2025-01-15T10:00:00.000Z'));
	assert.equal(basicFile.stat.mtime, Date.parse('2025-01-15T12:00:00.000Z'));

	// Remote images stay ![](url) when downloadAttachments is off.
	const imageNote = vault.contents.get('Reflect/16 Image Test.md') as string;
	assert.ok(imageNote.includes('![](https://httpbin.org/image/png)'));
});

test('keeps tags inline when tagsAsProperties is disabled', async () => {
	const { vault, subject } = await createImporter();
	subject.tagsAsProperties = false;
	subject.files = [fixtureFile('sample-reflect-export.json')];

	await subject.import(new ImportContext());

	const tagged = vault.contents.get('Reflect/14 Backlinks and Tags Test.md') as string;
	assert.ok(tagged.includes('#meeting'));
	assert.ok(!tagged.includes('tags:'));
});

test('supports incremental updates, preserving local edits and finding moved notes by reflect-id', async () => {
	const vault = new MemoryVault();
	const exportV1: ReflectExport = {
		notes: [
			{
				id: 'id-unchanged',
				subject: 'Unchanged',
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v1' }] }] }),
				created_at: '2025-01-01T00:00:00.000Z',
				updated_at: '2025-01-01T01:00:00.000Z',
			},
			{
				id: 'id-edited',
				subject: 'Edited',
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v1' }] }] }),
				created_at: '2025-01-01T00:00:00.000Z',
				updated_at: '2025-01-01T01:00:00.000Z',
			},
			{
				id: 'id-moved',
				subject: 'Moved',
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v1' }] }] }),
				created_at: '2025-01-01T00:00:00.000Z',
				updated_at: '2025-01-01T01:00:00.000Z',
			},
		],
	};

	const first = await createImporter('Reflect', vault, true);
	first.subject.files = [reflectFile('reflect.json', exportV1)];
	await first.subject.import(new ImportContext());

	// Simulate a user editing "Edited.md" later in Obsidian and moving "Moved.md" to Archive/.
	const editedFile = vault.getAbstractFileByPath('Reflect/Edited.md') as never;
	await vault.modify(editedFile, '---\nreflect-id: id-edited\n---\nlocal edit', {
		mtime: Date.parse('2025-02-01T00:00:00.000Z'),
	});
	const movedContent = vault.contents.get('Reflect/Moved.md') as string;
	vault.contents.delete('Reflect/Moved.md');
	await vault.create('Archive/Renamed.md', movedContent, {
		ctime: Date.parse('2025-01-01T00:00:00.000Z'),
		mtime: Date.parse('2025-01-01T01:00:00.000Z'),
	});

	const exportV2: ReflectExport = {
		notes: [
			exportV1.notes[0],
			{
				...exportV1.notes[1],
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v2' }] }] }),
				updated_at: '2025-01-15T00:00:00.000Z',
			},
			{
				...exportV1.notes[2],
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'v2 moved' }] }] }),
				updated_at: '2025-01-15T00:00:00.000Z',
			},
		],
	};

	const second = await createImporter('Reflect', vault, true);
	second.subject.duplicateHandling = DuplicateHandling.Update;
	second.subject.files = [reflectFile('reflect.json', exportV2)];
	const ctx2 = new ImportContext();
	await second.subject.import(ctx2);

	assert.equal(ctx2.notes, 1);
	assert.equal(ctx2.skipped.length, 2);
	assert.ok((vault.contents.get('Reflect/Edited.md') as string).includes('local edit'));
	assert.ok((vault.contents.get('Archive/Renamed.md') as string).includes('v2 moved'));
	assert.equal(vault.contents.has('Reflect/Moved.md'), false);
});

test('downloads attachments with deduplication, proxy unwrapping, mime/magic inference, and non-image guard', async () => {
	assert.equal(
		resolveAttachmentUrl('https://reflect.academy/_next/image?url=https%3A%2F%2Fcdn.example.com%2Fpic.png&w=640'),
		'https://cdn.example.com/pic.png',
	);
	assert.equal(resolveAttachmentUrl('/relative/pic.png'), null);

	const requests: string[] = [];
	const previous = answerRequests(req => {
		requests.push(req.url);
		if (req.url === 'https://httpbin.org/image/png') {
			return httpResponse(200, { 'Content-Type': 'application/octet-stream' }, pngBytes());
		}
		if (req.url === 'https://httpbin.org/image/jpeg') {
			return httpResponse(200, { 'content-type': 'image/jpeg' }, bytes('jpg-data'));
		}
		if (req.url === 'https://httpbin.org/bytes/16?ext=m4a') {
			return httpResponse(200, { 'content-type': 'audio/mp4' }, bytes('audio-data'));
		}
		if (req.url === 'https://httpbin.org/bytes/16?ext=docx') {
			return httpResponse(200, { 'content-type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document' }, bytes('docx-data'));
		}
		if (req.url === 'https://httpbin.org/bytes/16') {
			return httpResponse(200, { 'content-type': 'application/octet-stream' }, bytes('opaque-binary'));
		}
		if (req.url === 'https://httpbin.org/html') {
			// Uppercase Content-Type key verifies case-insensitive header lookup.
			return httpResponse(200, { 'Content-Type': 'text/html; charset=utf-8' }, bytes('<html>dead</html>'));
		}
		return httpResponse(404, {}, new ArrayBuffer(0));
	});

	try {
		const vault = new MemoryVault();
		const { subject } = await createImporter('Reflect', vault);
		subject.downloadAttachments = true;
		subject.files = [fixtureFile('hardening-edge-cases.json')];

		const ctx = new ImportContext();
		await subject.import(ctx);

		// Shared PNG URL across Image Collision A and B is downloaded only once.
		assert.equal(requests.filter(url => url === 'https://httpbin.org/image/png').length, 1);

		const collisionA = vault.contents.get('Reflect/Image Collision A.md') as string;
		const collisionB = vault.contents.get('Reflect/Image Collision B.md') as string;
		assert.ok(collisionA.includes('![[photo.png]]'));
		assert.ok(collisionA.includes('![[photo 1.png]]'));
		assert.ok(collisionB.includes('![[photo.png]]'));

		// Embeddable audio embeds; docx and unknown .bin stay plain links.
		const filesNote = vault.contents.get('Reflect/File Attachments.md') as string;
		assert.ok(filesNote.includes('![[memo.m4a]]'));
		assert.ok(filesNote.includes('[[notes.docx]]'));
		assert.ok(!filesNote.includes('![[notes.docx]]'));
		assert.match(filesNote, /\[\[reflect-attachment-\d+\.bin\]\]/);

		// Dead proxy HTML responses fail without saving HTML into the vault and fall back to remote image links.
		const deadProxy = vault.contents.get('Reflect/Dead Proxy Asset.md') as string;
		assert.equal((deadProxy.match(/!\[\]\(https:\/\/httpbin\.org\/html\)/g) ?? []).length, 2);
		assert.equal(vault.paths().some(p => p.includes('image.html')), false);
		assert.equal(ctx.failed.length, 2);

		// Re-importing reuses identical existing attachments instead of duplicating them.
		const second = await createImporter('Reflect', vault);
		second.subject.downloadAttachments = true;
		second.subject.duplicateHandling = DuplicateHandling.CreateCopy;
		second.subject.files = [reflectFile('reimport.json', {
			notes: [{
				id: 'reimport-img',
				subject: 'Reimport Img',
				document_json: JSON.stringify({
					type: 'doc',
					content: [{ type: 'image', attrs: { src: 'https://httpbin.org/image/png', fileName: 'photo.png' } }],
				}),
				created_at: '2026-02-27T15:00:00.000Z',
				updated_at: '2026-02-27T15:00:00.000Z',
			}],
		})];
		// CreateCopy duplicates, whereas Update reuses existing identical attachment bytes.
		second.subject.duplicateHandling = DuplicateHandling.Update;
		const ctx2 = new ImportContext();
		await second.subject.import(ctx2);
		assert.equal(ctx2.attachments, 0);
		assert.ok((vault.contents.get('Reflect/Reimport Img.md') as string).includes('![[photo.png]]'));
	}
	finally {
		answerRequests(previous);
	}
});

test('reports malformed Reflect JSON files cleanly and continues', async () => {
	const { subject } = await createImporter();
	subject.files = [reflectFile('broken.json', '{bad json')];

	const ctx = new ImportContext();
	await subject.import(ctx);

	assert.equal(ctx.notes, 0);
	assert.deepEqual(ctx.failed, ['broken.json']);
});

test('templatePreviewSamples previews up to TEMPLATE_PREVIEW_LIMIT notes without touching the vault', async () => {
	const { vault, subject } = await createImporter('Import');
	subject.files = [fixtureFile('sample-reflect-export.json')];

	const previewable = subject as unknown as {
		templatePreviewSamples(ctx: ImportContext): Promise<NoteTemplateSample[]>;
	};
	const samples = await previewable.templatePreviewSamples(new ImportContext());

	assert.equal(samples.length, TEMPLATE_PREVIEW_LIMIT);
	assert.equal(samples[0].title, '01 Test Note Basic');
	assert.equal(samples[0].path, 'Import/01 Test Note Basic.md');
	assert.equal(samples[0].sourceId, 'note1');
	assert.equal(samples[1].title, '2025-01-01');
	assert.deepEqual(vault.paths(), []);
});

test('disambiguates colliding note titles deterministically and keeps backlinks accurate', async () => {
	const { vault, subject } = await createImporter();
	const exportData: ReflectExport = {
		notes: [
			{
				id: 'first',
				subject: 'Meeting Notes',
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First copy' }] }] }),
				created_at: '2025-01-01T00:00:00.000Z',
				updated_at: '2025-01-01T00:00:00.000Z',
			},
			{
				id: 'second',
				subject: 'Meeting Notes',
				document_json: JSON.stringify({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second copy' }] }] }),
				created_at: '2025-01-02T00:00:00.000Z',
				updated_at: '2025-01-02T00:00:00.000Z',
			},
			{
				id: 'index',
				subject: 'Index',
				document_json: JSON.stringify({
					type: 'doc',
					content: [{
						type: 'paragraph',
						content: [
							{ type: 'backlink', attrs: { id: 'first', label: 'Meeting Notes' } },
							{ type: 'text', text: ' and ' },
							{ type: 'backlink', attrs: { id: 'second', label: 'Meeting Notes' } },
						],
					}],
				}),
				created_at: '2025-01-03T00:00:00.000Z',
				updated_at: '2025-01-03T00:00:00.000Z',
			},
		],
	};

	subject.files = [reflectFile('collisions.json', exportData)];
	await subject.import(new ImportContext());

	assert.ok((vault.contents.get('Reflect/Meeting Notes.md') as string).includes('First copy'));
	assert.ok((vault.contents.get('Reflect/Meeting Notes 1.md') as string).includes('Second copy'));
	assert.ok((vault.contents.get('Reflect/Index.md') as string).includes('[[Meeting Notes]] and [[Meeting Notes 1|Meeting Notes]]'));
});

test('retries transient 5xx attachment downloads without retrying non-image mismatches', async () => {
	let transientCalls = 0;
	let htmlCalls = 0;
	const previous = answerRequests(req => {
		if (req.url === 'https://example.com/flaky.png') {
			transientCalls++;
			if (transientCalls === 1) {
				return httpResponse(503, {}, new ArrayBuffer(0));
			}
			return httpResponse(200, { 'content-type': 'image/png' }, pngBytes());
		}
		if (req.url === 'https://example.com/dead.png') {
			htmlCalls++;
			return httpResponse(200, { 'Content-Type': 'text/html' }, bytes('<html></html>'));
		}
		return httpResponse(404, {}, new ArrayBuffer(0));
	});

	try {
		const { vault, subject } = await createImporter();
		subject.downloadAttachments = true;
		subject.backOff = async () => {};
		subject.files = [reflectFile('retry.json', {
			notes: [{
				id: 'retry-note',
				subject: 'Retry Note',
				document_json: JSON.stringify({
					type: 'doc',
					content: [
						{ type: 'image', attrs: { src: 'https://example.com/flaky.png', fileName: 'flaky.png' } },
						{ type: 'image', attrs: { src: 'https://example.com/dead.png' } },
					],
				}),
				created_at: '2025-01-01T00:00:00.000Z',
				updated_at: '2025-01-01T00:00:00.000Z',
			}],
		})];

		const ctx = new ImportContext();
		await subject.import(ctx);

		assert.equal(transientCalls, 2);
		assert.equal(htmlCalls, 1);
		const content = vault.contents.get('Reflect/Retry Note.md') as string;
		assert.ok(content.includes('![[flaky.png]]'));
		assert.ok(content.includes('![](https://example.com/dead.png)'));
		assert.equal(ctx.attachments, 1);
		assert.equal(ctx.failed.length, 1);
	}
	finally {
		answerRequests(previous);
	}
});

test('stops cleanly when cancelled mid-import', async () => {
	const { vault, subject } = await createImporter();
	subject.files = [fixtureFile('sample-reflect-export.json')];

	const ctx = new ImportContext();
	ctx.cancel();
	await subject.import(ctx);

	assert.equal(ctx.notes, 0);
	assert.deepEqual(vault.paths(), []);
});

