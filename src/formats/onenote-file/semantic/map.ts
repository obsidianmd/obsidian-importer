/** Maps object spaces to importable content.
 * Ported from OfficeIMO's OneNoteSemanticMapper (MIT). */

import { OneNoteFormatError } from '../errors';
import { readGuid, readUInt32 } from '../onestore/binary';
import { ExtendedGuid } from '../onestore/file-header';
import { RevisionStoreObject, keyOf } from '../onestore/objects';
import { PropertySet } from '../onestore/property-set';
import { RevisionStore } from '../onestore/revision-store';
import { DEFAULT_READER_OPTIONS, ReaderOptions } from '../onestore/options';
import {
	Element,
	EmbeddedFile,
	Image,
	Ink,
	InkStroke,
	ListInfo,
	Outline,
	Page,
	Paragraph,
	Section,
	Table,
	TableRow,
	Tag,
	TextRun,
} from './content';
import {
	InkDimensionId,
	NATIVE_UNITS_PER_HALF_INCH,
	decodeDimensions,
	decodeInkColor,
	decodePacketValues,
	decodeRecognitionAlternatives,
	decodeSignedVector,
	indexOfDimension,
} from './ink';
import { MaterializedObjectSpace, ObjectSpaceMaterializer, spaceKey } from './object-space';
import {
	findProperty,
	readBoolean,
	readData,
	readFileTime,
	readFloat,
	readReferences,
	readSingleByteString,
	readString,
	readTime32,
	readUInt32Array,
	readUInt32Property,
} from './properties';
import { Jcid, Property } from './schema';

export function mapSection(store: RevisionStore, options: ReaderOptions = DEFAULT_READER_OPTIONS): Section {
	const materializer = new ObjectSpaceMaterializer(store);
	const sectionSpace = materializer.findCurrentSpaceByRootJcid(Jcid.sectionNode);

	if (!sectionSpace) {
		if (store.graph.revisions.some(revision => revision.isEncrypted)) {
			throw new OneNoteFormatError('ONENOTE_SECTION_ENCRYPTED', 'The section is password-protected and its contents are encrypted.');
		}
		throw new OneNoteFormatError('ONENOTE_SECTION_OBJECT_SPACE', 'No current section object space could be materialized.');
	}

	const section: Section = { name: '', pages: [] };
	const metadata = sectionSpace.getRoot(2);

	if (metadata?.jcid === Jcid.sectionMetadata) {
		section.name = readString(metadata, Property.sectionDisplayName) ?? '';
		section.colorArgb = readUInt32Property(metadata, Property.notebookColor);
	}

	const sectionRoot = sectionSpace.getRoot(1);
	if (!sectionRoot || sectionRoot.jcid !== Jcid.sectionNode) {
		throw new OneNoteFormatError('ONENOTE_SECTION_ROOT', 'The current root object space does not resolve to a section node.');
	}

	const linkIds = collectLinkIds(store);
	const visitedPages = new Set<string>();
	for (const pageSeriesId of readReferences(sectionRoot, Property.elementChildNodes)) {
		const pageSeries = sectionSpace.getObject(pageSeriesId);
		if (pageSeries?.jcid !== Jcid.pageSeriesNode) continue;

		for (const objectSpaceId of readReferences(pageSeries, Property.childGraphSpaceElementNodes)) {
			const page = mapPage(materializer, objectSpaceId, options, visitedPages);
			if (!page) continue;
			const ids = linkIds.get(page.id);
			if (ids) page.linkIds = [...ids];
			section.pages.push(page);
		}
	}

	return section;
}

/**
 * The ids OneNote links name each page space by. A link keeps the id the page had
 * when it was made, and moving or copying a section gives its pages new ones, so
 * the earlier ids, still in the page's older revisions, are collected as well.
 */
