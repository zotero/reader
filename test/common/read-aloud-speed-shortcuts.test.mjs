/* global globalThis */

import assert from 'node:assert/strict';
import test from 'node:test';

globalThis.window ??= {};

const { KeyboardManager } = await import('../../src/common/keyboard-manager.js');

function setup({ active = true, speed = 1, contextMenu = false } = {}) {
	let body = {
		nodeName: 'BODY',
		classList: { contains: () => false },
		closest: () => null,
		getAttribute: () => null,
		matches: () => false,
	};
	globalThis.document = { activeElement: body };

	let speeds = [];
	let zoom = [];
	let reader = {
		_type: 'pdf',
		_state: { readAloudState: {}, contextMenu },
		_readAloudManager: {
			active, speed,
			setSpeed(value, persist) {
				speeds.push([value, persist]);
				this.speed = value;
			},
		},
		zoomIn: () => zoom.push('in'),
		zoomOut: () => zoom.push('out'),
	};
	let keyboard = Object.create(KeyboardManager.prototype);
	keyboard._reader = reader;
	function press(key, options = {}) {
		let event = {
			key,
			code: key === '-' ? 'Minus' : 'Equal',
			target: body,
			preventDefault() {
				this.defaultPrevented = true;
			},
			stopPropagation() {
				this.propagationStopped = true;
			},
			...options,
		};
		keyboard._handleKeyDown(event);
		return event;
	}
	return { press, speeds, zoom, body };
}

test('Read Aloud speed shortcuts apply one persisted step', () => {
	let { press, speeds } = setup();
	assert.equal(press('-').defaultPrevented, true);
	assert.equal(press('=').propagationStopped, true);
	assert.equal(press('+', { shiftKey: true }).defaultPrevented, true);
	assert.deepEqual(speeds, [[0.9, true], [1, true], [1.1, true]]);
});

test('Read Aloud speed shortcuts stop at the slider bounds without persisting again', () => {
	let low = setup({ speed: 0.6 });
	low.press('-');
	low.press('-');
	assert.deepEqual(low.speeds, [[0.5, true]]);
	let high = setup({ speed: 2.9 });
	high.press('+');
	high.press('+');
	assert.deepEqual(high.speeds, [[3, true]]);
});

test('Read Aloud speed shortcuts preserve editing, context menus and native key behavior', () => {
	let { press, speeds, zoom, body } = setup();
	for (let options of [
		{ altKey: true },
		{ shiftKey: true },
		{ isComposing: true },
		{ defaultPrevented: true },
		{ repeat: true },
		{ target: { ...body, closest: () => body } },
		{ target: { ...body, isContentEditable: true } },
	]) {
		press('=', options);
	}
	press('=', { ctrlKey: true });
	assert.deepEqual(zoom, ['in']);
	assert.deepEqual(speeds, []);
	let inactive = setup({ active: false });
	inactive.press('=');
	assert.deepEqual(inactive.speeds, []);
	let menu = setup({ contextMenu: true });
	menu.press('=');
	assert.deepEqual(menu.speeds, []);
});
