import { ATTACHMENT_EXTS } from '../../constants';
import { extensionFromName, sanitizeFileName, sanitizeTag } from '../../util';
import { ProseMirrorMark, ProseMirrorNode, ReflectExport, ReflectNote } from './models';

export interface AttachmentRef {
	url: string;
	fileName: string;
	// Reflect `image` nodes render remotely via ![](url); `file` nodes only
	// get a plain link when they stay remote. The local embed decision is
	// made from the saved file's extension instead (ATTACHMENT_EXTS).
	isImage: boolean;
}

export interface ConvertResult {
	markdown: string;
	tags: Set<string>;
}

export interface ConvertOptions {
	stripInlineTags?: boolean;
	/** Return the local vault path for a downloaded attachment, or null to keep the remote link. */
	resolveAttachment?: (attachment: AttachmentRef) => string | null;
}

export class ReflectExportError extends Error {
	constructor(message: string) {
		super(message);
		this.name = 'ReflectExportError';
	}
}

export function parseReflectExport(content: string): ReflectExport {
	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	}
	catch (error) {
		const detail = error instanceof Error ? error.message : String(error);
		throw new ReflectExportError(`Invalid Reflect JSON: ${detail}`);
	}

	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new ReflectExportError('Invalid Reflect export: top-level object expected.');
	}

	const data = parsed as Partial<ReflectExport>;
	if (!Array.isArray(data.notes)) {
		throw new ReflectExportError('Invalid Reflect export: "notes" must be an array.');
	}

	for (let i = 0; i < data.notes.length; i++) {
		const note = data.notes[i] as Partial<ReflectNote> | undefined;
		if (!note || typeof note !== 'object' || Array.isArray(note)) {
			throw new ReflectExportError(`Invalid Reflect export: note ${i + 1} is not an object.`);
		}
		if (typeof note.id !== 'string' || !note.id.trim()) {
			throw new ReflectExportError(`Invalid Reflect export: note ${i + 1} is missing "id".`);
		}
		if (typeof note.subject !== 'string') {
			throw new ReflectExportError(`Invalid Reflect export: note ${i + 1} is missing "subject".`);
		}
		if (typeof note.document_json !== 'string') {
			throw new ReflectExportError(`Invalid Reflect export: note ${i + 1} is missing "document_json".`);
		}
		if (typeof note.created_at !== 'string' || typeof note.updated_at !== 'string') {
			throw new ReflectExportError(`Invalid Reflect export: note ${i + 1} is missing timestamps.`);
		}
	}

	return data as ReflectExport;
}

export function parseProseMirrorDocument(documentJson: string): ProseMirrorNode {
	const parsed: unknown = JSON.parse(documentJson);
	if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
		throw new ReflectExportError('Invalid Reflect note document.');
	}
	return parsed as ProseMirrorNode;
}

export function extractAttachments(doc: ProseMirrorNode): AttachmentRef[] {
	const attachments: AttachmentRef[] = [];
	const visit = (node: ProseMirrorNode): void => {
		if (node.type === 'image' || node.type === 'file') {
			const url = node.attrs?.src || node.attrs?.url || '';
			if (url) {
				attachments.push({
					url,
					fileName: node.attrs?.fileName || '',
					isImage: node.type === 'image',
				});
			}
			return;
		}
		for (const child of node.content || []) visit(child);
	};
	visit(doc);
	return attachments;
}

export function isEmbeddableAttachmentPath(path: string): boolean {
	const ext = extensionFromName(path)?.toLowerCase();
	return !!ext && ATTACHMENT_EXTS.includes(ext);
}

export function formatAttachment(attachment: AttachmentRef, localPath: string | null): string {
	if (localPath) {
		const embed = isEmbeddableAttachmentPath(localPath) ? '!' : '';
		return `${embed}[[${localPath}]]`;
	}
	if (attachment.isImage) {
		return `![](${attachment.url})`;
	}
	const label = escapeMarkdownLinkText(attachment.fileName || attachment.url);
	return `[${label}](${attachment.url})`;
}

