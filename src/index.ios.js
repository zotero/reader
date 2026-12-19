import View from './common/view';

function postMessage(event, params = {}) {
	window.webkit.messageHandlers.textHandler.postMessage({ event, params });
}

function log(data) {
	window.webkit.messageHandlers.logHandler.postMessage(data);
}

function base64ToBytes(base64) {
	const text = atob(base64);
	const length = text.length;
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i++) {
		bytes[i] = text.charCodeAt(i);
	}
	return bytes;
}

function decodeBase64(base64) {
	const decoder = new TextDecoder();
	return decoder.decode(base64ToBytes(base64));
}

window.createView = (options) => {
	log("Create " + options.type + " view");
	const annotations = JSON.parse(decodeBase64(options.annotations));
	log("Loaded " + annotations.length + " annotations");

	// Standalone Reading Mode ('sdt') displays only the SDT pack and has no file URL
	let url = options.url ? new URL(options.url).toString() : undefined;
	delete options.annotations;
	delete options.url;
	window._view = new View({
		...options,
		platform: 'ios',
		annotations: annotations,
		// Comments are edited natively, so there is nothing to batch. A delayed
		// save could also overwrite newer changes made in the app, or be lost
		// when the view is closed
		skipAnnotationSavingDebounce: true,
		container: document.getElementById('view'),
		penActive: false,
		data: { url },
		onInitialized: () => {
			postMessage('onViewContentInitialized');
		},
		// Standalone Reading Mode only, when the SDT pack couldn't be displayed
		onInitializeFailed: () => {
			postMessage('onViewContentInitializeFailed');
		},
		// Standalone Reading Mode figure crops. Reply with setPageRegionImages.
		onRequestPageRegionImages: ({ requestID, pageIndex, rects, scale }) => {
			postMessage('onRequestPageRegionImages', { requestID, pageIndex, rects, scale });
		},
		onSaveAnnotations: (annotations) => {
			postMessage('onSaveAnnotations', { annotations });

			if (annotations[0].type == "note") {
				window._view.selectAnnotations([annotations[0].id]);
			}
		},
		onSetOutline: (outline) => {
			postMessage('onSetOutline', { outline });
		},
		onSelectAnnotations: (ids) => {
			postMessage('onSelectAnnotations', { ids });
			window._view.selectAnnotations(ids);
		},
		onSetSelectionPopup: (params) => {
			postMessage('onSetSelectionPopup', params);
		},
		onSetAnnotationPopup: (params) => {
			postMessage('onSetAnnotationPopup', params);
		},
		onOpenLink: (url) => {
			postMessage('onOpenLink', { url });
		},
		onFindResult: (result) => {
			postMessage('onFindResult', result);
		},
		onChangeViewState: (state) => {
			postMessage('onChangeViewState', { state });
		},
		onChangeViewStats: (stats) => {
			postMessage('onChangeViewStats', { stats });
		},
		onBackdropTap: () => {
			postMessage('onBackdropTap');
		}
	});
};

window.setContainerInsets = (options) => {
	log("Set container insets: " + JSON.stringify(options));
	const style = document.documentElement.style;
	style.setProperty('--safe-area-inset-top', (options.top || 0) + 'px');
	style.setProperty('--safe-area-inset-right', (options.right || 0) + 'px');
	style.setProperty('--safe-area-inset-bottom', (options.bottom || 0) + 'px');
	style.setProperty('--safe-area-inset-left', (options.left || 0) + 'px');
};

window.setTool = (options) => {
	log("Set tool: " + options.type + "; color: " + options.color);
	window._view.setTool(options);
};

window.clearTool = () => {
	log("Clear tool");
	window._view.setTool();
};

window.updateAnnotations = (options) => {
	const deletions = JSON.parse(decodeBase64(options.deletions));
	const insertions = JSON.parse(decodeBase64(options.insertions));
	const modifications = JSON.parse(decodeBase64(options.modifications));

	if (deletions.length > 0) {
		log("Delete: " + JSON.stringify(deletions));
		window._view.unsetAnnotations(deletions);
	}
	let updates = [...insertions, ...modifications];
	if (updates.length > 0) {
		log("Add/Update: " + JSON.stringify(updates));
		window._view.setAnnotations(updates);
	}
};

window.search = (options) => {
	const term = decodeBase64(options.term);
	log("Search document: " + term);
	window._view.find({ query: term, highlightAll: true, caseSensitive: false, entireWord: false });
};

window.select = (options) => {
	log("Select: " + options.key);
	window._view.selectAnnotations([options.key]);
	window._view.navigate({ annotationID: options.key });
};

window.navigate = (options) => {
	const decodedLocation = JSON.parse(decodeBase64(options.location));
	log("Show location: " + JSON.stringify(decodedLocation));
	window._view.navigate(decodedLocation);
};

