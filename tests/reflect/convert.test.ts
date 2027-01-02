import '../shims/runtime';

import assert from 'node:assert/strict';
import * as nodeFs from 'node:fs';
import * as nodeOs from 'node:os';
import * as nodePath from 'node:path';
import { test } from 'node:test';

import { getReflectNoteTitle } from '../../src/formats/reflect-json';
import {
	convertDocument,
	extractAttachments,
	formatAttachment,
	isEmbeddableAttachmentPath,
	parseReflectExport,
	ReflectExportError,
} from '../../src/formats/reflect/convert';
import { ProseMirrorNode } from '../../src/formats/reflect/models';
import { availableFileName, sanitizeFileName, serializeFrontMatter } from '../../src/util';
import { expectedFor, expectTree, fixtures } from '../helpers';

const FIXTURES = __dirname;
const DAILY_NOTE_FORMAT = 'YYYY-MM-DD';

const exportFiles = fixtures(FIXTURES, '.json');

test('there are Reflect export fixtures to convert', () => {
	assert.ok(exportFiles.length > 0, 'expected at least one .json in tests/reflect');
});

for (const fixture of exportFiles) {
	test(`converts ${fixture.name}`, () => {
		const data = parseReflectExport(nodeFs.readFileSync(fixture.path, 'utf8'));
		assert.ok(data.notes.length > 0, 'the export should contain notes');

		const name = nodePath.basename(fixture.name, '.json');
		const produced = nodeFs.mkdtempSync(nodePath.join(nodeOs.tmpdir(), 'importer-reflect-'));

		try {
			const idToSubject = new Map<string, string>();
			const seen = new Set<string>();
			for (const note of data.notes) {
				const candidate = availableFileName(
					sanitizeFileName(getReflectNoteTitle(note, DAILY_NOTE_FORMAT)),
					taken => seen.has(taken.toLowerCase()),
				);
				seen.add(candidate.toLowerCase());
				idToSubject.set(note.id, candidate);
			}

			for (const note of data.notes) {
				const result = convertDocument(note.document_json, idToSubject, note.subject, {
					stripInlineTags: true,
				});
				const content = result.tags.size > 0
					? serializeFrontMatter({ tags: [...result.tags] }) + result.markdown
					: result.markdown;
				const targetName = idToSubject.get(note.id)!;
				nodeFs.writeFileSync(nodePath.join(produced, `${targetName}.md`), content);
			}

			expectTree(produced, expectedFor(fixture, name), fixture.name);
		}
		finally {
			nodeFs.rmSync(produced, { recursive: true, force: true });
		}
	});
}

function doc(...content: ProseMirrorNode[]): ProseMirrorNode {
	return { type: 'doc', content };
}

test('parseReflectExport rejects malformed exports cleanly', () => {
	assert.throws(() => parseReflectExport('{not json'), ReflectExportError);
	assert.throws(() => parseReflectExport('[]'), ReflectExportError);
	assert.throws(() => parseReflectExport('{}'), ReflectExportError);
	assert.throws(() => parseReflectExport(JSON.stringify({ notes: [null] })), ReflectExportError);
	assert.throws(() => parseReflectExport(JSON.stringify({
		notes: [{ id: '', subject: 'A', document_json: '{}', created_at: '', updated_at: '' }],
	})), ReflectExportError);
	assert.throws(() => parseReflectExport(JSON.stringify({
		notes: [{ id: '1', subject: 'A', document_json: '{}' }],
	})), ReflectExportError);
});

test('strips a matching leading H1 only when all children are plain text', () => {
	const matching = convertDocument(doc(
		{ type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Title' }] },
		{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] },
	), new Map(), 'Title');
	assert.equal(matching.markdown, 'Body');

	const withLink = convertDocument(doc(
		{
			type: 'heading',
			attrs: { level: 1 },
			content: [
				{ type: 'text', text: 'Title' },
				{ type: 'backlink', attrs: { id: 'other', label: 'Other' } },
			],
		},
		{ type: 'paragraph', content: [{ type: 'text', text: 'Body' }] },
	), new Map([['other', 'Other']]), 'Title');
	assert.equal(withLink.markdown, '# Title[[Other]]\n\nBody');
});

