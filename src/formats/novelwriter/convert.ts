/**
 * novelWriter (https://novelwriter.io) conversion, outside the vault.
 *
 * A novelWriter project is a folder holding an XML index, `nwProject.nwx`, and
 * a `content/` folder with one `<handle>.nwd` text file per document. The index
 * owns the tree: every item names its parent handle, its sibling order, whether
 * it is a ROOT, FOLDER or FILE, and its class (NOVEL, CHARACTER, WORLD, ...).
 * A FILE may itself have child FILEs, such as scenes under a chapter.
 *
 * Each `.nwd` begins with a machine header of `%%~` lines:
 *
 *     %%~name: Prologue
 *     %%~path: c685f172595c4/1362916bc670f
 *     %%~kind: NOVEL/DOCUMENT
 *     %%~hash: bbd34f99...
 *     %%~date: 2026-03-25 06:16:27/2026-03-25 06:21:58
 *
 * followed by novelWriter's Markdown-like text.
 */
import { serializeFrontMatter } from '../../util';

export type NovelWriterItemType = 'ROOT' | 'FOLDER' | 'FILE';

export interface NovelWriterItem {
	handle: string;
	order: number;
	type: NovelWriterItemType;
	/** NOVEL, PLOT, CHARACTER, WORLD, TIMELINE, OBJECT, ENTITY, CUSTOM, ARCHIVE, TEMPLATE or TRASH. */
	itemClass: string;
	name: string;
	status?: string;
	importance?: string;
	children: NovelWriterItem[];
}

export interface NovelWriterProject {
	title: string | undefined;
	roots: NovelWriterItem[];
}

/** Item classes whose notes map onto an Inkswell Codex category. */
export const CODEX_CATEGORY: Record<string, string> = {
	CHARACTER: 'character',
	WORLD: 'world',
	OBJECT: 'item',
	TIMELINE: 'event',
};

/** Parse `nwProject.nwx` into its project title and sorted item tree. */
export function parseProject(xml: string): NovelWriterProject {
	const doc = new DOMParser().parseFromString(xml, 'text/xml');
	if (doc.getElementsByTagName('parsererror').length > 0 || !doc.getElementsByTagName('novelWriterXML')[0]) {
		throw new Error('Not a novelWriter project file');
	}

	const labels = (tag: string): Map<string, string> => {
		const map = new Map<string, string>();
		const parent = doc.getElementsByTagName(tag)[0];
		if (!parent) return map;
		for (const entry of Array.from(parent.getElementsByTagName('entry'))) {
			const key = entry.getAttribute('key');
			const label = entry.textContent?.trim();
			if (key && label) map.set(key, label);
		}
		return map;
	};
	const statuses = labels('status');
	const importances = labels('importance');

	const byHandle = new Map<string, NovelWriterItem>();
	const parents = new Map<NovelWriterItem, string>();
	for (const el of Array.from(doc.getElementsByTagName('item'))) {
		const handle = el.getAttribute('handle');
		if (!handle) continue;
		const nameEl = el.getElementsByTagName('name')[0];
		const statusKey = nameEl?.getAttribute('status');
		const importKey = nameEl?.getAttribute('import');
		const item: NovelWriterItem = {
			handle,
			order: parseInt(el.getAttribute('order') ?? '0', 10) || 0,
			type: (el.getAttribute('type') ?? 'FILE') as NovelWriterItemType,
			itemClass: el.getAttribute('class') ?? '',
			name: nameEl?.textContent?.trim() || 'Untitled',
			status: statusKey ? statuses.get(statusKey) : undefined,
			importance: importKey ? importances.get(importKey) : undefined,
			children: [],
		};
		byHandle.set(handle, item);
		parents.set(item, el.getAttribute('parent') ?? 'None');
	}

	const roots: NovelWriterItem[] = [];
	for (const [item, parentHandle] of parents) {
		const parent = byHandle.get(parentHandle);
		// An item whose parent is missing surfaces at the top rather than being lost.
		if (parent && parent !== item) parent.children.push(item);
		else roots.push(item);
	}

	const sort = (items: NovelWriterItem[]) => {
		items.sort((a, b) => a.order - b.order);
		for (const item of items) sort(item.children);
	};
	sort(roots);

	const title = doc.getElementsByTagName('project')[0]?.getElementsByTagName('name')[0]?.textContent?.trim();
	return { title: title || undefined, roots };
}

export interface NovelWriterDocument {
	body: string;
	/** Raw `%%~date` values, `YYYY-MM-DD HH:MM:SS` in the author's local time. */
	created?: string;
	modified?: string;
}

/** Split a `.nwd` file into its body and the dates from its `%%~` header. */
export function readDocument(raw: string): NovelWriterDocument {
	const lines = raw.replace(/^\uFEFF/, '').split(/\r?\n/);
	let i = 0;
	let created: string | undefined;
	let modified: string | undefined;

	while (i < lines.length && lines[i].startsWith('%%~')) {
		const date = /^%%~date:\s*(.+)$/.exec(lines[i]);
		if (date) {
			const [first, second] = date[1].split('/');
			created = first?.trim() || undefined;
			modified = second?.trim() || created;
		}
		i++;
	}
	while (i < lines.length && lines[i].trim() === '') i++;

	return { body: lines.slice(i).join('\n'), created, modified };
}

/** Milliseconds for a `%%~date` value, read as local time; undefined when unreadable. */
export function documentTime(value: string | undefined): number | undefined {
	if (!value) return undefined;
	const match = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(value.trim());
	if (!match) return undefined;
	const [, y, mo, d, h, mi, s] = match.map(Number);
	const time = new Date(y, mo - 1, d, h, mi, s).getTime();
	return isNaN(time) ? undefined : time;
}

