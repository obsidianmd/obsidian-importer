import type { MathObject, TextRun } from './content';

/**
 * OneNote writes a built-up equation into the text with three markers: one opens a
 * part such as a fraction, one separates its arguments and one closes it. What the
 * part is comes from the run the opening marker is in.
 *
 *     H₂O  →  START "H" SEPARATOR "2" END "O", the START run being a subscript
 */
const START = '\uFDD0';
const SEPARATOR = '\uFDEE';
const END = '\uFDEF';
const MARKERS = /[\uFDD0\uFDEE\uFDEF]/;

/** The values of OBJECTTYPE in Microsoft's Text Object Model that are converted. */
const MathType = {
	accent: 10,
	boxedFormula: 12,
	brackets: 13,
	fraction: 16,
	functionApply: 17,
	lowerLimit: 19,
	nary: 21,
	overbar: 23,
	radical: 25,
	slashedFraction: 26,
	subscript: 29,
	subSup: 30,
	superscript: 31,
	underbar: 32,
	upperLimit: 33,
} as const;

const LIMITS_UNDER_OVER = 1;

const ACCENTS: Record<number, string> = {
	0x0300: '\\grave',
	0x0301: '\\acute',
	0x0302: '\\hat',
	0x0303: '\\tilde',
	0x0304: '\\bar',
	0x0305: '\\overline',
	0x0306: '\\breve',
	0x0307: '\\dot',
	0x0308: '\\ddot',
	0x030C: '\\check',
	0x20D6: '\\overleftarrow',
	0x20D7: '\\vec',
};

const OPERATORS: Record<number, string> = {
	0x220F: '\\prod',
	0x2210: '\\coprod',
	0x2211: '\\sum',
	0x222B: '\\int',
	0x222C: '\\iint',
	0x222D: '\\iiint',
	0x222E: '\\oint',
	0x22C0: '\\bigwedge',
	0x22C1: '\\bigvee',
	0x22C2: '\\bigcap',
	0x22C3: '\\bigcup',
};

const DELIMITERS: Record<string, string> = {
	'{': '\\{',
	'}': '\\}',
	'|': '\\vert',
	'‖': '\\Vert',
	'⟨': '\\langle',
	'〈': '\\langle',
	'⟩': '\\rangle',
	'〉': '\\rangle',
	'⌊': '\\lfloor',
	'⌋': '\\rfloor',
	'⌈': '\\lceil',
	'⌉': '\\rceil',
};

const FUNCTIONS = new Set([
	'arccos', 'arcsin', 'arctan', 'arg', 'cos', 'cosh', 'cot', 'coth', 'csc', 'deg', 'det', 'dim', 'exp', 'gcd', 'hom',
	'inf', 'ker', 'lg', 'lim', 'ln', 'log', 'max', 'min', 'sec', 'sin', 'sinh', 'sup', 'tan', 'tanh',
]);

// A bare "|" would end a table cell, so it is always written as a command.
const SPECIAL: Record<string, string> = {
	'\\': '\\backslash ',
	'{': '\\{',
	'}': '\\}',
	'%': '\\%',
	'#': '\\#',
	'&': '\\&',
	'$': '\\$',
	'_': '\\_',
	'^': '\\text{^}',
	'|': '\\vert ',
};

interface Cursor {
	characters: { text: string, object?: MathObject }[];
	at: number;
}

/**
 * Joins the runs of each built-up equation into one run that carries its LaTeX.
 * Equations without markers are plain text and are left as they are.
 */
export function foldEquations(runs: TextRun[], plainToLatex: (text: string) => string): TextRun[] {
	if (!runs.some(run => MARKERS.test(run.text))) return runs;

	const folded: TextRun[] = [];
	let index = 0;
	while (index < runs.length) {
		const start = index;
		let depth = 0;
		while (index < runs.length && (depth > 0 || runs[index].math || MARKERS.test(runs[index].text))) {
			for (const character of runs[index].text) {
				if (character === START) depth++;
				else if (character === END) depth--;
			}
			index++;
		}

		const equation = runs.slice(start, index);
		if (equation.length === 0) folded.push(runs[index++]);
		else if (equation.some(run => MARKERS.test(run.text))) folded.push(...foldEquation(equation, plainToLatex));
		else folded.push(...equation);
	}
	return folded;
}

