// PDF.js generic builds target browsers newer than some supported Android WebViews.
(() => {
function defineMethod(object, name, method) {
	if (typeof object[name] !== 'function') {
		Object.defineProperty(object, name, {
			configurable: true,
			writable: true,
			value: method
		});
	}
}

defineMethod(URL, 'parse', function parseURL(url, base) {
	try {
		return new URL(url, base);
	}
	catch (e) {
		return null;
	}
});

defineMethod(Promise, 'try', function promiseTry(callback, ...args) {
	return new this(resolve => resolve(callback(...args)));
});

// Chromium 119
defineMethod(Promise, 'withResolvers', function withResolvers() {
	let resolve, reject;
	let promise = new this((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
});

// Chromium 116
defineMethod(AbortSignal, 'any', function any(signals) {
	let controller = new AbortController();
	for (let signal of signals) {
		if (signal.aborted) {
			controller.abort(signal.reason);
			return controller.signal;
		}
	}
	for (let signal of signals) {
		signal.addEventListener('abort', () => controller.abort(signal.reason), { once: true });
	}
	return controller.signal;
});

// Chromium 114. Unlike the native methods, these copy the buffer instead of detaching the original
function copyArrayBuffer(buffer, newLength) {
	let length = newLength === undefined ? buffer.byteLength : newLength;
	let result = new ArrayBuffer(length);
	new Uint8Array(result).set(new Uint8Array(buffer, 0, Math.min(length, buffer.byteLength)));
	return result;
}

defineMethod(ArrayBuffer.prototype, 'transfer', function transfer(newLength) {
	return copyArrayBuffer(this, newLength);
});

defineMethod(ArrayBuffer.prototype, 'transferToFixedLength', function transferToFixedLength(newLength) {
	return copyArrayBuffer(this, newLength);
});

// Chromium 132
defineMethod(Response.prototype, 'bytes', async function bytes() {
	return new Uint8Array(await this.arrayBuffer());
});

defineMethod(Blob.prototype, 'bytes', async function bytes() {
	return new Uint8Array(await this.arrayBuffer());
});

defineMethod(Math, 'sumPrecise',function sumPrecise(numbers) {
	return numbers.reduce((sum, value) => sum + value, 0);
});

defineMethod(Uint8Array.prototype, 'toHex', function toHex() {
	let result = '';
	for (let value of this) {
		result += value.toString(16).padStart(2, '0');
	}
	return result;
});
})();
