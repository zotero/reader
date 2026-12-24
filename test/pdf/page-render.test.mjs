/* global globalThis */

import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';

globalThis.window ??= {};
const hooks = registerHooks({
	resolve(specifier, context, next) {
		const stubs = {
			'common/view': 'export default {};',
			'common/sdt/position-mapper': 'export let getBlockNodeByRef = () => null;',
			'common/lib/history': 'export class History {}',
			'common/read-aloud/jump-button': 'export class ReadAloudJumpButton {}',
			'dom/common/lib/selector': 'export let isSelector = () => false;',
		};
		let stub = specifier.startsWith('!!raw-loader!') ? 'export default "";'
			: Object.entries(stubs).find(([suffix]) => specifier.endsWith(suffix))?.[1];
		return stub ? next('data:text/javascript,' + encodeURIComponent(stub), context) : next(specifier, context);
	},
});
const { default: PDFView } = await import('../../src/pdf/pdf-view.js');
const { default: Page } = await import('../../src/pdf/page.js');
hooks.deregister();

function fixture(t) {
	let calls = [];
	t.mock.method(Page.prototype, 'render', function render() {
		calls.push(this.pageIndex);
	});
	let data = Promise.withResolvers();
	let view = Object.assign(Object.create(PDFView.prototype), {
		_pages: [],
		_init2: null,
		_selectedAnnotationIDs: [],
		_trimPageBuffer() {},
		_documentData: { registerPage() {}, ensurePage: () => data.promise },
	});
	for (let id of [1, 2, 4, 5]) {
		view._pages.push(new Page(view, { id }));
	}
	let event = { pageNumber: 3, source: { id: 3, canvas: {}, pdfPage: {} } };
	return { view, calls, event, data };
}

test('attaching a page and resolving its data skip unrelated cached overlays', async (t) => {
	let { view, calls, event, data } = fixture(t);
	let pending = view._handlePageRendered(event);
	let initial = calls.slice();
	data.resolve({ chars: [] });
	await pending;
	assert.deepEqual(initial, [2]);
	assert.deepEqual(calls, [2, 2]);
});

test('refresh the preceding page for a selected range spanning a page break', async (t) => {
	let { view, calls, event, data } = fixture(t);
	view._selectedAnnotationIDs = ['highlight'];
	let pending = view._handlePageRendered(event);
	calls.length = 0;
	data.resolve({ chars: [] });
	await pending;
	assert.deepEqual(calls, [1, 2]);
});

test('a preview only renders its new page', async (t) => {
	let { view, calls, event } = fixture(t);
	view._preview = true;
	await view._handlePageRendered(event);
	assert.deepEqual(calls, [2]);
});
