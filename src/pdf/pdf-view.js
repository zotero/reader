import Page from './page';
import { p2v, v2p } from './lib/coordinates';
import {
	getLineSelectionRanges,
	getModifiedSelectionRanges,
	getNodeOffset,
	getRectRotationOnText,
	getReversedSelectionRanges,
	getSelectionRanges,
	getSelectionRangesByPosition,
	getSortIndex,
	getTextFromSelectionRanges,
	getWordSelectionRanges,
	setTextLayerSelection
} from './selection';
import {
	adjustRectHeightByRatio,
	applyInverseTransform,
	applyTransform,
	calculateScale,
	distanceBetweenRects,
	getAxialAlignedBoundingBox,
	getBoundingBox,
	getClosestObject,
	getOutlinePath,
	getPageIndexesFromAnnotations,
	getPositionBoundingRect,
	getRectsAreaSize,
	getRotationDegrees,
	getRotationTransform,
	getScaleTransform,
	getTransformFromRects,
	intersectAnnotationWithPoint,
	inverseTransform,
	normalizeDegrees,
	quickIntersectRect,
	scaleShape,
	transform
} from './lib/utilities';
import {
	debounceUntilScrollFinishes,
	getAffectedAnnotations,
	getCodeCombination,
	getKeyCombination,
	getModeBasedOnColors,
	isFirefox,
	isLinux,
	isMac,
	isSafari,
	isWin,
	placeA11yVirtualCursor,
	throttle
} from '../common/lib/utilities';
import { debounce } from '../common/lib/debounce';
import { AutoScroll } from './lib/auto-scroll';
import { PDFThumbnails } from './pdf-thumbnails';
import {
	A11Y_VIRT_CURSOR_DEBOUNCE_LENGTH,
	MIN_IMAGE_ANNOTATION_SIZE,
	MIN_TEXT_ANNOTATION_WIDTH,
	PDF_NOTE_DIMENSIONS
} from '../common/defines';
import { ReadAloudJumpButton } from '../common/read-aloud/jump-button';
import PDFRenderer from './pdf-renderer';
import { drawAnnotationsOnCanvas } from './lib/render';
import PopupDelayer from '../common/lib/popup-delayer';
import { adjustTextAnnotationPosition } from './lib/text-annotation';
import { applyTransformationMatrixToInkPosition, eraseInk, smoothPath } from './lib/path';
import { History } from '../common/lib/history';
import { getPageBlockSpan } from '../../structured-document-text/src/pages';
import { createSDTBlockCropProvider } from './lib/sdt-block-crops';
import { PDFNativeTextSelection } from './native-text-selection';
import { PDFDocumentData } from './pdf-document-data.mjs';
import { PDFSearchController } from './pdf-search-controller.mjs';
import { getPageScrollTarget, getScrollTarget } from './scroll-target.mjs';
import {
	createTouchAnnotationTransform,
	shouldStartInlineTextAnnotationEditing,
	touchAnnotationTransformMoved,
} from './touch-annotation-transform.mjs';
import {
	DOUBLE_TAP_DELAY,
	getDoubleTapTargetScale,
	getTextBlockRect,
	isDoubleTap,
} from './double-tap-zoom.mjs';

// How many recently used off-screen pages to keep rendered, in addition to the
// visible pages and their immediate neighbors. pdf.js's own buffer keeps 10
// rendered pages (~50 MB each on a Retina display at fit-width), sized for
// 2012-era 1x displays; re-rendering a trimmed page takes ~30-70 ms, the same
// cost as scrolling to any unbuffered page
const PAGE_BUFFER_KEEP_RECENT = 2;
const PAGE_TURN_TAP_MARGIN_FRACTION = 0.2;
const PAGE_TURN_TAP_MAX_MARGIN_PX = 96;
const PAGE_TURN_TAP_AXIS_TOLERANCE_PX = 10;
const VERTICAL_SCROLL_MODE = 0;
const HORIZONTAL_SCROLL_MODE = 1;
const WRAPPED_SCROLL_MODE = 2;
// There's no way to detect whether a stylus is physically connected, so a pen
// is treated as in use for this long after it was last seen (same as dom-view)
const PEN_ACTIVE_TIMEOUT = 5 * 60 * 1000;
// Share of how far two fingers travel that their distance may change before it counts as a pinch
const PINCH_PAN_WOBBLE = 0.25;
// How far the distance between two fingers has to change, beyond that, before they are pinching
// and not just panning. Fingers landing on or leaving the screen change it by a few pixels.
const PINCH_ENGAGE_DISTANCE = 16;

class PDFView {
	constructor(options) {
		this._options = options;
		this._primary = options.primary;
		this._mobile = options.mobile;
		this._readOnly = options.readOnly;
		this._preview = options.preview;
		this._container = options.container;
		this._password = options.password;
		this._passwordUpdateCallback = null;
		this._tools = options.tools;
		this._outline = options.outline;
		this._lightTheme = options.lightTheme;
		this._darkTheme = options.darkTheme;
		this._forcedColorScheme = options.colorScheme;
		this._onRequestPassword = options.onRequestPassword;
		this._onInitThumbnails = options.onInitThumbnails;
		this._onSetThumbnails = options.onSetThumbnails;
		this._onRenderThumbnail = options.onRenderThumbnail;
		this._onRenderAnnotationImage = options.onRenderAnnotationImage;
		this._onSetOutline = options.onSetOutline;
		this._onSetPageLabels = options.onSetPageLabels;
		this._onChangeViewState = options.onChangeViewState;
		this._onChangeViewStats = options.onChangeViewStats;
		this._onSetDataTransferAnnotations = options.onSetDataTransferAnnotations;
		this._onAddAnnotation = options.onAddAnnotation;
		this._onUpdateAnnotations = options.onUpdateAnnotations;
		this._onDeleteAnnotations = options.onDeleteAnnotations;
		this._onOpenLink = options.onOpenLink;
		this._onSelectAnnotations = options.onSelectAnnotations;
		this._onSetSelectionPopup = options.onSetSelectionPopup;
		this._onSetAnnotationPopup = options.onSetAnnotationPopup;
		this._onSetOverlayPopup = options.onSetOverlayPopup;
		this._onSetFindState = options.onSetFindState;
		this._onOpenViewContextMenu = options.onOpenViewContextMenu;
		this._onOpenAnnotationContextMenu = options.onOpenAnnotationContextMenu;
		this._onKeyUp = options.onKeyUp;
		this._onKeyDown = options.onKeyDown;
		this._onFocusAnnotation = options.onFocusAnnotation;
		this._onBackdropTap = options.onBackdropTap;
		this._onEdgePageTurnTap = options.onEdgePageTurnTap;

		this._onTabOut = options.onTabOut;

		this._viewState = options.viewState || { pageIndex: 0, scale: "page-width", scrollMode: 0, spreadMode: 0 };
		this._location = options.location;

		this._tool = options.tool;

		this._pageLabels = options.pageLabels;

		this._selectedAnnotationIDs = options.selectedAnnotationIDs;
		this._annotations = options.annotations;

		this._pages = [];
		this._sidebarView = null;
		this._sidebarOpen = false;
		this._overlayRevision = 0;
		this._destroyed = false;

		this._focusedObject = null;
		this._lastFocusedObject = null;

		this._lastNavigationTime = 0;

		this._scrolling = false;
		this._dragging = false;
		this._touchTransform = null;
		this._pinchMidpoint = null;
		this._pinchStep = null;
		this._pinchDrift = 0;
		this._pinchEngaged = false;
		this._pinchAnchor = null;
		this._penActive = options.penActive ?? false;
		this._penActiveTimeout = null;
		this._penExclusive = options.penExclusive ?? false;
		this._readAloudPositionLocked = true;
		this._readAloudScrolling = false;


		// Create a MediaQueryList object
		let darkModeMediaQuery = window.matchMedia('(prefers-color-scheme: dark)');

		// Initial check
		this._preferedColorTheme = darkModeMediaQuery.matches ? 'dark' : 'light';

		// Listen for changes
		darkModeMediaQuery.addEventListener('change', event => {
			this._preferedColorTheme = event.matches ? 'dark' : 'light';
			this._updateColorScheme();
		});

		this._updateColorScheme();

		this._history = new History({
			onUpdate: () => this._updateViewStats(),
			onNavigate: location => this.navigate(location, { skipHistory: true })
		});

		this._overlayPopupDelayer = new PopupDelayer({ open: !!this._overlayPopup });

		this._selectionRanges = [];
		this._highlightedPosition = null;
		this._readAloudHighlightedPosition = null;
		this._readAloudSentenceHighlightedPosition = null;
		this._pointerDownTap = null;
		this._pendingBackdropTap = null;
		this._suppressCompatibilityMouseUntil = 0;
		this._nativeTextSelection = null;

		this._iframe = document.createElement('iframe');
		this._iframe.style.width = '100%';
		this._iframe.style.height = '100%';
		this._iframe.addEventListener('load', () => this._iframe.classList.add('loaded'));
		this._iframe.src = 'pdf/web/viewer.html';

		this._iframeWindow = null;
		this._documentData = new PDFDocumentData({
			linkScan: options.linkScan,
			primary: this._primary,
			preview: this._preview,
			resolveDestination: dest => this._getPositionFromDestination(dest),
			isInteractionActive: () => this._hasActiveInteraction(),
			onPageData: (pageIndex, _pageData, details) => {
				this._handleDocumentPageData(pageIndex, details);
			},
			onMetadata: metadata => this._handleDocumentMetadata(metadata),
		});
		this._pdfPages = this._documentData.pages;
		this._searchController = new PDFSearchController({
			initialState: options.findState,
			pages: this._pdfPages,
			ensurePage: pageIndex => this._documentData.ensurePage(pageIndex),
			getPageLabel: (pageIndex, usePhysical) => this._getPageLabel(pageIndex, usePhysical),
			getCurrentPageIndex: () => (
				(this._iframeWindow?.PDFViewerApplication?.pdfViewer?.currentPageNumber || 1) - 1
			),
			onState: state => this._onSetFindState(state),
			onNavigate: position => this.navigateToPosition(position),
			onChange: () => {
				this.a11yWillPlaceVirtCursorOnSearchResult();
				this._render();
			},
			onPrepareSDT: () => this._sdtIntegration?.prepareSearch(),
			getSource: () => this._iframeWindow,
		});
		this._sdtIntegration = options.createSDTIntegration?.({
			documentData: this._documentData,
			search: this._searchController,
		}) ?? null;
		this.startSDT();

		this.initializedPromise = new Promise(resolve => this._resolveInitializedPromise = resolve);
		this._pageLabelsPromise = new Promise(resolve => this._resolvePageLabelsPromise = resolve);
		if (Array.isArray(this._pageLabels) && this._pageLabels.length) {
			this._resolvePageLabels();
		}

		this._a11yVirtualCursorTarget = null;
		this._a11yShouldFocusVirtualCursorTarget = false;

		let setOptions = () => {
			if (!this._iframeWindow?.PDFViewerApplicationOptions) {
				return;
			}
			this._iframeWindow.PDFViewerApplicationOptions.set('isEvalSupported', false);
			this._iframeWindow.PDFViewerApplicationOptions.set('defaultUrl', '');
			this._iframeWindow.PDFViewerApplicationOptions.set('historyUpdateUrl', false);
			this._iframeWindow.PDFViewerApplicationOptions.set('textLayerMode', this._preview ? 0 : 1);
			this._iframeWindow.PDFViewerApplicationOptions.set('sidebarViewOnLoad', 0);
			this._iframeWindow.PDFViewerApplicationOptions.set('ignoreDestinationZoom', true);
			this._iframeWindow.PDFViewerApplicationOptions.set('annotationMode', 1);
			this._iframeWindow.PDFViewerApplicationOptions.set('printResolution', 300);
			this._iframeWindow.PDFViewerApplicationOptions.set('enableScripting', false);
			this._iframeWindow.PDFViewerApplicationOptions.set('disablePreferences', true);
			this._iframeWindow.PDFViewerApplicationOptions.set('disableHistory', true);
			this._iframeWindow.PDFViewerApplicationOptions.set('enableXfa', false);
			this._iframeWindow.PDFViewerApplicationOptions.set('annotationEditorMode', -1);
		};

		this._handleWebViewerLoaded = () => {
			if (this._destroyed) {
				return;
			}
			this._iframeWindow = this._iframe.contentWindow;
			setOptions();
		};
		window.addEventListener('webviewerloaded', this._handleWebViewerLoaded);

		this._iframe.addEventListener('load', () => {
			if (this._destroyed) {
				return;
			}
			this._updateColorScheme();
			let root = this._iframeWindow.document.documentElement;
			root.toggleAttribute('data-mobile-reader', !!this._mobile);
			root.toggleAttribute('data-reader-preview', !!this._preview);
			this._updatePenActiveState();
			// This is necessary to make sure this is called after webviewerloaded
			setTimeout(() => {
				if (this._destroyed) {
					return;
				}
				let handlePasswordRequest = (updateCallback) => {
					if (this._destroyed) {
						return;
					}
					this._passwordUpdateCallback = updateCallback;
					this._onRequestPassword();
				};
				// Delete existing local history data
				// TODO: This can be removed in future
				try {
					localStorage.removeItem('pdfjs.history');
				}
				catch (e) {
				}
				try {
					this._iframeWindow.localStorage.removeItem('pdfjs.history');
				}
				catch (e) {
				}
				setOptions();
				this._iframeWindow.onDestroyPage = this._handlePageDestroy.bind(this);
				this._iframeWindow.getPageTextColorRegions = this._getPageTextColorRegions.bind(this);
				this._iframeWindow.PDFViewerApplication.onPassword = handlePasswordRequest;
				if (this._preview) {
					// Necessary for view stats update
					this._iframeWindow.PDFViewerApplication.eventBus.on('pagerendered', this._handlePageRendered.bind(this));
					setTimeout(() => {
						if (!this._destroyed) {
							this._resolveInitializedPromise?.(true);
							this._resolveInitializedPromise = null;
						}
					});
				}
				else {
					this._init();
				}
				if (options.data.buf) {
					this._iframeWindow.PDFViewerApplication.open({ data: options.data.buf, password: this._password });
				}
				else {
					this._iframeWindow.PDFViewerApplication.open({ url: options.data.url, password: this._password });
				}
				if (this._iframeWindow.PDFViewerApplication.pdfLoadingTask) {
					this._iframeWindow.PDFViewerApplication.pdfLoadingTask.onPassword = handlePasswordRequest;
				}
				window.PDFViewerApplication = this._iframeWindow.PDFViewerApplication;
				window.if = this._iframeWindow;

				this._iframeWindow.document.getElementById('viewerContainer').addEventListener('scroll', (event) => {
					if (this._destroyed) {
						return;
					}
					this._scrolling = true;
					clearTimeout(this._scrollTimeout);
					this._scrollTimeout = setTimeout(() => {
						this._scrolling = false;
					}, 100);

					if (this._readAloudState?.active && !this._readAloudScrolling) {
						this._onManualNavigation();
					}


					let x = event.target.scrollLeft;
					let y = event.target.scrollTop;

					if (this._overlayPopup) {
						this._overlayPopupDelayer.close(() => {
						});
						this._selectedOverlay = null;
						this._onSetOverlayPopup(null);
					}

					// TODO: Consider creating "getSelectionAnnotationPopup"
					if (this._annotationPopup) {
						let annotations = this.getSelectedAnnotations();
						if (annotations.length === 1) {
							let annotation = annotations[0];
							let rect = this.getClientRectForPopup(annotation.position, x, y);
							this._onSetAnnotationPopup({ rect, annotation });
						}
					}

					if (this._selectionPopup) {
						let selectionRange = this._selectionRanges[0];
						if (selectionRange) {
							let rect = this.getClientRectForPopup(selectionRange.position);
							this._onSetSelectionPopup({ ...this._selectionPopup, rect });
						}
					}
				});

				this._iframeWindow.addEventListener('focus', (event) => {
					if (this._destroyed) {
						return;
					}
					options.onFocus();
					// Help screen readers understand where to place virtual cursor
					placeA11yVirtualCursor(this._a11yVirtualCursorTarget);
				});
			});
		});

		this._options.container.append(this._iframe);
	}

	enterPassword(password) {
		this._password = password;
		if (this._passwordUpdateCallback) {
			let updateCallback = this._passwordUpdateCallback;
			this._passwordUpdateCallback = null;
			updateCallback(password);
			return true;
		}
		return false;
	}

	async _init() {
		// this._iframeWindow.document.body.draggable = true;

		this._iframeWindow.addEventListener('contextmenu', this._handleContextMenu.bind(this));
		this._iframeWindow.addEventListener('keyup', this._onKeyUp);
		this._iframeWindow.addEventListener('keydown', this._handleKeyDown.bind(this), true);
		this._iframeWindow.addEventListener('pointerdown', this._handlePointerDown.bind(this), true);
		// mousedown event is necessary to get event.detail, but for touch pointerdown is necessary
		this._iframeWindow.addEventListener('mousedown', this._handlePointerDown.bind(this), true);
		this._iframeWindow.addEventListener('touchstart', this._handleTouchStart.bind(this), { capture: true, passive: true });
		this._iframeWindow.addEventListener('touchmove', this._handlePinchPan.bind(this), { capture: true, passive: true });
		// Touch events are passive by default
		this._iframeWindow.addEventListener('touchmove', this._handleTouchMove.bind(this), { passive: false });
		this._iframeWindow.addEventListener('touchend', this._handleTouchEnd.bind(this), { passive: false });
		// A hovering pen is detected before it touches the screen, so a palm landing
		// after it is already treated as a finger that shouldn't annotate
		this._iframeWindow.addEventListener('pointermove', this._handlePenSignal.bind(this), { capture: true, passive: true });
		this._iframeWindow.addEventListener('pointermove', this._handlePointerMove.bind(this), { passive: true });
		this._iframeWindow.addEventListener('pointerup', this._handlePointerUp.bind(this));
		this._iframeWindow.addEventListener('pointercancel', this._handlePointerCancel.bind(this));
		this._iframeWindow.addEventListener('pointerup', this._handlePenPointerRelease.bind(this), true);
		this._iframeWindow.addEventListener('pointercancel', this._handlePenPointerRelease.bind(this), true);
		this._iframeWindow.addEventListener('lostpointercapture', this._handleTouchTransformInterrupted.bind(this));
		this._iframeWindow.addEventListener('resize', this._handleTouchTransformInterrupted.bind(this));
		this._iframeWindow.addEventListener('dragstart', this._handleDragStart.bind(this), { capture: true });
		this._iframeWindow.addEventListener('dragend', this._handleDragEnd.bind(this));
		this._iframeWindow.addEventListener('dragover', this._handlePointerMove.bind(this), { passive: true });
		this._iframeWindow.addEventListener('dragover', this._handleDragOver.bind(this));
		this._iframeWindow.addEventListener('drop', this._handleDrop.bind(this), { capture: true });
		this._iframeWindow.addEventListener('copy', this._handleCopy.bind(this), true);
		this._iframeWindow.addEventListener('input', this._handleInput.bind(this));

		this._iframeWindow.document.body.addEventListener('pointerleave', this._handlePointerLeave.bind(this));

		this._dragCanvas = this._iframeWindow.document.createElement('canvas');
		this._dragCanvas.style.position = 'absolute';
		this._dragCanvas.style.left = '-100%';
		this._iframeWindow.document.body.append(this._dragCanvas);

		this._readAloudJumpButton = new ReadAloudJumpButton(this._iframeWindow.document, {
			container: this._iframeWindow.document.getElementById('viewerContainer'),
			title: this._options.getLocalizedString?.('reader-read-aloud'),
			onClick: () => this._handleReadAloudJumpButtonClick(),
		});
		this._readAloudJumpButtonParagraph = null;
		this._readAloudJumpButtonMatch = null;
		this._readAloudParagraphIndex = [];

		this._autoScroll = new AutoScroll({
			container: this._iframeWindow.document.getElementById('viewerContainer')
		});
		if (this._mobile) {
			this._nativeTextSelection = new PDFNativeTextSelection(this);
		}

		await this._iframeWindow.PDFViewerApplication.initializedPromise;
		if (this._destroyed) {
			return;
		}
		this._patchPinchZoom();
		this._iframeWindow.PDFViewerApplication.eventBus.on('documentinit', this._handleDocumentInit.bind(this));
		this._iframeWindow.PDFViewerApplication.eventBus.on('pagerendered', this._handlePageRendered.bind(this));
		this._iframeWindow.PDFViewerApplication.eventBus.on('textlayerrendered', this._handleTextLayerRendered.bind(this));

		this._searchController.initializePDF(
			this._iframeWindow.PDFViewerApplication.pdfViewer.linkService
		);
	}

	// The pinch gesture of PDF.js was made for pages that don't scroll and for precise pointers, so
	// two things have to be corrected here
	_patchPinchZoom() {
		let app = this._iframeWindow.PDFViewerApplication;
		let accumulateFactor = app._accumulateFactor;
		let updateZoom = app.updateZoom;

		// PDF.js rounds a pinch down to whole percents of the scale, which suits steps of a mouse
		// wheel. The distance between two fingers is never perfectly still, so any tiny shrinking
		// of it zoomed out by a whole step while tiny growing didn't zoom in, and fingers resting
		// on the screen kept zooming out. Round to the nearest percent and carry the rest over.
		app._accumulateFactor = (previousScale, factor, prop) => {
			if (prop !== '_touchUnusedFactor') {
				return accumulateFactor.call(app, previousScale, factor, prop);
			}
			// The change of the distance is the one worked out in _handlePinchPan, without the wobble
			// of a pan, and nothing zooms before the fingers have clearly started to pinch
			let step = this._pinchStep;
			if (!step || !this._pinchEngaged || step.previousDistance <= 0) {
				return 1;
			}
			factor = (step.previousDistance + step.change) / step.previousDistance;
			let total = factor * app[prop];
			let newFactor = Math.max(Math.round(previousScale * total * 100), 1) / (100 * previousScale);
			app[prop] = total / newFactor;
			return newFactor;
		};

		// PDF.js zooms a pinch around the position of the fingers on the screen instead of in the
		// viewer, ignores the fingers moving, and works from a scroll position that lags behind
		// quick zooms. Once it has zoomed, put the part of the page that was under the fingers
		// under where they are now, which also pans the page. Doing it in the same call means the
		// page is never drawn at the position PDF.js gave it.
		app.updateZoom = (steps, scaleFactor, origin) => {
			let result = updateZoom.call(app, steps, scaleFactor, origin);
			if (this._pinchAnchor) {
				this._applyPinchAnchor(this._pinchAnchor);
			}
			return result;
		};
	}

	_applyPinchAnchor(anchor) {
		let viewer = this._iframeWindow.PDFViewerApplication.pdfViewer;
		let [top, left] = viewer.containerTopLeft;
		let scale = viewer.currentScale;
		viewer.container.scrollLeft = anchor.x * scale - (anchor.midpoint.x - left);
		viewer.container.scrollTop = anchor.y * scale - (anchor.midpoint.y - top);
	}

	async _init2() {
		this._pdfRenderer = new PDFRenderer({ pdfView: this });

		if (this._pendingAnnotationImageIDs) {
			this._pdfRenderer.renderAnnotationImages(this._pendingAnnotationImageIDs);
			this._pendingAnnotationImageIDs = null;
		}

		if (this._primary && !this._preview) {
			this._pdfRenderer?.start();
		}

		this._init2 = null;

		this._iframeWindow.PDFViewerApplication.eventBus.on('updateviewarea', this._handleViewAreaUpdate.bind(this));
		this._updateViewStats();
	}

	async _handleDocumentInit() {
		if (this._destroyed) {
			return;
		}
		this.setTool(this._tool);
		let pdfDocument = this._iframeWindow.PDFViewerApplication.pdfDocument;
		this._documentData.setDocument(pdfDocument, {
			loadPageLabels: !this._preview,
		});
		this._searchController.setDocument(pdfDocument);
		if (this._mobile && this._primary) {
			this._documentData.setOutlineActive(true);
		}

		if (this._viewState) {
			await this._setState(this._viewState, !!this._location);
		}
		// Default state
		else {
			this._iframeWindow.PDFViewerApplication.pdfViewer.currentScaleValue = 'page-width';
		}
		if (this._destroyed) {
			return;
		}

		if (this._location) {
			this.navigate(this._location);
		}

		this._resolveInitializedPromise?.(true);
		this._resolveInitializedPromise = null;
	}

