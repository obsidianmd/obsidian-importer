/**
 * Databases that share a title, from issue #698: three pages under one root,
 * each holding a database Notion calls "New Database". Every page showed the
 * last database's rows.
 *
 * A base's filter has no note to resolve its link from, so Obsidian reads
 * `link("New Database.base")` from the vault root and picks one of the
 * same-named files for all of them. A row's link resolves from the row, which
 * finds its own base. `rowsShownBy` follows both rules to say which notes a
 * base lists.
 */
import '../shims/dom';
import '../shims/runtime';

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NotionAPIImporter } from '../../src/formats/notion-api';
import { DuplicateHandling } from '../../src/format-importer';
import { ImportContext } from '../../src/import-context';
import { NOTION_ID_PROPERTY } from '../../src/constants';
import { parseFrontMatterBlock } from '../../src/util';
import { answerRequests } from '../shims/obsidian';
import { MemoryVault, memoryApp } from '../shims/vault';

const OUTPUT = 'Notion';
const times = { created_time: '2024-01-01T00:00:00.000Z', last_edited_time: '2024-03-01T00:00:00.000Z' };

interface PageSpec { kind: 'page', title: string, children: (PageSpec | DatabaseSpec)[] }
interface DatabaseSpec { kind: 'database', title: string, rows: PageSpec[] }

const page = (title: string, ...children: (PageSpec | DatabaseSpec)[]): PageSpec => ({ kind: 'page', title, children });
const database = (title: string, ...rows: PageSpec[]): DatabaseSpec => ({ kind: 'database', title, rows });

function richText(content: string) {
	return {
		type: 'text', text: { content, link: null }, plain_text: content, href: null,
		annotations: { bold: false, italic: false, strikethrough: false,
			underline: false, code: false, color: 'default' },
	};
}

/** Notion's responses for a tree of pages and databases, and each database's row IDs. */
function workspace(root: PageSpec) {
	let next = 0;
	const id = () => `30000000-0000-4000-8000-${String(++next).padStart(12, '0')}`;
	const pages: Record<string, unknown> = {};
	const blocks: Record<string, unknown[]> = {};
	const databases: Record<string, unknown> = {};
	const sources: Record<string, { source: unknown, rows: unknown[] }> = {};
	const rowsOf = new Map<DatabaseSpec, string[]>();

	const addPage = (spec: PageSpec, pageId: string, parent: unknown, properties: unknown) => {
		pages[pageId] = { object: 'page', id: pageId, ...times, archived: false, in_trash: false,
			icon: null, cover: null, parent, properties };
		blocks[pageId] = spec.children.map(child => {
			const childId = id();
			if (child.kind === 'page') {
				addPage(child, childId, { type: 'page_id', page_id: pageId },
					{ title: { id: 'title', type: 'title', title: [richText(child.title)] } });
				return { object: 'block', id: childId, type: 'child_page', has_children: child.children.length > 0,
					archived: false, in_trash: false, child_page: { title: child.title } };
			}
			addDatabase(child, childId, pageId);
			return { object: 'block', id: childId, type: 'child_database', has_children: false,
				archived: false, in_trash: false, child_database: { title: child.title } };
		});
	};

	const addDatabase = (spec: DatabaseSpec, databaseId: string, parentPageId: string) => {
		const sourceId = id();
		databases[databaseId] = { object: 'database', id: databaseId, title: [richText(spec.title)],
			data_sources: [{ id: sourceId, name: spec.title }], parent: { type: 'page_id', page_id: parentPageId },
			...times, archived: false, in_trash: false };
		const rowIds: string[] = [];
		const rows = spec.rows.map(row => {
			const rowId = id();
			rowIds.push(rowId);
			addPage(row, rowId, { type: 'data_source_id', data_source_id: sourceId, database_id: databaseId },
				{ Name: { id: 'title', type: 'title', title: [richText(row.title)] } });
			return pages[rowId];
		});
		rowsOf.set(spec, rowIds);
		sources[sourceId] = {
			source: { object: 'data_source', id: sourceId, name: spec.title, title: [richText(spec.title)],
				parent: { type: 'database_id', database_id: databaseId },
				properties: { Name: { id: 'title', name: 'Name', type: 'title', title: {} } }, ...times },
			rows,
		};
	};

	const rootId = id();
	addPage(root, rootId, { type: 'workspace', workspace: true },
		{ title: { id: 'title', type: 'title', title: [richText(root.title)] } });

	const methods: Record<string, (args: any) => unknown> = {
		'pages.retrieve': args => pages[args.page_id],
		'blocks.children.list': args => ({ object: 'list', results: blocks[args.block_id], has_more: false, next_cursor: null }),
		'databases.retrieve': args => databases[args.database_id],
		'dataSources.retrieve': args => sources[args.data_source_id].source,
		'dataSources.query': args => ({ object: 'list', results: sources[args.data_source_id].rows, has_more: false, next_cursor: null }),
		'dataSources.listTemplates': () => ({ templates: [], has_more: false, next_cursor: null }),
		'views.list': () => ({ object: 'list', results: [], has_more: false, next_cursor: null }),
	};
	const branch = (prefix: string): any => new Proxy(() => {}, {
		get: (_target, key) => key === 'then' ? undefined : branch(prefix ? `${prefix}.${String(key)}` : String(key)),
		apply: (_target, _this, args) => {
			const answer = methods[prefix]?.(args[0]);
			if (answer === undefined) return Promise.reject(new Error(`unexpected ${prefix} ${JSON.stringify(args[0])}`));
			return Promise.resolve(structuredClone(answer));
		},
	});
	return { client: branch(''), rootId, rowsOf };
}