function foldEquation(runs: TextRun[], plainToLatex: (text: string) => string): TextRun[] {
	const text = runs.map(run => run.text).join('');
	const cursor: Cursor = {
		characters: runs.flatMap(run => [...run.text].map(character => ({ text: character, object: run.mathObject }))),
		at: 0,
	};

	let latex = '';
	while (cursor.at < cursor.characters.length) {
		latex += readArgument(cursor, plainToLatex);
		cursor.at++; // A marker that closes nothing.
	}
	latex = latex.replace(/^(?:\\ |\s)+/, '').replace(/(?:\\ |\s)+$/, '');

	// Spaces around an equation belong to the sentence: "$" must touch the formula.
	const result: TextRun[] = [];
	if (/^\s/.test(text)) result.push({ text: ' ' });
	if (latex !== '') result.push({ text: latex, math: true, latex: true });
	if (/\s$/.test(text)) result.push({ text: ' ' });
	return result;
}

/** Reads up to the separator or end marker that closes the argument, and stops on it. */
function readArgument(cursor: Cursor, plainToLatex: (text: string) => string): string {
	let latex = '';
	let plain = '';
	const flush = () => {
		// Two commands in a row need the space that keeps "\alpha" and "x" apart.
		latex = append(latex, textToLatex(plain, plainToLatex));
		plain = '';
	};

	for (; cursor.at < cursor.characters.length; cursor.at++) {
		const { text, object } = cursor.characters[cursor.at];
		if (text === SEPARATOR || text === END) break;
		if (text !== START) {
			plain += text;
			continue;
		}

		flush();
		const parts: string[] = [];
		do {
			cursor.at++;
			parts.push(readArgument(cursor, plainToLatex));
		} while (cursor.characters[cursor.at]?.text === SEPARATOR);
		latex = append(latex, objectToLatex(object, parts));
	}
	flush();
	return latex;
}

function append(left: string, right: string): string {
	return /\\[A-Za-z]+$/.test(left) && /^[A-Za-z]/.test(right) ? `${left} ${right}` : left + right;
}

function textToLatex(text: string, plainToLatex: (text: string) => string): string {
	// LaTeX ignores spaces, so the ones between words have to be commands.
	const escaped = text.replace(/[\\{}%#&$_^|]/g, character => SPECIAL[character]);
	const spaceBefore = /^\s/.test(text) ? '\\ ' : '';
	const spaceAfter = /\S\s+$/.test(text) ? '\\ ' : '';
	return spaceBefore + plainToLatex(escaped).replace(/(?<!\\[a-z]+)\s+/g, '\\ ') + spaceAfter;
}

/** What a script attaches to: a single letter stands alone, anything longer is grouped. */
function group(latex: string): string {
	return [...latex].length === 1 ? latex : `{${latex}}`;
}

function objectToLatex(object: MathObject | undefined, parts: string[]): string {
	const [first = '', second = '', third = ''] = parts;

	switch (object?.type) {
		case MathType.accent:
			return `${ACCENTS[object.character ?? 0x0302] ?? '\\hat'}{${first}}`;
		case MathType.boxedFormula:
			return `\\boxed{${first}}`;
		case MathType.brackets:
			return `\\left${delimiter(object.character)}${first}\\right${delimiter(object.closing)}`.replace(/^(\\left\\[A-Za-z]+)(?=[A-Za-z])/, '$1 ');
		case MathType.fraction:
			return `\\frac{${first}}{${second}}`;
		case MathType.functionApply:
			return append(FUNCTIONS.has(first) ? `\\${first}` : /^[A-Za-z]{2,}$/.test(first) ? `\\operatorname{${first}}` : first, second);
		case MathType.lowerLimit:
			return `\\underset{${second}}{${first}}`;
		case MathType.upperLimit:
			return `\\overset{${second}}{${first}}`;
		case MathType.nary: {
			const operator = OPERATORS[object.character ?? 0x222B] ?? String.fromCharCode(object.character!);
			const limits = object.align === LIMITS_UNDER_OVER && operator.startsWith('\\') ? '\\limits' : '';
			const lower = first === '' ? '' : `_{${first}}`;
			const upper = second === '' ? '' : `^{${second}}`;
			return append(operator + (lower || upper ? limits : '') + lower + upper, third);
		}
		case MathType.overbar:
			return `\\overline{${first}}`;
		case MathType.underbar:
			return `\\underline{${first}}`;
		case MathType.radical:
			return first === '' ? `\\sqrt{${second}}` : `\\sqrt[${first}]{${second}}`;
		case MathType.slashedFraction:
			return `{${first}}/{${second}}`;
		case MathType.subscript:
			return `${group(first)}_{${second}}`;
		case MathType.subSup:
			return `${group(first)}_{${second}}^{${third}}`;
		case MathType.superscript:
			return `${group(first)}^{${second}}`;
		default:
			// Keep the text of a part that has no conversion yet.
			return parts.map(part => `{${part}}`).join('\\ ');
	}
}

function delimiter(code: number | undefined): string {
	if (!code || code === 0x20) return '.';
	const character = String.fromCharCode(code);
	return DELIMITERS[character] ?? character;
}
