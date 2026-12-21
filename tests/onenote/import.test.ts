import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { OnenotePage } from '@microsoft/microsoft-graph-types';

import { findingNotes, OneNoteImporter } from '../../src/formats/onenote';
import { ImportContext } from '../../src/import-context';
import { DuplicateHandling } from '../../src/format-importer';

test('a malformed page is not swallowed before the import can report it', async () => {
	const subject = Object.create(OneNoteImporter.prototype) as OneNoteImporter;
	const page = { id: 'page', title: 'Broken page' } as OnenotePage;

	await assert.rejects(subject.processFile(new ImportContext(), 'not multipart', page), /input string is incorrect/);
});

function importerOverPages(pages: OnenotePage[], overrides: Partial<OneNoteImporter>): OneNoteImporter {
	const subject = Object.create(OneNoteImporter.prototype) as OneNoteImporter;
	Object.assign(subject, {
		selectedSections: [{ id: 'section', title: 'Section' }],
		notebooks: [],
		sectionPages: new Map(),
		readingAhead: new Map(),
		readAheadQueue: Promise.resolve(),
		previewContentReads: new Map(),
		previewReadAhead: Promise.resolve(),
		pagesGeneration: 0,
		graphData: { accessToken: 'token' },
		duplicateHandling: DuplicateHandling.CreateCopy,
		host: { plugin: null, abortController: new AbortController() },
		getOutputFolder: async () => ({ name: 'OneNote', path: 'OneNote' }),
		insertPagesToSection: () => {},
	}, overrides);
	return subject;
}

function watchedContext(): { progress: ImportContext, failed: string[], skipped: string[] } {
	const failed: string[] = [];
	const skipped: string[] = [];
	const progress = new ImportContext();
	progress.reportFailed = (name: string) => void failed.push(name);
	progress.reportSkipped = (name: string) => void skipped.push(name);
	return { progress, failed, skipped };
}

const eightPages: OnenotePage[] = Array.from({ length: 8 }, (_, i) => ({
	id: `page-${i}`, title: `Page ${i}`, contentUrl: `page-id=page-${i}}`,
}));

