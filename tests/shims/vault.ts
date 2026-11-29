/**
 * The in-memory vault, where the website and the tests share it.
 *
 * The implementation moved to web/obsidian/vault.ts: the browser has no vault
 * either, so what a test writes into and what the website collects to hand
 * back are the same thing. Nothing about its behaviour changed here.
 */
import { TFile } from '../../web/obsidian/core';
import { MemoryVault, memoryApp } from '../../web/obsidian/vault';

export { MemoryVault, memoryApp };

export { browserApp as indexedApp } from '../../web/obsidian/metadata';

/**
 * MetadataCache.getLinkpathDest, for every kind of file rather than only
 * notes: a whole path resolves before a bare name does, then files under the
 * linking note's folder come first, shortest path first. Like Obsidian,
 * neither the folder nor the end of the path is matched at a "/", so a note
 * in "Tasks" also counts "Tasks 1/Tasks.base" as near.
 *
 * memoryApp keeps its notes-only lookup, which the recorded conversions and
 * the website depend on.
 */
export function linkpathDest(vault: MemoryVault, linkpath: string, sourcePath: string): TFile | null {
	const files = vault.getAllLoadedFiles().filter((file): file is TFile => file instanceof TFile);
	const named = (path: string) => {
		const lower = path.toLowerCase();
		const name = lower.slice(lower.lastIndexOf('/') + 1);
		return { lower, name, matches: files.filter(file => file.name.toLowerCase() === name) };
	};
	let { lower, name, matches } = named(linkpath);
	if (!name.includes('.') || matches.length === 0) ({ lower, name, matches } = named(`${linkpath}.md`));
	lower = lower.replace(/^\//, '');

	const whole = matches.find(file => file.path.toLowerCase() === lower);
	if (whole) return whole;

	const folder = sourcePath.slice(0, Math.max(sourcePath.lastIndexOf('/'), 0)).toLowerCase();
	const ending = matches.filter(file => file.path.toLowerCase().endsWith(lower));
	const byLength = (a: TFile, b: TFile) => a.path.length - b.path.length;
	const near = ending.filter(file => file.path.toLowerCase().startsWith(folder)).sort(byLength);
	const far = ending.filter(file => !file.path.toLowerCase().startsWith(folder)).sort(byLength);
	return near[0] ?? far[0] ?? null;
}

/** memoryApp, with links to any kind of file resolved as Obsidian resolves them. */
export function linkingApp(vault: MemoryVault) {
	const app = memoryApp(vault) as unknown as { metadataCache: Record<string, unknown> };
	app.metadataCache.getFirstLinkpathDest = (linkpath: string, sourcePath: string) => linkpathDest(vault, linkpath, sourcePath);
	return app as never;
}
