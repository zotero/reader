/* global globalThis */

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

import { composeLegacyLinks } from '../../src/pdf/legacy-links.mjs';

globalThis.window ??= {};

// Unrelated UI and TypeScript dependencies are not used by these PDFView checks.
const stubs = {
	'common/view': 'export default {};',
	'common/sdt/position-mapper': 'export let getBlockNodeByRef = () => null;',
	'common/lib/history': 'export class History {}',
	'common/read-aloud/jump-button': 'export class ReadAloudJumpButton {}',
	'dom/common/lib/selector': 'export let isSelector = () => false;',
};

registerHooks({
	resolve(specifier, context, next) {
		let stub = Object.entries(stubs).find(([suffix]) => specifier.endsWith(suffix))?.[1];
		if (stub) {
			return next('data:text/javascript,' + encodeURIComponent(stub), context);
		}
		return next(specifier, context);
	},
});
const [{ default: Page }, { default: PDFView }] = await Promise.all([
	import('../../src/pdf/page.js'),
	import('../../src/pdf/pdf-view.js'),
]);

function fixture() {
	let position = { pageIndex: 0, rects: [[20, 40, 60, 50]] };
	let data = { semanticFlowRevision: 1, overlays: [{ type: 'citation', position }] };
	let layer = {
		_pdfPages: [data],
		_hover: position,
		_getPageTextColorRegions: PDFView.prototype._getPageTextColorRegions,
	};
	let requested = [];
	let originalPage = {
		id: 1,
		coloredTextRegions: [],
		setTextColorRegions(regions) {
			requested.push(regions);
		},
	};
	let page = new Page(layer, originalPage);
	page._pushPositionRects = (items, position, style) => items.push({ position, style });
	return { page, layer, data, requested, originalPage };
}

test('prepared citation colors are available synchronously before painting', () => {
	let rect = [20, 40, 60, 50];
	let view = {
		_pdfPages: [{
			semanticFlowRevision: 1,
			overlays: [{ type: 'citation', position: { pageIndex: 0, rects: [rect] } }],
		}],
	};
	assert.deepEqual(PDFView.prototype._getPageTextColorRegions.call(view, { id: 1 }),
		[{ rect, color: '#245e91' }]);
});

test('pending citation data does not start preparation before painting', () => {
	let view = {
		_pdfPages: {},
		_documentData: {
			registerPage: () => assert.fail('Page registration belongs to the post-render path'),
			ensureSemanticPage: () => assert.fail('Painting must not start semantic preparation'),
		},
		_ensureBasicPageData: () => assert.fail('Painting must not start data extraction'),
	};
	assert.equal(PDFView.prototype._getPageTextColorRegions.call(view, { id: 1 }), null);
});

test('preview views and destroyed views do not supply citation colors', () => {
	for (let state of [
		{ _preview: true },
		{ _destroyed: true },
	]) {
		let view = {
			_getPageTextColorRegions: PDFView.prototype._getPageTextColorRegions,
			...state,
		};
		let requested = null;
		let originalPage = { id: 1, setTextColorRegions: regions => requested = regions };
		assert.deepEqual(view._getPageTextColorRegions(originalPage), []);
		new Page(view, originalPage)._updateTextColorRegions();
		assert.deepEqual(requested, [], 'Live pages use the same policy as new draws');
	}
});

test('fallback persists until the entire citation is colored; hover remains', () => {
	let { page, data, requested, originalPage } = fixture();
	page._updateTextColorRegions();
	assert.equal(requested[0].length, 1);
	let items = [];
	page._pushOverlays(items);
	assert.equal(items.length, 1, 'Requested does not mean displayed');
	originalPage.coloredTextRegions = requested[0];
	items = [];
	page._pushOverlays(items);
	assert.equal(items.length, 0);
	page._pushHover(items);
	assert.equal(items.length, 1);

	// The old canvas colors only the first line of the updated citation.
	data.overlays[0].position.rects = [[20, 40, 60, 50], [20, 80, 60, 90]];
	page._updateTextColorRegions();
	items = [];
	page._pushOverlays(items);
	assert.equal(items.length, 1);
});

test('pending semantic data is not treated as an empty set of citations', () => {
	let { page, layer, data, requested } = fixture();
	page._updateTextColorRegions();
	for (let pending of [undefined, { overlays: [] }]) {
		layer._pdfPages[0] = pending;
		page._updateTextColorRegions();
	}
	assert.equal(requested.length, 1);
	layer._pdfPages[0] = { ...data, overlays: [] };
	page._updateTextColorRegions();
	assert.deepEqual(requested[1], []);
});

test('only citations and matched internal links get coloring', () => {
	let { page, data, requested } = fixture();
	let position = { pageIndex: 0, rects: [[80, 40, 100, 50]] };
	data.overlays.push(
		{ type: 'external-link', position },
		{ type: 'internal-link', source: 'annotation', position },
		{ type: 'reference', position },
		{ type: 'internal-link', source: 'matched', position },
	);
	page._updateTextColorRegions();
	assert.equal(requested[0].length, 2);
	assert.equal(requested[0][1].rect, position.rects[0]);
});

