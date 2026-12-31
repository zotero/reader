import { createRoot } from 'react-dom/client';
import React, { createContext } from 'react';
import pako from 'pako';
import ReaderUI from './components/reader-ui';
import PDFView from '../pdf/pdf-view';
import EPUBView from '../dom/epub/epub-view';
import SnapshotView from '../dom/snapshot/snapshot-view';
import SDTView from '../dom/sdt/sdt-view';
import AnnotationManager from './annotation-manager';
import { selectAnnotationWhenViewReady } from './annotation-selection-handler.mjs';
import {
	createAnnotationContextMenu,
	createColorContextMenu,
	createReadAloudAnnotationContextMenu,
	createSelectorContextMenu,
	createThemeContextMenu,
	createThumbnailContextMenu,
	createViewContextMenu
} from './context-menu';
import { initPDFPrintService } from '../pdf/pdf-print-service';
import { ANNOTATION_COLORS, BASE_VIEW_STATS_KEYS, DEBOUNCE_STATE_CHANGE, DEBOUNCE_STATS_CHANGE, DEFAULT_THEMES, SDT_ANNOTATION_TYPES, SUSPEND_WHEN_HIDDEN_AFTER } from './defines';
import { FocusManager } from './focus-manager';
import { KeyboardManager } from './keyboard-manager';
import {
	basicDeepEqual,
	getCurrentColorScheme,
	getImageDataURL,
	isMac,
	setMultiDragPreview,
} from './lib/utilities';
import { debounce } from './lib/debounce';
import { flushSync } from 'react-dom';
import { addFTL, getLocalizedString } from '../fluent';
import { getVoicePreferencesURL } from './lib/read-aloud-links';
import { resolveLanguage } from './read-aloud/lang';
import { ReadAloudManager } from './read-aloud/manager';
import {
	buildSDTReadAloudSegments,
	findSegmentIndexForSDTPosition,
	getSDTLang,
} from './read-aloud/sdt-segments';
import { createPositionMapper } from './sdt/create-position-mapper';
import { SDTDocumentSession } from './sdt/document-session.mjs';
import { PDFSDTIntegration } from '../pdf/sdt-integration.mjs';
import { isSDTPosition } from './types';
import {
	openStructuredDocumentTextPack,
	SDT_PACK_VERSION,
	SDT_SCHEMA_VERSION,
} from '../../structured-document-text/src/read.js';

// Compute style values for usage in views (CSS variables aren't sufficient for that)
// Font family is necessary for text annotations
window.computedFontFamily = window.getComputedStyle(document.body).getPropertyValue('font-family');
window.computedColorFocusBorder = window.getComputedStyle(document.body).getPropertyValue('--color-focus-border');
window.computedWidthFocusBorder = window.getComputedStyle(document.body).getPropertyValue('--width-focus-border');

export const ReaderContext = createContext({});

