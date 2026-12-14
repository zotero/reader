export function getBoundingRect(rects: DOMRectReadOnly[]) {
	let left = Math.min(...rects.map(rect => rect.left));
	let top = Math.min(...rects.map(rect => rect.top));
	let right = Math.max(...rects.map(rect => rect.right));
	let bottom = Math.max(...rects.map(rect => rect.bottom));
	return new DOMRect(
		left,
		top,
		right - left,
		bottom - top
	);
}

export function rectContainsPoint(rect: DOMRectReadOnly, x: number, y: number) {
	return x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
}

export function rectContainsRect(rect1: DOMRectReadOnly, rect2: DOMRectReadOnly) {
	return (
		rect2.left >= rect1.left
		&& rect2.right <= rect1.right
		&& rect2.top >= rect1.top
		&& rect2.bottom <= rect1.bottom
	);
}

export function rectsIntersect(rect1: DOMRectReadOnly, rect2: DOMRectReadOnly) {
	return rect1.left < rect2.right && rect1.right > rect2.left && rect1.top < rect2.bottom && rect1.bottom > rect2.top;
}

export function rectsEqual(rect1: DOMRectReadOnly, rect2: DOMRectReadOnly) {
	return rect1.left === rect2.left && rect1.top === rect2.top && rect1.right === rect2.right && rect1.bottom === rect2.bottom;
}

/**
 * Check whether client rects of elements inside a CSS `zoom`ed subtree are
 * reported in their own unzoomed units, as older WebKit does. Engines that
 * follow the standardized behavior (Chromium, Firefox, newer WebKit) report
 * them in rendered units, like any other client rect.
 */
export function isZoomExcludedFromClientRects(doc: Document): boolean {
	let container = doc.createElement('div');
	container.style.cssText = 'position: absolute; top: 0; left: 0; visibility: hidden; pointer-events: none;';
	let zoomed = doc.createElement('div');
	zoomed.style.cssText = 'zoom: 2; width: 100px; height: 1px;';
	container.append(zoomed);
	doc.body.append(container);
	try {
		// The container itself isn't zoomed, so its rect always reflects
		// whether zoom is supported at all
		let zoomApplied = container.getBoundingClientRect().width > 150;
		return zoomApplied && zoomed.getBoundingClientRect().width < 150;
	}
	finally {
		container.remove();
	}
}

const clientRectScales = new WeakMap<Window, number>();

/**
 * Set the factor by which client rects in the window's document are smaller
 * than their rendered size.
 *
 * Older WebKit reports client rects of elements inside a CSS `zoom`ed subtree
 * in unzoomed units (see isZoomExcludedFromClientRects()), but the root isn't
 * zoomed, so scroll offsets and the viewport size remain in rendered units. Page rects are kept in client rect units
 * (the annotation overlay is scaled to compensate), so anything rendered needs
 * to be divided by this factor before being combined with them.
 */
export function setClientRectScale(win: Window, scale: number) {
	clientRectScales.set(win, scale);
}

export function getClientRectScale(win: Window) {
	return clientRectScales.get(win) ?? 1;
}

/**
 * Get the window's scroll offset in client rect units
 */
export function getScrollCoords(win: Window): { scrollX: number; scrollY: number } {
	let scale = getClientRectScale(win);
	return {
		scrollX: win.scrollX / scale,
		scrollY: win.scrollY / scale,
	};
}

/**
 * Get the visible part of the document as a page rect
 */
export function getViewportPageRect(win: Window): DOMRect {
	let scale = getClientRectScale(win);
	let { scrollX, scrollY } = getScrollCoords(win);
	return DOMRect.fromRect({
		x: scrollX,
		y: scrollY,
		width: win.innerWidth / scale,
		height: win.innerHeight / scale,
	});
}

export function isPageRectVisible(rect: DOMRectReadOnly, win: Window, margin = 50) {
	if (isErrorRect(rect)) {
		return false;
	}
	return rectsIntersect(
		rect,
		expandRect(getViewportPageRect(win), margin)
	);
}

export function isPageRectFullyVisible(rect: DOMRectReadOnly, win: Window) {
	if (isErrorRect(rect)) {
		return false;
	}
	return rectContainsRect(
		getViewportPageRect(win),
		rect,
	);
}

export function pageRectToClientRect(pageRect: DOMRectReadOnly, win: Window) {
	let { scrollX, scrollY } = getScrollCoords(win);
	return new DOMRect(
		pageRect.left - scrollX,
		pageRect.top - scrollY,
		pageRect.right - pageRect.left,
		pageRect.bottom - pageRect.top
	);
}

export function expandRect(rect: DOMRectReadOnly, marginInline: number, marginBlock: number = marginInline): DOMRect {
	return DOMRect.fromRect({
		x: rect.left - marginInline,
		y: rect.top - marginBlock,
		width: rect.width + marginInline * 2,
		height: rect.height + marginBlock * 2,
	});
}

export function isErrorRect(rect: DOMRectReadOnly) {
	return rect.x === 0 && rect.y === 0 && rect.width === 0 && rect.height === 0;
}
