import { Notice, normalizePath, TFile, TFolder } from 'obsidian';
import { NodePickedFile, NodePickedFolder, path, PickedFile, PickedFolder } from '../filesystem';
import { FormatImporter, NoteTemplateSample, TEMPLATE_PREVIEW_LIMIT } from '../format-importer';
import { ImportContext } from '../import-context';
import { i18n } from '../i18n';
import { parseFrontMatterBlock, sanitizeFileName, serializeFrontMatter } from '../util';
import {
	documentTime,
	documentTitle,
	longformIndex,
	longformScenes,
	noteContent,
	NoteOptions,
	NovelWriterItem,
	parseProject,
	readDocument,
	WrittenScene,
} from './novelwriter/convert';

const PROJECT_FILE = 'nwproject.nwx';

/** A project found in the selection: its index file and its `content/*.nwd` documents by handle. */
interface SourceProject {
	name: string;
	index: PickedFile;
	documents: Map<string, PickedFile>;
}

/** Where one document goes, decided before anything is written. */
interface PlannedDocument {
	item: NovelWriterItem;
	folder: string;
	title: string;
	/** Depth below a NOVEL root, for the Longform scene list; undefined outside NOVEL roots. */
	indent?: number;
}

/**
 * Imports novelWriter projects (https://novelwriter.io).
 *
 * The project tree becomes folders: each root (Novel, Characters, ...) is a
 * folder, FOLDER items are subfolders, and a FILE with child FILEs gets a
 * same-named folder for them beside its own note. Optionally, each NOVEL root
 * also gets a Longform project index note, which Longform and Inkswell read.
 */
export class NovelWriterImporter extends FormatImporter {
	static extensions = ['nwx', 'nwd'];

	interruption = 'stop' as const;

	// Assigned in init(), which runs before field initializers would.
	private includeArchive: boolean;
	private includeTrash: boolean;
	private numberChapters: boolean;
	private writeProperties: boolean;
	private propertyClass: boolean;
	private propertyStatus: boolean;
	private propertyImportance: boolean;
	private propertyDates: boolean;
	private codex: boolean;
	private projectIndex: boolean;

	init() {
		this.includeArchive = false;
		this.includeTrash = false;
		this.numberChapters = true;
		this.writeProperties = true;
		this.propertyClass = true;
		this.propertyStatus = true;
		this.propertyImportance = true;
		this.propertyDates = true;
		this.codex = false;
		this.projectIndex = true;

		this.keepsFolders = true;
		this.defaultOutputFolder = 'novelWriter';
		this.idProperty = 'nw-handle';
		this.idLabel = i18n.importer.novelwriter.labelId();

		const t = i18n.importer.novelwriter;
		this.addFileChooserSetting(t.fileType(), NovelWriterImporter.extensions, true, t.descFiles());

		const toggle = (name: string, desc: string, get: () => boolean, set: (value: boolean) => void) => {
			this.addSetting()
				?.setName(name)
				.setDesc(desc)
				.addToggle(component => component.setValue(get()).onChange(value => {
					set(value);
					this.templateSettingsChanged();
				}));
		};

		toggle(t.nameNumberChapters(), t.descNumberChapters(), () => this.numberChapters, v => this.numberChapters = v);
		toggle(t.nameIncludeArchive(), t.descIncludeArchive(), () => this.includeArchive, v => this.includeArchive = v);
		toggle(t.nameIncludeTrash(), t.descIncludeTrash(), () => this.includeTrash, v => this.includeTrash = v);
		toggle(t.nameProperties(), t.descProperties(), () => this.writeProperties, v => this.writeProperties = v);
		toggle(t.nameClass(), t.descClass(), () => this.propertyClass, v => this.propertyClass = v);
		toggle(t.nameStatus(), t.descStatus(), () => this.propertyStatus, v => this.propertyStatus = v);
		toggle(t.nameImportance(), t.descImportance(), () => this.propertyImportance, v => this.propertyImportance = v);
		toggle(t.nameDates(), t.descDates(), () => this.propertyDates, v => this.propertyDates = v);
		toggle(t.nameProjectIndex(), t.descProjectIndex(), () => this.projectIndex, v => this.projectIndex = v);
		toggle(t.nameCodex(), t.descCodex(), () => this.codex, v => this.codex = v);
	}

	private noteOptions(): NoteOptions {
		return {
			writeProperties: this.writeProperties,
			itemClass: this.propertyClass,
			status: this.propertyStatus,
			importance: this.propertyImportance,
			dates: this.propertyDates,
			codex: this.codex,
		};
	}

