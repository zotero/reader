import assert from 'node:assert/strict';
import test from 'node:test';

import { getWordSelectionRanges } from '../../src/pdf/selection.js';

// Keep the fragments on opposite sides of the page, as in a wrapped line.
function makePage(lines) {
	let chars = [];
	for (let [row, words] of lines.entries()) {
		let x = 0;
		let y = 30 - row * 10;
		for (let word of words) {
			for (let c of word) {
				let rect = [x, y, x + 1, y + 5];
				chars.push({ c, rect, inlineRect: rect, rotation: 0 });
				x++;
			}
			chars.at(-1).wordBreakAfter = true;
			x++;
		}
		chars.at(-1).lineBreakAfter = true;
	}
	return { chars, viewBox: [0, 0, 60, 40] };
}

function select(page, first, last = first) {
	let position = index => {
		let [x, y] = page.chars[index].rect;
		return { pageIndex: 0, rects: [[x + 0.5, y + 2, x + 0.5, y + 2]] };
	};
	return getWordSelectionRanges([page], position(first), position(last))[0];
}

test('selects both fragments of a hyphenated word from either line', () => {
	let page = makePage([['first', 'tool-'], ['augmented', 'agents']]);
	page.chars[9].ignorable = true;
	for (let index of [6, 9, 11]) {
		let range = select(page, index);
		assert.deepEqual([range.anchorOffset, range.headOffset], [5, 19]);
		assert.equal(range.position.rects.length, 2);
	}
	assert.equal(select(page, 2).text, 'first');
	assert.equal(select(page, 21).text, 'agents');
	let backwards = select(page, 21, 11);
	assert.deepEqual([backwards.anchorOffset, backwards.headOffset], [25, 5]);
});

test('can hit a continuation that ends at the last character on a page', () => {
	let page = makePage([['before', 'in-'], ['sight']]);
	page.chars[8].ignorable = true;
	delete page.chars.at(-1).wordBreakAfter;
	assert.equal(select(page, 10).text, 'insight');
	assert.equal(select(page, 3).text, 'before');
});

test('keeps unrelated words separate at line breaks', () => {
	for (let { left, right, hyphen = {} } of [
		{ left: ['one'], right: 'two' },
		{ left: ['one—'], right: 'two' },
		{ left: ['one', '-'], right: 'two', hyphen: { ignorable: true } },
		{ left: ['one-'], right: ',', hyphen: { ignorable: true } },
		{ left: ['one-'], right: 'two', hyphen: { ignorable: true, paragraphBreakAfter: true } },
		{ left: ['one-'], right: 'two', hyphen: { ignorable: true, flowClass: 'auxiliary' } },
	]) {
		let page = makePage([left, [right]]);
		let end = left.join('').length;
		Object.assign(page.chars[end - 1], hyphen);
		assert.equal(select(page, end - 1).headOffset, end);
		assert.equal(select(page, end).anchorOffset, end);
	}
});