function collectLinkIds(store: RevisionStore): Map<string, Set<string>> {
	const spaceOf = new Map<string, string>();
	for (const revision of store.graph.revisions) {
		if (revision.objectSpaceId) spaceOf.set(keyOf(revision.id), keyOf(revision.objectSpaceId));
	}

	const ids = new Map<string, Set<string>>();
	for (const object of store.graph.objects) {
		if (object.jcid !== Jcid.pageMetadata || !object.revisionId) continue;
		const data = readData(object, Property.notebookManagementEntityGuid);
		const space = spaceOf.get(keyOf(object.revisionId));
		if (!data || data.length !== 16 || !space) continue;

		const set = ids.get(space) ?? new Set<string>();
		set.add(readGuid(data, 0).toLowerCase());
		ids.set(space, set);
	}
	return ids;
}

function mapPage(
	materializer: ObjectSpaceMaterializer,
	objectSpaceId: ExtendedGuid,
	options: ReaderOptions,
	visitedPages: Set<string>,
): Page | undefined {
	const key = spaceKey(objectSpaceId);
	if (visitedPages.has(key) || visitedPages.size >= options.maxPageGraphNodes) return undefined;
	visitedPages.add(key);

	const space = materializer.tryGetSpace(objectSpaceId);
	if (!space) return undefined;

	const manifest = space.getRoot(1);
	if (manifest?.jcid !== Jcid.pageManifestNode) return undefined;

	const metadata = space.getRoot(2);
	const revisionMetadata = space.getRoot(4);

	let pageNode: RevisionStoreObject | undefined;
	for (const childId of readReferences(manifest, Property.contentChildNodes)) {
		const candidate = space.getObject(childId);
		if (candidate?.jcid === Jcid.pageNode) {
			pageNode = candidate;
			break;
		}
	}
	if (!pageNode) return undefined;

	const page: Page = {
		id: keyOf(objectSpaceId),
		title: readString(metadata, Property.cachedTitleString) ?? readString(pageNode, Property.cachedTitleStringFromPage) ?? '',
		level: Math.max(0, (readUInt32Property(metadata, Property.pageLevel) ?? 1) - 1),
		createdUtc: readFileTime(metadata, Property.topologyCreationTimestamp),
		lastModifiedUtc: readFileTime(revisionMetadata, Property.lastModifiedTimestamp) ?? readTime32(pageNode, Property.lastModifiedTime),
		isConflictPage: readBoolean(metadata, Property.isConflictPage) ?? metadata?.jcid === Jcid.conflictPageMetadata,
		isDeleted: readData(metadata, Property.isDeletedGraphSpaceContent) !== undefined,
		blocks: [],
	};

	const context: MapContext = {
		space,
		materializer,
		options,
		recognition: collectRecognition(space, pageNode),
	};

	const placed: PlacedBlock[] = [];
	for (const childId of readReferences(pageNode, Property.elementChildNodes)) {
		const element = buildElement(context, childId, 0, new Set());
		if (!element) continue;
		const node = space.getObject(childId);
		placed.push({ element, left: readOffset(node, Property.offsetFromParentHoriz), top: readOffset(node, Property.offsetFromParentVert) });
	}
	page.blocks = inReadingOrder(placed);

	if (page.title.trim() === '') {
		for (const titleId of readReferences(pageNode, Property.structureElementChildNodes)) {
			const title = space.getObject(titleId);
			if (title?.jcid !== Jcid.titleNode) continue;

			const parts: string[] = [];
			for (const childId of readReferences(title, Property.elementChildNodes)) {
				const element = buildElement(context, childId, 0, new Set());
				if (element) collectText(element, parts);
			}
			page.title = parts.filter(part => part.trim() !== '').join(' ').trim();
		}
	}

	return page;
}

export interface PlacedBlock {
	element: Element;
	left?: number;
	top?: number;
}

/**
 * Blocks whose top edges are closer than this, in half-inches, sit side by side:
 * two outlines meant as columns rarely start at exactly the same height. It is
 * the 40 pixels the web importer allows.
 */
const SAME_ROW_HALF_INCHES = 40 / 48;

/**
 * OneNote keeps a page's blocks in the order they were made, not where they are:
 * notes typed at the top after an email was pasted below them come second. They
 * are sorted top to bottom, and blocks in one row left to right, as the web
 * importer does. Blocks without a place keep theirs, ahead of the placed ones.
 */
