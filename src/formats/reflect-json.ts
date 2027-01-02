import { moment, normalizePath, Notice, requestUrl } from 'obsidian';
import { parseFilePath } from '../filesystem';
import { FormatImporter, leavesTheNoteAlone, NoteTemplateSample, PlannedNote, TEMPLATE_PREVIEW_LIMIT } from '../format-importer';
import { ImportContext } from '../import-context';
import { i18n } from '../i18n';
import { extensionForMime } from '../mime';
import { availableFileName, describeReason, extensionFromBytes, extensionFromName, sameBytes, sanitizeFileName, serializeFrontMatter } from '../util';
import { ReflectExport, ReflectNote } from './reflect/models';
import {
	AttachmentRef,
	convertDocument,
	extractAttachments,
	getUrlPathname,
	parseProseMirrorDocument,
	parseReflectExport,
	ReflectExportError,
} from './reflect/convert';

// One initial attempt plus one retry per entry here (signed export URLs are
// occasionally flaky during bulk imports).
const ATTACHMENT_RETRY_DELAYS_SECONDS = [2, 8];

// Overrides where src/mime.ts returns a less common extension that Obsidian does not embed.
const PREFERRED_MIME_EXTENSIONS: Record<string, string> = {
	'audio/mpeg': 'mp3',
	'audio/3gpp': '3gp',
	'audio/flac': 'flac',
	'audio/opus': 'opus',
	'video/quicktime': 'mov',
};

class HttpStatusError extends Error {
	status: number;

	constructor(status: number) {
		super(`HTTP ${status}`);
		this.status = status;
	}
}

class NonImageContentError extends Error {
	contentType: string;

	constructor(contentType: string) {
		super(i18n.importer.reflectJson.reasonNotAnImage({ contentType }));
		this.contentType = contentType;
	}
}

export function getReflectNoteTitle(note: ReflectNote, userDNPFormat: string): string {
	if (note.daily_at) {
		const dailyTitle = moment(note.daily_at);
		if (dailyTitle.isValid()) {
			return dailyTitle.format(userDNPFormat);
		}
	}
	return note.subject.trim() || 'Untitled';
}

export function resolveAttachmentUrl(url: string): string | null {
	// Skip relative paths (orphaned refs from prior note app imports).
	if (!url.startsWith('http://') && !url.startsWith('https://')) {
		return null;
	}

	// Unwrap reflect.academy Next.js image proxy to fetch the underlying URL directly.
	try {
		const parsed = new URL(url);
		if (parsed.hostname === 'reflect.academy' && parsed.pathname === '/_next/image') {
			const inner = parsed.searchParams.get('url');
			if (inner && (inner.startsWith('http://') || inner.startsWith('https://'))) {
				return inner;
			}
		}
	}
	catch { /* use original url */ }

	return url;
}

function parseTimestamp(value: string): number | undefined {
	const ms = Date.parse(value);
	return Number.isFinite(ms) ? Math.floor(ms) : undefined;
}

function getHeader(headers: Record<string, string> | undefined, name: string): string {
	// Header key casing is not guaranteed across platforms.
	for (const [key, value] of Object.entries(headers || {})) {
		if (key.toLowerCase() === name) {
			return value;
		}
	}
	return '';
}

function isNonImageContentType(contentType: string): boolean {
	if (!contentType) {
		// No header at all: nothing to judge by; let the download proceed.
		return false;
	}
	const normalized = contentType.toLowerCase();
	// Generic binary types are how some storage backends serve real images.
	return !normalized.startsWith('image/') && !normalized.includes('octet-stream');
}

function shouldRetryDownload(error: unknown): boolean {
	if (error instanceof HttpStatusError) {
		return error.status === 429 || error.status >= 500;
	}
	if (error instanceof NonImageContentError) {
		return false;
	}
	if (error instanceof TypeError) {
		return true;
	}

	const message = describeReason(error).toLowerCase();
	return message.includes('network')
		|| message.includes('timeout')
		|| message.includes('timed out')
		|| message.includes('fetch failed')
		|| message.includes('econnreset');
}

function inferAttachmentExtension(contentType: string, data: ArrayBuffer, url: string, isImage: boolean): string {
	const mime = contentType.split(';')[0].trim().toLowerCase();
	if (mime && mime !== 'application/octet-stream') {
		const mapped = PREFERRED_MIME_EXTENSIONS[mime] || extensionForMime(mime);
		if (mapped) return mapped;
	}

	const sniffed = extensionFromBytes(new Uint8Array(data));
	if (sniffed) return sniffed;

	const urlExt = extensionFromName(getUrlPathname(url));
	if (urlExt && /^[a-z0-9]{1,8}$/i.test(urlExt)) {
		return urlExt.toLowerCase();
	}

	return isImage ? 'png' : 'bin';
}

function formatNoteMarkdown(markdown: string, tags: Set<string>, tagsAsProperties: boolean): string {
	if (!tagsAsProperties || tags.size === 0) return markdown;
	return serializeFrontMatter({ tags: [...tags] }) + markdown;
}

export class ReflectImporter extends FormatImporter {
	static extensions = ['json'];