	async _setState(state, skipScroll) {
		this._cancelPendingPageTurn();
		if (this._destroyed) {
			return;
		}
		if (Number.isInteger(state.scrollMode)) {
			this._iframeWindow.PDFViewerApplication.pdfViewer.scrollMode = state.scrollMode;
		}

		if (Number.isInteger(state.spreadMode)) {
			this._iframeWindow.PDFViewerApplication.pdfViewer.spreadMode = state.spreadMode;
		}

		// Do this now and after pages are fully loaded.
		// For most PDFs the first one is enough and happens immediately,
		// for other PDFs we are repeating the navigation to correct it
		if (!skipScroll) {
			let dest = [null,
				{ name: 'XYZ' },
				// top/left must be null to be ignored
				state.left || null,
				state.top === undefined ? null : state.top,
				parseInt(state.scale) ? state.scale / 100 : state.scale];

			this._iframeWindow.PDFViewerApplication.pdfViewer.scrollPageIntoView({
				pageNumber: (state.pageIndex || 0) + 1,
				destArray: dest,
				allowNegativeOffset: true
			});
		}

		// Note: Taken from pdf.js source:
		// For documents with different page sizes, once all pages are
		// resolved, ensure that the correct location becomes visible on load.
		// (To reduce the risk, in very large and/or slow loading documents,
		//  that the location changes *after* the user has started interacting
		//  with the viewer, wait for either `pagesPromise` or a timeout.)
		const FORCE_PAGES_LOADED_TIMEOUT = 10000;
		await Promise.race([
			this._iframeWindow.PDFViewerApplication.pdfViewer.pagesPromise,
			new Promise((resolve) => {
				setTimeout(resolve, FORCE_PAGES_LOADED_TIMEOUT);
			}),
		]);

		if (!this._destroyed && !skipScroll) {
			let dest = [null,
				{ name: 'XYZ' },
				// top/left must be null to be ignored
				state.left || null,
				state.top === undefined ? null : state.top,
				parseInt(state.scale) ? state.scale / 100 : state.scale];

			this._iframeWindow.PDFViewerApplication.pdfViewer.scrollPageIntoView({
				pageNumber: (state.pageIndex || 0) + 1,
				destArray: dest,
				allowNegativeOffset: true
			});
		}
	}

	async _initThumbnails() {
		this._pdfThumbnails = new PDFThumbnails({
			pdfView: this,
			window: this._iframeWindow,
			onInit: (thumbnails) => {
				(this._onInitThumbnails || this._onSetThumbnails)(thumbnails);
			},
			onUpdate: (thumbnails) => {
				// TODO: When rendering thumbnails it's also a good chance to getPageData with extracted pageLabel
				this._onSetThumbnails(thumbnails);
			},
			onRender: this._onRenderThumbnail && ((thumbnail) => this._onRenderThumbnail(thumbnail))
		});
	}

	async _updateColorScheme() {
		if (this._destroyed) {
			return;
		}
		if (this._forcedColorScheme === 'light') {
			this._colorScheme = 'light';
		}
		else if (this._forcedColorScheme === 'dark') {
			this._colorScheme = 'dark';
		}
		else {
			this._colorScheme = this._preferedColorTheme;
		}

		if (this._iframeWindow) {
			this._iframeWindow.document.documentElement.dataset.colorScheme = this._colorScheme;

			let root = this._iframeWindow.document.documentElement;

			if (this._colorScheme === 'light' && this._lightTheme) {
				this._iframeWindow.theme = this._lightTheme;
				root.style.setProperty('--background-color', this._lightTheme.background);
				this._themeColorScheme = getModeBasedOnColors(this._lightTheme.background, this._lightTheme.foreground);
			}
			else if (this._colorScheme === 'dark' && this._darkTheme) {
				this._iframeWindow.theme = this._darkTheme;
				root.style.setProperty('--background-color', this._darkTheme.background);
				this._themeColorScheme = getModeBasedOnColors(this._darkTheme.background, this._darkTheme.foreground);
			}
			else {
				this._iframeWindow.theme = null;
				root.style.setProperty('--background-color', '#FFFFFF');
				this._themeColorScheme = 'light';
			}

			// Cached canvases include in-flight renders and pages retained while zooming.
			for (let pageView of this._iframeWindow.PDFViewerApplication.pdfViewer?.getCachedPageViews() || []) {
				if (pageView.canvas) {
					pageView.reset();
				}
			}
			// Invalidate before yielding so an old thumbnail cannot be delivered in the gap.
			this._pdfThumbnails?.clear();
			await this._iframeWindow.PDFViewerApplication.initializedPromise;
			if (!this._destroyed) {
				this._iframeWindow.PDFViewerApplication.pdfViewer.update();
			}
		}
	}

	_resolvePageLabels() {
		this._resolvePageLabelsPromise?.();
		this._resolvePageLabelsPromise = null;
	}

	_handleDocumentPageData(pageIndex, { semanticChanged = false } = {}) {
		if (this._destroyed) {
			return;
		}
		if (semanticChanged || this._options?.linkScan) {
			let retained = this._options?.linkScan && this._pdfPages[pageIndex].overlays;
			this._resetSemanticOverlayState(pageIndex, retained);
		}
		if (semanticChanged) {
			this._syncSelectionAfterSemanticChange();
		}
		this._render([pageIndex]);
	}

	_handleDocumentMetadata({ pageLabels, outline } = {}) {
		if (this._destroyed) {
			return;
		}
		let changed = false;
		if (pageLabels !== undefined) {
			this.setPageLabels(pageLabels);
			if (this._primary) {
				this._onSetPageLabels(pageLabels);
			}
			changed = true;
		}
		if (outline !== undefined) {
			this.setOutline(outline);
			if (this._primary) {
				this._onSetOutline(outline || []);
			}
			changed = true;
		}
		if (changed) {
			this._render();
			if (this._iframeWindow?.PDFViewerApplication?.pdfDocument) {
				this._updateViewStats();
			}
		}
	}

	_ensureBasicPageData(pageIndex, pdfPage) {
		return this._documentData.ensurePage(pageIndex, pdfPage);
	}

	_resetSemanticOverlayState(pageIndex = null, retained) {
		// Desktop overlays keep their identity when another link arrives.
		let shouldClear = value => {
			if (pageIndex !== null && value?.position?.pageIndex !== pageIndex && value?.pageIndex !== pageIndex) {
				return false;
			}
			return !retained?.some(link => link === value || link === value?.object || link.position === value);
		};
		let hadOverlayState = !!(
			shouldClear(this._hover) && this._hover
			|| shouldClear(this._selectedOverlay) && this._selectedOverlay
			|| this._focusedObject?.type === 'overlay' && shouldClear(this._focusedObject)
			|| this._lastFocusedObject?.type === 'overlay' && shouldClear(this._lastFocusedObject)
		);
		if (retained && !hadOverlayState) {
			return;
		}
		let closePopup = hadOverlayState && (!retained || shouldClear(this._selectedOverlay));
		if (closePopup) {
			this._overlayRevision++;
		}
		if (shouldClear(this._hover)) {
			this._hover = null;
		}
		if (shouldClear(this._selectedOverlay)) {
			this._selectedOverlay = null;
		}
		if (this._focusedObject?.type === 'overlay' && shouldClear(this._focusedObject)) {
			this._focusedObject = null;
		}
		if (this._lastFocusedObject?.type === 'overlay' && shouldClear(this._lastFocusedObject)) {
			this._lastFocusedObject = null;
		}
		if (closePopup) {
			this._onSetOverlayPopup(null);
		}
		for (let page of this._iframeWindow?.PDFViewerApplication?.pdfViewer?._pages || []) {
			if (pageIndex === null || page.id - 1 === pageIndex) {
				page.div.title = '';
			}
		}
	}

	_syncSelectionAfterSemanticChange() {
		let nativeSelection = false;
		if (this._selectionRanges.length && !this._selectionRanges[0].collapsed) {
			nativeSelection = this._nativeTextSelection?.hasSelection() || false;
			if (!nativeSelection) {
				let anchorRange = this._selectionRanges.find(range => range.anchor);
				let headRange = this._selectionRanges.find(range => range.head);
				if (anchorRange && headRange) {
					this._setSelectionRanges(getSelectionRanges(
						this._pdfPages,
						{
							pageIndex: anchorRange.position.pageIndex,
							offset: anchorRange.anchorOffset,
						},
						{
							pageIndex: headRange.position.pageIndex,
							offset: headRange.headOffset,
						}
					));
				}
			}
		}
		if (nativeSelection) {
			this._nativeTextSelection.syncNow();
		}
		if (this._iframeWindow?.PDFViewerApplication?.pdfDocument) {
			this._updateViewStats();
		}
	}

	_hasActiveInteraction() {
		return !!(this.pointerDownPosition || this._dragging);
	}

	_handleTextLayerRendered(event) {
		let originalPage = event.source;
		let textLayer = originalPage.div.querySelector('.textLayer');
		if (textLayer) {
			if (this._nativeTextSelection) {
				this._nativeTextSelection.handleTextLayerRendered(textLayer);
			}
			else {
				textLayer.draggable = true;
			}
		}
	}

	_getPageTextColorRegions(originalPage) {
		if (this._destroyed || this._preview) {
			return [];
		}
		let pageIndex = originalPage.id - 1;
		return Page.getTextColorRegions(this._pdfPages[pageIndex], pageIndex);
	}

	async _handlePageRendered(event) {
		if (this._destroyed) {
			return;
		}
		if (this._suspended) {
			// Suspended before the viewer had anything to release — release the
			// just-rendered pages and block the queue now
			this._applySuspended();
		}
		else {
			// The buffer just grew — trim it back to the pages worth keeping
			this._trimPageBuffer(PAGE_BUFFER_KEEP_RECENT);
		}
		let pageIndex = event.pageNumber - 1;
		let originalPage = event.source;
		let page = this._pages.find(x => x.pageIndex === pageIndex);
		let { isDetailView } = event;
		if (page) {
			page.refresh(isDetailView);
		}
		else {
			this._init2 && this._init2();

			if (this._preview) {
				let page = new Page(this, originalPage);
				this._pages.push(page);
				this._render();
				return;
			}

			if (this._primary && !this._pdfThumbnails) {
				this._initThumbnails();
			}

			// When actively changing zoom sometimes the PageView that was just attached no longer has canvas
			// which probably means that it is being destroyed
			if (!originalPage.canvas) {
				return;
			}

			let page = new Page(this, originalPage);

			this._pages.push(page);
			this._render();
		}

		if (this._preview) {
			return;
		}
		this._documentData.registerPage(pageIndex, originalPage.pdfPage);
		let pageData = await this._ensureBasicPageData(pageIndex, originalPage.pdfPage);
		if (pageData && !this._destroyed) {
			this._render();
		}
	}

	_handlePageDestroy(originalPage) {
		let pageIndex = originalPage.id - 1;
		this._pages = this._pages.filter(x => x.originalPage !== originalPage);
		if (!this._destroyed && this._options?.linkScan) {
			this._resetSemanticOverlayState(pageIndex);
		}
		this._documentData.releasePage(pageIndex);
	}

	/**
	 * Get sortIndex and pageLabel for a given position.
	 * Used by the SDT overlay to produce source-format annotation metadata.
	 */
	getAnnotationMeta(position) {
		let pageIndex = position.pageIndex ?? 0;
		return {
			sortIndex: getSortIndex(this._pdfPages, position),
			pageLabel: this._getPageLabel(pageIndex, true),
		};
	}

	getSDTLocation(sdtData) {
		let blockIndex = this.getVisibleBlockIndex(sdtData);
		return blockIndex === null ? null : { href: '#sdt-' + blockIndex };
	}

	createSDTBlockCropProvider(sdtData) {
		return createSDTBlockCropProvider(
			sdtData,
			(pageIndex, rects) => this._pdfRenderer.renderRegionCrops(pageIndex, rects)
		);
	}

	// Top-level SDT block index for the first non-excluded block whose
	// rect overlaps the current viewport, or null.
	getVisibleBlockIndex(sdtData) {
		let pdfViewer = this._iframeWindow?.PDFViewerApplication?.pdfViewer;
		let viewerContainer = this._iframeWindow?.document?.getElementById('viewerContainer');
		if (!pdfViewer || !viewerContainer || !sdtData?.content) {
			return null;
		}
		let visibleRect = [
			viewerContainer.scrollLeft,
			viewerContainer.scrollTop,
			viewerContainer.scrollLeft + viewerContainer.clientWidth,
			viewerContainer.scrollTop + viewerContainer.clientHeight,
		];

		// Cover the page(s) visible in the viewport. Fall back to the current
		// page when _getVisiblePages reports nothing (e.g., before first paint).
		let visiblePages = pdfViewer._getVisiblePages().views;
		let pageIndices = visiblePages.map(v => v.id - 1).sort((a, b) => a - b);
		if (!pageIndices.length) {
			let cur = pdfViewer.currentPageNumber - 1;
			if (cur >= 0) pageIndices = [cur];
			else return null;
		}

		for (let pageIdx of pageIndices) {
			let span = getPageBlockSpan(sdtData, pageIdx);
			if (!span) continue;
			for (let i = span.startIndex; i < span.endIndexExclusive; i++) {
				let block = sdtData.content[i];
				if (!block || block.flowClass === 'excluded') continue;
				if (this._blockIntersectsRect(block, visibleRect)) {
					return i;
				}
			}
		}
		return null;
	}

	// Does any of `block`'s anchor rects, projected into viewer-container
	// coords, overlap `viewRect` (also in viewer-container coords)? If the
	// block has no spatial info, treat it as a match so blocks without anchor
	// data can still anchor a starting point.
	_blockIntersectsRect(block, viewRect) {
		let pageRects = block.anchor?.pageRects;
		if (!pageRects?.length) return true;
		for (let pr of pageRects) {
			let rect;
			try {
				rect = this.getPositionBoundingViewRect({
					pageIndex: pr[0],
					rects: [[pr[1], pr[2], pr[3], pr[4]]],
				});
			}
			catch {
				continue;
			}

			if (quickIntersectRect(rect, viewRect)) {
				return true;
			}
		}
		return false;
	}

	// Current text selection as a PDFPosition, or null. Mirrors the position
	// shape used by highlight annotations: the rects from the first selected
	// page, plus nextPageRects when the selection spans onto the next page.
	getSelectionPosition() {
		if (!this._selectionRanges?.length || this._selectionRanges[0].collapsed) return null;
		let ranges = this._selectionRanges
			.slice()
			.sort((a, b) => a.pageIndex - b.pageIndex)
			.slice(0, 2);
		let position = { ...ranges[0].position };
		if (ranges.length === 2) {
			position.nextPageRects = ranges[1].position.rects;
		}
		return position;
	}

	clearSelection() {
		if (this._nativeTextSelection) {
			this._nativeTextSelection.clear();
		}
		else {
			this._setSelectionRanges();
		}
		this._iframeWindow.getSelection()?.removeAllRanges();
	}

	navigateToSDTBlock(sdtData, blockIndex) {
		let pagesCount = sdtData?.catalog?.pages?.length ?? 0;
		for (let pageIdx = 0; pageIdx < pagesCount; pageIdx++) {
			let span = getPageBlockSpan(sdtData, pageIdx);
			if (span && blockIndex >= span.startIndex && blockIndex < span.endIndexExclusive) {
				this.navigate({ pageIndex: pageIdx }, { skipHistory: true, behavior: 'instant' });
				return;
			}
		}
	}

	_getPageLabel(pageIndex, usePrevAnnotation) {
		let pageLabel = this._pageLabels[pageIndex] || (pageIndex + 1).toString()/* || '-'*/;
		if (usePrevAnnotation) {
			let annotations = this._annotations.slice().reverse();
			for (let annotation of annotations) {
				// Ignore read-only annotation because user can't fix its page label
				if (!annotation.readOnly
					&& annotation.pageLabel !== '-'
					&& annotation.position.pageIndex <= pageIndex) {
					let deltaPageLabel = parseInt(this._pageLabels[pageIndex]) - parseInt(this._pageLabels[annotation.position.pageIndex]);
					let deltaPageIndex = pageIndex - annotation.position.pageIndex;
					if (
						deltaPageLabel === deltaPageIndex
						&& (
							parseInt(annotation.pageLabel) == annotation.pageLabel
							|| (/[0-9]+[-\u2013][0-9]+/).test(annotation.pageLabel)
						)
					) {
						pageLabel = (pageIndex + (parseInt(annotation.pageLabel) - annotation.position.pageIndex)).toString();
					}
					break;
				}
			}
		}
		return pageLabel;
	}

	_clearFocus() {
		this._focusedObject = null;
		this._render();
	}

	_getVisibleObjects(objects) {
		let visiblePages = this._iframeWindow.PDFViewerApplication.pdfViewer._getVisiblePages();
		let visibleObjects = [];

		let scrollY = this._iframeWindow.PDFViewerApplication.pdfViewer.scroll.lastY;
		let scrollX = this._iframeWindow.PDFViewerApplication.pdfViewer.scroll.lastX;

		for (let view of visiblePages.views) {
			let visibleRect = [
				scrollX,
				scrollY,
				scrollX + this._iframeWindow.innerWidth,
				scrollY + this._iframeWindow.innerHeight,
			];

			let pageIndex = view.id - 1;

			for (let object of objects) {
				let pos = object.object.position;
				// Match objects that belong to this page (including spillover to next page)
				if (!(pos.pageIndex === pageIndex
					|| (pos.nextPageRects && pos.pageIndex + 1 === pageIndex))) {
					continue;
				}

				let p = p2v(pos, view.view.viewport, pageIndex);
				let br = getPositionBoundingRect(p, pageIndex);
				let absoluteRect = [
					view.x + br[0],
					view.y + br[1],
					view.x + br[2],
					view.y + br[3],
				];

				if (quickIntersectRect(absoluteRect, visibleRect)) {
					object.pageIndex = pageIndex;
					object.rect = absoluteRect;
					visibleObjects.push(object);
				}
			}
		}

		return visibleObjects;
	}

	_focusNext(side) {
		let visiblePages = this._iframeWindow.PDFViewerApplication.pdfViewer._getVisiblePages();

		let scrollY = this._iframeWindow.PDFViewerApplication.pdfViewer.scroll.lastY;
		let scrollX = this._iframeWindow.PDFViewerApplication.pdfViewer.scroll.lastX;

		// Collect all candidate objects (annotations + overlays) with their positions
		let objects = [];
		for (let view of visiblePages.views) {
			let pageIndex = view.id - 1;
			let pdfPage = this._pdfPages[pageIndex];
			let overlays = [];
			if (pdfPage) {
				overlays = pdfPage.overlays.filter(x => x.type !== 'reference');
			}

			for (let annotation of this._annotations) {
				objects.push({ type: 'annotation', object: annotation, position: annotation.position });
			}
			for (let overlay of overlays) {
				objects.push({ type: 'overlay', object: overlay, position: overlay.position });
			}
		}

		// Extract objects visible in the viewport
		let visibleObjects = this._getVisibleObjects(objects);

		let nextObject;

		let focusedObject;
		if (this._focusedObject) {
			for (let visibleObject of visibleObjects) {
				if (visibleObject.object === this._focusedObject.object
					&& visibleObject.pageIndex === this._focusedObject.pageIndex) {
					focusedObject = visibleObject;
				}
			}
		}

		if (focusedObject && side) {
			let otherObjects = visibleObjects.filter(x => x !== focusedObject);
			nextObject = getClosestObject(focusedObject.rect, otherObjects, side);
		}
		else {
			let cornerPointRect = [scrollX, scrollY, scrollX, scrollY];
			nextObject = getClosestObject(cornerPointRect, visibleObjects);
		}

		if (nextObject) {
			this._focusedObject = nextObject;
			this._onFocusAnnotation(nextObject.object);
			this._lastFocusedObject = this._focusedObject;
			this._render();
			if (this._selectedOverlay) {
				this._selectedOverlay = null;
				this._onSetOverlayPopup(null);
			}
		}
		return !!this._focusedObject;
	}

	getPageByIndex(pageIndex) {
		return this._pages.find(x => x.pageIndex === pageIndex);
	}


	_render(pageIndexes) {
		for (let page of this._pages) {
			if (!pageIndexes || pageIndexes.includes(page.pageIndex)) {
				page.render();
			}
		}
	}

	destroy() {
		if (this._destroyed) {
			return;
		}
		this._destroyed = true;
		this._cancelPendingPageTurn();
		window.removeEventListener('webviewerloaded', this._handleWebViewerLoaded);
		this._sdtIntegration?.destroy();
		this._searchController.destroy();
		this._documentData.destroy();
		this._overlayRevision++;
		this._resolveInitializedPromise?.(false);
		this._resolveInitializedPromise = null;
		this._resolvePageLabels();
		this._overlayPopupDelayer.destroy();
		this._nativeTextSelection?.destroy();
		this._clearPendingBackdropTap();
		clearTimeout(this._penActiveTimeout);
	}

	// Log once and disable a memory feature if the pdf.js fork stops exposing
	// a method it depends on, instead of silently leaking or throwing on every use
	_checkViewerAPI(object, methods, feature) {
		if (methods.every(x => typeof object?.[x] === 'function')) {
			return true;
		}
		if (!this._missingViewerAPIWarned) {
			this._missingViewerAPIWarned = true;
			console.error(`pdf.js viewer API required for ${feature} is missing`);
		}
		return false;
	}

	// Release rendered pages and block rendering while the view is in a hidden
	// (background) tab, and restore them when the tab is shown again.
	// Destroying page views releases their canvases and extracted page data,
	// and pdfDocument.cleanup() releases worker-side fonts and images. The
	// reader instance, worker, parsed document and all UI state stay alive, so
	// resuming only needs to re-render the visible pages (~60 ms)
	setSuspended(suspended) {
		suspended = !!suspended;
		if (this._suspended === suspended) {
			return;
		}
		this._suspended = suspended;
		this._applySuspended();
	}

	// Applied separately from setSuspended, because a view suspended before the
	// viewer has initialized (e.g. a background tab whose document is still
	// loading when the suspension timeout fires) has to be re-suspended when
	// its pages start rendering
	_applySuspended() {
		let app = this._iframeWindow?.PDFViewerApplication;
		let queue = app?.pdfRenderingQueue;
		if (!app?.pdfViewer || !this._checkViewerAPI(queue, ['renderHighestPriority'], 'tab suspension')) {
			return;
		}
		if (this._suspended) {
			// Shadow the queue's only rendering entry point, so that destroyed
			// pages aren't immediately re-rendered while the tab is hidden (e.g.
			// on a window resize). Restored by deleting the own property below
			queue.renderHighestPriority = () => {};
			for (let pageView of app.pdfViewer._pages) {
				pageView.destroy();
			}
			// Rejects if a render is still in flight; the pages are destroyed, so
			// the cleanup will happen on the next idle timeout instead
			app.pdfDocument?.cleanup().catch(() => {});
		}
		else {
			delete queue.renderHighestPriority;
			app.pdfViewer.update();
		}
	}

	// Destroy rendered pages that are outside the visible range, keeping the
	// visible pages, their immediate neighbors (which the rendering queue would
	// immediately re-render anyway — its pre-render lookahead is one page), and
	// the `keep` most recently used pages beyond that. pdf.js's own buffer only
	// evicts beyond 10 pages and its size isn't reachable from outside
	_trimPageBuffer(keep) {
		let pdfViewer = this._iframeWindow?.PDFViewerApplication?.pdfViewer;
		if (!pdfViewer
			|| !this._checkViewerAPI(pdfViewer, ['getCachedPageViews', '_getVisiblePages'], 'page buffer trimming')) {
			return;
		}
		let visiblePages = pdfViewer._getVisiblePages();
		if (!visiblePages.ids.size) {
			return;
		}
		let keepIds = new Set();
		for (let id of visiblePages.ids) {
			keepIds.add(id - 1).add(id).add(id + 1);
		}
		// Cached views iterate oldest first
		let trimmable = [...pdfViewer.getCachedPageViews()].filter(x => !keepIds.has(x.id));
		for (let pageView of trimmable.slice(0, Math.max(0, trimmable.length - keep))) {
			pageView.destroy();
		}
	}

	// Release as much memory as possible without a visible effect and without
	// blocking rendering: keep only the on-screen pages and drop worker-side
	// decoded resources. Safe to call on the currently selected tab (e.g. on a
	// memory-pressure notification) — trimmed pages re-render when scrolled to
	trimMemory() {
		this._trimPageBuffer(0);
		this._sdtIntegration?.trimMemory();
		this._iframeWindow?.PDFViewerApplication?.pdfDocument?.cleanup().catch(() => {});
	}

	startSDT() {
		return this._sdtIntegration?.start();
	}

	focus() {
		if (this._destroyed) {
			return;
		}
		this._iframe.focus();
		// this._iframeWindow.focus();
	}

	async renderPageAnnotationsOnCanvas(canvas, viewport, pageIndex) {
		// Underline annotations need pdfPage[pageIndex].chars to determine text rotation
		if (this._annotations.find(x => x.position.pageIndex === pageIndex && x.type === 'underline')) {
			await this._ensureBasicPageData(pageIndex);
		}
		drawAnnotationsOnCanvas(canvas, viewport, this._annotations, pageIndex, this._pdfPages);
	}

