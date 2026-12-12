import { SvgStroke, strokesToSvg } from '../onenote/ink-svg';
import { escapeInline, escapeLineStart } from '../../markdown';
import { extensionFromName } from '../../util';
import { Element, EmbeddedFile, Image, Ink, ListInfo, Outline, Page, Paragraph, Table, Tag, TextRun } from './semantic/content';

/** Converts half-inch ink units to CSS pixels at 96 DPI. */
const PIXELS_PER_INK_UNIT = 48;

export interface ResolvedAttachment {
	path: string;
	name: string;
}

/** no-data: the file holds no bytes for it; too-large: its bytes pass the reader's asset limits. */
export type SkipReason = 'no-data' | 'too-large';

export interface OneNoteConversionOptions {
	/** Writes one asset and answers with the link target, or null to leave it out. */
	saveAttachment: (data: Uint8Array, suggestedName: string) => Promise<ResolvedAttachment | null>;
	/** Names the note a OneNote page link points to, by the page id the link carries or else its title. */
	resolveInternalLink?: (pageTitle: string, pageId?: string) => string;
	onSkipped?: (name: string, reason: SkipReason) => void;
	/**
	 * What the note is called, for the attachments named after it. A page title
	 * can hold characters a file name cannot, so only the importer knows.
	 */
	noteName?: string;
	isCancelled?: () => boolean;
}

export interface ConvertedPage {
	markdown: string;
	attachments: ResolvedAttachment[];
}

const INVISIBLE_MATH = /[\u2061-\u2064]/g;

// Preserve scripts before NFKC folds their glyphs to ordinary characters.
const SUPERSCRIPTS = '⁰¹²³⁴⁵⁶⁷⁸⁹⁺⁻⁼⁽⁾ⁿⁱ¹²³';
const SUPERSCRIPT_PLAIN = '0123456789+-=()ni123';
const SUBSCRIPTS = '₀₁₂₃₄₅₆₇₈₉₊₋₌₍₎';
const SUBSCRIPT_PLAIN = '0123456789+-=()';

function scriptRuns(text: string, glyphs: string, plain: string, marker: string): string {
	const pattern = new RegExp(`[${glyphs}]+`, 'g');

	return text.replace(pattern, match => {
		const decoded = [...match].map(character => plain[glyphs.indexOf(character)]).join('');
		return `${marker}{${decoded}}`;
	});
}

function toLatex(text: string): string {
	const scripted = scriptRuns(
		scriptRuns(text, SUPERSCRIPTS, SUPERSCRIPT_PLAIN, '^'),
		SUBSCRIPTS, SUBSCRIPT_PLAIN, '_');

	return scripted.normalize('NFKC').replace(INVISIBLE_MATH, '').trim();
}

/** Extracts `Page title` and the page id from `onenote:...#Page%20title&section-id=...&page-id={...}`. */
function internalPageLink(url: string): { title: string, pageId?: string } | undefined {
	if (!url.toLowerCase().startsWith('onenote:')) return undefined;

	const hash = url.indexOf('#');
	if (hash < 0) return undefined;

	const tail = url.slice(hash + 1);
	const separator = tail.indexOf('&');
	const encoded = tail.slice(0, separator < 0 ? tail.length : separator);
	if (encoded === '') return undefined;

	const pageId = /[&?]page-id=\{?([0-9a-f-]{36})\}?/i.exec(tail)?.[1].toLowerCase();
	try {
		return { title: decodeURIComponent(encoded), pageId };
	}
	catch {
		return { title: encoded, pageId };
	}
}

