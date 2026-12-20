import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';

// utilities.js inspects the browser globals when it loads
// eslint-disable-next-line no-undef
globalThis.window ??= {};
let { waitForProgrammaticScroll } = await import('../../src/common/lib/utilities.js');

function start(win = { onscrollend: null }) {
	let target = new EventTarget();
	target.defaultView = Object.assign(new EventTarget(), win);
	let result = { done: false };
	waitForProgrammaticScroll(target, { startTimeout: 60, quietTime: 30 })
		.then(() => result.done = true);
	return { target, win: target.defaultView, result };
}

test('a scroll that has started is waited for until scrollend', async () => {
	let { target, result } = start();
	target.dispatchEvent(new Event('scroll'));
	// Longer than either timeout, like a stalled main thread
	await sleep(120);
	assert.equal(result.done, false);
	target.dispatchEvent(new Event('scrollend'));
	await sleep(0);
	assert.equal(result.done, true);
});

test('user input ends the wait at once', async () => {
	for (let type of ['wheel', 'touchstart', 'pointerdown', 'keydown']) {
		let { win, result } = start();
		win.dispatchEvent(new Event(type));
		await sleep(0);
		assert.equal(result.done, true, type);
	}
});

test('the wait ends if nothing scrolls', async () => {
	let { result } = start();
	await sleep(120);
	assert.equal(result.done, true);
});

test('without scrollend support, a quiet period ends the wait', async () => {
	let { target, result } = start({});
	target.dispatchEvent(new Event('scroll'));
	await sleep(90);
	assert.equal(result.done, true);
});