	navigateToPosition(position, options = {}) {
		this._cancelPendingPageTurn();
		let element = this._iframeWindow.document.getElementById('viewerContainer');
		let pdfViewer = this._iframeWindow.PDFViewerApplication.pdfViewer;

		let rect = this.getPositionBoundingViewRect(position);

		let { clientWidth, clientHeight, scrollWidth, scrollHeight } = element;
		let scrollTop = element.scrollTop;
		let scrollLeft = element.scrollLeft;

		let inlineNearest = options.inline === 'nearest';
		if (options.ifNeeded && !inlineNearest) {
			let margin = options.visibilityMargin || 0;
			let visibleRect = [
				scrollLeft - margin,
				scrollTop - margin,
				scrollLeft + clientWidth + margin,
				scrollTop + clientHeight + margin
			];
			let intersects = !(
				rect[0] > visibleRect[2]
				|| rect[2] < visibleRect[0]
				|| rect[1] > visibleRect[3]
				|| rect[3] < visibleRect[1]
			);
			if (intersects) {
				return;
			}
		}

		let { left, top } = getScrollTarget({
			rect,
			scrollLeft,
			scrollTop,
			clientWidth,
			clientHeight,
			block: options.block,
			inline: options.inline,
			ifNeeded: options.ifNeeded,
			visibilityMargin: options.visibilityMargin || 0,
		});
		let page = this._options.platform === 'android' && !options.ifNeeded && !options.inline
			&& (options.block ?? 'center') === 'center'
			? pdfViewer.getPageView(position.pageIndex)
			: null;
		if (page?.pdfPage) {
			let { div } = page;
			let horizontal = pdfViewer.scrollMode === HORIZONTAL_SCROLL_MODE;
			let bounds = div.getBoundingClientRect();
			let pageLeft = bounds.left + scrollLeft + div.clientLeft;
			let pageTop = bounds.top + scrollTop + div.clientTop;
			let pageTarget = getPageScrollTarget({
				rect,
				pageRect: [pageLeft, pageTop, pageLeft + div.clientWidth, pageTop + div.clientHeight],
				scrollLeft,
				clientWidth,
				clientHeight,
				horizontal,
			});
			left = pageTarget.left;
			// Don't hide a cross-page annotation's continuation below the viewport.
			if (!position.nextPageRects || horizontal) {
				top = pageTarget.top;
			}
		}
		if (inlineNearest && typeof left !== 'number' && typeof top !== 'number') {
			return;
		}

		// Clamp within bounds only if defined
		if (typeof left === 'number') {
			left = Math.max(0, Math.min(left, scrollWidth - clientWidth));
		}
		if (typeof top === 'number') {
			top = Math.max(0, Math.min(top, scrollHeight - clientHeight));
		}

		let { first, last } = this._iframeWindow.PDFViewerApplication.pdfViewer._getVisiblePages();
		let startPageIndex = first.id - 1;
		let endPageIndex = last.id - 1;
		startPageIndex--;
		endPageIndex++;
		let close = startPageIndex <= position.pageIndex && position.pageIndex <= endPageIndex;

		// Build scroll options, only include axes that are defined
		let scrollOptions = {
			behavior: options.behavior || (close ? 'smooth' : 'instant')
		};
		if (typeof left === 'number') scrollOptions.left = left;
		if (typeof top === 'number') scrollOptions.top = top;

		element.scrollTo(scrollOptions);
	}

	setPageLabels(pageLabels) {
		this._pageLabels = pageLabels;
		this._resolvePageLabels();

		let pages = this._iframeWindow?.PDFViewerApplication?.pdfViewer?._pages || [];
		for (let i = 0; i < pages.length; i++) {
			let page = pages[i];
			let label = pageLabels[i];
			if (label != i + 1) {
				page.div.setAttribute('aria-label', `Page: ${label}. Index: ${i + 1}`);
			}
			else {
				page.div.setAttribute('aria-label', `Page: cd ${i + 1}`);
			}
		}
	}

	renderThumbnails(pageIndexes, options) {
		this._pdfThumbnails?.render(pageIndexes, options);
	}

	renderAnnotationImages(ids) {
		if (this._pdfRenderer) {
			this._pdfRenderer.renderAnnotationImages(ids);
		}
		else {
			// The renderer is created after the first page is rendered,
			// so buffer requests arriving before that
			(this._pendingAnnotationImageIDs ??= []).push(...ids);
		}
	}

	setReadOnly(readOnly) {
		this._readOnly = readOnly;
	}

	setPenActive(penActive) {
		if (penActive) {
			this._markPenActive();
		}
		else {
			this._clearPenActive();
		}
	}

	setPenExclusive(penExclusive) {
		this._penExclusive = penExclusive;
		this._updatePenActiveState();
	}

	_isPenInUse() {
		// Web annotation tools retain touch-action:none for iOS Safari.
		return this._options.platform !== 'web' && (this._penActive || this._penExclusive);
	}

	// A pen only matters while annotating, so it isn't tracked with the pointer and hand tools
	_isAnnotationToolActive() {
		return !['pointer', 'hand'].includes(this._tool.type);
	}

	_markPenActive() {
		this._penActive = true;
		this._updatePenActiveState();
		clearTimeout(this._penActiveTimeout);
		this._penActiveTimeout = setTimeout(() => this._clearPenActive(), PEN_ACTIVE_TIMEOUT);
	}

	_clearPenActive() {
		this._penActive = false;
		clearTimeout(this._penActiveTimeout);
		this._penActiveTimeout = null;
		this._updatePenActiveState();
	}

	// Exposed to CSS, which can't tell a pen from a finger when choosing touch-action
	_updatePenActiveState() {
		this._iframeWindow?.document.documentElement.toggleAttribute('data-pen-active', this._isPenInUse());
	}

	_handlePenSignal(event) {
		if (event.pointerType === 'pen' && this._isAnnotationToolActive()) {
			this._markPenActive();
		}
	}

	// A pointer other than the one that started the current pointer action, e.g. a palm
	// resting on the screen while a pen is drawing
	_isForeignPointer(event) {
		let pointerDownTap = this._pointerDownTap;
		return pointerDownTap?.pointerType === 'pen'
			&& event?.pointerId !== undefined
			&& event.pointerId !== pointerDownTap.pointerId;
	}

	setTool(tool) {
		if (this._options.platform === 'android'
			&& tool.type !== this._tool.type
			&& this._textAnnotationFocused()) {
			this.finishTextAnnotationEditing();
		}
		if (tool.type === 'hand') {
			this._iframeWindow.PDFViewerApplication.pdfCursorTools.switchTool(1);
		}
		else {
			this._iframeWindow.PDFViewerApplication.pdfCursorTools.switchTool(0);
		}

		if (this._options.platform === 'web') {
			this._iframeWindow.document.getElementById('viewerContainer').style.touchAction = tool.type !== 'pointer' ? 'none' : 'auto';
		}
		this._iframeWindow.document.documentElement.toggleAttribute(
			'data-android-annotation-tool',
			this._options.platform === 'android' && !['pointer', 'hand'].includes(tool.type)
		);
		this._tool = tool;
		if (!this._isAnnotationToolActive()) {
			this._clearPenActive();
		}
		this._nativeTextSelection?.updateEnabledState();
		this.updateCursor();
	}

	setAnnotations(annotations) {
		let affected = getAffectedAnnotations(this._annotations, annotations, true);
		let { created, updated, deleted } = affected;
		this._annotations = annotations;
		if (this._focusedObject?.type === 'annotation') {
			if (updated.find(x => x.id === this._focusedObject.object.id)) {
				this._focusedObject.object = updated.find(x => x.id === this._focusedObject.object.id);
			}
			else if (deleted.find(x => x.id === this._focusedObject.object.id)) {
				this._focusedObject = null;
			}
		}

		if (this._lastFocusedObject?.type === 'annotation') {
			if (updated.find(x => x.id === this._lastFocusedObject.object.id)) {
				this._lastFocusedObject.object = updated.find(x => x.id === this._lastFocusedObject.object.id);
			}
			else if (deleted.find(x => x.id === this._lastFocusedObject.object.id)) {
				this._lastFocusedObject = null;
			}
		}

		let all = [...created, ...updated, ...deleted];
		let pageIndexes = getPageIndexesFromAnnotations(all);
		this._render(pageIndexes);
		if (this._primary && !this._preview) {
			this._pdfThumbnails?.rerender(pageIndexes);
			this._pdfRenderer?.start();
		}
	}

	setLightTheme(theme) {
		this._lightTheme = theme;
		this._updateColorScheme();
	}

	setDarkTheme(theme) {
		this._darkTheme = theme;
		this._updateColorScheme();
	}

	setColorScheme(colorScheme) {
		if (this._forcedColorScheme === colorScheme) {
			return;
		}
		this._forcedColorScheme = colorScheme;
		this._updateColorScheme();
	}

	setAnnotationPopup(popup) {
		this._annotationPopup = popup;
	}

	setSelectionPopup(popup) {
		this._selectionPopup = popup;
	}

	setOverlayPopup(popup) {
		this._overlayPopup = popup;
		this._overlayPopupDelayer.setOpen(!!popup);
	}

	async setReadAloudState(state) {
		let previousState = this._readAloudState;
		this._readAloudState = state;

		if (state.segments !== previousState?.segments) {
			this._buildReadAloudParagraphIndex(state.segments);
		}

		if (state.active && !previousState?.active) {
			this._readAloudPositionLocked = true;
		}

		let activePosition = state.activeSegment?.sourcePosition;

		if (state.active && previousState?.paused && !state.paused
			&& activePosition
			&& this._isPositionInViewBounds(activePosition)) {
			this._readAloudPositionLocked = true;
		}

		if (!state.popupOpen) {
			this._readAloudHighlightedPosition = null;
			this._readAloudSentenceHighlightedPosition = null;
			clearTimeout(this._readAloudSentenceTimeout);
			this._hideReadAloudJumpButton();
			this._render();
			return;
		}

		if (activePosition?.pageIndex !== undefined) {
			// The primary highlight tracks the user's chosen granularity; it falls
			// back to a coarser level when finer-grained data isn't available
			// (e.g., paragraph-granularity segments have no sentence/word data).
			this._readAloudHighlightedPosition = this._resolveReadAloudPrimaryPosition(state, activePosition);

			// After a skip whose granularity differs from the primary highlight,
			// briefly flash the unit at the skip granularity so it's clear what
			// the skip moved by. Only retrigger when the active segment changes
			// so word-level updates don't keep resetting the timeout.
			let segmentChanged = state.activeSegment !== previousState?.activeSegment;
			if (segmentChanged) {
				clearTimeout(this._readAloudSentenceTimeout);
				let highlightSelector = this._resolveReadAloudSkipHighlightPosition(state, activePosition);
				if (highlightSelector) {
					this._readAloudSentenceHighlightedPosition = highlightSelector;
					this._readAloudSentenceTimeout = setTimeout(() => {
						this._readAloudSentenceHighlightedPosition = null;
						this._render();
					}, 2000);
				}
				else {
					this._readAloudSentenceHighlightedPosition = null;
				}
			}
			this._render();

			// If the Read Aloud annotation popup isn't open and position is locked, navigate to the current segment
			if (!state.annotationPopup && this._readAloudPositionLocked) {
				setTimeout(() => {
					this._readAloudScrolling = true;
					this.navigateToPosition(activePosition, {
						ifNeeded: true,
						visibilityMargin: -this._iframeWindow.innerHeight / 4,
						block: 'center',
						inline: 'nearest',
						behavior: 'smooth'
					});

					let viewerContainer = this._iframeWindow.document.getElementById('viewerContainer');
					if (viewerContainer) {
						debounceUntilScrollFinishes(viewerContainer).then(() => {
							this._readAloudScrolling = false;
						});
					}
					else {
						this._readAloudScrolling = false;
					}
				});
			}
		}
	}

	get hasReadAloudTarget() {
		return this._selectionRanges.length && !this._selectionRanges[0].collapsed;
	}

	lockPositionToReadAloud() {
		this._readAloudPositionLocked = true;
	}

	/**
	 * Resolve the primary Read Aloud highlight position for the user's chosen
	 * granularity, falling back coarser when finer-grained data isn't available
	 */
	_resolveReadAloudPrimaryPosition(state, activePosition) {
		switch (this._effectiveReadAloudPrimaryGranularity(state)) {
			case 'word': {
				let wordPosition = state.activeWordSourcePosition;
				return wordPosition?.pageIndex !== undefined ? wordPosition : null;
			}
			case 'sentence':
				return activePosition;
			case 'paragraph':
			default: {
				let paragraphPosition = state.activeSegment?.paragraphSourcePosition;
				return paragraphPosition?.pageIndex !== undefined ? paragraphPosition : activePosition;
			}
		}
	}

	/**
	 * Resolve the brief flash highlight position that should appear after a
	 * skip whose granularity isn't already shown by the primary highlight.
	 * Returns null when the skip granularity matches the primary or there's
	 * no recent skip to acknowledge.
	 */
	_resolveReadAloudSkipHighlightPosition(state, activePosition) {
		if (!state.lastSkipGranularity) {
			return null;
		}
		if (state.lastSkipGranularity === this._effectiveReadAloudPrimaryGranularity(state)) {
			return null;
		}
		if (state.lastSkipGranularity === 'sentence') {
			return activePosition;
		}
		if (state.lastSkipGranularity === 'paragraph') {
			let paragraphPosition = state.activeSegment?.paragraphSourcePosition;
			return paragraphPosition ?? null;
		}
		return null;
	}

	_effectiveReadAloudPrimaryGranularity(state) {
		if (state.highlightGranularity === 'word' && state.segmentGranularity === 'sentence') {
			return 'word';
		}
		if (state.highlightGranularity === 'sentence' && state.segmentGranularity === 'sentence') {
			return 'sentence';
		}
		return 'paragraph';
	}

	isPositionNearView(position) {
		if (typeof position?.pageIndex !== 'number') return true;
		let currentPageNumber = this._iframeWindow?.PDFViewerApplication?.pdfViewer?.currentPageNumber;
		if (!currentPageNumber) return true;
		return Math.abs(position.pageIndex - (currentPageNumber - 1)) <= 5;
	}

	_isPositionInViewBounds(position) {
		let viewerContainer = this._iframeWindow?.document.getElementById('viewerContainer');
		if (!viewerContainer) {
			return false;
		}

		let rect = this.getPositionBoundingViewRect(position);
		let visibleRect = [
			viewerContainer.scrollLeft,
			viewerContainer.scrollTop,
			viewerContainer.scrollLeft + viewerContainer.clientWidth,
			viewerContainer.scrollTop + viewerContainer.clientHeight
		];

		return quickIntersectRect(rect, visibleRect);
	}

	setFindState(state) {
		this._searchController.setState(state);
	}

	findNext() {
		this._searchController.next();
	}

	findPrevious() {
		this._searchController.previous();
	}

	getFindResultsForPage(pageIndex) {
		return this._searchController.getResultsForPage(pageIndex);
	}

	// After the search result is switched to, record which node the
	// search result is in to place screen readers' virtual cursor on it.
	a11yWillPlaceVirtCursorOnSearchResult = debounce(async () => {
		let revision = this._searchController.revision;
		let findState = this._searchController.state;
		if (!findState.result?.annotation) return;
		let { position } = findState.result.annotation;
		await this._ensureBasicPageData(position.pageIndex);
		if (position.nextPageRects) {
			await this._ensureBasicPageData(position.pageIndex + 1);
		}
		if (!this._searchController.isRevisionCurrent(revision)) {
			return;
		}
		let range = getSelectionRangesByPosition(
			this._pdfPages,
			position,
			{ applyFlow: false }
		);
		if (!range.length) return;
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer.getPageView(position.pageIndex);
		// The page may have been unloaded, in which case we need to wait for it to be rendered
		let waitCounter = 0;
		while (!page.div.querySelector('.textLayer') && waitCounter < 5) {
			await new Promise(resolve => setTimeout(resolve, 250));
			if (!this._searchController.isRevisionCurrent(revision)) {
				return;
			}
			waitCounter += 1;
		}
		let container = page.div.querySelector('.textLayer');
		if (!container) return;
		let startNode = getNodeOffset(container, range[0].anchorOffset)?.node;
		let endNode = getNodeOffset(
			container,
			Math.max(range[0].anchorOffset, range[0].headOffset)
		)?.node;
		// pick node corresponding to the range that actually contains the query
		let node = endNode?.textContent?.includes(findState.query) ? endNode : startNode ?? endNode;
		if (node) {
			this._a11yVirtualCursorTarget = node.parentNode;
		}
	}, A11Y_VIRT_CURSOR_DEBOUNCE_LENGTH);

	// Record the current page that the virtual cursor enter when focus enters the content.
	// Debounce to not run this on every view stats update.
	a11yRecordCurrentPage = debounce(() => {
		// Do not interfere with marking search results as virtual cursor targets
		if (this._searchController.state?.active) return;
		let { currentPageNumber } = this._iframeWindow.PDFViewerApplication.pdfViewer;
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer.getPageView(currentPageNumber - 1);
		// Mark the current page. Note: page.div is never removed but its content can be.
		// If the target were to be set on anything inside of page.div, JAWS would loose its virtual
		// cursor if the page is unloaded.
		this._a11yVirtualCursorTarget = page.div;
		if (this._a11yShouldFocusVirtualCursorTarget) {
			this._a11yShouldFocusVirtualCursorTarget = false;
			placeA11yVirtualCursor(this._a11yVirtualCursorTarget);
		}
	}, A11Y_VIRT_CURSOR_DEBOUNCE_LENGTH);

	setSelectedAnnotationIDs(ids) {
		this._selectedAnnotationIDs = ids;
		if (this._nativeTextSelection) {
			this._nativeTextSelection.clear();
		}
		else {
			this._setSelectionRanges();
		}
		// this._clearFocus();

		this._render();

		// Close annotation popup each time when any annotation is selected, because the click is what opens the popup
		this._onSetAnnotationPopup();
	}

	_openAnnotationPopup() {
		let annotations = this.getSelectedAnnotations();
		if (annotations.length === 1) {
			let annotation = annotations[0];
			let node = this._iframeWindow.document.getElementById('viewerContainer');
			let rect = this.getClientRectForPopup(annotation.position, node.scrollLeft, node.scrollTop);
			this._onSetAnnotationPopup({ rect, annotation });
		}
	}

	async _openOverlayPopup(overlay, revision = this._overlayRevision) {
		if (revision !== this._overlayRevision
				|| (this._options?.linkScan && !this._pdfPages[overlay.position.pageIndex]?.overlays.includes(overlay))) {
			return;
		}
		this._selectedOverlay = overlay;
		let rect = this.getClientRect(
			overlay.position.rects[0],
			overlay.position.pageIndex
		);
		let popup = { ...overlay, rect };
		if (overlay.type === 'internal-link') {
			let preview = await this._pdfRenderer?.renderPreviewPage(
				overlay.destinationPosition
			);
			if (!preview || revision !== this._overlayRevision || this._selectedOverlay !== overlay) {
				return;
			}
			Object.assign(popup, preview);
		}
		this._onSetOverlayPopup(popup);
	}

	_setSelectionRanges(selectionRanges) {
		this._selectionRanges = selectionRanges || [];
		let selectionRange = this._selectionRanges[0];
		if (selectionRange && !selectionRange.collapsed) {
			let rect = this.getClientRectForPopup(selectionRange.position);
			let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
			this._onSetSelectionPopup({ rect, annotation });
		}
		else {
			this._onSetSelectionPopup();
		}
	}

	_clearPointerAction() {
		this._releaseTouchTransform();
		this.action = null;
		this.pointerDownPosition = null;
		this._pointerDownTriggered = false;
		this._pointerDownTap = null;
		this._autoScroll?.disable();
	}

	_scrollSelectionHeadIntoView(selectionRanges) {
		let selectionRange = selectionRanges.find(x => !x.collapsed && x.head);
		if (selectionRange) {
			let { chars } = this._pdfPages[selectionRange.pageIndex];
			let char = chars[selectionRange.headOffset];
			this.navigateToPosition({
				pageIndex: selectionRange.pageIndex,
				rects: [char.rect]
			}, { block: 'nearest' });
		}
	}

	_isSelectionCollapsed() {
		return !this._selectionRanges.length || !!this._selectionRanges[0].collapsed;
	}

	showAnnotations(show) {

	}

	zoomReset() {
		this.zoomPageWidth();
	}

	zoomIn() {
		this._iframeWindow.PDFViewerApplication.zoomIn();
	}

	zoomOut() {
		this._iframeWindow.PDFViewerApplication.zoomOut();
	}

	zoomPageWidth() {
		this._iframeWindow.PDFViewerApplication.pdfViewer.currentScaleValue = 'page-width';
	}

	zoomPageHeight() {
		this._iframeWindow.PDFViewerApplication.pdfViewer.currentScaleValue = 'page-fit';
	}

	zoomAuto() {
		this._iframeWindow.PDFViewerApplication.pdfViewer.currentScaleValue = 'auto';
	}

	_clearPendingBackdropTap(call = false) {
		let tap = this._pendingBackdropTap;
		if (!tap) {
			return;
		}
		this._iframeWindow.clearTimeout(tap.timeout);
		this._pendingBackdropTap = null;
		if (call && !this._destroyed) {
			tap.callback();
		}
	}

	_isDoubleTapCandidate(event) {
		return this._options.platform === 'android'
			&& event.pointerType === 'touch'
			&& isDoubleTap(this._pendingBackdropTap, {
				x: event.clientX,
				y: event.clientY,
				time: Date.now(),
			});
	}

	_getEdgePageTurnDirection(event, clientX) {
		if (this._options.platform !== 'android'
				|| !['touch', 'pen'].includes(event.pointerType)) {
			return null;
		}

		let pdfViewer = this._iframeWindow.PDFViewerApplication.pdfViewer;
		if (pdfViewer.scrollMode !== HORIZONTAL_SCROLL_MODE) {
			return null;
		}

		let width = this._iframeWindow.innerWidth;
		if (!(width > 0)) {
			return null;
		}

		let margin = Math.min(
			width * PAGE_TURN_TAP_MARGIN_FRACTION,
			PAGE_TURN_TAP_MAX_MARGIN_PX
		);
		if (clientX <= margin) {
			return 'previous';
		}
		if (clientX >= width - margin) {
			return 'next';
		}
		return null;
	}

	_resolveBackdropTap(event, pageTurnDirection) {
		if (pageTurnDirection === 'previous') {
			this.navigateToPreviousPage();
			this._onEdgePageTurnTap?.();
		}
		else if (pageTurnDirection === 'next') {
			this.navigateToNextPage();
			this._onEdgePageTurnTap?.();
		}
		else {
			this._onBackdropTap(event);
		}
	}

	_scheduleBackdropTap(event, pageTurnDirection) {
		this._clearPendingBackdropTap(true);
		let tap = {
			x: event.clientX,
			y: event.clientY,
			time: Date.now(),
			callback: () => this._resolveBackdropTap(event, pageTurnDirection),
		};
		tap.timeout = this._iframeWindow.setTimeout(() => {
			if (this._pendingBackdropTap === tap) {
				this._pendingBackdropTap = null;
				tap.callback();
			}
		}, DOUBLE_TAP_DELAY);
		this._pendingBackdropTap = tap;
	}

	_adjustDoubleTapZoom(position, event, blockRect = null) {
		let win = this._iframeWindow;
		let container = win.document.getElementById('viewerContainer');
		let pageIndex = position.pageIndex;
		let anchorX = event.clientX;
		let anchorY = event.clientY;
		win.requestAnimationFrame(() => win.requestAnimationFrame(() => {
			if (this._destroyed) {
				return;
			}
			let point = position.rects[0];
			let pointRect = this.getClientRect([point[0], point[1], point[0], point[1]], pageIndex);
			container.scrollTop += pointRect[1] - anchorY;
			if (blockRect) {
				let clientRect = this.getClientRect(blockRect, pageIndex);
				let containerRect = container.getBoundingClientRect();
				let blockCenter = (clientRect[0] + clientRect[2]) / 2;
				let containerCenter = containerRect.left + container.clientWidth / 2;
				container.scrollLeft += blockCenter - containerCenter;
			}
			else {
				container.scrollLeft += pointRect[0] - anchorX;
			}
		}));
	}