window.setSDTPack = (options) => {
	log("Set SDT pack: v" + options.packVersion + " schema " + options.schemaMajorVersion);
	window._view.setSDTPack({
		bytes: base64ToBytes(options.bytes),
		packVersion: options.packVersion,
		schemaMajorVersion: options.schemaMajorVersion,
	});
};

window.setDefaultScale = (options) => {
	log("Set default scale: " + options.scale);
	window._view.setDefaultScale(options.scale);
};

window.setAppearance = (options) => {
	log("Set appearance: lineHeight=" + options.lineHeight + "; pageWidth=" + options.pageWidth);
	window._view.setAppearance(options);
};

window.sdtAnchorToPosition = async (options) => {
	const anchor = JSON.parse(decodeBase64(options.anchor));
	const position = await window._view.sdtAnchorToPosition(anchor);
	postMessage('onSDTPosition', { requestID: options.requestID, position });
};

// Enables/disables Reading Mode, which displays the document's structured text as reflowable HTML over the base view.
// Requires the SDT pack. Responds with whether Reading Mode is actually enabled afterwards (false if the SDT is
// unavailable). Only highlight, underline, and note tools work in Reading Mode; others fall back to the pointer tool.
window.setReadingModeEnabled = async (options) => {
	log("Set Reading Mode enabled: " + options.enabled);
	try {
		await window._view.setReadingModeEnabled(options.enabled);
	}
	catch (error) {
		log("Reading Mode unavailable: " + error);
	}
	postMessage('onReadingModeEnabled', { requestID: options.requestID, enabled: window._view.readingModeEnabled });
};

// Standalone Reading Mode: answers onRequestPageRegionImages with one image data URL per requested rect, in the same
// order ('' for a rect that couldn't be rendered). Rects are in PDF page coordinates; render at `scale` pixels per
// point.
window.setPageRegionImages = (options) => {
	log("Set page region images: " + options.requestID);
	window._view.setPageRegionImages(options.requestID, options.images);
};

window.createAnnotationFromSDT = async (options) => {
	const params = JSON.parse(decodeBase64(options.params));
	log("Create annotation from SDT: " + params.type);
	const annotation = await window._view.createAnnotationFromSDT(params);
	postMessage('onCreateAnnotationFromSDT', { requestID: options.requestID, annotation });
};

window.getReadAloudSegments = async (options) => {
	log("Get Read Aloud segments: " + options.granularity);
	const segments = await window._view.getReadAloudSegments(options.granularity);
	postMessage('onReadAloudSegments', { requestID: options.requestID, segments });
};

window.getReadAloudStartBlockIndex = async (options) => {
	let blockIndex = null;
	try {
		blockIndex = await window._view.getVisibleBlockIndex();
	}
	catch (error) {
		log("Read Aloud start block index unavailable: " + error);
	}
	postMessage('onReadAloudStartBlockIndex', { requestID: options.requestID, blockIndex });
};

// Maps a source position (the selector the app got for a text selection) to an SDT position, so Read Aloud can start at
// the selected sentence. Requires the SDT pack, so it's called once the app has handed it over.
window.sourceToSDTPosition = async (options) => {
	const source = JSON.parse(decodeBase64(options.position));
	let position = null;
	try {
		position = await window._view.sourceToSDTPosition(source);
	}
	catch (error) {
		log("SDT position for source position unavailable: " + error);
	}
	postMessage('onSourceSDTPosition', { requestID: options.requestID, position });
};



// Creates the Read Aloud highlight session annotation, or resizes/restyles it when `params.id` is provided. The app
// keeps the session state (including the annotation id) and stores the annotation only when the session ends, so the
// resulting annotation is reported back to it.
window.setReadAloudAnnotation = async (options) => {
	const params = JSON.parse(decodeBase64(options.params));
	log("Set Read Aloud annotation: " + params.type);
	let annotation = null;
	try {
		annotation = await window._view.setReadAloudAnnotation(params);
	}
	catch (error) {
		log("Read Aloud annotation unavailable: " + error);
	}
	// Always respond, the app waits for the response to keep track of the session.
	postMessage('onReadAloudAnnotation', { requestID: options.requestID, annotation });
};

// Removes the Read Aloud highlight session annotation from the document (discarded session).
window.unsetReadAloudAnnotation = (options) => {
	log("Unset Read Aloud annotation: " + options.key);
	window._view.unsetAnnotations([options.key]);
};

window.setReadAloudSpotlight = async (options) => {
	const anchor = options.anchor ? JSON.parse(decodeBase64(options.anchor)) : null;
	log("Set Read Aloud spotlight: " + (anchor ? JSON.stringify(anchor) : "clear"));
	const position = anchor ? await window._view.sdtAnchorToPosition(anchor) : null;
	window._view.setReadAloudSpotlight(position);
};

// Notify when iframe is loaded
postMessage('onInitialized');
