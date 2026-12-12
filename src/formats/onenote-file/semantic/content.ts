export interface TextRun {
	text: string;
	bold?: boolean;
	italic?: boolean;
	underline?: boolean;
	strikethrough?: boolean;
	superscript?: boolean;
	subscript?: boolean;
	hyperlinkUrl?: string;
	math?: boolean;
	highlight?: string;
	/** A chosen font colour as #rrggbb; the automatic colour is left out. */
	color?: string;
}

export interface Tag {
	label?: string;
	checkable: boolean;
	completed: boolean;
	shape?: number;
}

/** A list bullet or number. How deep the item sits follows from the outline it is in. */
export interface ListInfo {
	ordered: boolean;
	format?: string;
}

export interface Paragraph {
	kind: 'paragraph';
	runs: TextRun[];
	children: Element[];
	list?: ListInfo;
	styleId?: string;
	tags?: Tag[];
}

export interface Outline {
	kind: 'outline';
	children: Element[];
	list?: ListInfo;
}

export interface TableCell {
	children: Element[];
}

export interface TableRow {
	cells: TableCell[];
}

export interface Table {
	kind: 'table';
	rows: TableRow[];
}

export interface Image {
	kind: 'image';
	fileName?: string;
	extension?: string;
	data?: Uint8Array;
	/** The bytes were left out for exceeding the asset limits. */
	tooLarge?: boolean;
	tags?: Tag[];
}

export interface EmbeddedFile {
	kind: 'embedded-file';
	fileName?: string;
	sourcePath?: string;
	extension?: string;
	data?: Uint8Array;
	/** The bytes were left out for exceeding the asset limits. */
	tooLarge?: boolean;
	tags?: Tag[];
}

export interface InkStroke {
	points: { x: number, y: number }[];
	color: string;
	width: number;
	opacity: number;
	recognizedText?: string;
}

export interface Ink {
	kind: 'ink';
	strokes: InkStroke[];
	recognizedText?: string;
}

export type Element = Paragraph | Outline | Table | Image | EmbeddedFile | Ink;

export interface Page {
	/** Stable source identity used for repeat imports. */
	id: string;
	title: string;
	level: number;
	createdUtc?: Date;
	lastModifiedUtc?: Date;
	isConflictPage: boolean;
	isDeleted: boolean;
	/** Ids that OneNote links (`page-id=…`) name this page by: the current one and any it had before. */
	linkIds?: string[];
	/** The page's freely placed outlines, images and files, in reading order. */
	blocks: Element[];
}

export interface Section {
	name: string;
	colorArgb?: number;
	pages: Page[];
}
