/**
 * The OneNote page conversion: the API's HTML in, markdown out.
 *
 * Fetching an attachment and asking the vault where it goes is the importer's,
 * and it happens in the middle of the conversion, so this comes in two halves:
 * what a page needs before its attachments are downloaded, and what turns the
 * result into markdown.
 */
import { htmlToMarkdown } from 'obsidian';
import { MathMLToLaTeX } from 'mathml-to-latex';
import { parseHTML } from '../../util';
import { getSiblingsInSameCodeBlock, isBRElement, isFenceCodeBlock, isInlineCodeSpan, isParagraphWrappingOnlyCode } from './code';

// Regex for fixing whitespace and paragraphs
const PARAGRAPH_REGEX = /(<\/p>)\s*(<p[^>]*>)|\n {2}\n/g;

function isHTMLElement(node: Node): node is HTMLElement {
	return node.instanceOf(HTMLElement);
}

/**
 * OneNote writes attachments as `<object … />` and embedded videos as
 * `<iframe … />`. HTML has neither self-closing: a parser takes everything
 * after an object as its content, and everything after an iframe as its text,
 * which then never reaches the note.
 */
export const SELF_CLOSING_REGEX = /<(object|iframe)([^>]*)\/>/g;

/** A page's own content: its blocks in reading order, its tags converted, its paragraphs joined. */
export function convertPageTags(html: string): string {
	const pageElement = parseHTML(html.replace(SELF_CLOSING_REGEX, '<$1$2></$1>'));
	orderPositionedBlocks(pageElement);
	return convertTags(pageElement).replace(PARAGRAPH_REGEX, '<br />');
}

/** The rest of the conversion, once the attachments are in the page. */
export function pageToMarkdown(pageElement: HTMLElement): string {
	const inlineHTML = new InlineHTML();
	const embeds = setEmbedsAside(pageElement);
	combineCodeBlocksAsNecessary(pageElement);
	styledElementToHTML(pageElement, inlineHTML);
	convertInternalLinks(pageElement);
	convertMathML(pageElement); // Convert MathML to LaTeX before text escaping
	removeExtraListItemParagraphs(pageElement);
	removeBreaksBetweenListItems(pageElement);
	escapeTextNodes(pageElement);

	const markdown = htmlToMarkdown(pageElement).trim().replace(PARAGRAPH_REGEX, ' ');
	return restoreEmbeds(inlineHTML.restore(tidyBlockRules(markdown)), embeds);
}

/** Marks an element whose text is an embed, to be written exactly as it is. */
export const EMBED_ATTRIBUTE = 'data-embed';

/**
 * Markdown conversion collapses a run of spaces to one, which breaks an embed
 * of a file saved with two spaces in its name ("FW: Offer : final.pdf" loses
 * its colons that way). The embeds wait outside the conversion instead.
 */
function setEmbedsAside(element: HTMLElement): string[] {
	const embeds: string[] = [];
	element.querySelectorAll(`[${EMBED_ATTRIBUTE}]`).forEach(el => {
		el.textContent = `\uE003${embeds.push(el.textContent ?? '') - 1}\uE004`;
	});
	return embeds;
}

function restoreEmbeds(markdown: string, embeds: string[]): string {
	if (embeds.length === 0) return markdown;
	return markdown.replace(/\uE003(\d+)\uE004/g, (_, n: string) => embeds[Number(n)]);
}

/**
 * A rule only separates blocks with something on both sides. A block can come
 * out empty - an outline with nothing in it - which would leave a rule at the
 * start, where Obsidian could read it as the opening of front matter, or two
 * rules in a row.
 */
function tidyBlockRules(markdown: string): string {
	return markdown
		.replace(/(?:^|\n)---(?:\s*\n---)+(?=\n|$)/g, match => (match.startsWith('\n') ? '\n' : '') + '---')
		.replace(/^(?:---\s*)+/, '')
		.replace(/(?:\s*---)+$/, '')
		.trim();
}

/**
 * Blocks whose top edges are closer than this sit side by side on the page.
 *
 * OneNote places each outline at a pixel position, and two outlines meant as
 * columns rarely start at exactly the same height.
 */
const SAME_ROW_PX = 40;