class FolderAwareVault extends MemoryVault {
	constructor() {
		super();
		this.adapter.exists = async path => this.getAbstractFileByPath(path) !== null;
	}
}

class PageImporter extends NotionAPIImporter {
	async importRoot(ctx: ImportContext, client: unknown, rootId: string) {
		this.notionClient = client as never;
		(this as any).outputRootPath = OUTPUT;
		(this as any).processedPages.clear();
		(this as any).processedDatabases.clear();
		this.indexImportedNotes();
		await this.fetchAndImportPage({ ctx, pageId: rootId, parentPath: OUTPUT });
	}
}

async function importInto(vault: MemoryVault, root: PageSpec) {
	const { client, rootId, rowsOf } = workspace(root);
	const subject = new PageImporter(memoryApp(vault), {
		sourceEl: null, optionsEl: null, plugin: { loadData: async () => ({}) },
	} as never);
	subject.duplicateHandling = DuplicateHandling.Update;
	subject.saveSourceId = true;
	await subject.ready;
	const ctx = new ImportContext();
	await subject.importRoot(ctx, client, rootId);
	assert.deepEqual(ctx.failed, []);
	return rowsOf;
}

/** MetadataCache.getLinkpathDest: files under the source's folder first, then the shortest path. */
function resolveLink(vault: MemoryVault, linkpath: string, sourcePath: string): string | null {
	const lower = linkpath.toLowerCase();
	const candidates = vault.paths().filter(path => path.toLowerCase().endsWith(lower)
		&& path.slice(path.lastIndexOf('/') + 1).toLowerCase() === lower.slice(lower.lastIndexOf('/') + 1));
	const exact = candidates.find(path => path.toLowerCase() === lower);
	if (exact) return exact;

	const folder = sourcePath.slice(0, Math.max(sourcePath.lastIndexOf('/'), 0)).toLowerCase();
	const byLength = (a: string, b: string) => a.length - b.length;
	const near = candidates.filter(path => path.toLowerCase().startsWith(folder)).sort(byLength);
	const far = candidates.filter(path => !path.toLowerCase().startsWith(folder)).sort(byLength);
	return [...near, ...far][0] ?? null;
}

/** The Notion IDs of the notes a base's `note["base"] == link(…)` filter keeps. */
function rowsShownBy(vault: MemoryVault, basePath: string): string[] {
	const target = /link\("(.+?)"\)/.exec(String(vault.contents.get(basePath)))?.[1];
	assert.ok(target, `${basePath} has a link filter`);
	const shown = resolveLink(vault, target, '');

	return vault.paths().filter(path => path.endsWith('.md')).flatMap(path => {
		const frontMatter = parseFrontMatterBlock(String(vault.contents.get(path)))?.frontMatter as Record<string, string> | undefined;
		const link = /^\[\[(.+?)(\|.*)?\]\]$/.exec(frontMatter?.base ?? '')?.[1];
		return link && shown && resolveLink(vault, link, path) === shown ? [frontMatter![NOTION_ID_PROPERTY]] : [];
	}).sort();
}