function renderRun(run: TextRun, options: OneNoteConversionOptions): string {
	let text = run.text;
	if (text === '') return '';

	const leading = text.match(/^\s*/)![0];
	const trailing = text.length > leading.length ? text.match(/\s*$/)![0] : '';
	let core = text.slice(leading.length, text.length - trailing.length);

	if (core !== '') {
		// Formatting around math would end up inside its delimiters.
		if (run.math) {
			const latex = toLatex(core);
			return latex === '' ? '' : `${leading}$${latex}$${trailing}`;
		}

		core = escapeInline(core);

		if (run.highlight) core = highlighted(core, run.highlight);
		if (run.superscript) core = `<sup>${core}</sup>`;
		if (run.subscript) core = `<sub>${core}</sub>`;
		if (run.underline) core = `<u>${core}</u>`;
		// Markdown has no font colour; the web importer writes the same inline HTML.
		if (run.color && !isNeutralColor(run.color)) core = `<span style="color:${run.color}">${core}</span>`;
		if (run.bold) core = `**${core}**`;
		if (run.italic) core = `*${core}*`;
		if (run.strikethrough) core = `~~${core}~~`;
		if (run.hyperlinkUrl) {
			const page = internalPageLink(run.hyperlinkUrl);
			const target = page
				? options.resolveInternalLink?.(page.title, page.pageId) ?? page.title
				: run.hyperlinkUrl;
			core = `[${core}](${encodeURI(target)})`;
		}
	}

	return leading + core + trailing;
}

/** Black, white and greys are the text's own colour rather than a chosen one, as in the web importer. */
function isNeutralColor(color: string): boolean {
	const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(color);
	if (!match) return true;
	const [red, green, blue] = match.slice(1).map(part => parseInt(part, 16));
	return Math.max(red, green, blue) - Math.min(red, green, blue) < 30;
}

function renderRuns(runs: TextRun[], options: OneNoteConversionOptions): string {
	return mergeAlikeRuns(highlightWholeWords(runs)).map(run => renderRun(run, options)).join('').replace(/\r\n?/g, '\n').trim();
}

/**
 * A highlight that starts or ends inside a word (`J==ane==`) was meant for the
 * word: it is widened to the whole word when the neighbour differs in nothing else.
 */
function highlightWholeWords(runs: TextRun[]): TextRun[] {
	const result = runs.map(run => ({ ...run }));
	for (let index = 0; index < result.length; index++) {
		const run = result[index];
		if (!run.highlight) continue;

		const before = result[index - 1];
		if (before && !before.highlight && looksAlike({ ...before, highlight: run.highlight }, run) && /^[\p{L}\p{N}]/u.test(run.text)) {
			const fragment = /[\p{L}\p{N}]+$/u.exec(before.text)?.[0] ?? '';
			before.text = before.text.slice(0, before.text.length - fragment.length);
			run.text = fragment + run.text;
		}

		const after = result[index + 1];
		if (after && !after.highlight && looksAlike({ ...after, highlight: run.highlight }, run) && /[\p{L}\p{N}]$/u.test(run.text)) {
			const fragment = /^[\p{L}\p{N}]+/u.exec(after.text)?.[0] ?? '';
			after.text = after.text.slice(fragment.length);
			run.text += fragment;
		}
	}
	return result.filter(run => run.text !== '');
}

/**
 * OneNote splits text into runs for reasons that do not show, such as language or
 * spell checking. Neighbours that look the same are joined, so their formatting
 * wraps the whole stretch instead of each word.
 */
function mergeAlikeRuns(runs: TextRun[]): TextRun[] {
	const merged: TextRun[] = [];
	for (const run of runs) {
		const previous = merged.at(-1);
		if (previous && looksAlike(previous, run)) merged[merged.length - 1] = { ...previous, text: previous.text + run.text };
		else merged.push(run);
	}
	return merged;
}

function looksAlike(left: TextRun, right: TextRun): boolean {
	const keys = new Set([...Object.keys(left), ...Object.keys(right)]);
	keys.delete('text');
	return [...keys].every(key => (left[key as keyof TextRun] || undefined) === (right[key as keyof TextRun] || undefined));
}