export function inReadingOrder(blocks: PlacedBlock[]): Element[] {
	const unplaced = blocks.filter(block => block.top === undefined);
	const placed = blocks.filter(block => block.top !== undefined);

	const rows: PlacedBlock[][] = [];
	for (const block of [...placed].sort((a, b) => a.top! - b.top! || (a.left ?? 0) - (b.left ?? 0))) {
		const row = rows.at(-1);
		if (row && block.top! - row[0].top! < SAME_ROW_HALF_INCHES) row.push(block);
		else rows.push([block]);
	}
	const ordered = rows.flatMap(row => row.sort((a, b) => (a.left ?? 0) - (b.left ?? 0)));
	return [...unplaced, ...ordered].map(block => block.element);
}

/** Offsets are stored as a float in a four-byte property. */
function readOffset(item: RevisionStoreObject | undefined, propertyId: number): number | undefined {
	const data = findProperty(item?.propertySet, propertyId)?.data;
	if (!data || data.length !== 4) return undefined;
	const value = new DataView(data.buffer, data.byteOffset, 4).getFloat32(0, true);
	return Number.isFinite(value) ? value : undefined;
}

interface MapContext {
	space: MaterializedObjectSpace;
	materializer: ObjectSpaceMaterializer;
	options: ReaderOptions;
	recognition: Map<string, string>;
}

function buildElement(
	context: MapContext,
	id: ExtendedGuid,
	depth: number,
	path: Set<string>,
): Element | undefined {
	const { space, options } = context;
	const pathKey = keyOf(id);
	if (depth >= options.maxPropertySetDepth || path.has(pathKey)) return undefined;
	path.add(pathKey);

	try {
		const item = space.getObject(id);
		if (!item) return undefined;

		switch (item.jcid) {
			case Jcid.outlineNode:
			case Jcid.outlineGroup: {
				const outline: Outline = { kind: 'outline', children: [] };
				for (const childId of readReferences(item, Property.elementChildNodes)) {
					const child = buildElement(context, childId, depth + 1, path);
					if (child) outline.children.push(child);
				}
				return outline;
			}

			case Jcid.outlineElementNode:
				return buildOutlineElement(context, item, depth, path);

			case Jcid.richTextNode:
				return buildParagraph(context.space, item);

			case Jcid.imageNode:
				return buildImage(context, item);

			case Jcid.embeddedFileNode:
				return buildEmbeddedFile(context, item);

			case Jcid.tableNode:
				return buildTable(context, item, depth, path);

			case Jcid.inkContainer:
				return buildInk(context, item);

			default:
				return undefined;
		}
	}
	finally {
		path.delete(pathKey);
	}
}

function buildOutlineElement(
	context: MapContext,
	item: RevisionStoreObject,
	depth: number,
	path: Set<string>,
): Element {
	const { space } = context;
	let primary: Element | undefined;
	for (const contentId of readReferences(item, Property.contentChildNodes)) {
		primary = buildElement(context, contentId, depth + 1, path);
		if (primary) break;
	}

	const list = buildListInfo(space, item);
	const children: Element[] = [];
	for (const childId of readReferences(item, Property.elementChildNodes)) {
		const child = buildElement(context, childId, depth + 1, path);
		if (child) children.push(child);
	}

	const tags = buildTags(space, item);

	if (primary && primary.kind === 'paragraph') {
		primary.list = list;
		primary.tags ??= tags;
		primary.children.push(...children);
		return primary;
	}

	if (primary) {
		return { kind: 'outline', list, children: [primary, ...children] };
	}

	return { kind: 'paragraph', runs: [], children, list };
}

/**
 * Word's AutoCorrect turns "-->", "<--", ":)" and ":(" into Wingdings glyphs,
 * which OneNote keeps as private-use characters (U+F000 + the glyph's code). They
 * show as boxes in any other font, so they become the characters they show.
 */
const AUTOCORRECT_SYMBOLS: Record<string, string> = {
	'\uF04A': '☺',
	'\uF04C': '☹',
	'\uF0DF': '←',
	'\uF0E0': '→',
};

