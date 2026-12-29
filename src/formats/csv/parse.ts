
export interface CSVRow {
	[key: string]: string;
}

export interface ParsedCSV {
	headers: string[];
	rows: CSVRow[];
}

/** Separators Excel and other spreadsheet apps write. The first wins a tie. */
const DELIMITERS = [',', ';', '\t', '|'] as const;
export type Delimiter = typeof DELIMITERS[number];

/**
 * The separator that splits the most of the first records into as many
 * columns as the header, or a comma when none gives two columns. Counting
 * characters instead would let commas in an unquoted header outvote ';'.
 */
function detectDelimiter(content: string): Delimiter {
	// An export is consistent from its first records, so the rest is not read.
	const sample = splitCSVLines(content, DELIMITERS, 100);
	if (sample.length === 0) return ',';
	let best: Delimiter = ',';
	let bestScore = 0;
	for (const delimiter of DELIMITERS) {
		const width = parseCSVLine(sample[0], delimiter).length;
		if (width < 2) continue;
		const score = sample.filter(line => parseCSVLine(line, delimiter).length === width).length;
		if (score > bestScore) {
			best = delimiter;
			bestScore = score;
		}
	}
	return best;
}

/**
 * Splits records at the newlines outside quotes. As in parseCSVLine, a quote
 * opens a quoted field only at the start of one: the inch mark in `5" pipe`
 * is text, and must not carry the record on into the rows below it.
 */
export function splitCSVLines(
	content: string,
	delimiters: readonly Delimiter[] = DELIMITERS,
	limit = Infinity,
): string[] {
	const lines: string[] = [];
	let currentLine = '';
	let inQuotes = false;
	let startOfField = true;

	for (let i = 0; i < content.length && lines.length < limit; i++) {
		const char = content[i];
		const nextChar = content[i + 1];

		if (char === '"') {
			currentLine += char;
			if (inQuotes && nextChar === '"') {
				currentLine += '"';
				i++;
			}
			else {
				inQuotes = !inQuotes && startOfField;
				startOfField = false;
			}
		}
		else if (char === '\n' && !inQuotes) {
			if (currentLine.trim().length > 0) {
				lines.push(currentLine);
			}
			currentLine = '';
			startOfField = true;
		}
		else if (char === '\r' && nextChar === '\n' && !inQuotes) {
			if (currentLine.trim().length > 0) {
				lines.push(currentLine);
			}
			currentLine = '';
			startOfField = true;
			i++;
		}
		else if (char === '\r' && !inQuotes) {
			if (currentLine.trim().length > 0) {
				lines.push(currentLine);
			}
			currentLine = '';
			startOfField = true;
		}
		else {
			currentLine += char;
			if (!inQuotes && char !== ' ') {
				startOfField = (delimiters as readonly string[]).includes(char);
			}
		}
	}

	if (lines.length < limit && currentLine.trim().length > 0) {
		lines.push(currentLine);
	}

	return lines;
}

export function parseCSVLine(line: string, delimiter: Delimiter = ','): string[] {
	const values: string[] = [];
	let currentValue = '';
	let inQuotes = false;
	let startOfField = true;

	for (let i = 0; i < line.length; i++) {
		const char = line[i];
		const nextChar = line[i + 1];

		if (char === '"' && startOfField) {
			inQuotes = true;
			startOfField = false;
		}
		else if (char === '"' && inQuotes) {
			if (nextChar === '"') {
				currentValue += '"';
				i++;
			}
			else {
				inQuotes = false;
			}
		}
		else if (char === delimiter && !inQuotes) {
			values.push(currentValue);
			currentValue = '';
			startOfField = true;
		}
		else {
			if (char !== ' ' || !startOfField || currentValue.length > 0) {
				currentValue += char;
				startOfField = false;
			}
		}
	}

	values.push(currentValue);

	return values.map(v => v.trim());
}

export function parseCSV(content: string, hasHeaderRow: boolean): ParsedCSV {
	const delimiter = detectDelimiter(content);
	const lines = splitCSVLines(content, [delimiter]);
	if (lines.length === 0) {
		return { headers: [], rows: [] };
	}

	let headers: string[];
	let startIndex: number;

	if (hasHeaderRow) {
		headers = parseCSVLine(lines[0], delimiter);
		startIndex = 1;
	}
	else {
		const firstRowValues = parseCSVLine(lines[0], delimiter);
		headers = firstRowValues.map((_, index) => `Column ${index + 1}`);
		startIndex = 0;
	}

	const rows: CSVRow[] = [];

	for (let i = startIndex; i < lines.length; i++) {
		const values = parseCSVLine(lines[i], delimiter);
		if (values.length === 0) continue;

		const row: CSVRow = {};
		for (let j = 0; j < headers.length; j++) {
			row[headers[j]] = values[j] || '';
		}
		rows.push(row);
	}

	return { headers, rows };
}
