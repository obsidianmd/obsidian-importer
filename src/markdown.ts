export function outsideCodeSpans(text: string, rewrite: (segment: string) => string): string {
	return text
		.split(/(`+[^`]*`+)/)
		.map((segment, index) => index % 2 === 1 ? segment : rewrite(segment))
		.join('');
}

interface MarkdownCodeSegment {
	code: boolean;
	text: string;
}

export const BLOCK_ANCHOR_PATTERN = '\\^[A-Za-z0-9_-]+';

const FENCE_CLOSE_LINE = new RegExp(
	'^[ \\t]*(?:[-*+]\\s+)?(`{3,}|~{3,})(?:[ \\t]+' + BLOCK_ANCHOR_PATTERN + ')?[ \\t]*\\r?$');
const FENCE_CLOSE_SEGMENT = new RegExp(
	'^[ \\t]*(?:[-*+]\\s+)?(`{3,}|~{3,})(?:[ \\t]+' + BLOCK_ANCHOR_PATTERN + ')?[ \\t]*\\r?(?:\\n|$)');

/** Marks lines that belong to a fenced code block, including both delimiters. */
export function markdownFenceLines(text: string): boolean[] {
	const protectedLines: boolean[] = [];
	let fence: { marker: string, length: number } | null = null;

	// A fence needs one of these; most notes have neither, and this scan runs
	// once per rewriting pass.
	if (!text.includes('`') && !text.includes('~')) return new Array<boolean>(text.split('\n').length).fill(false);

	for (const line of text.split('\n')) {
		if (fence) {
			protectedLines.push(true);
			const close = FENCE_CLOSE_LINE.exec(line);
			if (close && close[1][0] === fence.marker && close[1].length >= fence.length) fence = null;
			continue;
		}

		const open = /^[ \t]*(?:[-*+]\s+)?([`~]{3,})/.exec(line);
		protectedLines.push(open !== null);
		if (open) {
			const marker = open[1];
			const after = line.slice(open[0].length);
			if (!after.includes(marker)) fence = { marker: marker[0], length: marker.length };
		}
	}

	return protectedLines;
}

/** Rewrites complete non-fenced lines; use outsideMarkdownCode for character-level transforms. */
export function outsideMarkdownFences(text: string, rewrite: (segment: string) => string): string {
	const lines = text.split('\n');
	const fenced = markdownFenceLines(text);
	let written = '';
	let start = 0;

	while (start < lines.length) {
		const isFenced = fenced[start];
		let end = start + 1;
		while (end < lines.length && fenced[end] === isFenced) end++;

		// Give the newline at a run boundary to the preceding run. A transform
		// that deletes its final line can then delete that line's newline too.
		const segment = lines.slice(start, end).join('\n') + (end < lines.length ? '\n' : '');
		written += isFenced ? segment : rewrite(segment);
		start = end;
	}

	return written;
}

/** Splits prose from inline, backtick-fenced, tilde-fenced, and list-fenced code. */
function codeSegments(text: string): MarkdownCodeSegment[] {
	const fenced: MarkdownCodeSegment[] = [];
	let fence: { marker: string, length: number } | null = null;

	// Both fenced and inline code need a backtick or tilde.
	if (!text.includes('`') && !text.includes('~')) return text ? [{ code: false, text }] : [];

	const append = (code: boolean, value: string) => {
		if (!value) return;
		const previous = fenced.at(-1);
		if (previous?.code === code) previous.text += value;
		else fenced.push({ code, text: value });
	};

	for (const line of text.match(/[^\n]*(?:\n|$)/g) ?? []) {
		if (!line) continue;

		if (fence) {
			append(true, line);
			const close = FENCE_CLOSE_SEGMENT.exec(line);
			if (close && close[1][0] === fence.marker && close[1].length >= fence.length) fence = null;
			continue;
		}

		const open = /^[ \t]*(?:[-*+]\s+)?([`~]{3,})/.exec(line);
		if (!open) {
			append(false, line);
			continue;
		}

		append(true, line);
		const marker = open[1];
		const after = line.slice(open[0].length);
		if (!after.includes(marker)) fence = { marker: marker[0], length: marker.length };
	}

	const segments: MarkdownCodeSegment[] = [];
	for (const segment of fenced) {
		if (segment.code) {
			segments.push(segment);
			continue;
		}

		const pieces = segment.text.split(/(`+[^`]*`+)/);
		for (let index = 0; index < pieces.length; index++) {
			const value = pieces[index];
			if (!value) continue;
			segments.push({ code: index % 2 === 1, text: value });
		}
	}

	return segments;
}

/** Marks each character that belongs to inline or fenced code, for rewrites whose matches may span a code span. */
export function markdownCodeMask(text: string): Uint8Array {
	const mask = new Uint8Array(text.length);
	let offset = 0;
	for (const segment of codeSegments(text)) {
		if (segment.code) mask.fill(1, offset, offset + segment.text.length);
		offset += segment.text.length;
	}
	return mask;
}

/** Rewrites Markdown prose without changing inline or fenced code. */
export function outsideMarkdownCode(text: string, rewrite: (segment: string) => string): string {
	return codeSegments(text)
		.map(segment => segment.code ? segment.text : rewrite(segment.text))
		.join('');
}

/** Async variant for rewrites such as attachment downloads. */
export async function outsideMarkdownCodeAsync(
	text: string,
	rewrite: (segment: string) => Promise<string>,
): Promise<string> {
	const written: string[] = [];
	for (const segment of codeSegments(text)) {
		written.push(segment.code ? segment.text : await rewrite(segment.text));
	}
	return written.join('');
}

/** The next line with something on it, without copying the rest of the array. */
export function nextNonBlankLine(lines: string[], from: number): string | undefined {
	for (let i = from; i < lines.length; i++) {
		if (lines[i].trim() !== '') return lines[i];
	}
	return undefined;
}

// A web address, which would keep any backslash added to it, or a character to
// escape: a marker, an underscore, or a backslash Markdown would drop.
const INLINE_SYNTAX = /\b(?:https?:\/\/|www\.)[^\s<>"'`[\]]+|[[\]`<$*]|_|\\(?=[!-/:-@[-`{-~\r\n]|$)/g;

/** Escapes plain text that Markdown would reinterpret structurally. */
export function escapeInline(text: string, inLink = false): string {
	return text.replace(INLINE_SYNTAX, (match: string, offset: number) => {
		if (match.length > 1) return inLink ? match.replace(/[$*_]/g, '\\$&') : match;
		// An underscore between letters or digits, as in file_name, is never emphasis.
		if (match === '_' && /[a-z0-9]/i.test(text[offset - 1] ?? '') && /[a-z0-9]/i.test(text[offset + 1] ?? '')) return match;
		return `\\${match}`;
	});
}

export function escapeLineStart(line: string): string {
	// A backslash before a digit is shown as is, so a numbered line escapes its period instead.
	return line
		.replace(/^(\s*\d+)([.)])(?=\s)/, '$1\\$2')
		.replace(/^(\s*)(#{1,6}(?=\s|$)|>|\||[-*+](?=\s)|`{3,}|~{3,}|-{3,}$|={3,}$)/, '$1\\$2');
}

/** A code fence longer than any run of backticks in the code it encloses. */
export function fenceFor(body: string[]): string {
	let longest = 0;
	for (const line of body) {
		for (const run of line.match(/`+/g) ?? []) longest = Math.max(longest, run.length);
	}
	return '`'.repeat(Math.max(3, longest + 1));
}