class Reader {
	constructor(options) {
		window.rtl = options.rtl;
		document.getElementsByTagName("html")[0].dir = options.rtl ? 'rtl' : 'ltr';

		this._type = options.type;
		this._platform = options.platform;
		this._data = options.data;
		this._password = options.password;
		this._preview = options.preview;
		document.documentElement.toggleAttribute('data-reader-preview', !!this._preview);

		this._getSDTPack = typeof options.getSDTPack === 'function' ? options.getSDTPack : null;
		this._sdtReaderPromise = null;
		this._sdtPromise = null;
		this._sdt = null;
		this._readAloudSegments = null;
		this._sdtDocumentSession = null;
		if (this._type === 'pdf' && this._getSDTPack) {
			this._sdtDocumentSession = new SDTDocumentSession({
				getPack: this._getSDTPack,
				documentType: 'pdf',
				onProgress: progress => this._updateState({ sdtProgress: progress }),
			});
		}

		// Persisted popup positions
		// Currently only set/read by UtilityPopups, which are draggable
		this._popupPositions = {};
		this.setPopupPositions(options.popupPositions);

		this._readerContext = {
			type: this._type,
			platform: this._platform,
			getPopupPosition: id => this._popupPositions[id] || null,
			setPopupPosition: (id, position) => {
				this._popupPositions[id] = position;
				this._onSetPopupPosition?.(id, position);
			},
		};

		this._onSaveAnnotations = options.onSaveAnnotations;
		this._onDeleteAnnotations = options.onDeleteAnnotations;
		this._onOpenTagsPopup = options.onOpenTagsPopup;
		this._onAddToNote = options.onAddToNote;
		this._onOpenContextMenu = options.onOpenContextMenu;
		this._onToggleSidebar = options.onToggleSidebar;
		this._onChangeSidebarWidth = options.onChangeSidebarWidth;
		this._onChangeSidebarView = options.onChangeSidebarView;
		this._onChangeViewState = options.onChangeViewState;
		this._onChangeActiveView = options.onChangeActiveView;
		this._onOpenLink = options.onOpenLink;
		this._onCopyImage = options.onCopyImage;
		this._onSaveImageAs = options.onSaveImageAs;
		this._onConfirm = options.onConfirm;
		this._onRotatePages = options.onRotatePages;
		this._onDeletePages = options.onDeletePages;
		this._onToggleContextPane = options.onToggleContextPane;
		this._onToolbarShiftTab = options.onToolbarShiftTab;
		this._onIframeTab = options.onIframeTab;
		this._onBringReaderToFront = options.onBringReaderToFront;
		this._onTextSelectionAnnotationModeChange = options.onTextSelectionAnnotationModeChange;
		this._onSaveCustomThemes = options.onSaveCustomThemes;
		this._onSetLightTheme = options.onSetLightTheme;
		this._onSetDarkTheme = options.onSetDarkTheme;
		// Only used on Zotero client, sets text/plain and text/html values from Note Markdown and Note HTML translators
		this._onSetDataTransferAnnotations = options.onSetDataTransferAnnotations;
		this._onSetZoom = options.onSetZoom;
		this._onSetReadAloudVoice = options.onSetReadAloudVoice;
		this._onSetReadAloudStatus = options.onSetReadAloudStatus;
		this._onPurchaseReadAloudCredits = options.onPurchaseReadAloudCredits;
		this._onLogIn = options.onLogIn;
		this._onOpenReadAloudFirstRunPopup = options.onOpenReadAloudFirstRunPopup;
		this._onSetPopupPosition = options.onSetPopupPosition;
		this._onChangeUndoHistory = options.onChangeUndoHistory;
		this._externalUndoHistory = !!options.onChangeUndoHistory;

		for (let ftl of options.ftl) {
			addFTL(ftl);
		}

		this._readerRef = React.createRef();
		this._primaryView = null;
		this._secondaryView = null;
		this._primarySDTView = null;
		this._secondarySDTView = null;
		this._lastViewPrimary = true;
		this._suspended = false;
		this._suspendTimeout = null;

		this.initializedPromise = new Promise(resolve => this._resolveInitializedPromise = resolve);

		this._splitViewContainer = document.getElementById('split-view');
		this._primaryViewContainer = document.getElementById('primary-view');
		this._secondaryViewContainer = document.getElementById('secondary-view');

		this._enableAnnotationDeletionFromComment = false;
		this._annotationSelectionTriggeredFromView = false;
		this._lastReadAloudPaused = true;
		this._lastReadAloudActiveSegment = null;

		// Stores the default or current values for each annotation type
		this._tools = {
			pointer: {
				type: 'pointer'
			},
			hand: {
				type: 'hand'
			},
			highlight: {
				type: 'highlight',
				color: ANNOTATION_COLORS[0][1],
			},
			underline: {
				type: 'underline',
				color: ANNOTATION_COLORS[0][1],
			},
			note: {
				type: 'note',
				color: ANNOTATION_COLORS[0][1],
			},
			image: {
				type: 'image',
				color: ANNOTATION_COLORS[0][1],
			},
			text: {
				type: 'text',
				color: ANNOTATION_COLORS[0][1],
				size: 14
			},
			ink: {
				type: 'ink',
				color: ANNOTATION_COLORS[3][1],
				size: 2
			},
			eraser: {
				type: 'eraser',
				size: 16
			}
		};

		let themes = [...DEFAULT_THEMES, ...(options.customThemes || [])];
		themes = new Map(themes.map(theme => [theme.id, theme]));
		let lightTheme = options.lightTheme && themes.get(options.lightTheme) || null;
		let darkTheme = options.darkTheme === undefined
			? DEFAULT_THEMES.find(x => x.id === 'dark')
			: themes.get(options.darkTheme) || null;

		// Initialize speech synthesis (for Chrome, which only returns voices
		// the second time this is called)
		window.speechSynthesis.getVoices();

		this._enableReadAloud = options.enableReadAloud || false;
		this._readAloudRemoteInterface = options.readAloudRemoteInterface || null;

		this._readAloudManager = new ReadAloudManager({
			remoteInterface: this._readAloudRemoteInterface,
			onStateChange: () => this._onReadAloudEngineStateChanged(),
			onRequestSegments: () => this._requestReadAloudSegments(),
			onComputeRepositionIndex: (position) => {
				let segments = this._readAloudManager.segments;
				if (!segments) return null;
				return this._findReadAloudStartIndex(segments, position);
			},
			onSetVoice: data => this._setReadAloudVoice(data),
		});

		this._state = {
			splitType: null,
			splitSize: '50%',
			primary: true,
			freeze: false,
			errorMessage: '',
			annotations: [],
			selectedAnnotationIDs: [],
			filter: {
				query: '',
				colors: [],
				tags: [],
				authors: []
			},
			readOnly: options.readOnly !== undefined ? options.readOnly : false,
			authorName: typeof options.authorName === 'string' ? options.authorName : '',
			title: options.title || '',
			loggedIn: options.loggedIn ?? false,
			fontSize: options.fontSize || 1,
			fontFamily: options.fontFamily,
			hyphenate: options.hyphenate,
			hoverPreviewMode: options.hoverPreviewMode || 'always',
			showAnnotations: options.showAnnotations !== undefined ? options.showAnnotations : true, // show/hide annotations in views
			customThemes: options.customThemes || [],
			lightTheme,
			darkTheme,
			autoDisableNoteTool: options.autoDisableNoteTool !== undefined ? options.autoDisableNoteTool : true,
			autoDisableTextTool: options.autoDisableTextTool !== undefined ? options.autoDisableTextTool : true,
			autoDisableImageTool: options.autoDisableImageTool !== undefined ? options.autoDisableImageTool : true,
			textSelectionAnnotationMode: options.textSelectionAnnotationMode || 'highlight',
			colorScheme: options.colorScheme,
			tool: this._tools['pointer'], // Must always be a reference to one of this._tools objects
			thumbnails: [],
			outline: null, // null — loading, [] — empty
			outlineQuery: '',
			pageLabels: [],
			sidebarOpen: options.sidebarOpen !== undefined ? options.sidebarOpen : true,
			sidebarWidth: options.sidebarWidth !== undefined ? options.sidebarWidth : 240,
			sidebarView: options.sidebarView !== undefined ? options.sidebarView : 'annotations',
			contextPaneOpen: options.contextPaneOpen !== undefined ? options.contextPaneOpen : false,
			bottomPlaceholderHeight: options.bottomPlaceholderHeight || null,
			toolbarPlaceholderWidth: options.toolbarPlaceholderWidth || 0,
			showContextPaneToggle: options.showContextPaneToggle,
			enableAddToNote: false,
			labelPopup: null,
			passwordPopup: null,
			printPopup: null,
			appearancePopup: null,
			themePopup: null,
			contextMenu: null,
			readAloudState: {
				popupOpen: false,
				annotationPopup: null,
				segmentAnnotations: new Map(),
				savedPosition: options.primaryViewState?.lastReadAloudPosition ?? null,
				highlightGranularity: ['paragraph', 'sentence', 'word'].includes(options.readAloudHighlightGranularity)
					? options.readAloudHighlightGranularity
					: 'sentence',
			},
			readAloudVoices: new Map(Object.entries(options.readAloudVoices || {})),
			readAloudFirstRunPopup: false,
			sdtProgress: null,
			primaryReadingModeEnabled: false,
			secondaryReadingModeEnabled: false,
			readingModeLoading: false,
			primaryViewState: options.primaryViewState,
			primaryViewStats: {},
			primaryViewAnnotationPopup: null,
			primaryViewSelectionPopup: null,
			primaryViewOverlayPopup: null,
			primaryViewFindState: {
				popupOpen: false,
				active: false,
				query: '',
				highlightAll: true,
				caseSensitive: false,
				entireWord: false,
				index: null,
				result: null,
			},
			secondaryViewState: null,
			secondaryViewStats: {},
			secondaryViewAnnotationPopup: null,
			secondaryViewSelectionPopup: null,
			secondaryViewOverlayPopup: null,
			secondaryViewFindState: {
				popupOpen: false,
				active: false,
				query: '',
				highlightAll: true,
				caseSensitive: false,
				entireWord: false,
				index: null,
				result: null
			},
		};

		if (options.secondaryViewState) {
			let state = { ...options.secondaryViewState };
			this._state.splitType = state.splitType;
			this._state.splitSize = state.splitSize;
			delete state.splitType;
			delete state.splitSize;
			this._state.secondaryViewState = state;
		}

		// Start pulling (and generating, if needed) the SDT pack right away,
		// so it's ready by the time a feature awaits getSDTReader()
		this.getSDTReader();

		this._focusManager = new FocusManager({
			reader: this,
			onDeselectAnnotations: () => {
				this.setSelectedAnnotations([]);
			},
			onToolbarShiftTab: () => {
				this._onToolbarShiftTab?.();
			},
			onIframeTab: () => {
				this._onIframeTab?.();
			}
		});

		this._keyboardManager = new KeyboardManager({
			reader: this
		});

		this._annotationManager = new AnnotationManager({
			readOnly: this._state.readOnly,
			authorName: options.authorName,
			annotations: options.annotations,
			tools: this._tools,
			onSave: this._onSaveAnnotations,
			onDelete: this._handleDeleteAnnotations,
			onRender: (annotations) => {
				this._updateState({ annotations });
			},
			onChangeFilter: (filter) => {
				this._updateState({ filter });
			},
			onChangeHistory: this._onChangeUndoHistory,
			adjustTextAnnotationPosition: (annotation, option) => {
				return this._primaryView.adjustTextAnnotationPosition(annotation, option);
			}
		});

		// Select the annotation instead of just navigating when to it when the location is provided externally
		let selectAnnotationID;
		if (
			options.location?.annotationID
			&& options.annotations.find(x => x.id === options.location.annotationID)
		) {
			selectAnnotationID = options.location.annotationID;
			delete options.location;
		}

		this._primaryView = this._createView(true, options.location);

		if (selectAnnotationID) {
			selectAnnotationWhenViewReady(selectAnnotationID, {
				getView: () => this._primaryView,
				select: id => this.setSelectedAnnotations([id]),
			});
		}

		if (!this._preview) {
			createRoot(document.getElementById('reader-ui')).render(
				<ReaderContext.Provider value={this._readerContext}>
					<ReaderUI
						type={this._type}
						state={this._state}
						ref={this._readerRef}
						tools={this._tools}
						onSelectAnnotations={this.setSelectedAnnotations.bind(this)}
						onZoomIn={this.zoomIn.bind(this)}
						onZoomOut={this.zoomOut.bind(this)}
						onZoomReset={this.zoomReset.bind(this)}
						onNavigateBack={this.navigateBack.bind(this)}
						onNavigateToPreviousPage={this.navigateToPreviousPage.bind(this)}
						onNavigateToNextPage={this.navigateToNextPage.bind(this)}
						onChangePageNumber={(pageNumber, options) => this._lastView.navigate({ pageNumber }, options)}
						onChangePageIndex={(pageIndex, options) => this._lastView.navigate({ pageIndex }, options)}
						onChangeTool={this.setTool.bind(this)}
						onToggleAppearancePopup={this.toggleAppearancePopup.bind(this)}
						enableReadAloud={this._enableReadAloud}
						readAloudManager={this._readAloudManager}
						readAloudRemoteInterface={this._readAloudRemoteInterface}
						onSetReadAloudVoice={this._setReadAloudVoice.bind(this)}
						onOpenVoicePreferences={this.openVoicePreferences.bind(this)}
						onPurchaseReadAloudCredits={this._onPurchaseReadAloudCredits}
						onToggleReadAloud={this.toggleReadAloudPopup.bind(this)}
						onAddReadAloudAnnotation={this.addAnnotationFromReadAloudSegment.bind(this)}
						onLockReadAloudPosition={this._lockPositionToReadAloud.bind(this)}
						onToggleFind={this.toggleFindPopup.bind(this)}
						onChangeFilter={this.setFilter.bind(this)}
						onChangeSidebarView={(view) => {
							this.setSidebarView(view);
							this._onChangeSidebarView(view);
						}}
						onToggleSidebar={(open) => {
							this.toggleSidebar(open);
							this._onToggleSidebar(open);
						}}
						onResizeSidebar={(width) => {
							this.setSidebarWidth(width);
							this._onChangeSidebarWidth(width);
						}}
						onChangeTheme={(theme) => {
							if (getCurrentColorScheme(this._state.colorScheme) === 'dark') {
								// For Zotero client use prefs to change theme
								if (this._onSetDarkTheme) {
									this._onSetDarkTheme(theme);
								}
								else {
									this.setDarkTheme(theme);
								}
							}
							else {
								if (this._onSetLightTheme) {
									this._onSetLightTheme(theme);
								}
								else {
									this.setLightTheme(theme);
								}
							}
						}}
						onResizeSplitView={this.setSplitViewSize.bind(this)}
						onAddAnnotation={(annotation, select) => {
							annotation = this._annotationManager.addAnnotation(annotation);
							// Tell screen readers the annotation was added after focus is settled
							setTimeout(() => {
								let annotationType = getLocalizedString(`reader-${annotation.type}-annotation`);
								let msg = getLocalizedString('reader-a11y-annotation-created', { type: annotationType });
								this.setA11yMessage(msg);
							}, 100);
							if (select) {
								this.setSelectedAnnotations([annotation.id]);
							} else {
								this.setSelectedAnnotations([]);
							}
						}}
						onUpdateAnnotations={(annotations) => {
							this._annotationManager.updateAnnotations(annotations);
							this._enableAnnotationDeletionFromComment = false;
						}}
						onDeleteAnnotations={this._annotationManager.deleteAnnotations.bind(this._annotationManager)}
						onOpenTagsPopup={this._onOpenTagsPopup}
						onOpenPageLabelPopup={this._handleOpenPageLabelPopup.bind(this)}
						onOpenColorContextMenu={params => this._onOpenContextMenu(createColorContextMenu(this, params))}
						onOpenAnnotationContextMenu={params => this._onOpenContextMenu(createAnnotationContextMenu(this, params))}
						onOpenSelectorContextMenu={params => this._onOpenContextMenu(createSelectorContextMenu(this, params))}
						onOpenThumbnailContextMenu={params => this._onOpenContextMenu(createThumbnailContextMenu(this, params))}
						onCloseContextMenu={this.closeContextMenu.bind(this)}
						onCloseLabelPopup={this._handleLabelPopupClose.bind(this)}
						onEnterPassword={this.enterPassword.bind(this)}
						onAddToNote={(annotations) => {
							this._onAddToNote(annotations);
							this.setSelectedAnnotations([]);
						}}
						onNavigate={this.navigate.bind(this)}
						onUpdateOutline={outline => this._updateState({ outline })}
						onUpdateOutlineQuery={outlineQuery => this._updateState({ outlineQuery })}
						onRenderThumbnails={(pageIndexes) => this._primaryView._pdfThumbnails.render(pageIndexes)}
						onSetDataTransferAnnotations={this._handleSetDataTransferAnnotations.bind(this)}
						onOpenLink={this._onOpenLink}
						onChangeAppearance={this._handleAppearanceChange.bind(this)}
						onChangeReadingModeEnabled={this._handleReadingModeEnabledChange.bind(this)}
						onChangeFindState={this._handleFindStateChange.bind(this)}
						onFindNext={this.findNext.bind(this)}
						onFindPrevious={this.findPrevious.bind(this)}
						onToggleContextPane={this._onToggleContextPane}
						onChangeTextSelectionAnnotationMode={this.setTextSelectionAnnotationMode.bind(this)}
						onCloseOverlayPopup={this._handleOverlayPopupClose.bind(this)}
						onChangeSplitType={(type) => {
							if (type === 'horizontal') {
								this.toggleHorizontalSplit(true);
							}
							else if (type === 'vertical') {
								this.toggleVerticalSplit(true);
							}
							else {
								this.disableSplitView();
							}
						}}
						onChangeScrollMode={(mode) => this.scrollMode = mode}
						onChangeSpreadMode={(mode) => this.spreadMode = mode}
						onChangeFlowMode={(mode) => this.flowMode = mode}
						onAddTheme={() => this._updateState({ themePopup: {} })}
						onOpenThemeContextMenu={params => this._onOpenContextMenu(createThemeContextMenu(this, params))}
						onCloseThemePopup={() => this._updateState({ themePopup: null })}
						onSaveCustomThemes={(customThemes) => {
							this._onSaveCustomThemes(customThemes);
							let themes = [...DEFAULT_THEMES, ...(customThemes || [])];
							let map = new Map(themes.map(theme => [theme.id, theme]));
							let { lightTheme, darkTheme } = this._state;
							if (lightTheme && !map.has(lightTheme.id)) {
								lightTheme = null;
							}
							if (darkTheme && !map.has(darkTheme.id)) {
								darkTheme = null;
							}
							this._updateState({ themePopup: null, customThemes, lightTheme, darkTheme });
						}}
						onLogIn={this._onLogIn}
						onMoveReadAloudAnnotation={this.moveReadAloudAnnotation.bind(this)}
						onDismissReadAloudAnnotationPopup={this.dismissReadAloudAnnotationPopup.bind(this)}
						onDeleteReadAloudAnnotation={this.deleteReadAloudAnnotation.bind(this)}
						onOpenReadAloudAnnotationContextMenu={params => this._onOpenContextMenu(createReadAloudAnnotationContextMenu(this, params))}
					/>
				</ReaderContext.Provider>
			);
		}

		this._updateState(this._state, true);

		// window.addEventListener("wheel", event => {
		// 	const delta = Math.sign(event.deltaY);
		// 	console.info(event.target, delta);
		// 	event.preventDefault();
		// }, { passive: false });

		if (this._platform !== 'web') {
			window.addEventListener('contextmenu', (event) => {
				if (event.target.nodeName !== 'INPUT' && !event.target.hasAttribute('contenteditable')) {
					event.preventDefault();
				}
			});
		}

		// Release memory while the reader isn't visible (a hidden tab, a
		// backgrounded app, a minimized window). The embedder is responsible for
		// keeping document visibility correct (e.g. Zotero deactivates the
		// docShells of hidden tabs), and read-aloud is automatically exempt,
		// because tabs playing audio are kept visible.
		// The document can already be hidden on startup (a tab opened in the
		// background), which fires no visibilitychange event
		document.addEventListener('visibilitychange', () => this._handleVisibilityChange());
		if (document.hidden) {
			this._handleVisibilityChange();
		}
	}

	_handleVisibilityChange() {
		clearTimeout(this._suspendTimeout);
		this._suspendTimeout = null;
		if (document.hidden) {
			// Trim right away — the visible pages stay rendered, so switching
			// back to the tab remains instant — and release everything if the
			// reader stays hidden
			this.trimMemory();
			this._suspendTimeout = setTimeout(() => this.setSuspended(true), SUSPEND_WHEN_HIDDEN_AFTER);
		}
		else {
			this.setSuspended(false);
		}
	}

	_ensureType() {
		if (!Array.from(arguments).includes(this._type)) {
			throw new Error(`The operation is not supported for '${this._type}'`);
		}
	}

	get _lastView() {
		return this._lastViewPrimary ? this._activePrimaryView : this._activeSecondaryView;
	}

	/**
	 * The view that currently handles user interaction for a split: the SDT
	 * (Reading Mode) overlay when one is active, the base view otherwise.
	 */
	_getActiveView(primary) {
		if (primary) {
			return this._primarySDTView || this._primaryView;
		}
		return this._secondarySDTView || this._secondaryView;
	}

	get _activePrimaryView() {
		return this._getActiveView(true);
	}

	get _activeSecondaryView() {
		return this._getActiveView(false);
	}

	/**
	 * All instantiated views, including base views hidden behind SDT overlays.
	 */
	get _views() {
		return [this._primaryView, this._secondaryView, this._primarySDTView, this._secondarySDTView]
			.filter(Boolean);
	}