const SHORTCODES: [RegExp, string][] = [
	[/\[b\]([\s\S]*?)\[\/b\]/g, '**$1**'],
	[/\[i\]([\s\S]*?)\[\/i\]/g, '*$1*'],
	[/\[s\]([\s\S]*?)\[\/s\]/g, '~~$1~~'],
	[/\[u\]([\s\S]*?)\[\/u\]/g, '<u>$1</u>'],
	[/\[m\]([\s\S]*?)\[\/m\]/g, '==$1=='],
	[/\[sup\]([\s\S]*?)\[\/sup\]/g, '<sup>$1</sup>'],
	[/\[sub\]([\s\S]*?)\[\/sub\]/g, '<sub>$1</sub>'],
];

/**
 * Convert novelWriter text to Obsidian Markdown.
 *
 * - `#! Title` and `##! Chapter` (novelWriter's title and unnumbered headings)
 *   become ordinary headings: `# Title`, `## Chapter`.
 * - `% comment`, `%Synopsis: ...` and `%~ ignored` lines are not part of the
 *   text, so they become Obsidian comments: `%% Synopsis: ... %%`.
 * - Formatting shortcodes such as `[b]bold[/b]` become Markdown.
 *
 * Everything else, including `@tag:` keyword lines, is left as written.
 */
export function convertBody(body: string): string {
	return body.split('\n').map(line => {
		const heading = /^(#{1,4})!\s?(.*)$/.exec(line);
		if (heading) return `${heading[1]} ${heading[2]}`;

		const comment = /^%~?\s*(.*?)\s*$/.exec(line);
		if (comment) return comment[1] ? `%% ${comment[1]} %%` : '';

		let converted = line;
		for (const [pattern, replacement] of SHORTCODES) converted = converted.replace(pattern, replacement);
		return converted;
	}).join('\n');
}

export interface NoteOptions {
	writeProperties: boolean;
	itemClass: boolean;
	status: boolean;
	importance: boolean;
	dates: boolean;
	codex: boolean;
}

/** The Markdown note for one novelWriter document, frontmatter included. */
export function noteContent(item: NovelWriterItem, document: NovelWriterDocument, options: NoteOptions): string {
	const body = convertBody(document.body);
	if (!options.writeProperties) return body;

	const properties: Record<string, unknown> = {};
	if (options.itemClass && item.itemClass) properties['class'] = item.itemClass;
	if (options.status && item.status) properties['status'] = item.status;
	if (options.importance && item.importance) properties['importance'] = item.importance;
	if (options.dates && document.created) properties['created'] = document.created;
	if (options.dates && document.modified) properties['modified'] = document.modified;
	const codex = CODEX_CATEGORY[item.itemClass];
	if (options.codex && codex) {
		properties['codex'] = codex;
		properties['aliases'] = [];
	}

	return serializeFrontMatter(properties) + body;
}

/**
 * The note title for a FILE, optionally prefixed with its 1-based position
 * among its FILE siblings so Obsidian's alphabetical sort keeps manuscript
 * order: "01 Prologue", "02 Arrival", ... A trailing ".md" in the name, which
 * novelWriter allows, is dropped so the note is not named "notes.md.md".
 */
export function documentTitle(name: string, position?: number, siblings?: number): string {
	const title = name.replace(/\.md$/i, '') || name;
	if (position === undefined) return title;
	const width = String(Math.max(siblings ?? 1, 1)).length;
	return `${String(position + 1).padStart(width, '0')} ${title}`;
}

export interface WrittenScene {
	/** Vault path of the note, as written. */
	path: string;
	/** Depth below the NOVEL root: chapters 0, their scenes 1, and so on. */
	indent: number;
}

export type SceneList = (string | SceneList)[];

/**
 * The `longform.scenes` list that Longform and Inkswell read from a project
 * index note. Each entry is the note's path relative to `sceneFolder`, without
 * ".md"; deeper scenes nest in arrays. The nesting encoding is Longform's
 * `indentedScenesToArrays`, which both plugins rely on, so it must not change.
 *
 * Both plugins document `sceneFolder` as flat, but resolve a scene with a plain
 * `${sceneFolder}/${title}.md` join. A title such as "Part One/01 Prologue"
 * therefore finds a note in a subfolder, which keeps the author's folder
 * structure instead of flattening the manuscript. Because this depends on that
 * join, scene titles come from the paths actually written, never from names
 * predicted before writing.
 */
export function longformScenes(sceneFolder: string, scenes: WrittenScene[]): SceneList {
	const prefix = sceneFolder ? `${sceneFolder}/` : '';
	const result: SceneList = [];
	let currentIndent = 0;
	let current: SceneList = result;
	const nestingAt: Record<number, SceneList> = { 0: result };

	for (const { path, indent } of scenes) {
		const title = (path.startsWith(prefix) ? path.slice(prefix.length) : path).replace(/\.md$/i, '');
		while (currentIndent < indent) {
			currentIndent++;
			const nested: SceneList = [];
			current.push(nested);
			nestingAt[currentIndent] = nested;
			current = nested;
		}
		if (indent < currentIndent) {
			current = nestingAt[indent];
			currentIndent = indent;
		}
		current.push(title);
	}
	return result;
}

/** The project index note Longform and Inkswell recognize as a project. */
export function longformIndex(title: string, sceneFolder: string, scenes: SceneList): Record<string, unknown> {
	return {
		longform: {
			format: 'scenes',
			title,
			sceneFolder,
			scenes,
			ignoredFiles: [],
		},
	};
}