export function convertDocument(
	document: string | ProseMirrorNode,
	idToSubject: Map<string, string>,
	subject?: string,
	options?: ConvertOptions,
): ConvertResult {
	const doc = typeof document === 'string' ? parseProseMirrorDocument(document) : document;
	const tags = new Set<string>();
	const ctx: ConvertContext = {
		idToSubject,
		tags,
		stripInlineTags: options?.stripInlineTags ?? false,
		resolveAttachment: options?.resolveAttachment,
	};

	let nodes = doc.content || [];

	// Strip leading H1 if it matches the note subject (avoids title duplication).
	if (subject && nodes.length > 0) {
		const first = nodes[0];
		const children = first.content || [];
		if (first.type === 'heading' && first.attrs?.level === 1 && children.every(n => n.type === 'text')) {
			const h1Text = children.map(n => n.text || '').join('');
			if (h1Text === subject) {
				nodes = nodes.slice(1);
			}
		}
	}

	const markdown = convertNodes(nodes, ctx).trim();
	return { markdown, tags };
}

interface ConvertContext {
	idToSubject: Map<string, string>;
	tags: Set<string>;
	stripInlineTags: boolean;
	resolveAttachment?: (attachment: AttachmentRef) => string | null;
}

function convertNodes(nodes: ProseMirrorNode[], ctx: ConvertContext): string {
	let result = '';
	let orderedIndex = 0;
	let legacyListHadOutput = false;

	for (let i = 0; i < nodes.length; i++) {
		const node = nodes[i];
		if (node.type === 'list') {
			// Each legacy `list` node is a single list item; consecutive ones form
			// one list, so only end the run with a blank line, not every item.
			orderedIndex = node.attrs?.kind === 'ordered' ? orderedIndex + 1 : 0;
			const rendered = convertLegacyList(node, ctx, 0, orderedIndex || 1);
			if (rendered) {
				result += rendered;
				legacyListHadOutput = true;
			}
			if (nodes[i + 1]?.type !== 'list') {
				if (legacyListHadOutput) result += '\n';
				legacyListHadOutput = false;
			}
		}
		else {
			orderedIndex = 0;
			legacyListHadOutput = false;
			result += convertNode(node, ctx);
		}
	}
	return result;
}

