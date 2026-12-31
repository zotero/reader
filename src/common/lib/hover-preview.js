import { isMac } from './utilities';

/**
 * When hovering over a citation, reference, internal link or footnote opens its preview popup:
 *
 * - 'always'
 * - 'modifier' -- only while Ctrl (Cmd on macOS) is held
 * - 'never'
 *
 * Opening a preview from the keyboard isn't affected.
 *
 * @param {string|undefined} mode
 * @param {PointerEvent|KeyboardEvent} event
 * @returns {boolean}
 */
export function shouldShowHoverPreview(mode, event) {
	switch (mode) {
		case 'never':
			return false;
		case 'modifier':
			return isMac() ? event.metaKey : event.ctrlKey;
		default:
			return true;
	}
}

/**
 * Whether a keydown should open the preview of the link that the pointer is already resting on
 *
 * @param {string|undefined} mode
 * @param {KeyboardEvent} event
 * @returns {boolean}
 */
export function isHoverPreviewKeyPress(mode, event) {
	return mode === 'modifier'
		&& !event.repeat
		&& event.key === (isMac() ? 'Meta' : 'Control');
}