	_handleDoubleTapZoom(event, position) {
		if (!position) {
			return false;
		}
		let win = this._iframeWindow;
		let pdfViewer = win.PDFViewerApplication.pdfViewer;
		let container = win.document.getElementById('viewerContainer');
		let page = pdfViewer._pages[position.pageIndex];
		if (!page) {
			return false;
		}

		if (page.div.getBoundingClientRect().width > container.clientWidth * 1.05) {
			pdfViewer.currentScaleValue = 'page-width';
			this._adjustDoubleTapZoom(position, event);
			return true;
		}

		let point = position.rects[0];
		let blockRect = getTextBlockRect(this._pdfPages[position.pageIndex]?.chars, point.slice(0, 2));
		let blockWidth = 0;
		if (blockRect) {
			let viewRect = p2v({ pageIndex: position.pageIndex, rects: [blockRect] }, page.viewport).rects[0];
			blockWidth = viewRect[2] - viewRect[0];
		}
		let targetScale = getDoubleTapTargetScale(
			pdfViewer.currentScale,
			blockWidth,
			container.clientWidth
		);
		if (!targetScale) {
			return false;
		}

		pdfViewer.currentScaleValue = targetScale;
		this._adjustDoubleTapZoom(position, event, blockRect);
		win.getSelection()?.removeAllRanges();
		return true;
	}

	getCurrentPosition() {
		let currentPageNumber = this._iframeWindow?.PDFViewerApplication?.pdfViewer?.currentPageNumber;
		return currentPageNumber ? { pageIndex: currentPageNumber - 1 } : null;
	}

	_getHistoryLocation() {
		let viewer = this._iframeWindow.PDFViewerApplication.pdfViewer;
		// Scrolling changes the viewport before PDF.js's next animation-frame update.
		viewer.update();
		if (!viewer._location) {
			return null;
		}
		let { pageNumber, top, left } = viewer._location;
		return { dest: [pageNumber - 1, { name: 'XYZ' }, left, top, null] };
	}

	_finishHistorySave() {
		let group = this._navigationGroup;
		let save = this._pendingHistorySave || (group?.ending && { group });
		if (!save || this._destroyed) {
			return;
		}
		let location;
		try {
			location = this._getHistoryLocation();
		}
		finally {
			// Keep viewport updates suppressed during capture, even if it fails.
			if (this._pendingHistorySave === save) {
				this._pendingHistorySave = null;
			}
			if (save.group && this._navigationGroup === save.group) {
				this._navigationGroup = null;
			}
		}
		if (!location) {
			return;
		}
		if (save.group) {
			this._history.saveNavigation(save.group.from, location);
		}
		else {
			this._history.save(location);
		}
	}

	async _pushHistoryPoint(group = null) {
		let save = this._pendingHistorySave = { group };
		let container = this._iframeWindow.document.getElementById('viewerContainer');
		await debounceUntilScrollFinishes(container, 100);
		if (!this._destroyed && this._pendingHistorySave === save) {
			this._finishHistorySave();
		}
	}

	beginNavigation() {
		if (this._destroyed || (this._navigationGroup && !this._navigationGroup.ending)) {
			return;
		}
		// Settle the previous operation before capturing this gesture's source.
		this._finishHistorySave();
		let group = this._navigationGroup = { ending: false, pending: new Set() };
		try {
			group.from = this._getHistoryLocation();
		}
		finally {
			if (!group.from && this._navigationGroup === group) {
				this._navigationGroup = null;
			}
		}
	}

	async endNavigation() {
		let group = this._navigationGroup;
		if (this._destroyed || !group || group.ending) {
			return;
		}
		group.ending = true;
		if (group.pending.size) {
			await Promise.allSettled(group.pending);
			if (this._destroyed || this._navigationGroup !== group) {
				return;
			}
		}
		await this._pushHistoryPoint(group);
	}

	_highlightPosition(position) {
		this._highlightedPosition = position;
		this._render();
		setTimeout(() => {
			this._highlightedPosition = null;
			this._render();
		}, 2000);
	}

	_onManualNavigation() {
		if (this._readAloudState?.active) {
			this._readAloudPositionLocked = false;
		}
	}

	/**
	 * Pre-compute paragraph column regions from segments.
	 * Each entry is { segment, pageIndex, rect } where rect is the bounding
	 * rect of the paragraph's rects in one column on one page.
	 */
	_buildReadAloudParagraphIndex(segments) {
		this._readAloudParagraphIndex = [];
		if (!segments) return;

		let i = 0;
		while (i < segments.length) {
			let paragraphStart = i;
			let paragraphEnd = i;
			for (let j = i + 1; j < segments.length; j++) {
				if (segments[j].anchor === 'paragraphStart') break;
				paragraphEnd = j;
			}
			i = paragraphEnd + 1;

			let paragraph = segments[paragraphStart];

			// Group rects by page
			let pageGroups = new Map();
			for (let j = paragraphStart; j <= paragraphEnd; j++) {
				let segPos = segments[j].sourcePosition;
				if (!segPos?.rects || segPos.pageIndex === undefined) continue;
				let key = segPos.pageIndex;
				if (!pageGroups.has(key)) pageGroups.set(key, []);
				pageGroups.get(key).push(...segPos.rects);
			}

			for (let [pageIndex, rects] of pageGroups) {
				// Cluster rects into columns by x-overlap
				let columns = [];
				for (let rect of rects) {
					let placed = false;
					for (let col of columns) {
						if (rect[0] < col.maxX && rect[2] > col.minX) {
							col.rects.push(rect);
							col.minX = Math.min(col.minX, rect[0]);
							col.maxX = Math.max(col.maxX, rect[2]);
							placed = true;
							break;
						}
					}
					if (!placed) {
						columns.push({ rects: [rect], minX: rect[0], maxX: rect[2] });
					}
				}

				for (let col of columns) {
					let boundingRect = getPositionBoundingRect({ rects: col.rects });
					this._readAloudParagraphIndex.push({
						segment: paragraph,
						pageIndex,
						rect: boundingRect,
					});
				}
			}
		}

		// Collapse consecutive entries that share a visual line into one hit
		// target.
		// A heading like "1. Introduction" becomes two sentence-level segments
		// ("1." and "Introduction"), and the x-clustering above then splits
		// them into two index entries with a gap between them.
		// We restrict the merge to single-line-tall segments to avoid
		// collapsing the per-column entries that a multi-line paragraph
		// produces when it spans two columns of a single page.
		const SINGLE_LINE_MAX_HEIGHT = 40;
		for (let i = this._readAloudParagraphIndex.length - 1; i > 0; i--) {
			let curr = this._readAloudParagraphIndex[i];
			let prev = this._readAloudParagraphIndex[i - 1];
			if (curr.pageIndex !== prev.pageIndex) continue;

			let currHeight = curr.rect[3] - curr.rect[1];
			let prevHeight = prev.rect[3] - prev.rect[1];
			if (currHeight > SINGLE_LINE_MAX_HEIGHT
					|| prevHeight > SINGLE_LINE_MAX_HEIGHT) continue;

			let yOverlap = Math.min(curr.rect[3], prev.rect[3])
				- Math.max(curr.rect[1], prev.rect[1]);
			if (yOverlap < Math.max(currHeight, prevHeight) * 0.5) continue;

			prev.rect = [
				Math.min(prev.rect[0], curr.rect[0]),
				Math.min(prev.rect[1], curr.rect[1]),
				Math.max(prev.rect[2], curr.rect[2]),
				Math.max(prev.rect[3], curr.rect[3]),
			];
			this._readAloudParagraphIndex.splice(i, 1);
		}
	}

	_updateReadAloudJumpButton(position, event) {
		if (!this._readAloudState?.popupOpen) {
			return;
		}

		if (event && this._readAloudJumpButton.iconContainsPoint(event.clientX, event.clientY)) {
			return;
		}

		if (!position) {
			return;
		}

		let match = null;
		for (let entry of this._readAloudParagraphIndex) {
			if (entry.pageIndex !== position.pageIndex) continue;
			if (intersectAnnotationWithPoint({ pageIndex: entry.pageIndex, rects: [entry.rect] }, position)) {
				match = entry;
				break;
			}
		}

		if (!match) {
			return;
		}
		if (match === this._readAloudJumpButtonMatch) {
			return;
		}
		this._readAloudJumpButtonMatch = match;
		this._readAloudJumpButtonParagraph = match.segment;

		let clientRect = this.getClientRect(match.rect, match.pageIndex);
		let container = this._iframeWindow.document.getElementById('viewerContainer');
		let containerRect = container.getBoundingClientRect();

		let width = clientRect[0] - containerRect.left;
		let height = clientRect[3] - clientRect[1];
		this._readAloudJumpButton.show({
			marginWidth: `${width}px`,
			top: `${clientRect[1] - containerRect.top + container.scrollTop}px`,
			height: `${Math.max(height, 20)}px`,
		});
	}

	_hideReadAloudJumpButton() {
		this._readAloudJumpButton.hide();
		this._readAloudJumpButtonParagraph = null;
		this._readAloudJumpButtonMatch = null;
	}

	_handleReadAloudJumpButtonClick() {
		if (!this._readAloudJumpButtonParagraph || !this._readAloudState) return;

		let paragraph = this._readAloudJumpButtonParagraph;

		// Match the immediate spotlight to the user's highlight granularity,
		// so we don't show a wrong-granularity flash before the manager overrides
		// with a new highlight.
		let granularity = this._effectiveReadAloudPrimaryGranularity(this._readAloudState);
		this._readAloudHighlightedPosition = granularity === 'paragraph'
			? (paragraph.paragraphSourcePosition || paragraph.sourcePosition)
			: paragraph.sourcePosition;
		this._render();

		this._options.onSetReadAloudState({
			targetPosition: paragraph.position,
		});
	}

	async navigate(location, options = {}) {
		this._cancelPendingPageTurn();
		if (this._destroyed) {
			return;
		}
		let save;
		if (this._navigationGroup?.ending) {
			this._finishHistorySave();
			if (!options.skipHistory) {
				// Transfer suppression before PDF.js can update the viewport synchronously.
				save = this._pendingHistorySave = { group: null };
			}
		}
		let group = this._navigationGroup;
		let navigation = this._navigate(location, options, group, save);
		group?.pending.add(navigation);
		try {
			await navigation;
		}
		finally {
			group?.pending.delete(navigation);
			if (save && this._pendingHistorySave === save) {
				this._pendingHistorySave = null;
			}
		}
	}

	async _navigate(location, options, group, save) {
		options.block ||= 'center';
		if (!options.skipHistory) {
			this._onManualNavigation();
		}
		this._lastNavigationTime = Date.now();
		if (location.annotationID && this._annotations.find(x => x.id === location.annotationID)) {
			let annotation = this._annotations.find(x => x.id === location.annotationID);
			this.navigateToPosition(annotation.position, options);
		}
		else if (location.dest) {
			let navigation = this._iframeWindow.PDFViewerApplication.pdfLinkService.goToDestination(location.dest);
			if (group) {
				await navigation;
			}
		}
		else if (location.position) {
			this.navigateToPosition(location.position, options);
			this._highlightPosition(location.position);
		}
		else if (Number.isInteger(location.pageIndex)) {
			if (!await this._navigateToPage({ pageIndex: location.pageIndex, save })) {
				return;
			}
		}
		else if (location.pageLabel || location.pageNumber) {
			// Keep ordinary reading-position updates while page labels are loading.
			if (save && this._pendingHistorySave === save) {
				this._pendingHistorySave = null;
			}
			await this._pageLabelsPromise;
			if (this._destroyed) {
				return;
			}
			if (save && !this._pendingHistorySave && !this._navigationGroup) {
				this._pendingHistorySave = save;
			}
			let pageLabel = location.pageLabel || location.pageNumber;
			let pageIndex = this._pageLabels.findIndex(x => x === pageLabel);
			if (pageIndex === -1 && !location.pageLabel) {
				pageIndex = parseInt(location.pageNumber) - 1;
			}
			if (pageIndex !== -1 && !await this._navigateToPage({ pageIndex, save })) {
				return;
			}
		}
		if (!options.skipHistory && !group && !this._navigationGroup) {
			this._pushHistoryPoint();
		}
	}

	navigateBack() {
		this._cancelPendingPageTurn();
		if (this._navigationGroup) {
			this.endNavigation();
			this._finishHistorySave();
		}
		this._onManualNavigation();
		this._history.navigateBack();
	}

	navigateForward() {
		this._cancelPendingPageTurn();
		if (this._navigationGroup) {
			this.endNavigation();
			this._finishHistorySave();
		}
		this._onManualNavigation();
		this._history.navigateForward();
	}

	navigateToNextPage() {
		this._onManualNavigation();
		this._navigateToAdjacentPage(1);
	}

	navigateToPreviousPage() {
		this._onManualNavigation();
		this._navigateToAdjacentPage(-1);
	}

	_navigateToAdjacentPage(direction) {
		return this._navigateToPage({ direction });
	}

	_cancelPendingPageTurn() {
		this._pendingPageTurn?.cancel?.();
		this._pendingPageTurn = null;
	}

	async _navigateToPage({ pageIndex, direction, save }) {
		if (this._destroyed) return false;
		let viewer = this._iframeWindow.PDFViewerApplication.pdfViewer;
		let mode = viewer.scrollMode;
		let navigate = () => (direction
			? viewer[direction > 0 ? 'nextPage' : 'previousPage']()
			: viewer.scrollPageIntoView({ pageNumber: pageIndex + 1 }));
		let supportsPan = mode === HORIZONTAL_SCROLL_MODE
			|| (!direction && (mode === VERTICAL_SCROLL_MODE || mode === WRAPPED_SCROLL_MODE));
		if (this._options.platform !== 'android' || !supportsPan) {
			this._cancelPendingPageTurn();
			navigate();
			return true;
		}
		// Only consecutive edge taps queue; other navigation replaces the pending request.
		if (direction && this._pendingPageTurn?.directions && this._pendingPageTurn.isCurrent()) {
			this._pendingPageTurn.directions.push(direction);
			return true;
		}
		this._cancelPendingPageTurn();
		let request = this._pendingPageTurn = { directions: direction ? [direction] : null };
		let { container } = viewer;
		try {
			do {
				if (direction) {
					direction = request.directions.shift();
					pageIndex = viewer.currentPageNumber - 1 + direction;
				}
				let from = viewer.getPageView(viewer.currentPageNumber - 1);
				let page = viewer.getPageView(pageIndex);
				if (!from || !page) {
					if (!direction) navigate();
					continue;
				}
				let preservePan = true;
				let { scrollLeft, scrollTop, clientWidth, clientHeight } = container;
				let left = scrollLeft - from.div.offsetLeft - from.div.clientLeft;
				let top = scrollTop - from.div.offsetTop - from.div.clientTop;
				let originalPoint = page === from && page.pdfPage ? page.getPagePoint(left, top) : null;
				let scale = viewer.currentScale, rotation = viewer.pagesRotation, spread = viewer.spreadMode;
				request.isCurrent = () => !this._destroyed && this._pendingPageTurn === request
					&& viewer.getPageView(viewer.currentPageNumber - 1) === from
					&& viewer.scrollMode === mode && viewer.spreadMode === spread
					&& viewer.currentScale === scale && viewer.pagesRotation === rotation
					&& container.scrollLeft === scrollLeft && container.scrollTop === scrollTop
					&& container.clientWidth === clientWidth && container.clientHeight === clientHeight;
				if (!page.pdfPage) {
					// Keep manual scrolling in history while the destination is loading.
					if (save && this._pendingHistorySave === save) {
						this._pendingHistorySave = null;
					}
					// Resolve geometry before turning. A late resize of an earlier page
					// must not shift the destination of a subsequent queued turn.
					// Superseded previews must release gesture history without waiting for PDF.js.
					let cancelled = new Promise(resolve => request.cancel = resolve);
					let pdfPage = await Promise.race([
						viewer.pdfDocument.getPage(page.id).catch((error) => {
							if (request.isCurrent()) {
								console.error(error);
							}
						}),
						cancelled
					]);
					if (this._destroyed || this._pendingPageTurn !== request) {
						return false;
					}
					if (save && !this._pendingHistorySave && !this._navigationGroup) {
						this._pendingHistorySave = save;
					}
					// Viewport changes invalidate pan, not an absolute destination.
					preservePan = request.isCurrent();
					if (direction && !preservePan) {
						return false;
					}
					if (pdfPage && !page.pdfPage) {
						page.setPdfPage(pdfPage);
					}
				}
				// Failed loads still advance, without applying pan to placeholder geometry.
				navigate();
				if (!preservePan || !page.pdfPage || viewer.currentPageNumber !== page.id) {
					continue;
				}
				// Keep PDF.js positioning on fitted axes; constrain pan to the page
				// on overflowing axes, not to the entire scrollable document.
				let { div } = page;
				if (div.clientWidth > container.clientWidth) {
					container.scrollLeft = div.offsetLeft + div.clientLeft
						+ Math.max(0, Math.min(left, div.clientWidth - container.clientWidth));
				}
				if (div.clientHeight > container.clientHeight) {
					container.scrollTop = div.offsetTop + div.clientTop
						+ Math.max(0, Math.min(top, div.clientHeight - container.clientHeight));
				}
				if (originalPoint) {
					let point = page.getPagePoint(container.scrollLeft - div.offsetLeft - div.clientLeft,
						container.scrollTop - div.offsetTop - div.clientTop);
					// History stores rounded PDF coordinates, not fractional CSS pixels.
					if (point.every((value, i) => Math.round(value) === Math.round(originalPoint[i]))) {
						return false;
					}
				}
			} while (request.directions?.length && !this._destroyed && this._pendingPageTurn === request);
			return !this._destroyed && this._pendingPageTurn === request;
		}
		catch (error) {
			if (!this._destroyed && this._pendingPageTurn === request) {
				console.error(error);
			}
			return false;
		}
		finally {
			if (this._pendingPageTurn === request) {
				this._pendingPageTurn = null;
			}
		}
	}

	navigateToFirstPage() {
		this._cancelPendingPageTurn();
		this._onManualNavigation();
		this._iframeWindow.PDFViewerApplication.eventBus.dispatch('firstpage');
	}

	navigateToLastPage() {
		this._cancelPendingPageTurn();
		this._onManualNavigation();
		this._iframeWindow.PDFViewerApplication.eventBus.dispatch('lastpage');
	}

	rotateLeft() {
		this._iframeWindow.PDFViewerApplication.eventBus.dispatch('rotateccw');
	}

	rotateRight() {
		this._iframeWindow.PDFViewerApplication.eventBus.dispatch('rotatecw');
	}

	setSidebarOpen(sidebarOpen) {
		this._sidebarOpen = sidebarOpen;
		this._updateOutlineData();
	}

	getViewPoint(point, pageIndex, tm = [1, 0, 0, 1, 0, 0]) {
		let originalPage = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let scaleTransform = [originalPage.outputScale.sx, 0, 0, originalPage.outputScale.sy, 0, 0];
		let m = scaleTransform;
		// m = [1, 0, 0, 1, 0, 0];
		m = transform(m, originalPage.viewport.transform);
		m = transform(m, tm);
		return applyTransform(point, m);
	}

	getPdfPoint(p, pageIndex, tm) {
		let originalPage = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let scaleTransform = [originalPage.outputScale.sx, 0, 0, originalPage.outputScale.sy, 0, 0];
		let m = scaleTransform;
		// m = [1, 0, 0, 1, 0, 0];
		m = transform(m, originalPage.viewport.transform);
		m = transform(m, tm);
		return applyInverseTransform(p, m);
	}

	getViewRect(rect, pageIndex) {
		let originalPage = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let scaleTransform = [originalPage.outputScale.sx, 0, 0, originalPage.outputScale.sy, 0, 0];
		let m = scaleTransform;
		m = transform(m, originalPage.viewport.transform);
		let [x1, y2] = applyTransform(rect.slice(0, 2), m);
		let [x2, y1] = applyTransform(rect.slice(2, 4), m);
		return [
			Math.min(x1, x2),
			Math.min(y1, y2),
			Math.max(x1, x2),
			Math.max(y1, y2)
		];
	}

	getViewportRotation(pageIndex) {
		let originalPage = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		return getRotationDegrees(originalPage.viewport.transform);
	}