const HIGHLIGHT_MARKERS: { marker: string, inks: number[][] }[] = [
	{ marker: '🔴', inks: [[0xff, 0x00, 0x00], [0xff, 0x69, 0xb4]] },
	{ marker: '🟠', inks: [[0xff, 0xa5, 0x00]] },
	{ marker: '🟡', inks: [[0xff, 0xff, 0x00]] },
	{ marker: '🟢', inks: [[0x00, 0xff, 0x00], [0x00, 0x80, 0x00]] },
	{ marker: '🔵', inks: [[0x00, 0x00, 0xff], [0x00, 0xff, 0xff]] },
	{ marker: '🟣', inks: [[0x80, 0x00, 0x80], [0xff, 0x00, 0xff]] },
];

function highlighted(text: string, color: string): string {
	const match = color.match(/^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i);
	if (!match) return `==${text}==`;

	const [red, green, blue] = match.slice(1).map(part => parseInt(part, 16));

	let nearest = HIGHLIGHT_MARKERS[0].marker;
	let best = Infinity;

	for (const { marker, inks } of HIGHLIGHT_MARKERS) {
		for (const [inkRed, inkGreen, inkBlue] of inks) {
			const distance = (inkRed - red) ** 2 + (inkGreen - green) ** 2 + (inkBlue - blue) ** 2;
			if (distance < best) {
				best = distance;
				nearest = marker;
			}
		}
	}

	return `==${nearest}${text}==`;
}

function headingPrefix(styleId: string | undefined): string {
	const level = styleId?.match(/^h([1-6])$/i);
	return level ? '#'.repeat(Number(level[1])) + ' ' : '';
}

/**
 * One level of list nesting: four spaces, as the web importer writes it. A list
 * item's own items and its other content sit one level deeper than the item.
 */
const INDENT = '    ';

function listPrefix(list: ListInfo | undefined): string {
	if (!list) return '';
	return list.ordered ? '1. ' : '- ';
}

function taskPrefix(tags: Tag[] | undefined): string | undefined {
	const task = tags?.find(tag => tag.checkable);
	if (!task) return undefined;

	return task.completed ? '- [x] ' : '- [ ] ';
}

/** Whether a paragraph is written as a list item: it has a bullet, a number or a to-do box. */
function isListItem(paragraph: Paragraph): boolean {
	return paragraph.list !== undefined || paragraph.tags?.some(tag => tag.checkable) === true;
}

// NoteTagShape values that represent admonitions. Labels are localized.
const CALLOUT_SHAPES: Record<number, string> = {
	13: 'important',  // Yellow star
	15: 'question',   // Question mark
	17: 'danger',     // High priority (red exclamation mark)
	21: 'tip',        // Light bulb
	111: 'question',  // Question balloon
};

interface Callout {
	type: string;
	title?: string;
}

function calloutFor(tags: Tag[] | undefined): Callout | undefined {
	for (const tag of tags ?? []) {
		if (tag.checkable || tag.shape === undefined) continue;

		const type = CALLOUT_SHAPES[tag.shape];
		if (type) return { type, title: tag.label };
	}

	return undefined;
}

/**
 * The tags a paragraph shows no other way, as Obsidian tags named after their
 * label: a tag on a task or a list item, or one that only categorises. A task's
 * own check box is already its checkbox.
 */
function tagSuffix(tags: Tag[] | undefined): string {
	const names = (tags ?? [])
		.filter(tag => !tag.checkable && tag.label)
		.map(tag => tag.label!.trim().toLowerCase().replace(/\s+/g, '-').replace(/[^\p{L}\p{N}_/-]/gu, ''))
		.filter(name => /\p{L}/u.test(name));
	return [...new Set(names)].map(name => ` #${name}`).join('');
}

interface Block {
	text: string;
	listItem: boolean;
	callout?: string;
	/** Set on a paragraph inside a list item that is not an item itself: its indent. */
	continuation?: string;
}