export function replaceAutoCorrectSymbols(text: string): string {
	return text.replace(/[\uF04A\uF04C\uF0DF\uF0E0]/g, symbol => AUTOCORRECT_SYMBOLS[symbol]);
}

function buildParagraph(space: MaterializedObjectSpace, item: RevisionStoreObject): Paragraph {
	const text = readString(item, Property.richEditTextUnicode) ?? readSingleByteString(item, Property.textExtendedAscii) ?? '';
	const boundaries = readUInt32Array(item, Property.textRunIndex);
	const styles = readReferences(item, Property.textRunFormatting);

	const runs: TextRun[] = [];
	let start = 0;
	const runCount = Math.max(1, boundaries.length + 1);

	for (let index = 0; index < runCount; index++) {
		let end = index < boundaries.length ? Math.min(text.length, boundaries[index]) : text.length;
		if (end < start) end = start;

		const run: TextRun = { text: replaceAutoCorrectSymbols(text.slice(start, end)) };
		if (index < styles.length) applyTextStyle(run, space.getObject(styles[index]));
		runs.push(run);
		start = end;
	}

	liftHyperlinkFields(runs);

	const paragraph: Paragraph = { kind: 'paragraph', runs, children: [], tags: buildTags(space, item) };

	for (const styleId of readReferences(item, Property.paragraphStyle)) {
		const style = space.getObject(styleId);
		if (!style) continue;
		paragraph.styleId = readString(style, Property.paragraphStyleId);
		break;
	}

	return paragraph;
}

/**
 * A Word HYPERLINK field pasted into OneNote: the field code, usually after a
 * U+FDDF marker, then the text it links. The code can run over several runs
 * when part of the address is formatted differently.
 */
const HYPERLINK_FIELD = /(?:\uFDDF\s*)?HYPERLINK\s+"([^"]*)"/g;

/** Removes HYPERLINK field codes and links the text that follows each one. */
export function liftHyperlinkFields(runs: TextRun[]): void {
	const text = runs.map(run => run.text).join('');
	if (!text.includes('HYPERLINK')) return;

	// The code ends with the spaces after its address, but only those in the same
	// run: a space that starts the next run belongs to the text around the link.
	const runEnds: number[] = [];
	for (const run of runs) runEnds.push((runEnds.at(-1) ?? 0) + run.text.length);
	const fields = [...text.matchAll(HYPERLINK_FIELD)].map(match => {
		let end = match.index + match[0].length;
		const runEnd = runEnds.find(at => at >= end) ?? text.length;
		while (end < runEnd && /\s/.test(text[end])) end++;
		return { start: match.index, end, url: match[1] };
	});
	if (fields.length === 0) return;

	// Split the runs at every field boundary, keep what lies outside the codes, and
	// link the first piece of text after each code, as Word shows it.
	const lifted: TextRun[] = [];
	let offset = 0;
	let pending: string | undefined;
	for (const run of runs) {
		const runStart = offset;
		offset += run.text.length;

		const cuts = [runStart, ...fields.flatMap(field => [field.start, field.end]).filter(at => at > runStart && at < offset), offset];
		for (let index = 0; index + 1 < cuts.length; index++) {
			const [from, to] = [cuts[index], cuts[index + 1]];
			const field = fields.find(candidate => candidate.start <= from && to <= candidate.end);
			if (field) {
				if (to === field.end) pending = field.url;
				continue;
			}
			if (from === to) continue;

			const piece: TextRun = { ...run, text: run.text.slice(from - runStart, to - runStart) };
			if (pending !== undefined) {
				piece.hyperlinkUrl ??= pending;
				pending = undefined;
			}
			lifted.push(piece);
		}
	}

	runs.splice(0, runs.length, ...lifted);
}