	_updateState(state, init) {
		let previousState = this._state;

		this._state = { ...this._state, ...state };
		this._readerRef.current?.setState(this._state);

		if (this._state.annotations !== previousState.annotations) {
			let annotations = this._state.annotations.filter(x => !x._hidden);
			for (let view of this._views) {
				view.setAnnotations(annotations);
			}
		}

		if (this._state.selectedAnnotationIDs !== previousState.selectedAnnotationIDs) {
			for (let view of this._views) {
				view.setSelectedAnnotationIDs(this._state.selectedAnnotationIDs);
			}
		}

		if (this._state.tool !== previousState.tool) {
			for (let view of this._views) {
				view.setTool(this._state.tool);
			}
		}

		if (this._state.showAnnotations !== previousState.showAnnotations) {
			for (let view of this._views) {
				view.setShowAnnotations(this._state.showAnnotations);
			}
		}

		if (this._state.outline !== previousState.outline) {
			for (let view of this._views) {
				view.setOutline(this._state.outline);
			}
		}

		if (init || this._state.lightTheme !== previousState.lightTheme) {
			if (!init) {
				for (let view of this._views) {
					view.setLightTheme(this._state.lightTheme);
				}
			}
		}

		if (init || this._state.darkTheme !== previousState.darkTheme) {
			if (!init) {
				for (let view of this._views) {
					view.setDarkTheme(this._state.darkTheme);
				}
			}
		}

		if (init || this._state.colorScheme !== previousState.colorScheme) {
			if (this._state.colorScheme) {
				document.documentElement.dataset.colorScheme = this._state.colorScheme;
			}
			else {
				delete document.documentElement.dataset.colorScheme;
			}
			if (!init) {
				for (let view of this._views) {
					view.setColorScheme(this._state.colorScheme);
				}
			}
		}

		if (this._state.readAloudState !== previousState.readAloudState) {
			// Push composed view state (from manager + UI state) to views
			this._pushReadAloudToViews();

			// If the first-run popup should be shown and we have an external handler,
			// call it instead of rendering the inline popup
			if (this._onOpenReadAloudFirstRunPopup
					&& this._state.readAloudFirstRunPopup
					&& this._state.readAloudState.popupOpen
					&& this._state.readAloudState.lang) {
				this._onOpenReadAloudFirstRunPopup({
					lang: this._state.readAloudState.lang,
				});
				this.toggleReadAloudPopup(false);
			}
		}

		if (this._state.readOnly !== previousState.readOnly) {
			this._annotationManager.setReadOnly(this._state.readOnly);
			for (let view of this._views) {
				view.setReadOnly?.(this._state.readOnly);
			}
		}

		if (this._state.pageLabels !== previousState.pageLabels) {
			for (let view of this._views) {
				view.setPageLabels?.(this._state.pageLabels);
			}
		}

		if (this._state.primaryViewAnnotationPopup !== previousState.primaryViewAnnotationPopup) {
			this._activePrimaryView?.setAnnotationPopup(this._state.primaryViewAnnotationPopup);
		}
		if (this._state.secondaryViewAnnotationPopup !== previousState.secondaryViewAnnotationPopup) {
			this._activeSecondaryView?.setAnnotationPopup(this._state.secondaryViewAnnotationPopup);
		}

		if (this._state.primaryViewSelectionPopup !== previousState.primaryViewSelectionPopup) {
			this._activePrimaryView?.setSelectionPopup(this._state.primaryViewSelectionPopup);
		}
		if (this._state.secondaryViewSelectionPopup !== previousState.secondaryViewSelectionPopup) {
			this._activeSecondaryView?.setSelectionPopup(this._state.secondaryViewSelectionPopup);
		}

		if (this._state.primaryViewOverlayPopup !== previousState.primaryViewOverlayPopup) {
			this._activePrimaryView?.setOverlayPopup(this._state.primaryViewOverlayPopup);
		}
		if (this._state.secondaryViewOverlayPopup !== previousState.secondaryViewOverlayPopup) {
			this._activeSecondaryView?.setOverlayPopup(this._state.secondaryViewOverlayPopup);
		}

		if (this._state.primaryViewFindState !== previousState.primaryViewFindState) {
			this._activePrimaryView?.setFindState(this._state.primaryViewFindState);
		}
		if (this._state.secondaryViewFindState !== previousState.secondaryViewFindState) {
			this._activeSecondaryView?.setFindState(this._state.secondaryViewFindState);
		}

		if (this._state.fontFamily !== previousState.fontFamily) {
			for (let view of this._views) {
				view.setFontFamily?.(this._state.fontFamily);
			}
		}

		if (this._state.hyphenate !== previousState.hyphenate) {
			for (let view of this._views) {
				view.setHyphenate?.(this._state.hyphenate);
			}
		}

		if (this._state.hoverPreviewMode !== previousState.hoverPreviewMode) {
			for (let view of this._views) {
				view.setHoverPreviewMode?.(this._state.hoverPreviewMode);
			}
		}

		if (init || this._state.sidebarView !== previousState.sidebarView) {
			for (let view of this._views) {
				view.setSidebarView?.(this._state.sidebarView);
			}
		}

		if (init || this._state.sidebarOpen !== previousState.sidebarOpen) {
			document.body.classList.toggle('sidebar-open', this._state.sidebarOpen);
			this._activePrimaryView?.setSidebarOpen(this._state.sidebarOpen);
			this._activeSecondaryView?.setSidebarOpen(this._state.sidebarOpen);
		}

		if (init || this._state.splitType !== previousState.splitType) {
			document.body.classList.remove('enable-horizontal-split-view');
			document.body.classList.remove('enable-vertical-split-view');
			// Split
			if ((!previousState.splitType || init) && this._state.splitType) {
				document.body.classList.add(
					this._state.splitType === 'vertical'
						? 'enable-vertical-split-view'
						: 'enable-horizontal-split-view'
				);
				this._updateState({ secondaryViewState: { ...this._state.primaryViewState } });
				this._secondaryView = this._createView(false);
			}
			// Unsplit
			else if ((previousState.splitType || init) && !this._state.splitType) {
				if (this._secondarySDTView) {
					this._secondarySDTView.destroy();
					this._secondarySDTView = null;
					this._updateState({ secondaryReadingModeEnabled: false });
					if (!this._primarySDTView) {
						this._annotationManager.setFilter({ enabledTypes: null });
						if (this._baseViewOutline !== undefined) {
							this._updateState({ outline: this._baseViewOutline });
							this._baseViewOutline = undefined;
						}
					}
				}
				this._secondaryView?.destroy();
				this._secondaryView = null;
				this._secondaryViewContainer.replaceChildren();
				this._lastViewPrimary = true;
				if (!this._state.primary) {
					this._updateState({ primary: true });
					this._onChangeActiveView?.(true);
				}
				this._onChangeViewState(null, false);
			}
			// Change existing split type
			else {
				document.body.classList.add(
					this._state.splitType === 'vertical'
						? 'enable-vertical-split-view'
						: 'enable-horizontal-split-view'
				);
			}
		}

		if (init || this._state.splitSize !== previousState.splitSize) {
			document.documentElement.style.setProperty('--split-view-size', this._state.splitSize);
		}

		if (init || this._state.sidebarWidth !== previousState.sidebarWidth) {
			document.documentElement.style.setProperty('--sidebar-width', this._state.sidebarWidth + 'px');
		}

		if (init || this._state.bottomPlaceholderHeight !== previousState.bottomPlaceholderHeight) {
			let root = document.documentElement;
			root.style.setProperty('--bottom-placeholder-height', (this._state.bottomPlaceholderHeight || 0) + 'px');
		}

		if (init || this._state.toolbarPlaceholderWidth !== previousState.toolbarPlaceholderWidth) {
			let root = document.documentElement;
			root.style.setProperty('--toolbar-placeholder-width', this._state.toolbarPlaceholderWidth + 'px');
		}

		if (init || this._state.fontSize !== previousState.fontSize) {
			let root = document.documentElement;
			root.style.fontSize = this._state.fontSize + 'em';
		}

		if (init || this._state.freeze !== previousState.freeze) {
			if (this._state.freeze) {
				document.body.classList.add('freeze');
			}
			else {
				document.body.classList.remove('freeze');
			}
		}
	}

	disableSplitView() {
		this._updateState({ splitType: null });
	}

	toggleHorizontalSplit(enable) {
		if (enable === undefined) {
			enable = !this._state.splitType || this._state.splitType !== 'horizontal';
		}
		if (enable) {
			this._updateState({ splitType: 'horizontal' });
		}
		else {
			this.disableSplitView();
		}
	}

	toggleVerticalSplit(enable) {
		if (enable === undefined) {
			enable = !this._state.splitType || this._state.splitType !== 'vertical';
		}
		if (enable) {
			this._updateState({ splitType: 'vertical' });
		}
		else {
			this.disableSplitView();
		}
	}

	get splitType() {
		return this._state.splitType;
	}

	setTool(params) {
		if (this._state.readOnly && !['pointer', 'hand'].includes(params.type)) {
			return;
		}
		let tool = this._state.tool;
		if (params.type && tool.type !== params.type) {
			tool = this._tools[params.type];
		}
		for (let key in params) {
			tool[key] = params[key];
		}
		this._updateState({ tool });
		if (!['pointer', 'hand'].includes(tool.type)) {
			this.setSelectedAnnotations([]);
		}
	}

	toggleTool(type) {
		let tool = this._state.tool;
		if (tool.type === type) {
			this._updateState({ tool: this._tools.pointer });
		}
		else {
			this._updateState({ tool: this._tools[type] });
		}
		this.setSelectedAnnotations([]);
	}

	setFilter(filter) {
		this._annotationManager.setFilter(filter);
	}

	showAnnotations(enable) {
		this._updateState({ showAnnotations: enable });
	}

	setAutoDisableNoteTool(autoDisable) {
		this._updateState({ autoDisableNoteTool: autoDisable });
	}

	setAutoDisableTextTool(autoDisable) {
		this._updateState({ autoDisableTextTool: autoDisable });
	}

	setAutoDisableImageTool(autoDisable) {
		this._updateState({ autoDisableImageTool: autoDisable });
	}

	setColorScheme(colorScheme) {
		this._updateState({ colorScheme });
	}

	setReadOnly(readOnly) {
		// Also unset any active tool
		this._updateState({ readOnly, tool: this._tools['pointer'] });
	}

	toggleHandTool(enable) {
		if (enable === undefined) {
			enable = this._state.tool.type !== 'hand';
		}
		if (enable) {
			this.setTool({ type: 'hand' });
		} else {
			this.setTool({ type: 'pointer' });
		}
	}

	enableAddToNote(enable) {
		this._updateState({ enableAddToNote: enable });
	}

	setAnnotations(annotations) {
		this._annotationManager.setAnnotations(annotations);
	}

	unsetAnnotations(ids) {
		this._annotationManager.unsetAnnotations(ids);
	}

	openContextMenu(params) {
		this._onBringReaderToFront?.(true);
		this._updateState({ contextMenu: params });
		setTimeout(() => {
			window.focus();
			document.activeElement.blur();
		});
		return new Promise((resolve) => {
			this._contextMenuCloseResolve = resolve;
		});
	}

	closeContextMenu() {
		this._updateState({ contextMenu: null });
		this._focusManager.restoreFocus();
		this._onBringReaderToFront?.(false);
		document.querySelectorAll('.context-menu-open').forEach(x => x.classList.remove('context-menu-open'));
		this._contextMenuCloseResolve?.();
		this._contextMenuCloseResolve = null;
	}

	/**
	 * Text selected in the view the user last used. The position is in the
	 * document's annotation position format (e.g. PDF rects), even when the
	 * text is selected in Reading Mode
	 * @returns {Pick<import('./types').Annotation, 'text' | 'position' | 'pageLabel'> | null}
	 */
	getSelection() {
		let annotation = this._state[this._lastViewPrimary ? 'primaryViewSelectionPopup' : 'secondaryViewSelectionPopup']
			?.annotation;
		if (!annotation) {
			return null;
		}
		let { text, position, pageLabel } = annotation;
		return { text, position, pageLabel: pageLabel || undefined };
	}

	/**
	 * Where the user is in the view they last used, in the document's
	 * annotation position format, also in Reading Mode: { pageIndex } for
	 * PDFs, a selector for the first visible text for EPUBs and snapshots
	 * @returns {import('./types').SourcePosition | null}
	 */
	getCurrentPosition() {
		return this._lastView?.getCurrentPosition() ?? null;
	}

	/**
	 * @returns {Object | null}
	 */
	getSelectionPosition() {
		return this.getSelection()?.position ?? null;
	}

	_handleAppearanceChange(params) {
		// Only update the appearance of visible views, not hidden base/SDT views
		for (let view of [this._activePrimaryView, this._activeSecondaryView]) {
			view?.setAppearance?.(params);
		}
	}

	async _handleReadingModeEnabledChange(enabled) {
		try {
			// The toggle controls whichever split the user last interacted with
			await this._setReadingMode(this._lastViewPrimary || !this._secondaryView, enabled);
		}
		catch (e) {
			console.error(e);
			this.setErrorMessage(this._getString('reader-reading-mode-not-supported'));
			setTimeout(() => {
				this.setErrorMessage(null);
			}, 5000);
		}
	}