function containsTable(elements: Element[]): boolean {
	return elements.some(element => element.kind === 'table'
		|| ((element.kind === 'outline' || element.kind === 'paragraph') && containsTable(element.children)));
}

/** An attachment without an extension is one the vault cannot open. */
function withExtension(base: string, extension: string | undefined): string {
	if (!extension) return base;
	if (extensionFromName(base)) return base;
	return base + (extension.startsWith('.') ? extension : `.${extension}`);
}

class PageWriter {
	private readonly blocks: Block[] = [];
	/**
	 * The paragraph the next line of plain text joins, a line break apart: OneNote
	 * shows the paragraphs of one container without space between them. An empty
	 * paragraph, a new container or any other block ends it.
	 */
	private openParagraph: Block | undefined;
	private readonly inkStrokes: SvgStroke[] = [];
	private readonly recognizedText: string[] = [];
	readonly attachments: ResolvedAttachment[] = [];

	constructor(private readonly options: OneNoteConversionOptions, private readonly pageTitle: string) {
	}

	get markdown(): string {
		const lines: string[] = [];

		for (const [index, block] of this.blocks.entries()) {
			const previous = this.blocks[index - 1];
			if (previous && !(block.listItem && previous.listItem)) lines.push('');
			lines.push(block.text);
		}

		return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
	}

	private push(text: string, listItem = false): void {
		this.blocks.push({ text, listItem });
	}

	/** A line of plain text at the top level, joined to the open paragraph if there is one. */
	private pushLine(text: string): void {
		const previous = this.blocks[this.blocks.length - 1];
		if (previous && previous === this.openParagraph) {
			previous.text += `  \n${text}`;
			return;
		}
		this.push(text);
		this.openParagraph = this.blocks[this.blocks.length - 1];
	}

	/**
	 * Writes content that belongs to a list item without being an item: indented under
	 * it, after a blank line, as the web importer does. Paragraphs in a row stay one
	 * block, a line break apart.
	 */
	private pushInItem(text: string, indent: string): void {
		const indented = text.split('\n').map(line => line === '' ? line : indent + line).join('\n');
		const previous = this.blocks[this.blocks.length - 1];
		if (previous?.continuation === indent && !text.includes('\n')) {
			previous.text += `  \n${indented}`;
			return;
		}
		this.blocks.push({ text: indented, listItem: false, continuation: indent });
	}

	private pushCallout(callout: Callout, body: string): void {
		const quoted = body.split('\n').map(line => `> ${line}`).join('\n');
		const previous = this.blocks[this.blocks.length - 1];
		const opening = `> [!${callout.type}]${callout.title ? ` ${callout.title}` : ''}`;

		if (previous?.callout === opening) {
			previous.text += `\n>\n${quoted}`;
			return;
		}

		this.blocks.push({ text: `${opening}\n${quoted}`, listItem: false, callout: opening });
	}

	/** `depth` counts the list items the elements sit in. */
	async writeElements(elements: Element[], depth = 0): Promise<void> {
		for (const element of elements) {
			if (this.options.isCancelled?.()) return;
			await this.writeElement(element, depth);
		}
	}

	private async writeElement(element: Element, depth: number): Promise<void> {
		switch (element.kind) {
			case 'outline':
				await this.writeOutline(element, depth);
				break;
			case 'paragraph':
				await this.writeParagraph(element, depth);
				break;
			case 'table':
				await this.writeTable(element, depth);
				break;
			case 'image':
			case 'embedded-file': {
				const link = await this.renderElementAsset(element);
				if (link) this.pushTagged(link, element.tags, depth);
				break;
			}
			case 'ink':
				this.collectInk(element);
				break;
		}
	}

	private async renderElementAsset(element: Image | EmbeddedFile): Promise<string | undefined> {
		if (element.kind === 'image') return this.renderAsset(element.data, this.imageName(element), '', true, element.tooLarge);
		const name = withExtension(element.fileName ?? 'attachment', element.extension);
		return this.renderAsset(element.data, name, name, false, element.tooLarge);
	}