test('merges marks across split text runs and handles CommonMark flanking fallbacks', () => {
	const splitBoldCode = convertDocument(doc({
		type: 'paragraph',
		content: [
			{ type: 'text', text: 'Call (', marks: [{ type: 'bold' }] },
			{ type: 'text', text: 'my_fn', marks: [{ type: 'code' }, { type: 'bold' }] },
			{ type: 'text', text: ') now ', marks: [{ type: 'bold' }] },
			{ type: 'text', text: 'please.' },
		],
	}), new Map());
	assert.equal(splitBoldCode.markdown, '**Call (`my_fn`) now** please.');

	// Mid-word emphasis starting with punctuation falls back to HTML.
	const midWord = convertDocument(doc({
		type: 'paragraph',
		content: [
			{ type: 'text', text: 'foo' },
			{ type: 'text', text: '(bar)', marks: [{ type: 'bold' }] },
			{ type: 'text', text: 'baz' },
		],
	}), new Map());
	assert.equal(midWord.markdown, 'foo<strong>(bar)</strong>baz');

	// Inline code containing backticks uses a longer fence and padding.
	const backtickCode = convertDocument(doc({
		type: 'paragraph',
		content: [{ type: 'text', text: '`foo`', marks: [{ type: 'code' }] }],
	}), new Map());
	assert.equal(backtickCode.markdown, '`` `foo` ``');
});

test('expands code block fences when code contains triple backticks', () => {
	const result = convertDocument(doc({
		type: 'codeBlock',
		attrs: { language: 'md' },
		content: [{ type: 'text', text: '```ts\nconst x = 1;\n```' }],
	}), new Map());
	assert.equal(result.markdown, '````md\n```ts\nconst x = 1;\n```\n````');
});

test('renders multi-paragraph blockquotes without trailing spaces on blank lines', () => {
	const result = convertDocument(doc({
		type: 'blockquote',
		content: [
			{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
			{ type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
		],
	}), new Map());
	assert.equal(result.markdown, '> First\n>\n> Second');
});

test('keeps hard breaks indented inside nested list items and isolates block hard breaks', () => {
	const nestedBreak = convertDocument(doc({
		type: 'bulletList',
		content: [{
			type: 'listItem',
			content: [
				{ type: 'paragraph', content: [{ type: 'text', text: 'Parent' }] },
				{
					type: 'bulletList',
					content: [{
						type: 'listItem',
						content: [{
							type: 'paragraph',
							content: [
								{ type: 'text', text: 'Line 1' },
								{ type: 'hardBreak' },
								{ type: 'text', text: 'Line 2' },
							],
						}],
					}],
				},
			],
		}],
	}), new Map());
	assert.equal(nestedBreak.markdown, '- Parent\n\t- Line 1<br>\n\t\tLine 2');

	const blockBreak = convertDocument(doc(
		{ type: 'hardBreak' },
		{ type: 'paragraph', content: [{ type: 'text', text: '**bold**' }] },
	), new Map());
	assert.equal(blockBreak.markdown, '<br>\n\n**bold**');
});

test('handles modern orderedList, legacy-wrapping-modern nesting, and archived list edge cases', () => {
	const ordered = convertDocument(doc({
		type: 'orderedList',
		content: [
			{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'One' }] }] },
			{ type: 'listItem', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Two' }] }] },
		],
	}), new Map());
	assert.equal(ordered.markdown, '1. One\n2. Two');

	const legacyWithModernChild = convertDocument(doc({
		type: 'list',
		attrs: { kind: 'bullet' },
		content: [
			{ type: 'paragraph', content: [{ type: 'text', text: 'Legacy parent' }] },
			{
				type: 'taskList',
				content: [{
					type: 'taskListItem',
					attrs: { checked: true },
					content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Modern child' }] }],
				}],
			},
		],
	}), new Map());
	assert.equal(legacyWithModernChild.markdown, '- Legacy parent\n\t- [x] Modern child');

	// Archived tag-only item drops cleanly when stripping inline tags, and multi-paragraph
	// archived items only append <!-- archived --> once.
	const archived = convertDocument(doc(
		{
			type: 'list',
			attrs: { kind: 'bullet', archived: true },
			content: [{ type: 'paragraph', content: [{ type: 'tag', attrs: { label: 'done' } }] }],
		},
		{
			type: 'list',
			attrs: { kind: 'bullet', archived: true },
			content: [
				{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] },
				{ type: 'paragraph', content: [{ type: 'text', text: 'Second' }] },
			],
		},
	), new Map(), undefined, { stripInlineTags: true });
	assert.equal(archived.markdown, '- First <!-- archived -->\n\tSecond');
	assert.deepEqual([...archived.tags], ['done']);
});