	// Serialize Reading Mode transitions so rapid toggles don't race (two
	// concurrent calls could otherwise both pass the !this[sdtViewKey] check
	// and create two overlay views)
	_setReadingMode(primary, enabled) {
		let apply = async () => {
			let sdtViewKey = primary ? '_primarySDTView' : '_secondarySDTView';
			let enabledStateKey = primary ? 'primaryReadingModeEnabled' : 'secondaryReadingModeEnabled';
			let baseView = primary ? this._primaryView : this._secondaryView;

			if (enabled && !this[sdtViewKey]) {
				this._updateState({ readingModeLoading: true });
				let sdt;
				try {
					sdt = await this._loadSDT();
				}
				finally {
					this._updateState({ readingModeLoading: false });
				}
				if (!sdt) {
					throw new Error('SDT unavailable');
				}
				let location = baseView?.getSDTLocation?.(sdt.structure) ?? null;

				if (baseView?._iframe) {
					baseView._iframe.style.visibility = 'hidden';
					baseView._iframe.style.position = 'absolute';
				}
				// The overlay replaces the outline with the SDT one -- keep
				// the base view's to restore once Reading Mode is off everywhere
				if (this._baseViewOutline === undefined) {
					this._baseViewOutline = this._state.outline;
				}
				this[sdtViewKey] = this._createView(primary, location, { sdt: true });
				this._updateState({ [enabledStateKey]: true });

				// Only text annotation tools work on the SDT overlay
				let enabledTypes = SDT_ANNOTATION_TYPES;
				this._annotationManager.setFilter({ enabledTypes });
				if (!enabledTypes.concat('pointer').includes(this._state.tool.type)) {
					this.setTool({ type: 'pointer' });
				}
			}
			else if (!enabled && this[sdtViewKey]) {
				this[sdtViewKey]._iframe?.remove();
				this[sdtViewKey].destroy();
				this[sdtViewKey] = null;

				if (baseView?._iframe) {
					baseView._iframe.style.visibility = '';
					baseView._iframe.style.position = '';
				}
				this._updateState({ [enabledStateKey]: false });
				if (!this._primarySDTView && !this._secondarySDTView) {
					this._annotationManager.setFilter({ enabledTypes: null });
					if (this._baseViewOutline !== undefined) {
						this._updateState({ outline: this._baseViewOutline });
						this._baseViewOutline = undefined;
					}
				}
			}
		};

		let next = Promise.resolve(this._readingModeQueue).then(apply);
		this._readingModeQueue = next.catch(() => {});
		return next;
	}

	/**
	 * Compute sortIndex and pageLabel for a source-format position.
	 * Used by the SDT overlay, which creates annotations in source format.
	 */
	_getSourceAnnotationMeta(position) {
		return this._primaryView?.getAnnotationMeta?.(position) ?? null;
	}

	_handleFindStateChange(primary, params) {
		this._updateState({ [primary ? 'primaryViewFindState' : 'secondaryViewFindState']: params });
	}

	_handleOverlayPopupClose(primary) {
		this._updateState({ [primary ? 'primaryViewOverlayPopup' : 'secondaryViewOverlayPopup']: null });
	}

	setTextSelectionAnnotationMode(mode) {
		if (!['highlight', 'underline'].includes(mode)) {
			throw new Error(`Invalid 'textSelectionAnnotationMode' value '${mode}'`);
		}
		this._updateState({ textSelectionAnnotationMode: mode });
		this._onTextSelectionAnnotationModeChange(mode);
	}

	// Announce info about current search result to screen readers.
	// FindState is updated multiple times while navigating between results
	// so debounce is used to fire only after the last update.
	a11yAnnounceSearchMessage = debounce((findStateResult) => {
		if (!findStateResult) return;
		let { index, total, currentPageLabel, currentSnippet } = findStateResult;
		if (total == 0) {
			this.setA11yMessage(this._getString('reader-phrase-not-found'));
			return;
		}
		let searchIndex = `${this._getString('reader-search-result-index')}: ${index + 1}.`;
		let totalResults = `${this._getString('reader-search-result-total')}: ${total}.`;
		let page = currentPageLabel ? `${this._getString('reader-page')}: ${currentPageLabel}.` : '';
		this.setA11yMessage(`${searchIndex} ${totalResults} ${page} ${currentSnippet || ''}`);
	}, 100);

	findNext(primary) {
		if (primary === undefined) {
			primary = this._lastViewPrimary;
		}
		this._getActiveView(primary)?.findNext();
	}

	findPrevious(primary) {
		if (primary === undefined) {
			primary = this._lastViewPrimary;
		}
		this._getActiveView(primary)?.findPrevious();
	}

	toggleAppearancePopup(open) {
		let key = 'appearancePopup';
		if (open === undefined) {
			open = !this._state[key];
		}
		this._updateState({ [key]: open });
		if (!open) {
			this._lastView.focus();
		}
	}

	/**
	 * Update UI-only Read Aloud state (popupOpen, annotationPopup, etc.)
	 * and push the composed view state to views.
	 */
	_updateReadAloudUIState(state) {
		// Ignore late changes due to event handlers after popup has closed
		if (!this._state.readAloudState.popupOpen && !state.popupOpen) {
			return;
		}
		this._updateState({ readAloudState: { ...this._state.readAloudState, ...state } });
	}

	/**
	 * Called when the manager's engine state changes.
	 * Pushes composed view state to views, updates savedPosition,
	 * reports status to Zotero, and triggers a React re-render.
	 */
	_onReadAloudEngineStateChanged() {
		let manager = this._readAloudManager;

		// Auto-activate once a voice is resolved and the popup is open
		// (but not during first-run, where the user picks a tier first)
		if (this._state.readAloudState.popupOpen
				&& !this._state.readAloudFirstRunPopup
				&& manager.selectedVoiceID
				&& !manager.active) {
			manager.activate();
			return;
		}

		// If the view has a selection target and we're unpausing, restart from
		// the selection
		if (!manager.paused && this._lastReadAloudPaused
				&& this._activePrimaryView?.hasReadAloudTarget) {
			manager.clearSegments();
			this._requestReadAloudSegments();
		}
		this._lastReadAloudPaused = manager.paused;

		// Update savedPosition when the active segment changes
		let activeSegment = manager.activeSegment;
		if (activeSegment && activeSegment !== this._lastReadAloudActiveSegment
				&& activeSegment.sourcePosition) {
			this._state.readAloudState.savedPosition = activeSegment.sourcePosition;
		}
		this._lastReadAloudActiveSegment = activeSegment;

		// Report active/paused status to Zotero
		let status = { active: manager.active, paused: manager.paused };
		if (!basicDeepEqual(status, this._lastReadAloudStatus)) {
			this._lastReadAloudStatus = status;
			this._onSetReadAloudStatus?.(status);
		}

		// Trigger React re-render so the popup reads fresh manager state.
		// Spread creates a new reference without changing content.
		this._updateState({
			readAloudState: { ...this._state.readAloudState },
		});
	}

	/**
	 * Compose a ReadAloudStateSnapshot from manager + UI state, and push to views.
	 */
	_pushReadAloudToViews() {
		let stateSnapshot = this._composeReadAloudStateSnapshot();
		for (let view of this._views) {
			view.setReadAloudState(stateSnapshot);
		}
	}

	_composeReadAloudStateSnapshot() {
		let manager = this._readAloudManager;
		return {
			popupOpen: this._state.readAloudState.popupOpen,
			active: manager.active,
			paused: manager.paused,
			segmentGranularity: manager.segmentGranularity,
			highlightGranularity: this._state.readAloudState.highlightGranularity,
			segments: manager.segments,
			activeSegment: manager.activeSegment,
			activeWordSourcePosition: this._computeActiveWordSourcePosition(manager),
			lastSkipGranularity: manager.lastSkipGranularity,
			annotationPopup: this._state.readAloudState.annotationPopup,
			lang: manager.lang || this._state.readAloudState.lang,
		};
	}

	_computeActiveWordSourcePosition(manager) {
		let segment = manager.activeSegment;
		let timestamp = manager.activeTimestamp;
		if (!segment || !timestamp || !this._readAloudSegments || !this._sdt) {
			return null;
		}
		let spans = this._readAloudSegments.getWordTextSpans(segment, timestamp.charStart, timestamp.charEnd);
		return this._sdt.mapper.textNodeSpansToSourcePosition(spans);
	}

	setReadAloudHighlightGranularity(granularity) {
		if (!['paragraph', 'sentence', 'word'].includes(granularity)
				|| this._state.readAloudState.highlightGranularity === granularity) {
			return;
		}
		this._updateState({
			readAloudState: { ...this._state.readAloudState, highlightGranularity: granularity },
		});
		if (granularity === 'word') {
			this._readAloudManager.syncActiveWordToPlayback();
		}
	}

	/**
	 * Get a reader for the document's SDT pack. Caches after success.
	 * @returns {Promise<StructuredDocumentTextPackReader | null>}
	 */
	async getSDTReader() {
		if (this._sdtDocumentSession) {
			return this._sdtDocumentSession.getReader();
		}
		if (!this._getSDTPack) {
			return null;
		}
		if (!this._sdtReaderPromise) {
			this._sdtReaderPromise = (async () => {
				let reportedProgress = false;
				let result;
				try {
					result = await this._getSDTPack({
						onProgress: (progress) => {
							reportedProgress = true;
							this._updateState({ sdtProgress: progress });
						},
					});
				}
				finally {
					if (reportedProgress) {
						this._updateState({ sdtProgress: null });
					}
				}
				if (!result?.ok) {
					// Could be a transient failure
					// Clear the promise so another call to getSDTReader() retries
					console.warn('SDT pack unavailable:', result?.reason);
					this._sdtReaderPromise = null;
					return null;
				}
				if (result.packVersion !== SDT_PACK_VERSION
						|| result.schemaMajorVersion !== Number(SDT_SCHEMA_VERSION.split('.')[0])) {
					console.warn('Unsupported SDT pack version', result.packVersion, result.schemaMajorVersion);
					this._sdtReaderPromise = null;
					return null;
				}
				let bytes = new Uint8Array(result.bytes);
				let source = {
					byteLength: bytes.byteLength,
					read: async (offset, length) => bytes.buffer.slice(
						bytes.byteOffset + offset,
						bytes.byteOffset + offset + length
					),
				};
				return openStructuredDocumentTextPack(source, {
					inflate: b => pako.inflateRaw(b),
				});
			})().catch((e) => {
				// Don't cache transport errors, so the next invocation retries
				this._sdtReaderPromise = null;
				console.warn('Failed to load SDT pack', e);
				return null;
			});
		}
		return this._sdtReaderPromise;
	}

	// Materialize the full SDT only for existing full-document consumers such
	// as Reading Mode and Read Aloud. Basic PDF semantics remain page-lazy.
	async _loadSDT() {
		if (this._sdt) {
			return this._sdt;
		}
		if (this._sdtDocumentSession) {
			let sdt = await this._sdtDocumentSession.getDocument();
			if (sdt && this._sdt !== sdt) {
				this._sdt = sdt;
				this._primaryView?.startSDT();
				this._secondaryView?.startSDT();
			}
			return sdt;
		}
		if (!this._sdtPromise) {
			this._sdtPromise = (async () => {
				let reader = await this.getSDTReader();
				if (!reader) {
					return null;
				}
				let structure = await reader.materialize();
				this._sdt = {
					structure,
					mapper: createPositionMapper(structure),
				};
				return this._sdt;
			})().catch((e) => {
				this._sdtPromise = null;
				console.warn('Failed to load SDT', e);
				return null;
			});
		}
		return this._sdtPromise;
	}

	async _requestReadAloudSegments() {
		let manager = this._readAloudManager;
		let granularity = manager.segmentGranularity;
		if (!granularity) {
			return;
		}

		let sdt = await this._loadSDT();
		if (!sdt || !manager.active || manager.segmentGranularity !== granularity) {
			return;
		}

		if (!manager.lang) {
			manager.setLanguage(getSDTLang(sdt.structure));
		}
		this._readAloudSegments = buildSDTReadAloudSegments(sdt.structure, granularity, manager.lang);
		let segments = this._readAloudSegments.segments;
		if (!segments.length) {
			manager.clearSegments();
			return;
		}
		this._materializeSourcePositions(segments);

		let position = this._captureReadAloudStart();
		let backwardStopIndex = position
			? this._findReadAloudStartIndex(segments, position)
			: this._findFirstVisibleSegmentIndex(segments);
		manager.setSegments(segments, backwardStopIndex, null);
	}

	// Selection > explicit target > persisted savedPosition. Selection and
	// target are consumed as side effects. savedPosition only applies if
	// the user hasn't scrolled too far away.
	_captureReadAloudStart() {
		let view = this._lastView;
		let selectionPosition = view?.getSelectionPosition?.();
		if (selectionPosition) {
			view.clearSelection?.();
			return selectionPosition;
		}
		let target = this._readAloudManager.consumeTargetPosition();
		if (target) {
			return target;
		}
		let saved = this._state.readAloudState.savedPosition;
		if (saved && this._activePrimaryView?.isPositionNearView?.(saved)) {
			return saved;
		}
		return null;
	}

	// Materialize sourcePosition and paragraphSourcePosition on each segment,
	// so views only have to display them
	_materializeSourcePositions(segments) {
		let mapper = this._sdt.mapper;
		let readAloudSegments = this._readAloudSegments;
		if (!readAloudSegments) {
			return;
		}
		let paragraphStartIndex = 0;
		for (let i = 0; i < segments.length; i++) {
			let segment = segments[i];
			segment.sourcePosition = mapper.textNodeSpansToSourcePosition(
				readAloudSegments.getSegmentTextSpans(segment)
			);
			if (segment.anchor === 'paragraphStart') {
				paragraphStartIndex = i;
			}
			if (i + 1 >= segments.length || segments[i + 1].anchor === 'paragraphStart') {
				let paragraphSourcePosition = mapper.textNodeSpansToSourcePosition(
					readAloudSegments.getParagraphTextSpans(segments[paragraphStartIndex])
				);
				for (let j = paragraphStartIndex; j <= i; j++) {
					segments[j].paragraphSourcePosition = paragraphSourcePosition;
				}
			}
		}
	}

