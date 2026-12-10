import '../shims/dom';

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { downloadAttachment } from '../../src/formats/notion-api/attachment-helpers';
import type { BlockConversionContext, NotionAttachment } from '../../src/formats/notion-api/types';
import { answerRequests } from '../shims/obsidian';
import { MemoryVault } from '../shims/vault';
import { withoutWaiting } from '../helpers';

interface Written {
	path: string;
	data: ArrayBuffer;
}

function context(written: Written[], overrides: Partial<BlockConversionContext> = {}): BlockConversionContext {
	return {
		ctx: {
			isCancelled: () => false,
			shouldStop: async () => false,
			status: () => {},
			reportSkipped: () => {},
			reportFailed: (name: string, reason?: unknown) => assert.fail(`${name}: ${reason}`),
		},
		currentFolderPath: '',
		currentPageTitle: 'A page with an inline image',
		client: {},
		vault: {
			createBinary: async (path: string, data: ArrayBuffer) => {
				written.push({ path, data });
			},
			getAbstractFileByPath: () => null,
		},
		app: {},
		downloadExternalAttachments: true,
		getAvailableAttachmentPath: async (filename: string) => `Attachments/${filename}`,
		...overrides,
	} as unknown as BlockConversionContext;
}

function bytesOf(buffer: ArrayBuffer): number[] {
	return Array.from(new Uint8Array(buffer));
}

// The shortest GIF that decodes, so the bytes can be written out in full.
const GIF = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 0x01, 0x00, 0x01, 0x00, 0x00, 0x00, 0x00, 0x2c];
const GIF_BASE64 = 'R0lGODlhAQABAAAAACw=';

test('a base64 data URL is decoded rather than requested', async () => {
	const written: Written[] = [];
	const attachment: NotionAttachment = {
		type: 'external',
		url: `data:image/gif;base64,${GIF_BASE64}`,
		name: 'inline-image',
	};

	const result = await downloadAttachment(attachment, context(written));

	assert.equal(result.isLocal, true);
	assert.equal(result.filename, 'inline-image.gif');
	assert.equal(written.length, 1);
	assert.equal(written[0].path, 'Attachments/inline-image.gif');
	assert.deepEqual(bytesOf(written[0].data), GIF);
});

test('the extension comes from the media type when the name has none', async () => {
	const written: Written[] = [];

	const result = await downloadAttachment(
		{ type: 'external', url: `data:image/gif;base64,${GIF_BASE64}` },
		context(written)
	);

	assert.equal(result.filename, 'A page with an inline image.gif');
	assert.equal(written[0].path, 'Attachments/A page with an inline image.gif');
});

test('a dot in the fallback page title is not mistaken for an attachment extension', async () => {
	const written: Written[] = [];

	const result = await downloadAttachment(
		{ type: 'external', url: `data:image/gif;base64,${GIF_BASE64}` },
		context(written, { currentPageTitle: 'Version 1.2' })
	);

	assert.equal(result.filename, 'Version 1.2.gif');
	assert.equal(written[0].path, 'Attachments/Version 1.2.gif');
});

test('a percent-encoded data URL is decoded too', async () => {
	const written: Written[] = [];

	await downloadAttachment(
		{ type: 'external', url: 'data:text/plain,a%20b%2Bc', name: 'note.txt' },
		context(written)
	);

	assert.equal(new TextDecoder().decode(written[0].data), 'a b+c');
});

test('a malformed data URL fails that attachment and leaves the URL in place', async () => {
	const written: Written[] = [];
	const failures: string[] = [];
	const url = 'data:image/gif;base64';

	const result = await downloadAttachment(
		{ type: 'external', url, name: 'broken' },
		context(written, {
			ctx: {
				isCancelled: () => false,
				shouldStop: async () => false,
				status: () => {},
				reportSkipped: () => {},
				reportFailed: (name: string) => failures.push(name),
			},
		} as unknown as Partial<BlockConversionContext>)
	);

	assert.deepEqual(failures, ['Attachment: broken']);
	assert.equal(written.length, 0);
	assert.deepEqual(result, { path: url, isLocal: false });
});