function applyTextStyle(run: TextRun, style: RevisionStoreObject | undefined): void {
	if (!style) return;

	if (readBoolean(style, Property.mathFormatting)) run.math = true;
	const highlight = highlightColor(readUInt32Property(style, Property.highlight));
	if (highlight) run.highlight = highlight;
	const color = fontColor(readUInt32Property(style, Property.fontColor));
	if (color) run.color = color;
	if (readBoolean(style, Property.bold)) run.bold = true;
	if (readBoolean(style, Property.italic)) run.italic = true;
	if (readBoolean(style, Property.underline)) run.underline = true;
	if (readBoolean(style, Property.strikethrough)) run.strikethrough = true;
	if (readBoolean(style, Property.superscript)) run.superscript = true;
	if (readBoolean(style, Property.subscript)) run.subscript = true;

	if (readBoolean(style, Property.hyperlink)) {
		const url = readString(style, Property.hyperlinkUrl);
		if (url) run.hyperlinkUrl = url;
	}
}

/** OneNote stores colors as 0x00BBGGRR. */
function highlightColor(color: number | undefined): string | undefined {
	if (color === undefined || (color & 0xff000000) !== 0) return undefined;
	if ((color & 0xffffff) === 0xffffff) return undefined;

	const channel = (shift: number) => ((color >> shift) & 0xff).toString(16).padStart(2, '0');
	return `#${channel(0)}${channel(8)}${channel(16)}`;
}

/** OneNote stores colors as 0x00BBGGRR; a set high byte is the automatic colour. */
function fontColor(color: number | undefined): string | undefined {
	if (color === undefined || (color & 0xff000000) !== 0) return undefined;

	const channel = (shift: number) => ((color >> shift) & 0xff).toString(16).padStart(2, '0');
	return `#${channel(0)}${channel(8)}${channel(16)}`;
}

/** Maps tags by shape because labels are localized. */
function buildTags(space: MaterializedObjectSpace, item: RevisionStoreObject): Tag[] | undefined {
	const states = findProperty(item.propertySet, Property.noteTagStates)?.childPropertySets;
	if (!states || states.length === 0) return undefined;

	const tags: Tag[] = [];
	for (const state of states.slice(0, MAX_TAGS_PER_PARAGRAPH)) {
		const status = readSetUInt32(state, Property.actionItemStatus) ?? 0;

		if ((status & 0x10) !== 0) continue;

		const definitionId = findProperty(state, Property.noteTagDefinitionOid)?.referencedIds?.[0];
		const definition = definitionId ? space.getObject(definitionId) : undefined;
		const shape = readSetUInt32(state, Property.noteTagShape) ??
			(definition?.jcid === Jcid.noteTagSharedDefinition ? readUInt32Property(definition, Property.noteTagShape) : undefined);

		const checkable = shape !== undefined && isCheckableShape(shape);

		tags.push({
			checkable,
			completed: (status & 0x01) !== 0,
			label: checkable ? undefined : readString(definition, Property.noteTagLabel),
			shape,
		});
	}

	return tags.length > 0 ? tags : undefined;
}

function isCheckableShape(shape: number): boolean {
	if (shape >= 1 && shape <= 12) return true;
	if (shape === 28 || shape === 30 || shape === 32) return true;
	if (shape === 48 || shape === 50 || shape === 52) return true;
	if (shape === 69 || shape === 71 || shape === 73) return true;
	return shape >= 89 && shape <= 99;
}

function readSetUInt32(set: PropertySet, propertyId: number): number | undefined {
	return findProperty(set, propertyId)?.scalarValue;
}

const MAX_TAGS_PER_PARAGRAPH = 9;

function buildListInfo(space: MaterializedObjectSpace, item: RevisionStoreObject): ListInfo | undefined {
	let listNode: RevisionStoreObject | undefined;
	for (const listId of readReferences(item, Property.listNodes)) {
		const candidate = space.getObject(listId);
		if (candidate?.jcid === Jcid.numberListNode) listNode = candidate;
	}
	if (!listNode) return undefined;

	const format = readNumberListFormat(listNode);

	// Ordered-list formats contain a number placeholder.
	const marker = format.indexOf('�');

	return {
		ordered: marker >= 0,
		format: format === '' ? undefined : format,
	};
}