	_findReadAloudStartIndex(segments, targetPosition) {
		let sdtPosition;
		if (isSDTPosition(targetPosition)) {
			sdtPosition = targetPosition;
		}
		else {
			sdtPosition = this._sdt?.mapper.sourceToSDTPosition(targetPosition);
		}
		if (!sdtPosition) {
			return null;
		}
		return findSegmentIndexForSDTPosition(segments, sdtPosition);
	}

	// Find the first segment within the top-level block the user is looking at
	_findFirstVisibleSegmentIndex(segments) {
		let view = this._activePrimaryView;
		let blockIndex = view?.getVisibleBlockIndex?.(this._sdt.structure);
		if (Number.isInteger(blockIndex)) {
			let index = findSegmentIndexForSDTPosition(segments, { start: [blockIndex], end: [blockIndex] });
			if (index !== null) {
				return index;
			}
		}
		return 0;
	}

	/**
	 * Create an annotation spanning the given Read Aloud segments, in the
	 * source document's coordinate system.
	 */
	_addAnnotationFromReadAloudSegments(segments, init) {
		if (!segments.length || !this._sdt || !this._readAloudSegments) {
			return null;
		}
		let sourcePosition = this._sdt.mapper.textNodeSpansToSourcePosition(
			this._readAloudSegments.getSegmentsTextSpans(segments)
		);
		if (!sourcePosition) {
			return null;
		}
		let meta = this._getSourceAnnotationMeta(sourcePosition);
		if (!meta) {
			return null;
		}
		return this._annotationManager.addAnnotation({
			...init,
			position: sourcePosition,
			text: segments.map(s => s.text).join(' '),
			sortIndex: meta.sortIndex,
			pageLabel: meta.pageLabel,
		});
	}

	_syncPersistedVoicesToManager() {
		let manager = this._readAloudManager;
		let lang = manager.lang;
		if (!lang) return;
		let resolvedLang = resolveLanguage(lang, [...this._state.readAloudVoices.keys()]);
		let persisted = resolvedLang ? this._state.readAloudVoices.get(resolvedLang) : {};
		manager.applyPersistedVoices(persisted || {});
		if (persisted?.speed) {
			manager.setSpeed(persisted.speed);
		}
	}

	_resetReadAloudSegmentState() {
		this._state.readAloudState.segmentAnnotations = new Map();
	}

	_lockPositionToReadAloud() {
		this._lastView?.lockPositionToReadAloud();
	}

	openVoicePreferences() {
		let url = getVoicePreferencesURL();
		if (url) {
			this._onOpenLink(url);
		}
	}

	toggleReadAloudPopup(popupOpen) {
		if (!this._enableReadAloud) {
			return;
		}
		if (popupOpen === undefined) {
			popupOpen = !this._state.readAloudState.popupOpen;
		}
		if (popupOpen) {
			this._updateState({
				readAloudFirstRunPopup: !this._state.readAloudVoices.size,
			});
			this._updateReadAloudUIState({
				popupOpen: true,
			});
			this._prepareReadAloud();
		}
		else {
			this._readAloudManager.deactivate();
			this._resetReadAloudSegmentState();
			this._updateState({
				readAloudFirstRunPopup: false,
			});
			this._updateReadAloudUIState({
				popupOpen: false,
				annotationPopup: null,
			});
		}
	}

	toggleReadAloudPaused(paused = undefined) {
		if (!this._enableReadAloud) {
			return;
		}
		if (!this._readAloudManager.active) {
			return;
		}
		if (paused === undefined) {
			paused = !this._readAloudManager.paused;
		}
		if (!paused) {
			this._lockPositionToReadAloud();
		}
		if (paused) {
			this._readAloudManager.pause();
		}
		else {
			this._readAloudManager.play();
		}
	}

	startReadAloudAtPosition(position = null) {
		if (!this._enableReadAloud) {
			return;
		}
		position ||= this.getSelectionPosition();
		// If already active with segments, jump
		if (this._readAloudManager.active && this._readAloudManager.segments) {
			this._lockPositionToReadAloud();
			if (position) {
				this._readAloudManager.jumpTo(position);
			}
			else {
				this._readAloudManager.play();
			}
		}
		else {
			// Not yet active: Open popup and start with target position.
			// Store targetPosition on the manager so it's included when
			// the view state is composed for initial segment computation.
			this._readAloudManager.setTargetPosition(position);
			if (this._state.readAloudState.savedPosition && !position) {
				this._readAloudManager.setTargetPosition(this._state.readAloudState.savedPosition);
			}
			this._resetReadAloudSegmentState();
			this._updateReadAloudUIState({ popupOpen: true });
			this._prepareReadAloud();
		}
	}

	// Load voices and, once the SDT is ready, set the document language from
	// its metadata/content so voice resolution can proceed
	_prepareReadAloud() {
		this._readAloudManager.loadVoices(this._state.loggedIn);
		this._syncPersistedVoicesToManager();
		this._loadSDT().then((sdt) => {
			if (sdt && !this._readAloudManager.lang) {
				let lang = getSDTLang(sdt.structure);
				this._readAloudManager.setLanguage(lang);
				this._updateReadAloudUIState({ lang });
				this._syncPersistedVoicesToManager();
			}
		});
	}

	_setReadAloudVoice({ lang, region, voice, speed, tier }) {
		this._onSetReadAloudVoice({ lang, region, voice, speed, tier });
		let existing = this._state.readAloudVoices.get(lang) || {};
		let tierVoices = { ...existing.tierVoices };
		if (tier) {
			// Push to the end of the object
			delete tierVoices[tier];
			tierVoices[tier] = voice;
		}
		this._updateState({
			readAloudFirstRunPopup: false,
			readAloudVoices: new Map([
				...this._state.readAloudVoices,
				[lang, { region, voice, speed, tierVoices }],
			]),
			readAloudState: {
				...this._state.readAloudState,
				lang,
			},
		});
		// If the manager isn't active yet (first-run popup flow), sync
		// persisted voices so it can resolve, then activate.
		// When already active, the manager already has the right voice --
		// don't re-sync (which would nuke and recreate the controller).
		if (!this._readAloudManager.active) {
			this._readAloudManager.setLanguage(lang);
			this._syncPersistedVoicesToManager();
			if (this._readAloudManager.selectedVoiceID) {
				this._readAloudManager.activate();
			}
		}
	}

	setReadAloudVoices(readAloudVoices) {
		this._updateState({ readAloudVoices: new Map(Object.entries(readAloudVoices)) });
	}

	addAnnotationFromReadAloudSegment(segment, type) {
		let { annotationPopup: popup, segmentAnnotations } = this._state.readAloudState;
		let segments = this._readAloudManager.segments;
		// If the annotation popup is already open, just change the type if specified
		if (popup) {
			if (type) {
				this.setReadAloudAnnotationType(type);
			}
			return;
		}

		let segmentIndex = segments ? segments.indexOf(segment) : -1;
		// Check if this segment already has an annotation
		let existingAnnotationID = segmentAnnotations.get(segmentIndex);
		let existingAnnotation = existingAnnotationID && this._annotationManager._getAnnotationByID(existingAnnotationID);

		if (existingAnnotation) {
			// Find the segment range for this annotation
			let startSegmentIndex = segmentIndex;
			let endSegmentIndex = segmentIndex;
			for (let [idx, annID] of segmentAnnotations) {
				if (annID === existingAnnotationID) {
					startSegmentIndex = Math.min(startSegmentIndex, idx);
					endSegmentIndex = Math.max(endSegmentIndex, idx);
				}
			}
			this._updateReadAloudUIState({
				annotationPopup: {
					annotation: existingAnnotation,
					baseSegmentIndex: segmentIndex,
					startSegmentIndex,
					endSegmentIndex,
					segments,
				}
			});
			this._lastView.navigate({ annotationID: existingAnnotation.id });
			return;
		}

		// If an old annotation was deleted, clean up stale mappings
		if (existingAnnotationID) {
			for (let [idx, annID] of segmentAnnotations) {
				if (annID === existingAnnotationID) {
					segmentAnnotations.delete(idx);
				}
			}
		}

		let annotation = this._addAnnotationFromReadAloudSegments(
			[segment],
			{
				type: type || this._tools[this._state.textSelectionAnnotationMode].type,
				color: ['highlight', 'underline'].includes(this._state.tool.type)
					? this._state.tool.color
					: ANNOTATION_COLORS[0][1],
			},
		);
		if (annotation && segments && segmentIndex >= 0) {
			segmentAnnotations.set(segmentIndex, annotation.id);
			this._updateReadAloudUIState({
				annotationPopup: {
					annotation,
					baseSegmentIndex: segmentIndex,
					startSegmentIndex: segmentIndex,
					endSegmentIndex: segmentIndex,
					segments,
				}
			});
			this._lastView.navigate({ annotationID: annotation.id });
		}
	}

	_updateReadAloudAnnotation(newBaseIndex, newStartIndex, newEndIndex) {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		let { annotation, startSegmentIndex, endSegmentIndex, segments } = popup;
		let { segmentAnnotations } = this._state.readAloudState;
		// Get updated annotation data
		annotation = this._annotationManager._getAnnotationByID(annotation.id);
		if (!annotation) {
			return;
		}

		// Clean up segment mappings in the old range
		for (let i = startSegmentIndex; i <= endSegmentIndex; i++) {
			segmentAnnotations.delete(i);
		}
		// Delete the old annotation
		this._annotationManager.deleteAnnotations([annotation.id]);
		// And create a new one across the new range
		let segmentsInRange = segments.slice(newStartIndex, newEndIndex + 1);
		let newAnnotation = this._addAnnotationFromReadAloudSegments(
			segmentsInRange,
			{
				type: annotation.type,
				color: annotation.color,
				comment: annotation.comment,
			},
		);
		if (newAnnotation) {
			// Add segment mappings across the new range
			for (let i = newStartIndex; i <= newEndIndex; i++) {
				segmentAnnotations.set(i, newAnnotation.id);
			}
			this._updateReadAloudUIState({
				annotationPopup: {
					annotation: newAnnotation,
					baseSegmentIndex: newBaseIndex,
					startSegmentIndex: newStartIndex,
					endSegmentIndex: newEndIndex,
					segments,
				}
			});
			this._lastView.navigate({ annotationID: newAnnotation.id }, { block: 'center', ifNeeded: false });
		}
	}

	moveReadAloudAnnotation(direction, accelerate) {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		let { baseSegmentIndex, segments } = popup;
		let delta = accelerate ? 5 : 1;
		let newIndex = direction === 'prev' ? baseSegmentIndex - delta : baseSegmentIndex + delta;
		newIndex = Math.max(0, Math.min(newIndex, segments.length - 1));
		this._updateReadAloudAnnotation(newIndex, newIndex, newIndex);
	}

	extendReadAloudAnnotation(direction) {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		let { baseSegmentIndex, startSegmentIndex, endSegmentIndex, segments } = popup;

		let newStartIndex = startSegmentIndex;
		let newEndIndex = endSegmentIndex;

		if (direction === 'prev') {
			// Alt+Left: shrink backward if extended forward, else extend backward
			if (endSegmentIndex > baseSegmentIndex) {
				newEndIndex = endSegmentIndex - 1;
			}
			else if (startSegmentIndex > 0) {
				newStartIndex = startSegmentIndex - 1;
			}
			else {
				return;
			}
		}
		else {
			// Alt+Right: shrink forward if extended backward, else extend forward
			// eslint-disable-next-line no-lonely-if
			if (startSegmentIndex < baseSegmentIndex) {
				newStartIndex = startSegmentIndex + 1;
			}
			else if (endSegmentIndex < segments.length - 1) {
				newEndIndex = endSegmentIndex + 1;
			}
			else {
				return;
			}
		}

		this._updateReadAloudAnnotation(baseSegmentIndex, newStartIndex, newEndIndex);
	}

	dismissReadAloudAnnotationPopup() {
		this._updateReadAloudUIState({ annotationPopup: null });
	}

	deleteReadAloudAnnotation() {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		let { startSegmentIndex, endSegmentIndex } = popup;
		let { segmentAnnotations } = this._state.readAloudState;
		// Clear segment mappings
		for (let i = startSegmentIndex; i <= endSegmentIndex; i++) {
			segmentAnnotations.delete(i);
		}
		this._annotationManager.deleteAnnotations([popup.annotation.id]);
		this._updateReadAloudUIState({ annotationPopup: null });
	}

	setReadAloudAnnotationColor(color) {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		this._annotationManager.updateAnnotations([{
			id: popup.annotation.id,
			color,
		}]);
		this._updateReadAloudUIState({
			annotationPopup: {
				...popup,
				annotation: this._annotationManager._getAnnotationByID(popup.annotation.id),
			}
		});
	}