function contextOverVault(vault: MemoryVault, reuseExistingAttachments: boolean): BlockConversionContext {
	const skipped: string[] = [];
	const skipReasons: unknown[] = [];

	return {
		ctx: {
			isCancelled: () => false,
			shouldStop: async () => false,
			status: () => {},
			reportSkipped: (name: string, reason?: unknown) => {
				skipped.push(name);
				skipReasons.push(reason);
			},
			reportFailed: (name: string, reason?: unknown) => assert.fail(`${name}: ${String(reason)}`),
		},
		skipped,
		skipReasons,
		currentFolderPath: '',
		client: {},
		vault,
		app: {},
		downloadExternalAttachments: true,
		reuseExistingAttachments,
		getAvailableAttachmentPath: async (filename: string) => {
			const dot = filename.lastIndexOf('.');
			const base = dot > 0 ? filename.slice(0, dot) : filename;
			const extension = dot > 0 ? filename.slice(dot + 1) : undefined;

			return vault.getAvailablePath(`Attachments/${base}`, extension);
		},
	} as unknown as BlockConversionContext;
}

function attachmentOf(bytes: number): NotionAttachment {
	return {
		type: 'external',
		url: `data:text/plain,${'x'.repeat(bytes)}`,
		name: 'photo.txt',
	};
}

test('an attachment already imported is linked rather than copied', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.create('Attachments/photo.txt', 'xxxxx');

	const context = contextOverVault(vault, true);
	const result = await downloadAttachment(attachmentOf(5), context);

	assert.equal(result.path, 'Attachments/photo', 'the link should point at the copy already there');
	assert.deepEqual(vault.paths(), ['Attachments/photo.txt'], 'nothing should have been written');
	assert.deepEqual((context as never as { skipped: string[] }).skipped, ['Attachment: photo.txt']);
});

test('an attachment of the same name but a different size is a different file', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.create('Attachments/photo.txt', 'xxxxx');

	const result = await downloadAttachment(attachmentOf(9), contextOverVault(vault, true));

	assert.equal(result.path, 'Attachments/photo 1');
	assert.deepEqual(vault.paths().sort(), ['Attachments/photo 1.txt', 'Attachments/photo.txt']);
});

test('without incremental import the copy is written even when it matches', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.create('Attachments/photo.txt', 'xxxxx');

	const result = await downloadAttachment(attachmentOf(5), contextOverVault(vault, false));

	assert.equal(result.path, 'Attachments/photo 1');
	assert.deepEqual(vault.paths().sort(), ['Attachments/photo 1.txt', 'Attachments/photo.txt']);
});

test('a file that takes the chosen path is given another name', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const createBinary = vault.createBinary.bind(vault);
	let firstWrite = true;

	vault.createBinary = async (path, data, options) => {
		if (firstWrite) {
			firstWrite = false;
			throw new Error('File already exists.');
		}

		return await createBinary(path, data, options);
	};

	const result = await downloadAttachment(attachmentOf(5), contextOverVault(vault, false));

	assert.equal(result.path, 'Attachments/photo 1');
	assert.deepEqual(vault.paths(), ['Attachments/photo 1.txt']);
});

test('a vault that refuses every name is not asked forever', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	let attempts = 0;

	vault.createBinary = async () => {
		attempts++;
		throw new Error('File already exists.');
	};

	const context = contextOverVault(vault, false);
	const failures: string[] = [];
	(context as unknown as { ctx: { reportFailed: unknown } }).ctx.reportFailed = (name: string) => failures.push(name);

	const result = await downloadAttachment(attachmentOf(5), context);

	assert.ok(attempts <= 21, `gave up after ${attempts} attempts`);
	assert.deepEqual(failures, ['Attachment: photo.txt']);
	assert.equal(result.isLocal, false, 'the attachment is reported rather than silently dropped');
});

