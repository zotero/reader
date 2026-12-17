import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';

// Section processors are created only while searching, which these tests replace with stand-ins
let findSource = 'export default class DefaultFindProcessor {}';
const moduleHooks = registerHooks({
	resolve(specifier, context, nextResolve) {
		if (specifier === '../common/lib/find') {
			return nextResolve('data:text/javascript,' + encodeURIComponent(findSource), context);
		}
		return nextResolve(specifier, context);
	},
});
const { EPUBFindProcessor } = await import('../../src/dom/epub/find.ts');
moduleHooks.deregister();

// Stands in for the DefaultFindProcessor of one section
function createSectionProcessor(name, count) {
	let results = Array.from({ length: count }, (_, i) => ({ name: `${name}${i}` }));
	return {
		position: null,
		getResults: () => results,
		getSnippets: () => results.map(result => result.name),
		getAnnotations: () => results.map(result => ({ range: result.name })),
		next() {
			let position = this.position === null ? 0 : this.position + 1;
			if (position >= results.length) {
				return false;
			}
			this.position = position;
			return true;
		},
		get current() {
			return this.position === null ? null : results[this.position];
		},
	};
}

function createFindProcessor(processors) {
	let states = [];
	let find = new EPUBFindProcessor({
		view: {},
		findState: {},
		onSetFindState: state => states.push(state),
	});
	// Sections are searched starting from the visible one, so earlier ones can be missing
	find._processors = processors;
	find._totalResults = processors.reduce((total, processor) => total + (processor?.getResults().length ?? 0), 0);
	return { find, states };
}

describe('EPUBFindProcessor.setPosition', () => {
	it('skips sections that have not been searched yet', async () => {
		let a = createSectionProcessor('a', 2);
		let b = createSectionProcessor('b', 3);
		let { find } = createFindProcessor([undefined, a, b]);

		let result = await find.setPosition(3);

		assert.equal(result.name, 'b1');
		assert.equal(a.position, null);
		assert.equal(b.position, 1);
	});

	it('reports the new position', async () => {
		let a = createSectionProcessor('a', 2);
		let b = createSectionProcessor('b', 3);
		let { find, states } = createFindProcessor([undefined, a, b]);
		find._selectedProcessor = a;
		a.position = 0;

		await find.setPosition(3);

		let state = states.at(-1);
		assert.equal(state.index, 3);
		assert.equal(state.range, 'b1');
		assert.deepEqual(state.snippets, ['a0', 'a1', 'b0', 'b1', 'b2']);
	});

	it('keeps the position when an earlier section finishes searching', async () => {
		let a = createSectionProcessor('a', 2);
		let b = createSectionProcessor('b', 3);
		let { find, states } = createFindProcessor([undefined, a, b]);
		find._selectedProcessor = a;
		a.position = 0;
		await find.setPosition(3);

		find._processors[0] = createSectionProcessor('z', 4);
		find.updateFindState();

		let state = states.at(-1);
		assert.equal(state.index, 7);
		assert.equal(state.snippets[state.index], 'b1');
	});

	it('continues to the next result from the new position', async () => {
		let a = createSectionProcessor('a', 2);
		let b = createSectionProcessor('b', 3);
		let { find, states } = createFindProcessor([a, b]);
		find._selectedProcessor = a;
		a.position = 0;
		await find.setPosition(3);

		let result = await find.next();

		assert.equal(result.name, 'b2');
		assert.equal(states.at(-1).index, 4);
	});

	it('returns null for an index past the last result', async () => {
		let a = createSectionProcessor('a', 2);
		let { find, states } = createFindProcessor([a]);

		let result = await find.setPosition(5);

		assert.equal(result, null);
		assert.equal(states.length, 0);
	});
});