	setReadAloudAnnotationType(type) {
		let popup = this._state.readAloudState.annotationPopup;
		if (!popup) {
			return;
		}
		this._annotationManager.updateAnnotations([{
			id: popup.annotation.id,
			type,
		}]);
		this._updateReadAloudUIState({
			annotationPopup: {
				...popup,
				annotation: this._annotationManager._getAnnotationByID(popup.annotation.id),
			}
		});
	}

	toggleFindPopup({ primary, open } = {}) {
		if (primary === undefined) {
			primary = this._lastViewPrimary;
		}
		let key = primary ? 'primaryViewFindState' : 'secondaryViewFindState';
		let prevFindState = this._state[key];
		if (open === undefined) {
			open = !prevFindState.popupOpen;
		}
		let findState = { ...prevFindState, popupOpen: open };
		if (!prevFindState.popupOpen) {
			findState.active = false;
			findState.result = null;
		}
		this._updateState({ [key]: findState });
		if (open) {
			setTimeout(() => {
				let selector = (primary ? '.primary-view' : '.secondary-view') + ' .find-popup input';
				document.querySelector(selector)?.select();
				document.querySelector(selector)?.focus();
			}, 100);
		}
	}

	_sidebarScrollAnnotationIntoViev(id) {
		this._readerRef.current.sidebarScrollAnnotationIntoView(id);
	}

	_sidebarEditAnnotationText(id) {
		this._readerRef.current.sidebarEditAnnotationText(id);
	}

	_getString(name, args) {
		return getLocalizedString(name, args);
	}

	_createView(primary, location, { sdt = false } = {}) {
		let view;

		let container = primary ? this._primaryViewContainer : this._secondaryViewContainer;

		let onSetThumbnails = (thumbnails) => {
			this._updateState({ thumbnails });
		};

		let onSetOutline = (outline) => {
			this._updateState({ outline });
		};

		let onSetPageLabels = (pageLabels) => {
			this._updateState({ pageLabels });
		};

		let onChangeViewState = debounce((state) => {
			let stateKey = primary ? 'primaryViewState' : 'secondaryViewState';
			let previousState = this._state[stateKey];
			// The base view and the Reading Mode view each report only their
			// own part of the state
			if (sdt) {
				// Nothing to save until the base view has reported a position
				if (!previousState) {
					return;
				}
				state = { ...previousState, sdtViewState: state };
			}
			else if (previousState?.sdtViewState) {
				state = { ...state, sdtViewState: previousState.sdtViewState };
			}
			this._updateState({ [stateKey]: state });
			if (!primary) {
				let { splitType, splitSize } = this._state;
				state = { ...state, splitType, splitSize };
			}
			// Include lastReadAloudPosition in the view state so Zotero can
			// persist it as a synced setting. If the user has scrolled too far
			// from the saved position, clear the synced setting.
			if (primary) {
				let { savedPosition } = this._state.readAloudState;
				let lastReadAloudPosition = savedPosition ?? null;
				if (lastReadAloudPosition
						&& !this._activePrimaryView?.isPositionNearView?.(lastReadAloudPosition)) {
					lastReadAloudPosition = null;
				}
				state = { ...state, lastReadAloudPosition };
			}
			this._onChangeViewState(state, primary);
		}, DEBOUNCE_STATE_CHANGE);

		let onChangeViewStats = debounce((stats) => {
			let stateKey = primary ? 'primaryViewStats' : 'secondaryViewStats';
			// While the SDT overlay is active, page numbers and progress keep
			// coming from the base view (which the overlay scroll-syncs), and
			// everything else from the overlay
			let sdtViewActive = !!(primary ? this._primarySDTView : this._secondarySDTView);
			if (sdtViewActive) {
				let merged = { ...this._state[stateKey] };
				for (let key in stats) {
					if (BASE_VIEW_STATS_KEYS.has(key) === !sdt) {
						merged[key] = stats[key];
					}
				}
				stats = merged;
			}
			this._updateState({ [stateKey]: stats });
		}, DEBOUNCE_STATS_CHANGE, { maxWait: DEBOUNCE_STATS_CHANGE });

		let onAddAnnotation = (annotation, select) => {
			annotation = this._annotationManager.addAnnotation(annotation);
			// Can be null when the file is read-only
			if (!annotation) {
				return null;
			}
			// Tell screen readers the annotation was added after focus is settled
			setTimeout(() => {
				let annotationType = getLocalizedString(`reader-${annotation.type}-annotation`);
				let msg = getLocalizedString('reader-a11y-annotation-created', { type: annotationType });
				this.setA11yMessage(msg);
			}, 100);
			if (select) {
				this.setSelectedAnnotations([annotation.id], true);
			}
			if (
				annotation.type === 'note' && this._state.autoDisableNoteTool
				|| annotation.type === 'text' && this._state.autoDisableTextTool
				|| annotation.type === 'image' && this._state.autoDisableImageTool
			) {
				this.setTool({ type: 'pointer' });
			}
			return annotation;
		};

		let onUpdateAnnotations = (annotations) => {
			this._annotationManager.updateAnnotations(annotations);
		};

		let onDeleteAnnotations = (ids) => {
			this._annotationManager.deleteAnnotations(ids);
		};

		let onOpenLink = (url) => {
			this._onOpenLink(url);
		};

		let onFocus = () => {
			this.focusView(primary);
			// A workaround for Firefox/Zotero because iframe focusing doesn't trigger 'focusin' event
			this._focusManager._closeFindPopupIfEmpty();
		};

		let onRequestPassword = () => {
			if (primary) {
				this._updateState({ passwordPopup: {} });
			}
		};

		let onOpenAnnotationContextMenu = (params) => {
			this._onOpenContextMenu(createAnnotationContextMenu(this, params));
		};

		let onOpenViewContextMenu = (params) => {
			// Trigger view context menu after focus even fires and focuses the current view
			setTimeout(() => this._onOpenContextMenu(createViewContextMenu(this, params)));
		};

		let onSetSelectionPopup = (selectionPopup) => {
			this._updateState({ [primary ? 'primaryViewSelectionPopup' : 'secondaryViewSelectionPopup']: selectionPopup });
		};

		let onSetAnnotationPopup = (annotationPopup) => {
			this._updateState({ [primary ? 'primaryViewAnnotationPopup' : 'secondaryViewAnnotationPopup']: annotationPopup });
		};

		let onSetOverlayPopup = (overlayPopup) => {
			this._updateState({ [primary ? 'primaryViewOverlayPopup' : 'secondaryViewOverlayPopup']: overlayPopup });
		};

		let onSetFindState = (params) => {
			this._updateState({ [primary ? 'primaryViewFindState' : 'secondaryViewFindState']: params });
			this.a11yAnnounceSearchMessage(params.result);
		};

		let onSetReadAloudState = (params) => {
			if (typeof params.lang === 'string' && params.lang.includes('-')) {
				console.warn(`View tried to set Read Aloud lang to tag containing region: ${params.lang}. Return only the bare language.`);
				params.lang = params.lang.replace(/-.*$/, '');
			}
			// Route view outputs to the appropriate owner:

			// targetPosition: manager (imperative jump)
			if (params.targetPosition && this._readAloudManager.active && this._readAloudManager.segments) {
				this._readAloudManager.jumpTo(params.targetPosition);
			}
			// lang: manager and readAloudState (for rendering gate)
			if (params.lang && !this._readAloudManager.lang) {
				this._readAloudManager.setLanguage(params.lang);
				this._updateReadAloudUIState({ lang: params.lang });
				this._syncPersistedVoicesToManager();
			}
		};

		let onSelectAnnotations = (ids, triggeringEvent) => {
			this.setSelectedAnnotations(ids, true, triggeringEvent);
		};

		let onTabOut = (reverse) => {
			this._focusManager.tabToGroup(reverse);
		};

		let onKeyDown = (event) => {
			this._keyboardManager.handleViewKeyDown(event);
		};

		let onKeyUp = (event) => {
			this._keyboardManager.handleViewKeyUp(event);
		};

		let onSetZoom = this._onSetZoom && ((iframe, zoom) => {
			this._onSetZoom(iframe, zoom);
		});

		let onEPUBEncrypted = () => {
			this.setErrorMessage(this._getString('reader-epub-encrypted'));
		};

		let onFocusAnnotation = (annotation) => {
			if (!annotation) return;
			// Announce the link url
			if (annotation.type == 'external-link') {
				this.setA11yMessage(annotation.url);
				return;
			}
			// Announce the content of a focused citation
			if (annotation.type == 'citation') {
				this.setA11yMessage(`${annotation.references.map(r => r.text).join('')}`);
				return;
			}
			// Announce the type and content of annotations added by the user
			let annotationType = this._getString(`reader-${annotation.type}-annotation`);
			let annotationContent = `${annotationType}. ${annotation.text || annotation.comment}`;
			this.setA11yMessage(annotationContent);
		};

		let data;
		if (this._type === 'pdf') {
			data = this._data;
		}
		else if (this._primaryView) {
			data = this._primaryView.getData();
		}
		else {
			data = this._data;
			delete this._data;
		}

		let common = {
			primary,
			container,
			data,
			platform: this._platform,
			readOnly: this._state.readOnly,
			preview: this._preview,
			tools: this._tools, // Read-only. Useful for retrieving properties (e.g., size, color) from an inactive tool
			tool: this._state.tool,
			selectedAnnotationIDs: this._state.selectedAnnotationIDs,
			annotations: this._state.annotations.filter(x => !x._hidden),
			outline: this._state.outline,
			showAnnotations: this._state.showAnnotations,
			lightTheme: this._state.lightTheme,
			darkTheme: this._state.darkTheme,
			colorScheme: this._state.colorScheme,
			hoverPreviewMode: this._state.hoverPreviewMode,
			readAloudState: this._composeReadAloudStateSnapshot(),
			findState: this._state[primary ? 'primaryViewFindState' : 'secondaryViewFindState'],
			viewState: this._state[primary ? 'primaryViewState' : 'secondaryViewState'],
			location,
			onChangeViewState,
			onChangeViewStats,
			onSetDataTransferAnnotations: this._handleSetDataTransferAnnotations.bind(this),
			onAddAnnotation,
			onUpdateAnnotations,
			onOpenLink,
			onFocus,
			onOpenAnnotationContextMenu,
			onOpenViewContextMenu,
			onSetSelectionPopup,
			onSetAnnotationPopup,
			onSetOverlayPopup,
			onSetFindState,
			onSetReadAloudState,
			onSetOutline,
			onSelectAnnotations,
			onTabOut,
			onKeyDown,
			onKeyUp,
			onFocusAnnotation,
			getLocalizedString
		};

		if (sdt) {
			let getBlockCrops;
			if (this._type === 'pdf') {
				let baseView = primary ? this._primaryView : this._secondaryView;
				getBlockCrops = baseView?.createSDTBlockCropProvider?.(this._sdt.structure);
			}
			view = new SDTView({
				...common,
				fontFamily: this._state.fontFamily,
				hyphenate: this._state.hyphenate,
				viewState: this._state[primary ? 'primaryViewState' : 'secondaryViewState']?.sdtViewState ?? {},
				data: {
					structure: this._sdt.structure,
					mapper: this._sdt.mapper,
					paged: this._type === 'pdf',
					getSourceAnnotationMeta: position => this._getSourceAnnotationMeta(position),
					syncBaseView: (blockIndex) => {
						let baseView = primary ? this._primaryView : this._secondaryView;
						baseView?.navigateToSDTBlock?.(this._sdt.structure, blockIndex);
					},
					getImageForBlock: (blockRef) => {
						let baseView = primary ? this._primaryView : this._secondaryView;
						return baseView?.getSDTBlockImage?.(this._sdt.structure, blockRef)
							?? Promise.resolve(null);
					},
					getBlockCrops,
				},
			});
		}
		else if (this._type === 'pdf') {
			// One temporary Z10 link scan for both full desktop PDF panes.
			if (primary && !this._preview && (this._platform === 'zotero' || (window.dev && !this._platform))) {
				this._pdfLinkScan = Promise.withResolvers();
			}
			view = new PDFView({
				...common,
				linkScan: this._pdfLinkScan,
				password: this._password,
				pageLabels: this._state.pageLabels,
				createSDTIntegration: this._sdtDocumentSession
					? ({ documentData, search }) => new PDFSDTIntegration({
						session: this._sdtDocumentSession,
						documentData,
						search,
					})
					: null,
				onRequestPassword,
				onSetThumbnails,
				onSetPageLabels,
				onDeleteAnnotations // For complete ink erase
			});

			if (primary) {
				initPDFPrintService({
					onProgress: (percent) => {
						this._handleSetPrintPopup({ percent });
					},
					onFinish: () => {
						this._handleSetPrintPopup(null);
					},
					pdfView: view
				});
			}
		} else if (this._type === 'epub') {
			view = new EPUBView({
				...common,
				fontFamily: this._state.fontFamily,
				hyphenate: this._state.hyphenate,
				onEPUBEncrypted,
			});
		} else if (this._type === 'snapshot') {
			view = new SnapshotView({
				...common,
				onSetZoom
			});
		}

		if (primary) {
			view.initializedPromise.then((initialized) => {
				if (initialized !== false && this._getActiveView(true) === view) {
					view.focus();
				}
			});
		}

		// The reader can already be suspended when a view is created (e.g. a
		// large document that finishes loading in a hidden tab only after the
		// suspension timeout)
		if (this._suspended) {
			view.setSuspended?.(true);
		}

		return view;
	}

