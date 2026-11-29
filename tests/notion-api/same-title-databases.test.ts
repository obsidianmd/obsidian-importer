/**
 * Databases that share a title, from issue #698: three pages under one root,
 * each holding a database Notion calls "New Database". Every page showed the
 * last database's rows.
 *
 * A base's filter has no note to resolve its link from, so Obsidian reads
 * `link("New Database.base")` from the vault root and picks one of the
 * same-named files for all of them. A row's link resolves from the row, which
 * finds its own base. `rowsShownBy` follows both rules, through a copy of
 * Obsidian's link resolution, to say which notes a base lists.
 *
 * A reimport has to find each database where the last import put it, by the
 * Notion ID its base records, or for a base from before that, by its rows,
 * rather than by its title or the order Notion lists databases in.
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
import { MemoryVault, linkingApp, linkpathDest } from '../shims/vault';

const OUTPUT = 'Notion';
const times = { created_time: '2024-01-01T00:00:00.000Z', last_edited_time: '2024-03-01T00:00:00.000Z' };

interface PageSpec { kind: 'page', title: string, children: (PageSpec | DatabaseSpec)[] }
interface DatabaseSpec { kind: 'database', title: string, rows: PageSpec[], property?: string }

const page = (title: string, ...children: (PageSpec | DatabaseSpec)[]): PageSpec => ({ kind: 'page', title, children });
const database = (title: string, ...rows: PageSpec[]): DatabaseSpec => ({ kind: 'database', title, rows });

// Notion's IDs stay with a page or database however the tree is rearranged.
const assigned = new WeakMap<object, Map<string, string>>();
let issued = 0;
function idOf(spec: object, role = 'self'): string {
	let roles = assigned.get(spec);
	if (!roles) assigned.set(spec, roles = new Map());
	let id = roles.get(role);
	if (!id) roles.set(role, id = `30000000-0000-4000-8000-${String(++issued).padStart(12, '0')}`);
	return id;
}

function richText(content: string) {
	return {
		type: 'text', text: { content, link: null }, plain_text: content, href: null,
		annotations: { bold: false, italic: false, strikethrough: false,
			underline: false, code: false, color: 'default' },
	};
}

/** Notion's responses for a tree of pages and databases. */
function workspace(root: PageSpec) {
	const pages: Record<string, unknown> = {};
	const blocks: Record<string, unknown[]> = {};
	const databases: Record<string, unknown> = {};
	const sources: Record<string, { source: unknown, rows: unknown[] }> = {};

	const addPage = (spec: PageSpec, parent: unknown, properties: unknown) => {
		const pageId = idOf(spec);
		pages[pageId] = { object: 'page', id: pageId, ...times, archived: false, in_trash: false,
			icon: null, cover: null, parent, properties };
		blocks[pageId] = spec.children.map(child => {
			if (child.kind === 'page') {
				addPage(child, { type: 'page_id', page_id: pageId },
					{ title: { id: 'title', type: 'title', title: [richText(child.title)] } });
				return { object: 'block', id: idOf(child), type: 'child_page', has_children: child.children.length > 0,
					archived: false, in_trash: false, child_page: { title: child.title } };
			}
			addDatabase(child, pageId);
			return { object: 'block', id: idOf(child), type: 'child_database', has_children: false,
				archived: false, in_trash: false, child_database: { title: child.title } };
		});
	};

	const addDatabase = (spec: DatabaseSpec, parentPageId: string) => {
		const databaseId = idOf(spec);
		const sourceId = idOf(spec, 'source');
		databases[databaseId] = { object: 'database', id: databaseId, title: [richText(spec.title)],
			data_sources: [{ id: sourceId, name: spec.title }], parent: { type: 'page_id', page_id: parentPageId },
			...times, archived: false, in_trash: false };
		const properties: Record<string, unknown> = { Name: { id: 'title', name: 'Name', type: 'title', title: {} } };
		if (spec.property) properties[spec.property] = { id: 'extra', name: spec.property, type: 'rich_text', rich_text: {} };
		const rows = spec.rows.map(row => {
			addPage(row, { type: 'data_source_id', data_source_id: sourceId, database_id: databaseId },
				{ Name: { id: 'title', type: 'title', title: [richText(row.title)] } });
			return pages[idOf(row)];
		});
		sources[sourceId] = {
			source: { object: 'data_source', id: sourceId, name: spec.title, title: [richText(spec.title)],
				parent: { type: 'database_id', database_id: databaseId }, properties, ...times },
			rows,
		};
	};

	addPage(root, { type: 'workspace', workspace: true },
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
	return branch('');
}

class FolderAwareVault extends MemoryVault {
	constructor() {
		super();
		this.adapter.exists = async path => this.getAbstractFileByPath(path) !== null;
	}
}

class PageImporter extends NotionAPIImporter {
	async importRoot(ctx: ImportContext, client: unknown, rootId: string, topLevel?: DatabaseSpec) {
		this.notionClient = client as never;
		(this as any).outputRootPath = OUTPUT;
		(this as any).processedPages.clear();
		(this as any).processedDatabases.clear();
		this.indexImportedNotes();
		if (topLevel) await this.importTopLevelDatabase(ctx, idOf(topLevel), OUTPUT);
		else await this.fetchAndImportPage({ ctx, pageId: rootId, parentPath: OUTPUT });
		if (!this.saveSourceId) await this.cleanupNotionIds(ctx);
	}
}

async function emptyVault() {
	const vault = new FolderAwareVault();
	await vault.createFolder(OUTPUT);
	return vault;
}

/** Imports `root`, or with `topLevel`, only that database of it, as the picker does. */
async function importInto(vault: MemoryVault, root: PageSpec, saveSourceId = true, topLevel?: DatabaseSpec) {
	const app = Object.assign(linkingApp(vault), { metadataTypeManager: { getAssignedWidget: () => null, setType: () => {} } });
	const subject = new PageImporter(app, {
		sourceEl: null, optionsEl: null, plugin: { loadData: async () => ({}) },
	} as never);
	subject.duplicateHandling = DuplicateHandling.Update;
	subject.saveSourceId = saveSourceId;
	await subject.ready;
	const ctx = new ImportContext();
	await subject.importRoot(ctx, workspace(root), idOf(root), topLevel);
	assert.deepEqual(ctx.failed, []);
}

function resolveLink(vault: MemoryVault, linkpath: string, sourcePath: string): string | null {
	return linkpathDest(vault, linkpath, sourcePath)?.path ?? null;
}

function frontMatterOf(vault: MemoryVault, path: string): Record<string, string> {
	return (parseFrontMatterBlock(String(vault.contents.get(path)))?.frontMatter ?? {}) as Record<string, string>;
}

/** The Notion IDs of the notes a base's `note["base"] == link(…)` filter keeps. */
function rowsShownBy(vault: MemoryVault, basePath: string): string[] {
	const target = /link\("(.+?)"\)/.exec(String(vault.contents.get(basePath)))?.[1];
	assert.ok(target, `${basePath} has a link filter`);
	const shown = resolveLink(vault, target, '');
	assert.equal(shown, basePath, `${basePath}'s filter links to itself`);

	return vault.paths().filter(path => path.endsWith('.md')).flatMap(path => {
		const frontMatter = frontMatterOf(vault, path);
		const link = /^\[\[(.+?)(\|.*)?\]\]$/.exec(frontMatter.base ?? '')?.[1];
		return link && resolveLink(vault, link, path) === shown ? [frontMatter[NOTION_ID_PROPERTY]] : [];
	}).sort();
}

function noteOf(vault: MemoryVault, spec: PageSpec): string {
	const path = vault.paths().find(path => path.endsWith('.md') && frontMatterOf(vault, path)[NOTION_ID_PROPERTY] === idOf(spec));
	assert.ok(path, `${spec.title} was imported`);
	return path;
}

/** The base a database's rows link to, read from its first row. */
function baseOf(vault: MemoryVault, spec: DatabaseSpec): string {
	const row = noteOf(vault, spec.rows[0]);
	const link = /^\[\[(.+?)\]\]$/.exec(frontMatterOf(vault, row).base ?? '')?.[1];
	const base = link && resolveLink(vault, link, row);
	assert.ok(base, `${spec.rows[0].title} links to a base`);
	return base;
}

/** Each database's base lists exactly its rows, and shows its own columns. */
function assertOwnBases(vault: MemoryVault, ...specs: DatabaseSpec[]) {
	const bases = specs.map(spec => baseOf(vault, spec));
	assert.equal(new Set(bases).size, specs.length, `one base per database: ${bases.join(', ')}`);
	for (const [index, spec] of specs.entries()) {
		assert.deepEqual(rowsShownBy(vault, bases[index]), spec.rows.map(row => idOf(row)).sort(),
			`${bases[index]} lists ${spec.title}'s rows`);
		if (spec.property) {
			assert.ok(String(vault.contents.get(bases[index])).includes(`displayName: ${spec.property}`),
				`${bases[index]} has ${spec.title}'s ${spec.property} column`);
		}
	}
	return bases;
}

function withProperty(spec: DatabaseSpec, property: string): DatabaseSpec {
	spec.property = property;
	return spec;
}

answerRequests(request => { throw new Error(`unexpected HTTP request: ${request.url}`); });

test('each page lists its own database when the databases share a title', async () => {
	const vault = await emptyVault();
	const trees = [
		database('New Database', page('db_tree1_page1'), page('db_tree1_page2')),
		database('New Database', page('db_tree2_page1'), page('db_tree2_page2'), page('db_tree2_page3')),
		database('New Database', page('db_tree3_page1')),
	];
	await importInto(vault, page('db_root', ...trees.map((tree, index) => page(`db_tree${index + 1}`, tree))));

	const bases = assertOwnBases(vault, ...trees);
	for (const [index, base] of bases.entries()) {
		const holder = `${OUTPUT}/db_root/db_tree${index + 1}/db_tree${index + 1}.md`;
		assert.ok(base.startsWith(`${OUTPUT}/db_root/db_tree${index + 1}/New Database/`), base);
		const embed = /!\[\[(.+?\.base)\]\]/.exec(String(vault.contents.get(holder)))?.[1];
		assert.ok(embed, `${holder} embeds its database`);
		assert.equal(resolveLink(vault, embed, holder), base);
	}
});

test('sibling, nested and empty databases with one title keep their own rows', async () => {
	const vault = await emptyVault();
	const nested = database('Tasks', page('Inner task'));
	const outer = database('Tasks', page('Album', nested), page('Outer task'));
	const sibling = database('Tasks', page('Sibling task'));
	await importInto(vault, page('Home', outer, sibling, database('Tasks')));

	assertOwnBases(vault, outer, nested, sibling);
	const bases = vault.paths().filter(path => path.endsWith('.base'));
	assert.equal(new Set(bases.map(path => path.slice(path.lastIndexOf('/') + 1).toLowerCase())).size, 4,
		`every base has its own name: ${bases.join(', ')}`);
	assert.ok(bases.some(base => rowsShownBy(vault, base).length === 0), 'the empty database has a base of its own');
});

test('a reimport writes over the same bases and adds no files', async () => {
	const vault = await emptyVault();
	const nested = database('Tasks', page('Inner task'));
	const outer = database('Tasks', page('Album', nested), page('Outer task'));
	const sibling = database('Tasks', page('Sibling task'));
	const home = page('Home', outer, sibling);
	await importInto(vault, home);
	const before = vault.paths().sort();

	await importInto(vault, home);

	assert.deepEqual(vault.paths().sort(), before);
	assertOwnBases(vault, outer, nested, sibling);
});

test('reordering same-titled databases in Notion keeps each on its own base', async () => {
	const vault = await emptyVault();
	const first = withProperty(database('Tasks', page('Write report')), 'Due');
	const second = withProperty(database('Tasks', page('Call supplier')), 'Owner');
	const home = page('Home', first, second);
	await importInto(vault, home);
	const bases = assertOwnBases(vault, first, second);

	home.children.reverse();
	first.rows.push(page('Book venue'));
	await importInto(vault, home);

	assert.deepEqual(assertOwnBases(vault, first, second), bases);
});

test('a row moved to a new database does not take its old database\'s base', async () => {
	const vault = await emptyVault();
	const moved = page('Call supplier');
	const original = withProperty(database('Tasks', page('Write report'), moved), 'Due');
	const home = page('Home', original);
	await importInto(vault, home);
	const [originalBase] = assertOwnBases(vault, original);

	original.rows.pop();
	const added = withProperty(database('Calls', moved), 'Owner');
	home.children.unshift(added);
	await importInto(vault, home);

	assert.equal(baseOf(vault, original), originalBase);
	assert.ok(String(vault.contents.get(originalBase)).includes('displayName: Due'), `${originalBase} keeps its columns`);
	const bases = vault.paths().filter(path => path.endsWith('.base'));
	assert.equal(bases.length, 2, `the new database has a base of its own: ${bases.join(', ')}`);
});

test('a new database does not take the folder of one titled like its numbered copy', async () => {
	const vault = await emptyVault();
	const tasks = withProperty(database('Tasks', page('Write report')), 'Due');
	const numbered = withProperty(database('Tasks 1', page('Call supplier')), 'Owner');
	const home = page('Home', tasks, numbered);
	await importInto(vault, home);
	const bases = assertOwnBases(vault, tasks, numbered);

	const added = withProperty(database('Tasks', page('Book venue')), 'Budget');
	home.children.unshift(added);
	await importInto(vault, home);

	assert.deepEqual(assertOwnBases(vault, tasks, numbered), bases);
	assertOwnBases(vault, added, tasks, numbered);
});

test('a base the user made beside the import is left alone', async () => {
	const vault = await emptyVault();
	await vault.createFolder(`${OUTPUT}/Home`);
	await vault.createFolder(`${OUTPUT}/Home/Tasks`);
	const mine = `${OUTPUT}/Home/Tasks/Tasks 2.base`;
	await vault.create(mine, 'views:\n  - type: table\n    name: My shortlist\n');
	const tasks = database('Tasks', page('Write report'));

	await importInto(vault, page('Home', tasks));

	assert.equal(vault.contents.get(mine), 'views:\n  - type: table\n    name: My shortlist\n');
	assertOwnBases(vault, tasks);
});

test('a database renamed only in case keeps its folder and base', async () => {
	const vault = await emptyVault();
	const tasks = database('Tasks', page('Write report'));
	const home = page('Home', tasks);
	await importInto(vault, home);
	const before = vault.paths().sort();

	tasks.title = 'TASKS';
	await importInto(vault, home);

	assert.deepEqual(vault.paths().sort(), before);
	assertOwnBases(vault, tasks);
});

test('without saved Notion IDs, a reimport finds a database by its folder name', async () => {
	const vault = await emptyVault();
	const home = page('Home', database('Tasks', page('Write report')));
	await importInto(vault, home, false);
	const before = vault.paths().sort();
	// As an import from before bases recorded their ID left it.
	const base = `${OUTPUT}/Home/Tasks/Tasks.base`;
	await vault.adapter.write(base, String(vault.contents.get(base)).replace(/^notion-id: .+\n/m, ''));

	await importInto(vault, home, false);

	assert.deepEqual(vault.paths().sort(), before);
});

// An empty database has no rows to be found by, only the ID in its base.
test('an empty database, imported again twice, adds no files', async () => {
	const vault = await emptyVault();
	const tasks = database('Tasks');
	const home = page('Home', tasks);
	await importInto(vault, home);
	const before = vault.paths().sort();

	await importInto(vault, home);
	await importInto(vault, home);
	assert.deepEqual(vault.paths().sort(), before);

	withProperty(tasks, 'Due');
	await importInto(vault, home);
	assert.deepEqual(vault.paths().sort(), before);

	const topLevel = database('Ideas');
	const workspaceRoot = page('Workspace', topLevel);
	await importInto(vault, workspaceRoot, true, topLevel);
	const withTopLevel = vault.paths().sort();
	await importInto(vault, workspaceRoot, true, topLevel);
	assert.deepEqual(vault.paths().sort(), withTopLevel);
});

test('reordering empty same-titled databases keeps each on its own base', async () => {
	const vault = await emptyVault();
	const withRows = database('Tasks', page('Write report'));
	const home = page('Home', withRows, database('Tasks'), withProperty(database('Tasks'), 'Owner'));
	await importInto(vault, home);
	const bases = vault.paths().filter(path => path.endsWith('.base')).sort();
	const columnOf = (path: string) => /displayName: (Owner|Budget)/.exec(String(vault.contents.get(path)))?.[1];
	const before = bases.map(columnOf);
	const rowsBase = baseOf(vault, withRows);

	home.children.reverse();
	withRows.rows.push(page('Book venue'));
	await importInto(vault, home);

	assert.deepEqual(vault.paths().filter(path => path.endsWith('.base')).sort(), bases);
	assert.deepEqual(bases.map(columnOf), before);
	assert.deepEqual(assertOwnBases(vault, withRows), [rowsBase]);

	// A new database with rows takes no empty one's base.
	home.children.unshift(withProperty(database('Tasks', page('Plan launch')), 'Budget'));
	await importInto(vault, home);
	assert.deepEqual(bases.map(columnOf), before);
});

test('a base the user edited in Obsidian is still found by its Notion ID', async () => {
	const vault = await emptyVault();
	const ideas = database('Ideas');
	const root = page('Workspace', ideas);
	await importInto(vault, root, true, ideas);
	const [base] = vault.paths().filter(path => path.endsWith('.base'));
	const id = /^notion-id: (.+)$/m.exec(String(vault.contents.get(base)))?.[1];
	assert.equal(id, idOf(ideas, 'source'), 'the base records its data source');

	// What Bases writes back when the user adds a view: the key it doesn't know is kept.
	const edited = `${String(vault.contents.get(base))}  - type: cards\n    name: Board\n`;
	await vault.adapter.write(base, edited);
	const before = vault.paths().sort();
	await importInto(vault, root, true, ideas);

	assert.deepEqual(vault.paths().sort(), before);
	assert.ok(String(vault.contents.get(base)).includes(`notion-id: ${id}`));
});

test('a base from before bases recorded an ID is found through its rows, and gains one', async () => {
	const vault = await emptyVault();
	const tasks = database('Tasks', page('Write report'));
	const home = page('Home', tasks);
	await importInto(vault, home);
	const base = baseOf(vault, tasks);
	await vault.adapter.write(base, String(vault.contents.get(base)).replace(/^notion-id: .+\n/m, ''));
	const before = vault.paths().sort();

	await importInto(vault, home);

	assert.deepEqual(vault.paths().sort(), before);
	assert.ok(String(vault.contents.get(base)).includes(`notion-id: ${idOf(tasks, 'source')}`));
	assertOwnBases(vault, tasks);
});