	interruption = 'pause' as const;

	// Set in init(), which runs before subclass field initializers.
	downloadAttachments!: boolean;
	tagsAsProperties!: boolean;

	init(): void {
		this.downloadAttachments = false;
		this.tagsAsProperties = true;

		this.addInstructions(this.addExportSetting(i18n.importer.reflectJson.descExport()));
		this.addFileChooserSetting(
			i18n.importer.reflectJson.fileType(),
			ReflectImporter.extensions,
			true,
			i18n.importer.reflectJson.descFiles(),
		);
		this.defaultOutputFolder = 'Reflect';
		this.idProperty = 'reflect-id';
		this.idLabel = i18n.importer.reflectJson.labelId();

		this.addSetting()
			?.setName(i18n.importer.reflectJson.nameDownloadAttachments())
			.setDesc(i18n.importer.reflectJson.descDownloadAttachments())
			.addToggle(toggle => toggle
				.setValue(this.downloadAttachments)
				.onChange(value => {
					this.downloadAttachments = value;
				}));

		this.addSetting('template')
			?.setName(i18n.importer.reflectJson.nameTagsAsProperties())
			.setDesc(i18n.importer.reflectJson.descTagsAsProperties())
			.addToggle(toggle => toggle
				.setValue(this.tagsAsProperties)
				.onChange(value => {
					this.tagsAsProperties = value;
					this.templateSettingsChanged();
				}));
	}

	private getUserDNPFormat(): string {
		return this.dailyNotesOptions()?.format || 'YYYY-MM-DD';
	}

	protected override async templatePreviewSamples(ctx: ImportContext): Promise<NoteTemplateSample[]> {
		const samples: NoteTemplateSample[] = [];
		const userDNPFormat = this.getUserDNPFormat();
		const normalizedOutput = normalizePath(this.outputLocation);
		const parent = normalizedOutput === '/' ? '' : normalizedOutput;

		for (const file of this.files) {
			if (samples.length >= TEMPLATE_PREVIEW_LIMIT || await ctx.shouldStop()) break;
			try {
				const data = parseReflectExport(await file.readText());
				const idToTarget = new Map<string, string>();
				const titles: string[] = [];
				const seen = new Set<string>();

				for (const note of data.notes) {
					const title = getReflectNoteTitle(note, userDNPFormat);
					titles.push(title);
					const candidate = availableFileName(
						sanitizeFileName(title, parent),
						name => seen.has(name.toLowerCase()),
					);
					seen.add(candidate.toLowerCase());
					idToTarget.set(note.id, candidate);
				}

				for (let i = 0; i < data.notes.length && samples.length < TEMPLATE_PREVIEW_LIMIT; i++) {
					if (await ctx.shouldStop()) break;
					const note = data.notes[i];
					const title = titles[i];
					const targetName = idToTarget.get(note.id) || sanitizeFileName(title, parent);
					const result = convertDocument(note.document_json, idToTarget, note.subject, {
						stripInlineTags: this.tagsAsProperties,
					});
					samples.push({
						title,
						path: normalizePath(parent ? `${parent}/${targetName}.md` : `${targetName}.md`),
						content: formatNoteMarkdown(result.markdown, result.tags, this.tagsAsProperties),
						sourceId: note.id,
						times: {
							ctime: parseTimestamp(note.created_at),
							mtime: parseTimestamp(note.updated_at),
						},
					});
				}
			}
			catch (error) {
				console.warn(`Could not preview Reflect export ${file.fullpath}`, error);
			}
		}

		return samples;
	}

	private async fetchAttachmentData(url: string): Promise<{ data: ArrayBuffer, contentType: string }> {
		const response = await requestUrl({ url, throw: false });
		if (response.status !== 200) {
			throw new HttpStatusError(response.status);
		}
		return {
			data: response.arrayBuffer,
			contentType: getHeader(response.headers, 'content-type'),
		};
	}