	setErrorMessage(errorMessage) {
		this._updateState({ errorMessage });
	}

	// Set content of aria-live container that screen readers will announce
	setA11yMessage(a11yMessage) {
		// Voiceover won't announce messages inserted via <div id="a11yAnnouncement" aria-live="polite">{state.a11yMessage}</div>
		// but setting .innerText does work. Likely due to either voiceover bug or not full aria-live support by firefox.
		document.getElementById("a11yAnnouncement").innerText = a11yMessage;
	}

	getUnsavedAnnotations() {

	}

	deleteAnnotations(ids) {
		if (ids.length > 1) {
			if (!this._onConfirm(
				this._getString('reader-prompt-delete-annotations-title'),
				this._getString('reader-prompt-delete-annotations-text', { count: ids.length }),
				this._getString('general-delete')
			)) {
				return 0;
			}
		}
		let selectedAnnotationIDs = this._state.selectedAnnotationIDs.filter(id => !ids.includes(id));
		this._updateState({
			selectedAnnotationIDs,
			primaryViewAnnotationPopup: null,
			secondaryViewAnnotationPopup: null,
		});
		return this._annotationManager.deleteAnnotations(ids);
	}

	convertAnnotations(ids, type) {
		this._annotationManager.convertAnnotations(ids, type);
	}

	mergeAnnotations(ids) {
		return this._annotationManager.mergeAnnotations(ids);
	}

	get canUndo() {
		return this._annotationManager.canUndo;
	}

	get canRedo() {
		return this._annotationManager.canRedo;
	}

	/**
	 * @returns {boolean} Whether a change was reverted
	 */
	undo() {
		if (!this._annotationManager.undo()) {
			return false;
		}
		this.setSelectedAnnotations([]);
		return true;
	}

	/**
	 * @returns {boolean} Whether a change was reapplied
	 */
	redo() {
		if (!this._annotationManager.redo()) {
			return false;
		}
		this.setSelectedAnnotations([]);
		return true;
	}

	/**
	 * @param {BufferSource} metadata
	 * @returns {{ count: number, lastModified?: Date }}
	 */
	getKOReaderAnnotationStats(metadata) {
		this._ensureType('epub');
		return this._primaryView.getKOReaderAnnotationStats(metadata);
	}

	/**
	 * @param {BufferSource} metadata
	 */
	importAnnotationsFromKOReaderMetadata(metadata) {
		this._ensureType('epub');
		this._primaryView.importAnnotationsFromKOReaderMetadata(metadata);
	}

	/**
	 * @param {string} metadata
	 * @returns {{ count: number, lastModified?: Date }}
	 */
	getCalibreAnnotationStats(metadata) {
		this._ensureType('epub');
		return this._primaryView.getCalibreAnnotationStats(metadata);
	}

	/**
	 * @param {string} metadata
	 */
	importAnnotationsFromCalibreMetadata(metadata) {
		this._ensureType('epub');
		this._primaryView.importAnnotationsFromCalibreMetadata(metadata);
	}

	/**
	 * Trigger copying inside the currently focused iframe or the main window
	 */
	copy() {
		let { activeElement } = document;
		if (activeElement.nodeName === 'IFRAME' && activeElement.contentWindow) {
			activeElement.contentWindow.document.execCommand("copy");
		}
		else {
			document.execCommand("copy");
		}
	}

	zoomIn() {
		this._lastView.zoomIn();
	}

	zoomOut() {
		this._lastView.zoomOut();
	}

	zoomReset() {
		this._lastView.zoomReset();
	}

	zoomAuto() {
		this._ensureType('pdf');
		this._lastView.zoomAuto();
	}

	zoomPageWidth() {
		this._ensureType('pdf');
		this._lastView.zoomPageWidth();
	}

	zoomPageHeight() {
		this._ensureType('pdf');
		this._lastView.zoomPageHeight();
	}

	async navigate(location, options) {
		let view;
		let initialized;
		do {
			view = this._lastView;
			if (!view) {
				return;
			}
			initialized = await view.initializedPromise;
		} while (this._lastView !== view);
		if (initialized === false) {
			return;
		}
		// Select the annotation instead of just navigating when navigation is triggered externally
		if (
			location.annotationID
			&& this._state.annotations.find(x => x.id === location.annotationID)
		) {
			this.setSelectedAnnotations([location.annotationID]);
		}
		else {
			view.navigate(location, options);
		}
	}

	navigateBack() {
		this._lastView.navigateBack();
	}

	navigateForward() {
		this._lastView.navigateForward();
	}

	navigateToFirstPage() {
		this._ensureType('pdf', 'epub');
		this._lastView.navigateToFirstPage();
	}

	navigateToLastPage() {
		this._ensureType('pdf', 'epub');
		this._lastView.navigateToLastPage();
	}

	navigateToPreviousPage() {
		this._ensureType('pdf', 'epub');
		this._lastView.navigateToPreviousPage();
	}

	navigateToNextPage() {
		this._ensureType('pdf', 'epub');
		this._lastView.navigateToNextPage();
	}

	navigateToPreviousSection() {
		this._ensureType('epub');
		this._lastView.navigateToPreviousSection();
	}

	navigateToNextSection() {
		this._ensureType('epub');
		this._lastView.navigateToNextSection();
	}

	// Note: It's a bit weird, but this function is also used to deselect text in views, if an empty ids array is provided
	setSelectedAnnotations(ids, triggeredFromView, triggeringEvent) {
		// Temporary workaround for deselecting annotations
		if (!ids.length && this._state.selectedAnnotationIDs.some(id => !this._state.annotations.find(x => x.id === id))) {
			this._updateState({ selectedAnnotationIDs: [] });
		}

		this._annotationManager.deleteEmptyTextAnnotationsExcept(ids);

		// Prevent accidental annotation deselection if modifier is pressed
		let shift = triggeringEvent ? triggeringEvent.shiftKey : this._keyboardManager.shift;
		let mod = triggeringEvent ? (triggeringEvent.ctrlKey || triggeringEvent.metaKey && isMac()) : this._keyboardManager.mod;
		// Note: Using this._state.selectedAnnotationIDs.length here and below to avoid
		// https://github.com/zotero/zotero/issues/3381 (annotation selection, even passing an empty array,
		// also triggers text deselection)

		// TODO: This is temporary, until annotation selection and focus management is reworked
		if (this._state.selectedAnnotationIDs.length && !triggeringEvent && !shift && mod && !this._keyboardManager.pointerDown) {
			return;
		}

		let reselecting = ids.length === 1 && this._state.selectedAnnotationIDs.includes(ids[0]);

		// Cache previous focus before it may be updated below
		let prevLastSelectedAnnotationID = this._lastSelectedAnnotationID;

		if (ids[0]) {
			this._lastSelectedAnnotationID = ids[0];
		}

		this._enableAnnotationDeletionFromComment = false;
		this._annotationSelectionTriggeredFromView = triggeredFromView;
		if (ids.length === 1) {
			let id = ids[0];
			let annotation = this._annotationManager._annotations.find(x => x.id === id);
			if (annotation) {
				if (shift && this._state.selectedAnnotationIDs.length) {
					let selectedIDs = this._state.selectedAnnotationIDs.slice();
					let annotations = this._state.annotations.filter(x => !x._hidden);

					let idxOf = (aid) => annotations.findIndex(a => a.id === aid);
					let curIndex = annotations.findIndex(x => x.id === id);

					// Derive an anchor from current selection and previous focus
					let anchorIndex;
					if (selectedIDs.length === 1) {
						anchorIndex = idxOf(selectedIDs[0]);
					}
					else {
						let selectedIdxs = selectedIDs.map(idxOf).filter(i => i >= 0).sort((a, b) => a - b);
						let low = selectedIdxs[0];
						let high = selectedIdxs[selectedIdxs.length - 1];
						let prevIdx = idxOf(prevLastSelectedAnnotationID);

						if (prevIdx >= 0) {
							// Use the endpoint opposite to the previous focus as the anchor
							anchorIndex = Math.abs(prevIdx - low) <= Math.abs(prevIdx - high) ? high : low;
						}
						else {
							// Fallback: pick the endpoint farther from the current index
							anchorIndex = Math.abs(curIndex - low) >= Math.abs(curIndex - high) ? low : high;
						}
					}

					// Select exactly the continuous range between anchor and current item (inclusive)
					if (curIndex >= 0 && anchorIndex >= 0) {
						let start = Math.min(anchorIndex, curIndex);
						let end = Math.max(anchorIndex, curIndex);
						selectedIDs = [];
						for (let i = start; i <= end; i++) {
							selectedIDs.push(annotations[i].id);
						}
						this._updateState({ selectedAnnotationIDs: selectedIDs });
					}
					else {
						// Fallback: keep previous selection if indices are not resolvable
						this._updateState({ selectedAnnotationIDs: selectedIDs });
					}
				}
				else if (mod && this._state.selectedAnnotationIDs.length) {
					let selectedIDs = this._state.selectedAnnotationIDs.slice();
					let existingIndex = selectedIDs.indexOf(id);
					if (existingIndex >= 0) {
						selectedIDs.splice(existingIndex, 1);
					}
					else {
						selectedIDs.push(id);
					}
					this._updateState({ selectedAnnotationIDs: selectedIDs });
				}
				else {
					this._updateState({ selectedAnnotationIDs: ids });

					// Don't navigate to annotation or focus comment if opening a context menu
					// unless it is a note (so that one can type after creating it via shortcut, same as with text annotation)
					if (!triggeringEvent || triggeringEvent.button !== 2) {
						if (triggeredFromView) {
							if (['note', 'highlight', 'underline', 'image'].includes(annotation.type)
								&& !annotation.comment
								&& (!triggeringEvent || !('key' in triggeringEvent) || annotation.type === 'note')
							) {
								this._enableAnnotationDeletionFromComment = true;
								setTimeout(() => {
									let content;
									if (this._state.sidebarOpen && this._state.sidebarView === 'annotations') {
										content = document.querySelector(`[data-sidebar-annotation-id="${id}"] .comment .content`);
									}
									else {
										content = document.querySelector(`.annotation-popup .comment .content`);
									}
									content?.focus();
								}, 50);
							}
						}
						else {
							this._lastView.navigate({ annotationID: annotation.id });
						}
					}
					// After a small delay for focus to settle, announce to screen readers that annotation
					// is selected and how one can manipulate it
					setTimeout(() => {
						let annotationType = getLocalizedString(`reader-${annotation.type}-annotation`);
						let a11yAnnouncement = getLocalizedString('reader-a11y-annotation-selected', { type: annotationType });
						// Announce if there is a popup.
						if (document.querySelector('.annotation-popup')) {
							a11yAnnouncement += ' ' + getLocalizedString('reader-a11y-annotation-popup-appeared');
						}
						// Announce available keyboard interface options for this annotation type
						if (['highlight', 'underline'].includes(annotation.type)) {
							a11yAnnouncement += ' ' + getLocalizedString('reader-a11y-edit-text-annotation');
						}
						else if (['note', 'text', 'image'].includes(annotation.type)) {
							a11yAnnouncement += ' ' + getLocalizedString('reader-a11y-move-annotation');
							if (['text', 'image'].includes(annotation.type)) {
								a11yAnnouncement += ' ' + getLocalizedString('reader-a11y-resize-annotation');
							}
						}
						// only announce if the content view is focused. E.g. if comment in
						// sidebar has focus, say nothing as it will not be relevant
						if (document.activeElement.nodeName === 'IFRAME') {
							this.setA11yMessage(a11yAnnouncement);
						}
					}, 100);
				}
			}
			// Smoothly scroll to the annotation, if only one was selected
			if (this._state.selectedAnnotationIDs.length === 1) {
				// Wait a bit to make sure the annotation view is rendered
				setTimeout(() => {
					let sidebarItem = document.querySelector(`[data-sidebar-annotation-id="${id}"]`);
					if (sidebarItem) {
						sidebarItem.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
					}
				}, 50);
			}
		}
		else {
			this._updateState({ selectedAnnotationIDs: ids });
		}
	}

	setFontSize(fontSize) {
		this._updateState({ fontSize });
	}

	setFontFamily(fontFamily) {
		this._updateState({ fontFamily });
	}

	setHyphenate(hyphenate) {
		this._updateState({ hyphenate });
	}

	setHoverPreviewMode(hoverPreviewMode) {
		this._updateState({ hoverPreviewMode });
	}

	setSidebarView(view) {
		this._updateState({ sidebarView: view });
	}