/** The base each database's rows link to, read from its first row. */
function baseOf(vault: MemoryVault, rowId: string): string {
	const row = vault.paths().find(path => path.endsWith('.md')
		&& String(vault.contents.get(path)).includes(`${NOTION_ID_PROPERTY}: ${rowId}`));
	assert.ok(row, `row ${rowId} was imported`);
	const link = /^base: "\[\[(.+?)\]\]"$/m.exec(String(vault.contents.get(row)))?.[1];
	const base = link && resolveLink(vault, link, row);
	assert.ok(base, `row ${rowId} links to a base`);
	return base;
}

answerRequests(request => { throw new Error(`unexpected HTTP request: ${request.url}`); });

const issueTree = page('db_root',
	page('db_tree1', database('New Database', page('db_tree1_page1'), page('db_tree1_page2'))),
	page('db_tree2', database('New Database', page('db_tree2_page1'), page('db_tree2_page2'), page('db_tree2_page3'))),
	page('db_tree3', database('New Database', page('db_tree3_page1'))),
);

test('each page lists its own database when the databases share a title', async () => {
	const vault = new FolderAwareVault();
	await vault.createFolder(OUTPUT);
	const rowsOf = await importInto(vault, issueTree);

	const bases = vault.paths().filter(path => path.endsWith('.base'));
	assert.equal(bases.length, 3);
	for (const [tree, rows] of [...rowsOf.values()].entries()) {
		const base = baseOf(vault, rows[0]);
		assert.ok(base.startsWith(`${OUTPUT}/db_root/db_tree${tree + 1}/New Database/`), base);
		assert.deepEqual(rowsShownBy(vault, base), [...rows].sort(), `${base} lists db_tree${tree + 1}'s rows`);

		const note = String(vault.contents.get(`${OUTPUT}/db_root/db_tree${tree + 1}/db_tree${tree + 1}.md`));
		const embed = /!\[\[(.+?\.base)\]\]/.exec(note)?.[1];
		assert.ok(embed, `db_tree${tree + 1} embeds its database`);
		assert.equal(resolveLink(vault, embed, `${OUTPUT}/db_root/db_tree${tree + 1}/db_tree${tree + 1}.md`), base);
	}

	// Importing again writes over the same bases rather than adding more.
	const before = vault.paths().sort();
	await importInto(vault, issueTree);
	assert.deepEqual(vault.paths().sort(), before);
	for (const rows of rowsOf.values()) {
		assert.deepEqual(rowsShownBy(vault, baseOf(vault, rows[0])), [...rows].sort());
	}
});

test('sibling, nested and empty databases with one title keep their own rows', async () => {
	const vault = new FolderAwareVault();
	await vault.createFolder(OUTPUT);
	const nested = database('Tasks', page('Inner task'));
	const outer = database('Tasks', page('Album', nested), page('Outer task'));
	const sibling = database('Tasks', page('Sibling task'));
	const empty = database('Tasks');
	const rowsOf = await importInto(vault, page('Home', outer, sibling, empty));

	const bases = vault.paths().filter(path => path.endsWith('.base'));
	assert.equal(bases.length, 4);
	const names = bases.map(path => path.slice(path.lastIndexOf('/') + 1).toLowerCase());
	assert.equal(new Set(names).size, 4, `every base has its own name: ${bases.join(', ')}`);

	for (const spec of [outer, nested, sibling]) {
		const rows = rowsOf.get(spec)!;
		assert.deepEqual(rowsShownBy(vault, baseOf(vault, rows[0])), [...rows].sort());
	}
	const shown = new Set(bases.flatMap(base => rowsShownBy(vault, base)));
	const emptyBase = bases.find(base => rowsShownBy(vault, base).length === 0);
	assert.ok(emptyBase, 'the empty database has a base of its own');
	assert.equal(shown.size, [outer, nested, sibling].reduce((total, spec) => total + rowsOf.get(spec)!.length, 0));
});