function serving(bytes: number, options: { honoursRange?: boolean } = {}) {
	const { honoursRange = true } = options;
	const asked: string[] = [];
	const body = new TextEncoder().encode('x'.repeat(bytes)).buffer;

	answerRequests(request => {
		const ranged = Boolean(request.headers?.Range);
		asked.push(ranged ? 'range' : 'full');

		if (ranged && honoursRange) {
			const headers: Record<string, string> = {
				'content-range': `bytes 0-0/${bytes}`,
				'content-type': 'text/plain',
			};

			return { status: 206, headers, arrayBuffer: new TextEncoder().encode('x').buffer };
		}

		const headers: Record<string, string> = { 'content-type': 'text/plain' };

		return { status: 200, headers, arrayBuffer: body };
	});

	return { asked };
}

const REMOTE: NotionAttachment = { type: 'external', url: 'https://example.com/photo.txt', name: 'photo.txt' };

test('an attachment already in the vault is never fetched', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.create('Attachments/photo.txt', 'xxxxx');
	const server = serving(5);

	const result = await downloadAttachment(REMOTE, contextOverVault(vault, true));

	assert.equal(result.path, 'Attachments/photo');
	assert.deepEqual(server.asked, ['range'], 'the file itself should not have been fetched');
	assert.deepEqual(vault.paths(), ['Attachments/photo.txt']);
});

test('an attachment of a different size is fetched after the range says so', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.create('Attachments/photo.txt', 'xxxxx');
	const server = serving(9);

	const result = await downloadAttachment(REMOTE, contextOverVault(vault, true));

	assert.equal(result.path, 'Attachments/photo 1');
	assert.deepEqual(server.asked, ['range', 'full']);
});

test('a server that ignores the range is not asked a second time', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const server = serving(5, { honoursRange: false });
	const context = contextOverVault(vault, true);

	await downloadAttachment(REMOTE, context);
	await downloadAttachment(REMOTE, context);

	assert.deepEqual(server.asked, ['range', 'full', 'full']);
});

test('without incremental import nothing is probed', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const server = serving(5);

	await downloadAttachment(REMOTE, contextOverVault(vault, false));

	assert.deepEqual(server.asked, ['full']);
});

function answersWith(...statuses: number[]) {
	const asked: number[] = [];

	answerRequests(() => {
		const status = statuses[asked.length] ?? 200;
		asked.push(status);

		return {
			status,
			headers: { 'content-type': 'text/plain' },
			arrayBuffer: new TextEncoder().encode('xxxxx').buffer,
		};
	});

	return { asked };
}

test('a status that means "not now" is asked about again', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const server = answersWith(503, 500);

	const result = await withoutWaiting(() => downloadAttachment(REMOTE, contextOverVault(vault, false)));

	assert.deepEqual(server.asked, [503, 500, 200]);
	assert.equal(result.isLocal, true);
	assert.deepEqual(vault.paths(), ['Attachments/photo.txt']);
});

test('202 is worth another try from Notion, and not from anywhere else', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');

	const external = answersWith(202);
	await withoutWaiting(() => downloadAttachment(REMOTE, contextOverVault(vault, false)));
	assert.deepEqual(external.asked, [202], 'an external link should be asked once');

	const hosted = answersWith(202);
	await withoutWaiting(() => downloadAttachment({ ...REMOTE, type: 'file' }, contextOverVault(vault, false)));
	assert.deepEqual(hosted.asked, [202, 200], 'a Notion-hosted file should be asked again');
});

test('a status that will say the same thing next time is asked once', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const server = answersWith(404);

	await withoutWaiting(() => downloadAttachment(REMOTE, contextOverVault(vault, false)));

	assert.deepEqual(server.asked, [404]);
});

test('an external link that will not download is kept rather than lost', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	answersWith(404);
	const context = contextOverVault(vault, false);

	const result = await withoutWaiting(() => downloadAttachment(REMOTE, context));

	assert.equal(result.isLocal, false);
	assert.equal(result.path, REMOTE.url);
	assert.deepEqual((context as never as { skipped: string[] }).skipped, ['Attachment: photo.txt']);
});