	async import(ctx: ImportContext): Promise<void> {
		const projects = await this.findProjects();
		if (projects.length === 0) {
			new Notice(i18n.importer.novelwriter.msgPickProject());
			return;
		}

		const outputFolder = await this.getOutputFolder();
		if (!outputFolder) {
			new Notice(i18n.common.msgPickOutput());
			return;
		}

		for (const project of projects) {
			if (await ctx.shouldStop()) return;
			try {
				await this.importProject(ctx, outputFolder, project);
			}
			catch (e) {
				ctx.reportFailed(project.name, e);
			}
		}
	}

	private async importProject(ctx: ImportContext, outputFolder: TFolder, source: SourceProject): Promise<void> {
		ctx.status(i18n.common.statusProcessing({ name: source.name }));
		const project = parseProject(await source.index.readText());
		const projectTitle = project.title || source.name;

		const outputPath = outputFolder.path === '/' ? '' : outputFolder.path;
		const projectFolder = join(outputPath, sanitizeFileName(projectTitle, outputPath));
		const roots = project.roots.filter(root => {
			if (this.includes(root)) return true;
			if (hasDocuments(root)) ctx.reportSkipped(root.name, i18n.importer.novelwriter.reasonExcluded());
			return false;
		});
		const novelRoots = roots.filter(root => root.itemClass === 'NOVEL');

		const planned: { root: NovelWriterItem, folder: string, documents: PlannedDocument[] }[] = [];
		let total = 0;
		for (const root of roots) {
			const folder = join(projectFolder, sanitizeFileName(root.name, projectFolder));
			const documents: PlannedDocument[] = [];
			this.plan(root, folder, root.itemClass === 'NOVEL' ? 0 : undefined, documents);
			planned.push({ root, folder, documents });
			total += documents.length;
		}

		let done = 0;
		ctx.reportProgress(0, total);
		for (const { root, folder: rootFolder, documents } of planned) {
			const scenes: WrittenScene[] = [];
			for (const document of documents) {
				if (await ctx.shouldStop()) return;
				const written = await this.importDocument(ctx, source, document);
				if (written && document.indent !== undefined) scenes.push({ path: written.path, indent: document.indent });
				ctx.reportProgress(++done, total);
			}

			if (this.projectIndex && root.itemClass === 'NOVEL' && scenes.length > 0) {
				// Separate manuscripts need separate titles, or Inkswell groups them as drafts of one book.
				const title = novelRoots.length > 1 ? `${projectTitle} - ${root.name}` : projectTitle;
				await this.writeProjectIndex(ctx, projectFolder, rootFolder, title, scenes);
			}
		}
	}

	private includes(root: NovelWriterItem): boolean {
		switch (root.itemClass) {
			case 'TEMPLATE': return false;
			case 'ARCHIVE': return this.includeArchive;
			case 'TRASH': return this.includeTrash;
			default: return true;
		}
	}

	/** List every FILE below `node` in reading order, with the folder and title it will get. */
	private plan(node: NovelWriterItem, folder: string, indent: number | undefined, out: PlannedDocument[]): void {
		const files = node.children.filter(child => child.type === 'FILE');
		const numbered = this.numberChapters && node.itemClass === 'NOVEL';
		let position = 0;

		for (const child of node.children) {
			const childFolder = join(folder, sanitizeFileName(child.name, folder));
			const childIndent = indent === undefined ? undefined : indent + 1;

			if (child.type === 'FILE') {
				const title = documentTitle(child.name, numbered && child.itemClass === 'NOVEL' ? position : undefined, files.length);
				out.push({ item: child, folder, title, indent });
				position++;
				// A document's own child documents go in a folder named after it.
				if (child.children.length > 0) this.plan(child, childFolder, childIndent, out);
			}
			else {
				this.plan(child, childFolder, childIndent, out);
			}
		}
	}

	private async importDocument(ctx: ImportContext, source: SourceProject, planned: PlannedDocument): Promise<TFile | null> {
		const { item } = planned;
		const file = source.documents.get(item.handle);
		if (!file) {
			ctx.reportSkipped(item.name, i18n.importer.novelwriter.reasonMissingDocument());
			return null;
		}

		ctx.status(i18n.common.statusProcessing({ name: item.name }));
		try {
			const document = readDocument(await file.readText());
			const folder = await this.createFolders(planned.folder);
			const { file: note, written } = await this.writeNote(ctx, folder, planned.title, noteContent(item, document, this.noteOptions()), {
				sourceId: item.handle,
				ctime: documentTime(document.created),
				mtime: documentTime(document.modified),
			});
			if (written) ctx.reportNoteSuccess(item.name);
			return note;
		}
		catch (e) {
			ctx.reportFailed(item.name, e);
			return null;
		}
	}