function readNumberListFormat(listNode: RevisionStoreObject): string {
	const data = readData(listNode, Property.numberListFormat);
	if (!data || data.length < 2) return '';

	const value = new TextDecoder('utf-16le').decode(data.subarray(0, data.length - (data.length % 2)));
	if (value.length === 0) return '';

	return value.slice(1, 1 + Math.min(value.charCodeAt(0), value.length - 1));
}

function buildTable(
	context: MapContext,
	item: RevisionStoreObject,
	depth: number,
	path: Set<string>,
): Table {
	const { space } = context;
	const table: Table = { kind: 'table', rows: [] };

	for (const rowId of readReferences(item, Property.elementChildNodes)) {
		const rowItem = space.getObject(rowId);
		if (rowItem?.jcid !== Jcid.tableRowNode) continue;

		const row: TableRow = { cells: [] };
		for (const cellId of readReferences(rowItem, Property.elementChildNodes)) {
			const cellItem = space.getObject(cellId);
			if (cellItem?.jcid !== Jcid.tableCellNode) continue;

			const children: Element[] = [];
			for (const childId of readReferences(cellItem, Property.elementChildNodes)) {
				const child = buildElement(context, childId, depth + 1, path);
				if (child) children.push(child);
			}
			row.cells.push({ children });
		}

		table.rows.push(row);
	}

	return table;
}

function buildInk({ space, options, recognition }: MapContext, container: RevisionStoreObject): Ink | undefined {
	const inkDataId = readReferences(container, Property.inkData)[0];
	if (!inkDataId) return undefined;

	const inkData = space.getObject(inkDataId);
	if (inkData?.jcid !== Jcid.inkDataNode) return undefined;

	const scaleX = readFloat(container, Property.inkScalingX) ?? 1;
	const scaleY = readFloat(container, Property.inkScalingY) ?? 1;

	const ink: Ink = { kind: 'ink', strokes: [] };
	const words: string[] = [];

	for (const strokeId of readReferences(inkData, Property.inkStrokes)) {
		const strokeObject = space.getObject(strokeId);
		if (strokeObject?.jcid !== Jcid.inkStrokeNode) continue;

		const stroke = decodeStroke(space, strokeObject, scaleX, scaleY, options);
		if (!stroke) continue;

		stroke.recognizedText = recognition.get(keyOf(strokeId));
		if (stroke.recognizedText) words.push(stroke.recognizedText);
		ink.strokes.push(stroke);
	}

	if (ink.strokes.length === 0) return undefined;
	if (words.length > 0) ink.recognizedText = words.join(' ');
	return ink;
}

function decodeStroke(
	space: MaterializedObjectSpace,
	source: RevisionStoreObject,
	scaleX: number,
	scaleY: number,
	options: ReaderOptions,
): InkStroke | undefined {
	const properties = space.getObject(readReferences(source, Property.inkStrokeProperties)[0]);
	if (properties?.jcid !== Jcid.strokePropertiesNode) return undefined;

	const pathData = readData(source, Property.inkPath);
	if (!pathData) return undefined;

	const dimensions = decodeDimensions(readData(properties, Property.inkDimensions));
	const xIndex = indexOfDimension(dimensions, InkDimensionId.x);
	const yIndex = indexOfDimension(dimensions, InkDimensionId.y);
	if (xIndex < 0 || yIndex < 0) return undefined;

	const values = decodeSignedVector(pathData, Math.min(options.maxInkPathValues, pathData.length * 8));
	if (values.length === 0 || values.length % dimensions.length !== 0) return undefined;

	const pointCount = values.length / dimensions.length;
	const xs = decodePacketValues(values, xIndex * pointCount, pointCount);
	const ys = decodePacketValues(values, yIndex * pointCount, pointCount);

	const points = new Array<{ x: number, y: number }>(pointCount);
	for (let index = 0; index < pointCount; index++) {
		points[index] = {
			x: xs[index] * scaleX / NATIVE_UNITS_PER_HALF_INCH,
			y: ys[index] * scaleY / NATIVE_UNITS_PER_HALF_INCH,
		};
	}

	const transparency = readUInt32Property(properties, Property.inkTransparency) ?? 0;

	return {
		points,
		color: decodeInkColor(readUInt32Property(properties, Property.inkColor)),
		width: Math.max(0.000001, (readFloat(properties, Property.inkWidth) ?? 1) * Math.abs(scaleX) / NATIVE_UNITS_PER_HALF_INCH),
		opacity: 1 - Math.min(255, transparency) / 255,
	};
}