function convertNode(node: ProseMirrorNode, ctx: ConvertContext): string {
	switch (node.type) {
		case 'heading': {
			const level = Math.min(Math.max(Number(node.attrs?.level) || 1, 1), 6);
			const text = convertInline(node.content || [], ctx);
			return '#'.repeat(level) + ' ' + text + '\n\n';
		}
		case 'paragraph': {
			const children = node.content || [];
			const text = convertInline(children, ctx);
			// Drop tag-only paragraphs when inline tags are moved to properties.
			if (ctx.stripInlineTags && text.trim() === '' && children.some(n => n.type === 'tag')) {
				return '';
			}
			return text + '\n\n';
		}
		case 'hardBreak':
			// Block-level break: keep the following text in its own paragraph. A
			// `<br>` line directly above text would start a CommonMark HTML block
			// and swallow the markdown after it.
			return '<br>\n\n';
		case 'horizontalRule':
			return '---\n\n';
		case 'blockquote': {
			const inner = convertNodes(node.content || [], ctx).trim();
			if (!inner) return '';
			return inner.split('\n').map(line => line ? '> ' + line : '>').join('\n') + '\n\n';
		}
		case 'codeBlock': {
			const language = node.attrs?.language || '';
			const text = (node.content || []).map(n => n.text || '').join('');
			const longestRun = (text.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
			const fence = '`'.repeat(Math.max(3, longestRun + 1));
			return `${fence}${language}\n${text}\n${fence}\n\n`;
		}
		case 'iframe': {
			const src = node.attrs?.src || '';
			if (!src) return '';
			const label = node.attrs?.type === 'youtube' ? 'YouTube' : 'Embed';
			return `[${label}](${src})\n\n`;
		}
		case 'list':
			return convertLegacyList(node, ctx);
		case 'bulletList':
		case 'orderedList':
		case 'taskList':
			return convertItemList(node, ctx);
		case 'image':
		case 'file':
			return convertAttachment(node, ctx);
		default:
			return node.content ? convertNodes(node.content, ctx) : '';
	}
}

function convertInline(inlineNodes: ProseMirrorNode[], ctx: ConvertContext): string {
	const nodes = stripRedundantLinkBrackets(inlineNodes);
	const parts: string[] = [];
	let i = 0;
	while (i < nodes.length) {
		const node = nodes[i];
		if (node.type === 'text') {
			// Serialize whole runs of text nodes together so a mark spanning
			// several nodes gets one pair of delimiters, not one pair per node.
			let runEnd = i;
			while (runEnd < nodes.length && nodes[runEnd].type === 'text') runEnd++;
			parts.push(serializeTextRun(nodes.slice(i, runEnd)));
			i = runEnd;
			continue;
		}
		if (node.type === 'hardBreak') {
			parts.push('<br>\n');
		}
		else if (node.type === 'backlink') {
			parts.push(convertBacklink(node, ctx));
		}
		else if (node.type === 'tag') {
			parts.push(convertTag(node, ctx));
		}
		else {
			parts.push(convertNode(node, ctx));
		}
		i++;
	}
	return parts.join('');
}

// Avoids `[[link](url)]` when the note text already wraps a link in brackets.
function stripRedundantLinkBrackets(nodes: ProseMirrorNode[]): ProseMirrorNode[] {
	const hasLinkMark = (n: ProseMirrorNode | undefined) =>
		n?.type === 'text' && !!n.marks?.some(m => m.type === 'link');

	return nodes.map((node, i) => {
		if (node.type !== 'text' || !node.text || hasLinkMark(node)) {
			return node;
		}
		let text = node.text;
		if (text.endsWith('[') && hasLinkMark(nodes[i + 1])) {
			text = text.slice(0, -1);
		}
		if (text.startsWith(']') && hasLinkMark(nodes[i - 1])) {
			text = text.slice(1);
		}
		return text === node.text ? node : { ...node, text };
	});
}

// Nesting order for marks: outermost first. Code must stay innermost so
// delimiters of other marks never end up inside a code span.
const MARK_PRIORITY: Record<string, number> = {
	link: 0,
	underline: 1,
	bold: 2,
	italic: 3,
	strike: 4,
	code: 5,
};
const DEFAULT_MARK_PRIORITY = Object.keys(MARK_PRIORITY).length;

function sortedMarks(node: ProseMirrorNode): ProseMirrorMark[] {
	return [...(node.marks || [])].sort((a, b) =>
		(MARK_PRIORITY[a.type] ?? DEFAULT_MARK_PRIORITY) - (MARK_PRIORITY[b.type] ?? DEFAULT_MARK_PRIORITY));
}

function markKey(mark: ProseMirrorMark): string {
	return JSON.stringify([mark.type, mark.attrs || {}]);
}

// Reflect splits a continuously marked range across several text nodes (for
// example bold text containing inline code). Wrap each maximal group of nodes
// sharing the outermost mark in a single pair of delimiters and recurse into
// the group with that mark removed.
function serializeTextRun(nodes: ProseMirrorNode[]): string {
	let result = '';
	let i = 0;
	while (i < nodes.length) {
		const marks = sortedMarks(nodes[i]);
		if (marks.length === 0) {
			result += nodes[i].text || '';
			i++;
			continue;
		}

		const outerKey = markKey(marks[0]);
		let groupEnd = i;
		while (groupEnd < nodes.length && sortedMarks(nodes[groupEnd]).some(m => markKey(m) === outerKey)) {
			groupEnd++;
		}
		const inner = nodes.slice(i, groupEnd).map(n => ({
			...n,
			marks: (n.marks || []).filter(m => markKey(m) !== outerKey),
		}));
		const prevChar = result.slice(-1);
		const nextChar = (nodes[groupEnd]?.text || '').charAt(0);
		result += applyMark(serializeTextRun(inner), marks[0], prevChar, nextChar);
		i = groupEnd;
	}
	return result;
}

function applyMark(text: string, mark: ProseMirrorMark, prevChar: string, nextChar: string): string {
	switch (mark.type) {
		case 'bold':
			return wrapEmphasis(text, '**', 'strong', prevChar, nextChar);
		case 'italic':
			return wrapEmphasis(text, '*', 'em', prevChar, nextChar);
		case 'code':
			return wrapCode(text);
		case 'strike':
			return wrapEmphasis(text, '~~', 's', prevChar, nextChar);
		case 'underline':
			return `<u>${text}</u>`;
		case 'link': {
			const href = mark.attrs?.href || '';
			return href ? `[${text}](${href})` : text;
		}
		default:
			return text;
	}
}

const WORD_CHAR = /[\p{L}\p{N}]/u;

// Emphasis delimiters obey CommonMark flanking rules: enclosing whitespace
// must stay outside the markers, and some positions (mid-word emphasis around
// punctuation, delimiter runs colliding) cannot be expressed with delimiters
// at all — fall back to HTML tags there, which Obsidian renders fine.
function wrapEmphasis(text: string, delimiter: string, htmlTag: string, prevChar: string, nextChar: string): string {
	const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
	if (!match) return text;
	const [, lead, core, trail] = match;
	if (!core) {
		return text;
	}

	// Opening delimiter is not left-flanking when squeezed between a word
	// character and punctuation; closing mirrors it.
	const openUnsafe = !lead && !!prevChar && WORD_CHAR.test(prevChar) && !WORD_CHAR.test(core.charAt(0));
	const closeUnsafe = !trail && !!nextChar && WORD_CHAR.test(nextChar) && !WORD_CHAR.test(core.slice(-1));
	// Delimiter runs merge ambiguously when they touch (e.g. '***' + '*C*').
	const adjacentRun = (!lead && prevChar === delimiter[0]) || (!trail && nextChar === delimiter[0]);

	if (openUnsafe || closeUnsafe || adjacentRun) {
		return `${lead}<${htmlTag}>${core}</${htmlTag}>${trail}`;
	}
	return `${lead}${delimiter}${core}${delimiter}${trail}`;
}

function wrapCode(text: string): string {
	const match = text.match(/^(\s*)([\s\S]*?)(\s*)$/);
	if (!match) return text;
	const [, lead, core, trail] = match;
	if (!core) {
		return text;
	}
	// A code span needs a fence longer than any backtick run it contains,
	// and padding when the content starts or ends with a backtick.
	const longestRun = (core.match(/`+/g) || []).reduce((max, run) => Math.max(max, run.length), 0);
	const fence = '`'.repeat(longestRun + 1);
	const pad = core.startsWith('`') || core.endsWith('`') ? ' ' : '';
	return `${lead}${fence}${pad}${core}${pad}${fence}${trail}`;
}

function convertLegacyList(node: ProseMirrorNode, ctx: ConvertContext, depth = 0, ordinal = 1): string {
	const kind = node.attrs?.kind || 'bullet';
	const checked = node.attrs?.checked;
	const archived = node.attrs?.archived === true;

	let prefix: string;
	if (kind === 'task' || (kind === 'bullet' && checked === true)) {
		prefix = checked ? '- [x] ' : '- [ ] ';
	}
	else if (kind === 'ordered') {
		prefix = `${ordinal}. `;
	}
	else {
		prefix = '- ';
	}

	return convertListItem(node.content || [], prefix, depth, ctx, archived);
}

// Shared walker for the modern `bulletList`, `orderedList`, and `taskList` shapes.
function convertItemList(node: ProseMirrorNode, ctx: ConvertContext, depth = 0): string {
	let result = '';
	let orderedIndex = 0;

	for (const item of node.content || []) {
		if (item.type !== 'listItem' && item.type !== 'taskListItem') {
			continue;
		}
		let prefix: string;
		if (item.type === 'taskListItem') {
			prefix = item.attrs?.checked ? '- [x] ' : '- [ ] ';
		}
		else if (node.type === 'orderedList') {
			orderedIndex++;
			prefix = `${orderedIndex}. `;
		}
		else {
			prefix = '- ';
		}
		result += convertListItem(item.content || [], prefix, depth, ctx);
	}

	if (depth === 0 && result) {
		result += '\n';
	}
	return result;
}

function convertListItem(
	children: ProseMirrorNode[],
	prefix: string,
	depth: number,
	ctx: ConvertContext,
	archived = false,
): string {
	const indent = '\t'.repeat(depth);
	let result = '';
	let wroteItemPrefix = false;
	let skippedContent = false;
	let childOrderedIndex = 0;

	for (const child of children) {
		if (child.type === 'paragraph') {
			const text = convertInline(child.content || [], ctx);
			if (text.trim() === '') {
				skippedContent = true;
				continue;
			}
			const line = !wroteItemPrefix && archived ? `${text} <!-- archived -->` : text;
			if (!wroteItemPrefix) {
				result += prefixFirstLine(line, indent, prefix, depth);
				wroteItemPrefix = true;
			}
			else {
				result += indentChildContent(line, depth);
			}
		}
		else if (child.type === 'bulletList' || child.type === 'orderedList' || child.type === 'taskList') {
			if (!wroteItemPrefix) {
				result += indent + prefix + '\n';
				wroteItemPrefix = true;
			}
			childOrderedIndex = 0;
			result += convertItemList(child, ctx, depth + 1);
		}
		else if (child.type === 'list') {
			if (!wroteItemPrefix) {
				result += indent + prefix + '\n';
				wroteItemPrefix = true;
			}
			childOrderedIndex = child.attrs?.kind === 'ordered' ? childOrderedIndex + 1 : 0;
			result += convertLegacyList(child, ctx, depth + 1, childOrderedIndex || 1);
		}
		else {
			const rendered = convertNode(child, ctx);
			if (!wroteItemPrefix) {
				// A heading can merge onto a plain or ordered bullet ('- ## H' stays
				// a heading inside the item), but after a task marker '##' is literal text.
				if (child.type === 'heading' && !prefix.includes('[')) {
					result += prefixFirstLine(rendered, indent, prefix, depth);
				}
				else {
					result += indent + prefix + '\n';
					result += indentChildContent(rendered, depth);
				}
				wroteItemPrefix = true;
			}
			else {
				result += indentChildContent(rendered, depth);
			}
		}
	}

	if (!wroteItemPrefix && !skippedContent) {
		result += indent + prefix + '\n';
	}

	return result;
}

function convertBacklink(node: ProseMirrorNode, ctx: ConvertContext): string {
	const id = node.attrs?.id || '';
	const label = node.attrs?.label || '';
	const subject = ctx.idToSubject.get(id);

	if (!subject) {
		if (!label) return '';
		// Unknown reference (null graphId or missing note), fall back to sanitized label target.
		const fallbackTarget = sanitizeFileName(label);
		if (!isUnsafeWikiLabel(label) && fallbackTarget === label) {
			return `[[${fallbackTarget}]]`;
		}
		return toMarkdownInternalLink(label, fallbackTarget);
	}

	if (!label || subject === label) {
		return `[[${subject}]]`;
	}

	if (!isUnsafeWikiLabel(label)) {
		return `[[${subject}|${label}]]`;
	}

	return toMarkdownInternalLink(label, subject);
}

function sanitizeReflectTag(label: string): string {
	const tag = sanitizeTag(label).trim().replace(/\s+/g, '-');
	if (!tag) return '';
	return /^\d/.test(tag) ? `_${tag}` : tag;
}

function convertTag(node: ProseMirrorNode, ctx: ConvertContext): string {
	const label = node.attrs?.label || node.attrs?.id || '';
	const sanitized = sanitizeReflectTag(label);
	if (!sanitized) return '';
	ctx.tags.add(sanitized);
	return ctx.stripInlineTags ? '' : '#' + sanitized;
}

function convertAttachment(node: ProseMirrorNode, ctx: ConvertContext): string {
	// `image` nodes carry their payload in attrs.src, `file` nodes in attrs.url.
	const url = node.attrs?.src || node.attrs?.url || '';
	if (!url) return '';

	const attachment: AttachmentRef = {
		url,
		fileName: node.attrs?.fileName || '',
		isImage: node.type === 'image',
	};
	const localPath = ctx.resolveAttachment?.(attachment) ?? null;
	return formatAttachment(attachment, localPath) + '\n\n';
}

export function getUrlPathname(url: string): string {
	try {
		return new URL(url).pathname;
	}
	catch {
		return url;
	}
}

function isUnsafeWikiLabel(text: string): boolean {
	return /[\\|\]]/.test(text);
}

export function escapeMarkdownLinkText(text: string): string {
	return text
		.replace(/\\/g, '\\\\')
		.replace(/\[/g, '\\[')
		.replace(/\]/g, '\\]');
}

function toMarkdownInternalLink(label: string, target: string): string {
	const safeLabel = escapeMarkdownLinkText(label);
	return `[${safeLabel}](<${target}>)`;
}

function indentChildContent(content: string, depth: number): string {
	const trimmed = content.trimEnd();
	if (!trimmed) {
		return '';
	}

	const childIndent = '\t'.repeat(depth + 1);
	return trimmed
		.split('\n')
		.map(line => line ? childIndent + line : '')
		.join('\n') + '\n';
}

function prefixFirstLine(content: string, indent: string, prefix: string, depth: number): string {
	const trimmed = content.trimEnd();
	if (!trimmed) return indent + prefix + '\n';
	const lines = trimmed.split('\n');
	const first = lines[0].trimStart();
	let result = indent + prefix + first + '\n';
	if (lines.length > 1) {
		result += indentChildContent(lines.slice(1).join('\n'), depth);
	}
	return result;
}