test('pages that will not convert are reported without ending the import', async () => {
	const { progress, failed, skipped } = watchedContext();

	const subject = importerOverPages(eightPages, {
		fetchResource: async (url: string) => url.includes('/pages?')
			? { value: eightPages }
			: 'not a multipart document',
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	assert.deepEqual(failed, eightPages.map(page => page.title));
	assert.deepEqual(skipped, [], 'no page should be abandoned as collateral');
});

test('the total is the whole import from the first note, not one section at a time', async () => {
	const sections = [
		{ id: 'a', title: 'A', pages: 3 },
		{ id: 'b', title: 'B', pages: 5 },
		{ id: 'c', title: 'C', pages: 2 },
	];
	const pagesOf = (id: string, n: number): OnenotePage[] => Array.from({ length: n }, (_, i) => ({
		id: `${id}-${i}`, title: `${id} ${i}`, contentUrl: `page-id=${id}-${i}}`,
	}));

	const reports: Array<[number, number]> = [];
	const progress = new ImportContext();
	progress.reportProgress = (current: number, total: number) => void reports.push([current, total]);

	const subject = importerOverPages([], {
		selectedSections: sections.map(s => ({ id: s.id, title: s.title })),
		fetchResource: async (url: string) => {
			const section = sections.find(s => url.includes(`/sections/${s.id}/pages`));
			return section ? { value: pagesOf(section.id, section.pages) } : 'content';
		},
		processFile: async () => {},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	const counting = reports.filter(([current]) => current === 0).map(([, total]) => total);
	assert.deepEqual(counting, [3, 8, 10, 10], 'the total should grow with each section read');

	const importing = reports.filter(([current]) => current > 0);
	assert.deepEqual([...new Set(importing.map(([, total]) => total))], [10]);
	assert.deepEqual(importing.map(([current]) => current), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
});

test('page lists read ahead of the import are not fetched twice', async () => {
	const listed: string[] = [];
	const pages = [{ id: 'p', title: 'P', contentUrl: 'page-id=p}' }] as OnenotePage[];

	const subject = importerOverPages([], {
		sectionPages: new Map([['section', pages]]),
		fetchResource: async (url: string) => {
			if (url.includes('/pages?')) listed.push(url);
			return url.includes('/pages?') ? { value: pages } : 'content';
		},
		processFile: async () => {},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(new ImportContext());

	assert.deepEqual(listed, [], 'the cached list should be used as it stands');
});

test('moving past the source step reads the first ten preview pages ahead', async () => {
	const pages = Array.from({ length: 12 }, (_, index) => ({
		id: `p-${index}`,
		title: `Page ${index}`,
		contentUrl: `page-id=p-${index}}`,
	})) as OnenotePage[];
	const contentReads: string[] = [];
	const subject = importerOverPages(pages, {
		sectionPages: new Map([['section', pages]]),
		fetchResource: async (url: string) => {
			contentReads.push(url);
			return `content for ${url}`;
		},
	} as unknown as Partial<OneNoteImporter>);
	const inner = subject as unknown as {
		previewReadAhead: Promise<void>;
		previewPageContent(page: OnenotePage, progress?: ImportContext): Promise<string>;
	};

	subject.prefetchTemplatePreview();
	await inner.previewReadAhead;

	assert.equal(contentReads.length, 10);
	assert.match(contentReads[0], /pages\/p-0\/content/);
	assert.match(contentReads[9], /pages\/p-9\/content/);

	await inner.previewPageContent(pages[0], new ImportContext());
	assert.equal(contentReads.length, 10, 'the visible preview should reuse the speculative request');
});

test('a failed speculative preview read can retry with the visible progress context', async () => {
	const page = { id: 'p', title: 'Page', contentUrl: 'page-id=p}' } as OnenotePage;
	let contentReads = 0;
	const subject = importerOverPages([page], {
		sectionPages: new Map([['section', [page]]]),
		fetchResource: async () => {
			contentReads++;
			if (contentReads === 1) throw new Error('background request refused');
			return 'content';
		},
	} as unknown as Partial<OneNoteImporter>);
	const inner = subject as unknown as {
		previewReadAhead: Promise<void>;
		previewPageContent(page: OnenotePage, progress?: ImportContext): Promise<string>;
	};

	subject.prefetchTemplatePreview();
	await inner.previewReadAhead;
	assert.equal(await inner.previewPageContent(page, new ImportContext()), 'content');
	assert.equal(contentReads, 2);
});

test('a section missed by the read-ahead is still fetched by the import', async () => {
	const listed: string[] = [];
	const pages = [{ id: 'p', title: 'P', contentUrl: 'page-id=p}' }] as OnenotePage[];

	const subject = importerOverPages([], {
		sectionPages: new Map(),
		fetchResource: async (url: string) => {
			if (url.includes('/pages?')) listed.push(url);
			return url.includes('/pages?') ? { value: pages } : 'content';
		},
		processFile: async () => {},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(new ImportContext());

	assert.equal(listed.length, 1, 'a read-ahead that failed or never ran must not lose the section');
	assert.match(listed[0], /%24top=100/, 'and asks for more than the default 20 a time');
});

test('unticking a section drops it from the read-ahead queue', async () => {
	const listed: string[] = [];
	let releaseFirst: () => void = () => {};
	const firstInFlight = new Promise<void>(resolve => { releaseFirst = resolve; });

	const subject = importerOverPages([], {
		sectionPages: new Map(),
		selectedSections: [
			{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }, { id: 'c', title: 'C' },
		],
		fetchResource: async (url: string) => {
			const id = /sections\/([^/]+)\//.exec(url)?.[1] ?? '';
			listed.push(id);
			if (id === 'a') await firstInFlight;
			return { value: [] };
		},
	} as unknown as Partial<OneNoteImporter>);

	(subject as unknown as { prefetchSelectedPages(): void }).prefetchSelectedPages();

	subject.selectedSections = [{ id: 'a', title: 'A' }] as OneNoteImporter['selectedSections'];
	releaseFirst();
	await (subject as unknown as { readAheadQueue: Promise<void> }).readAheadQueue;

	assert.deepEqual(listed, ['a'], 'only the section already being read should have been asked for');
});

test('reloading the notebooks reads the page lists again', async () => {
	const listed: string[] = [];
	const pages = [{ id: 'p', title: 'P', contentUrl: 'page-id=p}' }] as OnenotePage[];

	const subject = importerOverPages([], {
		sectionPages: new Map([['section', pages]]),
		fetchResource: async (url: string) => {
			if (url.includes('/pages?')) listed.push(url);
			return url.includes('/pages?') ? { value: pages } : 'content';
		},
		processFile: async () => {},
		picker: { load: async (read: () => Promise<unknown>) => void await read() },
		readNotebooks: async () => [],
	} as unknown as Partial<OneNoteImporter>);

	await subject.showSectionPickerUI();
	await subject.import(new ImportContext());

	assert.equal(listed.length, 1, 'a list read before the reload no longer describes the section');
});

test('a read still in flight when the notebooks reload is not taken as the answer', async () => {
	let releaseFirst: () => void = () => {};
	const firstInFlight = new Promise<void>(resolve => { releaseFirst = resolve; });
	const stale = [{ id: 'stale', title: 'Stale', contentUrl: 'page-id=stale}' }] as OnenotePage[];

	const subject = importerOverPages([], {
		sectionPages: new Map(),
		fetchResource: async (url: string) => {
			if (!url.includes('/pages?')) return 'content';
			await firstInFlight;
			return { value: stale };
		},
		picker: { load: async (read: () => Promise<unknown>) => void await read() },
		readNotebooks: async () => [],
	} as unknown as Partial<OneNoteImporter>);

	const inner = subject as unknown as { prefetchSelectedPages(): void, readAheadQueue: Promise<void> };

	inner.prefetchSelectedPages();
	await subject.showSectionPickerUI();
	releaseFirst();
	await inner.readAheadQueue;

	const cached = (subject as unknown as { sectionPages: Map<string, OnenotePage[]> }).sectionPages;
	assert.equal(cached.size, 0, 'the reload disowned the read that was already running');
});

test('signing out forgets which kind of account it was', () => {
	const stored = new Map<string, unknown>([['onenote-importer-account-type', 'organization']]);

	const subject = Object.create(OneNoteImporter.prototype) as OneNoteImporter;
	Object.assign(subject, {
		app: {
			loadLocalStorage: (key: string) => stored.get(key) ?? null,
			saveLocalStorage: (key: string, value: unknown) =>
				void (value === null ? stored.delete(key) : stored.set(key, value)),
			secretStorage: { deleteSecret: () => {} },
		},
		graphData: { accessToken: 'token' },
		sectionPages: new Map(),
		readingAhead: new Map(),
		previewContentReads: new Map(),
		pagesGeneration: 0,
		picker: { reset: () => {} },
		accountSetting: { setDesc: () => {} },
		accountButton: {
			setButtonText: () => ({ setCta: () => {} }),
			buttonEl: { removeClass: () => {} },
		},
	});

	(subject as unknown as { signOut(): void }).signOut();

	assert.equal(stored.has('onenote-importer-account-type'), false,
		'the next account is asked for the scopes it can actually consent to');
});

test('a rejected stored token also forgets the previous account', async () => {
	const stored = new Map<string, unknown>([['onenote-importer-account-type', 'organization']]);
	const secrets = new Map([['onenote-importer', 'expired-token']]);
	const subject = Object.create(OneNoteImporter.prototype) as OneNoteImporter;

	Object.assign(subject, {
		app: {
			loadLocalStorage: (key: string) => stored.get(key) ?? null,
			saveLocalStorage: (key: string, value: unknown) =>
				void (value === null ? stored.delete(key) : stored.set(key, value)),
			secretStorage: {
				getSecret: (key: string) => secrets.get(key) ?? null,
				deleteSecret: (key: string) => void secrets.delete(key),
			},
		},
		updateAccessToken: async () => { throw { status: 400 }; },
	});

	const signedIn = await (subject as unknown as { signInWithStoredToken(): Promise<boolean> })
		.signInWithStoredToken();

	assert.equal(signedIn, false);
	assert.equal(secrets.has('onenote-importer'), false);
	assert.equal(stored.has('onenote-importer-account-type'), false);
});

test('a temporary stored-token failure keeps the account available for retry', async () => {
	const stored = new Map<string, unknown>([['onenote-importer-account-type', 'organization']]);
	const secrets = new Map([['onenote-importer', 'refresh-token']]);
	const subject = Object.create(OneNoteImporter.prototype) as OneNoteImporter;

	Object.assign(subject, {
		app: {
			loadLocalStorage: (key: string) => stored.get(key) ?? null,
			saveLocalStorage: (key: string, value: unknown) => void stored.set(key, value),
			secretStorage: {
				getSecret: (key: string) => secrets.get(key) ?? null,
				deleteSecret: (key: string) => void secrets.delete(key),
			},
		},
		updateAccessToken: async () => { throw { status: 503 }; },
	});

	const signedIn = await (subject as unknown as { signInWithStoredToken(): Promise<boolean> })
		.signInWithStoredToken();

	assert.equal(signedIn, false);
	assert.equal(secrets.get('onenote-importer'), 'refresh-token');
	assert.equal(stored.get('onenote-importer-account-type'), 'organization');
});

test('counting says which section it is in and how much it has found', () => {
	assert.equal(findingNotes('Recipes', 0, 1), 'Finding notes in Recipes');
	assert.equal(findingNotes('Recipes', 0, 7), 'Finding notes in Recipes (section 1 of 7)');
	assert.equal(findingNotes('Recipes', 2, 7), 'Finding notes in Recipes (section 3 of 7)');
});

test('the count carries on climbing through sections read ahead', async () => {
	const said: string[] = [];
	const progress = new ImportContext();
	progress.status = (message: string) => void said.push(message);

	const pagesOf = (id: string, n: number): OnenotePage[] => Array.from({ length: n }, (_, i) => ({
		id: `${id}-${i}`, title: `${id} ${i}`, contentUrl: `page-id=${id}-${i}}`,
	}));

	const subject = importerOverPages([], {
		selectedSections: [{ id: 'a', title: 'A' }, { id: 'b', title: 'B' }],
		sectionPages: new Map([['a', pagesOf('a', 3)], ['b', pagesOf('b', 4)]]),
		fetchResource: async () => 'content',
		processFile: async () => {},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	assert.ok(said.includes('Finding notes in A (section 1 of 2)'), said.join(' | '));
	assert.ok(said.includes('Finding notes in B (section 2 of 2)'), said.join(' | '));
});

test('a vault that will not take the write does stop the import', async () => {
	const { progress, failed, skipped } = watchedContext();

	const subject = importerOverPages(eightPages, {
		fetchResource: async (url: string) => url.includes('/pages?') ? { value: eightPages } : 'content',
		processFile: async () => { throw new Error('ENOSPC: no space left on device'); },
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	assert.equal(failed.length, 6, 'stops once six in a row have failed the same way');
	assert.equal(skipped.length, 2, 'and says what it gave up on');
});

test('empty selected sections create their folders, including inside section groups', async () => {
	const created: string[] = [];
	const subject = importerOverPages([], {
		selectedSections: [
			{ id: 'sec-empty', title: 'Empty', type: 'section', selected: true, disabled: false },
			{ id: 'sec-cached', title: 'Cached Empty', type: 'section', selected: true, disabled: false },
			{ id: 'sec-nonempty', title: 'Non Empty', type: 'section', selected: true, disabled: false },
		],
		notebooks: [{
			id: 'nb-1',
			displayName: 'Notebook',
			sections: [{ id: 'sec-empty', displayName: 'Empty' }],
			sectionGroups: [{
				id: 'sg-1',
				displayName: 'Group',
				sections: [
					{ id: 'sec-cached', displayName: 'Cached Empty' },
					{ id: 'sec-nonempty', displayName: 'Non Empty' },
				],
			}],
		}] as unknown as OneNoteImporter['notebooks'],
		sectionPages: new Map([['sec-cached', []]]),
		fetchResource: async (url: string) => {
			if (url.includes('/sections/sec-nonempty/pages')) {
				return { value: [{ id: 'p-1', title: 'Page 1', contentUrl: 'page-id=p-1}' }] };
			}
			return url.includes('/pages?') ? { value: [] } : 'content';
		},
		createFolders: async (path: string) => {
			created.push(path);
			return { path, name: path.split('/').pop()! };
		},
		processFile: async () => {},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(new ImportContext());

	assert.deepEqual(created, [
		'OneNote/Notebook/Empty',
		'OneNote/Notebook/Group/Cached Empty',
	]);
});

test('a section whose page list failed to fetch does not create an empty folder', async () => {
	const created: string[] = [];
	const { progress, failed } = watchedContext();
	const subject = importerOverPages([], {
		selectedSections: [
			{ id: 'sec-fail', title: 'Broken', type: 'section', selected: true, disabled: false },
		],
		notebooks: [{
			id: 'nb-1',
			displayName: 'Notebook',
			sections: [{ id: 'sec-fail', displayName: 'Broken' }],
		}] as unknown as OneNoteImporter['notebooks'],
		fetchResource: async () => { throw new Error('network error'); },
		createFolders: async (path: string) => {
			created.push(path);
			return { path, name: path.split('/').pop()! };
		},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	assert.deepEqual(failed, ['Broken']);
	assert.deepEqual(created, []);
});

test('an empty section whose folder cannot be created does not stop the pages after it', async () => {
	const imported: string[] = [];
	const { progress, failed } = watchedContext();
	const subject = importerOverPages([], {
		selectedSections: [
			{ id: 'sec-empty', title: 'Empty', type: 'section', selected: true, disabled: false },
			{ id: 'sec-full', title: 'Full', type: 'section', selected: true, disabled: false },
		],
		notebooks: [{
			id: 'nb-1',
			displayName: 'Notebook',
			sections: [{ id: 'sec-empty', displayName: 'Empty' }, { id: 'sec-full', displayName: 'Full' }],
		}] as unknown as OneNoteImporter['notebooks'],
		fetchResource: async (url: string) => {
			if (url.includes('/sections/sec-full/pages')) return { value: [eightPages[0]] };
			return url.includes('/pages?') ? { value: [] } : 'content';
		},
		createFolders: async () => { throw new Error('a file has that name'); },
		processFile: async (_progress: ImportContext, _content: string, page: OnenotePage) => void imported.push(page.title!),
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(progress);

	assert.deepEqual(failed, ['Empty']);
	assert.deepEqual(imported, ['Page 0']);
});

test('unselected empty sections do not create folders', async () => {
	const created: string[] = [];
	const subject = importerOverPages([], {
		selectedSections: [],
		notebooks: [{
			id: 'nb-1',
			displayName: 'Notebook',
			sections: [{ id: 'sec-unselected', displayName: 'Ignored' }],
		}] as unknown as OneNoteImporter['notebooks'],
		createFolders: async (path: string) => {
			created.push(path);
			return { path, name: path.split('/').pop()! };
		},
	} as unknown as Partial<OneNoteImporter>);

	await subject.import(new ImportContext());

	assert.deepEqual(created, []);
});