/**
 * Puts a page's freely placed blocks in the order a reader sees them, with a
 * rule between them.
 *
 * The API lists a page's outlines, images and attachments in the order they
 * were created, not where they are: a note typed at the top of the page after
 * an email was pasted below it comes second. Each one carries its position as
 * `position:absolute;left:…px;top:…px`, so they are sorted top to bottom, and
 * blocks in the same row left to right.
 *
 * BEFORE (created order):
 *   <div style="position:absolute;left:48px;top:400px">Pasted email</div>
 *   <div style="position:absolute;left:48px;top:115px">Notes from the call</div>
 *
 * AFTER (reading order):
 *   <div style="…top:115px">Notes from the call</div>
 *   <hr>
 *   <div style="…top:400px">Pasted email</div>
 */
export function orderPositionedBlocks(pageElement: HTMLElement): void {
	const body = pageElement.querySelector('body') ?? pageElement;
	const blocks: { element: Element, left: number, top: number }[] = [];
	for (const element of Array.from(body.children)) {
		const style = element.getAttribute('style') ?? '';
		if (!/position:\s*absolute/.test(style)) continue;
		blocks.push({
			element,
			left: Number(/left:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
			top: Number(/top:\s*(-?[\d.]+)px/.exec(style)?.[1] ?? 0),
		});
	}
	if (blocks.length < 2) return;

	const rows: typeof blocks[] = [];
	for (const block of [...blocks].sort((a, b) => a.top - b.top || a.left - b.left)) {
		const row = rows[rows.length - 1];
		if (row && block.top - row[0].top < SAME_ROW_PX) row.push(block);
		else rows.push([block]);
	}
	const ordered = rows.flatMap(row => row.sort((a, b) => a.left - b.left));

	ordered.forEach((block, index) => {
		if (index > 0) body.append(createEl('hr'));
		body.append(block.element);
	});
}

/**
 * Formatting Markdown has no syntax for - underline and font colour - kept as
 * inline HTML, which Obsidian renders.
 *
 * htmlToMarkdown drops an element it has no rule for, so the HTML cannot pass
 * through it. Each formatted element instead gets a marker at its start and
 * end, made of private-use characters no page contains, and `restore` turns
 * the markers into tags once the page is Markdown. A tag that opens on one
 * line is closed at the end of it and reopened on the next, after any list,
 * task or quote marker, so it never spans a list item or paragraph break.
 */
export class InlineHTML {
	private readonly tags: { open: string, close: string }[] = [];

	/** Marks an element's content with the given tags. */
	wrap(element: Element, open: string, close: string): void {
		const id = this.tags.push({ open, close }) - 1;
		element.prepend(`\uE000${id}\uE001`);
		element.append(`\uE000${id}\uE002`);
	}

	restore(markdown: string): string {
		if (this.tags.length === 0) return markdown;
		const open: number[] = [];
		return markdown.split('\n').map(line => {
			const prefix = /^\s*(?:(?:[-*+]|\d+\.)\s+(?:\[.\]\s+)?|>\s*)*/.exec(line)![0];
			const reopened = open.map(id => this.tags[id].open).join('');
			let body = line.slice(prefix.length).replace(/\uE000(\d+)([\uE001\uE002])/g, (_, n: string, kind: string) => {
				const id = Number(n);
				if (kind === '\uE001') {
					open.push(id);
					return this.tags[id].open;
				}
				const at = open.lastIndexOf(id);
				if (at < 0) return '';
				// Close what opened inside this one first, and reopen it after
				const inner = open.splice(at);
				inner.shift();
				open.push(...inner);
				return [...inner].reverse().map(i => this.tags[i].close).join('')
					+ this.tags[id].close
					+ inner.map(i => this.tags[i].open).join('');
			});
			if (!body.trim()) return line.replace(/\uE000\d+[\uE001\uE002]/g, '');
			// Close before trailing spaces, which are Markdown's line break
			const trailing = /\s*$/.exec(body)![0];
			body = reopened + body.slice(0, body.length - trailing.length)
				+ [...open].reverse().map(id => this.tags[id].close).join('') + trailing;
			return prefix + body.replace(/(<span[^>]*>|<u>)(<\/span>|<\/u>)/g, '');
		}).join('\n');
	}
}

/** A property's value in an inline style, e.g. `color` in `font-size:11pt;color:#0c2c65`. */
function cssValue(style: string, property: string): string | undefined {
	return new RegExp(`(?:^|;)\\s*${property}:\\s*([^;]+)`).exec(style)?.[1].trim();
}

/** Whether a colour is black, white or a grey: the text's own colour rather than a chosen one. */
function isNeutralColor(color: string): boolean {
	const named: Record<string, string> = { black: '#000000', white: '#ffffff', gray: '#808080', grey: '#808080' };
	const hex = (named[color] ?? color).toLowerCase();
	const match = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/.exec(hex);
	if (!match) return color === 'inherit' || color === 'windowtext' || color === 'transparent';
	const [r, g, b] = match.slice(1).map(part => parseInt(part, 16));
	return Math.max(r, g, b) - Math.min(r, g, b) < 30;
}

/**
 * Whether a tag is on the list item itself rather than somewhere in its text.
 *
 * OneNote marks a to-do on the item, or on the paragraph or span the item
 * starts with, so anything from the item down to the tag has to be the first
 * thing there - a tag halfway through the text is part of the text.
 */
function startsListItem(element: Element): boolean {
	if (element.tagName === 'LI') return true;

	let node: Node = element;
	for (let parent = element.parentElement; parent; parent = parent.parentElement) {
		if (!startsContent(node, parent)) return false;
		if (parent.tagName === 'LI') return true;
		node = parent;
	}

	return false;
}

/** Whether a node is the first thing in its parent, whitespace aside. */
function startsContent(node: Node, parent: Element): boolean {
	for (const child of Array.from(parent.childNodes)) {
		if (child === node) return true;
		if (child.nodeType !== Node.TEXT_NODE || child.textContent?.trim()) return false;
	}

	return false;
}

/**
 * OneNote's tags with a check box. Each can be completed, written as
 * `call-back:completed`; every other tag is a plain label.
 * https://learn.microsoft.com/en-us/graph/onenote-note-tags
 */
const CHECK_BOX_TAGS = new Set([
	'to-do', 'to-do-priority-1', 'to-do-priority-2',
	'discuss-with-person-a', 'discuss-with-person-b', 'discuss-with-manager',
	'schedule-meeting', 'call-back', 'client-request',
]);

/** Elements that cannot hold text, of those a OneNote page may tag. */
const VOID_ELEMENTS = new Set(['img', 'br', 'hr', 'input']);

/**
 * Turns OneNote's tags into tasks and Obsidian tags.
 *
 * A tag with a check box becomes a task, done when it is completed; one other
 * than the plain to-do also keeps its name as a tag, so a call back stays
 * recognizable. Every other tag becomes an Obsidian tag. One element can
 * carry several tags, separated by commas.
 *
 *   to-do                       →  - [ ] text
 *   call-back:completed         →  - [x] text #call-back
 *   to-do,important             →  - [ ] text #important
 *   idea, question              →  text #idea #question
 */
export function convertTags(pageElement: HTMLElement): string {
	const tagElements = Array.from(pageElement.querySelectorAll('[data-tag]'));

	for (const element of tagElements) {
		const tags = (element.getAttribute('data-tag') ?? '').split(',').map(tag => tag.trim()).filter(Boolean);
		// An image holds nothing, so its checkbox goes in front of it and its tags behind
		const holdsText = !VOID_ELEMENTS.has(element.tagName.toLowerCase());
		const prepend = (text: string) => holdsText ? element.prepend(text) : element.before(text);
		const append = (text: string) => holdsText ? element.append(text) : element.after(text);

		const checkBoxes = tags.filter(tag => CHECK_BOX_TAGS.has(tag.split(':')[0]));
		if (checkBoxes.length > 0) {
			const done = checkBoxes.every(tag => tag.endsWith(':completed'));
			// A list writes the bullet or the number itself, so a to-do that
			// starts one of its items brings only the checkbox. Anywhere else
			// there is no list to belong to, and it brings a bullet of its own.
			const bullet = startsListItem(element) ? '' : '- ';
			// Prepend a text node so any nested elements are preserved
			prepend(`${bullet}${done ? '[x]' : '[ ]'} `);
		}

		// All other OneNote tags are already in the Obsidian tag format ;)
		for (const tag of tags) {
			const shape = tag.split(':')[0];
			if (shape === 'to-do') continue;
			append(` #${CHECK_BOX_TAGS.has(shape) ? shape : tag.replace(':', '-')} `);
		}
	}
	return pageElement.outerHTML;
}

/** Convert MathML elements to LaTeX format for Obsidian */
export function convertMathML(pageElement: HTMLElement): void {
	const mathElements = Array.from(pageElement.querySelectorAll('math'));

	for (const mathElement of mathElements) {
		try {
			replaceNonBreakingSpaces(mathElement);

			// Get the MathML as a string
			const mathMLString = mathElement.outerHTML;

			// Convert MathML to LaTeX using mathml2latex
			const latexString = MathMLToLaTeX.convert(mathMLString);

			// Create the appropriate LaTeX syntax for Obsidian.
			//
			// MathML exported from OneNote all include the attribute display="block",
			// but we can safely convert them to inline form, as the block form would
			// be wrapped in <br /> line breaks.
			let obsidianMath = `$${latexString}$`;

			// Create a text node with the LaTeX
			const textNode = mathElement.doc.createTextNode(obsidianMath);

			// Replace the MathML element with the LaTeX text node
			mathElement.parentNode?.replaceChild(textNode, mathElement);
		}
		catch (error) {
			console.warn('Failed to convert MathML to LaTeX:', error);
			// If conversion fails, keep the original MathML or replace with a placeholder
			const fallbackText = mathElement.doc.createTextNode('[Math equation - conversion failed]');
			mathElement.parentNode?.replaceChild(fallbackText, mathElement);
		}
	}
}

/**
 * OneNote separates the words of an equation with non-breaking spaces.
 *
 * Obsidian serializes one as `&nbsp;`, which the XML parser behind the LaTeX
 * conversion does not know and passes through as text. Left as a character it
 * is dropped from an operator, so a space on its own becomes text instead.
 */
function replaceNonBreakingSpaces(mathElement: Element): void {
	for (const token of Array.from(mathElement.querySelectorAll('*'))) {
		const text = token.textContent ?? '';
		if (token.children.length > 0 || !text.includes('\u00a0')) continue;

		if (text.trim() === '') {
			const space = mathElement.doc.createElementNS('http://www.w3.org/1998/Math/MathML', 'mtext');
			space.textContent = ' ';
			token.replaceWith(space);
		}
		else {
			token.textContent = text.replace(/\u00a0/g, ' ');
		}
	}
}

export function isLatexMath(text: string): boolean {
	const trimmed = text.trim();
	return (trimmed.startsWith('$') && trimmed.endsWith('$')) || (trimmed.startsWith('$$') && trimmed.endsWith('$$'));
}

/** Escape characters which will cause problems after converting to markdown. */
export function escapeTextNodes(node: ChildNode): void {
	if (node.nodeType === Node.TEXT_NODE && node.textContent) {
		// Don't escape text that contains LaTeX math expressions
		if (isLatexMath(node.textContent)) {
			return;
		}

		node.textContent = node.textContent
			.replace(/([<>])/g, '\\$1');
	}
	else {
		for (let i = 0; i < node.childNodes.length; i++) {
			escapeTextNodes(node.childNodes[i]);
		}
	}
}

export function convertInternalLinks(pageElement: HTMLElement): void {
	const links: HTMLAnchorElement[] = pageElement.findAll('a') as HTMLAnchorElement[];
	for (const link of links) {
		if (link.href.startsWith('onenote:')) {
			const startIdx = link.href.indexOf('#') + 1;
			const endIdx = link.href.indexOf('&', startIdx);
			link.href = link.href.slice(startIdx, endIdx);
		}
	}
}

/**
 * Given code blocks in separate paragraphs that are only separated by a
 * single newline (br), combine them.
 */
export function combineCodeBlocksAsNecessary(pageElement: HTMLElement): void {
	const paragraphs = pageElement.querySelectorAll('p:has(+ br + p)');
	// querySelectorAll must return results in document order, so we should combine nodes in reverse order
	Array.from(paragraphs).reverse().forEach((p) => {
		const firstParagraph = p;
		const lineBreak = p.nextElementSibling;
		if (!isBRElement(lineBreak)) {
			throw new Error(`Expected a <br> element after the paragraph, but found: ${lineBreak?.nodeName}`);
		}
		const secondParagraph = lineBreak.nextElementSibling;
		if (isParagraphWrappingOnlyCode(firstParagraph)
			&& isParagraphWrappingOnlyCode(secondParagraph)) {
			// move the line break ...
			firstParagraph.appendChild(lineBreak);
			// .. and add another line break to capture the newline between
			// the two paragraphs
			firstParagraph.appendChild(lineBreak.cloneNode());
			// ... and clone second paragraph's children into the first paragraph
			firstParagraph.append(...Array.from(secondParagraph.childNodes));
			// clean-up the DOM (linebreak was moved, second paragraph wasn't)
			secondParagraph.remove();
		}
	});
}

// Convert OneNote styled elements to valid HTML for proper htmlToMarkdown conversion
export function styledElementToHTML(pageElement: HTMLElement, inlineHTML?: InlineHTML): void {
	// Map styles to their elements. Underline and font colour have no
	// Markdown syntax; they are kept as inline HTML through `inlineHTML`.
	const styleMap: { [key: string]: keyof HTMLElementTagNameMap } = {
		'font-weight:bold': 'b',
		'font-style:italic': 'i',
		'text-decoration:line-through': 's',
		'background-color': 'mark',
	};
	// Cites/quotes are not converted into Markdown (possible htmlToMarkdown bug?), so we do it ourselves temporarily
	const cites = pageElement.findAll('cite');
	cites.forEach((cite) => {
		cite.prepend('> ');
		cite.append(createEl('br'));
	});

	const elements = pageElement.querySelectorAll('*');
	elements.forEach(element => {
		if (!pageElement.contains(element)) {
			// already processed and removed, can skip
			return;
		}

		if (isInlineCodeSpan(element)) {
			// Convert preformatted text into an inline code span
			const codeElement = createEl('code');
			codeElement.append(...Array.from(element.childNodes));
			element.replaceWith(codeElement);
		}
		else if (isFenceCodeBlock(element)) {
			// Convert preformatted text into a code fence wrapped in a pre element
			const codeElement = createEl('pre');
			codeElement.append('```\n');
			codeElement.append(...Array.from(element.childNodes));
			getSiblingsInSameCodeBlock(element).forEach(sibling => {
				if (isBRElement(sibling)) {
					codeElement.append('\n');
				}
				else {
					codeElement.append(...Array.from(sibling.childNodes));
				}
				sibling.remove();
			});
			codeElement.append('\n```');

			// replace the original node with the pre element
			element.replaceWith(codeElement);
		}
		else {
			if (element.nodeName === 'TD') {
				// Do not replace table cells if they are styled.
				element.removeAttribute('style');
				return;
			}
			else {
				const style = element.getAttribute('style') || '';
				const inCode = element.closest('pre, code') !== null;
				let content: Element = element;
				// An element can be bold and highlighted at once, so every
				// matching style gets its own element, nested in map order.
				const matchingStyles = Object.keys(styleMap).filter(key => style.includes(key)
					&& !(key === 'background-color' && isNeutralColor(cssValue(style, 'background-color') ?? '')));
				if (matchingStyles.length > 0) {
					const outer = createEl(styleMap[matchingStyles[0]]);
					content = outer;
					for (const key of matchingStyles.slice(1)) content = content.appendChild(createEl(styleMap[key]));
					content.append(...Array.from(element.childNodes));
					element.replaceWith(outer);
				}
				if (inlineHTML && !inCode) {
					if (/text-decoration:[^;]*underline/.test(style)) inlineHTML.wrap(content, '<u>', '</u>');
					const color = cssValue(style, 'color');
					if (color && !isNeutralColor(color)) inlineHTML.wrap(content, `<span style="color:${color}">`, '</span>');
				}
			}
		}
	});
}

// OneNote writes an empty line between list items as a <br /> directly inside
// the list. Markdown has no place for it there, and the item after it would
// end up on the same line as the one before:
//
//	<ul>
//		<li><span data-tag="to-do">First</span></li>
//		<br />
//		<li><p data-tag="to-do:completed">Second</p></li>
//	</ul>
export function removeBreaksBetweenListItems(element: HTMLElement): void {
	element.querySelectorAll('ul > br, ol > br').forEach(br => br.remove());
}

// OneNote wraps list items in an extra, marginless paragraph. Remove these
// as they result in turndown adding extra newlines, which is particularly
// bad when dealing with nested bulletted lists.
//
// BEFORE:
// 	<ul>
//		<li>
//			<p style="margin-top:0pt;margin-bottom:0pt">List Item 1</p>
//			<ul>
//				<li style="list-style-type:circle">List Item 1.a</li>
//			</ul>
//		</li>
//	</ul>
//
// AFTER:
// 	<ul>
//		<li>
//			List Item 1
//			<ul>
//				<li style="list-style-type:circle">List Item 1.a</li>
//			</ul>
//		</li>
//	</ul>
//
// https://github.com/obsidianmd/obsidian-importer/issues/363
export function removeExtraListItemParagraphs(element: HTMLElement): void {
	// if the first list item child is a paragraph
	element.querySelectorAll('li > p:first-child').forEach((p) => {
		if (
			isHTMLElement(p)
			// and it has 0 margin (this is really just to sanity check that this isn't meant to create newlines, visually)
			&& p.style.marginBottom === '0pt' && p.style.marginTop === '0pt'
		) {
			// then unwrap the paragraph (move its children up to its parent, so there is no paragraph)
			p.replaceWith(...Array.from(p.childNodes));
		}
	});
}
