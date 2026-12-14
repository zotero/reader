function intersects(a, b) {
	return a.position.rects.some(r => b.position.rects.some(s => (
		r[0] <= s[2] && r[2] >= s[0] && r[1] <= s[3] && r[3] >= s[1]
	)));
}

// Always compose from raw sources. PDF annotations, page text and the scan
// can finish in any order. The bibliography records suppress self-previews
// but are never themselves selectable.
export function composeLegacyLinks(page, record) {
	let links = page.overlays.slice();
	let records = [];
	if (record?.charCount === page.chars.length) {
		for (let overlay of record.overlays) {
			if (overlay.type === 'internal-link') {
				if (!links.some(link => intersects(link, overlay))) {
					links.push(overlay);
				}
			}
			else {
				records.push(overlay);
			}
		}
	}
	for (let parsed of page.parsedLinks || []) {
		if (!links.some(link => intersects(link, parsed))) {
			links.push(parsed);
		}
	}
	return records.concat(links.filter((link) => {
		if (link.type !== 'internal-link') {
			return true;
		}
		return !records.some(record => intersects(record, link)
			&& record.references.some(ref => ref.position.pageIndex === link.destinationPosition.pageIndex));
	}));
}