	/** A picture or file can carry a tag of its own, a to-do most often: it becomes the task's text. */
	private pushTagged(link: string, tags: Tag[] | undefined, depth: number): void {
		const task = taskPrefix(tags);
		const indent = INDENT.repeat(depth);
		if (task !== undefined) this.push(indent + task + link + tagSuffix(tags), true);
		else if (depth > 0) this.pushInItem(link + tagSuffix(tags), indent);
		else this.push(link + tagSuffix(tags));
	}

	/**
	 * An outline element whose content is a picture, file or table rather than text.
	 * With a bullet it is a list item of its own; what is nested under it goes deeper.
	 */
	private async writeOutline(outline: Outline, depth: number): Promise<void> {
		const [first, ...rest] = outline.children;
		if (!outline.list || !first) {
			if (depth === 0) this.openParagraph = undefined;
			await this.writeElements(outline.children, depth);
			if (depth === 0) this.openParagraph = undefined;
			return;
		}

		if (first.kind === 'image' || first.kind === 'embedded-file') {
			const link = await this.renderElementAsset(first);
			if (link) this.push(INDENT.repeat(depth) + (taskPrefix(first.tags) ?? listPrefix(outline.list)) + link + tagSuffix(first.tags), true);
		}
		else {
			await this.writeElement(first, depth);
		}
		await this.writeElements(rest, depth + 1);
	}

	private async writeParagraph(paragraph: Paragraph, depth: number): Promise<void> {
		const text = renderRuns(paragraph.runs, this.options);
		const item = isListItem(paragraph);
		const indent = INDENT.repeat(depth);

		if (text !== '') {
			const escaped = text.split('\n').map(escapeLineStart);
			const callout = calloutFor(paragraph.tags);

			if (item) {
				const prefix = taskPrefix(paragraph.tags) ?? listPrefix(paragraph.list);
				this.push(indent + prefix + escaped.join(`  \n${indent}${INDENT}`) + tagSuffix(paragraph.tags), true);
			}
			else if (depth > 0) {
				// Inside a list item, a heading or callout would end the list.
				for (const line of escaped) this.pushInItem(line + (line === escaped.at(-1) ? tagSuffix(paragraph.tags) : ''), indent);
			}
			else if (callout) {
				this.pushCallout(callout, headingPrefix(paragraph.styleId) + escaped.join('  \n'));
			}
			else if (headingPrefix(paragraph.styleId) !== '') {
				this.push(headingPrefix(paragraph.styleId) + escaped.join('  \n') + tagSuffix(paragraph.tags));
			}
			else {
				this.pushLine(escaped.join('  \n') + tagSuffix(paragraph.tags));
			}
		}
		else if (!item) {
			this.openParagraph = undefined;
		}

		// What is nested under a list item belongs to it; under other text it stays at its level.
		await this.writeElements(paragraph.children, item ? depth + 1 : depth);
	}

	private async writeTable(table: Table, depth = 0): Promise<void> {
		if (table.rows.length === 0) return;

		// Markdown tables cannot nest, and a table that holds one is layout.
		if (table.rows.some(row => row.cells.some(cell => containsTable(cell.children)))) {
			for (const row of table.rows) {
				for (const cell of row.cells) await this.writeElements(cell.children, depth);
			}
			return;
		}

		const columns = Math.max(...table.rows.map(row => row.cells.length));

		const rendered: string[][] = [];
		for (const row of table.rows) {
			const cells: string[] = [];
			for (let index = 0; index < columns; index++) {
				const text = await this.renderCell(row.cells[index]?.children ?? []);
				cells.push(text.replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim());
			}
			rendered.push(cells);
		}

		// GFM has no table without a header, so the first row becomes one.
		const lines = [
			`| ${rendered[0].join(' | ')} |`,
			`| ${new Array(columns).fill('---').join(' | ')} |`,
			...rendered.slice(1).map(row => `| ${row.join(' | ')} |`),
		];

		// Inside a list item the table is indented with it, as a block of its own.
		if (depth > 0) this.blocks.push({ text: lines.map(line => INDENT.repeat(depth) + line).join('\n'), listItem: false });
		else this.push(lines.join('\n'));
	}