test('cross-page citations use only this page’s PDF-space rectangles', () => {
	let { page, data, requested } = fixture();
	data.overlays[0].position = {
		pageIndex: -1, rects: [[20, 40, 60, 50]], nextPageRects: [[10, 140, 80, 150]],
	};
	page._updateTextColorRegions();
	assert.deepEqual(requested[0][0].rect, [10, 140, 80, 150]);
});

// Rounded positions from 10.1103/9gxn-thst, zotero/zotero#6094.
// Page index, PDF link bounds, destination page and point, overlapping record.
const reportedLinks = [
	[0,[278.34,374.34,290.29,386.72],4,[0,459],["citation",[261.09,375.33,292.61,384.09],[[10,4],[11,4],[12,4]]]],
	[0,[278.36,339.97,290.31,352.35],4,[0,413],["citation",[276.02,340.96,295.12,349.71],[[13,4]]]],
	[0,[93.93,328.51,105.88,340.89],4,[0,367],["citation",[91.61,329.5,110.69,338.26],[[14,4]]]],
	[0,[235.06,328.51,247.01,340.89],4,[0,310],["citation",[232.73,329.5,249.33,338.26],[[15,4]]]],
	[0,[153.92,202.49,165.86,214.87],4,[0,229],["citation",[139.15,203.47,168.19,212.23],[[16,4],[17,4]]]],
	[0,[391.32,414.69,403.27,427.07],4,[0,229],["citation",[389,415.68,432.96,424.43],[[17,4],[20,5],[21,5],[22,5]]]],
	[1,[366.23,157.34,378.17,169.72],4,[0,229],["citation",[363.91,158.33,392.94,167.09],[[17,4],[32,5]]]],
	[1,[476.79,294.83,488.74,307.21],5,[0,492],["citation",[462.02,295.05,493.55,305.45],[[28,5],[30,5]]]],
	[3,[352.18,627.08,364.13,639.46],5,[0,810],["citation",[349.86,628.07,366.45,636.82],[[38,5]]]],
	[5,[91.38,604.38,102.33,615.53],5,[0,810],["reference",[50.04,605.37,295.12,647.62],[[23,5]]]],
	[1,[272.28,226.08,293.63,238.46],1,[0,609],null],
	[1,[104.52,157.34,123.11,169.72],1,[0,609],null],
	[2,[117.05,415.68,133.98,426.82],1,[0,609],null],
	[2,[136.58,168.79,154.61,181.18],2,[0,522],null],
	[2,[209.23,88.6,227.82,100.98],2,[0,522],null],
	[2,[200.38,65.68,218.96,78.07],2,[0,522],null],
	[2,[442.04,427.18,460.07,439.56],2,[0,522],null],
	[2,[470.93,329.19,488.96,341.58],2,[0,686],null],
	[2,[506.45,329.19,525.04,341.58],2,[0,686],null],
	[3,[469.76,501.05,491.67,513.43],3,[0,420],null],
	[3,[333.64,54.22,354.99,66.61],3,[0,420],null],
];

test('6094 uses grouped cards, suppresses the bibliography self-link and preserves all 11 figure destinations', () => {
	let counts = { citation: 0, reference: 0, 'internal-link': 0 };
	for (let [pageIndex, rect, destPage, point, overlap] of reportedLinks) {
		let position = { pageIndex, rects: [rect] };
		let destinationPosition = { pageIndex: destPage, rects: [[...point, ...point]] };
		let link = { type: 'internal-link', source: 'annotation', position, destinationPosition };
		let matches = [{ ...link, source: 'matched', destinationPosition: position }];
		if (overlap) {
			let [type, bounds, refs] = overlap;
			matches.push({
				type, position: { pageIndex, rects: [bounds] },
				references: refs.map(([index, pageIndex]) => ({ index, position: { pageIndex } })),
			});
		}
		let overlays = composeLegacyLinks({ chars: [{}], overlays: [link], parsedLinks: [] }, { charCount: 1, overlays: matches });
		assert.equal(overlays.length, 1);
		let kind = overlap?.[0] ?? 'internal-link';
		counts[kind]++;
		let page = { overlays, parsedLinks: [] };
		let view = { _pdfPages: { [pageIndex]: page } };
		let [l, b, r, t] = rect;
		for (let [x, y] of [[l, b], [(l + r) / 2, (b + t) / 2], [r, t]]) {
			let hit = PDFView.prototype._getSelectableOverlay.call(view, { pageIndex, rects: [[x, y, x, y]] });
			if (kind === 'reference' || (kind === 'citation' && (x === l || x === r))) {
				assert.equal(hit, undefined);
			}
			else if (kind === 'citation') {
				assert.deepEqual(hit.references.map(ref => ref.index), overlap[2].map(ref => ref[0]));
				assert.deepEqual(Page.getTextColorRegions(page, pageIndex)[0].rect, overlap[1]);
			}
			else {
				assert.equal(hit, link);
				assert.deepEqual(Page.getTextColorRegions(page, pageIndex), []);
			}
		}
	}
	assert.deepEqual(counts, { citation: 9, reference: 1, 'internal-link': 11 });
});

