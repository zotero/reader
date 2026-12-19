import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

const source = readFileSync(new URL('../../pdfjs/compatibility.js', import.meta.url), 'utf8');
const buildSource = readFileSync(new URL('../../pdfjs/build', import.meta.url), 'utf8');

// AbortSignal, AbortController, Response and Blob aren't JavaScript built-ins, so a bare vm context doesn't have them
function createBareContext() {
	let ContextURL = class extends URL {};
	let ContextAbortSignal = class extends AbortSignal {};
	let ContextResponse = class extends Response {};
	let ContextBlob = class extends Blob {};
	return vm.createContext({
		URL: ContextURL,
		AbortSignal: ContextAbortSignal,
		AbortController,
		Response: ContextResponse,
		Blob: ContextBlob
	});
}

function createContext() {
	let context = createBareContext();
	vm.runInContext(`
		URL.parse = undefined;
		Promise.try = undefined;
		Promise.withResolvers = undefined;
		AbortSignal.any = undefined;
		ArrayBuffer.prototype.transfer = undefined;
		ArrayBuffer.prototype.transferToFixedLength = undefined;
			Response.prototype.bytes = undefined;
			Blob.prototype.bytes = undefined;
		Math.sumPrecise = undefined;
		Uint8Array.prototype.toHex = undefined;
	`, context);
	vm.runInContext(source, context);
	return context;
}

test('mobile PDF.js compatibility methods match the APIs used by the current viewer', async () => {
	let context = createContext();
	let { promise, resolve } = vm.runInContext(`Promise.withResolvers()`, context);
	resolve(7);
	assert.equal(await promise, 7);
	let rejected = vm.runInContext(`Promise.withResolvers()`, context);
	rejected.reject(new Error('failure'));
	await assert.rejects(rejected.promise, /failure/);
	let controller = new AbortController();
	context.signals = [controller.signal];
	let combined = vm.runInContext(`AbortSignal.any(signals)`, context);
	assert.equal(combined.aborted, false);
	controller.abort('reason');
	assert.equal(combined.aborted, true);
	assert.equal(combined.reason, 'reason');
	let aborted = new AbortController();
	aborted.abort('early');
	context.signals = [new AbortController().signal, aborted.signal];
	assert.equal(vm.runInContext(`AbortSignal.any(signals)`, context).reason, 'early');
	assert.equal(vm.runInContext(`new Uint8Array([1, 2, 3]).buffer.transfer().byteLength`, context), 3);
	assert.equal(vm.runInContext(`Array.from(new Uint8Array(new Uint8Array([1, 2, 3]).buffer.transfer(5)))`, context).join(), '1,2,3,0,0');
	assert.equal(vm.runInContext(`Array.from(new Uint8Array(new Uint8Array([1, 2, 3]).buffer.transferToFixedLength(2)))`, context).join(), '1,2');
	let responseBytes = await vm.runInContext(`new Response(new Uint8Array([1, 2, 3])).bytes()`, context);
	assert.equal(Array.from(responseBytes).join(), '1,2,3');
	assert.equal(responseBytes.constructor.name, 'Uint8Array');
	let blobBytes = await vm.runInContext(`new Blob([new Uint8Array([4, 5])]).bytes()`, context);
	assert.equal(Array.from(blobBytes).join(), '4,5');
	assert.equal(vm.runInContext(`URL.parse('https://example.com/a').href`, context), 'https://example.com/a');
	assert.equal(vm.runInContext(`URL.parse('not a URL')`, context), null);
	assert.equal(await vm.runInContext(`Promise.try((a, b) => a + b, 2, 3)`, context), 5);
	await assert.rejects(vm.runInContext(`Promise.try(() => { throw new Error('failure'); })`, context), /failure/);
	assert.equal(vm.runInContext(`Math.sumPrecise([0.1, 0.2, 0.3])`, context), 0.6000000000000001);
	assert.equal(vm.runInContext(`new Uint8Array([0, 15, 16, 255]).toHex()`, context), '000f10ff');
});

test('mobile PDF.js compatibility does not replace WebView implementations that already exist', () => {
	let context = createBareContext();
	vm.runInContext(`
		URL.parse = () => 'native-url';
		Promise.try = () => 'native-promise';
		Promise.withResolvers = () => 'native-resolvers';
		AbortSignal.any = () => 'native-signal';
		ArrayBuffer.prototype.transfer = () => 'native-transfer';
		ArrayBuffer.prototype.transferToFixedLength = () => 'native-fixed';
			Response.prototype.bytes = () => 'native-response-bytes';
			Blob.prototype.bytes = () => 'native-blob-bytes';
		Math.sumPrecise = () => 'native-math';
		Uint8Array.prototype.toHex = () => 'native-hex';
	`, context);
	vm.runInContext(source, context);
	assert.equal(vm.runInContext(`URL.parse()`, context), 'native-url');
	assert.equal(vm.runInContext(`Promise.try()`, context), 'native-promise');
	assert.equal(vm.runInContext(`Promise.withResolvers()`, context), 'native-resolvers');
	assert.equal(vm.runInContext(`AbortSignal.any()`, context), 'native-signal');
	assert.equal(vm.runInContext(`new ArrayBuffer(1).transfer()`, context), 'native-transfer');
	assert.equal(vm.runInContext(`new ArrayBuffer(1).transferToFixedLength()`, context), 'native-fixed');
	assert.equal(vm.runInContext(`new Response().bytes()`, context), 'native-response-bytes');
	assert.equal(vm.runInContext(`new Blob().bytes()`, context), 'native-blob-bytes');
	assert.equal(vm.runInContext(`Math.sumPrecise()`, context), 'native-math');
	assert.equal(vm.runInContext(`new Uint8Array().toHex()`, context), 'native-hex');
});

test('mobile PDF.js builds prepend compatibility code to every executable viewer bundle', () => {
	let functionStart = buildSource.indexOf('add_generic_compatibility()');
	let mobileBuildStart = buildSource.indexOf('if [[ $PDFJS_CONFIG = "mobile"');
	assert.notEqual(functionStart, -1);
	assert.notEqual(mobileBuildStart, -1);
	let compatibilityFunction = buildSource.slice(functionStart, mobileBuildStart);
	for (let output of [
		'$BUILD_DIR/build/pdf.mjs',
		'$BUILD_DIR/build/pdf.worker.mjs',
		'$BUILD_DIR/web/viewer.mjs',
	]) {
		assert.equal(compatibilityFunction.includes(output), true, output);
	}
	let mobileBuild = buildSource.slice(mobileBuildStart);
	assert.match(mobileBuild, /add_generic_compatibility/);
});
