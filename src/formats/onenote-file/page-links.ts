import { sanitizeFileName } from '../../util';
import type { Page } from './semantic/content';

/**
 * Resolves OneNote page links to note names. A link names its page by title and
 * by id, but the title is the one the page had when the link was made: pages
 * renamed since, or ticked off with a "✔" in front, are found only by their id.
 */
export class PageLinkIndex {
	private readonly byId = new Map<string, string>();

	/** Records a page and the name of the note it becomes. */
	add(page: Page, noteName = sanitizeFileName(page.title)): void {
		for (const id of page.linkIds ?? []) {
			if (!this.byId.has(id)) this.byId.set(id, noteName);
		}
	}

	/** The note a link points to: by its page id when the page is known, else by its title. */
	resolve(pageTitle: string, pageId?: string): string {
		return (pageId && this.byId.get(pageId.toLowerCase())) || sanitizeFileName(pageTitle);
	}
}