test('a suppressed link cannot extend a citation into the figure or citation on the next line', () => {
	let position = rect => ({ pageIndex: 2, rects: [rect] });
	let link = (rect, pageIndex) => ({
		type: 'internal-link', source: 'annotation', position: position(rect), destinationPosition: { pageIndex },
	});
	let citation = (rect, pageIndex) => ({
		type: 'citation', position: position(rect), references: [{ position: { pageIndex } }],
	});
	function hit(links, citations, x, y) {
		let overlays = composeLegacyLinks({ chars: [{}], overlays: links }, { charCount: 1, overlays: citations });
		let view = { _pdfPages: { 2: { overlays } } };
		return PDFView.prototype._getSelectableOverlay.call(view, position([x, y, x, y]));
	}

	// #6094, page 3. The native link for reference 23 reaches the figure above.
	let figure = link([136.58, 168.79, 154.61, 181.18], 2);
	let ref = link([148.45, 157.34, 160.39, 169.72], 5);
	let card = citation([146.12, 158.33, 166.03, 167.09], 5);
	assert.equal(hit([figure, ref], [card], 152, 169), figure);
	assert.equal(hit([figure, ref], [card], 152, 164), card);

	// Both citations point to the same page. A link intersects both text boxes.
	let upper = citation([344.49, 618.77, 363.19, 627.5], 12);
	let lower = citation([360.5, 606.77, 380.13, 615.5], 12);
	let year = link([359.51, 608.09, 381.13, 620.09], 12);
	assert.equal(hit([year], [upper, lower], 370.32, 614.09), lower);
	assert.equal(hit([year], [upper, lower], 370.32, 617), undefined);
});

test('overlapping targets use the smallest rectangle, including at a citation edge', () => {
	let link = { type: 'internal-link', position: { pageIndex: 0, rects: [[10, 5, 12, 11]] } };
	let citation = { type: 'citation', position: { pageIndex: 0, rects: [[5, 10, 30, 20]] } };
	let view = { _pdfPages: [{ overlays: [citation, link] }] };
	let hit = y => PDFView.prototype._getSelectableOverlay.call(view, { pageIndex: 0, rects: [[11, y, 11, y]] });
	assert.equal(hit(12), citation);
	assert.equal(hit(10.5), link);
	assert.equal(hit(8), link);
});

test('a delayed preview cannot replace a newer citation or reopen a released page', async () => {
	let position = { pageIndex: 0, rects: [[10, 20, 30, 40]] };
	let link = { type: 'internal-link', position, destinationPosition: position };
	let card = { type: 'citation', position };
	let popups = [];
	let preview;
	let view = Object.assign(Object.create(PDFView.prototype), {
		_options: { linkScan: {} },
		_pdfPages: [{ overlays: [link, card] }],
		_pages: [],
		_overlayRevision: 0,
		_pdfRenderer: { renderPreviewPage: () => (preview = Promise.withResolvers()).promise },
		_documentData: { releasePage: i => delete view._pdfPages[i] },
		getClientRect: rect => rect,
		_onSetOverlayPopup: popup => popups.push(popup?.type),
	});

	let pending = view._openOverlayPopup(link);
	await view._openOverlayPopup(card);
	preview.resolve({ image: 'stale' });
	await pending;
	assert.deepEqual(popups, ['citation']);

	pending = view._openOverlayPopup(link);
	view._handlePageDestroy({ id: 1 });
	preview.resolve({ image: 'stale' });
	await pending;
	assert.deepEqual(popups, ['citation', undefined]);
});

test('new links leave existing focus and previews intact until their own target disappears', () => {
	let position = { pageIndex: 0, rects: [[10, 20, 30, 40]] };
	let link = { type: 'internal-link', position };
	let focus = { type: 'overlay', object: link, pageIndex: 0 };
	let closed = 0;
	let view = Object.assign(Object.create(PDFView.prototype), {
		_options: { linkScan: {} },
		_pdfPages: [{ overlays: [link, { type: 'citation', position: { pageIndex: 0 } }] }],
		_focusedObject: focus,
		_lastFocusedObject: focus,
		_selectedOverlay: link,
		_hover: position,
		_overlayRevision: 0,
		_render() {},
		_onSetOverlayPopup() { closed++; },
	});
	view._handleDocumentPageData(0);
	assert.equal(view._focusedObject, focus);
	assert.equal(view._selectedOverlay, link);
	assert.equal(view._hover, position);
	assert.equal(view._overlayRevision, 0);
	assert.equal(closed, 0);
	view._pdfPages[0].overlays.shift();
	view._handleDocumentPageData(0);
	assert.equal(view._focusedObject, null);
	assert.equal(view._lastFocusedObject, null);
	assert.equal(view._selectedOverlay, null);
	assert.equal(view._hover, null);
	assert.equal(closed, 1);
});
