/* global globalThis */

import assert from 'node:assert/strict';
import test from 'node:test';

// Minimal browser globals so the manager and its imports load under Node
globalThis.window = {
	HTMLElement: function HTMLElement() {},
	speechSynthesis: {
		getVoices: () => [{ voiceURI: 'local-en', name: 'Local', lang: 'en-US', localService: true }],
		addEventListener() {},
		removeEventListener() {},
	},
};
Object.defineProperty(globalThis, 'navigator', {
	configurable: true,
	get: () => ({ languages: ['en-US'], platform: 'MacIntel', userAgent: '' }),
});

let { ReadAloudManager } = await import('../../src/common/read-aloud/manager.ts');

const VOICES = {
	standard: [{
		creditsPerMinute: 1,
		segmentGranularity: 'sentence',
		cacheVersion: 1,
		voices: { 'std-en': { label: 'Standard English' } },
		locales: { 'en-US': { default: ['std-en'] } },
	}],
	premium: [{
		creditsPerMinute: 4,
		segmentGranularity: 'paragraph',
		cacheVersion: 1,
		voices: { 'prem-en': { label: 'Premium English' } },
		locales: { 'en-US': { default: ['prem-en'] } },
	}],
};

function createManager({ premiumCreditsRemaining, resumePremium, switched }) {
	let state = {
		switched,
		setVoiceCalls: [],
	};
	let remoteInterface = {
		async getVoices() {
			return {
				voices: VOICES,
				standardCreditsRemaining: 100,
				premiumCreditsRemaining: state.premiumCreditsRemaining,
				devMode: false,
				resumePremium: state.resumePremium,
			};
		},
		async getCreditsRemaining() {
			if (state.offline) {
				return { standardCreditsRemaining: null, premiumCreditsRemaining: null };
			}
			return {
				standardCreditsRemaining: 100,
				premiumCreditsRemaining: state.premiumCreditsRemaining,
				resumePremium: state.resumePremium,
			};
		},
		async getAudio() {
			return { audio: null };
		},
		async resetCredits() {
			return { standardCreditsRemaining: null, premiumCreditsRemaining: null };
		},
		getSwitchedFromPremium: () => state.switched,
		setSwitchedFromPremium: (value) => {
			state.switched = value;
		},
	};
	state.premiumCreditsRemaining = premiumCreditsRemaining;
	state.resumePremium = resumePremium;
	let manager = new ReadAloudManager({
		remoteInterface,
		onStateChange() {},
		onRequestSegments() {},
		onComputeRepositionIndex: () => null,
		onSetVoice: data => state.setVoiceCalls.push(data),
	});
	manager.setLanguage('en');
	return { manager, state };
}

async function loadSwitched({ premiumCreditsRemaining, resumePremium }) {
	let { manager, state } = createManager({ premiumCreditsRemaining, resumePremium, switched: true });
	manager.applyPersistedVoices({ tierVoices: { premium: 'prem-en', standard: 'std-en' } });
	await manager.loadVoices(true);
	return { manager, state };
}

test('premium resume: switches back automatically when the server asks', async () => {
	let { manager, state } = await loadSwitched({ premiumCreditsRemaining: 500, resumePremium: true });
	assert.equal(manager.selectedTier, 'premium');
	assert.equal(manager.selectedVoiceID, 'prem-en');
	assert.equal(manager.premiumResumeNotice, 'switched');
	assert.equal(state.switched, false);
});

test('premium resume: offers to switch back otherwise', async () => {
	let { manager, state } = await loadSwitched({ premiumCreditsRemaining: 500, resumePremium: false });
	assert.equal(manager.selectedTier, 'standard');
	assert.equal(manager.premiumResumeNotice, 'available');

	manager.selectTier('premium');
	assert.equal(manager.premiumResumeNotice, null);
	assert.equal(state.switched, false);
});

test('premium resume: dismissing stops offering', async () => {
	let { manager, state } = await loadSwitched({ premiumCreditsRemaining: 500, resumePremium: false });
	manager.dismissPremiumResumeNotice();
	assert.equal(manager.premiumResumeNotice, null);
	assert.equal(state.switched, false);
});

test('premium resume: does nothing without Premium time', async () => {
	let { manager } = await loadSwitched({ premiumCreditsRemaining: 0, resumePremium: true });
	assert.equal(manager.selectedTier, 'standard');
	assert.equal(manager.premiumResumeNotice, null);
});

test('premium resume: checks again on the periodic credit refresh', async () => {
	let { manager } = await loadSwitched({ premiumCreditsRemaining: 0, resumePremium: false });
	// Stand-in for a playing controller whose /credits response shows Premium time
	let provider = manager.allVoices.find(v => v.tier === 'premium').provider;
	manager._controller = {
		async refreshCreditsRemaining() {
			provider.premiumCreditsRemaining = 500;
			provider.resumePremium = true;
		},
		destroy() {},
	};

	await manager.refreshCreditsRemaining();
	assert.equal(manager.selectedTier, 'premium');
	assert.equal(manager.premiumResumeNotice, 'switched');
});

async function playLocalVoice(manager) {
	manager.selectTier('local');
	assert.equal(manager.selectedTier, 'local');
	// Stand-in for a local controller, which doesn't fetch credits
	manager._controller = {
		async refreshCreditsRemaining() {},
		destroy() {},
	};
}

test('premium resume: checks for Premium time while a local voice plays', async () => {
	let { manager, state } = await loadSwitched({ premiumCreditsRemaining: 0, resumePremium: false });
	await playLocalVoice(manager);

	state.premiumCreditsRemaining = 500;
	state.resumePremium = true;
	await manager.refreshCreditsRemaining();
	assert.equal(manager.selectedTier, 'premium');
	assert.equal(manager.premiumResumeNotice, 'switched');
});

test('premium resume: a failed credit check while offline changes nothing', async () => {
	let { manager, state } = await loadSwitched({ premiumCreditsRemaining: 0, resumePremium: true });
	await playLocalVoice(manager);

	state.offline = true;
	await manager.refreshCreditsRemaining();
	assert.equal(manager.selectedTier, 'local');
	assert.equal(manager.premiumResumeNotice, null);
	assert.equal(manager.error, null);
});