test('a file Notion was hosting failing to download is a failure', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	answersWith(403);
	const failures: string[] = [];
	const context = contextOverVault(vault, false);
	(context as unknown as { ctx: { reportFailed: unknown } }).ctx.reportFailed = (name: string) => failures.push(name);

	const hosted: NotionAttachment = { ...REMOTE, type: 'file' };
	const result = await withoutWaiting(() => downloadAttachment(hosted, context));

	assert.deepEqual(failures, ['Attachment: photo.txt']);
	assert.equal(result.isLocal, false);
});

for (const [name, expected] of [['photo.bin', 'photo.gif'], ['preview.ashx', 'preview.gif'], ['download.php', 'download.gif'], ['image.aspx', 'image.gif']]) {
	test(`a generic download suffix is replaced by the image extension: ${name}`, async () => {
		const written: Written[] = [];
		const result = await downloadAttachment(
			{ type: 'external', url: `data:image/gif;base64,${GIF_BASE64}`, name }, context(written)
		);
		assert.equal(result.filename, expected);
		assert.equal(written[0].path, `Attachments/${expected}`);
		assert.deepEqual(bytesOf(written[0].data), GIF);
	});
}

test('a meaningful extension is preserved despite a different response media type', async () => {
	const written: Written[] = [];
	const result = await downloadAttachment(
		{ type: 'external', url: `data:image/gif;base64,${GIF_BASE64}`, name: 'original.png' }, context(written)
	);
	assert.equal(result.filename, 'original.png');
});

test('a generic suffix without an image media type is preserved', async () => {
	const written: Written[] = [];
	const result = await downloadAttachment(
		{ type: 'external', url: 'data:application/octet-stream;base64,AAAA', name: 'archive.bin' }, context(written)
	);
	assert.equal(result.filename, 'archive.bin');
});

test('a corrected attachment name is reused on a repeated import', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const attachment: NotionAttachment = {type: 'external', url: `data:image/gif;base64,${GIF_BASE64}`, name: 'photo.bin'};
	const first = await downloadAttachment(attachment, contextOverVault(vault, true));
	const second = await downloadAttachment(attachment, contextOverVault(vault, true));
	assert.equal(first.filename, 'photo.gif');
	assert.equal(second.path, first.path);
	assert.deepEqual(vault.paths(), ['Attachments/photo.gif']);
});

test('HTTP image suffix correction is consistent between download and range-based reuse', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const asked: string[] = [];
	answerRequests(request => {
		const range = request.headers?.Range === 'bytes=0-0';
		asked.push(range ? 'range' : 'full');
		const headers: Record<string, string> = {'content-type': 'image/gif'};
		if (range) headers['content-range'] = `bytes 0-0/${GIF.length}`;
		return {status: range ? 206 : 200, headers, arrayBuffer: new Uint8Array(range ? GIF.slice(0, 1) : GIF).buffer};
	});
	const attachment: NotionAttachment = {type:'file', url:'https://example.com/download.php', name:'download.php'};
	const ctx = contextOverVault(vault, true);
	const first = await downloadAttachment(attachment, ctx);
	const second = await downloadAttachment(attachment, ctx);
	assert.equal(first.filename, 'download.gif');
	assert.equal(second.path, first.path);
	assert.deepEqual(asked, ['range', 'full', 'range']);
	assert.deepEqual(vault.paths(), ['Attachments/download.gif']);
});