function collectRecognition(space: MaterializedObjectSpace, pageNode: RevisionStoreObject): Map<string, string> {
	const recognition = new Map<string, string>();
	const rootId = readReferences(pageNode, Property.pageRecognizedTextContainer)[0];
	if (!rootId) return recognition;

	const visited = new Set<string>();
	const walk = (id: ExtendedGuid, depth: number): void => {
		if (depth > 8 || visited.has(keyOf(id))) return;
		visited.add(keyOf(id));

		const item = space.getObject(id);
		if (!item) return;

		if (item.jcid === Jcid.recognizedTextWord) {
			const [word] = decodeRecognitionAlternatives(readData(item, Property.recognizedText));
			const references = readData(item, Property.recognizedTextStrokeReferences);
			if (!word || !references) return;

			for (let offset = 0; offset + 20 <= references.length; offset += 20) {
				recognition.set(keyOf({ identifier: id.identifier, value: readUInt32(references, offset + 16), encodedLength: 17 }), word);
			}
			return;
		}

		for (const childId of readReferences(item, Property.recognizedTextChildNodes)) walk(childId, depth + 1);
	};

	walk(rootId, 0);
	return recognition;
}

function buildImage({ space, materializer }: MapContext, item: RevisionStoreObject): Image {
	const image: Image = {
		kind: 'image',
		fileName: readString(item, Property.imageFilename),
		tags: buildTags(space, item),
	};

	for (const containerId of readReferences(item, Property.pictureContainer)) {
		const container = space.getObject(containerId);
		if (!container) continue;

		image.extension = readString(container, Property.fileDataExtension) ?? container.fileExtension;
		image.data = materializer.resolveFileData(container);
		if (materializer.isTooLarge(container)) image.tooLarge = true;
		break;
	}

	// A metafile or a printout (XPS) is no picture Obsidian can show; OneNote keeps a PNG of it.
	if (!image.extension || !UNSHOWABLE_PICTURE.test(image.extension)) return image;
	for (const containerId of readReferences(item, Property.pictureRendering)) {
		const container = space.getObject(containerId);
		const data = container && materializer.resolveFileData(container);
		if (!data || data.length === 0) continue;

		image.extension = readString(container, Property.fileDataExtension) ?? container.fileExtension;
		image.data = data;
		break;
	}

	return image;
}

const UNSHOWABLE_PICTURE = /^\.?(?:emf|wmf|xps|oxps)\0*$/i;

function buildEmbeddedFile({ space, materializer }: MapContext, item: RevisionStoreObject): EmbeddedFile {
	const embedded: EmbeddedFile = {
		kind: 'embedded-file',
		fileName: readString(item, Property.embeddedFileName),
		sourcePath: readString(item, Property.sourceFilePath),
		tags: buildTags(space, item),
	};

	for (const containerId of readReferences(item, Property.embeddedFileContainer)) {
		const container = space.getObject(containerId);
		if (!container) continue;

		embedded.extension = readString(container, Property.fileDataExtension) ?? container.fileExtension;
		embedded.data = materializer.resolveFileData(container);
		if (materializer.isTooLarge(container)) embedded.tooLarge = true;
		break;
	}

	return embedded;
}

export function collectText(element: Element, into: string[]): void {
	switch (element.kind) {
		case 'paragraph':
			for (const run of element.runs) into.push(run.text);
			for (const child of element.children) collectText(child, into);
			break;
		case 'outline':
			for (const child of element.children) collectText(child, into);
			break;
		case 'table':
			for (const row of element.rows) {
				for (const cell of row.cells) {
					for (const child of cell.children) collectText(child, into);
				}
			}
			break;
		case 'ink':
			if (element.recognizedText) into.push(element.recognizedText);
			break;
		default:
			break;
	}
}