	getPositionBoundingViewRect(position) {
		let { pageIndex } = position;
		let rect = getPositionBoundingRect(position, pageIndex);
		let viewport = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex].viewport;
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];

		let [x1, y2] = viewport.convertToViewportPoint(...rect);
		let [x2, y1] = viewport.convertToViewportPoint(...rect.slice(2, 4));
		let r = [
			Math.min(x1, x2),
			Math.min(y1, y2),
			Math.max(x1, x2),
			Math.max(y1, y2)
		];
		let pr = page.div.getBoundingClientRect();


		let node = this._iframeWindow.document.getElementById('viewerContainer');

		let x = node.scrollLeft;
		let y = node.scrollTop;

		return [
			pr.x + r[0] + x,
			pr.y + r[1] + y,
			pr.x + r[2] + x,
			pr.y + r[3] + y,
		];
	}


	getClientRectForPopup(position, scrollLeft, scrollTop) {
		let pageIndex = position.nextPageRects ? position.pageIndex + 1 : position.pageIndex;
		let rect = getPositionBoundingRect(position, pageIndex);
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let [x1, y2] = page.viewport.convertToViewportPoint(...rect);
		let [x2, y1] = page.viewport.convertToViewportPoint(...rect.slice(2, 4));

		let r = [
			Math.min(x1, x2),
			Math.min(y1, y2),
			Math.max(x1, x2),
			Math.max(y1, y2)
		];

		if (!this._pp || 1) {
			let pr = page.div.getBoundingClientRect();
			this._pp = {
				pr,
				scrollLeft,
				scrollTop
			};
			return [
				pr.x + r[0],
				pr.y + r[1],
				pr.x + r[2],
				pr.y + r[3],
			];
		}
		else {
			let pp = this._pp;
			let x = pp.pr.x;
			let y = pp.pr.y;
			y += pp.scrollTop - scrollTop;
			return [
				pp.pr.x + r[0],
				y + r[1],
				pp.pr.x + r[2],
				y + r[3],
			];
		}
	}

	getClientRect(rect, pageIndex) {
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let [x1, y2] = page.viewport.convertToViewportPoint(...rect);
		let [x2, y1] = page.viewport.convertToViewportPoint(...rect.slice(2, 4));

		let r = [
			Math.min(x1, x2),
			Math.min(y1, y2),
			Math.max(x1, x2),
			Math.max(y1, y2)
		];

		let pr = this._pr;
		if (!pr) {
			pr = page.div.getBoundingClientRect();
		}
		return [
			pr.x + r[0],
			pr.y + r[1],
			pr.x + r[2],
			pr.y + r[3],
		];
	}

	getSelectedAnnotationAction(annotation, position) {
		// Prevent selected single-point ink annotation breaking all other actions in the page
		if (annotation.type === 'ink') {
			let br = getPositionBoundingRect(annotation.position);
			if (br[0] === br[2] || br[1] === br[3]) {
				return null;
			}
		}

		if (!annotation.position.nextPageRects && annotation.position.pageIndex !== position.pageIndex
			|| annotation.position.nextPageRects && !this._pdfPages[annotation.position.pageIndex + 1]) {
			return null;
		}

		// TODO: Likely it needs to be fixed for inter-page annotations
		if (this._readOnly || annotation.readOnly) {
			if (intersectAnnotationWithPoint(annotation.position, position)) {
				let r = position.rects[0];
				let br = getPositionBoundingRect(annotation.position);
				return { type: 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
			}
			return null;
		}

		// If the page isn't loaded
		if (!this._iframeWindow.PDFViewerApplication.pdfViewer._pages[position.pageIndex].outputScale) {
			return null;
		}

		let dd = 5 * devicePixelRatio;

		let p = this.getViewPoint(position.rects[0], position.pageIndex);


		p = [p[0], p[1], p[0], p[1]];

		if (['highlight', 'underline'].includes(annotation.type)) {
			// Calculate text resizing handle rectangles taking into account text rotation
			if (this._pdfPages[annotation.position.pageIndex]
				&& (!annotation.position.nextPageRects || this._pdfPages[annotation.position.pageIndex + 1])) {
				let { chars } = this._pdfPages[annotation.position.pageIndex];
				let startHandle;
				let endHandle;
				let padding = 3;
				if (annotation.position.nextPageRects) {
					if (annotation.position.pageIndex + 1 === position.pageIndex) {
						let { chars } = this._pdfPages[annotation.position.pageIndex + 1];
						let rotation = getRectRotationOnText(chars, annotation.position.nextPageRects.at(-1));
						// Add page rotation to text rotation
						rotation += this.getViewportRotation(annotation.position.pageIndex + 1);
						rotation = normalizeDegrees(rotation);
						let rect = this.getViewRect(annotation.position.nextPageRects.at(-1), annotation.position.pageIndex + 1);
						let [x1, y1, x2, y2] = rect;
						rect = (
							rotation === 0 && [x2 - padding, y1, x2 + padding, y2]
							|| rotation === 90 && [x1, y1 - padding, x2, y1 + padding]
							|| rotation === 180 && [x1 - padding, y1, x1 + padding, y2]
							|| rotation === 270 && [x1, y2 - padding, x2, y2 + padding]
						);
						endHandle = { rect, vertical: [90, 270].includes(rotation) };
					}
					else {
						let rotation = getRectRotationOnText(chars, annotation.position.rects[0]);
						// Add page rotation to text rotation
						rotation += this.getViewportRotation(annotation.position.pageIndex);
						rotation = normalizeDegrees(rotation);
						let rect = this.getViewRect(annotation.position.rects[0], annotation.position.pageIndex);
						let [x1, y1, x2, y2] = rect;
						rect = (
							rotation === 0 && [x1 - padding, y1, x1 + padding, y2]
							|| rotation === 90 && [x1, y2 - padding, x2, y2 + padding]
							|| rotation === 180 && [x2 - padding, y1, x2 + padding, y2]
							|| rotation === 270 && [x1, y1 - padding, x2, y1 + padding]
						);
						startHandle = { rect, vertical: [90, 270].includes(rotation) };
					}
				}
				else {
					let rotation = getRectRotationOnText(chars, annotation.position.rects[0]);
					// Add page rotation to text rotation
					rotation += this.getViewportRotation(annotation.position.pageIndex);
					rotation = normalizeDegrees(rotation);
					let rect = this.getViewRect(annotation.position.rects[0], annotation.position.pageIndex);
					let [x1, y1, x2, y2] = rect;
					rect = (
						rotation === 0 && [x1 - padding, y1, x1 + padding, y2]
						|| rotation === 90 && [x1, y2 - padding, x2, y2 + padding]
						|| rotation === 180 && [x2 - padding, y1, x2 + padding, y2]
						|| rotation === 270 && [x1, y1 - padding, x2, y1 + padding]
					);
					startHandle = { rect, vertical: [90, 270].includes(rotation) };
					rotation = getRectRotationOnText(chars, annotation.position.rects.at(-1));
					// Add page rotation to text rotation
					rotation += this.getViewportRotation(annotation.position.pageIndex);
					rotation = normalizeDegrees(rotation);
					rect = this.getViewRect(annotation.position.rects.at(-1), annotation.position.pageIndex);
					[x1, y1, x2, y2] = rect;
					rect = (
						rotation === 0 && [x2 - padding, y1, x2 + padding, y2]
						|| rotation === 90 && [x1, y1 - padding, x2, y1 + padding]
						|| rotation === 180 && [x1 - padding, y1, x1 + padding, y2]
						|| rotation === 270 && [x1, y2 - padding, x2, y2 + padding]
					);
					endHandle = { rect, vertical: [90, 270].includes(rotation) };
				}
				if (startHandle) {
					let { rect, vertical } = startHandle;
					if (quickIntersectRect(rect, p)) {
						let selectionRanges = getSelectionRangesByPosition(
							this._pdfPages,
							annotation.position,
							{ applyFlow: false },
						);
						selectionRanges = getReversedSelectionRanges(selectionRanges);
						return { type: 'updateAnnotationRange', selectionRanges, annotation, vertical };
					}
				}
				if (endHandle) {
					let { rect, vertical } = endHandle;
					if (quickIntersectRect(rect, p)) {
						let selectionRanges = getSelectionRangesByPosition(
							this._pdfPages,
							annotation.position,
							{ applyFlow: false },
						);
						return { type: 'updateAnnotationRange', selectionRanges, annotation, vertical };
					}
				}
			}
		}
		else if (['image', 'text', 'ink'].includes(annotation.type)) {
			let r = getPositionBoundingRect(annotation.position);

			if (annotation.type === 'text') {
				r = annotation.position.rects[0];
			}


			let tm = [1, 0, 0, 1, 0, 0];

			if (annotation.type === 'text' && annotation.position.rotation) {
				tm = getRotationTransform(r, annotation.position.rotation || 0);
			}

			let bottomLeft = this.getViewPoint([r[0], r[1]], position.pageIndex, tm);
			let bottomRight = this.getViewPoint([r[2], r[1]], position.pageIndex, tm);
			let topLeft = this.getViewPoint([r[0], r[3]], position.pageIndex, tm);
			let topRight = this.getViewPoint([r[2], r[3]], position.pageIndex, tm);
			let middleLeft = this.getViewPoint([r[0], r[1] + (r[3] - r[1]) / 2], position.pageIndex, tm);
			let middleRight = this.getViewPoint([r[2], r[1] + (r[3] - r[1]) / 2], position.pageIndex, tm);
			let middleTop = this.getViewPoint([r[0] + (r[2] - r[0]) / 2, r[3]], position.pageIndex, tm);
			let middleBottom = this.getViewPoint([r[0] + (r[2] - r[0]) / 2, r[1]], position.pageIndex, tm);
			let ROTATION_BOTTOM = 16;
			let rotation = this.getViewPoint([r[0] + (r[2] - r[0]) / 2, r[3] + ROTATION_BOTTOM], position.pageIndex, tm);

			let BOX_PADDING = 10 * devicePixelRatio;

			if (['text', 'ink'].includes(annotation.type)) {
				[bottomLeft, bottomRight, topLeft, topRight, middleLeft, middleRight, middleTop, middleBottom] = scaleShape([bottomLeft, bottomRight, topRight, topLeft], [bottomLeft, bottomRight, topLeft, topRight, middleLeft, middleRight, middleTop, middleBottom], BOX_PADDING);
			}

			let bottomLeftRect = [bottomLeft[0] - dd, bottomLeft[1] - dd, bottomLeft[0] + dd, bottomLeft[1] + dd];
			let bottomRightRect = [bottomRight[0] - dd, bottomRight[1] - dd, bottomRight[0] + dd, bottomRight[1] + dd];
			let topLeftRect = [topLeft[0] - dd, topLeft[1] - dd, topLeft[0] + dd, topLeft[1] + dd];
			let topRightRect = [topRight[0] - dd, topRight[1] - dd, topRight[0] + dd, topRight[1] + dd];

			let leftRect = [bottomLeft[0] - dd, topLeft[1], topLeft[0] + dd, bottomLeft[1]];
			let rightRect = [bottomRight[0] - dd, topRight[1] - dd, topRight[0] + dd, bottomRight[1] + dd];
			let topRect = [topLeft[0], topLeft[1] - dd, topRight[0], topRight[1] + dd];
			let bottomRect = [bottomLeft[0], bottomLeft[1] - dd, bottomRight[0], bottomRight[1] + dd];

			let middleLeftRect = [middleLeft[0] - dd, middleLeft[1] - dd, middleLeft[0] + dd, middleLeft[1] + dd];
			let middleRightRect = [middleRight[0] - dd, middleRight[1] - dd, middleRight[0] + dd, middleRight[1] + dd];
			let middleTopRect = [middleTop[0] - dd, middleTop[1] - dd, middleTop[0] + dd, middleTop[1] + dd];
			let middleBottomRect = [middleBottom[0] - dd, middleBottom[1] - dd, middleBottom[0] + dd, middleBottom[1] + dd];
			let rotationRect = [rotation[0] - dd, rotation[1] - dd, rotation[0] + dd, rotation[1] + dd];


			let dir;
			if (annotation.type === 'text' && quickIntersectRect(rotationRect, p)) {
				return { type: 'rotate', annotation };
			}
			else if (quickIntersectRect(topRightRect, p)) {
				dir = 'tr';
			}
			else if (quickIntersectRect(topLeftRect, p)) {
				dir = 'tl';
			}
			else if (quickIntersectRect(bottomRightRect, p)) {
				dir = 'br';
			}
			else if (quickIntersectRect(bottomLeftRect, p)) {
				dir = 'bl';
			}
			else if (['image', 'text'].includes(annotation.type) && quickIntersectRect(middleLeftRect, p)) {
				dir = 'l';
			}
			else if (['image', 'text'].includes(annotation.type) && quickIntersectRect(middleRightRect, p)) {
				dir = 'r';
			}
			else if (annotation.type === 'image' && quickIntersectRect(middleTopRect, p)) {
				dir = 't';
			}
			else if (annotation.type === 'image' && quickIntersectRect(middleBottomRect, p)) {
				dir = 'b';
			}
			if (dir) {
				return { type: 'resize', annotation, dir };
			}

			let rrr = [topLeft[0], topLeft[1], bottomRight[0], bottomRight[1]];
			//
			// if (quickIntersectRect(rrr, p)) {
			// 	let r = position.rects[0];
			// 	let br = getPositionBoundingRect(annotation.position);
			// 	return { type: ['note', 'text'].includes(annotation.type) ? 'moveAndDrag' : 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
			// }


			let inside = false;
			// Get rect with padding but inside object coordinates
			let p1 = this.getPdfPoint(bottomLeft, position.pageIndex, tm);
			let p2 = this.getPdfPoint(bottomRight, position.pageIndex, tm);
			let p3 = this.getPdfPoint(topLeft, position.pageIndex, tm);
			let p4 = this.getPdfPoint(topRight, position.pageIndex, tm);
			let points = [p1, p2, p3, p4];
			let rect = [
				Math.min(...points.map(x => x[0])),
				Math.min(...points.map(x => x[1])),
				Math.max(...points.map(x => x[0])),
				Math.max(...points.map(x => x[1]))
			];
			let pr = this.getPdfPoint(p, position.pageIndex, tm);
			pr = [pr[0], pr[1], pr[0], pr[1]];
			if (quickIntersectRect(rect, pr)) {
				inside = true;
			}

			if (inside && !this._textAnnotationFocused()) {
				let r = position.rects[0];
				// let br = getBoundingBox(annotation.position.rects[0], tm);
				let br = getPositionBoundingRect(annotation.position);
				return { type: ['text', 'ink'].includes(annotation.type) ? 'moveAndDrag' : 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
			}
		}

		if (
			['highlight', 'underline', 'note'].includes(annotation.type)
			&& intersectAnnotationWithPoint(annotation.position, position)
		) {
			let r = position.rects[0];
			let br = getPositionBoundingRect(annotation.position);
			return { type: ['note', 'text', 'ink'].includes(annotation.type) ? 'moveAndDrag' : 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
		}

		return null;
	}

	getMoveAction(annotation, position) {
		let r = position.rects[0];
		let br = getPositionBoundingRect(annotation.position);
		return { type: 'move', annotation, x: r[0] - br[0], y: r[1] - br[1] };
	}

	_getSelectableOverlay(position) {
		if (!position) {
			return;
		}
		let pdfPage = this._pdfPages[position.pageIndex];
		if (!pdfPage) {
			return;
		}
		let selectableOverlays = [];
		for (let overlay of pdfPage.overlays) {
			if (overlay.type === 'reference') {
				continue;
			}
			if (intersectAnnotationWithPoint(overlay.position, position)) {
				selectableOverlays.push(overlay);
			}
		}

		selectableOverlays.sort((a, b) => {
			let aSize, bSize;

			if (a.position.rects) {
				aSize = getRectsAreaSize(a.position.rects);
			}
			else if (a.position.paths) {
				aSize = 0;
			}

			if (b.position.rects) {
				bSize = getRectsAreaSize(b.position.rects);
			}
			else if (b.position.paths) {
				bSize = 0;
			}

			return aSize - bSize;
		});

		return selectableOverlays[0];
	}

	_getPageAnnotations(pageIndex) {
		return this._annotations.filter(
			x => x.position.pageIndex === pageIndex
			|| x.position.nextPageRects && x.position.pageIndex + 1 === pageIndex
		);
	}

	getSelectableAnnotations(position) {
		let page = this.getPageByIndex(position.pageIndex);
		if (!page) {
			return null;
		}
		let annotations = this._getPageAnnotations(position.pageIndex);
		let selectableAnnotations = [];
		for (let annotation of annotations) {
			if (annotation.type === 'text' && annotation.position.rotation) {
				let tm = getRotationTransform(annotation.position.rects[0], annotation.position.rotation);
				let rect = position.rects[0];
				let r1 = getBoundingBox(rect, inverseTransform(tm));
				let r2 = annotation.position.rects[0];
				if (quickIntersectRect(r1, r2)) {
					selectableAnnotations.push(annotation);
				}
			}
			else {
				if (intersectAnnotationWithPoint(annotation.position, position)) {
					selectableAnnotations.push(annotation);
				}
			}
		}

		let selectedTextAnnotation = selectableAnnotations.find(
			x => x.type === 'text'
			&& x.id === this._selectedAnnotationIDs[0]
		);
		if (selectedTextAnnotation) {
			return [selectedTextAnnotation];
		}

		selectableAnnotations.sort((a, b) => {
			let aSize, bSize;

			if (a.position.rects) {
				aSize = getRectsAreaSize(a.position.rects);
			}
			else if (a.position.paths) {
				aSize = 0;
			}

			if (b.position.rects) {
				bSize = getRectsAreaSize(b.position.rects);
			}
			else if (b.position.paths) {
				bSize = 0;
			}

			return aSize - bSize;
		});
		return selectableAnnotations;
	}

	getSelectedAnnotations() {
		return this._annotations.filter(x => this._selectedAnnotationIDs.includes(x.id));
	}

	// moveAndDrag, drag, resize, selectText, updateSelection, drawHighlight, drawUnderline, drawImage,

	// - Don't allow to select anything under the currently selected element
	// - Move text selection into getSingleSelectedObjectAction
	getActionAtPosition(position, event) {
		// Mouse events don't have pointerType
		let mouse = !event.pointerType || event.pointerType === 'mouse';
		// If using a mouse and not the main button is pressed
		if (mouse && event.button >= 1 || this._tool.type === 'hand') {
			return { action: { type: 'none' }, selectAnnotations: [] };
		}
		// If holding shift, only allow text selection, to select text under annotations
		// TODO: If an annotation is already selected, this might be interfering with
		//  annotation range selection with shift in reader.setSelectedAnnotations
		if (event.altKey) {
			return { action: { type: 'selectText' }, selectAnnotations: [] };
		}
		// While a pen is in use, fingers (and palms) only scroll and select existing annotations,
		// they don't use the active annotation tool
		let touchWithPen = event.pointerType === 'touch' && this._isPenInUse();
		if (this._tool.type === 'ink' && !touchWithPen) {
			return { action: { type: 'ink' }, selectAnnotations: [] };
		}
		else if (this._tool.type === 'eraser' && !touchWithPen) {
			return { action: { type: 'erase', annotations: new Map() }, selectAnnotations: [] };
		}
		if (this._selectionRanges.length && ![2, 3].includes(event.detail)) {
			let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
			if (annotation && intersectAnnotationWithPoint(annotation.position, position)) {
				let r = position.rects[0];
				let br = getPositionBoundingRect(annotation.position);
				let action = { type: 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1], selection: true };
				return { action, selectAnnotations: null };
			}
		}

		// let overlay = this._getSelectableOverlay(position);
		// if (overlay) {
		// 	let action = { type: 'overlay', overlay };
		// 	return { action, selectAnnotations: [] };
		// }

		let selectedAnnotations = this.getSelectedAnnotations();
		let selectAnnotations = selectedAnnotations;
		// If single object selected, check if trying to transform it
		if (selectedAnnotations.length === 1) {
			let annotation = selectAnnotations[0];
			let action = this.getSelectedAnnotationAction(annotation, position);
			if (action) {
				return { action, selectAnnotations: null };
			}
		}

		let selectableAnnotation = (this.getSelectableAnnotations(position) || [])[0];

		let action = null;
		// If annotation was pressed
		if (selectableAnnotation) {
			// If it's between multiple selected annotations
			if (selectedAnnotations.includes(selectableAnnotation)) {
				action = { type: 'drag', annotation: selectableAnnotation, multiple: true };
				selectAnnotations = null;
			}
			// If annotation isn't selected
			else {
				selectAnnotations = [selectableAnnotation];
				let annotation = selectableAnnotation;
				if (!(this._readOnly || annotation.readOnly) && ['note', 'text', 'ink'].includes(annotation.type)) {
					let r = position.rects[0];
					let br = getPositionBoundingRect(annotation.position);
					action = { type: 'moveAndDrag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
				}
				else {
					let r = position.rects[0];
					let br = getPositionBoundingRect(annotation.position);
					action = { type: 'drag', annotation, x: r[0] - br[0], y: r[1] - br[1] };
				}
			}
		}
		else {
			selectAnnotations = [];
			if (touchWithPen) {
				return { action: { type: 'none' }, selectAnnotations };
			}
			if (this._tool.type === 'note') {
				action = { type: 'note' };
			}
			else if (this._tool.type === 'image') {
				action = { type: 'image' };
			}
			else if (this._tool.type === 'text') {
				action = { type: 'text' };
			}
			else {
				// Enable text selection if using mouse or pen or touch (finger) with highlight/underline tool
				if (mouse || event.pointerType === 'pen' || ['highlight', 'underline'].includes(this._tool.type)) {
					action = { type: 'selectText' };
				}
				// Otherwise don't trigger any action for touch/pen because it'll be scrolling
				else {
					return { action: { type: 'none' }, selectAnnotations: [] };
				}
			}
		}

		return { action, selectAnnotations };
	}

	updateCursor(action) {
		let cursor = this._tool.type === 'hand'
			? (this.pointerDownPosition ? 'grabbing' : 'grab')
			: 'default';
		if (action && this._tool.type !== 'hand') {
			if (action.type === 'overlay') {
				cursor = 'pointer';
			}
			else if (action.type === 'updateAnnotationRange') {
				if (!action.triggered) {
					if (action.vertical) {
						cursor = 'ns-resize';
					}
					else {
						cursor = 'ew-resize';
					}
				}
				else {
					cursor = 'text';
				}
			}
			else if (action.type === 'resize') {
				if (action.annotation.position.rotation) {
					cursor = 'move';
				}
				else {
					if (['l', 'r'].includes(action.dir)) {
						cursor = 'ew-resize';
					}
					else if (['t', 'b'].includes(action.dir)) {
						cursor = 'ns-resize';
					}
					else if (['tl', 'br'].includes(action.dir)) {
						cursor = 'nwse-resize';
					}
					else if (['bl', 'tr'].includes(action.dir)) {
						cursor = 'nesw-resize';
					}
				}
			}
			else if (action.type === 'move') {
				cursor = 'grab';
			}
			else if (action.type === 'rotate') {
				cursor = 'move';
			}
			else if (action.type === 'ink') {
				cursor = 'crosshair';
			}
			else if (action.type === 'erase') {
				let transform = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[0].viewport.transform;
				let [a, b] = transform;
				let scale = Math.hypot(a, b);
				let size = this._tool.size * scale;
				let adjustedSize = size * window.devicePixelRatio;
				let adjustedStrokeWidth = 1 * window.devicePixelRatio;
				// For some reason just using media query in the SVG style doesn't work on Zotero, but works on fx102
				let color = window.matchMedia('(prefers-color-scheme: dark)').matches
					&& this._useDarkMode ? 'white' : 'black';
				let svgDataUrl = [
					'data:image/svg+xml;utf8,<svg xmlns="http://www.w3.org/2000/svg"',
					`     width="${size}"`,
					`     height="${size}"`,
					`     viewBox="0 0 ${adjustedSize} ${adjustedSize}">`,
					`    <circle cx="${adjustedSize / 2}"`,
					`            cy="${adjustedSize / 2}"`,
					`            r="${(adjustedSize - adjustedStrokeWidth) / 2}"`,
					`            stroke="${color}"`,
					`            stroke-width="${adjustedStrokeWidth}"`,
					'            fill="none" />',
					'</svg>'
				].join('');
				cursor = `url('${svgDataUrl}') ${size / 2} ${size / 2}, auto`;
			}
			else if (['selectText'].includes(action.type)) {
				cursor = 'text';
			}
		}
		// cursor = 'move';
		let viewerContainer = this._iframeWindow.document.getElementById('viewerContainer');
		viewerContainer.style.cursor = cursor;
	}

	_updateScrollVector() {

	}

	_handlePointerDown(event) {
		// Android WebView dispatches a compatibility mousedown after touchend. Suppress
		// the one following a handled double tap so it cannot start native selection.
		if (this._options.platform === 'android'
				&& event.type === 'mousedown'
				&& event.sourceCapabilities?.firesTouchEvents
				&& Date.now() <= this._suppressCompatibilityMouseUntil) {
			event.preventDefault();
			return;
		}
		// A fresh non-touch contact can recover a pen action whose release was lost.
		// A pen's compatibility mousedown must not cancel its own action.
		if (this._pointerDownTap?.pointerType === 'pen'
				&& event.type === 'pointerdown'
				&& (event.pointerType === 'mouse' || event.pointerType === 'pen')) {
			this._clearPointerAction();
			this._setSelectionRanges();
			this._render();
		}
		if (event.pointerType === 'pen') {
			this._clearPendingBackdropTap();
			this._handlePenSignal(event);
		}
		let doubleTap = this._isDoubleTapCandidate(event);
		if (this._nativeTextSelection?.handlePointerDown(event)) {
			return;
		}
		if (doubleTap) {
			this._iframeWindow.clearTimeout(this._pendingBackdropTap.timeout);
		}

		// Prevent double-click word highlight on triple-click
		if (this._creationTimeout) {
			clearTimeout(this._creationTimeout);
			this._creationTimeout = null;
		}

		if (event.pointerType === 'mouse') {
			return;
		}
		// A pen landing after a finger means that the finger was a palm, so drop
		// whatever it started instead of letting it block the pen
		if (this._pointerDownTriggered
				&& event.pointerType === 'pen'
				&& this._pointerDownTap?.pointerType === 'touch') {
			this._clearPointerAction();
			this._setSelectionRanges();
			this._render();
		}
		if (this._pointerDownTriggered) {
			return;
		}
		// Ignore other pointers while a touch annotation transform is in progress,
		// otherwise they would overwrite the action and leak the pointer capture
		if (this._touchTransform && event.pointerId !== this._touchTransform.pointerID) {
			return;
		}
		this._pointerDownTriggered = true;
		this._pointerDownTap = {
			x: event.clientX,
			y: event.clientY,
			button: event.button,
			pointerId: event.pointerId,
			pointerType: event.pointerType,
			inViewerContainer: !!event.target.closest('#viewerContainer'),
			hadSelection: !this._isSelectionCollapsed() || !!this._selectedAnnotationIDs.length,
			doubleTap,
		};
		this._highlightedPosition = null;

		// Clear textLayer selection
		if (!event.target.classList.contains('textAnnotation')) {
			this._iframeWindow.getSelection().removeAllRanges();
		}

		// Prevents showing focus box after pressing Enter and de-selecting annotation which was select with mouse
		this._lastFocusedObject = null;

		// If we marked a node as future focus target for screen readers, clear it to avoid scrolling to it
		this._a11yVirtualCursorTarget = null;
		if (!event.target.closest('#viewerContainer')) {
			return;
		}

		this._clearFocus();

		let shift = event.shiftKey;
		let position = this.pointerEventToPosition(event);

		if (event.button === 2) {
			// Right click will be handled in the contextmenu event
			return;
		}

		if (!position) {
			this._setSelectionRanges();
			this._onSelectAnnotations([], event);
			this._render();
			return;
		}
		let page = this.getPageByIndex(position.pageIndex);
		let { action, selectAnnotations } = this.getActionAtPosition(position, event);

		// if (action.type === 'overlay') {
		// 	// TODO: Only link overlay should block text selection, while citation and reference shouldn't
		// 	if (action.overlay.type === 'internal-link') {
		// 		this.navigate({ dest: action.overlay.dest });
		// 	}
		// 	else if (action.overlay.type === 'external-link') {
		// 		this._onOpenLink(action.overlay.url);
		// 	}
		// 	return;
		// }

		this.action = action;
		this.pointerDownPosition = position;
		this._touchTransform = createTouchAnnotationTransform(event, action, selectAnnotations === null, this._options.platform);
		if (this._touchTransform) {
			event.target.setPointerCapture(event.pointerId);
			event.preventDefault();
		}
		this.updateCursor(action);
		// Select text, and/or object, otherwise unselect

		// Let WebView distinguish an annotation tap from a scroll gesture.
		let deferTouchAnnotationSelection = this._options.platform === 'android'
			&& event.pointerType === 'touch'
			&& !!selectAnnotations?.length;
		if (!deferTouchAnnotationSelection
				&& selectAnnotations
				&& !(selectAnnotations.length === 0 && this._selectedAnnotationIDs.length === 0)) {
			this._onSelectAnnotations(selectAnnotations.map(x => x.id), event);
			if (selectAnnotations.length) {
				action.alreadySelectedAnnotations = true;
			}
			this._openAnnotationPopup();
		}

		// Deselect annotations, but only if shift isn't pressed which means doing text selection
		if (selectAnnotations && !selectAnnotations.length && !shift && action.type !== 'text') {
			this._onSelectAnnotations([], event);
		}

		if (action.type === 'note') {
			let rect = position.rects[0];
			let newPosition = {
				pageIndex: position.pageIndex,
				rects: [[
					rect[0] - PDF_NOTE_DIMENSIONS / 2,
					rect[1] - PDF_NOTE_DIMENSIONS / 2,
					rect[2] + PDF_NOTE_DIMENSIONS / 2,
					rect[3] + PDF_NOTE_DIMENSIONS / 2
				]]
			};
			this._onAddAnnotation({
				type: 'note',
				color: this._tool.color,
				pageLabel: this._getPageLabel(this.pointerDownPosition.pageIndex, true),
				sortIndex: getSortIndex(this._pdfPages, newPosition),
				position: newPosition
			}, true);
		}
		else if (action.type === 'text') {
			let rect = position.rects[0];
			let fontSize = this._tool.size;
			let newPosition = {
				pageIndex: position.pageIndex,
				fontSize,
				rotation: 0,
				rects: [[
					rect[0] - fontSize / 2,
					rect[1] - fontSize / 2,
					rect[2] + fontSize / 2,
					rect[3] + fontSize / 2
				]]
			};
			let inlineTextEditing = shouldStartInlineTextAnnotationEditing(event, this._options.platform);
			let annotation = this._onAddAnnotation({
				type: 'text',
				color: this._tool.color,
				pageLabel: this._getPageLabel(this.pointerDownPosition.pageIndex, true),
				sortIndex: getSortIndex(this._pdfPages, newPosition),
				position: newPosition
			}, !inlineTextEditing);
			if (annotation && inlineTextEditing) {
				action.alreadySelectedAnnotations = true;
				this._onSelectAnnotations([annotation.id], event, { inlineTextEditing: true });
				this._focusTextAnnotation(annotation.id);
				event.preventDefault();
			}
		}
		else if (action.type === 'ink') {
			let point = position.rects[0].slice(0, 2);
			action.annotation = {
				type: 'ink',
				color: this._tool.color,
				pageLabel: this._getPageLabel(this.pointerDownPosition.pageIndex, true),
				position: {
					pageIndex: this.pointerDownPosition.pageIndex,
					width: this._tool.size,
					paths: [[...point]]
				}
			};
			action.triggered = true;
		}
		else if (action.type === 'erase') {
			let annotations = [];
			for (let annotation of this._annotations) {
				if (annotation.type === 'ink'
					&& annotation.position.pageIndex === position.pageIndex
					&& !action.annotations.has(annotation.id)
				) {
					annotations.push(annotation);
				}
			}
			annotations.push(...action.annotations.values());
			let [x, y] = position.rects[0];
			let updatedAnnotations = eraseInk(x, y, this._tool.size, annotations);
			for (let annotation of updatedAnnotations) {
				action.annotations.set(annotation.id, annotation);
			}
			if (updatedAnnotations.length) {
				action.triggered = true;
			}
		}

		if (action.type === 'selectText') {
			if (event.detail === 1 || !event.detail) {
				if (shift && this._selectionRanges.length) {
					this._selectionRanges = getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, position);
				}
				else {
					this._selectionRanges = getSelectionRanges(this._pdfPages, position, position);
				}
				this.action.mode = 'chars';
			}
			else if (event.detail === 2) {
				this._selectionRanges = getWordSelectionRanges(this._pdfPages, position, position);
				this.action.mode = 'words';
			}
			else if (event.detail === 3) {
				this._selectionRanges = getLineSelectionRanges(this._pdfPages, position, position);
				this.action.mode = 'lines';
			}
			if (this._selectionRanges.length && !this._selectionRanges[0].collapsed) {
				action.triggered = true;
			}
		}

		if (action.selection) {
			let selectionRange = this._selectionRanges[0];
			if (selectionRange && !selectionRange.collapsed) {
				let rect = this.getClientRectForPopup(selectionRange.position);
				let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
				this._onSetSelectionPopup({ rect, annotation });
			}
		}
		else {
			this._onSetSelectionPopup();
		}

		//

		//
		// if (selectAnnotations && !selectAnnotations.length) {
		// 	this._onSetAnnotationPopup();
		// }


		if (!this._nativeTextSelection?.enabled || action.type !== 'none') {
			this._autoScroll.enable();
		}

		this._render();
	}

	_handleTouchStart(event) {
		// A finger was added, so the midpoint between the fingers jumps and a new gesture begins
		this._pinchMidpoint = null;
		this._pinchDrift = 0;
		this._pinchEngaged = false;
		// Keep PDF.js from treating a pen and palm as a two-finger pinch.
		if (this._pointerDownTap?.pointerType === 'pen') {
			event.stopPropagation();
		}
	}

	_handlePenPointerRelease(event) {
		let pointerDownTap = this._pointerDownTap;
		if (pointerDownTap?.pointerType !== 'pen' || event.pointerId !== pointerDownTap.pointerId) {
			return;
		}
		// PDF.js can swallow releases during a pinch. Let normal teardown run
		// first, then cancel only if that same pen action is still active.
		setTimeout(() => {
			if (!this._destroyed && this._pointerDownTap === pointerDownTap) {
				this._handlePointerCancel(event);
			}
		}, 0);
	}

	// PDF.js ignores the point between the fingers moving, so the page can't be panned while
	// zooming. Remember which part of the page is under the fingers, then keep it there.
	_handlePinchPan(event) {
		this._pinchAnchor = null;
		this._pinchStep = null;
		if (event.touches.length !== 2) {
			this._pinchMidpoint = null;
			this._pinchDrift = 0;
			this._pinchEngaged = false;
			return;
		}
		let previous = this._pinchMidpoint;
		let midpoint = {
			x: (event.touches[0].clientX + event.touches[1].clientX) / 2,
			y: (event.touches[0].clientY + event.touches[1].clientY) / 2,
			distance: Math.hypot(
				event.touches[0].clientX - event.touches[1].clientX,
				event.touches[0].clientY - event.touches[1].clientY
			)
		};
		this._pinchMidpoint = midpoint;
		if (!previous) {
			return;
		}
		// Fingers dragged across the screen never stay exactly the same distance apart, and that
		// would zoom the page while it is only meant to be panned. Count a share of how far they
		// traveled as the wobble of a pan, so that only a clearer change of the distance zooms.
		let travel = Math.hypot(midpoint.x - previous.x, midpoint.y - previous.y);
		let change = midpoint.distance - previous.distance;
		change -= Math.sign(change) * Math.min(Math.abs(change), travel * PINCH_PAN_WOBBLE);
		this._pinchStep = { previousDistance: previous.distance, change };
		this._pinchDrift += change;
		if (Math.abs(this._pinchDrift) > PINCH_ENGAGE_DISTANCE) {
			this._pinchEngaged = true;
		}
		let viewer = this._iframeWindow.PDFViewerApplication.pdfViewer;
		let [top, left] = viewer.containerTopLeft;
		let anchor = {
			x: (viewer.container.scrollLeft + previous.x - left) / viewer.currentScale,
			y: (viewer.container.scrollTop + previous.y - top) / viewer.currentScale,
			midpoint
		};
		this._pinchAnchor = anchor;
		// Wait until PDF.js has handled this same event. It only zooms once the fingers have moved
		// apart, so this is also what pans a two finger drag that doesn't zoom.
		setTimeout(() => {
			if (this._pinchAnchor === anchor) {
				this._pinchAnchor = null;
			}
			// PDF.js prevents the default of the touch moves that belong to its own pinch gesture.
			// Two touches of anything else (i.e. a pen and a palm) are left to their usual handling.
			if (this._destroyed || !event.defaultPrevented || this._isPenInUse() || this._touchTransform) {
				return;
			}
			this._applyPinchAnchor(anchor);
		}, 0);
	}

	_handleTouchMove(event) {
		if (this._nativeTextSelection?.shouldDeferEvent(event)) {
			return;
		}
		if (
			// Prevent default touch action (which is scroll) if any tool is enabled
			// except for fingers while a pen is in use, which are left to scroll
			this._tool.type !== 'pointer' && event.target.id !== 'viewer'
				&& (!this._isPenInUse() || this._pointerDownTap?.pointerType === 'pen')
			// Or a text selection action is triggered using a pen in the page (not the gray area)
			|| this.action?.type === 'selectText'
			// Or a selected annotation is being transformed by touch
			|| this._touchTransform
		) {
			event.preventDefault();
		}
	}

	_handleTouchEnd(event) {
		this._nativeTextSelection?.handlePointerUp();
		// Don't let another finger's native-touch handoff abort a transform in progress
		if (!this._touchTransform && this._nativeTextSelection?.shouldAllowNativeTouch(event)) {
			this._clearPointerAction();
			return;
		}

		// Prevent emulated mouse event firing (i.e. mousedown, which messes up things).
		if (event.cancelable) {
			event.preventDefault();
		}
		// Keep live touch actions eligible for pen takeover. Pen contacts may
		// be pointer-only, so leave their teardown to pointerup/cancel.
		if (!event.touches.length && this._pointerDownTap?.pointerType !== 'pen') {
			this._pointerDownTriggered = false;
		}
	}

	_handlePointerMove(event) {
		if (!this._isForeignPointer(event)) {
			this._handlePointerMoveThrottled(event);
		}
	}

	_handlePointerMoveThrottled = throttle((event) => {
		if (this._nativeTextSelection?.shouldDeferEvent(event)) {
			return;
		}

		// Don't cancel a highlight/underline annotation just created in word selection mode
		// when the highlight/underline tool is enabled
		this._creationTimeout = null;

		// Ownership can change while this move is queued.
		if (this._scrolling || this._isForeignPointer(event)) {
			return;
		}

		let dragging = !!event.dataTransfer;
		// Set action cursor on hover
		if (!this.pointerDownPosition) {
			this._hover = null;
			let position = this.pointerEventToPosition(event);
			if (position) {
				let { action, selectAnnotations } = this.getActionAtPosition(position, event);

				let overlay = this._getSelectableOverlay(position);

				let overlayWithPopup = false;
				let clickableOverlay = false;
				if (overlay) {
					if (['citation', 'reference'].includes(overlay.type)
						|| overlay.type === 'internal-link') {
						overlayWithPopup = true;
					}
					if (['internal-link', 'external-link', 'citation'].includes(overlay.type)) {
						clickableOverlay = true;
					}
					if (overlay.type === 'external-link') {
						let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[overlay.position.pageIndex];
						page.div.title = overlay.url;
					}
					this._hover = overlay.position;
				}
				else {
					for (let page of this._iframeWindow.PDFViewerApplication.pdfViewer._pages) {
						if (page.div.title) {
							page.div.title = '';
						}
					}
				}

				if (clickableOverlay) {
					this.updateCursor({ type: 'overlay' });
				}
				else {
					this.updateCursor(action);
				}

				if (overlayWithPopup) {
					if (this._selectedOverlay !== overlay) {
						let overlayRevision = this._overlayRevision;
						this._overlayPopupDelayer.open(
							overlay,
							() => this._openOverlayPopup(overlay, overlayRevision)
						);
					}
				}
				else /*if (this._selectedOverlay)*/ {
					this._overlayPopupDelayer.close(() => {
						this._selectedOverlay = null;
						this._onSetOverlayPopup(null);
					});
				}
			}
			else {
				this.updateCursor();
			}
			this._updateReadAloudJumpButton(position, event);
			this._render();
			return;
		}

		this._selectedOverlay = null;
		this._onSetOverlayPopup(null);

		let action = this.action;
		if (!action) {
			return;
		}
		if (this._touchTransform) {
			if (event.pointerId !== this._touchTransform.pointerID) {
				return;
			}
			if (!action.triggered && !touchAnnotationTransformMoved(this._touchTransform, event)) {
				return;
			}
		}
		let originalPagePosition = this.pointerEventToAltPosition(event, this.pointerDownPosition.pageIndex);
		let position = this.pointerEventToPosition(event);
		if (!position && action.type === 'moveAndDrag') {
			action.position = null;
			action.triggered = false;
			this._render();
			return;
		}
		if (!position) {
			position = originalPagePosition;
		}
		let page = position && this.getPageByIndex(position.pageIndex);
		if (action.type === 'updateAnnotationRange') {
			action.selectionRanges = getModifiedSelectionRanges(this._pdfPages, action.selectionRanges, position);
			let { sortIndex, position: _position, text } = this._getAnnotationFromSelectionRanges(action.selectionRanges);
			action.annotation = { ...action.annotation, sortIndex, position: _position, text };
			// Use text cursor once action is triggered
			this.updateCursor(action);
			action.triggered = true;
		}
		else if (action.type === 'resize') {
			if (action.annotation.type === 'ink') {
				let [x, y] = originalPagePosition.rects[0];
				let rect = getPositionBoundingRect(action.annotation.position);

				if (action.dir.includes('l')) {
					rect[0] = Math.min(rect[2] - 1, x);
				}
				else if (action.dir.includes('r')) {
					rect[2] = Math.max(rect[0] + 1, x);
				}

				if (action.dir.includes('b')) {
					rect[1] = Math.min(rect[3] - 1, y);
				}
				else if (action.dir.includes('t')) {
					rect[3] = Math.max(rect[1] + 1, y);
				}

				let r1 = getPositionBoundingRect(action.annotation.position);
				let ratio = (r1[2] - r1[0]) / (r1[3] - r1[1]);
				if (action.dir.length === 2) {
					rect = adjustRectHeightByRatio(rect, ratio, action.dir);
				}
				let r2 = rect;
				let mm = getTransformFromRects(r1, r2);
				action.position = applyTransformationMatrixToInkPosition(mm, action.annotation.position);
				action.triggered = true;
			}
			else if (action.annotation.type === 'image') {
				let rect = action.annotation.position.rects[0].slice();
				let [x, y] = originalPagePosition.rects[0];
				let viewBox = page.originalPage.viewport.viewBox;
				if (action.dir.includes('l')) {
					x = x > rect[2] - MIN_IMAGE_ANNOTATION_SIZE && rect[2] - MIN_IMAGE_ANNOTATION_SIZE || x > viewBox[0] && x || viewBox[0];
				}
				else if (action.dir.includes('r')) {
					x = x < rect[0] + MIN_IMAGE_ANNOTATION_SIZE && rect[0] + MIN_IMAGE_ANNOTATION_SIZE || x < viewBox[2] && x || viewBox[2];
				}
				if (action.dir.includes('b')) {
					y = y > rect[3] - MIN_IMAGE_ANNOTATION_SIZE && rect[3] - MIN_IMAGE_ANNOTATION_SIZE || y > viewBox[1] && y || viewBox[1];
				}
				else if (action.dir.includes('t')) {
					y = y < rect[1] + MIN_IMAGE_ANNOTATION_SIZE && rect[1] + MIN_IMAGE_ANNOTATION_SIZE || y < viewBox[3] && y || viewBox[3];
				}

				if (action.dir.includes('l')) {
					rect[0] = x;
				}
				else if (action.dir.includes('r')) {
					rect[2] = x;
				}

				if (action.dir.includes('b')) {
					rect[1] = y;
				}
				else if (action.dir.includes('t')) {
					rect[3] = y;
				}

				action.position = JSON.parse(JSON.stringify(action.annotation.position));
				action.position.rects = [rect];
				action.triggered = true;
			}
			else if (action.annotation.type === 'text') {
				let rect = action.annotation.position.rects[0].slice();
				let [x, y] = originalPagePosition.rects[0];
				if (action.annotation.position.rotation) {
					let tm = getRotationTransform(rect, action.annotation.position.rotation);
					[x, y] = applyInverseTransform([x, y], tm);
				}

				if (action.dir.includes('l')) {
					rect[0] = Math.min(rect[2] - MIN_TEXT_ANNOTATION_WIDTH, x);
				}
				else if (action.dir.includes('r')) {
					rect[2] = Math.max(rect[0] + MIN_TEXT_ANNOTATION_WIDTH, x);
				}

				if (action.dir.includes('b')) {
					rect[1] = Math.min(rect[3] - MIN_TEXT_ANNOTATION_WIDTH, y);
				}
				else if (action.dir.includes('t')) {
					rect[3] = Math.max(rect[1] + MIN_TEXT_ANNOTATION_WIDTH, y);
				}

				let fontSize = 0;
				let r1 = action.annotation.position.rects[0];
				let m1 = getRotationTransform(r1, action.annotation.position.rotation);
				let ratio = (r1[2] - r1[0]) / (r1[3] - r1[1]);
				if (action.dir.length === 2) {
					rect = adjustRectHeightByRatio(rect, ratio, action.dir);
				}
				let r2 = rect;
				let m2 = getRotationTransform(r2, action.annotation.position.rotation);
				let mm = getScaleTransform(r1, r2, m1, m2, action.dir);
				let mmm = transform(m2, mm);
				mmm = inverseTransform(mmm);
				r2 = [
					...applyTransform(r2, m2),
					...applyTransform(r2.slice(2), m2)
				];
				rect = [
					...applyTransform(r2, mmm),
					...applyTransform(r2.slice(2), mmm)
				];
				let scale = calculateScale(action.annotation.position.rects[0], rect);
				if (action.dir.length !== 2) {
					scale = 1;
				}
				fontSize = action.annotation.position.fontSize * scale;
				fontSize = Math.floor(fontSize * 2) / 2;

				action.position = JSON.parse(JSON.stringify(action.annotation.position));
				action.position.rects = [rect];
				if (fontSize) {
					action.position.fontSize = fontSize;
				}
				if (action.dir.length !== 2) {
					action.position = this.adjustTextAnnotationPosition({
						...action.annotation,
						position: action.position
					});
				}
				action.triggered = true;
			}
		}
		else if (action.type === 'rotate') {
			let rect = action.annotation.position.rects[0];
			let rr = position.rects[0];
			let m1 = getRotationTransform(rect, action.annotation.position.rotation);
			rr = getAxialAlignedBoundingBox(rr, inverseTransform(m1));
			let x = rect[0] + (rect[2] - rect[0]) / 2;
			let y = rect[1] + (rect[3] - rect[1]) / 2;
			const angleRadians = -Math.atan2(rr[0] - x, (rr[1] - y));
			const angleDegrees = angleRadians * (180 / Math.PI);
			// Note: Add +180 if handle is moved from top to bottom
			let angle = action.annotation.position.rotation + angleDegrees;
			// Normalize angle
			angle = normalizeDegrees(angle);
			const stickyAngles = [0, 90, 180, 270, 360];
			const threshold = 7;
			for (const rightAngle of stickyAngles) {
				if (Math.abs(angle - rightAngle) <= threshold) {
					angle = rightAngle;
					break;
				}
			}
			if (angle === 360) {
				angle = 0;
			}
			action.position = JSON.parse(JSON.stringify(action.annotation.position));
			action.position.rotation = angle;
			action.triggered = true;
		}
		else if (action.type === 'selectText') {
			if (action.mode === 'chars') {
				this._selectionRanges = getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, position);
			}
			else if (action.mode === 'words') {
				this._selectionRanges = getWordSelectionRanges(this._pdfPages, this.pointerDownPosition, position);
			}
			else if (action.mode === 'lines') {
				this._selectionRanges = getLineSelectionRanges(this._pdfPages, this.pointerDownPosition, position);
			}
			if (this._selectionRanges.length && !this._selectionRanges[0].collapsed) {
				action.triggered = true;
			}
		}
		else if (action.type === 'moveAndDrag' && (dragging || this._touchTransform)) {
			let rect = getPositionBoundingRect(action.annotation.position);
			let x = originalPagePosition.rects[0][0];
			let y = originalPagePosition.rects[0][1];

			let viewBox = page.originalPage.viewport.viewBox;
			const PADDING = 5;
			x = x > (viewBox[2] - PADDING) && (viewBox[2] - PADDING) || x < (viewBox[0] + PADDING) && (viewBox[0] + PADDING) || x;
			y = y > (viewBox[3] - PADDING) && (viewBox[3] - PADDING) || y < (viewBox[1] + PADDING) && (viewBox[1] + PADDING) || y;

			let dp = [x - rect[0] - action.x, y - rect[1] - action.y];

			if (action.annotation.type === 'ink') {
				let mm = [1, 0, 0, 1, dp[0], dp[1]];
				let position2 = applyTransformationMatrixToInkPosition(mm, action.annotation.position);
				action.position = position2;
			}
			else {
				rect = action.annotation.position.rects[0];
				action.position = {
					pageIndex: originalPagePosition.pageIndex,
					rects: [[
						rect[0] + dp[0],
						rect[1] + dp[1],
						rect[2] + dp[0],
						rect[3] + dp[1],
					]]
				};
			}
			action.triggered = true;
		}
		else if (action.type === 'drag' && dragging) {
			action.triggered = true;
		}
		else if (action.type === 'image') {
			let r1 = this.pointerDownPosition.rects[0];
			let r2 = originalPagePosition.rects[0];
			let [left, bottom, right, top] = page.originalPage.viewport.viewBox;
			action.annotation = {
				type: 'image',
				color: this._tool.color,
				pageLabel: this._getPageLabel(this.pointerDownPosition.pageIndex, true),
				position: {
					pageIndex: this.pointerDownPosition.pageIndex,
					rects: [[
						Math.max(Math.min(r1[0], r2[0]), left),
						Math.max(Math.min(r1[1], r2[1]), bottom),
						Math.min(Math.max(r1[0], r2[0]), right),
						Math.min(Math.max(r1[1], r2[1]), top)
					]]
				}
			};
			action.triggered = true;
		}
		else if (action.type === 'ink') {
			let point = originalPagePosition.rects[0].slice(0, 2);
			action.annotation.position.paths[0].push(...point);
			// Already triggered on pointerdown
		}
		else if (action.type === 'erase') {
			let annotations = [];
			for (let annotation of this._annotations) {
				if (annotation.type === 'ink'
					&& annotation.position.pageIndex === position.pageIndex
					&& !action.annotations.has(annotation.id)) {
					annotations.push(annotation);
				}
			}
			annotations.push(...action.annotations.values());
			let [x, y] = originalPagePosition.rects[0];
			let updatedAnnotations = eraseInk(x, y, this._tool.size, annotations);
			for (let annotation of updatedAnnotations) {
				action.annotations.set(annotation.id, annotation);
			}
			if (updatedAnnotations.length) {
				action.triggered = true;
			}
		}

		if (action.triggered) {
			this._onSetAnnotationPopup();
			// When dragging selection
			this._onSetSelectionPopup();
		}
		this._render();
	}, () => ['ink', 'eraser'].includes(this._tool.type) || this._touchTransform ? 0 : 50);

	_shouldHandleBackdropTap(event, position, axisMovementTolerancePx) {
		let pointerDownTap = this._pointerDownTap;
		if (!this._onBackdropTap
				|| event.isPrimary === false
				|| !pointerDownTap
				|| pointerDownTap.button !== 0
				|| !pointerDownTap.inViewerContainer
				|| !event.target.closest('#viewerContainer')
				|| pointerDownTap.hadSelection
				|| this._scrolling) {
			return false;
		}

		let deltaX = Math.abs(event.clientX - pointerDownTap.x);
		let deltaY = Math.abs(event.clientY - pointerDownTap.y);
		// Preserve the stricter existing backdrop threshold; edge turns use EPUB-style axis slop.
		let movedTooFar = axisMovementTolerancePx === undefined
			? deltaX + deltaY > 5
			: deltaX > axisMovementTolerancePx || deltaY > axisMovementTolerancePx;
		if (movedTooFar) {
			return false;
		}

		if (!this.pointerDownPosition) {
			return !position;
		}

		if (!position || !this.action || this.action.triggered) {
			return false;
		}

		let overlay = this._getSelectableOverlay(position);
		let pointerDownOverlay = this._getSelectableOverlay(this.pointerDownPosition);
		if (overlay || pointerDownOverlay) {
			return false;
		}

		let selectableAnnotations = this.getSelectableAnnotations(position);
		if (selectableAnnotations?.length) {
			return false;
		}

		return this.action.type === 'none'
			|| (this.action.type === 'selectText' && this._isSelectionCollapsed());
	}

	_getAnnotationFromSelectionRanges(selectionRanges, type, color) {
		if (selectionRanges[0].collapsed) {
			return null;
		}
		selectionRanges = selectionRanges.slice();
		selectionRanges.sort((a, b) => a.pageIndex - b.pageIndex);
		selectionRanges = selectionRanges.slice(0, 2);
		let selectionRange = selectionRanges[0];
		let annotation = {
			type,
			color,
			sortIndex: selectionRange.sortIndex,
			pageLabel: this._getPageLabel(selectionRange.position.pageIndex, true),
			position: selectionRange.position,
			text: selectionRange.text
		};
		if (selectionRanges.length === 2) {
			let selectionRange = selectionRanges[1];
			annotation.position.nextPageRects = selectionRange.position.rects;
			annotation.text += ' ' + selectionRange.text;
		}
		return annotation;
	}

	_handlePointerUp(event) {
		let doubleTap = !!this._pointerDownTap?.doubleTap;
		this._nativeTextSelection?.handlePointerUp();
		if (this._nativeTextSelection?.shouldDeferEvent(event)) {
			if (doubleTap) {
				this._clearPendingBackdropTap();
			}
			this._clearPointerAction();
			return;
		}
		if (this._isForeignPointer(event)) {
			return;
		}
		if (this._touchTransform && event.pointerId !== this._touchTransform.pointerID) {
			return;
		}
		this._releaseTouchTransform();

		this._pointerDownTriggered = false;
		if (!this.action && event.target.classList?.contains('textAnnotation')) {
			if (doubleTap) {
				this._clearPendingBackdropTap(true);
			}
			this._pointerDownTap = null;
			return;
		}

		this._overlayPopupDelayer.close(() => {
			this._selectedOverlay = null;
			this._onSetOverlayPopup(null);
		});

		let position = this.pointerEventToPosition(event);
		let pageTurnDirection = this._getEdgePageTurnDirection(event, this._pointerDownTap?.x);
		let handleBackdropTap = this._shouldHandleBackdropTap(
			event,
			position,
			pageTurnDirection ? PAGE_TURN_TAP_AXIS_TOLERANCE_PX : undefined
		);

		if (this.pointerDownPosition) {
			// let position = this.pointerEventToAltPosition(event, this.pointerDownPosition.pageIndex);

			if (!this.action.triggered && position) {
				let overlay = this._getSelectableOverlay(position);
				let pointerDownOverlay = this._getSelectableOverlay(this.pointerDownPosition);
				if (overlay && overlay === pointerDownOverlay) {
					if (overlay.type === 'internal-link') {
						this.navigate({ position: overlay.destinationPosition });
					}
					else if (overlay.type === 'external-link') {
						this._onOpenLink(overlay.url);
					}
					else if (overlay.type === 'citation') {
						this.navigate({ position: overlay.references[0].position });
					}
				}
			}

			let action = this.action;
			if (action) {
				if (action.triggered) {
					if (action.type === 'updateAnnotationRange') {
						action.annotation.sortIndex = getSortIndex(this._pdfPages, action.annotation.position);
						this._onUpdateAnnotations([action.annotation]);
					}
					else if (action.type === 'resize') {
						if (action.annotation.type === 'text' && action.dir.length !== 2) {
							action.position = this.adjustTextAnnotationPosition({ ...action.annotation, position: action.position }, { adjustSingleLineWidth: true });
						}

						let sortIndex = getSortIndex(this._pdfPages, action.position);
						this._onUpdateAnnotations([{ id: action.annotation.id, position: action.position, sortIndex }]);
					}
					else if (action.type === 'rotate') {
						let sortIndex = getSortIndex(this._pdfPages, action.position);
						this._onUpdateAnnotations([{ id: action.annotation.id, position: action.position, sortIndex }]);
					}
					else if (action.type === 'moveAndDrag') {
						let sortIndex = getSortIndex(this._pdfPages, action.position);
						this._onUpdateAnnotations([{ id: action.annotation.id, position: action.position, sortIndex }]);
					}
					else if (action.type === 'image' && action.annotation) {
						let rect = action.annotation.position.rects[0];
						let width = rect[2] - rect[0];
						let height = rect[3] - rect[1];
						if (width >= MIN_IMAGE_ANNOTATION_SIZE && height >= MIN_IMAGE_ANNOTATION_SIZE) {
							action.annotation.sortIndex = getSortIndex(this._pdfPages, action.annotation.position);
							this._onAddAnnotation(action.annotation);
						}
					}
					else if (action.type === 'ink' && action.annotation) {
						let lastInkAnnotation = this._annotations.find(x => x.id === this._lastAddedInkAnnotationID);
						let path = action.annotation.position.paths[0];
						path = smoothPath(path);
						path = path.map(value => parseFloat(value.toFixed(3)));
						action.annotation.position.paths[0] = path;
						let dist;
						if (lastInkAnnotation) {
							let r1 = getPositionBoundingRect(lastInkAnnotation.position);
							let r2 = getPositionBoundingRect(action.annotation.position);
							dist = distanceBetweenRects(r1, r2);
						}

						if (lastInkAnnotation
							&& lastInkAnnotation.position.pageIndex === action.annotation.position.pageIndex
							&& lastInkAnnotation.position.width === action.annotation.position.width
							&& lastInkAnnotation.color === action.annotation.color
							&& Date.now() - Date.parse(lastInkAnnotation.dateModified) < 10 * 1000 && dist < 50) {
							let { id, position } = lastInkAnnotation;
							let paths = lastInkAnnotation.position.paths.slice();
							paths.push(action.annotation.position.paths[0]);
							position = { ...position, paths };
							let sortIndex = getSortIndex(this._pdfPages, position);
							this._onUpdateAnnotations([{ id, position, sortIndex }]);
						}
						else {
							action.annotation.sortIndex = getSortIndex(this._pdfPages, action.annotation.position);
							// Can return null when the file is read-only
							let addedAnnotation = this._onAddAnnotation(action.annotation);
							this._lastAddedInkAnnotationID = addedAnnotation?.id;
						}
					}
					else if (action.type === 'erase' && action.triggered) {
						let annotations = [...action.annotations.values()];
						let updated = annotations.filter( x => x.position.paths.length);
						let deleted = annotations.filter( x => !x.position.paths.length);
						if (updated.length) {
							this._onUpdateAnnotations(updated);
						}
						if (deleted.length) {
							this._onDeleteAnnotations(deleted.map(x => x.id));
						}
					}
				}
				else if (position && !this.action.alreadySelectedAnnotations && this._tool.type !== 'eraser') {
					let selectableAnnotations = this.getSelectableAnnotations(position);
					let lastSelectedAnnotationID = this._selectedAnnotationIDs.slice(-1)[0];
					let annotation = selectableAnnotations.find(annotation => annotation.id === lastSelectedAnnotationID);
					if (annotation?.type === 'text') {
						// Compare against the tapped annotation, so editing can move from one
						// text annotation to another, but a tap into the already-focused
						// textarea keeps native caret placement
						if (this.getFocusedTextAnnotationID() !== annotation.id) {
							// Blur a previously edited annotation without clearing the selection —
							// the selection change below sweeps it if it was left empty
							this._getFocusedTextAnnotationNode()?.blur();
							this._focusTextAnnotation(annotation.id);
							event.preventDefault();
							event.stopPropagation();
						}
					}
					let nextID;

					let indexOfCurrentID = selectableAnnotations.indexOf(annotation);
					if (indexOfCurrentID !== -1) {
						if (indexOfCurrentID < selectableAnnotations.length - 1) {
							nextID = selectableAnnotations[indexOfCurrentID + 1].id;
						}
						else if (selectableAnnotations.length) {
							nextID = selectableAnnotations[0].id;
						}
					}
					else if (selectableAnnotations.length) {
						nextID = selectableAnnotations[0].id;
					}

					if (nextID) {
						this._onSelectAnnotations([nextID], event);
						this._openAnnotationPopup();
					}
				}
				// This is necessary to clear text selection if the drag action hasn't been triggered
				if (action.selection && action.type === 'drag' && !action.triggered) {
					this._onSelectAnnotations([], event);
				}
				if (action.type === 'selectText') {
					if (['highlight', 'underline'].includes(this._tool.type)) {
						if (this._selectionRanges.length && !this._selectionRanges[0].collapsed) {
							let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, this._tool.type, this._tool.color);
							annotation.sortIndex = getSortIndex(this._pdfPages, annotation.position);
							let createAnnotation = () => {
								this._onAddAnnotation(annotation);
								this._setSelectionRanges();
								this._render();
							};
							if (action.mode === 'chars') {
								createAnnotation();
							}
							else if (action.mode === 'words') {
								this._creationTimeout = setTimeout(createAnnotation, 500);
							}
							else if (action.mode === 'lines') {
								createAnnotation();
							}
						}
					}
					else {
						let selectionRange = this._selectionRanges[0];
						if (selectionRange && !selectionRange.collapsed) {
							let rect = this.getClientRectForPopup(selectionRange.position);
							let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
							annotation.pageLabel = this._getPageLabel(annotation.position.pageIndex, true);
							this._onSetSelectionPopup({ rect, annotation });
							setTextLayerSelection(this._iframeWindow, this._selectionRanges);
						}
					}
				}
			}
			this.action = null;
			this.pointerDownPosition = null;
		}
		if (doubleTap) {
			if (handleBackdropTap && this._handleDoubleTapZoom(event, position)) {
				this._clearPendingBackdropTap();
				this._suppressCompatibilityMouseUntil = Date.now() + DOUBLE_TAP_DELAY;
				event.preventDefault();
			}
			else {
				this._clearPendingBackdropTap(true);
			}
		}
		else if (handleBackdropTap) {
			if (this._options.platform === 'android' && event.pointerType === 'touch') {
				this._scheduleBackdropTap(event, pageTurnDirection);
			}
			else {
				this._resolveBackdropTap(event, pageTurnDirection);
			}
		}
		this._pointerDownTap = null;
		// Update cursor after finishing the current action
		if (position) {
			let { action } = this.getActionAtPosition(position, event);
			this.updateCursor(action);
		}
		else {
			this.updateCursor();
		}
		this._render();
		this._updateViewStats();
	}

	_handlePointerCancel(event) {
		this._nativeTextSelection?.handlePointerUp();
		// Chrome cancels the pointer stream when a native drag operation
		// starts, but the drag events keep driving the current action
		if (this._dragging) {
			return;
		}
		// Android cancels a palm touch when a pen lands, which mustn't cancel the pen's action
		if (this._isForeignPointer(event)) {
			return;
		}
		if (this._pointerDownTap?.doubleTap) {
			this._clearPendingBackdropTap();
		}
		this._releaseTouchTransform();
		this.action = null;
		this.pointerDownPosition = null;
		this._pointerDownTriggered = false;
		this._pointerDownTap = null;
		this._render();
	}

	_handleTouchTransformInterrupted(event) {
		if (!this._touchTransform
			|| event.pointerId !== undefined && event.pointerId !== this._touchTransform.pointerID) {
			return;
		}
		this._handlePointerCancel();
	}

	cancel() {
		this._releaseTouchTransform();
		this.setSelection();
		this._hover = null;
		this.action = null;
		this.pointerDownPosition = null;
		this._pointerDownTap = null;
		this.updateCursor();
		this._render();
	}

	_handleViewAreaUpdate = (event) => {
		let { scale, top, left } = event.location;
		let pageIndex = event.location.pageNumber - 1;
		this._onChangeViewState({
			pageIndex,
			scale,
			top,
			left,
			scrollMode: this._iframeWindow.PDFViewerApplication.pdfViewer.scrollMode,
			spreadMode: this._iframeWindow.PDFViewerApplication.pdfViewer.spreadMode
		});
		if (!this._pendingHistorySave && !this._navigationGroup) {
			this._history.save({ dest: [pageIndex, { name: 'XYZ' }, left, top, null] }, true);
		}
		this._updateViewStats();
	};

	_updateViewStats() {
		let {
			currentPageNumber,
			currentScaleValue,
			pagesCount,
			scrollMode,
			spreadMode
		} = this._iframeWindow.PDFViewerApplication.pdfViewer;

		let pageIndex = currentPageNumber - 1;

		let outlinePath = null;
		// Do not set the outline path if navigation has just been triggered,
		// because the actual location in the document can be different
		if (this._outline && Date.now() - this._lastNavigationTime > 1500) {
			outlinePath = getOutlinePath(this._outline, pageIndex);
		}

		this._onChangeViewStats({
			pageIndex,
			pageLabel: this._getPageLabel(pageIndex),
			pagesCount,
			outlinePath,
			canCopy: !this._isSelectionCollapsed() || this._selectedAnnotationIDs.length,
			canZoomOut: true,
			canZoomIn: true,
			canZoomReset: currentScaleValue !== 'page-width',
			canNavigateBack: this._history.canNavigateBack,
			canNavigateForward: this._history.canNavigateForward,
			canNavigateToFirstPage: currentPageNumber > 1,
			canNavigateToLastPage: currentPageNumber < pagesCount,
			canNavigateToPreviousPage: currentPageNumber > 1,
			canNavigateToNextPage: currentPageNumber < pagesCount,
			zoomAutoEnabled: currentScaleValue === 'auto',
			zoomPageWidthEnabled: currentScaleValue === 'page-width',
			zoomPageHeightEnabled: currentScaleValue === 'page-fit',
			scrollMode,
			spreadMode
		});
		this.a11yRecordCurrentPage();
	}

	_handleContextMenu(event) {
		if (this._options.platform === 'web') {
			return;
		}

		if (this._nativeTextSelection?.handleContextMenu(event)) {
			return;
		}

		let position = this.pointerEventToPosition(event);
		if (this._options.platform !== 'web' && event.button === 2) {
			// Clear pointer down because the pointer up event won't be received in this iframe
			// when opening a native context menu
			this._pointerDownTriggered = false;
			this._pointerDownTap = null;
			let br = this._iframe.getBoundingClientRect();
			let selectableAnnotation;
			if (position) {
				selectableAnnotation = (this.getSelectableAnnotations(position) || [])[0];
			}
			let selectedAnnotations = this.getSelectedAnnotations();
			let overSelection = this._selectionRanges.some(x => intersectAnnotationWithPoint(x.position, position));
			if (overSelection || !selectableAnnotation) {
				if (this._selectedAnnotationIDs.length !== 0) {
					this._onSelectAnnotations([], event);
				}
				let overlay;
				if (position) {
					overlay = this._getSelectableOverlay(position);
				}

				let textPosition;
				if (position) {
					let selectionRanges = getWordSelectionRanges(this._pdfPages, position, position);
					if (selectionRanges.length && !selectionRanges[0].collapsed) {
						textPosition = selectionRanges[0].position;
					}
				}

				// If this is a keyboard contextmenu event, its position won't take our
				// text selection into account since we don't use browser selection APIs.
				// Position the menu manually.
				if (event.mozInputSource === 6 && this._selectionRanges.length) {
					const EXTRA_VERTICAL_PADDING = 10;
					let selectionBoundingRect = this.getClientRectForPopup(this._selectionRanges[0].position);
					this._onOpenViewContextMenu({
						x: br.x + selectionBoundingRect[0],
						y: br.y + selectionBoundingRect[3] + EXTRA_VERTICAL_PADDING,
						overlay,
						position: textPosition
					});
				}
				else {
					this._onOpenViewContextMenu({
						x: br.x + event.clientX,
						y: br.y + event.clientY,
						overlay,
						position: textPosition
					});
				}
			}
			else if (!selectedAnnotations.includes(selectableAnnotation) && !this._textAnnotationFocused()) {
				this._onSelectAnnotations([selectableAnnotation.id], event);
				this._onOpenAnnotationContextMenu({ ids: [selectableAnnotation.id], x: br.x + event.clientX, y: br.y + event.clientY, view: true });
			}
			else if (!this._textAnnotationFocused()) {
				this._onOpenAnnotationContextMenu({ ids: selectedAnnotations.map(x => x.id), x: br.x + event.clientX, y: br.y + event.clientY, view: true });
			}
			this._render();
		}

		if (!this._textAnnotationFocused()) {
			event.preventDefault();
		}
	}

	_handleKeyDown(event) {
		// TODO: Cursor should be updated on key down/up as well. I.e. for shift and text selection
		// TODO: Arrows keys should modify selection range when holding shift
		if (this._textAnnotationFocused()) {
			return;
		}
		let alt = event.altKey;

		let key = getKeyCombination(event);
		let code = getCodeCombination(event);
		let selectionArrowKey = [
			'Shift-ArrowLeft',
			'Shift-ArrowRight',
			'Shift-ArrowUp',
			'Shift-ArrowDown'
		].includes(key);

		if (event.target.classList.contains('textAnnotation')) {
			return;
		}
		// Set text layer selection again, because previous press of Option-Escape
		// clear the selection and focuses body (that happens in every text in inside
		// Zotero client, but not on actual Firefox)
		if (alt && !this._nativeTextSelection?.enabled) {
			if (this._selectionRanges.length) {
				setTextLayerSelection(this._iframeWindow, this._selectionRanges);
			}
		}
		// Prevent "open file", "download file" PDF.js keyboard shortcuts
		// https://github.com/mozilla/pdf.js/wiki/Frequently-Asked-Questions#faq-shortcuts

		if (['Cmd-o', 'Ctrl-o', 'Cmd-s', 'Ctrl-s'].includes(key)) {
			event.stopPropagation();
			event.preventDefault();
		}
		// Prevent full screen
		else if (['Ctrl-Alt-p', 'Ctrl-Alt-p'].includes(key)) {
			event.stopPropagation();
		}
		// Prevent PDF.js page view rotation
		else if (key === 'r') {
			event.stopPropagation();
		}
		else if (['n', 'j', 'p', 'k', 'h', 's'].includes(key)) {
			event.stopPropagation();
		}
		// This is necessary when a page is zoomed in and left/right arrow keys can't change page
		else if (['Alt-ArrowUp'].includes(key)) {
			this.navigateToPreviousPage();
			event.stopPropagation();
			event.preventDefault();
		}
		else if (['Alt-ArrowDown'].includes(key)) {
			this.navigateToNextPage();
			event.stopPropagation();
			event.preventDefault();
		}
		else if (selectionArrowKey && this._nativeTextSelection?.enabled) {
			// The browser owns both the native handles and their keyboard movement.
		}
		else if (selectionArrowKey && this._selectionRanges.length) {
			// Prevent browser doing its own text selection
			event.stopPropagation();
			event.preventDefault();
			if (key === 'Shift-ArrowLeft') {
				this._setSelectionRanges(getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, 'left'));
				this._scrollSelectionHeadIntoView(this._selectionRanges);
			}
			else if (key === 'Shift-ArrowRight') {
				this._setSelectionRanges(getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, 'right'));
				this._scrollSelectionHeadIntoView(this._selectionRanges);
			}
			else if (key === 'Shift-ArrowUp') {
				this._setSelectionRanges(getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, 'up'));
				this._scrollSelectionHeadIntoView(this._selectionRanges);
			}
			else if (key === 'Shift-ArrowDown') {
				this._setSelectionRanges(getModifiedSelectionRanges(this._pdfPages, this._selectionRanges, 'down'));
				this._scrollSelectionHeadIntoView(this._selectionRanges);
			}
			this._render();
		}
		else if (
			!this._readOnly
			&& this._selectedAnnotationIDs.length === 1
			&& !this._annotations.find(x => x.id === this._selectedAnnotationIDs[0])?.readOnly
		) {
			let annotation = this._annotations.find(x => x.id === this._selectedAnnotationIDs[0]);
			let modified = false;

			let { id, type, position } = annotation;
			const STEP = 5; // pt
			const PADDING = 5;
			let pageData = this._pdfPages[position.pageIndex];
			let consumeSelectedAnnotationKey = () => {
				event.stopPropagation();
				event.preventDefault();
			};

			if (
				['note', 'text', 'image', 'ink'].includes(type)
				&& ['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(key)
			) {
				if (!pageData) {
					consumeSelectedAnnotationKey();
					return;
				}
				let { viewBox } = pageData;
				let rect;
				if (annotation.type === 'ink') {
					rect = getPositionBoundingRect(position);
				}
				else {
					rect = position.rects[0].slice();
				}
				let dx = 0;
				let dy = 0;
				if (key === 'ArrowLeft' && rect[0] >= STEP + PADDING) {
					dx = -STEP;
				}
				else if (key === 'ArrowRight' && rect[2] <= viewBox[2] - STEP - PADDING) {
					dx = STEP;
				}
				else if (key === 'ArrowDown' && rect[1] >= STEP + PADDING) {
					dy = -STEP;
				}
				else if (key === 'ArrowUp' && rect[3] <= viewBox[3] - STEP - PADDING) {
					dy = STEP;
				}
				if (dx || dy) {
					position = JSON.parse(JSON.stringify(position));
					if (annotation.type === 'ink') {
						let m = [1, 0, 0, 1, dx, dy];
						position = applyTransformationMatrixToInkPosition(m, position);
					}
					else {
						rect[0] += dx;
						rect[1] += dy;
						rect[2] += dx;
						rect[3] += dy;
						position = { ...position, rects: [rect] };
					}
					let sortIndex = getSortIndex(this._pdfPages, position);
					this._onUpdateAnnotations([{ id, position, sortIndex }]);
					this._render();
					this._onSetAnnotationPopup();
				}
				consumeSelectedAnnotationKey();
			}
			else if (['highlight', 'underline'].includes(type)
				&& ['Shift-ArrowLeft', 'Shift-ArrowRight', 'Shift-ArrowUp', 'Shift-ArrowDown'].includes(key)) {
				let selectionRanges = getSelectionRangesByPosition(
					this._pdfPages,
					annotation.position,
					{ applyFlow: false },
				);
				if (!selectionRanges.length) {
					consumeSelectedAnnotationKey();
					return;
				}
				if (key === 'Shift-ArrowLeft') {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'left');
				}
				else if (key === 'Shift-ArrowRight') {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'right');
				}
				else if (key === 'Shift-ArrowUp') {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'up');
				}
				else if (key === 'Shift-ArrowDown') {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'down');
				}

				if (!(selectionRanges.length === 1
					&& selectionRanges[0].anchorOffset >= selectionRanges[0].headOffset)) {
					let annotation2 = this._getAnnotationFromSelectionRanges(selectionRanges, 'highlight');
					let { text, sortIndex, position } = annotation2;
					this._onUpdateAnnotations([{ id, text, sortIndex, position }]);
					this._onSetAnnotationPopup();
					this._scrollSelectionHeadIntoView(selectionRanges);
				}
				consumeSelectedAnnotationKey();
			}
			else if (['highlight', 'underline'].includes(type)
				&& (
					isMac() && ['Cmd-Shift-ArrowLeft', 'Cmd-Shift-ArrowRight', 'Cmd-Shift-ArrowUp', 'Cmd-Shift-ArrowDown'].includes(key)
					|| (isWin() || isLinux()) && ['Alt-Shift-ArrowLeft', 'Alt-Shift-ArrowRight', 'Alt-Shift-ArrowUp', 'Alt-Shift-ArrowDown'].includes(key)
				)) {
				let selectionRanges = getSelectionRangesByPosition(
					this._pdfPages,
					annotation.position,
					{ applyFlow: false },
				);
				if (!selectionRanges.length) {
					consumeSelectedAnnotationKey();
					return;
				}
				selectionRanges = getReversedSelectionRanges(selectionRanges);
				if (
					isMac() && key === 'Cmd-Shift-ArrowLeft'
					|| (isWin() || isLinux()) && key === 'Alt-Shift-ArrowLeft'
				) {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'left');
				}
				else if (
					isMac() && key === 'Cmd-Shift-ArrowRight'
					|| (isWin() || isLinux()) && key === 'Alt-Shift-ArrowRight'
				) {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'right');
				}
				else if (
					isMac() && key === 'Cmd-Shift-ArrowUp'
					|| (isWin() || isLinux()) && key === 'Alt-Shift-ArrowUp'
				) {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'up');
				}
				else if (
					isMac() && key === 'Cmd-Shift-ArrowDown'
					|| (isWin() || isLinux()) && key === 'Cmd-Shift-ArrowDown'
				) {
					selectionRanges = getModifiedSelectionRanges(this._pdfPages, selectionRanges, 'down');
				}
				if (!(selectionRanges.length === 1
					&& selectionRanges[0].anchorOffset <= selectionRanges[0].headOffset)) {
					let annotation2 = this._getAnnotationFromSelectionRanges(selectionRanges, 'highlight');
					let { text, sortIndex, position } = annotation2;
					this._onUpdateAnnotations([{ id, text, sortIndex, position }]);
					this._onSetAnnotationPopup();
					this._scrollSelectionHeadIntoView(selectionRanges);
				}
				consumeSelectedAnnotationKey();
			}
			else if (
				['text', 'image', 'ink'].includes(type)
				&& (
					isMac() && ['Shift-ArrowLeft', 'Shift-ArrowRight', 'Shift-ArrowUp', 'Shift-ArrowDown'].includes(key)
					|| (isWin() || isLinux()) && ['Shift-ArrowLeft', 'Shift-ArrowRight', 'Shift-ArrowUp', 'Shift-ArrowDown'].includes(key)
				)
			) {
				if (type === 'ink') {
					let rect = getPositionBoundingRect(position);
					let r1 = rect.slice();
					let ratio = (rect[2] - rect[0]) / (rect[3] - rect[1]);
					let [, y] = rect;

					if (key === 'Shift-ArrowLeft') {
						rect[2] -= STEP;
						rect[1] += STEP / ratio;
						modified = true;
					}
					else if (key === 'Shift-ArrowRight') {
						rect[2] += STEP;
						rect[1] -= STEP / ratio;
						modified = true;
					}
					else if (key === 'Shift-ArrowDown') {
						modified = true;
						y -= STEP;
						rect[2] += STEP * ratio;
						rect[1] = y;
					}
					else if (key === 'Shift-ArrowUp') {
						y += STEP;
						rect[2] -= STEP * ratio;
						rect[1] = y;
						modified = true;
					}
					if (modified) {
						let r2 = rect;
						let mm = getTransformFromRects(r1, r2);
						position = applyTransformationMatrixToInkPosition(mm, annotation.position);
					}
				}
				else if (type === 'image') {
					if (!pageData) {
						consumeSelectedAnnotationKey();
						return;
					}
					let { viewBox } = pageData;
					let rect = position.rects[0].slice();

					let [, y, x] = rect;
					if (key === 'Shift-ArrowLeft') {
						x -= STEP;
						rect[2] = x < rect[0] + MIN_IMAGE_ANNOTATION_SIZE && rect[0] + MIN_IMAGE_ANNOTATION_SIZE || x;
						modified = true;
					}
					else if (key === 'Shift-ArrowRight') {
						x += STEP;
						rect[2] = x < viewBox[2] && x || viewBox[2];
						modified = true;
					}
					else if (key === 'Shift-ArrowDown') {
						y -= STEP;
						rect[1] = y > viewBox[1] && y || viewBox[1];
						modified = true;
					}
					else if (key === 'Shift-ArrowUp') {
						y += STEP;
						rect[1] = y > rect[3] - MIN_IMAGE_ANNOTATION_SIZE && rect[3] - MIN_IMAGE_ANNOTATION_SIZE || y;
						modified = true;
					}

					if (modified) {
						position = { ...position, rects: [rect] };
					}
				}
				else if (type === 'text') {
					let rect = position.rects[0].slice();
					const MIN_TEXT_ANNOTATION_WIDTH = 10;
					let dir;
					if (key === 'Shift-ArrowLeft') {
						let x = rect[2] - STEP;
						rect[2] = x < rect[0] + MIN_TEXT_ANNOTATION_WIDTH && rect[0] + MIN_TEXT_ANNOTATION_WIDTH || x;
						modified = true;
						dir = 'r';
					}
					else if (key === 'Shift-ArrowRight') {
						rect[2] += STEP;
						modified = true;
						dir = 'r';
					}
					else if (key === 'Shift-ArrowUp') {
						rect[2] -= STEP;
						rect[1] -= STEP;
						modified = true;
						dir = 'br';
					}
					else if (key === 'Shift-ArrowDown') {
						rect[2] += STEP;
						rect[1] += STEP;
						modified = true;
						dir = 'br';
					}

					if (modified) {
						let fontSize = 0;
						let r1 = annotation.position.rects[0];
						let m1 = getRotationTransform(r1, annotation.position.rotation);
						let ratio = (r1[2] - r1[0]) / (r1[3] - r1[1]);
						if (dir.length === 2) {
							rect = adjustRectHeightByRatio(rect, ratio, dir);
						}
						let r2 = rect;
						let m2 = getRotationTransform(r2, annotation.position.rotation);
						let mm = getScaleTransform(r1, r2, m1, m2, dir);
						let mmm = transform(m2, mm);
						mmm = inverseTransform(mmm);
						r2 = [
							...applyTransform(r2, m2),
							...applyTransform(r2.slice(2), m2)
						];
						rect = [
							...applyTransform(r2, mmm),
							...applyTransform(r2.slice(2), mmm)
						];
						let scale = calculateScale(annotation.position.rects[0], rect);
						if (dir.length !== 2) {
							scale = 1;
						}
						fontSize = annotation.position.fontSize * scale;
						fontSize = Math.round(fontSize * 2) / 2;

						position = { ...position, fontSize, rects: [rect] };
						position.rects = [rect];
						if (fontSize) {
							position.fontSize = fontSize;
						}

						if (dir.length !== 2) {
							position = this.adjustTextAnnotationPosition({
								...annotation,
								position
							});
						}
					}
				}
				if (modified) {
					let sortIndex = getSortIndex(this._pdfPages, position);
					this._onUpdateAnnotations([{ id, position, sortIndex }]);
					this._render();
					this._onSetAnnotationPopup();
				}
				consumeSelectedAnnotationKey();
			}
		}
		else if (
			code === 'Ctrl-Alt-Digit1'
			&& this._selectionRanges.length
			&& !this._selectionRanges[0].collapsed
			&& !this._readOnly
		) {
			let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
			annotation.sortIndex = getSortIndex(this._pdfPages, annotation.position);
			annotation.color = this._tools['highlight'].color;
			this._onAddAnnotation(annotation, true);
			this.navigateToPosition(annotation.position);
			this.clearSelection();
		}
		else if (
			code === 'Ctrl-Alt-Digit2'
			&& this._selectionRanges.length
			&& !this._selectionRanges[0].collapsed
			&& !this._readOnly
		) {
			let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'underline');
			annotation.sortIndex = getSortIndex(this._pdfPages, annotation.position);
			annotation.color = this._tools['underline'].color;
			this._onAddAnnotation(annotation, true);
			this.navigateToPosition(annotation.position);
			this.clearSelection();
		}
		else if (code === 'Ctrl-Alt-Digit3' && !this._readOnly) {

			// 1. Add to this annotation to last selected object, to have it after escape
			// 2. Errors when writing

			let pageIndex = this._iframeWindow.PDFViewerApplication.pdfViewer.currentPageNumber - 1;
			let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
			let viewBox = page.viewport.viewBox;
			let cx = (viewBox[0] + viewBox[2]) / 2;
			let cy = (viewBox[1] + viewBox[3]) / 2;
			let position = {
				pageIndex,
				rects: [[
					cx - PDF_NOTE_DIMENSIONS / 2,
					cy - PDF_NOTE_DIMENSIONS / 2,
					cx + PDF_NOTE_DIMENSIONS / 2,
					cy + PDF_NOTE_DIMENSIONS / 2
				]]
			};
			let annotation = this._onAddAnnotation({
				type: 'note',
				pageLabel: this._getPageLabel(pageIndex, true),
				sortIndex: getSortIndex(this._pdfPages, position),
				color: this._tools['note'].color,
				position
			});
			if (annotation) {
				this.navigateToPosition(position);
				this._onSelectAnnotations([annotation.id], event);
				this._openAnnotationPopup();
				this._focusedObject = {
					type: 'annotation',
					object: annotation,
					rect: annotation.position.rects[0],
					pageIndex: annotation.position.pageIndex
				};
				this._render();
			}
		}
		else if (code === 'Ctrl-Alt-Digit4' && !this._readOnly) {
			let pageIndex = this._iframeWindow.PDFViewerApplication.pdfViewer.currentPageNumber - 1;
			let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
			let viewBox = page.viewport.viewBox;
			let cx = (viewBox[0] + viewBox[2]) / 2;
			let cy = (viewBox[1] + viewBox[3]) / 2;
			let fontSize = this._tools['text'].size;
			let position = {
				pageIndex,
				fontSize,
				rotation: 0,
				rects: [[
					cx - fontSize / 2,
					cy - fontSize / 2,
					cx + fontSize / 2,
					cy + fontSize / 2
				]]
			};
			let annotation = this._onAddAnnotation({
				type: 'text',
				pageLabel: this._getPageLabel(pageIndex, true),
				sortIndex: getSortIndex(this._pdfPages, position),
				color: this._tools['text'].color,
				position
			});
			if (annotation) {
				this.navigateToPosition(position);
				this.setSelectedAnnotationIDs([annotation.id]);
				setTimeout(() => {
					this._focusTextAnnotation(annotation.id);
				}, 100);
			}
		}
		else if (code === 'Ctrl-Alt-Digit5' && !this._readOnly) {
			let pageIndex = this._iframeWindow.PDFViewerApplication.pdfViewer.currentPageNumber - 1;
			let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
			let viewBox = page.viewport.viewBox;
			let cx = (viewBox[0] + viewBox[2]) / 2;
			let cy = (viewBox[1] + viewBox[3]) / 2;
			let size = MIN_IMAGE_ANNOTATION_SIZE * 4;
			let position = {
				pageIndex,
				rects: [[
					cx - size / 2,
					cy - size / 2,
					cx + size / 2,
					cy + size / 2
				]]
			};
			let annotation = this._onAddAnnotation({
				type: 'image',
				pageLabel: this._getPageLabel(pageIndex, true),
				sortIndex: getSortIndex(this._pdfPages, position),
				color: this._tools['image'].color,
				position
			}, true);
			if (annotation) {
				this.navigateToPosition(position);
			}
		}

		if (key === 'Escape') {
			if (this.action
					|| this.pointerDownPosition
					|| this._selectionRanges.length
					|| this._nativeTextSelection?.hasSelection()) {
				event.preventDefault();
				this.action = null;
				this.pointerDownPosition = null;
				this._pointerDownTap = null;
				this.clearSelection();
				this._render();
				return;
			}
			else if (this._selectedAnnotationIDs.length) {
				event.preventDefault();
				this._onSelectAnnotations([], event);
				if (this._lastFocusedObject) {
					this._focusedObject = this._lastFocusedObject;
					this._render();
				}
				return;
			}
			else if (this._selectedOverlay) {
				this._selectedOverlay = null;
				this._onSetOverlayPopup(null);
				event.preventDefault();
				return;
			}
			else if (this._focusedObject) {
				event.preventDefault();
				this._clearFocus();
				return;
			}
		}

		if (key === 'Shift-Tab') {
			if (this._focusedObject) {
				this._clearFocus();
			}
			else {
				this._onTabOut(true);
			}
			event.preventDefault();
		}
		else if (key === 'Tab') {
			if (!this._focusedObject && this._isSelectionCollapsed() && !this._selectedAnnotationIDs.length) {
				if (!this._focusNext()) {
					this._onTabOut();
				}
			}
			else {
				// this._clearFocus();
				this._onTabOut();
			}
			event.preventDefault();
		}

		if (this._focusedObject && !this._selectedAnnotationIDs.length) {
			if (key === 'ArrowLeft') {
				this._focusNext('left');
				event.preventDefault();
				event.stopPropagation();
			}
			else if (key === 'ArrowRight') {
				this._focusNext('right');
				event.preventDefault();
				event.stopPropagation();
			}
			if (key === 'ArrowUp') {
				this._focusNext('top');
				event.preventDefault();
				event.stopPropagation();
			}
			if (key === 'ArrowDown') {
				this._focusNext('bottom');
				event.preventDefault();
				event.stopPropagation();
			}
			else if (['Enter', 'Space'].includes(key)) {
				if (this._focusedObject) {
					if (this._focusedObject.type === 'annotation') {
						this._onSelectAnnotations([this._focusedObject.object.id], event);
						this._openAnnotationPopup();
					}
					else if (this._focusedObject.type === 'overlay') {
						let overlay = this._focusedObject.object;
						if (['internal-link', 'citation', 'reference'].includes(overlay.type)) {
							this._openOverlayPopup(overlay);
						}
						else if (overlay.type === 'external-link') {
							this._onOpenLink(overlay.url);
						}
					}

					event.preventDefault();
					event.stopPropagation();
				}
			}
		}
		else if (this._selectedAnnotationIDs.length === 1) {
			let annotation = this._annotations.find(x => x.id === this._selectedAnnotationIDs[0]);
			if (['Enter'].includes(key)) {
				if (!this._annotationPopup) {
					this._openAnnotationPopup();
					event.preventDefault();
					event.stopPropagation();
				}
				if (annotation.type === 'text') {
					setTimeout(() => {
						this._focusTextAnnotation(annotation.id);
					}, 100);
				}
			}
		}
		// These keypresses scroll the content and should change focus for screen readers
		if (!event.shiftKey && ['PageUp', 'PageDown', 'Home', 'End'].includes(key)) {
			this._a11yShouldFocusVirtualCursorTarget = true;
		}

		this._onKeyDown(event);
	}

	_handleDragStart(event) {
		if (this._textAnnotationFocused()) {
			return;
		}
		if (!this.action || !['moveAndDrag', 'drag'].includes(this.action.type)) {
			event.preventDefault();
			return;
		}
		this._dragging = true;
		if (!this.action.multiple) {
			let annotation = this.action.annotation;
			let canvas = this._dragCanvas;
			if (annotation.type === 'text') {
				let ctx = canvas.getContext('2d');
				let pixelRatio = window.devicePixelRatio;
				canvas.width = 12 * pixelRatio;
				canvas.height = 12 * pixelRatio;
				canvas.style.width = 12 + 'px';
				canvas.style.height = 12 + 'px';
				// ctx.fillStyle = annotation.color;
				// ctx.transform(devicePixelRatio, 0, 0, devicePixelRatio, 0, 0);
				// ctx.beginPath();
				// let p = new Path2D('M1.4375 0.4375C1.15866 0.4375 0.9375 0.658658 0.9375 0.9375L0.9375 2.46875C0.9375 2.74759 1.15866 2.96875 1.4375 2.96875L1.9375 2.96875C2.21634 2.96875 2.4375 2.74759 2.4375 2.46875L2.4375 1.9375L4.96875 1.9375L4.96875 10.0312L4.46875 10.0312C4.18991 10.0313 3.9375 10.2524 3.9375 10.5312L3.9375 11.0312C3.9375 11.3101 4.18991 11.5625 4.46875 11.5625L5.96875 11.5625L7.5 11.5625C7.77884 11.5625 8 11.3101 8 11.0312L8 10.5312C8 10.2524 7.77884 10.0312 7.5 10.0312L7 10.0312L7 1.9375L9.5 1.9375L9.5 2.46875C9.5 2.74759 9.72116 2.96875 10 2.96875L10.5312 2.96875C10.8101 2.96875 11.0312 2.74759 11.0312 2.46875L11.0312 0.9375C11.0312 0.658658 10.8101 0.4375 10.5312 0.4375L10.0312 0.4375L5.96875 0.4375L1.9375 0.4375L1.4375 0.4375Z');
				// ctx.fill(p);
				event.dataTransfer.setDragImage(canvas, 12, 6);
			}
			else {
				let page = this.getPageByIndex(annotation.position.pageIndex);
				page.renderAnnotationOnCanvas(annotation, canvas);
				// When window.devicePixelRatio > 1, Chrome uses CSS pixels when positioning
				// image with setDragImage, while Safari/Firefox uses physical pixels. Weird.
				let pixelRatio = (isSafari || isFirefox || 1) ? window.devicePixelRatio : 1;
				let rect = getPositionBoundingRect(annotation.position);
				let width = rect[2] - rect[0];
				let scale = (canvas.width / pixelRatio) / width;
				event.dataTransfer.setDragImage(canvas, this.action.x * scale, (canvas.height / pixelRatio) - this.action.y * scale);
			}
		}

		if (this._selectionRanges.length <= 2) {
			this._onSetDataTransferAnnotations(event.dataTransfer, this.action.annotation);
		}
		else {
			// Only drag text when selection spans over more than 2 pages
			let fullText = getTextFromSelectionRanges(this._selectionRanges);
			event.dataTransfer.clearData();
			event.dataTransfer.setData('text/plain', fullText);
		}
	}

	_handleDragOver(event) {
		if (this._textAnnotationFocused()) {
			return;
		}
		event.preventDefault();
		event.dataTransfer.dropEffect = event.dataTransfer.effectAllowed === "copy" ? "copy" : "move";
	}

	_handleDragEnd(event) {
		this._dragging = false;
		this._releaseTouchTransform();
		if (event.dataTransfer.dropEffect === 'none') {
			this.action = null;
		}
		this.action = null;
		this.pointerDownPosition = null;
		this._pointerDownTriggered = false;
		this._pointerDownTap = null;
		this._render();
	}

	_handleDrop(event) {
		this._handlePointerUp(event);
	}

	_handleCopy(event) {
		if (this._textAnnotationFocused()) {
			return;
		}
		if (this._nativeTextSelection?.hasSelection()
				&& !this._nativeTextSelection.syncNow()) {
			return;
		}
		event.preventDefault();
		event.stopPropagation();
		if (!event.clipboardData) {
			return;
		}
		// Copying annotation
		if (this._selectedAnnotationIDs.length) {
			let annotation = this._annotations.find(x => x.id === this._selectedAnnotationIDs[0]);
			if (!annotation) {
				return;
			}
			this._onSetDataTransferAnnotations(event.clipboardData, annotation);
		}
		// Copying text
		else {
			if (this._selectionRanges.length <= 2) {
				let annotation = this._getAnnotationFromSelectionRanges(this._selectionRanges, 'highlight');
				if (!annotation) {
					return;
				}
				this._onSetDataTransferAnnotations(event.clipboardData, annotation, true);
			}
			else {
				// Only copy text when selection spans over more than 2 pages
				let fullText = getTextFromSelectionRanges(this._selectionRanges);
				event.clipboardData.setData('text/plain', fullText);
			}
		}
	}

	_handleInput(event) {
		let target = event.target;
		if (target.classList.contains('textAnnotation')) {
			let id = target.getAttribute('data-id');
			let comment = target.value;
			target.setAttribute('data-comment', comment);
			this._onUpdateAnnotations([{ id, comment }]);

		}
	}

	_handlePointerLeave() {
		this._readAloudJumpButton.hide();
		this._readAloudJumpButtonParagraph = null;
	}

	getDragMultiIcon() {
		let canvas = this._dragCanvas;

		let context = canvas.getContext('2d');

		canvas.width = 100;
		canvas.height = 20;

		context.fillStyle = '#333333';
		context.fillRect(0, 0, canvas.width, canvas.height);

		context.fillStyle = '#999999';
		context.font = 'bold 13px Arial';
		context.fillText('DRAGGING...', 5, 15);

		return canvas;
	}

	pointerEventToPosition(event) {
		let targets = this._iframeWindow.document.elementsFromPoint(event.clientX, event.clientY);
		let target = targets.find(t => t.closest('.page'));
		if (!target) {
			return null;
		}

		let div = target.closest('.page');
		if (!div) {
			return null;
		}

		let pageIndex = this._iframeWindow.PDFViewerApplication.pdfViewer._pages.findIndex(x => x.div === div);
		if (pageIndex < 0) {
			return null;
		}

		let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let rect = page.div.getBoundingClientRect();
		// TODO: Use getBoundingClientRect to get position without constants
		let x = event.clientX + page.div.scrollLeft - rect.left;
		let y = event.clientY + page.div.scrollTop - rect.top;
		let pp = { pageIndex, rects: [[x, y, x, y]] };
		return v2p(pp, page.viewport);
	}

	// Get position outside the current page
	pointerEventToAltPosition(event, pageIndex, action) {
		let page = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let rect = page.div.getBoundingClientRect();
		let x = event.clientX + page.div.scrollLeft - rect.left;
		let y = event.clientY + page.div.scrollTop - rect.top;
		let pageRect = page.pdfPage.view;

		if (action) {
			let tm = getRotationTransform(action.annotation.position.rects[0], action.annotation.position.rotation);
			[x, y] = this.getPdfPoint([x, y], pageIndex, tm);
		}
		else {
			[x, y] = page.viewport.convertToPdfPoint(x, y);
		}

		// Keep the position inside the page
		// x = x > pageRect[2] && pageRect[2] || x > pageRect[0] && x || pageRect[0];
		// y = y > pageRect[3] && pageRect[3] || y > pageRect[1] && y || pageRect[1];
		return { pageIndex, rects: [[x, y, x, y]] };
	}

	_textAnnotationFocused() {
		return !!this._getFocusedTextAnnotationNode();
	}

	_getFocusedTextAnnotationNode() {
		let node = this._iframeWindow?.document.activeElement;
		return node?.classList.contains('textAnnotation') ? node : null;
	}

	getFocusedTextAnnotationID() {
		return this._getFocusedTextAnnotationNode()?.getAttribute('data-id') ?? null;
	}

	_releaseTouchTransform() {
		let transform = this._touchTransform;
		this._touchTransform = null;
		if (transform?.target.hasPointerCapture(transform.pointerID)) {
			transform.target.releasePointerCapture(transform.pointerID);
		}
	}

	finishTextAnnotationEditing() {
		let node = this._getFocusedTextAnnotationNode();
		if (!node) {
			return false;
		}
		let empty = !node.value;
		node.blur();
		if (empty) {
			this._onSelectAnnotations([]);
			return true;
		}
		this._render();
		return true;
	}

	_focusTextAnnotation(id) {
		let node = this._iframeWindow.document.querySelector(`.textAnnotation[data-id="${id}"]`);
		if (!node || node.disabled) {
			return false;
		}
		node.classList.add('focusable');
		node.focus({ preventScroll: true });
		let offset = node.value.length;
		node.setSelectionRange(offset, offset);
		return this._iframeWindow.document.activeElement === node;
	}

	setScrollMode(mode) {
		this._setLayoutMode('scroll', mode);
	}

	setSpreadMode(mode) {
		this._setLayoutMode('spread', mode);
	}

	_setLayoutMode(type, mode) {
		let { pdfViewer: viewer, eventBus } = this._iframeWindow.PDFViewerApplication;
		let previousMode = viewer[`${type}Mode`];
		let { container } = viewer;
		let page = this._options.platform === 'android'
			? viewer.getPageView(viewer.currentPageNumber - 1)
			: null;
		let point;
		if (page?.pdfPage) {
			let { div } = page;
			point = page.getPagePoint(
				container.scrollLeft - div.offsetLeft - div.clientLeft,
				container.scrollTop - div.offsetTop - div.clientTop
			);
		}
		eventBus.dispatch(`switch${type}mode`, { mode });
		if (!point || viewer[`${type}Mode`] === previousMode) {
			return;
		}
		// Re-fitting may change the scale and current page. Keep the original
		// page's document position, leaving fitted axes to PDF.js.
		let [left, top] = page.viewport.convertToViewportPoint(...point);
		let { div } = page;
		if (div.clientWidth > container.clientWidth) {
			container.scrollLeft = div.offsetLeft + div.clientLeft
				+ Math.max(0, Math.min(left, div.clientWidth - container.clientWidth));
		}
		if (div.clientHeight > container.clientHeight) {
			container.scrollTop = div.offsetTop + div.clientTop
				+ Math.max(0, Math.min(top, div.clientHeight - container.clientHeight));
		}
	}

	setSidebarView(sidebarView) {
		this._sidebarView = sidebarView;
		this._updateOutlineData();
	}

	_updateOutlineData() {
		this._documentData.setOutlineActive(
			this._primary && (
				this._mobile
				|| this._sidebarOpen && this._sidebarView === 'outline'
			)
		);
	}

	setOutline(outline) {
		this._outline = outline;
	}

	async _getPositionFromDestination(dest) {
		const pdfDocument = this._iframeWindow.PDFViewerApplication.pdfDocument;
		if (!pdfDocument || !dest) {
			throw new Error("No PDF document available or invalid destination provided.");
		}

		let destArray;

		// If the destination is a string, it's a named destination.
		// We'll need to resolve it to get the actual destination array.
		if (typeof dest === 'string') {
			destArray = await pdfDocument.getDestination(dest);
			if (!destArray) {
				throw new Error(`Unable to resolve named destination: "${dest}"`);
			}
		} else {
			destArray = dest;
		}

		const ref = destArray[0];
		let pageIndex;
		if (ref && typeof ref === 'object') {
			pageIndex = await pdfDocument.getPageIndex(ref);
		}
		else if (Number.isInteger(ref)) {
			pageIndex = ref;
			if (pageIndex < 0 || pageIndex > pdfDocument.numPages - 1) {
				throw new Error(`"${pageIndex}" is not a valid page index.`);
			}
		}
		else {
			throw new Error(`Invalid destination: "${dest}"`);
		}
		const pageNumber = pageIndex + 1;

		let x = 0, y = 0;
		const { rotate, view } = await pdfDocument.getPage(pageNumber);
		const width = view[2] - view[0];
		const height = view[3] - view[1];
		const changeOrientation = rotate % 180 !== 0;
		const pageHeight = changeOrientation ? width : height;

		switch (destArray[1].name) {
			case "XYZ":
				x = destArray[2] !== null ? destArray[2] : 0;
				y = destArray[3] !== null ? destArray[3] : pageHeight;
				break;
			case "Fit":
			case "FitB":
				y = pageHeight;
				break;
			case "FitH":
			case "FitBH":
				y = destArray[2] !== null ? destArray[2] : pageHeight;
				break;
			case "FitV":
			case "FitBV":
				x = destArray[2] !== null ? destArray[2] : 0;
				y = pageHeight;
				break;
			case "FitR":
				x = destArray[2] !== null ? destArray[2] : 0;
				y = destArray[5] !== null ? destArray[5] : pageHeight;
				break;
			default:
				console.error(`"${destArray[1].name}" is not a valid destination type.`);
				return;
		}

		x = Math.max(view[0], x);
		x = Math.min(view[2], x);

		y = Math.max(view[1], y);
		y = Math.min(view[3], y);

		return {
			pageIndex: pageNumber - 1,
			rects: [[x, y, x, y]],
		};
	}

	adjustTextAnnotationPosition(annotation, options) {
		let { pageIndex } = annotation.position;
		let originalPage = this._iframeWindow.PDFViewerApplication.pdfViewer._pages[pageIndex];
		let { viewBox } = originalPage.viewport;
		return adjustTextAnnotationPosition(annotation, viewBox, {
			...options,
			document: this._iframeWindow.document,
			scale: originalPage.viewport.scale,
		});
	}
}

export default PDFView;