test('full download sends Cache-Control: no-cache so a prior range probe does not poison it', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const fullHeaders: Array<Record<string, string> | undefined> = [];
	let rangeCached = false;

	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'image/gif' };
		if (request.headers?.Range === 'bytes=0-0') {
			rangeCached = true;
			headers['content-range'] = `bytes 0-0/${GIF.length}`;
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
			};
		}

		fullHeaders.push(request.headers);
		const cacheControl = request.headers?.['Cache-Control'] ?? request.headers?.['cache-control'] ?? '';
		const bypassesCache = cacheControl.toLowerCase().includes('no-cache');
		const body = rangeCached && !bypassesCache ? GIF.slice(0, 1) : GIF;

		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(body).buffer,
		};
	});

	const attachment: NotionAttachment = { type: 'file', url: 'https://example.com/image.gif', name: 'image.gif' };
	const result = await downloadAttachment(attachment, contextOverVault(vault, true));

	assert.equal(result.isLocal, true);
	assert.equal(fullHeaders.length, 1);
	assert.equal(fullHeaders[0]?.['Cache-Control'], 'no-cache');
	const saved = vault.getAbstractFileByPath('Attachments/image.gif');
	assert.ok(saved, 'the attachment should be written to the vault');
	assert.deepEqual(bytesOf(await vault.readBinary(saved as never)), GIF);
});

test('a truncated download smaller than the probed size is rejected instead of written', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');

	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'image/gif' };
		if (request.headers?.Range === 'bytes=0-0') {
			headers['content-range'] = `bytes 0-0/${GIF.length}`;
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
			};
		}

		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
		};
	});

	const hosted: NotionAttachment = { type: 'file', url: 'https://example.com/image.gif', name: 'image.gif' };
	const failures: Array<{ name: string, reason: unknown }> = [];
	const ctx = contextOverVault(vault, true);
	(ctx as unknown as { ctx: { reportFailed: unknown } }).ctx.reportFailed = (name: string, reason?: unknown) => {
		failures.push({ name, reason });
	};

	const hostedResult = await downloadAttachment(hosted, ctx);

	assert.equal(hostedResult.isLocal, false);
	assert.equal(hostedResult.path, hosted.url);
	assert.deepEqual(vault.paths(), []);
	assert.equal(failures.length, 1);
	assert.equal(failures[0].name, 'Attachment: image.gif');
	assert.match(String(failures[0].reason), /1.*14/);

	const external: NotionAttachment = { type: 'external', url: 'https://example.com/ext.gif', name: 'ext.gif' };
	const externalCtx = contextOverVault(vault, true);
	const externalResult = await downloadAttachment(external, externalCtx);

	assert.equal(externalResult.isLocal, false);
	assert.equal(externalResult.path, external.url);
	assert.deepEqual(vault.paths(), []);
	const externalSkipped = externalCtx as never as { skipped: string[], skipReasons: unknown[] };
	assert.deepEqual(externalSkipped.skipped, ['Attachment: ext.gif']);
	assert.equal(externalSkipped.skipReasons.length, 1);
	assert.match(String(externalSkipped.skipReasons[0]), /incomplete download.*1.*14/i);
});

test('range probe sends Cache-Control: no-cache, no-store alongside Range', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.createBinary('Attachments/image.gif', new Uint8Array(GIF).buffer);
	const probeHeaders: Array<Record<string, string> | undefined> = [];

	answerRequests(request => {
		probeHeaders.push(request.headers);
		return {
			status: 206,
			headers: {
				'content-type': 'image/gif',
				'content-range': `bytes 0-0/${GIF.length}`,
			},
			arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
		};
	});

	const attachment: NotionAttachment = { type: 'file', url: 'https://example.com/image.gif', name: 'image.gif' };
	const result = await downloadAttachment(attachment, contextOverVault(vault, true));

	assert.equal(result.isLocal, true);
	assert.equal(probeHeaders.length, 1);
	assert.equal(probeHeaders[0]?.Range, 'bytes=0-0');
	assert.equal(probeHeaders[0]?.['Cache-Control'], 'no-cache, no-store');
});