	/**
	 * Write the Longform index beside the manuscript folder, not inside it, so
	 * it is never mistaken for a scene. An existing index is updated in place,
	 * keeping its other properties; any other note at that path is left alone.
	 */
	private async writeProjectIndex(ctx: ImportContext, projectFolder: string, sceneFolderPath: string, title: string, scenes: WrittenScene[]): Promise<void> {
		const sceneFolder = sceneFolderPath.slice(projectFolder.length + (projectFolder ? 1 : 0));
		const properties = longformIndex(title, sceneFolder, longformScenes(sceneFolderPath, scenes));
		const indexPath = normalizePath(join(projectFolder, `${sanitizeFileName(title, projectFolder)}.md`));

		try {
			const existing = this.vault.getAbstractFileByPath(indexPath);
			if (existing instanceof TFile) {
				const parsed = parseFrontMatterBlock(await this.vault.read(existing));
				if (!parsed?.frontMatter['longform']) {
					ctx.reportSkipped(title, i18n.importer.novelwriter.reasonIndexExists());
					return;
				}
				await this.modifyMarkdown(existing, serializeFrontMatter({ ...parsed.frontMatter, ...properties }) + parsed.body);
			}
			else if (existing) {
				ctx.reportSkipped(title, i18n.importer.novelwriter.reasonIndexExists());
				return;
			}
			else {
				await this.createFolders(projectFolder);
				await this.createMarkdown(indexPath, serializeFrontMatter(properties));
			}
			ctx.reportNoteSuccess(title);
		}
		catch (e) {
			ctx.reportFailed(title, e);
		}
	}

	protected override async templatePreviewSamples(ctx: ImportContext): Promise<NoteTemplateSample[]> {
		const samples: NoteTemplateSample[] = [];
		for (const source of await this.findProjects()) {
			try {
				const project = parseProject(await source.index.readText());
				const projectFolder = join(this.outputLocation.trim(), sanitizeFileName(project.title || source.name));
				const documents: PlannedDocument[] = [];
				for (const root of project.roots.filter(root => this.includes(root))) {
					const folder = join(projectFolder, sanitizeFileName(root.name));
					this.plan(root, folder, undefined, documents);
				}
				for (const planned of documents) {
					if (samples.length >= TEMPLATE_PREVIEW_LIMIT || await ctx.shouldStop()) return samples;
					const file = source.documents.get(planned.item.handle);
					if (!file) continue;
					const document = readDocument(await file.readText());
					samples.push({
						title: planned.title,
						path: normalizePath(join(planned.folder, `${sanitizeFileName(planned.title)}.md`)),
						content: noteContent(planned.item, document, this.noteOptions()),
						sourceId: planned.item.handle,
						times: { ctime: documentTime(document.created), mtime: documentTime(document.modified) },
					});
				}
			}
			catch (error) {
				console.warn(`Could not preview novelWriter project ${source.name}`, error);
			}
		}
		return samples;
	}

	/**
	 * Find each project in the selection. A picked folder may be a project
	 * folder or contain project folders; a picked `nwProject.nwx` on desktop
	 * stands for the folder it is in.
	 */
	private async findProjects(): Promise<SourceProject[]> {
		const projects: SourceProject[] = [];
		const seen = new Set<string>();

		const visit = async (folder: PickedFolder, depth: number): Promise<void> => {
			const key = folder.toString();
			if (seen.has(key)) return;
			seen.add(key);

			const items = await folder.list();
			const index = items.find((item): item is PickedFile =>
				item.type === 'file' && item.name.toLowerCase() === PROJECT_FILE);
			if (index) {
				const documents = new Map<string, PickedFile>();
				const content = items.find((item): item is PickedFolder => item.type === 'folder' && item.name === 'content');
				for (const item of content ? await content.list() : []) {
					if (item.type === 'file' && item.extension === 'nwd') documents.set(item.basename, item);
				}
				projects.push({ name: folder.name, index, documents });
				return;
			}

			if (depth >= 3) return;
			for (const item of items) {
				if (item.type === 'folder' && !item.name.startsWith('.')) await visit(item, depth + 1);
			}
		};

		// A scripted import (ImporterPlugin.runImport) sets files rather than chosen.
		for (const item of this.chosen.length > 0 ? this.chosen : this.files) {
			if (item.type === 'folder') {
				await visit(item, 0);
			}
			else if (item instanceof NodePickedFile && item.extension === 'nwx' && path) {
				await visit(new NodePickedFolder(path.dirname(item.filepath)), 0);
			}
		}
		return projects;
	}
}

function hasDocuments(item: NovelWriterItem): boolean {
	return item.children.some(child => child.type === 'FILE' || hasDocuments(child));
}

function join(parent: string, name: string): string {
	return parent ? `${parent}/${name}` : name;
}