	private collectInk(ink: Ink): void {
		for (const stroke of ink.strokes) {
			this.inkStrokes.push({
				points: stroke.points.map(point => ({ x: point.x * PIXELS_PER_INK_UNIT, y: point.y * PIXELS_PER_INK_UNIT })),
				color: stroke.color,
				width: Math.max(1, stroke.width * PIXELS_PER_INK_UNIT),
				opacity: stroke.opacity,
			});
		}

		// Recognition text is repeated on every stroke in a word.
		if (ink.recognizedText && ink.recognizedText !== this.recognizedText[this.recognizedText.length - 1]) {
			this.recognizedText.push(ink.recognizedText);
		}
	}

	async writeCollectedInk(): Promise<void> {
		const svg = strokesToSvg(this.inkStrokes);
		if (!svg) return;

		const recognizedText = this.recognizedText.join(' ');
		await this.writeAsset(new TextEncoder().encode(svg), `${this.pageTitle} - Ink.svg`, '', true);

		if (recognizedText !== '') this.push(recognizedText);
	}

	private imageName(image: Image): string {
		return withExtension(`${this.pageTitle} image`, image.extension ?? extensionFromName(image.fileName) ?? undefined);
	}

	private async writeAsset(data: Uint8Array | undefined, name: string, label: string, embed: boolean, tooLarge = false): Promise<void> {
		const link = await this.renderAsset(data, name, label, embed, tooLarge);
		if (link) this.push(link);
	}

	private async renderAsset(data: Uint8Array | undefined, name: string, label: string, embed: boolean, tooLarge = false): Promise<string | undefined> {
		if (!data || data.length === 0) {
			this.options.onSkipped?.(name, tooLarge ? 'too-large' : 'no-data');
			return undefined;
		}

		const attachment = await this.options.saveAttachment(data, name);
		if (!attachment) {
			this.options.onSkipped?.(name, 'no-data');
			return undefined;
		}

		this.attachments.push(attachment);
		const target = encodeURI(attachment.path);
		return embed ? `![${label}](${target})` : `[${label}](${target})`;
	}

	private async renderCell(children: Element[]): Promise<string> {
		const parts: string[] = [];

		for (const child of children) {
			switch (child.kind) {
				case 'paragraph': {
					// A cell holds no list, so a task keeps its box as text and its tags as Obsidian tags.
					const task = child.tags?.find(tag => tag.checkable);
					const box = task ? (task.completed ? '- [x] ' : '- [ ] ') : '';
					const text = renderRuns(child.runs, this.options);
					parts.push(text === '' && !box ? '' : box + text + tagSuffix(child.tags));
					parts.push(await this.renderCell(child.children));
					break;
				}
				case 'outline':
					parts.push(await this.renderCell(child.children));
					break;
				case 'image':
					parts.push(await this.renderAsset(child.data, this.imageName(child), '', true, child.tooLarge) ?? '');
					break;
				case 'embedded-file': {
					const name = withExtension(child.fileName ?? 'attachment', child.extension);
					parts.push(await this.renderAsset(child.data, name, name, false, child.tooLarge) ?? '');
					break;
				}
				case 'ink':
					this.collectInk(child);
					break;
			}
		}

		return parts.filter(part => part !== '').join(' ');
	}
}

export async function convertPage(page: Page, options: OneNoteConversionOptions): Promise<ConvertedPage> {
	const writer = new PageWriter(options, options.noteName ?? page.title);

	await writer.writeElements(page.blocks);
	await writer.writeCollectedInk();

	return { markdown: writer.markdown, attachments: writer.attachments };
}