	private async downloadAttachment(
		attachment: AttachmentRef,
		sourcePath: string,
		downloadedPathsByUrl: Map<string, string>,
		ctx: ImportContext,
	): Promise<string | null> {
		const resolvedUrl = resolveAttachmentUrl(attachment.url);
		if (!resolvedUrl) return null;

		const cachedPath = downloadedPathsByUrl.get(resolvedUrl);
		if (cachedPath) return cachedPath;

		let lastError: unknown;
		for (let attempt = 0; attempt <= ATTACHMENT_RETRY_DELAYS_SECONDS.length; attempt++) {
			if (await ctx.shouldStop()) return null;
			try {
				const { data, contentType } = await this.fetchAttachmentData(resolvedUrl);

				// A dead asset behind Reflect's proxy can come back as an HTML
				// error page with HTTP 200; saving that as an image would corrupt
				// the vault silently. Fail instead so the remote-URL fallback and
				// the import log both reflect what happened.
				if (attachment.isImage && isNonImageContentType(contentType)) {
					throw new NonImageContentError(contentType);
				}

				// Note-provided filenames may carry characters that break vault
				// paths or wikilinks; fall back to a generated name.
				let name = attachment.fileName ? sanitizeFileName(attachment.fileName) : '';
				if (!name || name === 'Untitled') {
					name = `reflect-attachment-${Date.now()}`;
				}
				if (!parseFilePath(name).extension) {
					name += '.' + inferAttachmentExtension(contentType, data, resolvedUrl, attachment.isImage);
				}

				const { path, reuse } = await this.placeAttachment(name, sourcePath, async existing => {
					if (existing.stat.size !== data.byteLength) return 'another';
					return sameBytes(await this.vault.readBinary(existing), data) ? 'same' : 'another';
				});

				if (reuse) {
					downloadedPathsByUrl.set(resolvedUrl, path);
					ctx.reportSkipped(parseFilePath(path).name, i18n.reason.alreadyInVault());
					return path;
				}

				try {
					await this.writeAttachment(path, data);
				}
				catch (writeError) {
					this.releasePath(path);
					throw writeError;
				}
				downloadedPathsByUrl.set(resolvedUrl, path);
				ctx.reportAttachmentSuccess(parseFilePath(path).name);
				return path;
			}
			catch (error) {
				lastError = error;

				const delaySeconds = ATTACHMENT_RETRY_DELAYS_SECONDS[attempt];
				if (delaySeconds === undefined || !shouldRetryDownload(error)) {
					break;
				}
				await this.backOff(delaySeconds, i18n.importer.reflectJson.reasonRetryDownload(), ctx);
			}
		}

		ctx.reportFailed(attachment.fileName || attachment.url, lastError);
		return null;
	}

	async import(ctx: ImportContext): Promise<void> {
		if (this.files.length === 0) {
			new Notice(i18n.common.msgPickFile());
			return;
		}

		const folder = await this.getOutputFolder();
		if (!folder) {
			new Notice(i18n.common.msgPickOutput());
			return;
		}

		const userDNPFormat = this.getUserDNPFormat();
		const downloadedPathsByUrl = new Map<string, string>();
		const useCustomTitleTemplate = !!this.noteTitleTemplate && this.noteTitleTemplate !== '{{title}}';

		for (const file of this.files) {
			if (await ctx.shouldStop()) return;

			ctx.status(i18n.common.statusProcessing({ name: file.name }));
			let data: ReflectExport;
			try {
				data = parseReflectExport(await file.readText());
			}
			catch (error) {
				ctx.reportFailed(file.name, error instanceof ReflectExportError
					? i18n.importer.reflectJson.reasonInvalidJson()
					: error);
				continue;
			}

			// Phase 1: Plan every note path before writing so backlinks resolve to
			// the exact target filename (including collision suffixes and moved notes).
			const idToTarget = new Map<string, string>();
			const plannedNotes: Array<{ note: ReflectNote, planned: PlannedNote, ctime?: number, mtime?: number }> = [];

			for (const note of data.notes) {
				const title = getReflectNoteTitle(note, userDNPFormat);
				const ctime = parseTimestamp(note.created_at);
				const mtime = parseTimestamp(note.updated_at);
				const planned = useCustomTitleTemplate
					? await this.planTemplatedNote(folder, title, '', { sourceId: note.id, ctime, mtime })
					: this.planNote(folder, title, note.id);
				idToTarget.set(note.id, parseFilePath(planned.targetPath).basename);
				plannedNotes.push({ note, planned, ctime, mtime });
			}

			const total = plannedNotes.length;
			ctx.reportProgress(0, total);
			for (let i = 0; i < total; i++) {
				if (await ctx.shouldStop()) return;
				const { note, planned, ctime, mtime } = plannedNotes[i];
				const noteDisplayName = note.subject || note.id || 'Untitled';

				ctx.status(i18n.common.statusImportingNote({ name: noteDisplayName }));
				try {
					const disposition = this.preflightNote(ctx, planned, mtime);
					if (leavesTheNoteAlone(disposition)) {
						ctx.reportProgress(i + 1, total);
						continue;
					}

					const doc = parseProseMirrorDocument(note.document_json);
					if (this.downloadAttachments) {
						for (const attachment of extractAttachments(doc)) {
							if (await ctx.shouldStop()) return;
							await this.downloadAttachment(attachment, planned.targetPath, downloadedPathsByUrl, ctx);
						}
					}

					const result = convertDocument(doc, idToTarget, note.subject, {
						stripInlineTags: this.tagsAsProperties,
						resolveAttachment: this.downloadAttachments
							? attachment => {
								const resolvedUrl = resolveAttachmentUrl(attachment.url);
								return resolvedUrl ? downloadedPathsByUrl.get(resolvedUrl) ?? null : null;
							}
							: undefined,
					});

					const content = formatNoteMarkdown(result.markdown, result.tags, this.tagsAsProperties);
					const { written } = await this.writePlannedNote(ctx, planned, content, {
						ctime,
						mtime,
						sourceId: note.id,
						disposition,
					});
					if (written) {
						ctx.reportNoteSuccess(parseFilePath(planned.targetPath).basename);
					}
				}
				catch (error) {
					ctx.reportFailed(noteDisplayName, error);
				}
				ctx.reportProgress(i + 1, total);
			}
		}
	}
}