	setPopupPositions(popupPositions) {
		for (let [id, position] of Object.entries(popupPositions || {})) {
			if (typeof position?.x === 'number' && typeof position?.y === 'number') {
				this._popupPositions[id] = { x: position.x, y: position.y };
			}
		}
	}

	setCustomThemes(customThemes) {
		this._updateState({ customThemes });

		let themes = [...DEFAULT_THEMES, ...(customThemes || [])];
		themes = new Map(themes.map(theme => [theme.id, theme]));

		let lightThemeID = this._state.lightTheme?.id;
		if (lightThemeID) {
			let lightTheme = themes.get(lightThemeID) || null;
			this._updateState({ lightTheme });
		}

		let darkThemeID = this._state.darkTheme?.id;
		if (darkThemeID) {
			let darkTheme = themes.get(darkThemeID) || null;
			this._updateState({ darkTheme });
		}
	}

	setLightTheme(themeName) {
		let themes = [...DEFAULT_THEMES, ...(this._state.customThemes || [])];
		themes = new Map(themes.map(theme => [theme.id, theme]));
		let lightTheme = themes.get(themeName) || null;
		this._updateState({ lightTheme });
	}

	setDarkTheme(themeName) {
		let themes = [...DEFAULT_THEMES, ...(this._state.customThemes || [])];
		themes = new Map(themes.map(theme => [theme.id, theme]));
		let darkTheme = themes.get(themeName) || null;
		this._updateState({ darkTheme });
	}

	toggleSidebar(open) {
		if (open === undefined) {
			open = !this._state.sidebarOpen;
		}
		this._updateState({ sidebarOpen: open });
	}

	setContextPaneOpen(open) {
		// Our context pane toggle will replace the sidenav context pane toggle,
		// so we need to be sure that this update renders synchronously
		flushSync(() => {
			this._updateState({ contextPaneOpen: open });
		});
	}

	setSidebarWidth(width) {
		this._updateState({ sidebarWidth: width });
	}

	setSplitViewSize(size) {
		this._updateState({ splitSize: size });
	}

	setBottomPlaceholderHeight(height) {
		this._updateState({ bottomPlaceholderHeight: height });
	}

	setToolbarPlaceholderWidth(width) {
		this._updateState({ toolbarPlaceholderWidth: width });
	}

	setTitle(title) {
		this._updateState({ title });
	}

	setLoggedIn(loggedIn) {
		this._updateState({ loggedIn });
	}

	focusView(primary = true) {
		primary = primary || !this._secondaryView;
		this._lastViewPrimary = primary;
		let view = this._getActiveView(primary);
		view.focus();
		let activeViewChanged = this._state.primary !== primary;
		this._updateState({ primary });
		if (primary) {
			this._updateState({ secondaryViewAnnotationPopup: null });
			this._updateState({ secondaryViewSelectionPopup: null });
			this._updateState({ secondaryViewOverlyPopup: null });
		}
		else {
			this._updateState({ primaryViewAnnotationPopup: null });
			this._updateState({ primaryViewSelectionPopup: null });
			this._updateState({ primaryViewOverlayPopup: null });
		}
		if (activeViewChanged) {
			this._onChangeActiveView?.(primary);
		}
	}

	focus() {
		this._focusManager.restoreFocus();
	}

	focusToolbar() {
		this._focusManager.focusToolbar();
	}

	freeze() {
		this._updateState({ freeze: true });
	}

	unfreeze() {
		this._updateState({ freeze: false });
	}

	// Release rendered pages while the reader is hidden, and restore them when
	// it's shown again. Currently only has an effect for the PDF view
	setSuspended(suspended) {
		this._suspended = suspended;
		for (let view of this._views) {
			view.setSuspended?.(suspended);
		}
	}

	// Release as much memory as possible without a visible effect (e.g. on a
	// memory-pressure notification). Safe to call on a visible reader
	trimMemory() {
		for (let view of this._views) {
			view.trimMemory?.();
		}
		this._sdt?.mapper.clearCache?.();
	}

	print() {
		if (this._type === 'pdf') {
			if (this._state.annotations.length) {
				this._handleSetPrintPopup({});
			}
			else {
				window.print();
			}
		}
		else {
			// Show print popup with indeterminate progress bar
			this._handleSetPrintPopup(null);
			this._primaryView.print().then(() => {
				this._handleSetPrintPopup(null);
			});
		}
	}

	abortPrint() {
		if (this._type === 'pdf') {
			window.abortPrint();
		}
	}

	reload(data) {
		this._data = data;
		this._sdtReaderPromise = null;
		this._sdtPromise = null;
		this._sdt = null;
		this._readAloudSegments = null;
		this._sdtDocumentSession?.reset();
		if (this._type === 'pdf') {
			this._primaryView?.destroy();
			this._secondaryView?.destroy();
			this._primaryView = null;
			this._secondaryView = null;
		}
		if (this._primarySDTView || this._secondarySDTView) {
			this._primarySDTView?.destroy();
			this._primarySDTView = null;
			this._secondarySDTView?.destroy();
			this._secondarySDTView = null;
			this._annotationManager.setFilter({ enabledTypes: null });
			this._updateState({
				primaryReadingModeEnabled: false,
				secondaryReadingModeEnabled: false,
			});
		}
		if (this._type === 'pdf') {
			this._updateState({
				outline: null,
				pageLabels: [],
				sdtProgress: null,
				readingModeLoading: false,
				primaryViewOverlayPopup: null,
				secondaryViewOverlayPopup: null,
			});
		}
		this._primaryViewContainer.replaceChildren();
		this._primaryView = this._createView(true);
		if (this._type === 'pdf') {
			this._primaryView.setSidebarView?.(this._state.sidebarView);
			this._primaryView.setSidebarOpen?.(this._state.sidebarOpen);
		}
		if (this._state.splitType) {
			this._secondaryViewContainer.replaceChildren();
			this._secondaryView = this._createView(false);
			if (this._type === 'pdf') {
				this._secondaryView.setSidebarView?.(this._state.sidebarView);
				this._secondaryView.setSidebarOpen?.(this._state.sidebarOpen);
			}
		}
	}

	enterPassword(password) {
		this._updateState({ passwordPopup: null });
		this._password = password;
		let views = [this._primaryView, this._secondaryView].filter(Boolean);
		if (this._type === 'pdf'
				&& views.length
				&& views.every(view => view.enterPassword?.(password))) {
			return;
		}
		this.reload(this._data);
	}

	_handleSetDataTransferAnnotations(dataTransfer, annotation, fromText) {
		let annotations;
		let selectedIDs = this._state.selectedAnnotationIDs;
		annotations = [annotation];
		if (selectedIDs.includes(annotation.id) && selectedIDs.length > 1) {
			annotations = this._state.annotations.filter(x => selectedIDs.includes(x.id));
		}
		if (annotations.length > 1) {
			setMultiDragPreview(dataTransfer);
		}
		// annotations = annotations.filter(x => x.type !== 'ink');
		let plainText = annotations.map((annotation) => {
			let formatted = '';
			if (annotation.text) {
				let text = annotation.text.trim();
				formatted = fromText ? text : '“' + text + '”';
			}
			let comment = annotation.comment?.trim();
			if (comment) {
				if (formatted) {
					formatted += comment.includes('\n') ? '\n' : ' ';
				}
				formatted += comment;
			}
			return formatted;
		}).filter(x => x).join('\n\n');
		annotations = annotations.map(
			({ id, type, text, color, comment, image, position, pageLabel, tags }) => {
				if (image) {
					let img = document.querySelector(`[data-sidebar-annotation-id="${id}"] img`);
					if (img) {
						image = getImageDataURL(img);
					}
				}
				return {
					id,
					type,
					text: text ? text.trim() : text,
					color,
					comment: comment ? comment.trim() : comment,
					image,
					position,
					pageLabel,
					tags
				};
			}
		);
		window._draggingAnnotationIDs = annotations.map(x => x.id);
		// Clear image data set on some untested type (when drag is initiated on img),
		// which also prevents word processors from using `text/plain`, and
		// results to dumped base64 content (LibreOffice) or image (Google Docs)
		dataTransfer.clearData();
		dataTransfer.setData('text/plain', plainText || ' ');
		this._onSetDataTransferAnnotations(dataTransfer, annotations, fromText);
	}

	_handleOpenPageLabelPopup(id) {
		this._ensureType('pdf');
		this._onBringReaderToFront?.(true);
		let pageLabels = this._state.pageLabels;
		let selectedIDs = this._state.selectedAnnotationIDs;
		let currentAnnotation = this._annotationManager._getAnnotationByID(id);
		let selectedAnnotations = this._annotationManager._annotations.filter(x => selectedIDs.includes(x.id));
		let allAnnotations = this._annotationManager._annotations;
		// Get target rect from preview component in the sidebar or a view popup
		let labelNode = document.querySelector(`[data-sidebar-annotation-id="${id}"] header .label, .view-popup header .label`);
		let { left, top, right, bottom } = labelNode.getBoundingClientRect();
		let rect = [left, top, right, bottom];
		this._updateState({ labelPopup: { currentAnnotation, selectedAnnotations, allAnnotations, rect, selectedIDs, pageLabels } });
	}

	_handleLabelPopupClose() {
		this._updateState({ labelPopup: null });
		this._onBringReaderToFront?.(false);
	}

	_handleDeleteAnnotations = (ids) => {
		let primaryViewAnnotationPopup = this._state.primaryViewAnnotationPopup;
		if (primaryViewAnnotationPopup && ids.includes(primaryViewAnnotationPopup.annotation.id)) {
			primaryViewAnnotationPopup = null;
		}
		let secondaryViewAnnotationPopup = this._state.secondaryViewAnnotationPopup;
		if (secondaryViewAnnotationPopup && ids.includes(secondaryViewAnnotationPopup.annotation.id)) {
			secondaryViewAnnotationPopup = null;
		}
		this._updateState({
			primaryViewAnnotationPopup,
			secondaryViewAnnotationPopup
		});
		this._onDeleteAnnotations(ids);
	};

	_handleSetPrintPopup(state) {
		this._onBringReaderToFront?.(!!state);
		this._updateState({ printPopup: state });
	}

	rotatePageLeft() {
		this._ensureType('pdf');
		let { pageIndex } = (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats);
		this.rotatePages([pageIndex], 270);
	}

	rotatePageRight() {
		this._ensureType('pdf');
		let { pageIndex } = (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats);
		this.rotatePages([pageIndex], 90);
	}

	rotatePages(pageIndexes, degrees) {
		this._ensureType('pdf');
		// TODO: Automatically recalculate view state top and left values to prevent unexpected PDF view scroll
		this._onRotatePages(pageIndexes, degrees);
	}

	deletePages(pageIndexes, degrees) {
		this._ensureType('pdf');
		this._onDeletePages(pageIndexes, degrees);
	}

	get toolType() {
		return this._state.tool.type;
	}

	get selectedAnnotationIDs() {
		return this._state.selectedAnnotationIDs;
	}

	get zoomAutoEnabled() {
		this._ensureType('pdf');
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).zoomAutoEnabled;
	}

	get zoomPageWidthEnabled() {
		this._ensureType('pdf');
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).zoomPageWidthEnabled;
	}

	get zoomPageHeightEnabled() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).zoomPageHeightEnabled;
	}

	get scrollMode() {
		this._ensureType('pdf');
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).scrollMode;
	}

	set scrollMode(value) {
		this._ensureType('pdf');
		this._lastView.setScrollMode(value);
	}

	get spreadMode() {
		this._ensureType('pdf', 'epub');
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).spreadMode;
	}

	set spreadMode(value) {
		this._ensureType('pdf', 'epub');
		this._lastView.setSpreadMode(value);
	}

	get canCopy() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canCopy;
	}

	get canZoomIn() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canZoomIn;
	}

	get canZoomOut() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canZoomOut;
	}

	get canZoomReset() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canZoomReset;
	}

	get canNavigateBack() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateBack;
	}

	get canNavigateForward() {
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateForward;
	}

	get canNavigateToFirstPage() {
		if (!['pdf', 'epub'].includes(this._type)) {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToFirstPage;
	}

	get canNavigateToLastPage() {
		if (!['pdf', 'epub'].includes(this._type)) {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToLastPage;
	}

	get canNavigateToPreviousPage() {
		if (!['pdf', 'epub'].includes(this._type)) {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToPreviousPage;
	}

	get canNavigateToNextPage() {
		if (!['pdf', 'epub'].includes(this._type)) {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToNextPage;
	}

	get canNavigateToPreviousSection() {
		if (this._type !== 'epub') {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToPreviousSection;
	}

	get canNavigateToNextSection() {
		if (this._type !== 'epub') {
			return false;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).canNavigateToNextSection;
	}

	get flowMode() {
		if (this._type !== 'epub') {
			return undefined;
		}
		return (this._state.primary ? this._state.primaryViewStats : this._state.secondaryViewStats).flowMode;
	}

	set flowMode(value) {
		this._ensureType('epub');
		this._lastView.setFlowMode(value);
	}
}

export default Reader;
