const NEAREST_MARGIN = 10;
const VERTICAL_PADDING = 5;

export function getScrollTarget({
	rect,
	scrollLeft,
	scrollTop,
	clientWidth,
	clientHeight,
	block = 'center',
	inline,
	ifNeeded,
	visibilityMargin = 0,
}) {
	let x = rect[0];
	let y = rect[1];
	let top;
	let left;
	let inlineNearest = inline === 'nearest';
	// A negative margin insets the area the target has to stay within
	let inset = Math.max(0, -visibilityMargin);
	let followIfNeeded = inlineNearest && ifNeeded;
	let fits = rect[3] - y <= clientHeight - 2 * inset;
	let verticallyVisible = followIfNeeded && (fits
		? y >= scrollTop + inset && rect[3] <= scrollTop + clientHeight - inset
		// A target too tall for the area only needs to start at the top of it
		: y >= scrollTop && y <= scrollTop + inset);

	if (verticallyVisible) {
		// Preserve the vertical position independently of horizontal visibility.
	}
	else if (followIfNeeded && !fits) {
		top = y - inset;
	}
	else if (followIfNeeded) {
		top = (y + rect[3] - clientHeight) / 2;
	}
	else if (block === 'start') {
		top = y;
	}
	else if (block === 'nearest') {
		if (y < scrollTop + NEAREST_MARGIN) {
			top = y - NEAREST_MARGIN;
		}
		else if (y > scrollTop + clientHeight - NEAREST_MARGIN) {
			top = y - clientHeight + NEAREST_MARGIN;
		}
	}
	else {
		top = y - (clientHeight / 2) - VERTICAL_PADDING;
	}

	if (inlineNearest) {
		let right = rect[2];
		let viewportRight = scrollLeft + clientWidth;
		let targetWidth = right - x;
		if (targetWidth <= clientWidth) {
			let inlineMargin = Math.min(
				NEAREST_MARGIN,
				Math.max(0, (clientWidth - targetWidth) / 2)
			);
			if (x < scrollLeft) {
				left = x - inlineMargin;
			}
			else if (right > viewportRight) {
				left = right - clientWidth + inlineMargin;
			}
		}
		else if (x > scrollLeft) {
			left = x;
		}
		else if (right < viewportRight) {
			left = right - clientWidth;
		}
	}
	else if (block === 'nearest') {
		if (x < scrollLeft + NEAREST_MARGIN) {
			left = x - NEAREST_MARGIN;
		}
		else if (x > scrollLeft + clientWidth - NEAREST_MARGIN) {
			left = x - clientWidth + NEAREST_MARGIN;
		}
	}
	else {
		left = x - (clientWidth / 2);
	}

	return { left, top };
}

export function getPageScrollTarget({ rect, pageRect, scrollLeft, clientWidth, clientHeight, horizontal }) {
	// Keep the beginning visible when the annotation itself cannot fit.
	let left = rect[2] - rect[0] > clientWidth ? rect[0] : (rect[0] + rect[2] - clientWidth) / 2;
	let top = rect[3] - rect[1] > clientHeight ? rect[1] : (rect[1] + rect[3] - clientHeight) / 2;
	left = Math.max(pageRect[0], Math.min(left, pageRect[2] - clientWidth));
	top = Math.max(pageRect[1], Math.min(top, pageRect[3] - clientHeight));
	// Match PDF.js: keep fully visible pages in place outside horizontal mode.
	if (!horizontal && pageRect[0] >= scrollLeft && pageRect[2] <= scrollLeft + clientWidth) {
		left = undefined;
	}
	return { left, top };
}
