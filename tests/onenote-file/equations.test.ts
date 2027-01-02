import { test } from 'node:test';
import assert from 'node:assert/strict';

import type { MathObject, TextRun } from '../../src/formats/onenote-file/semantic/content';
import { foldEquations } from '../../src/formats/onenote-file/semantic/equations';

const START = '\uFDD0';
const SEPARATOR = '\uFDEE';
const END = '\uFDEF';

const text = (value: string): TextRun[] => [{ text: value, math: true }];

/** An equation part as OneNote stores it: the markers are in runs that name the part. */
function part(object: MathObject, ...args: TextRun[][]): TextRun[] {
	const marker = (character: string): TextRun => ({ text: character, math: true, mathObject: object });
	return [marker(START), ...args.flatMap((arg, index) => index === 0 ? arg : [marker(SEPARATOR), ...arg]), marker(END)];
}

const latex = (...runs: TextRun[][]) => foldEquations(runs.flat(), value => value.normalize('NFKC')).map(run => run.text).join('');

test('scripts', () => {
	assert.equal(latex(part({ type: 29 }, text('H'), text('2')), text('O')), 'H_{2}O');
	assert.equal(latex(part({ type: 31 }, text('m'), text('−3'))), 'm^{−3}');
	assert.equal(latex(part({ type: 30 }, text('O'), text('3'), text('2−'))), 'O_{3}^{2−}');
	assert.equal(latex(part({ type: 31 }, text('cm'), text('2'))), '{cm}^{2}');
});

test('nested parts keep their arguments apart', () => {
	const kT = [...part({ type: 29 }, text('k'), text('B')), ...text('T')];
	assert.equal(latex(text('μ='), part({ type: 16 }, text('eD'), kT)), 'μ=\\frac{eD}{k_{B}T}');
});

test('brackets, roots and accents', () => {
	assert.equal(latex(part({ type: 13, character: 0x28, closing: 0x29 }, text('E'))), '\\left(E\\right)');
	assert.equal(latex(part({ type: 13, character: 0x7b }, text('x'))), '\\left\\{x\\right.');
	assert.equal(latex(part({ type: 13, character: 0x7c, closing: 0x7c }, text('x'))), '\\left\\vert x\\right\\vert');
	assert.equal(latex(part({ type: 25 }, [], text('2'))), '\\sqrt{2}');
	assert.equal(latex(part({ type: 25 }, text('3'), text('x'))), '\\sqrt[3]{x}');
	assert.equal(latex(part({ type: 10, character: 0x20d7 }, text('F'))), '\\vec{F}');
});

test('sums keep their limits', () => {
	const sum = { type: 21, character: 0x2211, align: 1 };
	assert.equal(latex(part(sum, text('i=1'), text('N'), text('x'))), '\\sum\\limits_{i=1}^{N}x');
	assert.equal(latex(part(sum, text('i'), [], text('x'))), '\\sum\\limits_{i}x');
});

test('known functions become commands', () => {
	assert.equal(latex(part({ type: 17 }, text('exp'), text('x'))), '\\exp x');
	assert.equal(latex(part({ type: 17 }, text('erf'), text('x'))), '\\operatorname{erf}x');
});

test('an unknown part keeps its text', () => {
	assert.equal(latex(part({ type: 20 }, text('a'), text('b'))), '{a}\\ {b}');
});

test('text around an equation is left alone', () => {
	const runs = [{ text: 'where ', bold: true }, ...part({ type: 29 }, text('x'), text('1')), { text: ' is odd' }];
	assert.deepEqual(foldEquations(runs, value => value), [
		{ text: 'where ', bold: true },
		{ text: 'x_{1}', math: true, latex: true },
		{ text: ' is odd' },
	]);
});

test('a stray marker loses no text', () => {
	assert.equal(latex(text(`a${END}b`)), 'ab');
	assert.equal(latex(text(`a${START}b`)), 'a{b}');
});
