import assert from 'node:assert/strict';
import test from 'node:test';
import { composeLegacyLinks } from '../../src/pdf/legacy-links.mjs';
import { PDFDocumentData } from '../../src/pdf/pdf-document-data.mjs';

const position = { pageIndex: 0, rects: [[5, 5, 10, 10]] };
const native = {
	type: 'internal-link', source: 'annotation', position,
	destinationPosition: { pageIndex: 1, rects: [[0, 50, 0, 50]] },
};
const citation = {
	type: 'citation', position, references: [{ position: native.destinationPosition }],
};
const record = { charCount: 1, overlays: [citation] };
const page = { view: [0, 0, 100, 100], getAnnotations: async () => [{ rect: position.rects[0], dest: 'link' }] };

test('authored destinations win, external links survive and failed scans leave page links intact', () => {
	let matched = { ...native, source: 'matched', destinationPosition: position };
	let external = { type: 'external-link', position, url: 'https://example.com' };
	let parsed = { ...external, source: 'parsed' };
	let basic = { chars: [{}], overlays: [native], parsedLinks: [parsed] };
	assert.deepEqual(composeLegacyLinks(basic, { ...record, overlays: [matched] }), [native]);
	assert.deepEqual(composeLegacyLinks(basic), [native]);
	assert.deepEqual(composeLegacyLinks(basic, { ...record, charCount: 2 }), [native]);
	assert.deepEqual(composeLegacyLinks({ ...basic, overlays: [external] }, record),
		[citation, external]);
	assert.deepEqual(composeLegacyLinks({ ...basic, overlays: [] }), [parsed]);
	assert.deepEqual(basic.overlays, [native]);
});

test('citation-only processing after page 50 preserves unrelated native and parsed links', () => {
	let late = { pageIndex: 50, rects: [[10, 20, 25, 30]] };
	let embedded = { ...native, position: late };
	let parsed = { type: 'external-link', position: { pageIndex: 50, rects: [[40, 50, 80, 60]] } };
	let other = { ...native, position: { pageIndex: 50, rects: [[10, 70, 20, 80]] } };
	let result = composeLegacyLinks({ chars: [{}], overlays: [embedded, other], parsedLinks: [parsed] },
		{ ...record, overlays: [{ ...citation, position: late }] });
	assert.deepEqual(result.map(o => o.type), ['citation', 'internal-link', 'external-link']);
	assert.equal(result[1], other);
});

function pane(linkScan, pdf, primary, active, onMetadata) {
	let data = new PDFDocumentData({
		linkScan, primary, onMetadata, isInteractionActive: active,
		resolveDestination: async () => native.destinationPosition,
	});
	data.setDocument(pdf, { loadPageLabels: false });
	data.registerPage(0, page);
	return data;
}

test('one scan serves both panes, waits for active interactions, and survives page release', async (t) => {
	let scans = 0;
	let active = false;
	let linkScan = Promise.withResolvers();
	let scan = Promise.withResolvers();
	let pdf = {
		numPages: 2, getPageLabels: async () => null,
		getLegacyLinks() { scans++; return scan.promise; },
		getPageDataWithLinks: async ({ pageIndex }) => {
			assert.equal(pageIndex, 0);
			return { chars: [{}], parsedLinks: [] };
		},
	};
	let first = pane(linkScan, pdf, true, () => active);
	let split = pane(linkScan, pdf, false);
	await Promise.all([first.ensurePage(0, page), split.ensurePage(0, page)]);
	await new Promise(resolve => setImmediate(resolve));
	t.after(() => first.destroy());
	active = true;
	scan.resolve({ 0: record });
	await linkScan.promise;
	assert.equal(scans, 1);
	assert.equal(first.pages[0].overlays[0].type, 'internal-link');
	assert.equal(split.pages[0].overlays[0].type, 'citation');
	active = false;
	await new Promise(resolve => setTimeout(resolve, 40));
	assert.equal(first.pages[0].overlays[0].type, 'citation');
	split.releasePage(0);
	await split.ensurePage(0, page);
	assert.equal(split.pages[0].overlays[0].type, 'citation');
	let late = pane(linkScan, pdf, false);
	await late.ensurePage(0, page);
	assert.equal(late.pages[0].overlays[0].type, 'citation');
	assert.equal(scans, 1);
});

test('late annotations cannot restore a suppressed target or update a destroyed pane', async () => {
	let annotations = Promise.withResolvers();
	let linkScan = Promise.withResolvers();
	let pdf = {
		numPages: 2, getPageLabels: async () => null, getLegacyLinks: async () => ({ 0: record }),
		getPageDataWithLinks: async () => ({ chars: [{}], parsedLinks: [] }),
	};
	let first = pane(linkScan, pdf, true);
	let split = pane(linkScan, pdf, false);
	await linkScan.promise;
	let delayed = { ...page, getAnnotations: () => annotations.promise };
	await Promise.all([first.ensurePage(0, delayed), split.ensurePage(0, delayed)]);
	let original = split.pages[0];
	split.destroy();
	annotations.resolve(await page.getAnnotations());
	await new Promise(resolve => setImmediate(resolve));
	assert.equal(split.pages[0], original);
	assert.deepEqual(first.pages[0].overlays.map(o => o.type), ['citation']);
});

test('late citation data leaves SDT flow, labels and bookmarks in charge', async () => {
	let scan = Promise.withResolvers();
	let linkScan = Promise.withResolvers();
	let metadata = [];
	let pdf = {
		numPages: 2,
		getLegacyLinks: () => scan.promise,
		getPageDataWithLinks: async () => ({ chars: [{ c: 'A' }], parsedLinks: [] }),
	};
	let data = pane(linkScan, pdf, true, undefined, changes => metadata.push(changes));
	await data.ensurePage(0, page);
	let outline = [{ title: 'Introduction', location: { pageIndex: 0 } }];
	data.setSemanticDocument({
		pageCount: 2,
		pageLabels: ['i', '1'],
		outline,
		async projectPage(pageIndex, validation, options) {
			assert.equal(options.textFlowOnly, true);
			return { pageIndex, overlays: [], textFlowRects: {} };
		},
		composePage(page, projected, semanticFlowRevision) {
			return { ...page, chars: [{ c: 'A', flowClass: 'auxiliary' }], semanticFlowRevision };
		},
	});
	await data.ensureSemanticPage(0);
	let revision = data.pages[0].semanticFlowRevision;
	assert.ok(revision);
	scan.resolve({ 0: record });
	await linkScan.promise;
	await new Promise(resolve => setImmediate(resolve));
	assert.deepEqual(metadata, [{ pageLabels: ['i', '1'], outline }]);
	assert.deepEqual(data.pages[0].overlays, [citation]);
	assert.deepEqual(data.pages[0].chars, [{ c: 'A', flowClass: 'auxiliary' }]);
	assert.equal(data.pages[0].semanticFlowRevision, revision);
	assert.equal(data.pages[0].isolatedOffsets, undefined);
});