test('a gzip-encoded response smaller than Content-Range is saved instead of rejected', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');

	// Case 1: Content-Encoding: gzip on the 206 probe response
	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'image/gif' };
		if (request.headers?.Range === 'bytes=0-0') {
			headers['content-range'] = 'bytes 0-0/100';
			headers['content-encoding'] = 'gzip';
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
			};
		}

		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(GIF).buffer,
		};
	});

	const probeEncodedCtx = contextOverVault(vault, true);
	const first: NotionAttachment = { type: 'file', url: 'https://example.com/probe-gzip.gif', name: 'probe-gzip.gif' };
	const firstResult = await downloadAttachment(first, probeEncodedCtx);

	assert.equal(firstResult.isLocal, true);
	assert.equal(probeEncodedCtx.rangeProbe?.answered, true, 'a compressed 206 probe should not disable future range probes');
	const savedFirst = vault.getAbstractFileByPath('Attachments/probe-gzip.gif');
	assert.ok(savedFirst);
	assert.deepEqual(bytesOf(await vault.readBinary(savedFirst as never)), GIF);

	// Case 2: uncompressed 206 probe, but Content-Encoding: gzip on the 200 full GET
	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'image/gif' };
		if (request.headers?.Range === 'bytes=0-0') {
			headers['content-range'] = 'bytes 0-0/100';
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
			};
		}

		headers['Content-Encoding'] = 'gzip';
		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(GIF).buffer,
		};
	});

	const second: NotionAttachment = { type: 'file', url: 'https://example.com/full-gzip.gif', name: 'full-gzip.gif' };
	const secondResult = await downloadAttachment(second, contextOverVault(vault, true));

	assert.equal(secondResult.isLocal, true);
	const savedSecond = vault.getAbstractFileByPath('Attachments/full-gzip.gif');
	assert.ok(savedSecond);
	assert.deepEqual(bytesOf(await vault.readBinary(savedSecond as never)), GIF);
});

test('a corrupt 1-byte attachment in the vault is not reused when importing a larger file', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	await vault.createBinary('Attachments/image.gif', new Uint8Array(GIF.slice(0, 1)).buffer);

	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'image/gif' };
		if (request.headers?.Range === 'bytes=0-0') {
			headers['content-range'] = `bytes 0-0/${GIF.length}`;
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(GIF.slice(0, 1)).buffer,
			};
		}

		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(GIF).buffer,
		};
	});

	const attachment: NotionAttachment = { type: 'file', url: 'https://example.com/image.gif', name: 'image.gif' };
	const ctx = contextOverVault(vault, true);
	const result = await downloadAttachment(attachment, ctx);

	assert.equal(result.isLocal, true);
	assert.equal(result.path, 'Attachments/image 1');
	assert.deepEqual((ctx as never as { skipped: string[] }).skipped, []);
	assert.deepEqual(vault.paths().sort(), ['Attachments/image 1.gif', 'Attachments/image.gif']);
	const saved = vault.getAbstractFileByPath('Attachments/image 1.gif');
	assert.ok(saved);
	assert.deepEqual(bytesOf(await vault.readBinary(saved as never)), GIF);
});

test('a legitimately 1-byte attachment matching its probed size is saved', async () => {
	const vault = new MemoryVault();
	await vault.createFolder('Attachments');
	const oneByte = [0x61];

	answerRequests(request => {
		const headers: Record<string, string> = { 'content-type': 'text/plain' };
		if (request.headers?.Range === 'bytes=0-0') {
			headers['content-range'] = 'bytes 0-0/1';
			return {
				status: 206,
				headers,
				arrayBuffer: new Uint8Array(oneByte).buffer,
			};
		}

		return {
			status: 200,
			headers,
			arrayBuffer: new Uint8Array(oneByte).buffer,
		};
	});

	const attachment: NotionAttachment = { type: 'file', url: 'https://example.com/tiny.txt', name: 'tiny.txt' };
	const result = await downloadAttachment(attachment, contextOverVault(vault, true));

	assert.equal(result.isLocal, true);
	assert.deepEqual(vault.paths(), ['Attachments/tiny.txt']);
	const saved = vault.getAbstractFileByPath('Attachments/tiny.txt');
	assert.deepEqual(bytesOf(await vault.readBinary(saved as never)), oneByte);
});