test('drops standalone tag-only paragraphs when stripInlineTags is enabled and ignores empty tags', () => {
	const result = convertDocument(doc(
		{ type: 'paragraph', content: [{ type: 'tag', attrs: { label: 'project' } }] },
		{ type: 'paragraph', content: [{ type: 'tag', attrs: { label: '???' } }, { type: 'text', text: 'Keep' }] },
		{ type: 'paragraph', content: [{ type: 'tag', attrs: { label: '2026 plan' } }] },
	), new Map(), undefined, { stripInlineTags: true });
	assert.equal(result.markdown, 'Keep');
	assert.deepEqual([...result.tags], ['project', '_2026-plan']);

	const inline = convertDocument(doc(
		{ type: 'paragraph', content: [{ type: 'tag', attrs: { label: '???' } }, { type: 'tag', attrs: { label: '2026 plan' } }] },
	), new Map(), undefined, { stripInlineTags: false });
	assert.equal(inline.markdown, '#_2026-plan');
});

test('handles empty backlink labels and empty backlinks without broken syntax', () => {
	const result = convertDocument(doc({
		type: 'paragraph',
		content: [
			{ type: 'backlink', attrs: { id: 'n1', label: '' } },
			{ type: 'text', text: ' ' },
			{ type: 'backlink', attrs: { id: 'missing', label: '' } },
		],
	}), new Map([['n1', 'Target Note']]));
	assert.equal(result.markdown, '[[Target Note]]');
});

test('extracts and formats image and file attachments for remote and local targets', () => {
	const document = doc(
		{ type: 'image', attrs: { src: 'https://example.com/a.png', fileName: 'a.png' } },
		{
			type: 'bulletList',
			content: [{
				type: 'listItem',
				content: [{ type: 'file', attrs: { url: 'https://example.com/spec.docx', fileName: 'Spec [v1].docx' } }],
			}],
		},
	);

	assert.deepEqual(extractAttachments(document), [
		{ url: 'https://example.com/a.png', fileName: 'a.png', isImage: true },
		{ url: 'https://example.com/spec.docx', fileName: 'Spec [v1].docx', isImage: false },
	]);

	assert.equal(isEmbeddableAttachmentPath('assets/memo.m4a'), true);
	assert.equal(isEmbeddableAttachmentPath('assets/notes.docx'), false);
	assert.equal(formatAttachment({ url: 'https://x/a', fileName: 'Spec [v1].docx', isImage: false }, null),
		'[Spec \\[v1\\].docx](https://x/a)');

	const local = convertDocument(document, new Map(), undefined, {
		resolveAttachment: att => att.isImage ? 'assets/a.png' : 'assets/Spec v1.docx',
	});
	assert.equal(local.markdown, '![[assets/a.png]]\n\n- \n\t[[assets/Spec v1.docx]]');
});
