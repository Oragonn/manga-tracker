// web/static/js/dashboard.js

// Chapter/source URLs come from tracked external sources (MangaDex, Kagane,
// etc.), not from the user -- only allow plain http(s) links through to
// window.open()/href before opening/rendering them, so a malicious tracked
// source can't hand back a javascript: URI or similar.
function isSafeUrl(url) {
	return typeof url === 'string' && /^https?:\/\//i.test(url);
}

// navigator.clipboard requires a secure context; execCommand is the fallback
// for anything else (e.g. plain-http LAN access).
async function copyTextToClipboard(text) {
	if (navigator.clipboard && navigator.clipboard.writeText) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch (err) {
			console.log('Clipboard API failed, trying fallback:', err);
		}
	}
	try {
		const textArea = document.createElement('textarea');
		textArea.value = text;
		textArea.style.position = 'fixed';
		textArea.style.left = '-999999px';
		textArea.style.top = '-999999px';
		document.body.appendChild(textArea);
		textArea.focus();
		textArea.select();
		const successful = document.execCommand('copy');
		document.body.removeChild(textArea);
		return successful;
	} catch (err) {
		console.error('Fallback copy failed:', err);
		return false;
	}
}

// Dropdown/panel menus close on any outside click. But selecting text to copy
// (e.g. a chapter title) often starts with mousedown inside the menu and ends
// with the mouseup/click outside it once the drag crosses the menu's edge --
// that's a selection, not a request to dismiss. Track where the press
// started so "outside click" handlers can tell the two apart.
let lastMouseDownTarget = null;
document.addEventListener('mousedown', (e) => { lastMouseDownTarget = e.target; }, true);
function menuClickStartedInside(menu) {
	return !!(menu && lastMouseDownTarget && menu.contains(lastMouseDownTarget));
}

// Modal backdrops close on a click that lands exactly on the dimmed overlay
// (not its content), so the same selection-drag problem shows up there too:
// a press that starts on modal content and releases on the backdrop still
// has e.target === the overlay. Require the press to have started on the
// backdrop as well.
function mousedownStartedOnBackdrop(e) {
	return lastMouseDownTarget === e.currentTarget;
}

let loadGenres;
let loadCustomTagsFilterSection;
let loadMobileCustomTagsFilterSection;

// ─── Constants ───────────────────────────────────────────────
const SORT_ICONS = {
asc: `
<path d="M11 16H17"/>
<path d="M11 20H19"/>
<path d="M11 12H15"/>
<path d="M4 8L7 5L10 8"/>
<path d="M7 20L7 6"/>
`,
desc: `
<path d="M11 9H17"/>
<path d="M11 5H19"/>
<path d="M11 13H15"/>
<path d="M10 17L7 20L4 17"/>
<path d="M7 5V19"/>
`
};

// ─── Volume-aware sorting helpers ─────────────────────────────
function getVolumeKey(vol) {
	if (vol == null || vol === '') return [0, 0];
	vol = String(vol).trim();
	const num = Number(vol);
	if (!isNaN(num)) {
		return [1, num];
	}
	return [2, vol];
}
// Chapter number the "Search Ch." button googles after `current`: the next
// whole number, not the next tracked chapter (a gap - ch.9 not tracked yet,
// ch.10 is - should still search 9) and not current + 1 (7.01 -> 8, not
// 8.01). -1/null means not started.
function searchChapterAfter(current) {
	if (current == null || current < 0) return 1;
	return Math.floor(current) + 1;
}
function compareChapters(a, b) {
	const volA = getVolumeKey(a.volume);
	const volB = getVolumeKey(b.volume);
	if (volA[0] !== volB[0]) return volA[0] - volB[0];
	if (volA[0] === 1) {
		if (volA[1] !== volB[1]) return volA[1] - volB[1];
	} else {
		if (volA[1] !== volB[1]) return volA[1].localeCompare(volB[1]);
	}
	return a.chapter_number - b.chapter_number;
}

// ─── In-Memory State (no URL params) ───────────────────────────
const state = {
	page: 1,
	status: 'reading',
	sort: 'unread_first',
	dir: 'asc',
	type: [], // values; a leading '-' excludes ('-manhua'), see setupIncludeExcludeSelect
	genre: [],
	rating: [
		{ name: 'mature', mode: 'exclude' },
		{ name: 'explicit', mode: 'exclude' }
	],
	pubStatus: [], // same format as type
	readableOn: [], // same format as type
	customTags: [], // custom_tags.id list, simple include-only (no exclude mode)
	allSeries: [], // Store fetched series
	hasLoadedOnce: false, // Track if initial load completed
	lastPage: undefined // Track page changes for scroll behavior
};

// True while a loadPage() request is in flight. loadPageSeq numbers each
// call: a filter change made mid-load starts a new request, and only the
// newest one's response is ever rendered (an older one arriving later is
// dropped), so the grid always matches the current filters.
let isLoadingPage = false;
let loadPageSeq = 0;

// Saved filter/sort "bookmarks" (the dropdown left of the status filter).
// bookmarksCache mirrors /api/filter-bookmarks; state.activeBookmarkId
// tracks which one is currently applied (used for the checkmark in the
// list and to decide whether "Save" overwrites it or prompts for a new one).
let bookmarksCache = [];
state.activeBookmarkId = null;
// Save for Later scratch list - mirrors /api/later, refetched each time the
// modal opens since it's cheap and rarely more than a handful of items.
let laterItemsCache = [];
// Staged renames in the Manage Views modal ({id: newName}) - not sent to
// the server until the modal's Close/Save button is clicked, matching the
// rest of the app's "stage locally, one button commits" pattern (e.g.
// Series Settings) instead of saving on every blur.
let pendingBookmarkRenames = {};

// Track default excluded ratings to hide from count
const DEFAULT_EXCLUDED_RATINGS = ['mature', 'explicit'];

// Ratings reset to this (Mature/Explicit excluded), not to an empty filter
function getDefaultRatingState() {
	return DEFAULT_EXCLUDED_RATINGS.map(name => ({ name, mode: 'exclude' }));
}

// ─── Confirmations ────────────────────────────────────────────────
// The app never uses the browser's native confirm()/alert(): confirmations
// go through showConfirmDialog() (notifications.js) and notices through
// showNotification(). These are the confirmations that appear in more than
// one place (the desktop and mobile versions of the same action), so their
// wording stays identical.
const confirmRemoveSource = () => showConfirmDialog({
	title: 'Remove this source?',
	message: "Chapters from this source will remain but won't be updated.",
	confirmText: 'Remove',
	danger: true
});

const confirmDiscardChanges = (message = 'You have unsaved source changes.') => showConfirmDialog({
	title: 'Discard changes?',
	message,
	confirmText: 'Discard',
	cancelText: 'Keep editing',
	danger: true
});

const confirmDeleteSeries = title => showConfirmDialog({
	title: `Delete "${title}"?`,
	message: 'This action cannot be undone.',
	confirmText: 'Delete',
	danger: true
});

// Shared by the desktop and mobile Tags dropdowns. Mature/Explicit start
// hidden by default (a safety default, not a filter the user picked), so
// they're never counted here regardless of mode -- only genres, custom
// tags, and any rating the user has actively touched away from that
// baseline count toward the badge.
function formatTagsTriggerText(genreCount, ratingList, customTagCount) {
	const activeRatingCount = ratingList.filter(r =>
		!(DEFAULT_EXCLUDED_RATINGS.includes(r.name) && r.mode === 'exclude')
	).length;
	const totalCount = genreCount + activeRatingCount + customTagCount;

	return totalCount === 0 ? 'Tags' : `${totalCount} Selected`;
}

// Every source's tags get merged into genres, so the Tags list can run into
// the thousands -- both dropdowns get a search box that filters it. Only each
// label's display is toggled, so checkbox state and the 3-state click
// handlers are untouched. Returns a function that re-applies the current
// query (needed after the list is rebuilt).
function setupTagSearch(searchInput, listSection) {
	const applySearch = () => {
		const query = searchInput.value.trim().toLowerCase();
		listSection.querySelectorAll('label').forEach(label => {
			label.style.display = !query || label.textContent.toLowerCase().includes(query) ? '' : 'none';
		});
	};
	searchInput.addEventListener('input', applySearch);
	return applySearch;
}

// ─── Filter Bookmarks (saved views) ───────────────────────────────
// A bookmark is a named snapshot of every filter/sort dimension at once.
// Applying one overwrites state.* wholesale and resyncs every control that
// reflects it (desktop status/sort/checkboxes + the mobile drawer's
// duplicates, mirroring exactly what resetMobileFilters() already does for
// the hardcoded defaults, just generalized to arbitrary saved values).

const STATUS_LABELS_FOR_BOOKMARKS = {
	all: 'All Statuses', reading: 'Reading', plan_to_read: 'Plan to Read',
	on_hold: 'On Hold', dropped: 'Dropped', completed: 'Completed'
};
const SORT_LABELS_FOR_BOOKMARKS = {
	unread_first: 'Unread First', title: 'Title (A→Z)', latest_release: 'Chapter Released',
	last_added: 'Last Added', total_chapters: 'Total Chapters', available_chapters: 'Available Chapters'
};
const TYPE_LABELS_FOR_BOOKMARKS = { manga: 'Manga', manhwa: 'Manhwa', manhua: 'Manhua', other: 'Other' };
const PUB_STATUS_LABELS_FOR_BOOKMARKS = {
	reading: 'Reading', completed: 'Completed', on_hold: 'On Hold', dropped: 'Dropped', plan_to_read: 'Plan to Read'
};
const READABLE_ON_LABELS_FOR_BOOKMARKS = { mangadex: 'MangaDex', kagane: 'Kagane', atsu: 'Atsumaru', asura: 'AsuraScans', hive: 'HiveToons', flame: 'Flame Comics', thunder: 'Thunderscans', comix: 'Comix' };

function captureCurrentFilterState() {
	return {
		status: state.status,
		sort: state.sort,
		dir: state.dir,
		type: [...state.type],
		genre: state.genre.map(g => ({ ...g })),
		rating: state.rating.map(r => ({ ...r })),
		pubStatus: [...state.pubStatus],
		readableOn: [...state.readableOn],
		customTags: [...state.customTags]
	};
}

function normalizeFilterStateForCompare(fs) {
	return JSON.stringify({
		status: fs.status, sort: fs.sort, dir: fs.dir,
		type: [...(fs.type || [])].sort(),
		genre: [...(fs.genre || [])].map(g => ({ name: g.name, mode: g.mode })).sort((a, b) => a.name.localeCompare(b.name)),
		rating: [...(fs.rating || [])].map(r => ({ name: r.name, mode: r.mode })).sort((a, b) => a.name.localeCompare(b.name)),
		pubStatus: [...(fs.pubStatus || [])].sort(),
		readableOn: [...(fs.readableOn || [])].sort(),
		customTags: [...(fs.customTags || [])].sort((a, b) => a - b)
	});
}

function filterStatesEqual(a, b) {
	return normalizeFilterStateForCompare(a) === normalizeFilterStateForCompare(b);
}

function applyFilterBookmarkState(fs) {
	state.status = fs.status || 'reading';
	state.sort = fs.sort || 'unread_first';
	state.dir = fs.dir || 'asc';
	state.type = Array.isArray(fs.type) ? [...fs.type] : [];
	state.genre = Array.isArray(fs.genre) ? fs.genre.map(g => ({ ...g })) : [];
	state.rating = Array.isArray(fs.rating) ? fs.rating.map(r => ({ ...r })) : [];
	state.pubStatus = Array.isArray(fs.pubStatus) ? [...fs.pubStatus] : [];
	state.readableOn = Array.isArray(fs.readableOn) ? [...fs.readableOn] : [];
	state.customTags = Array.isArray(fs.customTags) ? [...fs.customTags] : [];
	state.tagsMode = 'include';
	state.page = 1;

	// Tags-mode toggle (desktop + mobile) resets to Include - the applied
	// genre/rating filters are self-describing via their own per-entry
	// mode either way, same as the plain Reset flow.
	[document.getElementById('btn-tags-mode'), document.getElementById('mobile-btn-tags-mode')].forEach(btn => {
		if (!btn) return;
		btn.dataset.mode = 'include';
		const icon = btn.querySelector('svg');
		const text = btn.querySelector('span');
		if (icon) icon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
		if (text) text.textContent = 'Include Mode';
	});

	// Clear every checkbox (desktop + mobile), then set only what this
	// bookmark specifies.
	document.querySelectorAll(`
		#filter-type-container input[type="checkbox"],
		#filter-genre-container input[type="checkbox"],
		#filter-genre-container .rating-checkbox,
		#filter-pub-status-container input[type="checkbox"],
		#filter-readable-on-container input[type="checkbox"],
		#mobile-filter-type-container input[type="checkbox"],
		#mobile-filter-genre-container input[type="checkbox"],
		#mobile-filter-genre-container .rating-checkbox,
		#mobile-filter-pub-status-container input[type="checkbox"],
		#mobile-filter-readable-on-container input[type="checkbox"]
	`).forEach(cb => { cb.checked = false; });
	document.querySelectorAll(`
		#filter-genre-container .genre-list-section input[type="checkbox"],
		#mobile-filter-genre-container .genre-list-section input[type="checkbox"],
		#filter-genre-container .rating-checkbox,
		#mobile-filter-genre-container .rating-checkbox
	`).forEach(cb => { delete cb.dataset.mode; });

	syncIncludeExcludeCheckboxes();
	state.genre.forEach(g => {
		document.querySelectorAll(`#filter-genre-container .genre-list-section input[value="${g.name}"], #mobile-filter-genre-container .genre-list-section input[value="${g.name}"]`)
			.forEach(cb => { cb.dataset.mode = g.mode; });
	});
	state.rating.forEach(r => {
		document.querySelectorAll(`#filter-genre-container .rating-checkbox[value="${r.name}"], #mobile-filter-genre-container .rating-checkbox[value="${r.name}"]`)
			.forEach(cb => { cb.dataset.mode = r.mode; });
	});
	state.customTags.forEach(tagId => {
		document.querySelectorAll(`#filter-genre-container .custom-tags-section input[value="${tagId}"], #mobile-filter-genre-container .custom-tags-section input[value="${tagId}"]`)
			.forEach(cb => { cb.checked = true; });
	});

	const setText = (id, text) => { const el = document.getElementById(id); if (el) el.textContent = text; };
	setText('filter-status-trigger', STATUS_LABELS_FOR_BOOKMARKS[state.status] || state.status);
	setText('sort-order-trigger', SORT_LABELS_FOR_BOOKMARKS[state.sort] || state.sort);
	document.querySelectorAll('.single-select-menu .option-item').forEach(opt => {
		opt.classList.remove('selected');
		if ((opt.dataset.value === state.status && opt.closest('#filter-status-container')) ||
			(opt.dataset.value === state.sort && opt.closest('#sort-order-container'))) {
			opt.classList.add('selected');
		}
	});

	const typeTrigger = document.getElementById('filter-type-trigger');
	const mobileTypeTrigger = document.getElementById('mobile-filter-type-trigger');
	if (typeTrigger) updateTriggerText(typeTrigger, state.type, TYPE_LABELS_FOR_BOOKMARKS, 'Content Type');
	if (mobileTypeTrigger) updateTriggerText(mobileTypeTrigger, state.type, TYPE_LABELS_FOR_BOOKMARKS, 'Content Type');

	const pubTrigger = document.getElementById('filter-pub-status-trigger');
	const mobilePubTrigger = document.getElementById('mobile-filter-pub-status-trigger');
	if (pubTrigger) updateTriggerText(pubTrigger, state.pubStatus, PUB_STATUS_LABELS_FOR_BOOKMARKS, 'Publication Status');
	if (mobilePubTrigger) updateTriggerText(mobilePubTrigger, state.pubStatus, PUB_STATUS_LABELS_FOR_BOOKMARKS, 'Publication Status');

	const readableTrigger = document.getElementById('filter-readable-on-trigger');
	const mobileReadableTrigger = document.getElementById('mobile-filter-readable-on-trigger');
	if (readableTrigger) updateTriggerText(readableTrigger, state.readableOn, READABLE_ON_LABELS_FOR_BOOKMARKS, 'Readable On');
	if (mobileReadableTrigger) updateTriggerText(mobileReadableTrigger, state.readableOn, READABLE_ON_LABELS_FOR_BOOKMARKS, 'Readable On');

	const tagsText = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
	setText('filter-genre-trigger', tagsText);
	setText('mobile-filter-genre-trigger', tagsText);

	const sortIcon = document.getElementById('sort-direction-icon');
	if (sortIcon) sortIcon.innerHTML = SORT_ICONS[state.dir];
	const mobileSortIcon = document.querySelector('#mobile-sort-direction svg');
	if (mobileSortIcon) mobileSortIcon.innerHTML = SORT_ICONS[state.dir];
	const mobileSortLabel = document.getElementById('mobile-sort-direction-label');
	if (mobileSortLabel) mobileSortLabel.textContent = state.dir === 'asc' ? 'Ascending' : 'Descending';

	document.querySelectorAll('.multi-select-menu, .single-select-menu').forEach(menu => {
		menu.classList.add('hidden');
	});
}

async function fetchFilterBookmarks() {
	try {
		const res = await fetch('/api/filter-bookmarks');
		if (!res.ok) return;
		const data = await res.json();
		bookmarksCache = data.bookmarks || [];
	} catch (e) {
		console.error('Failed to load filter bookmarks:', e);
	}
}

function updateBookmarkTriggerText(name) {
	['filter-bookmark-trigger-text', 'mobile-filter-bookmark-trigger-text'].forEach(id => {
		const el = document.getElementById(id);
		if (el) el.textContent = name;
	});
}

function closeBookmarkMenus() {
	document.getElementById('filter-bookmark-menu')?.classList.add('hidden');
	document.getElementById('mobile-filter-bookmark-menu')?.classList.add('hidden');
	document.getElementById('bookmark-new-view-form')?.classList.add('hidden');
	document.getElementById('mobile-bookmark-new-view-form')?.classList.add('hidden');
}

function renderBookmarkList() {
	[['bookmark-list', 'bookmark-search-input'], ['mobile-bookmark-list', 'mobile-bookmark-search-input']].forEach(([listId, searchId]) => {
		const el = document.getElementById(listId);
		if (!el) return;
		const q = (document.getElementById(searchId)?.value || '').trim().toLowerCase();
		const filtered = bookmarksCache.filter(b => b.name.toLowerCase().includes(q));
		el.innerHTML = filtered.length === 0
			? '<p class="bookmark-empty">No views match.</p>'
			: filtered.map(b => `
				<div class="bookmark-item ${b.id === state.activeBookmarkId ? 'active' : ''}" data-bookmark-id="${b.id}">
					<span class="bookmark-item-name">${escapeHtml(b.name)}</span>
					<svg class="bookmark-item-check" xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3">
						<polyline points="20 6 9 17 4 12"/>
					</svg>
				</div>
			`).join('');
		el.querySelectorAll('.bookmark-item').forEach(item => {
			item.addEventListener('click', () => selectBookmarkById(parseInt(item.dataset.bookmarkId, 10)));
		});
	});
}

function updateBookmarkUpdateButtonState() {
	// "Update current view" only makes sense for a non-builtin bookmark
	// that's actually diverged from its saved state - Default is always
	// protected regardless, and there's nothing to write back if nothing
	// changed. "Save as new view" has no such restriction - always enabled.
	const activeBookmark = bookmarksCache.find(b => b.id === state.activeBookmarkId);
	const matchesActive = activeBookmark ? filterStatesEqual(captureCurrentFilterState(), activeBookmark.filter_state) : true;
	const canUpdate = !!activeBookmark && !activeBookmark.is_builtin && !matchesActive;
	['bookmark-update-btn', 'mobile-bookmark-update-btn'].forEach(id => {
		const btn = document.getElementById(id);
		if (btn) btn.disabled = !canUpdate;
	});
}

function selectBookmarkById(id) {
	const bm = bookmarksCache.find(b => b.id === id);
	if (!bm) return;
	state.activeBookmarkId = bm.id;
	applyFilterBookmarkState(bm.filter_state);
	updateBookmarkTriggerText(bm.name);
	closeBookmarkMenus();
	renderBookmarkList();
	updateBookmarkUpdateButtonState();
	loadPage();
}

async function handleUpdateCurrentViewClick() {
	const activeBookmark = bookmarksCache.find(b => b.id === state.activeBookmarkId);
	if (!activeBookmark || activeBookmark.is_builtin) return; // button should be disabled anyway
	const currentFs = captureCurrentFilterState();
	try {
		const res = await fetch(`/api/filter-bookmarks/${activeBookmark.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ filter_state: currentFs })
		});
		if (res.ok) {
			activeBookmark.filter_state = currentFs;
			updateBookmarkUpdateButtonState();
			showNotification(`Updated view "${activeBookmark.name}"`, 'bookmark_updated');
		} else {
			showNotification('Failed to update view', 'error');
		}
	} catch (e) {
		showNotification('Failed to update view', 'error');
	}
}

// Inline name-entry form for "Save as new view" - swaps in over the whole
// list/actions area (not just appended below the button that opened it)
// instead of the browser's native prompt().
function showNewViewForm(formId, nameInputId, mainId) {
	document.getElementById(mainId)?.classList.add('hidden');
	document.getElementById(formId)?.classList.remove('hidden');
	const input = document.getElementById(nameInputId);
	if (input) { input.value = ''; input.focus(); }
}

function hideNewViewForm(formId, mainId) {
	document.getElementById(formId)?.classList.add('hidden');
	document.getElementById(mainId)?.classList.remove('hidden');
}

async function submitNewView(nameInputId, formId, mainId) {
	const input = document.getElementById(nameInputId);
	const name = (input?.value || '').trim();
	if (!name) { input?.focus(); return; }

	const currentFs = captureCurrentFilterState();
	try {
		const res = await fetch('/api/filter-bookmarks', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name, filter_state: currentFs })
		});
		if (res.ok) {
			const { id } = await res.json();
			await fetchFilterBookmarks();
			state.activeBookmarkId = id;
			const newBookmark = bookmarksCache.find(b => b.id === id);
			if (newBookmark) updateBookmarkTriggerText(newBookmark.name);
			hideNewViewForm(formId, mainId);
			renderBookmarkList();
			updateBookmarkUpdateButtonState();
			showNotification(`Saved view "${name}"`, 'bookmark_added');
		} else {
			showNotification('Failed to save view', 'error');
		}
	} catch (e) {
		showNotification('Failed to save view', 'error');
	}
}

function setupNewViewForm(newBtnId, formId, nameInputId, confirmId, cancelId, mainId) {
	document.getElementById(newBtnId)?.addEventListener('click', () => showNewViewForm(formId, nameInputId, mainId));
	document.getElementById(cancelId)?.addEventListener('click', () => hideNewViewForm(formId, mainId));
	document.getElementById(confirmId)?.addEventListener('click', () => submitNewView(nameInputId, formId, mainId));
	const nameInput = document.getElementById(nameInputId);
	if (nameInput) {
		nameInput.addEventListener('click', (e) => e.stopPropagation());
		nameInput.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') { e.preventDefault(); submitNewView(nameInputId, formId, mainId); }
			else if (e.key === 'Escape') { e.preventDefault(); hideNewViewForm(formId, mainId); }
		});
	}
}

function setupBookmarkDropdown(triggerId, menuId, searchId, formId, mainId) {
	const trigger = document.getElementById(triggerId);
	const menu = document.getElementById(menuId);
	if (!trigger || !menu) return;
	// Auto-focusing the search box on mobile summons the on-screen keyboard,
	// eating most of the drawer's remaining vertical space - only do it on
	// desktop, where there's no keyboard to worry about.
	const isMobileDrawer = triggerId.startsWith('mobile-');

	document.addEventListener('click', (e) => {
		if (!menu.contains(e.target) && e.target !== trigger && !trigger.contains(e.target) && !menuClickStartedInside(menu)) {
			menu.classList.add('hidden');
		}
	});

	trigger.addEventListener('click', (e) => {
		e.stopPropagation();
		const wasHidden = menu.classList.contains('hidden');
		closeAllMultiSelectMenus();
		menu.classList.toggle('hidden', !wasHidden);
		if (wasHidden) {
			// Always reopen to the search/list view, even if a "save as new
			// view" form was left open the last time this was closed.
			hideNewViewForm(formId, mainId);
			const searchInput = document.getElementById(searchId);
			if (searchInput) {
				searchInput.value = '';
				if (!isMobileDrawer) searchInput.focus();
			}
			renderBookmarkList();
		}
	});

	const searchInput = document.getElementById(searchId);
	if (searchInput) {
		searchInput.addEventListener('input', () => renderBookmarkList());
		searchInput.addEventListener('click', (e) => e.stopPropagation());
	}
}

function renderManageBookmarksList() {
	const container = document.getElementById('manage-bookmarks-list');
	if (!container) return;
	container.innerHTML = bookmarksCache.map(b => `
		<div class="manage-bookmark-row" data-bookmark-id="${b.id}">
			<input type="text" class="manage-bookmark-name-input" value="${escapeHtml(pendingBookmarkRenames[b.id] ?? b.name)}" ${b.is_builtin ? 'disabled' : ''} />
			${b.is_builtin
				? '<span class="manage-bookmark-builtin-label">Protected</span>'
				: `<button type="button" class="manage-bookmark-delete-btn" title="Delete view">
					<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
						<polyline points="3 6 5 6 21 6"/>
						<path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6m3 0V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/>
					</svg>
				</button>`
			}
		</div>
	`).join('');

	container.querySelectorAll('.manage-bookmark-row').forEach(row => {
		const id = parseInt(row.dataset.bookmarkId, 10);
		const bm = bookmarksCache.find(b => b.id === id);
		if (!bm) return;

		const input = row.querySelector('.manage-bookmark-name-input');
		if (input && !bm.is_builtin) {
			input.addEventListener('keydown', (e) => { if (e.key === 'Enter') input.blur(); });
			// Staged, not saved here - the Close/Save button at the bottom
			// commits every pending rename at once.
			input.addEventListener('input', () => {
				const newName = input.value.trim();
				if (!newName || newName === bm.name) {
					delete pendingBookmarkRenames[id];
				} else {
					pendingBookmarkRenames[id] = newName;
				}
				updateManageBookmarksButtonState();
			});
		}

		const deleteBtn = row.querySelector('.manage-bookmark-delete-btn');
		if (deleteBtn) {
			// Swaps the row into an inline "Delete "X"? Cancel / Delete"
			// confirm state instead of deleting on the first click - matches
			// the app's avoidance of native confirm() elsewhere.
			deleteBtn.addEventListener('click', () => {
				row.innerHTML = `
					<span class="manage-bookmark-confirm-text">Delete "${escapeHtml(bm.name)}"?</span>
					<div class="manage-bookmark-confirm-actions">
						<button type="button" class="bookmark-form-btn bookmark-form-cancel manage-bookmark-cancel-delete">Cancel</button>
						<button type="button" class="bookmark-form-btn bookmark-form-delete-confirm manage-bookmark-confirm-delete">Delete</button>
					</div>
				`;
				row.querySelector('.manage-bookmark-cancel-delete')?.addEventListener('click', renderManageBookmarksList);
				row.querySelector('.manage-bookmark-confirm-delete')?.addEventListener('click', async () => {
					try {
						const res = await fetch(`/api/filter-bookmarks/${id}`, { method: 'DELETE' });
						if (res.ok) {
							const wasActive = state.activeBookmarkId === id;
							bookmarksCache = bookmarksCache.filter(b => b.id !== id);
							delete pendingBookmarkRenames[id]; // no point saving a rename for a view that's gone
							renderManageBookmarksList();
							updateManageBookmarksButtonState();
							renderBookmarkList();
							if (wasActive) {
								const fallback = bookmarksCache.find(b => b.is_builtin);
								if (fallback) selectBookmarkById(fallback.id);
							}
							showNotification('View deleted', 'bookmark_deleted');
						} else {
							showNotification('Failed to delete view', 'error');
						}
					} catch (e) {
						showNotification('Failed to delete view', 'error');
					}
				});
			});
		}
	});
}

async function openManageBookmarksModal() {
	// Manage views is reachable from inside the mobile filter drawer;
	// #manage-bookmarks-modal's z-index (3500) is set above the drawer's
	// (3000) specifically so both can stay open at once instead of forcing
	// the drawer closed.
	pendingBookmarkRenames = {};
	await fetchFilterBookmarks();
	renderManageBookmarksList();
	updateManageBookmarksButtonState();
	document.getElementById('manage-bookmarks-modal')?.classList.remove('hidden');
}

function updateManageBookmarksButtonState() {
	const btn = document.getElementById('btn-manage-bookmarks-close');
	if (!btn) return;
	const hasPending = Object.keys(pendingBookmarkRenames).length > 0;
	btn.textContent = hasPending ? 'Save' : 'Close';
	btn.classList.toggle('btn-primary', hasPending);
	btn.classList.toggle('btn-secondary', !hasPending);
}

async function handleManageBookmarksCloseClick() {
	const entries = Object.entries(pendingBookmarkRenames);
	if (entries.length === 0) {
		closeManageBookmarksModal();
		return;
	}

	const btn = document.getElementById('btn-manage-bookmarks-close');
	if (btn) { btn.disabled = true; btn.textContent = 'Saving...'; }

	try {
		const results = await Promise.all(entries.map(([id, name]) =>
			fetch(`/api/filter-bookmarks/${id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name })
			}).then(res => ({ id: parseInt(id, 10), name, ok: res.ok }))
		));

		const failed = results.filter(r => !r.ok);
		results.filter(r => r.ok).forEach(r => {
			const bm = bookmarksCache.find(b => b.id === r.id);
			if (bm) bm.name = r.name;
			if (state.activeBookmarkId === r.id) updateBookmarkTriggerText(r.name);
			delete pendingBookmarkRenames[r.id];
		});
		renderBookmarkList();

		if (failed.length > 0) {
			showNotification(`Failed to rename ${failed.length} view(s)`, 'error');
			renderManageBookmarksList();
			updateManageBookmarksButtonState();
			// Leave the modal open so the still-pending ones aren't lost.
		} else {
			showNotification('Views updated', 'bookmark_updated');
			closeManageBookmarksModal();
		}
	} catch (e) {
		showNotification('Failed to save changes', 'error');
	} finally {
		if (btn) btn.disabled = false;
	}
}

function closeManageBookmarksModal() {
	document.getElementById('manage-bookmarks-modal')?.classList.add('hidden');
}

// Reset Filters sets state.* directly rather than going through
// applyFilterBookmarkState()/selectBookmarkById(), so it has to separately
// tell the bookmark tracker "we're back to Default" - otherwise the
// dropdown keeps showing whatever was last explicitly selected even
// though the actual filters reverted.
function markDefaultBookmarkActive() {
	const def = bookmarksCache.find(b => b.is_builtin);
	if (!def) return;
	state.activeBookmarkId = def.id;
	updateBookmarkTriggerText(def.name);
	renderBookmarkList();
	updateBookmarkUpdateButtonState();
}

async function initBookmarkDropdown() {
	await fetchFilterBookmarks();
	const def = bookmarksCache.find(b => b.is_builtin);
	if (def) {
		state.activeBookmarkId = def.id;
		updateBookmarkTriggerText(def.name);
	}
	renderBookmarkList();
	updateBookmarkUpdateButtonState();

	setupBookmarkDropdown('filter-bookmark-trigger', 'filter-bookmark-menu', 'bookmark-search-input', 'bookmark-new-view-form', 'bookmark-menu-main');
	setupBookmarkDropdown('mobile-filter-bookmark-trigger', 'mobile-filter-bookmark-menu', 'mobile-bookmark-search-input', 'mobile-bookmark-new-view-form', 'mobile-bookmark-menu-main');

	document.getElementById('bookmark-update-btn')?.addEventListener('click', handleUpdateCurrentViewClick);
	document.getElementById('mobile-bookmark-update-btn')?.addEventListener('click', handleUpdateCurrentViewClick);
	setupNewViewForm('bookmark-new-btn', 'bookmark-new-view-form', 'bookmark-new-view-name', 'bookmark-new-view-confirm', 'bookmark-new-view-cancel', 'bookmark-menu-main');
	setupNewViewForm('mobile-bookmark-new-btn', 'mobile-bookmark-new-view-form', 'mobile-bookmark-new-view-name', 'mobile-bookmark-new-view-confirm', 'mobile-bookmark-new-view-cancel', 'mobile-bookmark-menu-main');
	document.getElementById('bookmark-manage-btn')?.addEventListener('click', () => { closeBookmarkMenus(); openManageBookmarksModal(); });
	document.getElementById('mobile-bookmark-manage-btn')?.addEventListener('click', () => { closeBookmarkMenus(); openManageBookmarksModal(); });
	document.getElementById('btn-manage-bookmarks-close')?.addEventListener('click', handleManageBookmarksCloseClick);
	// Click on the dimmed backdrop (not the panel itself) closes it too -
	// routed through the same save-if-pending handler as the button so a
	// staged rename isn't silently discarded just because it was closed a
	// different way.
	document.getElementById('manage-bookmarks-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'manage-bookmarks-modal' && mousedownStartedOnBackdrop(e)) handleManageBookmarksCloseClick();
	});
}

// ─── Save for Later ────────────────────────────────────────
// Quick-capture scratch list for a title or link to check out later - not
// part of the tracked series table, just freeform notes until the user
// deletes them.
async function fetchLaterItems() {
	try {
		const res = await fetch('/api/later');
		if (!res.ok) return;
		const data = await res.json();
		laterItemsCache = data.items || [];
	} catch (e) {
		console.error('Failed to load later items:', e);
	}
}

function renderLaterList() {
	const container = document.getElementById('later-list');
	if (!container) return;
	closeLaterDetailMenu(); // rows are about to be replaced - drop any stale reference

	if (laterItemsCache.length === 0) {
		container.innerHTML = '<p class="later-empty-state">Nothing saved yet.</p>';
		return;
	}

	// Numbered in the order items were saved (oldest first), not display order
	// (newest first) - so the first untitled item stays "No Title" and later
	// ones count up from it, regardless of new items pushing it down the list.
	const untitledLabels = new Map();
	laterItemsCache
		.filter(item => !item.title)
		.sort((a, b) => a.id - b.id)
		.forEach((item, idx) => {
			untitledLabels.set(item.id, idx === 0 ? 'No Title' : `No Title ${idx}`);
		});

	container.innerHTML = laterItemsCache.map(item => {
		// Link is deliberately not shown here - only the title. An item saved
		// with just a link has no title, so it shows "No Title" (see
		// untitledLabels above). Click the title to see/open the full link in
		// the detail popover; edit to change either field.
		const label = item.title || untitledLabels.get(item.id);
		return `
			<div class="later-item-row" data-later-id="${item.id}">
				<div class="later-item-info">
					<div class="later-item-title">${escapeHtml(label)}</div>
				</div>
				<div class="later-item-actions">
					<button type="button" class="manage-bookmark-delete-btn later-item-edit-btn" title="Edit">
						<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
							<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
							<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
						</svg>
					</button>
					<button type="button" class="manage-bookmark-delete-btn later-item-delete-btn" title="Delete">
						<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
							<path d="M3 6h18"/><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
						</svg>
					</button>
				</div>
			</div>
		`;
	}).join('');

	container.querySelectorAll('.later-item-row').forEach(row => {
		const id = parseInt(row.dataset.laterId, 10);
		const item = laterItemsCache.find(i => i.id === id);
		if (!item) return;

		row.querySelector('.later-item-title')?.addEventListener('click', (e) => {
			e.stopPropagation();
			toggleLaterDetailMenu(e.currentTarget, item);
		});

		row.querySelector('.later-item-edit-btn')?.addEventListener('click', () => {
			closeLaterDetailMenu();
			openLaterItemEditForm(row, item);
		});

		row.querySelector('.later-item-delete-btn')?.addEventListener('click', () => {
			// Inline "Delete this?" confirm instead of a native confirm() -
			// matches the app's Manage Views delete flow.
			row.innerHTML = `
				<span class="manage-bookmark-confirm-text">Delete "${escapeHtml(item.title || item.url)}"?</span>
				<div class="manage-bookmark-confirm-actions">
					<button type="button" class="bookmark-form-btn bookmark-form-cancel later-cancel-delete">Cancel</button>
					<button type="button" class="bookmark-form-btn bookmark-form-delete-confirm later-confirm-delete">Delete</button>
				</div>
			`;
			row.querySelector('.later-cancel-delete')?.addEventListener('click', renderLaterList);
			row.querySelector('.later-confirm-delete')?.addEventListener('click', async () => {
				try {
					const res = await fetch(`/api/later/${id}`, { method: 'DELETE' });
					if (res.ok) {
						laterItemsCache = laterItemsCache.filter(i => i.id !== id);
						renderLaterList();
						showNotification('Removed from Later', 'delete');
					} else {
						showNotification('Failed to delete item', 'error');
					}
				} catch (e) {
					showNotification('Failed to delete item', 'error');
				}
			});
		});
	});
}

// Swaps a row into an inline edit form (title input + link textarea, same
// Enter-submits/Shift+Enter-newline behavior as the Add form) - mirrors the
// row's delete-confirm swap rather than the Manage Views modal's
// always-visible rename inputs, since only one item is ever edited at a time.
function openLaterItemEditForm(row, item) {
	const urlPlaceholder = isMobileDevice()
		? 'Link (optional)... Return for a new line'
		: 'Link (optional)... Shift+Enter for a new line';
	row.innerHTML = `
		<div class="later-item-edit-form">
			<input type="text" class="later-item-edit-title" value="${escapeHtml(item.title || '')}" maxlength="200" placeholder="Title..." />
			<textarea class="later-item-edit-url" maxlength="2000" rows="1" placeholder="${escapeHtml(urlPlaceholder)}">${escapeHtml(item.url || '')}</textarea>
			<div class="later-item-edit-actions">
				<button type="button" class="bookmark-form-btn bookmark-form-cancel later-edit-cancel">Cancel</button>
				<button type="button" class="bookmark-form-btn bookmark-form-confirm later-edit-save">Save</button>
			</div>
		</div>
	`;

	const titleInput = row.querySelector('.later-item-edit-title');
	const urlInput = row.querySelector('.later-item-edit-url');
	const saveBtn = row.querySelector('.later-edit-save');

	urlInput.style.height = `${urlInput.scrollHeight}px`;
	urlInput.addEventListener('input', () => {
		urlInput.style.height = 'auto';
		urlInput.style.height = `${urlInput.scrollHeight}px`;
	});
	urlInput.addEventListener('keydown', (e) => {
		// The on-screen keyboard has no way to hold Shift while tapping Return,
		// so on mobile Enter has to stay a plain newline - Save is a tap away.
		if (e.key === 'Enter' && !e.shiftKey && !isMobileDevice()) {
			e.preventDefault();
			saveBtn.click();
		}
	});
	titleInput.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') {
			e.preventDefault();
			saveBtn.click();
		}
	});

	row.querySelector('.later-edit-cancel')?.addEventListener('click', renderLaterList);
	saveBtn.addEventListener('click', async () => {
		const title = titleInput.value.trim();
		const url = urlInput.value.trim();
		if (!title && !url) {
			showNotification('Enter a title or a link', 'error');
			return;
		}
		saveBtn.disabled = true;
		try {
			const res = await fetch(`/api/later/${item.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ title, url })
			});
			if (res.ok) {
				item.title = title || null;
				item.url = url || null;
				renderLaterList();
				showNotification('Saved', 'added');
			} else {
				const data = await res.json().catch(() => ({}));
				showNotification(data.error || 'Failed to save changes', 'error');
				saveBtn.disabled = false;
			}
		} catch (e) {
			showNotification('Failed to save changes', 'error');
			saveBtn.disabled = false;
		}
	});

	titleInput.focus();
}

async function openLaterListModal() {
	await fetchLaterItems();
	renderLaterList();
	document.getElementById('later-list-modal')?.classList.remove('hidden');
	// html, not body, is the page's actual scrolling element on desktop
	// (style.css sets `html { overflow-y: scroll }` with no matching
	// height/overflow constraint on body) - same fix as the Add Series modal.
	document.body.style.overflow = 'hidden';
	document.documentElement.style.overflow = 'hidden';
}

function closeLaterListModal() {
	document.getElementById('later-list-modal')?.classList.add('hidden');
	closeLaterDetailMenu();
	document.body.style.overflow = '';
	document.documentElement.style.overflow = '';
}

// Popover for a title/link too long to fit on one line (see .later-item-title
// truncation) - one shared element, repositioned under whichever row's title
// was clicked. Clicking the same title again closes it (toggle).
function toggleLaterDetailMenu(titleEl, item) {
	const menu = document.getElementById('later-detail-menu');
	if (!menu) return;
	const alreadyOpenForThis = !menu.classList.contains('hidden') && menu.dataset.forId === String(item.id);
	closeLaterDetailMenu();
	if (alreadyOpenForThis) return;

	const titleText = document.getElementById('later-detail-title-text');
	const linkText = document.getElementById('later-detail-link-text');
	if (titleText) titleText.textContent = item.title || '(no title)';
	if (linkText) {
		linkText.innerHTML = item.url ? linkifyText(item.url) : '';
	}

	menu.dataset.forId = String(item.id);
	menu.classList.remove('hidden');

	const rect = titleEl.getBoundingClientRect();
	const menuWidth = menu.offsetWidth || 300;
	let left = rect.left;
	if (left + menuWidth > window.innerWidth - 8) left = window.innerWidth - menuWidth - 8;
	if (left < 8) left = 8;
	let top = rect.bottom + 4;
	if (top + menu.offsetHeight > window.innerHeight - 8) top = Math.max(8, rect.top - menu.offsetHeight - 4);
	menu.style.left = `${left}px`;
	menu.style.top = `${top}px`;
}

// Escapes free text and turns every http(s) URL in it into a link, so a Later
// "link" field that also holds a note (or several links) stays clickable.
// Trailing punctuation is left out of the URL ("see https://x.com/a.").
function linkifyText(text) {
	return text.split(/(https?:\/\/[^\s<>"']+)/i).map((part, i) => {
		if (i % 2 === 0) return escapeHtml(part);
		const url = part.replace(/[.,;:!?)\]]+$/, '');
		const rest = part.slice(url.length);
		return `<a href="${escapeHtml(url)}" target="_blank" rel="noopener noreferrer">${escapeHtml(url)}</a>${escapeHtml(rest)}`;
	}).join('');
}

function closeLaterDetailMenu() {
	const menu = document.getElementById('later-detail-menu');
	if (!menu) return;
	menu.classList.add('hidden');
	delete menu.dataset.forId;
}

async function handleLaterAddSubmit(e) {
	e.preventDefault();
	const titleInput = document.getElementById('later-add-title');
	const urlInput = document.getElementById('later-add-url');
	const title = titleInput?.value.trim() || '';
	const url = urlInput?.value.trim() || '';
	if (!title && !url) {
		showNotification('Enter a title or a link', 'error');
		return;
	}

	const submitBtn = document.getElementById('later-add-submit');
	if (submitBtn) submitBtn.disabled = true;
	try {
		if (await saveLaterItem(title, url)) {
			renderLaterList();
			if (titleInput) titleInput.value = '';
			if (urlInput) { urlInput.value = ''; urlInput.style.height = 'auto'; }
			titleInput?.focus();
		}
	} finally {
		if (submitBtn) submitBtn.disabled = false;
	}
}

// POSTs one Later item and adds it to the cache; notifies either way.
// Returns true when it was saved.
async function saveLaterItem(title, url) {
	try {
		const res = await fetch('/api/later', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ title, url })
		});
		if (res.ok) {
			const data = await res.json();
			laterItemsCache.unshift({ id: data.id, title: title || null, url: url || null, created_at: new Date().toISOString() });
			showNotification('Saved for later', 'added');
			return true;
		}
		const data = await res.json().catch(() => ({}));
		showNotification(data.error || 'Failed to save item', 'error');
	} catch (e) {
		showNotification('Failed to save item', 'error');
	}
	return false;
}

function initLaterList() {
	document.getElementById('btn-later-list')?.addEventListener('click', openLaterListModal);
	document.getElementById('btn-later-list-close')?.addEventListener('click', closeLaterListModal);
	document.getElementById('later-add-form')?.addEventListener('submit', handleLaterAddSubmit);
	document.getElementById('later-list-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'later-list-modal' && mousedownStartedOnBackdrop(e)) closeLaterListModal();
	});

	// The link field is a textarea so a link (or a pasted note) can span
	// multiple lines - Shift+Enter inserts the line break, plain Enter still
	// submits like the single-line title field does natively.
	const urlInput = document.getElementById('later-add-url');
	if (urlInput) {
		if (isMobileDevice()) urlInput.placeholder = 'Link (optional)... Return for a new line';
		urlInput.addEventListener('keydown', (e) => {
			// The on-screen keyboard has no way to hold Shift while tapping
			// Return, so on mobile Enter has to stay a plain newline - the Add
			// button is a tap away instead.
			if (e.key === 'Enter' && !e.shiftKey && !isMobileDevice()) {
				e.preventDefault();
				urlInput.form?.requestSubmit();
			}
		});
		urlInput.addEventListener('input', () => {
			urlInput.style.height = 'auto';
			urlInput.style.height = `${urlInput.scrollHeight}px`;
		});
	}

	// Close the full-text popover on outside click, Escape, or scrolling the
	// list (its position is computed once and would otherwise go stale).
	document.addEventListener('click', (e) => {
		if (!e.target.closest('#later-detail-menu') && !e.target.closest('.later-item-title') && !menuClickStartedInside(document.getElementById('later-detail-menu'))) {
			closeLaterDetailMenu();
		}
	});
	document.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') closeLaterDetailMenu();
	});
	document.getElementById('later-list')?.addEventListener('scroll', closeLaterDetailMenu);
}

// ─── Bulk Selection State ────────────────────────────────────────
const bulkState = {
	selectedIds: new Set(),
	isBulkMode: false
};

function enterBulkMode() {
	bulkState.isBulkMode = true;
	document.querySelectorAll('.series-card').forEach(card => {
		card.classList.add('bulk-mode');
	});
	document.getElementById('default-actions').style.display = 'none';
	document.getElementById('bulk-actions').style.display = 'flex';
}
function exitBulkMode() {
	bulkState.isBulkMode = false;
	bulkState.selectedIds.clear();
	document.querySelectorAll('.series-card').forEach(card => {
		card.classList.remove('bulk-mode', 'selected');
	});
	document.getElementById('default-actions').style.display = 'flex';
	document.getElementById('bulk-actions').style.display = 'none';
}
function toggleCardSelection(seriesId) {
	const card = document.querySelector(`.series-card[data-series-id="${seriesId}"]`);
	if (!card) return;
	if (bulkState.selectedIds.has(seriesId)) {
		bulkState.selectedIds.delete(seriesId);
		card.classList.remove('selected');
	} else {
		bulkState.selectedIds.add(seriesId);
		card.classList.add('selected');
	}
	if (bulkState.selectedIds.size === 0) {
		exitBulkMode();
	} else if (!bulkState.isBulkMode) {
		enterBulkMode();
	}
}

// ─── Core Functions ──────────────────────────────────────────
function saveChapter(seriesId, chapter, oldChapter = null) {
  return fetch(`/api/series/${seriesId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ current_chapter: chapter })
  }).then(res => {
    // ADDED: Show notification on successful chapter update
    if (res.ok) {
      // Find series title and old chapter from card if not provided
      const card = document.querySelector(`.series-card[data-series-id="${seriesId}"]`);
      const seriesTitle = card?.querySelector('.card-title')?.textContent || 'Series';
      
      // Get old chapter if not provided
      if (oldChapter === null) {
        // Try to find it from state.allSeries
        const series = state.allSeries?.find(s => s.id === seriesId);
        oldChapter = series?.current_chapter ?? null;
      }
      
      // Format chapter text
      const formatChapter = (ch) => ch === -1 ? 'Not started' : `Ch.${ch}`;
      const newChapterText = formatChapter(chapter);
      
      // Show notification with or without old chapter
      if (oldChapter !== null && oldChapter !== chapter) {
        const oldChapterText = formatChapter(oldChapter);
        showNotification(`${seriesTitle} updated from ${oldChapterText} to ${newChapterText}`, 'read');
      } else {
        showNotification(`${seriesTitle} updated to ${newChapterText}`, 'read');
      }
    }
    return res;
  });
}

let currentSeriesIdForEdit = null;
// The series object the modal was opened with, so saving a note can update
// it in place and reopening shows the new note without a reload.
let currentSeriesForEdit = null;
// Store original values for comparison
let originalSeriesValues = null;
// Staged cover pick from the settings modal's cover-edit menu -- null means
// "no change staged", same convention as the title/chapter staging below.
let pendingCoverUrl = null;
// Resolves to this series' sources (with per-source cover_url) once fetched
// in openEditModal; the cover menu awaits it so it doesn't need its own fetch.
let currentSeriesSourcesPromise = null;
// Same idea for previously-uploaded covers, so re-picking one doesn't require
// re-uploading. currentSeriesUploadsCache is kept in sync so a fresh upload
// can be prepended without waiting on another round-trip to the server.
let currentSeriesUploadsPromise = null;
let currentSeriesUploadsCache = [];
// The full cover gallery (every volume/language variant) from every
// MangaDex, Atsumaru and Kagane source on the series, fetched automatically
// when each source was added - same await-a-promise pattern as
// sources/uploads above, no separate fetch needed in the menu.
let currentSeriesGalleryCoversPromise = null;
// Which page of 4 gallery covers is currently showing - reset whenever a
// series' modal (re)opens so it doesn't carry over between series.
let galleryCoverPage = 0;
const GALLERY_COVERS_PER_PAGE = 4;
// Aggregate chapter count shown next to the source name in the Source
// selector -- we don't track a per-source chapter count, so this is the
// series-wide latest_chapter as a reasonable stand-in.
let currentSeriesLatestChapter = null;
// Custom tags (user-defined, separate from scraped genres): allCustomTagsCache
// is the shared global tag vocabulary. Creating/deleting a tag is a global
// action and commits immediately (like Source add/remove). But which tags
// apply to *this* series is staged like title/chapter/cover/status --
// currentSeriesTagIds is the saved baseline (fetched on modal open),
// pendingSeriesTagIds is what the checkboxes currently show; Save diffs the
// two and only then calls the attach/detach endpoints.
let allCustomTagsCache = [];
let currentSeriesTagIds = [];
let pendingSeriesTagIds = [];
// Which source is primary: staged like tags/chapter/cover/status rather
// than committed immediately, so it's consistent with the rest of the
// modal (everything else needs Save; this used to apply the instant you
// clicked the star icon, with no way to back out short of picking
// another source back).
let currentPrimarySourceId = null;
let pendingPrimarySourceId = null;
// Series Settings modal: 'select' (dropdown, picks an actually-tracked
// chapter) or 'manual' (free-entry Volume/Chapter steppers, for chapters
// read ahead of what's been scraped). manualChapterValue/manualVolumeValue
// are seeded from the current series values the first time manual mode is
// entered (manualValuesSeeded guards against re-seeding on a later toggle,
// which would stomp whatever the user already typed).
let chapterInputMode = 'select';
let manualValuesSeeded = false;
let manualChapterValue = 0;
let manualVolumeValue = null;

// Shared close path for the Series Settings modal, used from both desktop
// (Edit) and mobile (the merged Edit action, which opens this same modal
// instead of the old separate mobile Edit/Settings ones). Desktop only
// ever needs to clear overflow:hidden -- but mobile's bottom sheet locks
// the background scroll with position:fixed + a negative top offset
// (since overflow:hidden alone doesn't stop iOS rubber-band scrolling),
// which needs the matching restore or the page is left unscrollable.
function closeEditSeriesModal() {
	document.getElementById('edit-series-modal')?.classList.add('hidden');
	hideNoteModal();
	// The Tags popover gets reparented to <body> while open (see
	// openTagsMenu) to escape the modal's overflow clipping, so it's no
	// longer a descendant that hiding the modal auto-hides.
	document.getElementById('settings-tags-menu')?.classList.add('hidden');
	// Same for the Content Type & Tags menu and the cover menu.
	closeTypeTagsMenu();
	document.getElementById('settings-cover-menu')?.classList.add('hidden');
	document.getElementById('settings-cover-col')?.classList.remove('cover-menu-open');

	// html itself (not body) is the page's actual scrolling element --
	// style.css sets `html { overflow-y: scroll }` with no height/overflow
	// constraint on body, so body.style.overflow alone never blocked
	// desktop scrolling. Always reset it here regardless of which branch
	// below runs (harmless no-op if it was never set, e.g. mobile's
	// position:fixed path already blocks scrolling by itself).
	document.documentElement.style.overflow = '';

	if (document.body.style.position === 'fixed') {
		const savedScrollY = mobileState.scrollY || 0;
		document.body.style.overflow = '';
		document.body.style.position = '';
		document.body.style.width = '';
		document.body.style.top = '';
		mobileState.scrollY = 0;
		window.scrollTo(0, savedScrollY);
	} else {
		document.body.style.overflow = '';
	}
}

// Resting the mouse on a card (or its Edit button) starts loading what its
// Series Settings shows, so it's usually there by the click. Each answer is
// used once and only for a short while - opening later fetches it fresh.
const SETTINGS_PREFETCH_TTL = 30000;
const settingsPrefetches = new Map(); // url -> { promise, at }

function fetchJsonOrThrow(url) {
	return fetch(url).then(r => {
		if (!r.ok) throw new Error(`HTTP ${r.status}`);
		return r.json();
	});
}

function settingsDataUrl(seriesId) {
	return `/api/series/${seriesId}/settings-data`;
}

function settingsRelatedUrl(seriesId) {
	return `/api/related-series?series_id=${seriesId}`;
}

function prefetchSeriesSettings(seriesId) {
	const now = Date.now();
	for (const [url, entry] of settingsPrefetches) {
		if (now - entry.at >= SETTINGS_PREFETCH_TTL) settingsPrefetches.delete(url);
	}
	for (const url of [settingsDataUrl(seriesId), settingsRelatedUrl(seriesId)]) {
		if (settingsPrefetches.has(url)) continue;
		const promise = fetchJsonOrThrow(url);
		promise.catch(() => {}); // never used, or failed - the open fetches again
		settingsPrefetches.set(url, { promise, at: now });
	}
}

// Any save (POST/PUT/PATCH/DELETE) may change what a prefetched answer holds
// - the sheet's Mark as Read drops a custom tag, say - so they're all thrown
// away when one starts, and again when it ends for any that started meanwhile.
(function dropSettingsPrefetchesOnWrite() {
	const innerFetch = window.fetch;
	window.fetch = function (input, init) {
		const method = ((init && init.method) || (typeof input !== 'string' && input.method) || 'GET').toUpperCase();
		const result = innerFetch(input, init);
		if (method !== 'GET' && method !== 'HEAD') {
			settingsPrefetches.clear();
			result.finally(() => settingsPrefetches.clear()).catch(() => {});
		}
		return result;
	};
})();

// The prefetched answer for url if there's a recent one (taken out, so
// it's used once), otherwise a fresh fetch.
function takeSettingsData(url) {
	const entry = settingsPrefetches.get(url);
	settingsPrefetches.delete(url);
	if (entry && Date.now() - entry.at < SETTINGS_PREFETCH_TTL) {
		return entry.promise.catch(() => fetchJsonOrThrow(url));
	}
	return fetchJsonOrThrow(url);
}

function openEditModal(series) {
	currentSeriesIdForEdit = series.id;
	currentSeriesForEdit = series;
	// Related Series: its count, or greyed out when there's none
	window.refreshSettingsRelatedButton?.(series.id);
	pendingCoverUrl = null;

	const fixChaptersLink = document.getElementById('settings-fix-chapters-link');
	if (fixChaptersLink) fixChaptersLink.href = `/fixes?series_id=${series.id}`;
	// closeCoverMenu() lives inside the DOMContentLoaded closure below and
	// isn't reachable from this top-level function, so reset directly.
	document.getElementById('settings-cover-menu')?.classList.add('hidden');
	document.getElementById('settings-cover-col')?.classList.remove('cover-menu-open');

	// Store original values including current chapter
	originalSeriesValues = {
		title: series.title || '',
		cover_url: series.cover_url || '',
		status: series.status || 'plan_to_read',
		current_chapter: series.current_chapter,
		current_volume: series.current_volume ?? null,
		// Anything that isn't one of the four types (a series with none set) shows as Other
		source_type: CONTENT_TYPE_VALUES.includes(series.source_type) ? series.source_type : 'other',
		// Kept as stored -- 'unknown' or nothing means unrated (no button selected)
		content_rating: series.content_rating ?? null
	};
	syncNoteButton();
	pendingContentType = originalSeriesValues.source_type;
	pendingContentRating = originalSeriesValues.content_rating;
	syncContentTypeUI();
	syncContentRatingUI();

	const statusSelect = document.getElementById('edit-status');
	if (statusSelect) statusSelect.value = originalSeriesValues.status;
	syncStatusCustomUI();

	// Reset the manual chapter/volume entry mode -- closeManualChapterMode()
	// lives inside the DOMContentLoaded closure below and isn't reachable
	// from this top-level function, so reset directly.
	chapterInputMode = 'select';
	manualValuesSeeded = false;
	document.getElementById('chapter-manual-group')?.classList.add('hidden');
	document.getElementById('chapter-select-group')?.classList.remove('hidden');
	const chapterModeToggle = document.getElementById('chapter-mode-toggle');
	if (chapterModeToggle) chapterModeToggle.textContent = 'manually';

	// Reset the Source selector's dropdown -- closeSourceMenu() lives inside
	// the DOMContentLoaded closure below, same reason as the two resets above.
	document.getElementById('settings-source-menu')?.classList.add('hidden');
	document.getElementById('settings-source-selector')?.classList.remove('open');
	currentSeriesLatestChapter = series.latest_chapter ?? null;

	// Same reset for the Tags picker.
	document.getElementById('settings-tags-menu')?.classList.add('hidden');
	closeTypeTagsMenu();

	// Same reset for the Chapter and Status custom dropdowns.
	document.getElementById('chapter-select-menu')?.classList.add('hidden');
	document.getElementById('chapter-select-trigger')?.classList.remove('open');
	document.getElementById('settings-status-menu')?.classList.add('hidden');
	document.getElementById('settings-status-selector')?.classList.remove('open');

	// Same reset for the Title picker.
	document.getElementById('settings-title-menu')?.classList.add('hidden');
	document.getElementById('settings-title-selector')?.classList.remove('open');

	document.getElementById('edit-series-id').value = series.id;
	document.getElementById('edit-series-title-heading').textContent = series.title || 'Series Settings';
	renderTitleVariants(series);

	const coverImg = document.getElementById('edit-series-cover-img');
	const coverSrc = (series.cover_protected_url || series.cover_url || '/static/placeholder.png').replace(/\s+/g, '');
	// An <img> keeps painting its old picture until the new src has loaded,
	// so the last series' cover would flash here -- hide it until then.
	if (coverImg.getAttribute('src') !== displayCoverUrl(coverSrc)) {
		coverImg.style.visibility = 'hidden';
		const reveal = () => { coverImg.style.visibility = ''; };
		coverImg.addEventListener('load', reveal, { once: true });
		coverImg.addEventListener('error', reveal, { once: true });
	}
	coverImg.src = displayCoverUrl(coverSrc);
	coverImg.alt = series.title || '';

	// The Source selector/list and Custom Tags are only filled in once their
	// fetches below land -- until then they'd still show the last series'.
	currentPrimarySourceId = null;
	pendingPrimarySourceId = null;
	const sourceDot = document.getElementById('settings-source-dot');
	if (sourceDot) {
		sourceDot.classList.add('inactive');
		sourceDot.classList.remove('down');
		sourceDot.title = '';
	}
	const sourceNameEl = document.getElementById('settings-source-name');
	if (sourceNameEl) sourceNameEl.textContent = 'Loading…';
	const sourceChapterEl = document.getElementById('settings-source-chapter');
	if (sourceChapterEl) sourceChapterEl.textContent = '';
	const sourceListEl = document.getElementById('settings-source-list');
	if (sourceListEl) sourceListEl.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';

	currentSeriesTagIds = [];
	pendingSeriesTagIds = [];
	const tagsTextEl = document.getElementById('settings-tags-selector-text');
	if (tagsTextEl) {
		tagsTextEl.textContent = 'Loading…';
		tagsTextEl.classList.add('settings-tags-selector-muted');
	}
	const tagsListEl = document.getElementById('settings-tags-list');
	if (tagsListEl) tagsListEl.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';

	// Everything below comes from this one request (sources, covers, tags,
	// chapters...) - eight separate ones queued behind each other, since a
	// browser only runs six at once. Each part falls back to empty on its own
	// if it fails, as when they were separate.
	const settingsData = takeSettingsData(settingsDataUrl(series.id));
	settingsData.catch(err => console.error('Series Settings load error:', err));

	currentSeriesSourcesPromise = settingsData
		.then(data => data.sources || [])
		.catch(() => []);
	// Every response below is checked against the series the modal shows NOW:
	// reopening it for another series before these land must not let this
	// series' chapters/tags/sources fill the other one's form (and be saved
	// onto it).
	const stillOpen = () => currentSeriesIdForEdit === series.id;
	currentSeriesSourcesPromise.then(sources => {
		if (!stillOpen()) return;
		const primary = sources.find(s => s.is_primary);
		currentPrimarySourceId = primary ? primary.id : null;
		pendingPrimarySourceId = currentPrimarySourceId;
		renderSourceSelector(sources);
		renderSourceList(sources);
	});

	currentSeriesUploadsPromise = settingsData
		.then(data => {
			const covers = data.uploaded_covers || [];
			if (stillOpen()) currentSeriesUploadsCache = covers;
			return covers;
		})
		.catch(() => {
			if (stillOpen()) currentSeriesUploadsCache = [];
			return [];
		});

	galleryCoverPage = 0;
	currentSeriesGalleryCoversPromise = settingsData
		.then(data => data.gallery_covers || [])
		.catch(() => []);

	settingsData
		.then(data => [data.custom_tags, data.custom_tag_ids])
		.catch(() => [[], []])
		.then(([allTags, seriesTagIds]) => {
			if (!stillOpen()) return;
			allCustomTagsCache = allTags || [];
			currentSeriesTagIds = seriesTagIds || [];
			pendingSeriesTagIds = [...currentSeriesTagIds];
			renderTagsList();
			renderTagsSelectorText();
		});

	loadSeriesTagsForEdit(series.id, settingsData);

	// Until this series' chapters arrive, the dropdown holds a single
	// placeholder carrying the saved chapter - not the previous series' list,
	// which would read as a chapter change (and could be saved).
	const chapterSelectEl = document.getElementById('edit-current-chapter');
	if (chapterSelectEl) {
		const placeholder = document.createElement('option');
		placeholder.value = String(series.current_chapter ?? -1);
		placeholder.textContent = 'Loading…';
		chapterSelectEl.replaceChildren(placeholder);
		chapterSelectEl.value = placeholder.value;
		syncChapterCustomList();
	}

	settingsData
		.then(data => data.chapters || [])
		.then(chapters => {
			if (!stillOpen()) return;
			const select = document.getElementById('edit-current-chapter');
			select.innerHTML = '<option value="-1">Not started</option>';
			let hasExactMatch = false;
			chapterPickerOptions(chapters).forEach(({ chapter: ch, label }) => {
				const opt = document.createElement('option');
				opt.value = ch.chapter_number;
				opt.textContent = label;
				if (ch.release_date) opt.dataset.releaseDate = ch.release_date;
				if (ch.chapter_number === parseFloat(series.current_chapter)) {
					opt.selected = true;
					hasExactMatch = true;
				}
				select.appendChild(opt);
			});

			// The current chapter was set manually (past what's tracked, or
			// into a gap) if it's not "not started" and doesn't match any
			// real tracked chapter -- open straight into manual mode instead
			// of showing a dropdown that can't actually represent it.
			const savedChapter = parseFloat(series.current_chapter);
			if (!isNaN(savedChapter) && savedChapter >= 0 && !hasExactMatch) {
				enterManualChapterMode();
			}

			syncChapterCustomList();
			updateSaveButtonState();
		})
		.catch(err => console.error('Chapter load error:', err));

	document.getElementById('edit-series-modal').classList.remove('hidden');
	document.body.style.overflow = 'hidden';
	// html, not body, is the page's actual scrolling element on desktop
	// (see the matching comment in closeEditSeriesModal) -- lock it too.
	document.documentElement.style.overflow = 'hidden';
	// Reset scroll to the top -- .settings-modal keeps whatever scroll
	// position it was left at (most noticeable on mobile's full-screen
	// layout, where it's easy to scroll down to Actions/Delete/Save),
	// so reopening for a different series without this would leave it
	// dropped in wherever the last series' modal happened to be scrolled.
	const editModalContent = document.querySelector('#edit-series-modal .modal-content');
	if (editModalContent) editModalContent.scrollTop = 0;
}

// The Last Read Chapter picker's rows for a chapter list, in the order it
// shows them: numbered chapters newest first, then oneshots. Labels carry
// the volume only when every chapter has one. Shared by Series Settings and
// the Add Series preview.
function chapterPickerOptions(chapters) {
	const hasAnyNullVolume = chapters.some(ch => ch.volume == null || ch.volume === '');
	const useVolumeLabels = !hasAnyNullVolume;
	const comparator = useVolumeLabels
		? (a, b) => {
			const volA = getVolumeKey(a.volume);
			const volB = getVolumeKey(b.volume);
			if (volA[0] !== volB[0]) return volA[0] - volB[0];
			if (volA[0] === 1) {
				if (volA[1] !== volB[1]) return volA[1] - volB[1];
			} else {
				if (volA[1] !== volB[1]) return volA[1].localeCompare(volB[1]);
			}
			return a.chapter_number - b.chapter_number;
		}
		: (a, b) => a.chapter_number - b.chapter_number;
	const sortedChapters = [...chapters].sort(comparator);
	const numeric = sortedChapters.filter(ch => !ch.is_oneshot).reverse();
	const oneshots = sortedChapters.filter(ch => ch.is_oneshot);
	function formatLabel(ch) {
		if (ch.is_oneshot) {
			return oneshots.length === 1 ? "Oneshot" : `Oneshot ${oneshots.indexOf(ch) + 1}`;
		}
		if (useVolumeLabels && ch.volume) {
			return `Vol.${ch.volume} Ch.${ch.chapter_number}`;
		}
		return `Ch.${ch.chapter_number}`;
	}
	return [...numeric, ...oneshots].map(ch => ({ chapter: ch, label: formatLabel(ch) }));
}

// Builds the Title picker's option list from every title field the series
// actually has (title/title_en/title_romaji/title_native plus alt_titles,
// which is stored as either a JSON object of {lang: title} or a plain
// array depending on which source last wrote it -- same shape ambiguity
// main.py's api_add_source already normalizes when merging sources).
// Deduped case-insensitively, first occurrence keeps its original casing.
function renderTitleVariants(series) {
	const list = document.getElementById('settings-title-list');
	if (!list) return;

	const candidates = [
		{ label: 'Title', value: series.title },
		{ label: 'English', value: series.title_en },
		{ label: 'Romaji', value: series.title_romaji },
		{ label: 'Native', value: series.title_native }
	];

	let altTitles = series.alt_titles;
	if (typeof altTitles === 'string') {
		try { altTitles = JSON.parse(altTitles); } catch (e) { altTitles = null; }
	}
	if (altTitles && typeof altTitles === 'object' && !Array.isArray(altTitles)) {
		altTitles = Object.values(altTitles);
	}
	if (Array.isArray(altTitles)) {
		altTitles.forEach(t => candidates.push({ label: 'Alt', value: t }));
	}

	const seen = new Set();
	const variants = [];
	for (const { label, value } of candidates) {
		const trimmed = (value || '').trim();
		if (!trimmed) continue;
		const key = trimmed.toLowerCase();
		if (seen.has(key)) continue;
		seen.add(key);
		variants.push({ label, value: trimmed });
	}

	if (!variants.length) {
		list.innerHTML = '<p class="settings-cover-menu-empty">No other titles known.</p>';
		return;
	}

	list.innerHTML = variants.map(({ label, value }) => `
		<div class="settings-dropdown-item settings-title-item" data-title="${escapeHtml(value)}">
			<span class="settings-title-item-label">${escapeHtml(label)}</span>
			<span class="settings-title-item-text">${escapeHtml(value)}</span>
		</div>
	`).join('');
}

// Effective chapter/volume the Save button would submit, depending on
// whether the modal is in dropdown ('select') or manual-entry mode. The
// dropdown never touches volume (matches its pre-existing behavior), so
// volume changes only ever come from manual mode.
function getPendingChapterAndVolume() {
	if (chapterInputMode === 'manual') {
		return { chapter: manualChapterValue, volume: manualVolumeValue };
	}
	const select = document.getElementById('edit-current-chapter');
	return { chapter: select ? parseFloat(select.value) : NaN, volume: null };
}

// Save button is only actionable once the pending chapter/volume and/or
// title actually differ from what's saved -- nothing to submit otherwise.
// Order-independent set comparison for the two custom-tag id lists.
function tagIdSetsDiffer(a, b) {
	if (a.length !== b.length) return true;
	const sortedA = [...a].sort((x, y) => x - y);
	const sortedB = [...b].sort((x, y) => x - y);
	return sortedA.some((id, i) => id !== sortedB[i]);
}

function updateSaveButtonState() {
	const btn = document.getElementById('btn-save-chapter');
	const heading = document.getElementById('edit-series-title-heading');
	if (!btn) return;

	const { chapter: pendingChapter, volume: pendingVolume } = getPendingChapterAndVolume();
	const chapterChanged = pendingChapter !== (originalSeriesValues?.current_chapter ?? null);
	const volumeChanged = chapterInputMode === 'manual' && pendingVolume !== (originalSeriesValues?.current_volume ?? null);
	const titleChanged = heading && heading.textContent !== (originalSeriesValues?.title || '');
	const coverChanged = pendingCoverUrl !== null && pendingCoverUrl !== (originalSeriesValues?.cover_url || '');
	const statusSelect = document.getElementById('edit-status');
	const statusChanged = statusSelect && statusSelect.value !== (originalSeriesValues?.status || '');
	const tagsChanged = tagIdSetsDiffer(pendingSeriesTagIds, currentSeriesTagIds);
	const primarySourceChanged = pendingPrimarySourceId !== currentPrimarySourceId;

	const typeChanged = contentTypeChanged();
	const ratingChanged = contentRatingChanged();
	const seriesTagsEdited = seriesTagsChanged();

	btn.disabled = !(chapterChanged || volumeChanged || titleChanged || coverChanged || statusChanged || tagsChanged || primarySourceChanged || typeChanged || ratingChanged || seriesTagsEdited);
}

// ─── Series note (button in Series Settings + #note-modal) ───────
// Unlike the rest of Series Settings, the note saves straight away from
// its own dialog ("Update notes") instead of waiting for the modal's Save.
const NOTE_MAX_LENGTH = 2000;

function syncNoteButton() {
	const hasNote = !!(currentSeriesForEdit?.notes || '').trim();
	document.getElementById('settings-note-btn')?.classList.toggle('has-note', hasNote);
	const text = document.getElementById('settings-note-btn-text');
	if (text) text.textContent = hasNote ? 'Note available' : 'Click to add a note';
}

// Small markdown subset for notes. Everything is HTML-escaped first, so the
// only markup that can come out is what the rules below build; links are
// limited to http(s).
function renderNoteMarkdown(text) {
	const inline = (str) => {
		// Code spans and links are set aside first so bold/italic can't
		// reach inside them (e.g. the underscores in a URL).
		const stash = [];
		const keep = (html) => `\u0000${stash.push(html) - 1}\u0000`;
		let out = str
			.replace(/`([^`]+)`/g, (_, code) => keep(`<code>${code}</code>`))
			.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, url) => keep(`<a href="${url}" target="_blank" rel="noopener noreferrer">${label}</a>`));
		out = out
			.replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
			.replace(/__(.+?)__/g, '<strong>$1</strong>')
			.replace(/~~(.+?)~~/g, '<del>$1</del>')
			.replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?![*\w])/g, '$1<em>$2</em>')
			.replace(/(^|[^_\w])_(?!\s)(.+?)_(?![_\w])/g, '$1<em>$2</em>');
		return out.replace(/\u0000(\d+)\u0000/g, (_, i) => stash[i]);
	};

	const lines = escapeHtml(text).split('\n');
	const html = [];
	let para = [];
	let list = null; // { tag, items }
	let quote = [];
	const flushPara = () => { if (para.length) html.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
	const flushList = () => { if (list) html.push(`<${list.tag}>${list.items.map(i => `<li>${inline(i)}</li>`).join('')}</${list.tag}>`); list = null; };
	const flushQuote = () => { if (quote.length) html.push(`<blockquote>${quote.map(inline).join('<br>')}</blockquote>`); quote = []; };
	const flushAll = () => { flushPara(); flushList(); flushQuote(); };

	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^```/.test(line.trim())) {
			flushAll();
			const code = [];
			while (++i < lines.length && !/^```/.test(lines[i].trim())) code.push(lines[i]);
			html.push(`<pre><code>${code.join('\n')}</code></pre>`);
			continue;
		}
		let m;
		if (!line.trim()) { flushAll(); continue; }
		if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
			flushAll();
			const level = m[1].length + 2; // # -> h3, keeps headings note-sized
			html.push(`<h${level}>${inline(m[2])}</h${level}>`);
		} else if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) {
			flushAll();
			html.push('<hr>');
		} else if ((m = line.match(/^&gt;\s?(.*)$/))) {
			flushPara(); flushList();
			quote.push(m[1]);
		} else if ((m = line.match(/^\s*[-*+]\s+(.*)$/))) {
			flushPara(); flushQuote();
			if (list && list.tag !== 'ul') flushList();
			if (!list) list = { tag: 'ul', items: [] };
			list.items.push(m[1]);
		} else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
			flushPara(); flushQuote();
			if (list && list.tag !== 'ol') flushList();
			if (!list) list = { tag: 'ol', items: [] };
			list.items.push(m[1]);
		} else {
			flushList(); flushQuote();
			para.push(line);
		}
	}
	flushAll();
	return html.join('');
}

function setNoteModalTab(tab) {
	const input = document.getElementById('note-modal-input');
	const preview = document.getElementById('note-modal-preview');
	document.querySelectorAll('#note-modal .note-modal-tab').forEach(btn => {
		const active = btn.dataset.tab === tab;
		btn.classList.toggle('active', active);
		btn.setAttribute('aria-selected', String(active));
	});
	if (tab === 'preview') {
		const text = input.value.trim();
		preview.innerHTML = text ? renderNoteMarkdown(text) : '<p class="note-modal-preview-empty">Nothing to preview</p>';
	}
	input.classList.toggle('hidden', tab === 'preview');
	preview.classList.toggle('hidden', tab !== 'preview');
	if (tab === 'write') input.focus();
}

function syncNoteModalFooter() {
	const input = document.getElementById('note-modal-input');
	const count = document.getElementById('note-modal-count');
	const len = input.value.trim().length;
	count.textContent = `${len} / ${NOTE_MAX_LENGTH}`;
	count.classList.toggle('over', len > NOTE_MAX_LENGTH);
	const unchanged = input.value.trim() === (currentSeriesForEdit?.notes || '').trim();
	document.getElementById('note-modal-save').disabled = unchanged || len > NOTE_MAX_LENGTH;
}

function openNoteModal() {
	if (!currentSeriesForEdit) return;
	const input = document.getElementById('note-modal-input');
	input.value = currentSeriesForEdit.notes || '';
	syncNoteModalFooter();
	document.getElementById('note-modal').classList.remove('hidden');
	setNoteModalTab('write');
	input.setSelectionRange(input.value.length, input.value.length);
	input.scrollTop = input.scrollHeight;
}

function hideNoteModal() {
	document.getElementById('note-modal')?.classList.add('hidden');
}

// Close / Escape / backdrop: ask first if the text differs from the saved note.
async function requestCloseNoteModal() {
	const input = document.getElementById('note-modal-input');
	if (input.value.trim() !== (currentSeriesForEdit?.notes || '').trim()) {
		if (!(await confirmDiscardChanges('Your note changes haven\'t been saved.'))) return;
	}
	hideNoteModal();
}

async function saveNoteFromModal() {
	const series = currentSeriesForEdit;
	const saveBtn = document.getElementById('note-modal-save');
	if (!series || saveBtn.disabled) return;
	const note = document.getElementById('note-modal-input').value.trim();
	saveBtn.disabled = true;
	try {
		const res = await fetch(`/api/series/${series.id}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ notes: note })
		});
		if (!res.ok) {
			const failure = await res.json().catch(() => ({}));
			showNotification(failure.error || 'Failed to save note - check your connection and try again', 'error');
			syncNoteModalFooter();
			return;
		}
		series.notes = note || null;
		const listed = Array.isArray(state.allSeries) ? state.allSeries.find(s => s.id === series.id) : null;
		if (listed) listed.notes = series.notes;
		syncNoteButton();
		hideNoteModal();
		// Redraw the card so its Notes pill appears / updates / goes away.
		refreshSeriesCardInPlace(series.id);
		showNotification(note ? 'Note saved' : 'Note removed', 'edit');
	} catch (e) {
		showNotification('Failed to save note - check your connection and try again', 'error');
		syncNoteModalFooter();
	}
}

function formatManualStepperValues() {
	const chapEl = document.getElementById('manual-chapter-value');
	if (chapEl) chapEl.value = String(manualChapterValue);

	const volEl = document.getElementById('manual-volume-value');
	if (volEl) {
		volEl.value = manualVolumeValue === null ? '' : manualVolumeValue;
		volEl.classList.toggle('settings-stepper-value-muted', manualVolumeValue === null);
	}
}

// Seed manual values from the series' actual saved values (only once per
// modal open) rather than reading the dropdown's live selection, since
// the chapter list loads asynchronously and might not be populated yet
// if the user clicks "manually" right after opening the modal.
function seedManualValuesIfNeeded() {
	if (manualValuesSeeded) return;
	const savedChapter = originalSeriesValues?.current_chapter;
	manualChapterValue = typeof savedChapter === 'number' && savedChapter >= 0 ? savedChapter : 0;
	manualVolumeValue = originalSeriesValues?.current_volume || null;
	manualValuesSeeded = true;
}

function enterManualChapterMode() {
	chapterInputMode = 'manual';
	seedManualValuesIfNeeded();
	formatManualStepperValues();
	document.getElementById('chapter-select-group')?.classList.add('hidden');
	document.getElementById('chapter-manual-group')?.classList.remove('hidden');
	const toggle = document.getElementById('chapter-mode-toggle');
	if (toggle) toggle.textContent = 'automatically';
	updateSaveButtonState();
}

function enterSelectChapterMode() {
	chapterInputMode = 'select';
	document.getElementById('chapter-manual-group')?.classList.add('hidden');
	document.getElementById('chapter-select-group')?.classList.remove('hidden');
	const toggle = document.getElementById('chapter-mode-toggle');
	if (toggle) toggle.textContent = 'manually';
	updateSaveButtonState();
}

// Mirrors the hidden #edit-current-chapter <select> (still the source of
// truth -- all the volume/oneshot/matching logic that populates it is
// untouched) into a custom dropdown matching Source/Tags' visual style.
// Called after the select's options are (re)built, and after picking a row.
function syncChapterCustomList() {
	const select = document.getElementById('edit-current-chapter');
	const list = document.getElementById('chapter-select-list');
	const triggerText = document.getElementById('chapter-select-trigger-text');
	if (!select || !list || !triggerText) return;

	// "Not started" is the fallback, not usually what you're scanning a long
	// chapter list for -- sort it to the bottom instead of leaving it first.
	const options = Array.from(select.options);
	const notStarted = options.filter(opt => opt.value === '-1');
	const rest = options.filter(opt => opt.value !== '-1');
	const orderedOptions = [...rest, ...notStarted];

	list.innerHTML = orderedOptions.map(opt => {
		const releaseDate = opt.dataset.releaseDate;
		const dateHtml = releaseDate ? `<span class="settings-dropdown-item-date">${formatTimeAgo(releaseDate)}</span>` : '';
		return `
		<div class="settings-dropdown-item settings-dropdown-item-chapter ${opt.selected ? 'selected' : ''}" data-value="${escapeHtml(opt.value)}" data-search="${escapeHtml(opt.textContent.toLowerCase())}">
			<span class="settings-dropdown-item-label">${escapeHtml(opt.textContent)}</span>
			${dateHtml}
		</div>
	`;
	}).join('');

	const selectedOption = select.options[select.selectedIndex];
	triggerText.textContent = selectedOption ? selectedOption.textContent : 'Not started';

	list.querySelectorAll('.settings-dropdown-item').forEach(item => {
		item.addEventListener('click', () => {
			select.value = item.dataset.value;
			select.dispatchEvent(new Event('change', { bubbles: true }));
			syncChapterCustomList();
			// closeChapterSelectMenu() lives inside the DOMContentLoaded
			// closure below and isn't reachable from this top-level function.
			document.getElementById('chapter-select-menu')?.classList.add('hidden');
			document.getElementById('chapter-select-trigger')?.classList.remove('open');
		});
	});
}

// Same idea for the hidden #edit-status <select>.
function syncStatusCustomUI() {
	const select = document.getElementById('edit-status');
	const triggerText = document.getElementById('settings-status-selector-text');
	if (!select || !triggerText) return;
	const selectedOption = select.options[select.selectedIndex];
	triggerText.textContent = selectedOption ? selectedOption.textContent : 'Reading';
	document.querySelectorAll('#settings-status-list .settings-dropdown-item').forEach(item => {
		item.classList.toggle('selected', item.dataset.value === select.value);
	});
}

// ─── Source Management Functions ─────────────────────────────
let pendingSourceChanges = {
	hasChanges: false,
	primarySourceId: null,
	originalPrimaryId: null
};

async function loadSeriesSources(seriesId) {
	try {
		const res = await fetch(`/api/series/${seriesId}/sources`);
		if (!res.ok) throw new Error('Failed to load sources');

		const data = await res.json();
		const container = document.getElementById('sources-list');

		if (data.sources.length === 0) {
			container.innerHTML = '<p class="loading-text">No sources found.</p>';
			return;
		}

		// Store original primary source
		const primarySource = data.sources.find(s => s.is_primary);
		pendingSourceChanges.originalPrimaryId = primarySource ? primarySource.id : null;
		pendingSourceChanges.primarySourceId = pendingSourceChanges.originalPrimaryId;
		pendingSourceChanges.hasChanges = false;

		renderSources(data.sources);
		initializeDragAndDrop();

	} catch (err) {
		console.error('Failed to load sources:', err);
		document.getElementById('sources-list').innerHTML =
			'<p class="loading-text">Error loading sources.</p>';
	}
}

function renderSources(sources) {
  const container = document.getElementById('sources-list');

  // Sort so primary is always first
  const sortedSources = [...sources].sort((a, b) => {
    if (a.id === pendingSourceChanges.primarySourceId) return -1;
    if (b.id === pendingSourceChanges.primarySourceId) return 1;
    return 0;
  });

  container.innerHTML = sortedSources.map(source => {
		// FIXED: Always use source.source_type directly (don't read from DOM)
		const sourceTypeLabel = {
			'mangadex': 'MangaDex',
			'kagane': 'Kagane',
			'atsu': 'Atsumaru',
			'asura': 'AsuraScans',
			'hive': 'HiveToons',
			'flame': 'Flame Comics',
			'thunder': 'Thunderscans',
			'comix': 'Comix',
			'unknown': 'Unknown'
		}[source.source_type.toLowerCase()] || source.source_type;

		const isPrimary = source.id === pendingSourceChanges.primarySourceId;

    return `
      <div class="source-item ${isPrimary ? 'primary' : ''}" data-source-id="${source.id}" data-source-type="${escapeHtml(source.source_type)}" draggable="true">
        <div class="source-drag-handle">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="9" cy="5" r="1.5"/>
            <circle cx="9" cy="12" r="1.5"/>
            <circle cx="9" cy="19" r="1.5"/>
            <circle cx="15" cy="5" r="1.5"/>
            <circle cx="15" cy="12" r="1.5"/>
            <circle cx="15" cy="19" r="1.5"/>
          </svg>
        </div>
        <div class="source-info">
          <div class="source-type">
            ${escapeHtml(sourceTypeLabel)}
            ${isPrimary ? '<span class="primary-badge">PRIMARY</span>' : ''}
          </div>
          <div class="source-url">${escapeHtml(source.source_url)}</div>
        </div>
        <div class="source-actions">
          <button class="btn-icon" data-action="open" data-url="${escapeHtml(source.source_url)}" title="Open Source">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
            </svg>
          </button>
          ${!isPrimary && sortedSources.length > 1 ? `
            <button class="btn-icon danger" onclick="removeSource(${currentSeriesIdForEdit}, ${source.id})" title="Remove Source">
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
              </svg>
            </button>
          ` : ''}
        </div>
      </div>
    `;
	}).join('');

	container.querySelectorAll('[data-action="open"]').forEach(btn => {
		btn.addEventListener('click', () => {
			if (isSafeUrl(btn.dataset.url)) window.open(btn.dataset.url, '_blank');
		});
	});
}

function initializeDragAndDrop() {
	const container = document.getElementById('sources-list');
	if (!container) return;

	let draggedElement = null;

	container.addEventListener('dragstart', (e) => {
		if (e.target.classList.contains('source-item')) {
			draggedElement = e.target;
			e.target.classList.add('dragging');
		}
	});

	container.addEventListener('dragend', (e) => {
		if (e.target.classList.contains('source-item')) {
			e.target.classList.remove('dragging');
			draggedElement = null;
		}
	});

	container.addEventListener('dragover', (e) => {
		e.preventDefault();
		const afterElement = getDragAfterElement(container, e.clientY);
		const dragging = document.querySelector('.dragging');

		if (afterElement == null) {
			container.appendChild(dragging);
		} else {
			container.insertBefore(dragging, afterElement);
		}
	});

	container.addEventListener('drop', (e) => {
		e.preventDefault();

		// Get the new order and mark the first as primary
		const sourceItems = container.querySelectorAll('.source-item:not(.sources-help-text)');
		if (sourceItems.length > 0) {
			const newPrimaryId = parseInt(sourceItems[0].dataset.sourceId);

			if (newPrimaryId !== pendingSourceChanges.primarySourceId) {
				pendingSourceChanges.primarySourceId = newPrimaryId;
				pendingSourceChanges.hasChanges = true;

				// Re-render to update visual state
				const currentSources = Array.from(sourceItems).map(item => ({
				id: parseInt(item.dataset.sourceId),
				source_type: item.dataset.sourceType, // CHANGED: Read from data attribute
				source_url: item.querySelector('.source-url').textContent,
				is_primary: parseInt(item.dataset.sourceId) === newPrimaryId
				}));

				renderSources(currentSources);
				initializeDragAndDrop(); // Re-initialize after render
			}
		}
	});
}

function getDragAfterElement(container, y) {
	const draggableElements = [...container.querySelectorAll('.source-item:not(.dragging)')];

	return draggableElements.reduce((closest, child) => {
		const box = child.getBoundingClientRect();
		const offset = y - box.top - box.height / 2;

		if (offset < 0 && offset > closest.offset) {
			return { offset: offset, element: child };
		} else {
			return closest;
		}
	}, { offset: Number.NEGATIVE_INFINITY }).element;
}

async function saveSourceChanges(seriesId) {
	if (!pendingSourceChanges.hasChanges) return;

	try {
		const res = await fetch(`/api/series/${seriesId}/sources/${pendingSourceChanges.primarySourceId}/primary`, {
			method: 'POST'
		});

		if (res.ok) {
		// ADDED: Show notification for source removed
		const seriesTitle = document.getElementById('edit-title')?.value || 'Series';
		showNotification(`Source removed from ${seriesTitle}`, 'source_removed');
		await loadSeriesSources(seriesId);
		} else {
		const data = await res.json();
		showNotification('Failed to remove source: ' + (data.error || 'Unknown error'), 'error'); // CHANGED
		}
	} catch (err) {
		console.error('Failed to save source changes:', err);
		throw err;
	}
}

async function removeSource(seriesId, sourceId) {
	if (!(await confirmRemoveSource())) {
		return;
	}

	try {
		const res = await fetch(`/api/series/${seriesId}/sources/${sourceId}`, {
			method: 'DELETE'
		});

		if (res.ok) {
			// ADDED: Show notification for source removed
			const seriesTitle = document.getElementById('edit-title')?.value || 'Series';
			const data = await res.json().catch(() => ({}));
			// What only this source had brought in is taken out with it
			const removed = data.removed || {};
			const parts = [];
			if (removed.alt_titles?.length) parts.push(`${removed.alt_titles.length} title${removed.alt_titles.length > 1 ? 's' : ''}`);
			if (removed.genres?.length) parts.push(`${removed.genres.length} tag${removed.genres.length > 1 ? 's' : ''}`);
			if (removed.content_rating) parts.push('its content rating');
			if (removed.gallery_covers?.length) parts.push(`${removed.gallery_covers.length} gallery cover${removed.gallery_covers.length > 1 ? 's' : ''}`);
			showNotification(`Source removed from ${seriesTitle}` + (parts.length ? ` (also removed ${parts.join(', ')})` : ''), 'source_removed');
			if (data.warning) {
				showNotification(`Source removed, but ${data.warning}`, 'error');
			}
			await loadSeriesSources(seriesId);
		} else {
			const data = await res.json();
			showNotification('Failed to remove source: ' + (data.error || 'Unknown error'), 'error'); // CHANGED
		}
	} catch (err) {
		console.error('Failed to remove source:', err);
		showNotification('Error: ' + err.message, 'error');
	}
}

function showAddSourceForm() {
	document.getElementById('add-source-form').classList.remove('hidden');
	document.getElementById('new-source-url').focus();
}

function hideAddSourceForm() {
	document.getElementById('add-source-form').classList.add('hidden');
	document.getElementById('new-source-url').value = '';
}

async function addNewSource() {
	const url = document.getElementById('new-source-url').value.trim();

	if (!url) {
		showNotification('Please enter a source URL', 'error');
		return;
	}

	// Validate URL — NOTE: fixed extra spaces in comparison
	if (!url.startsWith('https://mangadex.org/') && !/^https:\/\/kagane\.[a-z]{2,10}\//.test(url) && !url.startsWith('https://atsu.moe/') && !url.startsWith('https://asurascans.com/comics/') && !url.startsWith('https://hivetoons.org/series/') && !url.startsWith('https://flamecomics.xyz/series/') && !url.startsWith('https://en-thunderscans.com/comics/') && !url.startsWith('https://comix.to/title/')) {
		showNotification('Only MangaDex, Kagane, Atsumaru, AsuraScans, HiveToons, Flame Comics, Thunderscans, and Comix sources are supported', 'error');
		return;
	}

	// Check if source already exists in the UI
	const existingSources = document.querySelectorAll('.source-item');
	for (const sourceItem of existingSources) {
		const existingUrl = sourceItem.querySelector('.source-url')?.textContent?.trim();
		if (existingUrl === url) {
			showNotification('Source already exists', 'error');
			return;
		}
	}

	try {
		const res = await fetch(`/api/series/${currentSeriesIdForEdit}/sources`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ source_url: url })
		});

		if (res.ok) {
			// ADDED: Show notification for source added
			const seriesTitle = document.getElementById('edit-title')?.value || 'Series';
			showNotification(`Source added to ${seriesTitle}`, 'source_added');
			hideAddSourceForm();
			await loadSeriesSources(currentSeriesIdForEdit);
		} else {
			const data = await res.json().catch(() => ({}));
			const errorMsg = data.error || 'Unknown error';
			
			// Since backend doesn't give specific errors, provide helpful message
			if (res.status === 500) {
				showNotification('Failed to add source - please check if it already exists or try again', 'error');
			} else if (errorMsg.toLowerCase().includes('already exists') || errorMsg.toLowerCase().includes('duplicate')) {
				showNotification('Source already exists', 'error');
			} else {
				showNotification(errorMsg, 'error');
			}
		}
	} catch (err) {
		console.error('Failed to add source:', err);
		showNotification('Network error - please try again', 'error');
	}
}

// ─── Series Settings modal: Source selector (Kenmei-style dropdown,
// plus add/remove/set-primary which Kenmei doesn't need to support) ──
const SOURCE_TYPE_LABELS = {
	mangadex: 'MangaDex', kagane: 'Kagane', atsu: 'Atsumaru', asura: 'AsuraScans', hive: 'HiveToons', flame: 'Flame Comics', thunder: 'Thunderscans', comix: 'Comix', unknown: 'Unknown'
};

function renderSourceSelector(sources) {
	const dot = document.getElementById('settings-source-dot');
	const nameEl = document.getElementById('settings-source-name');
	const chapEl = document.getElementById('settings-source-chapter');
	if (!dot || !nameEl || !chapEl) return;

	if (!sources || sources.length === 0) {
		dot.classList.add('inactive');
		nameEl.textContent = 'No source';
		chapEl.textContent = '';
		return;
	}

	const primary = sources.find(s => s.is_primary) || sources[0];
	dot.classList.remove('inactive');
	const health = sourceHealthState(primary);
	dot.classList.toggle('down', health.down);
	dot.classList.toggle('api-down', !!health.apiDown);
	dot.title = health.tip;
	nameEl.textContent = SOURCE_TYPE_LABELS[primary.source_type] || primary.source_type;
	chapEl.textContent = (currentSeriesLatestChapter !== null && currentSeriesLatestChapter !== undefined)
		? `Ch. ${currentSeriesLatestChapter}` : '';
}

// Green: the source's last fetch worked. Red: it's failing (site down,
// Cloudflare block, link gone...) - hover says how long and why. While the
// primary is red, the scan takes the chapter links from the other sources.
// Also red when the 30-minute site check found the whole site down - orange
// when only its API is down and the website still loads.
function sourceHealthState(source) {
	const failures = source.consecutive_failures || 0;
	if (source.site_down && source.site_website_up) {
		// Orange: only the site's API is down, its website still loads
		return { down: true, apiDown: true, tip: `API down - website still loads${source.site_error ? `: ${source.site_error}` : ''}` };
	}
	if (source.site_down) {
		return { down: true, tip: `Site down${source.site_error ? `: ${source.site_error}` : ''}` };
	}
	if (failures > 0) {
		return { down: true, tip: `Down - failed ${failures}x in a row${source.last_error ? `: ${source.last_error}` : ''}` };
	}
	return { down: false, tip: 'Up - last check worked' };
}

function sourceHealthDot(source) {
	const { down, apiDown, tip } = sourceHealthState(source);
	return `<span class="settings-source-dot ${down ? 'down' : ''} ${apiDown ? 'api-down' : ''}" title="${escapeHtml(tip)}"></span>`;
}

function renderSourceList(sources) {
	const list = document.getElementById('settings-source-list');
	if (!list) return;

	if (!sources || sources.length === 0) {
		list.innerHTML = '<p class="settings-cover-menu-empty">No sources linked.</p>';
		return;
	}

	list.innerHTML = sources.map(s => {
		const label = SOURCE_TYPE_LABELS[s.source_type] || s.source_type;
		return `
			<div class="settings-source-item">
				${sourceHealthDot(s)}
				<span class="settings-source-item-name">${escapeHtml(label)}</span>
				${s.is_primary ? '<span class="settings-source-item-badge">PRIMARY</span>' : ''}
				<div class="settings-source-item-actions">
					${!s.is_primary ? `
						<button type="button" class="btn-icon" data-action="primary" data-source-id="${s.id}" title="Set as primary">
							<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
								<path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 21 12 17.77 5.82 21 7 14.14l-5-4.87 6.91-1.01L12 2z"/>
							</svg>
						</button>
					` : ''}
					${isSafeUrl(s.source_url) ? `
						<a class="btn-icon" data-action="open" href="${escapeHtml(s.source_url)}" target="_blank" rel="noopener noreferrer" title="Open source">
							<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
								<path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
							</svg>
						</a>
					` : ''}
					${!s.is_primary ? `
						<button type="button" class="btn-icon danger" data-action="remove" data-source-id="${s.id}" title="Remove source">
							<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
								<path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
							</svg>
						</button>
					` : ''}
				</div>
			</div>
		`;
	}).join('');

	// A real link (middle-click / Ctrl+click / "Open in new tab" work): the
	// browser opens it, this only keeps the click from reaching the row
	list.querySelectorAll('[data-action="open"]').forEach(link => {
		link.addEventListener('click', (e) => e.stopPropagation());
	});
	list.querySelectorAll('[data-action="primary"]').forEach(btn => {
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			setSeriesSourceAsPrimary(btn.dataset.sourceId);
		});
	});
	list.querySelectorAll('[data-action="remove"]').forEach(btn => {
		btn.addEventListener('click', (e) => {
			e.stopPropagation();
			const row = btn.closest('.settings-source-item');
			if (row) showRemoveSourceConfirm(row, btn.dataset.sourceId);
		});
	});
}

// Swaps a source row into an inline "Remove this source? Cancel / Remove"
// confirm state instead of removing on the first click - matches the app's
// avoidance of native confirm() elsewhere (e.g. Manage Views' delete confirm).
function showRemoveSourceConfirm(row, sourceId) {
	row.innerHTML = `
		<span class="settings-source-confirm-text">Remove this source?</span>
		<div class="settings-source-confirm-actions">
			<button type="button" class="bookmark-form-btn bookmark-form-cancel settings-source-cancel-remove">Cancel</button>
			<button type="button" class="bookmark-form-btn bookmark-form-delete-confirm settings-source-confirm-remove">Remove</button>
		</div>
	`;
	row.querySelector('.settings-source-cancel-remove')?.addEventListener('click', async (e) => {
		e.stopPropagation();
		renderSourceList(currentSeriesSourcesPromise ? await currentSeriesSourcesPromise : []);
	});
	row.querySelector('.settings-source-confirm-remove')?.addEventListener('click', (e) => {
		e.stopPropagation();
		removeSeriesSource(sourceId);
	});
}

async function refreshSourcesUI() {
	if (!currentSeriesIdForEdit) return;
	try {
		const res = await fetch(`/api/series/${currentSeriesIdForEdit}/sources`);
		const data = await res.json();
		const sources = data.sources || [];
		currentSeriesSourcesPromise = Promise.resolve(sources);
		// Called after an immediate action (add/remove source) commits, so
		// this is a fresh server-truth baseline -- drop any staged primary
		// pick rather than risk it pointing at a source that's now gone.
		const primary = sources.find(s => s.is_primary);
		currentPrimarySourceId = primary ? primary.id : null;
		pendingPrimarySourceId = currentPrimarySourceId;
		renderSourceSelector(sources);
		renderSourceList(sources);
		updateSaveButtonState();
	} catch (e) {
		showNotification('Failed to refresh sources', 'error');
	}
}

// Makes a source primary right away, like adding/removing one (no Save
// needed) - the star button.
async function setSeriesSourceAsPrimary(sourceId) {
	if (!currentSeriesIdForEdit || !currentSeriesSourcesPromise) return;
	const seriesId = currentSeriesIdForEdit;
	try {
		const res = await fetch(`/api/series/${seriesId}/sources/${sourceId}/primary`, { method: 'POST' });
		if (!res.ok) {
			const data = await res.json().catch(() => ({}));
			showNotification(data.error || 'Failed to set primary source', 'error');
			return;
		}
		if (currentSeriesIdForEdit === seriesId) await refreshSourcesUI();
		showNotification('Primary source changed', 'edit');
		refreshSeriesCardInPlace(seriesId);
	} catch (e) {
		showNotification('Failed to set primary source', 'error');
	}
}

async function removeSeriesSource(sourceId) {
	if (!currentSeriesIdForEdit) return;
	try {
		const res = await fetch(`/api/series/${currentSeriesIdForEdit}/sources/${sourceId}`, { method: 'DELETE' });
		if (res.ok) {
			await refreshSourcesUI();
			showNotification('Source removed', 'source_removed');
			loadPage();
		} else {
			const data = await res.json().catch(() => ({}));
			showNotification(data.error || 'Failed to remove source', 'error');
		}
	} catch (e) {
		showNotification('Failed to remove source', 'error');
	}
}

// Accepts one URL or a comma-separated list (same format as the Add Series
// URL box and the extension's Y clipboard list). Added one at a time, in
// order - each add fetches that source's metadata server-side, and running
// them in parallel would race each other merging into the same series row.
async function addSeriesSource(input) {
	const urls = (input || '').split(',').map(u => u.trim()).filter(Boolean);
	if (!currentSeriesIdForEdit || urls.length === 0) return;
	let added = 0;
	const failures = [];
	for (const url of urls) {
		try {
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}/sources`, {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ source_url: url })
			});
			const data = await res.json().catch(() => ({}));
			if (res.ok) added++;
			else failures.push(data.error || 'Failed to add source');
		} catch (e) {
			failures.push('Failed to add source');
		}
	}
	if (added > 0) {
		await refreshSourcesUI();
		showNotification(added === 1 ? 'Source added' : `${added} sources added`, 'source_added');
		loadPage();
	}
	if (failures.length > 0) {
		// A single failure keeps the server's own message; several just get counted.
		showNotification(
			failures.length === 1 ? failures[0] : `${failures.length} of ${urls.length} sources failed to add`,
			'error'
		);
	}
}

// ─── Series Settings modal: Content Type + the series' own Tags ─────
// Two more staged edits, like title/cover/status -- nothing is sent until Save.
//  - Content type is series.source_type (manga / manhwa / manhua / other), what
//    the Content Type filter matches. It is NOT one of the series' source sites.
//  - Tags are the series' scraped tags (series.genres, what the Tags filter
//    uses), as that filter sees them: after the Fixes page's merges and bans,
//    so a merged tag shows once under its new name and a banned tag doesn't show
//    at all (it stays on the series, hidden). Separate from Custom Tags above.
const CONTENT_TYPE_VALUES = ['manga', 'manhwa', 'manhua', 'other'];
const SERIES_TAG_SUGGESTION_LIMIT = 40;
const CONTENT_TYPE_LABELS = { manga: 'Manga', manhwa: 'Manhwa', manhua: 'Manhua', other: 'Other' };
// The age rating the Tags filter's rating section uses ('mild' is shown as "Suggestive").
// A series can also carry 'unknown' or nothing: no button is selected then and the
// summary says "Unrated", but 'unknown' can't be chosen.
const CONTENT_RATING_VALUES = ['safe', 'mild', 'mature', 'explicit'];
const CONTENT_RATING_LABELS = { safe: 'Safe', mild: 'Suggestive', mature: 'Mature', explicit: 'Explicit' };
let pendingContentType = 'other';
let pendingContentRating = null;
let currentSeriesTags = [];      // saved tags, as fetched when the modal opened
let pendingSeriesTags = [];      // what the chips show; Save diffs it against the above
let seriesTagsLoaded = false;    // Save never sends tag changes for tags that failed to load
let seriesTagsFailed = false;    // loading them failed (the button says so instead of a count)
let seriesTagPool = [];          // every tag in the Tags filter, for suggestions
let bannedTagKeys = new Set();   // lowercased banned names -- these can't be added

const seriesTagKey = name => String(name).trim().toLowerCase();

function sortSeriesTagNames(names) {
	return [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true }));
}

// What Save has to send: tags the chips now show that weren't saved, and saved
// tags that are no longer shown.
function getSeriesTagChanges() {
	if (!seriesTagsLoaded) return { add: [], remove: [] };
	const savedKeys = new Set(currentSeriesTags.map(seriesTagKey));
	const shownKeys = new Set(pendingSeriesTags.map(seriesTagKey));
	return {
		add: pendingSeriesTags.filter(name => !savedKeys.has(seriesTagKey(name))),
		remove: currentSeriesTags.filter(name => !shownKeys.has(seriesTagKey(name)))
	};
}

function seriesTagsChanged() {
	const { add, remove } = getSeriesTagChanges();
	return add.length > 0 || remove.length > 0;
}

function contentTypeChanged() {
	return pendingContentType !== (originalSeriesValues?.source_type ?? pendingContentType);
}

function contentRatingChanged() {
	if (!originalSeriesValues) return false;
	return pendingContentRating !== (originalSeriesValues.content_rating ?? null);
}

// Rows for the suggestion list under the tag input: existing tags matching what
// was typed (prefix matches first, then alphabetical), minus ones already shown
// or banned, plus an "Add" row for a name that doesn't exist yet.
function getSeriesTagSuggestions(query, pool, shownKeys, bannedKeys, limit = SERIES_TAG_SUGGESTION_LIMIT) {
	const typed = String(query || '').trim();
	const q = seriesTagKey(typed);
	let matches = sortSeriesTagNames(pool.filter(name => {
		const key = seriesTagKey(name);
		return !shownKeys.has(key) && !bannedKeys.has(key) && (!q || key.includes(q));
	}));
	if (q) {
		matches = [
			...matches.filter(name => seriesTagKey(name).startsWith(q)),
			...matches.filter(name => !seriesTagKey(name).startsWith(q))
		];
	}
	const rows = matches.slice(0, limit).map(name => ({ name, isNew: false }));
	const exists = pool.some(name => seriesTagKey(name) === q);
	if (q && !exists && !shownKeys.has(q) && !bannedKeys.has(q)) rows.unshift({ name: typed, isNew: true });
	return rows;
}

// The tag chips inside the menu, plus the summary on the button that opens it
function renderSeriesTags(message) {
	renderSeriesTagChips(message);
	renderTypeTagsSummary();
}

function renderSeriesTagChips(message) {
	const chipsEl = document.getElementById('settings-scraped-tags-chips');
	const countEl = document.getElementById('settings-scraped-tags-count');
	if (!chipsEl) return;
	chipsEl.innerHTML = '';

	if (message) {
		const note = document.createElement('span');
		note.className = 'settings-scraped-tags-empty';
		note.textContent = message;
		chipsEl.appendChild(note);
		if (countEl) countEl.textContent = '';
		return;
	}

	const savedKeys = new Set(currentSeriesTags.map(seriesTagKey));
	const names = sortSeriesTagNames(pendingSeriesTags);
	if (!names.length) {
		const note = document.createElement('span');
		note.className = 'settings-scraped-tags-empty';
		note.textContent = 'No tags yet';
		chipsEl.appendChild(note);
	}
	for (const name of names) {
		const chip = document.createElement('span');
		chip.className = 'settings-scraped-tag' + (savedKeys.has(seriesTagKey(name)) ? '' : ' pending');
		chip.append(name);
		const remove = document.createElement('button');
		remove.type = 'button';
		remove.className = 'settings-scraped-tag-x';
		remove.textContent = '\u00d7';
		remove.title = 'Remove tag';
		remove.setAttribute('aria-label', `Remove tag ${name}`);
		remove.addEventListener('click', () => removeSeriesTag(name));
		chip.appendChild(remove);
		chipsEl.appendChild(chip);
	}
	if (countEl) countEl.textContent = names.length ? `(${names.length})` : '';
}

// Rebuild the suggestion list (and show it). refreshSeriesTagSuggestions()
// only does so if it's already open.
function renderSeriesTagSuggestions() {
	const input = document.getElementById('settings-scraped-tags-input');
	const box = document.getElementById('settings-scraped-tags-suggest');
	if (!input || !box) return;
	const shownKeys = new Set(pendingSeriesTags.map(seriesTagKey));
	const rows = getSeriesTagSuggestions(input.value, seriesTagPool, shownKeys, bannedTagKeys);
	box.innerHTML = '';
	if (!rows.length) {
		const empty = document.createElement('div');
		empty.className = 'settings-scraped-tags-suggest-empty';
		empty.textContent = 'No matching tags';
		box.appendChild(empty);
	}
	for (const row of rows) {
		const option = document.createElement('div');
		option.className = 'settings-scraped-tag-option' + (row.isNew ? ' add-new' : '');
		option.textContent = row.isNew ? `Add "${row.name}"` : row.name;
		option.addEventListener('click', () => {
			addSeriesTag(row.name);
			input.value = '';
			input.focus();
			renderSeriesTagSuggestions();
		});
		box.appendChild(option);
	}
	box.classList.remove('hidden');
}

function refreshSeriesTagSuggestions() {
	const box = document.getElementById('settings-scraped-tags-suggest');
	if (box && !box.classList.contains('hidden')) renderSeriesTagSuggestions();
}

// Stage a tag. Returns false if it was refused (empty or banned), true if it was
// added or the series already shows it -- i.e. whether the input can be cleared.
function addSeriesTag(rawName) {
	const name = String(rawName || '').trim();
	if (!name) return false;
	const key = seriesTagKey(name);
	if (bannedTagKeys.has(key)) {
		showNotification(`"${name}" is a banned tag - unban it on the Fixes page first`, 'error');
		return false;
	}
	if (pendingSeriesTags.some(tag => seriesTagKey(tag) === key)) return true;
	// Reuse the spelling of a tag that already exists ("action" -> "Action")
	pendingSeriesTags.push(seriesTagPool.find(tag => seriesTagKey(tag) === key) || name);
	renderSeriesTags();
	refreshSeriesTagSuggestions();
	updateSaveButtonState();
	return true;
}

function removeSeriesTag(name) {
	pendingSeriesTags = pendingSeriesTags.filter(tag => seriesTagKey(tag) !== seriesTagKey(name));
	renderSeriesTags();
	refreshSeriesTagSuggestions();
	updateSaveButtonState();
}

// Enter in the tag input: the best existing match, or the typed name if nothing matches
function submitSeriesTagInput() {
	const input = document.getElementById('settings-scraped-tags-input');
	if (!input) return;
	const shownKeys = new Set(pendingSeriesTags.map(seriesTagKey));
	const rows = getSeriesTagSuggestions(input.value, seriesTagPool, shownKeys, bannedTagKeys);
	const pick = rows.find(row => !row.isNew) || rows[0];
	if (addSeriesTag(pick ? pick.name : input.value)) input.value = '';
	refreshSeriesTagSuggestions();
}

function syncContentTypeUI() {
	document.querySelectorAll('#settings-type-segmented .settings-segmented-btn').forEach(btn => {
		const active = btn.dataset.value === pendingContentType;
		btn.classList.toggle('active', active);
		btn.setAttribute('aria-checked', active ? 'true' : 'false');
	});
	renderTypeTagsSummary();
}

function setPendingContentType(value) {
	if (!CONTENT_TYPE_VALUES.includes(value)) return;
	pendingContentType = value;
	syncContentTypeUI();
	updateSaveButtonState();
}

function syncContentRatingUI() {
	document.querySelectorAll('#settings-rating-segmented .settings-segmented-btn').forEach(btn => {
		const active = btn.dataset.value === pendingContentRating;
		btn.classList.toggle('active', active);
		btn.setAttribute('aria-checked', active ? 'true' : 'false');
	});
	renderTypeTagsSummary();
}

function setPendingContentRating(value) {
	if (!CONTENT_RATING_VALUES.includes(value)) return;
	pendingContentRating = value;
	syncContentRatingUI();
	updateSaveButtonState();
}

// Fetch this series' tags (and the tag list for suggestions) when the modal opens
// settingsData: openEditModal's one request for everything Series Settings
// shows - this series' tags, the banned ones and every tag (the suggestions).
function loadSeriesTagsForEdit(seriesId, settingsData) {
	seriesTagsLoaded = false;
	seriesTagsFailed = false;
	currentSeriesTags = [];
	pendingSeriesTags = [];
	seriesTagPool = [];
	bannedTagKeys = new Set();
	const input = document.getElementById('settings-scraped-tags-input');
	if (input) {
		input.value = '';
		input.disabled = true;
	}
	document.getElementById('settings-scraped-tags-suggest')?.classList.add('hidden');
	renderSeriesTags('Loading\u2026');

	return settingsData.then(data => {
		// The modal may have moved on to another series while this was loading
		if (currentSeriesIdForEdit !== seriesId) return;
		currentSeriesTags = data.tags || [];
		pendingSeriesTags = [...currentSeriesTags];
		bannedTagKeys = new Set((data.banned_tags || []).map(seriesTagKey));
		seriesTagPool = Array.isArray(data.genres) ? data.genres : [];
		seriesTagsLoaded = true;
		if (input) input.disabled = false;
		renderSeriesTags();
		updateSaveButtonState();
	}).catch(() => {
		if (currentSeriesIdForEdit !== seriesId) return;
		seriesTagsFailed = true;
		renderSeriesTags("Couldn't load this series' tags");
	});
}

// The text on the Content Type & Tags button: what the menu currently holds,
// e.g. "Manhwa · Safe · 62 tags", with the type and rating each led by their
// /stats colour dot (an unrated series gets no dot). It turns blue while
// something is unsaved.
function renderTypeTagsSummary() {
	const summary = document.getElementById('settings-typetags-summary');
	if (!summary) return;
	const count = pendingSeriesTags.length;
	const tagsText = seriesTagsFailed ? 'tags unavailable'
		: !seriesTagsLoaded ? '…'
		: `${count} tag${count === 1 ? '' : 's'}`;
	const typeText = CONTENT_TYPE_LABELS[pendingContentType] || 'Other';
	const ratingText = CONTENT_RATING_LABELS[pendingContentRating] || 'Unrated';

	// One flex item per piece (see #settings-typetags-summary in style.css)
	const part = (text, dotValue = null) => {
		const el = document.createElement('span');
		el.className = 'settings-summary-part';
		if (dotValue) {
			const dot = document.createElement('span');
			dot.className = 'settings-summary-dot';
			dot.dataset.value = dotValue;
			el.appendChild(dot);
		}
		el.appendChild(document.createTextNode(text));
		return el;
	};
	summary.replaceChildren(
		part(typeText, CONTENT_TYPE_LABELS[pendingContentType] ? pendingContentType : 'other'),
		part('·'),
		part(ratingText, CONTENT_RATING_LABELS[pendingContentRating] ? pendingContentRating : null),
		part('·'),
		part(tagsText)
	);
	document.getElementById('settings-typetags-selector')?.classList.toggle('changed', contentTypeChanged() || contentRatingChanged() || seriesTagsChanged());
}

// The menu is moved to <body> the first time it opens and positioned from the
// button's live coordinates: the modal scrolls, so a menu left inside it would
// be clipped at the modal's edge (same reason as the Custom Tags menu). It opens
// downwards unless there is clearly more room above, and never taller than the
// room it has.
function openTypeTagsMenu() {
	const menu = document.getElementById('settings-typetags-menu');
	const trigger = document.getElementById('settings-typetags-selector');
	if (!menu || !trigger) return;
	if (menu.parentElement !== document.body) {
		document.body.appendChild(menu);
		menu.classList.add('settings-typetags-menu-portal');
	}
	const rect = trigger.getBoundingClientRect();
	const width = Math.min(rect.width, window.innerWidth - 16);
	menu.style.width = `${width}px`;
	menu.style.left = `${Math.max(8, Math.min(rect.left, window.innerWidth - width - 8))}px`;
	const below = window.innerHeight - rect.bottom - 16;
	const above = rect.top - 16;
	if (below >= 320 || below >= above) {
		menu.style.top = `${rect.bottom + 4}px`;
		menu.style.bottom = 'auto';
		menu.style.maxHeight = `${Math.max(below, 200)}px`;
	} else {
		menu.style.top = 'auto';
		menu.style.bottom = `${window.innerHeight - rect.top + 4}px`;
		menu.style.maxHeight = `${Math.max(above, 200)}px`;
	}
	menu.classList.remove('hidden');
	trigger.classList.add('open');
}

function closeTypeTagsMenu() {
	document.getElementById('settings-typetags-menu')?.classList.add('hidden');
	document.getElementById('settings-typetags-selector')?.classList.remove('open');
	document.getElementById('settings-scraped-tags-suggest')?.classList.add('hidden');
}

// Event wiring for the tag input and the content type buttons (called once from
// the DOMContentLoaded block below)
function initSeriesTagsEditor() {
	const input = document.getElementById('settings-scraped-tags-input');
	const box = document.getElementById('settings-scraped-tags-suggest');
	if (input && box) {
		input.addEventListener('input', renderSeriesTagSuggestions);
		input.addEventListener('focus', renderSeriesTagSuggestions);
		input.addEventListener('blur', () => box.classList.add('hidden'));
		input.addEventListener('keydown', e => {
			if (e.key === 'Enter') {
				e.preventDefault();
				submitSeriesTagInput();
			} else if (e.key === 'Escape') {
				box.classList.add('hidden');
			}
		});
		// Keep focus in the input while a suggestion is clicked, so the blur
		// handler above doesn't hide the list before the click lands
		box.addEventListener('mousedown', e => e.preventDefault());
	}
	document.querySelectorAll('#settings-type-segmented .settings-segmented-btn').forEach(btn => {
		btn.addEventListener('click', () => setPendingContentType(btn.dataset.value));
	});
	document.querySelectorAll('#settings-rating-segmented .settings-segmented-btn').forEach(btn => {
		btn.addEventListener('click', () => setPendingContentRating(btn.dataset.value));
	});

	// The menu itself (the button that opens it is wired with the other Series
	// Settings popovers below, since they all close each other)
	const menu = document.getElementById('settings-typetags-menu');
	menu?.addEventListener('click', e => e.stopPropagation());
	menu?.addEventListener('keydown', e => {
		if (e.key === 'Escape') {
			closeTypeTagsMenu();
			document.getElementById('settings-typetags-selector')?.focus();
		}
	});
	document.getElementById('settings-typetags-done')?.addEventListener('click', closeTypeTagsMenu);
	document.addEventListener('click', e => {
		if (!menu || menu.classList.contains('hidden')) return;
		if (!menu.contains(e.target) && !document.getElementById('settings-typetags-selector')?.contains(e.target) && !menuClickStartedInside(menu)) closeTypeTagsMenu();
	});
	// Scrolling the modal would leave a fixed-position menu floating where the button was
	document.querySelector('#edit-series-modal .settings-modal')?.addEventListener('scroll', closeTypeTagsMenu, { passive: true });
}

// ─── Series Settings modal: custom Tags picker ───────────────────
function renderTagsSelectorText() {
	const textEl = document.getElementById('settings-tags-selector-text');
	if (!textEl) return;
	const names = pendingSeriesTagIds
		.map(id => allCustomTagsCache.find(t => t.id === id)?.name)
		.filter(Boolean);

	if (names.length === 0) {
		textEl.textContent = 'Choose a custom tag';
		textEl.classList.add('settings-tags-selector-muted');
	} else if (names.length === 1) {
		textEl.textContent = names[0];
		textEl.classList.remove('settings-tags-selector-muted');
	} else {
		textEl.textContent = `${names[0]} +${names.length - 1}`;
		textEl.classList.remove('settings-tags-selector-muted');
	}
}

function renderTagsList() {
	const list = document.getElementById('settings-tags-list');
	if (!list) return;

	if (allCustomTagsCache.length === 0) {
		list.innerHTML = '<p class="settings-cover-menu-empty">No tags yet -- create one below.</p>';
		return;
	}

	list.innerHTML = allCustomTagsCache.map(t => {
		const checked = pendingSeriesTagIds.includes(t.id);
		return `
			<div class="settings-tag-item ${checked ? 'checked' : ''}" data-tag-id="${t.id}">
				<span class="settings-tag-checkbox">
					${checked ? '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>' : ''}
				</span>
				<span class="settings-tag-item-name">${escapeHtml(t.name)}</span>
				<button type="button" class="btn-icon danger settings-tag-delete" data-tag-id="${t.id}" title="Delete tag">
					<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
						<path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
					</svg>
				</button>
			</div>
		`;
	}).join('');

	list.querySelectorAll('.settings-tag-item').forEach(item => {
		item.addEventListener('click', (e) => {
			if (e.target.closest('.settings-tag-delete')) return;
			toggleSeriesCustomTag(parseInt(item.dataset.tagId, 10));
		});
	});

	list.querySelectorAll('.settings-tag-delete').forEach(btn => {
		btn.addEventListener('click', async (e) => {
			e.stopPropagation();
			const tagId = parseInt(btn.dataset.tagId, 10);
			const tag = allCustomTagsCache.find(t => t.id === tagId);
			if (!(await showConfirmDialog({
					title: `Delete the tag "${tag ? tag.name : ''}"?`,
					message: 'This removes it from every series, not just this one.',
					confirmText: 'Delete',
					danger: true
				}))) return;

			try {
				const res = await fetch(`/api/custom-tags/${tagId}`, { method: 'DELETE' });
				if (res.ok) {
					allCustomTagsCache = allCustomTagsCache.filter(t => t.id !== tagId);
					// Deleting the tag globally is immediate and independent of
					// Save -- scrub it from both the baseline and the staged
					// selection so it can't linger as a false "pending change".
					currentSeriesTagIds = currentSeriesTagIds.filter(id => id !== tagId);
					pendingSeriesTagIds = pendingSeriesTagIds.filter(id => id !== tagId);
					renderTagsList();
					renderTagsSelectorText();
					updateSaveButtonState();
					if (typeof loadCustomTagsFilterSection === 'function') loadCustomTagsFilterSection();
					if (typeof loadMobileCustomTagsFilterSection === 'function') loadMobileCustomTagsFilterSection();
				} else {
					showNotification('Failed to delete tag', 'error');
				}
			} catch (err) {
				showNotification('Failed to delete tag', 'error');
			}
		});
	});
}

// Selecting/deselecting which tags apply to this series only stages the
// change locally (like title/chapter) -- committed on Save, unlike tag
// creation/deletion which are immediate global actions.
function toggleSeriesCustomTag(tagId) {
	pendingSeriesTagIds = pendingSeriesTagIds.includes(tagId)
		? pendingSeriesTagIds.filter(id => id !== tagId)
		: [...pendingSeriesTagIds, tagId];
	renderTagsList();
	renderTagsSelectorText();
	updateSaveButtonState();
}

async function createAndApplyCustomTag(name) {
	if (!currentSeriesIdForEdit || !name) return;
	try {
		const res = await fetch('/api/custom-tags', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name })
		});
		const data = await res.json().catch(() => ({}));
		if (res.ok) {
			if (!allCustomTagsCache.find(t => t.id === data.id)) {
				allCustomTagsCache = [...allCustomTagsCache, { id: data.id, name: data.name }]
					.sort((a, b) => a.name.localeCompare(b.name));
			}
			// The tag itself is created immediately, but applying it to this
			// series is staged like any other tag selection -- Save required.
			toggleSeriesCustomTag(data.id);
			if (typeof loadCustomTagsFilterSection === 'function') loadCustomTagsFilterSection();
			if (typeof loadMobileCustomTagsFilterSection === 'function') loadMobileCustomTagsFilterSection();
		} else {
			showNotification(data.error || 'Failed to create tag', 'error');
		}
	} catch (err) {
		showNotification('Failed to create tag', 'error');
	}
}

// ─── Bulk Edit: custom Tags ──────────────────────────────────────
// Each tag is shown tri-state across the selection: 'all' (every selected
// series has it), 'none', or 'mixed'. Clicking cycles all/none, plus back
// to mixed for a tag that started mixed (= leave it as it is). Nothing is
// written until Apply, which only touches the series that need changing.
const bulkTagsState = {
	loaded: false,
	seriesTags: new Map(), // series id -> Set of tag ids
	original: new Map(),   // tag id -> 'all' | 'none' | 'mixed'
	target: new Map()
};

// Runs fn over items a few at a time, so a big selection doesn't fire
// hundreds of requests at the server at once.
// Bulk Mark as Read / status / delete send their per-series requests this
// many at a time - one after another, 50 series meant 50-100 round trips in
// a row. The server still applies them one by one (one DB lock).
const BULK_REQUEST_LIMIT = 4;

async function runLimited(items, fn, limit = 6) {
	const results = [];
	let next = 0;
	const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
		while (next < items.length) {
			const i = next++;
			results[i] = await fn(items[i]);
		}
	});
	await Promise.all(workers);
	return results;
}

async function openBulkTagsModal() {
	const list = document.getElementById('bulk-tags-list');
	const applyBtn = document.getElementById('btn-bulk-tags-apply');
	bulkTagsState.loaded = false;
	bulkTagsState.seriesTags = new Map();
	bulkTagsState.original = new Map();
	bulkTagsState.target = new Map();
	applyBtn.disabled = true;
	list.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';

	const ids = Array.from(bulkState.selectedIds);
	try {
		const [tags, perSeries] = await Promise.all([
			fetch('/api/custom-tags').then(r => r.ok ? r.json() : Promise.reject()),
			runLimited(ids, id => fetch(`/api/series/${id}/custom-tags`)
				.then(r => r.ok ? r.json() : Promise.reject()))
		]);
		allCustomTagsCache = tags;
		ids.forEach((id, i) => bulkTagsState.seriesTags.set(id, new Set(perSeries[i].tag_ids || [])));
	} catch (err) {
		list.innerHTML = '<p class="settings-cover-menu-empty">Failed to load tags -- close and try again.</p>';
		return;
	}

	allCustomTagsCache.forEach(t => {
		let have = 0;
		bulkTagsState.seriesTags.forEach(set => { if (set.has(t.id)) have++; });
		const state = have === 0 ? 'none' : have === ids.length ? 'all' : 'mixed';
		bulkTagsState.original.set(t.id, state);
		bulkTagsState.target.set(t.id, state);
	});
	bulkTagsState.loaded = true;
	renderBulkTagsList();
}

function renderBulkTagsList() {
	const list = document.getElementById('bulk-tags-list');
	if (!list) return;

	if (allCustomTagsCache.length === 0) {
		list.innerHTML = '<p class="settings-cover-menu-empty">No tags yet -- create one below.</p>';
	} else {
		list.innerHTML = allCustomTagsCache.map(t => {
			const state = bulkTagsState.target.get(t.id) || 'none';
			const mark = state === 'all'
				? '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>'
				: state === 'mixed'
					? '<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M6 12h12"/></svg>'
					: '';
			return `
				<div class="settings-tag-item ${state === 'all' ? 'checked' : ''} ${state === 'mixed' ? 'mixed' : ''}" data-tag-id="${t.id}">
					<span class="settings-tag-checkbox">${mark}</span>
					<span class="settings-tag-item-name">${escapeHtml(t.name)}</span>
					<button type="button" class="btn-icon danger settings-tag-delete" data-tag-id="${t.id}" title="Delete tag">
						<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
							<path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
						</svg>
					</button>
				</div>
			`;
		}).join('');

		list.querySelectorAll('.settings-tag-item').forEach(item => {
			item.addEventListener('click', (e) => {
				if (e.target.closest('.settings-tag-delete')) return;
				cycleBulkTag(parseInt(item.dataset.tagId, 10));
			});
		});
		list.querySelectorAll('.settings-tag-delete').forEach(btn => {
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				deleteBulkTag(parseInt(btn.dataset.tagId, 10));
			});
		});
	}

	const changed = [...bulkTagsState.target].some(([id, s]) => bulkTagsState.original.get(id) !== s);
	document.getElementById('btn-bulk-tags-apply').disabled = !changed;
}

function cycleBulkTag(tagId) {
	const current = bulkTagsState.target.get(tagId) || 'none';
	let next;
	if (current === 'mixed') next = 'all';
	else if (current === 'all') next = 'none';
	else next = bulkTagsState.original.get(tagId) === 'mixed' ? 'mixed' : 'all';
	bulkTagsState.target.set(tagId, next);
	renderBulkTagsList();
}

async function createBulkTag(name) {
	try {
		const res = await fetch('/api/custom-tags', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ name })
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) {
			showNotification(data.error || 'Failed to create tag', 'error');
			return;
		}
		if (!allCustomTagsCache.find(t => t.id === data.id)) {
			allCustomTagsCache = [...allCustomTagsCache, { id: data.id, name: data.name }]
				.sort((a, b) => a.name.localeCompare(b.name));
			bulkTagsState.original.set(data.id, 'none');
		}
		// Typing a tag's name means "put this on them" -- also when the name
		// matched an existing tag (create is idempotent by name)
		bulkTagsState.target.set(data.id, 'all');
		renderBulkTagsList();
		if (typeof loadCustomTagsFilterSection === 'function') loadCustomTagsFilterSection();
		if (typeof loadMobileCustomTagsFilterSection === 'function') loadMobileCustomTagsFilterSection();
	} catch (err) {
		showNotification('Failed to create tag', 'error');
	}
}

// Deleting a tag is immediate and global (same as the Series Settings
// trash button) -- it also drops out of any staged Apply.
async function deleteBulkTag(tagId) {
	const tag = allCustomTagsCache.find(t => t.id === tagId);
	if (!(await showConfirmDialog({
			title: `Delete the tag "${tag ? tag.name : ''}"?`,
			message: 'This removes it from every series, not just the selected ones.',
			confirmText: 'Delete',
			danger: true
		}))) return;

	try {
		const res = await fetch(`/api/custom-tags/${tagId}`, { method: 'DELETE' });
		if (!res.ok) {
			showNotification('Failed to delete tag', 'error');
			return;
		}
		allCustomTagsCache = allCustomTagsCache.filter(t => t.id !== tagId);
		bulkTagsState.original.delete(tagId);
		bulkTagsState.target.delete(tagId);
		bulkTagsState.seriesTags.forEach(set => set.delete(tagId));
		renderBulkTagsList();
		if (typeof loadCustomTagsFilterSection === 'function') loadCustomTagsFilterSection();
		if (typeof loadMobileCustomTagsFilterSection === 'function') loadMobileCustomTagsFilterSection();
	} catch (err) {
		showNotification('Failed to delete tag', 'error');
	}
}

async function applyBulkTags() {
	const applyBtn = document.getElementById('btn-bulk-tags-apply');
	if (!bulkTagsState.loaded || applyBtn.disabled) return;
	applyBtn.disabled = true;

	const addIds = [];
	const removeIds = [];
	bulkTagsState.target.forEach((state, tagId) => {
		if (state === bulkTagsState.original.get(tagId) || state === 'mixed') return;
		(state === 'all' ? addIds : removeIds).push(tagId);
	});

	// One request for the whole change, so the server can log it as a single
	// bulk entry that the Activity Log undoes in one go
	try {
		const res = await fetch('/api/series/custom-tags/bulk', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({
				series_ids: [...bulkTagsState.seriesTags.keys()],
				add_tag_ids: addIds,
				remove_tag_ids: removeIds
			})
		});
		const data = await res.json().catch(() => ({}));
		if (!res.ok) {
			showNotification(data.error || 'Failed to update custom tags - try again', 'error');
			applyBtn.disabled = false;
			return;
		}
		showNotification(`Custom tags updated on ${data.changed_series} series`, 'edit');
	} catch (err) {
		showNotification('Failed to update custom tags - try again', 'error');
		applyBtn.disabled = false;
		return;
	}

	document.getElementById('bulk-tags-modal').classList.add('hidden');
	exitBulkMode();
	loadPage();
}

// ─── Bulk Edit: Check for New Chapters ───────────────────────────
// Runs the same per-series check-now as Series Settings, a few at a time
// (each one can take a while, and Kagane's are serialised server-side
// anyway). Bulk mode is left straight away so the page stays usable
// while the checks run.
async function bulkCheckNow() {
	const ids = Array.from(bulkState.selectedIds);
	if (ids.length === 0) return;
	exitBulkMode();
	showNotification(`Checking ${ids.length} series for new chapters...`, 'edit');

	const results = await runLimited(ids, id =>
		fetch(`/api/series/${id}/check-now`, { method: 'POST' })
			.then(r => r.ok ? r.json() : null)
			.catch(() => null), 4);

	const failCount = results.filter(r => !r).length;
	const newCount = results.filter(r => r && r.latest_after != null && r.latest_after !== r.latest_before).length;
	const found = newCount > 0 ? `${newCount} with new chapters` : 'no new chapters';
	if (failCount > 0) {
		showNotification(`Checked ${ids.length - failCount}/${ids.length} series, ${found} (${failCount} failed - try again)`, 'error');
	} else {
		showNotification(`Checked ${ids.length} series, ${found}`, 'read');
	}
	loadPage();
}

// ─── Skeleton Card Creation ──────────────────────────────────────
// Mobile cards hide .card-info entirely (title is overlaid on the cover
// instead, see renderSeriesCard) -- skip that content block here too, or
// the skeleton shows a block of lines the real card never has on mobile,
// and the whole area collapses away the instant real data loads in.
function createSkeletonCard() {
	const skeleton = document.createElement('div');
	skeleton.className = 'skeleton-card';
	skeleton.innerHTML = isMobileDevice() ? `
		<div class="skeleton-cover"></div>
	` : `
		<div class="skeleton-cover"></div>
		<div class="skeleton-content">
			<div class="skeleton-line title"></div>
			<div class="skeleton-line subtitle"></div>
			<div class="skeleton-line buttons"></div>
			<div class="skeleton-line btn-bottom"></div>
		</div>
	`;
	return skeleton;
}

// ─── Lazy Loading Image Observer ─────────────────────────────────
// The address to show a cover from. Since 2026-11 MangaDex sends the
// browser's own requests to uploads.mangadex.org to a bot check, so its
// covers come through the tracker instead (/mangadex-cover/ in api.py).
// Only for showing: the real MangaDex URL is still what gets saved.
// MangaDex also serves every cover 256 and 512px wide (<cover>.512.jpg),
// a fraction of the original's 500-800 KB: pass size for one of those.
function displayCoverUrl(url, size) {
	const match = /^https:\/\/uploads\.mangadex\.org\/covers\/([^/]+)\/([^/?#]+\.(jpe?g|png|gif|webp))$/i.exec(url || '');
	if (!match) return url;
	const file = size && !/\.(256|512)\.jpg$/i.test(match[2]) ? `${match[2]}.${size}.jpg` : match[2];
	return `/mangadex-cover/${match[1]}/${file}`;
}

// 512px still looks sharp at card size on a 2x screen. The card falls back
// to the original if that one ever fails.
function cardCoverUrl(url) {
	return displayCoverUrl(url, 512);
}

const imageObserver = new IntersectionObserver((entries) => {
	entries.forEach(entry => {
		if (entry.isIntersecting) {
			const img = entry.target;
			const src = img.dataset.src;
			if (src) {
				img.classList.add('loading');
				img.src = src;
				img.onload = () => {
					img.classList.remove('loading');
					img.classList.add('loaded');
				};
				img.onerror = () => {
					const full = img.dataset.fullSrc;
					if (full && full !== src && img.src !== new URL(full, location.href).href) {
						img.src = full;
						return;
					}
					img.onerror = null;
					img.classList.remove('loading');
					img.src = '/static/placeholder.png';
				};
				imageObserver.unobserve(img);
			}
		}
	});
}, {
	// Covers start loading well before they scroll into view (a page is 50
	// cards), so they're there when you get to them instead of popping in.
	rootMargin: '1500px 0px'
});

// ─── Missing Chapters ────────────────────────────────────────
// Whole-number chapters absent between the lowest and highest chapter a
// series has: 1, 2, 3, 5, 6 -> chapter 4 is missing. Returns
// [{ from, to, before, after }] - from..to is the missing run, before/after
// the chapters either side of it. A decimal chapter (2.1, 2.2, Kagane's
// 12.01 specials) counts as being in its whole-number slot, so 1, 2.1, 2.2, 3
// has nothing missing. Nothing before the first or after the last chapter
// counts (a source that starts at chapter 20 isn't "missing" 1-19), and
// oneshots aren't part of a numbered run so they're skipped.
function findMissingChapterGaps(chapters) {
	// whole-number slot -> lowest and highest chapter number sitting in it
	const slots = new Map();
	for (const ch of chapters || []) {
		const n = Number(ch.chapter_number);
		if (ch.is_oneshot || !Number.isFinite(n)) continue;
		const slot = slots.get(Math.floor(n));
		if (!slot) slots.set(Math.floor(n), { lowest: n, highest: n });
		else {
			slot.lowest = Math.min(slot.lowest, n);
			slot.highest = Math.max(slot.highest, n);
		}
	}
	const sorted = [...slots.keys()].sort((a, b) => a - b);
	const gaps = [];
	for (let i = 1; i < sorted.length; i++) {
		if (sorted[i] - sorted[i - 1] > 1) {
			gaps.push({
				from: sorted[i - 1] + 1,
				to: sorted[i] - 1,
				// The real chapters either side, so 1, 2.1, 2.2, 4 reads
				// "between 2.2 and 4" rather than naming a chapter 2 that
				// doesn't exist as such.
				before: slots.get(sorted[i - 1]).highest,
				after: slots.get(sorted[i]).lowest
			});
		}
	}
	return gaps;
}

// Tooltip lines for the card's warning icon, e.g. "Ch. 4 (between 3 and 5)".
// A series with dozens of gaps would make a tooltip taller than the cover,
// so only the first few are listed and the rest are counted.
const MISSING_CHAPTER_GAPS_SHOWN = 6;
function describeMissingChapterGaps(gaps) {
	const total = gaps.reduce((sum, g) => sum + (g.to - g.from + 1), 0);
	const lines = gaps.slice(0, MISSING_CHAPTER_GAPS_SHOWN).map(g => {
		const range = g.from === g.to ? `Ch. ${g.from}` : `Ch. ${g.from}–${g.to}`;
		return `${range} (between ${g.before} and ${g.after})`;
	});
	const hidden = gaps.length - MISSING_CHAPTER_GAPS_SHOWN;
	if (hidden > 0) lines.push(`…and ${hidden} more gap${hidden === 1 ? '' : 's'}`);
	return { title: `${total} chapter${total === 1 ? '' : 's'} missing`, lines };
}

// The warning icon is a button so the mobile tap handlers (which ignore taps
// on buttons) don't treat a tap on it as a tap on the card. Tapping opens the
// tooltip there, since touch has no hover; touching anywhere else closes it.
// touchstart is listened for as well as click because a tap on a mobile card
// preventDefault()s its touchend, which suppresses the click entirely.
// The card's Notes pill (renderCardNoteFlag) works the same way.
const CARD_TIP_FLAGS = '.missing-chapters-flag, .card-note-flag';
function closeMissingChapterTips(e) {
	if (e.target.closest && e.target.closest(CARD_TIP_FLAGS)) return;
	if (e.type === 'click' && lastMouseDownTarget?.closest?.('.missing-chapters-flag.open, .card-note-flag.open')) return;
	document.querySelectorAll('.missing-chapters-flag.open, .card-note-flag.open').forEach(f => f.classList.remove('open'));
}
document.addEventListener('click', closeMissingChapterTips);
document.addEventListener('touchstart', closeMissingChapterTips, { passive: true });

// ─── Card Rendering ──────────────────────────────────────────
function renderSeriesCard(series, chapters = null) {
	const initialCurrent = parseFloat(series.current_chapter);
	const isNotStarted = (initialCurrent === -1);
	const card = document.createElement('div');
	card.className = 'series-card fade-in';
	card.dataset.seriesId = series.id;
	let releaseText = '';
	if (series.latest_release) {
		const releaseDate = new Date(series.latest_release);
		const diffMs = Date.now() - releaseDate.getTime();
		const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
		const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
		if (diffDays > 0) releaseText = `${diffDays}d ago`;
		else if (diffHours > 0) releaseText = `${diffHours}h ago`;
		else releaseText = 'Just now';
	}
	const cleanCoverUrl = (series.cover_protected_url || series.cover_url || '/static/placeholder.png').replace(/\s+/g, '');
	// Single quotes inside: it goes in a src="..." attribute, where double
	// quotes ended it early - the broken src then showed placeholder.png
	// (the "no cover" image) on every card whose cover hadn't loaded yet.
	const placeholderUrl = "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 221 331'%3E%3Crect fill='%231a2436' width='221' height='331'/%3E%3C/svg%3E";
	card.innerHTML = `
<div class="series-cover-container">
<div class="series-checkbox">
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
<path d="M9 16.17L4.83 12l-1.42 1.41L9 19 21 7l-1.41-1.41z"/>
</svg>
</div>
<div class="card-cover-badges"></div>
<img class="series-cover loading" src="${placeholderUrl}" data-src="${cardCoverUrl(cleanCoverUrl)}" data-full-src="${displayCoverUrl(cleanCoverUrl)}" decoding="async" referrerpolicy="no-referrer" onerror="this.src='/static/placeholder.png'">
${releaseText ? `<div class="last-release">${releaseText}</div>` : ''}
${isMobileDevice() ? `<div class="mobile-card-title"><span>${escapeHtml(series.title)}</span></div>` : ''}
</div>
<div class="card-info">
<div class="card-title" title="Click to copy title">${escapeHtml(series.title)}</div>
<div class="card-chapters">
<span class="chapter-not-started">Loading...</span>
<span class="chapter-not-started">Loading...</span>
</div>
<div class="card-button-groups">
<div class="button-group single-group">
<button class="btn-set" title="Settings">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
</svg>
</button>
<button class="btn-search-google" title="Search Next Chapter">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<circle cx="12" cy="12" r="10"></circle>
<path d="M2 12h20"></path>
<path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"></path>
</svg>
</button>
<button class="btn-source" title="Go to Source">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<path d="M15 3h6v6"></path>
<path d="M10 14 21 3"></path>
<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"></path>
</svg>
</button>
<button class="btn-dec" title="Previous">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<path d="M5 12h14"></path>
</svg>
</button>
<span class="inc-wrap">
<button class="btn-inc" title="Next">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<path d="M5 12h14"></path>
<path d="M12 5v14"></path>
</svg>
</button>
<span class="inc-max-popup">
<button type="button" class="btn-inc-max" title="Jump to latest chapter">
<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<path d="m6 17 5-5-5-5"></path>
<path d="m13 17 5-5-5-5"></path>
</svg>
Max
</button>
</span>
</span>
<button class="btn-accept" title="Confirm">
<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
<path d="M18 6 7 17l-5-5"></path>
<path d="m22 10-7.5 7.5L13 16"></path>
</svg>
</button>
</div>
</div>
<div class="card-buttons-bottom">
<button class="btn-next">Loading...</button>
</div>
</div>
`;
	const btnSet = card.querySelector('.btn-set');
	const btnSearchGoogle = card.querySelector('.btn-search-google');
	const btnSource = card.querySelector('.btn-source');
	const btnDec = card.querySelector('.btn-dec');
	const btnInc = card.querySelector('.btn-inc');
	const btnAccept = card.querySelector('.btn-accept');
	const btnNext = card.querySelector('.btn-next');
	// Declared this early because updateButtonState() can run synchronously
	// from the chapters IIFE below (when chapters are passed in).
	let holdInterval = null;
	let holdTimeout = null;

	function makeChapterComparator(useVolume) {
		return (a, b) => {
			if (useVolume) {
				const volA = getVolumeKey(a.volume);
				const volB = getVolumeKey(b.volume);
				if (volA[0] !== volB[0]) return volA[0] - volB[0];
				if (volA[0] === 1) {
					if (volA[1] !== volB[1]) return volA[1] - volB[1];
				} else {
					if (volA[1] !== volB[1]) return volA[1].localeCompare(volB[1]);
				}
				return a.chapter_number - b.chapter_number;
			} else {
				return a.chapter_number - b.chapter_number;
			}
		};
	}

	// Chapter/source URLs come from tracked external sources, not from the
	// user -- reject anything that isn't a plain http(s) link (e.g. a
	// javascript: URI) before it ever reaches an href, on top of escaping it
	// for the HTML attribute itself.
	function safeHref(url) {
		if (isSafeUrl(url)) {
			return escapeHtml(url);
		}
		return '#';
	}

	function formatChapterLabel(chapterData, useVolume) {
		if (chapterData.is_oneshot) {
			return 'Oneshot';
		}
		if (useVolume && chapterData.volume) {
			return `Ch.${chapterData.chapter_number} (Vol.${escapeHtml(chapterData.volume)})`;
		}
		return `Ch.${chapterData.chapter_number}`;
	}

	(async () => {
		try {
			// Use provided chapters or fetch if not available
			let chaptersData;
			if (chapters !== null) {
				chaptersData = chapters;
			} else {
				const res = await fetch(`/api/series/${series.id}/chapters`);
				chaptersData = res.ok ? await res.json() : [];
			}
			
			const hasAnyNullVolume = chaptersData.some(ch => ch.volume == null || ch.volume === '');
			const useVolumeSorting = !hasAnyNullVolume;
			const comparator = makeChapterComparator(useVolumeSorting);
			const sortedChapters = [...chaptersData].sort(comparator);
			card.sortedChapters = sortedChapters;
			card.useVolumeSorting = useVolumeSorting;
			let pendingIndex = -1;
			let pendingChapterNumber = null;
			let pendingHasExactMatch = false;
			if (isNotStarted) {
			pendingIndex = -1;
			} else {
				const targetNum = initialCurrent;
				pendingChapterNumber = targetNum;
				const matches = sortedChapters
					.map((ch, idx) => ({ ch, idx }))
					.filter(item => item.ch.chapter_number === targetNum);
				if (matches.length === 0) {
					// No chapter tracked with this exact number -- happens when
					// current_chapter was set manually ahead of (or into a gap
					// in) what's actually been scraped. Fall back to whichever
					// tracked chapter is the highest one at or below the target,
					// so the card reads as "caught up" instead of "not started"
					// until a chapter past the target actually gets tracked.
					// pendingHasExactMatch stays false so updateChapterDisplay()
					// knows to show the literal manually-set number instead of
					// whatever chapter this fallback index actually points to.
					let fallbackIdx = -1;
					let fallbackChapterNum = -Infinity;
					sortedChapters.forEach((ch, idx) => {
						if (ch.chapter_number <= targetNum && ch.chapter_number >= fallbackChapterNum) {
							fallbackChapterNum = ch.chapter_number;
							fallbackIdx = idx;
						}
					});
					pendingIndex = fallbackIdx;
				} else if (matches.length === 1) {
					pendingIndex = matches[0].idx;
					pendingHasExactMatch = true;
				} else {
					pendingHasExactMatch = true;
					if (useVolumeSorting) {
						const best = matches.reduce((a, b) => {
							const volA = a.ch.volume ? parseFloat(a.ch.volume) || 0 : 0;
							const volB = b.ch.volume ? parseFloat(b.ch.volume) || 0 : 0;
							return volB > volA ? b : a;
						});
						pendingIndex = best.idx;
					} else {
						pendingIndex = matches[0].idx;
					}
				}
			}
			card.pendingIndex = pendingIndex;
			card.originalIndex = pendingIndex;
			card.pendingChapterNumber = pendingChapterNumber;
			card.pendingHasExactMatch = pendingHasExactMatch;
			updateMissingChaptersFlag(chaptersData);
			updateUnreadBadge();
			updateChapterDisplay();
			updateButtonState();
		} catch (e) {
			console.error('Chapter fetch failed:', e);
			card.sortedChapters = [];
			card.useVolumeSorting = false;
			card.pendingIndex = -1;
			updateChapterDisplay();
			updateButtonState();
		}
	})();

	// "Notes" pill right of the unread count when the series has a note;
	// hover (or tap, on touch) shows it, rendered like the note dialog's
	// Preview. The tooltip is the pill's next sibling for the CSS.
	function renderCardNoteFlag() {
		const badges = card.querySelector('.card-cover-badges');
		badges.querySelectorAll('.card-note-flag, .card-note-tip').forEach(el => el.remove());
		const note = (series.notes || '').trim();
		if (!note) return;

		const flag = document.createElement('button');
		flag.type = 'button';
		flag.className = 'card-note-flag';
		flag.setAttribute('aria-label', `Note: ${note}`);
		flag.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="M16 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V8Z"/>
<path d="M15 3v4a2 2 0 0 0 2 2h4"/>
</svg><span>Notes</span>`;

		const tip = document.createElement('div');
		tip.className = 'card-note-tip note-markdown';
		tip.setAttribute('role', 'tooltip');
		tip.innerHTML = renderNoteMarkdown(note);

		flag.addEventListener('click', (e) => {
			e.stopPropagation();
			const wasOpen = flag.classList.contains('open');
			document.querySelectorAll('.missing-chapters-flag.open, .card-note-flag.open').forEach(f => f.classList.remove('open'));
			if (!wasOpen) flag.classList.add('open');
		});

		badges.appendChild(flag);
		badges.appendChild(tip);
	}
	renderCardNoteFlag();

	// Yellow warning at the cover's top right when the series is missing
	// chapters in between - hover (or tap, on touch) for which ones.
	function updateMissingChaptersFlag(chaptersData) {
		const coverContainer = card.querySelector('.series-cover-container');
		coverContainer.querySelectorAll('.missing-chapters-flag, .missing-chapters-tip').forEach(el => el.remove());

		const gaps = findMissingChapterGaps(chaptersData);
		// Lets the CSS shift the selection checkbox over to make room.
		card.classList.toggle('has-missing-chapters', gaps.length > 0);
		if (gaps.length === 0) return;
		const { title, lines } = describeMissingChapterGaps(gaps);

		const flag = document.createElement('button');
		flag.type = 'button';
		flag.className = 'missing-chapters-flag';
		flag.setAttribute('aria-label', `${title}: ${lines.join(', ')}`);
		flag.innerHTML = `<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3"/>
<path d="M12 9v4"/>
<path d="M12 17h.01"/>
</svg>`;

		// A sibling of the button (not a child) so it can span the cover's
		// width instead of being squeezed into the space left of the icon.
		const tip = document.createElement('div');
		tip.className = 'missing-chapters-tip';
		tip.setAttribute('role', 'tooltip');
		const heading = document.createElement('div');
		heading.className = 'missing-chapters-tip-title';
		heading.textContent = title;
		tip.appendChild(heading);
		lines.forEach(text => {
			const line = document.createElement('div');
			line.textContent = text;
			tip.appendChild(line);
		});

		flag.addEventListener('click', (e) => {
			e.stopPropagation();
			const wasOpen = flag.classList.contains('open');
			document.querySelectorAll('.missing-chapters-flag.open').forEach(f => f.classList.remove('open'));
			if (!wasOpen) flag.classList.add('open');
		});

		coverContainer.appendChild(flag);
		coverContainer.appendChild(tip);
	}

	function updateUnreadBadge() {
		const sorted = card.sortedChapters || [];
		const pendingIndex = card.pendingIndex;
		const badges = card.querySelector('.card-cover-badges');
		const existingBadge = badges.querySelector('.unread-badge');
		if (existingBadge) existingBadge.remove();
		let unreadCount = 0;
		if (sorted.length > 0) {
			const numeric = sorted.filter(ch => !ch.is_oneshot);
			if (numeric.length > 0) {
				if (pendingIndex === -1) {
					unreadCount = numeric.length;
				} else {
					unreadCount = sorted.slice(pendingIndex + 1).filter(ch => !ch.is_oneshot).length;
				}
			} else if (pendingIndex === -1) {
				unreadCount = sorted.length;
			}
		}
		if (unreadCount > 0) {
			const badge = document.createElement('div');
			badge.className = 'unread-badge';
			badge.textContent = String(unreadCount);
			badges.insertBefore(badge, badges.firstChild);
		}
	}

	function updateChapterDisplay() {
		const sorted = card.sortedChapters || [];
		const useVolume = card.useVolumeSorting;
		// A manually-set chapter with no exact tracked match still shows its
		// literal number (not the fallback index's chapter, and not "Not
		// started") as long as the card is still showing that original state
		// -- once the user starts clicking +/-, they're browsing the real
		// tracked list and normal index-based display takes back over.
		const showingManualFallback = card.pendingChapterNumber != null
			&& !card.pendingHasExactMatch
			&& card.pendingIndex === card.originalIndex;
		const isNowNotStarted = (card.pendingIndex === -1) && !showingManualFallback;
		let currentHtml;
		if (showingManualFallback) {
			currentHtml = `<span class="chapter-link" title="Manually set -- not yet tracked from a source">Ch.${card.pendingChapterNumber}</span>`;
		} else if (isNowNotStarted) {
			currentHtml = `<span class="chapter-not-started">Not started</span>`;
		} else {
			const currentCh = sorted[card.pendingIndex];
			if (currentCh) {
				const label = formatChapterLabel(currentCh, useVolume);
				currentHtml = `<a href="${safeHref(currentCh.chapter_url)}" target="_blank" class="chapter-link">${label}</a>`;
			} else {
				currentHtml = `<span class="chapter-not-started">Ch.? (invalid)</span>`;
			}
		}
		let latestHtml;
		if (sorted.length === 0) {
			latestHtml = `<span class="chapter-not-started">Ch. ?</span>`;
		} else {
			const latestCh = sorted[sorted.length - 1];
			const label = formatChapterLabel(latestCh, useVolume);
			latestHtml = `<a href="${safeHref(latestCh.chapter_url)}" target="_blank" class="chapter-link">${label}</a>`;
		}
		card.querySelector('.card-chapters').innerHTML = `${currentHtml}${latestHtml}`;
		
		// FIX: Get the button container and replace the entire button
		const buttonContainer = card.querySelector('.card-buttons-bottom');
		if (!buttonContainer) return; // Safety check
		
		const oldBtn = buttonContainer.querySelector('.btn-next');
		if (!oldBtn) return; // Safety check
		
		// Create new button element
		const newBtn = document.createElement('button');
		newBtn.className = 'btn-next';

		// Avoid the autoscroll cursor on middle-click eating the auxclick
		// handlers below (added once here since it applies to both branches).
		newBtn.addEventListener('mousedown', (e) => {
			if (e.button === 1) e.preventDefault();
		});

		if (sorted.length === 0) {
			newBtn.textContent = 'No chapters';
			newBtn.disabled = true;
		} else if (isNowNotStarted) {
			const firstToRead = sorted[0];
			const label = formatChapterLabel(firstToRead, useVolume);
			newBtn.textContent = `Continue to ${label}`;
			newBtn.disabled = false;
			
			// Handle left-click
			newBtn.addEventListener('click', (e) => {
				e.preventDefault();
				if (isSafeUrl(firstToRead.chapter_url)) window.open(firstToRead.chapter_url, '_blank');
			});

			// Handle middle-click
			newBtn.addEventListener('auxclick', (e) => {
				if (e.button === 1) {
					e.preventDefault();
					if (isSafeUrl(firstToRead.chapter_url)) window.open(firstToRead.chapter_url, '_blank');
				}
			});
		} else {
			if (card.pendingIndex < sorted.length - 1) {
				const nextCh = sorted[card.pendingIndex + 1];
				const label = formatChapterLabel(nextCh, useVolume);
				newBtn.textContent = `Continue to ${label}`;
				newBtn.disabled = false;
				
				// Handle left-click
				newBtn.addEventListener('click', (e) => {
					e.preventDefault();
					if (isSafeUrl(nextCh.chapter_url)) window.open(nextCh.chapter_url, '_blank');
				});

				// Handle middle-click
				newBtn.addEventListener('auxclick', (e) => {
					if (e.button === 1) {
						e.preventDefault();
						if (isSafeUrl(nextCh.chapter_url)) window.open(nextCh.chapter_url, '_blank');
					}
				});
			} else {
				newBtn.textContent = 'No new chapter';
				newBtn.disabled = true;
			}
		}
		
		// Replace the button
		buttonContainer.replaceChild(newBtn, oldBtn);
	}

	function updateButtonState() {
		const hasChanged = card.pendingIndex !== card.originalIndex;
		btnAccept.disabled = !hasChanged;
		// Grey out -/+ at the ends. A disabled button never gets its
		// mouseup/mouseleave, so kill any hold-repeat that just hit the end.
		const sorted = card.sortedChapters || [];
		const atStart = card.pendingIndex === -1;
		const atEnd = card.pendingIndex >= sorted.length - 1;
		if ((atStart && !btnDec.disabled) || (atEnd && !btnInc.disabled)) stopHoldRepeat();
		btnDec.disabled = atStart;
		btnInc.disabled = atEnd;
	}

	// Hold-to-repeat functionality (timers declared up by the button lookups)
	function startHoldRepeat(callback, initialDelay = 500, repeatInterval = 100) {
	// Clear any existing intervals
	if (holdInterval) clearInterval(holdInterval);
	if (holdTimeout) clearTimeout(holdTimeout);
	
	// Wait for initial delay, then start repeating
	holdTimeout = setTimeout(() => {
		callback(); // Execute first time after delay
		holdInterval = setInterval(callback, repeatInterval);
	}, initialDelay);
	}

	function stopHoldRepeat() {
	if (holdInterval) {
		clearInterval(holdInterval);
		holdInterval = null;
	}
	if (holdTimeout) {
		clearTimeout(holdTimeout);
		holdTimeout = null;
	}
	}

	// REPLACE the existing btnDec.addEventListener('click', ...) with:
	btnDec.addEventListener('mousedown', (e) => {
	e.preventDefault();
	startHoldRepeat(() => {
		if (card.pendingIndex === -1) {
		// Already at "Not started", do nothing
		} else if (card.pendingIndex === 0) {
		card.pendingIndex = -1;
		} else {
		card.pendingIndex--;
		}
		updateChapterDisplay();
		updateButtonState();
	}, 300, 50);
	});

	// Add click handler for single clicks
	btnDec.addEventListener('click', (e) => {
	e.preventDefault();
	if (card.pendingIndex === -1) {
		// Already at "Not started", do nothing
	} else if (card.pendingIndex === 0) {
		card.pendingIndex = -1;
	} else {
		card.pendingIndex--;
	}
	updateChapterDisplay();
	updateButtonState();
	});

	btnDec.addEventListener('mouseup', stopHoldRepeat);
	btnDec.addEventListener('mouseleave', stopHoldRepeat);

	// REPLACE the existing btnInc.addEventListener('click', ...) with:
	btnInc.addEventListener('mousedown', (e) => {
	e.preventDefault();
	startHoldRepeat(() => {
		const sorted = card.sortedChapters || [];
		if (sorted.length === 0) return;
		if (card.pendingIndex === -1) {
		card.pendingIndex = 0;
		} else if (card.pendingIndex < sorted.length - 1) {
		card.pendingIndex++;
		}
		updateChapterDisplay();
		updateButtonState();
	}, 300, 50);
	});

	// Add click handler for single clicks
	btnInc.addEventListener('click', (e) => {
	e.preventDefault();
	const sorted = card.sortedChapters || [];
	if (sorted.length === 0) return;
	if (card.pendingIndex === -1) {
		card.pendingIndex = 0;
	} else if (card.pendingIndex < sorted.length - 1) {
		card.pendingIndex++;
	}
	updateChapterDisplay();
	updateButtonState();
	});

	btnInc.addEventListener('mouseup', stopHoldRepeat);
	btnInc.addEventListener('mouseleave', stopHoldRepeat);

	// Hover popup over "+" (desktop only, see .inc-max-popup): stages the
	// latest chapter just like +, so it still needs the ✓ to save.
	card.querySelector('.btn-inc-max').addEventListener('click', (e) => {
		e.preventDefault();
		const sorted = card.sortedChapters || [];
		if (sorted.length === 0) return;
		card.pendingIndex = sorted.length - 1;
		updateChapterDisplay();
		updateButtonState();
	});

	// Also add touch support for mobile devices
	btnDec.addEventListener('touchstart', (e) => {
	e.preventDefault();
	startHoldRepeat(() => {
		if (card.pendingIndex === -1) {
		// Already at "Not started", do nothing
		} else if (card.pendingIndex === 0) {
		card.pendingIndex = -1;
		} else {
		card.pendingIndex--;
		}
		updateChapterDisplay();
		updateButtonState();
	}, 300, 50);
	});

	btnDec.addEventListener('touchend', stopHoldRepeat);
	btnDec.addEventListener('touchcancel', stopHoldRepeat);

	btnInc.addEventListener('touchstart', (e) => {
	e.preventDefault();
	startHoldRepeat(() => {
		const sorted = card.sortedChapters || [];
		if (sorted.length === 0) return;
		if (card.pendingIndex === -1) {
		card.pendingIndex = 0;
		} else if (card.pendingIndex < sorted.length - 1) {
		card.pendingIndex++;
		}
		updateChapterDisplay();
		updateButtonState();
	}, 300, 50);
	});

	btnInc.addEventListener('touchend', stopHoldRepeat);
	btnInc.addEventListener('touchcancel', stopHoldRepeat);

	// Updates the card in place instead of reloading the whole grid - the
	// saved chapter is exactly what pendingIndex already points at, so
	// there's nothing to re-fetch, just commit it as the new baseline.
	function applyAcceptedChapter(newChapterNumber) {
		series.current_chapter = newChapterNumber;
		card.originalIndex = card.pendingIndex;
		updateUnreadBadge();
		updateChapterDisplay();
		updateButtonState();
	}

	btnAccept.addEventListener('click', () => {
		if (card.pendingIndex === -1) {
			saveChapter(series.id, -1, series.current_chapter).then(res => {
				if (res.ok) applyAcceptedChapter(-1);
				else showNotification('Failed to save chapter - check your connection and try again', 'error');
			}).catch(() => showNotification('Failed to save chapter', 'error'));
		} else {
			const ch = card.sortedChapters[card.pendingIndex];
			saveChapter(series.id, ch.chapter_number, series.current_chapter).then(res => {
				if (res.ok) applyAcceptedChapter(ch.chapter_number);
				else showNotification('Failed to save chapter - check your connection and try again', 'error');
			}).catch(() => showNotification('Failed to save chapter', 'error'));
		}
	});
	btnSet.addEventListener('click', () => openEditModal(series));
	// Start loading its Series Settings before the click: straight away on
	// the Edit button, after a short rest on the card (not for every card
	// the mouse crosses). Mouse only - a phone has no hover.
	let settingsPrefetchTimer = null;
	card.addEventListener('pointerenter', (e) => {
		if (e.pointerType !== 'mouse') return;
		settingsPrefetchTimer = setTimeout(() => prefetchSeriesSettings(series.id), 300);
	});
	card.addEventListener('pointerleave', () => clearTimeout(settingsPrefetchTimer));
	btnSet.addEventListener('pointerenter', (e) => {
		if (e.pointerType === 'mouse') prefetchSeriesSettings(series.id);
	});
	
	// *** UPDATED: Use auxclick for proper middle-click detection ***
	// Avoid the autoscroll cursor on middle-click eating the auxclick below
	// (same fix already used for import_kenmei.html's "All" button).
	btnSearchGoogle.addEventListener('mousedown', (e) => {
		if (e.button === 1) e.preventDefault();
	});

	// Googles the chapter after whatever the card currently shows (the same
	// manual-fallback rule as updateChapterDisplay: a manually-set number
	// with no tracked match counts until the user starts clicking +/-).
	function openNextChapterSearch() {
		const sorted = card.sortedChapters || [];
		const showingManualFallback = card.pendingChapterNumber != null
			&& !card.pendingHasExactMatch
			&& card.pendingIndex === card.originalIndex;
		let current = -1;
		if (showingManualFallback) current = card.pendingChapterNumber;
		else if (card.pendingIndex !== -1 && sorted[card.pendingIndex]) current = sorted[card.pendingIndex].chapter_number;
		const query = encodeURIComponent(`${series.title} chapter ${searchChapterAfter(current)}`);
		window.open(`https://www.google.com/search?q=${query}`, '_blank');
	}

	// Search Google button - handle left-click
	btnSearchGoogle.addEventListener('click', (e) => {
		e.preventDefault();
		openNextChapterSearch();
	});

	// Search Google button - handle middle-click
	btnSearchGoogle.addEventListener('auxclick', (e) => {
		if (e.button === 1) { // Middle click
			e.preventDefault();
			openNextChapterSearch();
		}
	});
	
	// Avoid the autoscroll cursor on middle-click eating the auxclick below.
	btnSource.addEventListener('mousedown', (e) => {
		if (e.button === 1) e.preventDefault();
	});

	// Go to Source button - handle left-click
	btnSource.addEventListener('click', (e) => {
		e.preventDefault();
		let sourceUrl = series.source_url;
		if (pendingSourceChanges.primarySourceId && currentSeriesIdForEdit === series.id) {
			const container = document.getElementById('sources-list');
			if (container) {
				const primaryEl = container.querySelector('.source-item.primary');
				if (primaryEl) {
					sourceUrl = primaryEl.querySelector('.source-url').textContent;
				}
			}
		}
		if (isSafeUrl(sourceUrl)) window.open(sourceUrl, '_blank');
	});

	// Go to Source button - handle middle-click
	btnSource.addEventListener('auxclick', (e) => {
		if (e.button === 1) { // Middle click
			e.preventDefault();
			let sourceUrl = series.source_url;
			if (pendingSourceChanges.primarySourceId && currentSeriesIdForEdit === series.id) {
				const container = document.getElementById('sources-list');
				if (container) {
					const primaryEl = container.querySelector('.source-item.primary');
					if (primaryEl) {
						sourceUrl = primaryEl.querySelector('.source-url').textContent;
					}
				}
			}
			if (isSafeUrl(sourceUrl)) window.open(sourceUrl, '_blank');
		}
	});
	
	const checkbox = card.querySelector('.series-checkbox');
	checkbox.addEventListener('click', (e) => {
		e.stopPropagation();
		toggleCardSelection(series.id);
	});
	card.addEventListener('click', (e) => {
		if (e.target.closest('button') || e.target.closest('a')) return;
		if (bulkState.isBulkMode) {
			toggleCardSelection(series.id);
		}
	});

	const titleEl = card.querySelector('.card-title');
	titleEl.addEventListener('click', async (e) => {
		if (bulkState.isBulkMode) return; // let the card's own handler toggle selection
		e.stopPropagation();
		const copied = await copyTextToClipboard(series.title);
		showNotification(copied ? `Copied "${series.title}" to clipboard` : 'Failed to copy to clipboard', copied ? 'copy' : 'error');
	});

	// Setup lazy loading for cover image
	const coverImg = card.querySelector('.series-cover');
	if (coverImg && coverImg.dataset.src) {
		imageObserver.observe(coverImg);
	}
	
	return card;
}

// ─── Page Loading & Pagination ───────────────────────────────
function renderPagination(current, total, status, sort) {
	const paginationTop = document.getElementById('pagination');
	const paginationBottom = document.getElementById('pagination-bottom');
	closePageJumpPopover();
	if (total <= 1) {
		paginationTop.innerHTML = '';
		paginationBottom.innerHTML = '';
		paginationTop.style.display = 'none';
		paginationBottom.style.display = 'none';
		return;
	}

	paginationTop.style.display = '';
	paginationBottom.style.display = '';

	function renderNav() {
		const nav = document.createElement('nav');
		nav.className = 'relative z-0 inline-flex shadow-sm rounded-md';
		const prevBtn = document.createElement('a');
		prevBtn.className = 'left-chevron px-3 py-1 flex items-center justify-center';
		prevBtn.href = 'javascript:void(0)';
		if (current <= 1) {
			prevBtn.classList.add('cursor-not-allowed', 'opacity-50');
		} else {
			prevBtn.addEventListener('click', () => {
				state.page = current - 1;
				loadPage();
			});
		}
		const prevSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		prevSvg.setAttribute('viewBox', '0 0 20 20');
		prevSvg.setAttribute('fill', 'currentColor');
		prevSvg.classList.add('w-5', 'h-5');
		const prevPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		prevPath.setAttribute('fill-rule', 'evenodd');
		prevPath.setAttribute('d', 'M12.707 5.293a1 1 0 010 1.414L9.414 10l3.293 3.293a1 1 0 01-1.414 1.414l-4-4a1 1 0 010-1.414l4-4a1 1 0 011.414 0z');
		prevPath.setAttribute('clip-rule', 'evenodd');
		prevSvg.appendChild(prevPath);
		prevBtn.appendChild(prevSvg);
		nav.appendChild(prevBtn);
		const delta = 2;
		let start = Math.max(1, current - delta);
		let end = Math.min(total, current + delta);
		const pages = [];
		if (start > 1) {
			pages.push(1);
			if (start > 2) pages.push('gap');
		}
		for (let i = start; i <= end; i++) {
			pages.push(i);
		}
		if (end < total) {
			if (end < total - 1) pages.push('gap');
			pages.push(total);
		}
		pages.forEach(page => {
			if (page === 'gap') {
				const gap = document.createElement('a');
				gap.className = 'gap gap-jump px-3 py-1 flex items-center justify-center cursor-pointer';
				gap.href = 'javascript:void(0)';
				gap.textContent = '…';
				gap.title = 'Go to page…';
				gap.addEventListener('click', (e) => {
					e.stopPropagation();
					openPageJumpPopover(gap, total);
				});
				nav.appendChild(gap);
			} else {
				const pageBtn = document.createElement('a');
				pageBtn.className = '-ml-px px-3 py-1 flex items-center justify-center cursor-pointer';
				pageBtn.textContent = String(page);
				pageBtn.href = 'javascript:void(0)';
				if (page === current) {
					pageBtn.classList.add('page__current');
				} else {
					pageBtn.addEventListener('click', () => {
						state.page = page;
						loadPage();
					});
				}
				nav.appendChild(pageBtn);
			}
		});
		const nextBtn = document.createElement('a');
		nextBtn.className = 'right-chevron px-3 py-1 flex items-center justify-center';
		nextBtn.href = 'javascript:void(0)';
		if (current >= total) {
			nextBtn.classList.add('cursor-not-allowed', 'opacity-50');
		} else {
			nextBtn.addEventListener('click', () => {
				state.page = current + 1;
				loadPage();
			});
		}
		const nextSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
		nextSvg.setAttribute('viewBox', '0 0 20 20');
		nextSvg.setAttribute('fill', 'currentColor');
		nextSvg.classList.add('w-5', 'h-5');
		const nextPath = document.createElementNS('http://www.w3.org/2000/svg', 'path');
		nextPath.setAttribute('fill-rule', 'evenodd');
		nextPath.setAttribute('d', 'M7.293 14.707a1 1 0 010-1.414L10.586 10 7.293 6.707a1 1 0 011.414-1.414l4 4a1 1 0 010 1.414l-4 4a1 1 0 01-1.414 0z');
		nextPath.setAttribute('clip-rule', 'evenodd');
		nextSvg.appendChild(nextPath);
		nextBtn.appendChild(nextSvg);
		nav.appendChild(nextBtn);
		return nav;
	}
	paginationTop.innerHTML = '';
	paginationBottom.innerHTML = '';
	paginationTop.appendChild(renderNav());
	paginationBottom.appendChild(renderNav());
}

// Small "go to page" box anchored under a pagination "…" gap. Portaled to
// <body> so the pagination bar can't clip it; Enter/Go jumps, Esc or a
// click outside closes it.
function closePageJumpPopover() {
	const existing = document.getElementById('page-jump-popover');
	if (!existing) return;
	existing._cleanup?.();
	existing.remove();
}

function openPageJumpPopover(anchor, total) {
	const wasOpenHere = document.getElementById('page-jump-popover')?._anchor === anchor;
	closePageJumpPopover();
	if (wasOpenHere) return;

	const pop = document.createElement('div');
	pop.id = 'page-jump-popover';
	pop._anchor = anchor;
	pop.innerHTML = `
		<label class="page-jump-label" for="page-jump-input">Go to page</label>
		<div class="page-jump-row">
			<input id="page-jump-input" type="number" inputmode="numeric" min="1" max="${total}" step="1" placeholder="1–${total}" autocomplete="off" />
			<button type="button" class="page-jump-go">Go</button>
		</div>
		<div class="page-jump-hint">Between 1 and ${total}</div>
	`;
	document.body.appendChild(pop);

	const input = pop.querySelector('input');
	const hint = pop.querySelector('.page-jump-hint');

	const place = () => {
		const r = anchor.getBoundingClientRect();
		const pw = pop.offsetWidth;
		const ph = pop.offsetHeight;
		let left = r.left + r.width / 2 - pw / 2;
		left = Math.max(8, Math.min(left, window.innerWidth - pw - 8));
		// Open below the gap, or above it when there's no room (bottom bar).
		let top = r.bottom + 6;
		if (top + ph > window.innerHeight - 8) top = r.top - ph - 6;
		pop.style.left = `${left}px`;
		pop.style.top = `${Math.max(8, top)}px`;
	};
	place();

	const go = () => {
		const n = Number(input.value);
		if (!Number.isInteger(n) || n < 1 || n > total) {
			pop.classList.add('invalid');
			hint.textContent = `Enter a page between 1 and ${total}`;
			input.focus();
			input.select();
			return;
		}
		closePageJumpPopover();
		if (n !== state.page) {
			state.page = n;
			loadPage();
		}
	};

	input.addEventListener('input', () => {
		pop.classList.remove('invalid');
		hint.textContent = `Between 1 and ${total}`;
	});
	input.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); go(); }
		else if (e.key === 'Escape') { e.preventDefault(); closePageJumpPopover(); }
	});
	pop.querySelector('.page-jump-go').addEventListener('click', go);

	const onDocDown = (e) => {
		if (!pop.contains(e.target) && e.target !== anchor) closePageJumpPopover();
	};
	// Follow the gap rather than closing on scroll: focusing the input on a
	// phone scrolls the page when the keyboard opens.
	const onScrollOrResize = () => {
		if (!anchor.isConnected) closePageJumpPopover();
		else place();
	};
	document.addEventListener('mousedown', onDocDown, true);
	document.addEventListener('touchstart', onDocDown, true);
	window.addEventListener('resize', onScrollOrResize);
	window.addEventListener('scroll', onScrollOrResize, true);
	pop._cleanup = () => {
		document.removeEventListener('mousedown', onDocDown, true);
		document.removeEventListener('touchstart', onDocDown, true);
		window.removeEventListener('resize', onScrollOrResize);
		window.removeEventListener('scroll', onScrollOrResize, true);
	};

	input.focus();
}

// Fetch and render the source-health indicator (btn-source-alert): lights
// up with a count of series that have a source stuck failing 3+ scheduler
// scans in a row.
let sourceHealthList = [];
let sourceHealthOutages = []; // sites with many failing series: one row each
const sourceHealthExpanded = new Set(); // outage rows left open (kept across the 30s refresh)
let sourceHealthCount = 0;
const SOURCE_HEALTH_TYPE_LABELS = {
	mangadex: 'MangaDex', kagane: 'Kagane', atsu: 'Atsumaru', asura: 'AsuraScans', hive: 'HiveToons', flame: 'Flame Comics', thunder: 'Thunderscans', comix: 'Comix', unknown: 'Unknown'
};

async function updateSourceHealth() {
	try {
		const res = await fetch('/api/source-health');
		if (!res.ok) return;
		const { count, sources, outages } = await res.json();
		sourceHealthList = sources || [];
		sourceHealthOutages = outages || [];
		sourceHealthCount = count || 0;
		renderSourceHealthUI();
	} catch (e) {
		// silent fail
	}
}

// Re-applies the last-fetched health state to whichever badge/list elements
// currently exist in the DOM. Needed on its own (not just inside
// updateSourceHealth's fetch callback) because the mobile header is built by
// JS after this module's first DOMContentLoaded fetch already ran - without
// this, the mobile panel would stay blank until the next 30s poll.
function renderSourceHealthUI() {
	['source-health-count', 'mobile-source-health-count'].forEach(id => {
		const badge = document.getElementById(id);
		if (!badge) return;
		if (sourceHealthCount > 0) {
			badge.textContent = sourceHealthCount;
			badge.style.display = 'inline';
		} else {
			badge.style.display = 'none';
		}
	});
	renderSourceHealthPanel();
}

function renderSourceHealthPanel() {
	[
		{ listId: 'source-health-list', panelId: 'source-health-panel' },
		{ listId: 'mobile-source-health-list', panelId: 'mobile-source-health-panel' }
	].forEach(({ listId, panelId }) => renderSourceHealthList(listId, panelId));
}

function renderSourceHealthList(listId, panelId) {
	const list = document.getElementById(listId);
	if (!list) return;
	if (sourceHealthList.length === 0 && sourceHealthOutages.length === 0) {
		list.innerHTML = '<p class="source-health-empty">All sources healthy.</p>';
		return;
	}
	const itemHtml = s => `
		<button type="button" class="source-health-item" data-source-id="${s.source_id}">
			<div class="source-health-item-title">${escapeHtml(s.series_title)}</div>
			<div class="source-health-item-meta">${escapeHtml(SOURCE_HEALTH_TYPE_LABELS[s.source_type] || s.source_type)} — failed ${s.consecutive_failures}x in a row</div>
			${s.last_error ? `<div class="source-health-item-error" title="${escapeHtml(s.last_error)}">${escapeHtml(s.last_error)}</div>` : ''}
		</button>
	`;
	// A site that's down is one row ("Atsumaru looks down - 1,800 series"),
	// its series listed only when expanded. Their chapters keep coming from
	// each series' other sources meanwhile (MangaScheduler.scan_series).
	// The site check also says when only the site's API is down while its
	// website still loads (site_health.py) - shown orange.
	const outagesHtml = sourceHealthOutages.map(o => {
		const label = SOURCE_HEALTH_TYPE_LABELS[o.source_type] || o.source_type;
		const apiOnly = o.confirmed && o.website_up;
		const title = apiOnly ? `${label}'s API is down` : `${label} ${o.confirmed ? 'is down' : 'looks down'}`;
		return `
			<div class="source-health-outage${apiOnly ? ' api-down' : ''}">
				<button type="button" class="source-health-item source-health-outage-head" data-outage="${escapeHtml(o.source_type)}" aria-expanded="false">
					<div class="source-health-item-title">${escapeHtml(title)}</div>
					${apiOnly ? '<div class="source-health-item-note">The website still loads — only chapter fetching is failing</div>' : ''}
					<div class="source-health-item-meta">${o.series_count.toLocaleString()} series ${o.confirmed ? 'use it' : 'failing'} — their other sources are used meanwhile</div>
					${o.last_error ? `<div class="source-health-item-error" title="${escapeHtml(o.last_error)}">${escapeHtml(o.last_error)}</div>` : ''}
				</button>
				<div class="source-health-outage-list hidden"></div>
			</div>
		`;
	}).join('');
	list.innerHTML = outagesHtml + sourceHealthList.map(itemHtml).join('');

	const setOutageOpen = (head, open) => {
		const box = head.nextElementSibling;
		box.classList.toggle('hidden', !open);
		head.setAttribute('aria-expanded', String(open));
		if (open) sourceHealthExpanded.add(head.dataset.outage);
		else sourceHealthExpanded.delete(head.dataset.outage);
		if (open && !box.dataset.filled) {
			// Filled on first open - can be thousands of rows
			const outage = sourceHealthOutages.find(o => o.source_type === head.dataset.outage);
			box.innerHTML = (outage?.sources || []).map(itemHtml).join('')
				|| '<p class="source-health-empty">None of its series has failed yet.</p>';
			box.dataset.filled = '1';
			bindSourceHealthItems(box);
		}
	};
	list.querySelectorAll('.source-health-outage-head').forEach(head => {
		if (sourceHealthExpanded.has(head.dataset.outage)) setOutageOpen(head, true);
		head.addEventListener('click', (e) => {
			e.stopPropagation();
			setOutageOpen(head, head.getAttribute('aria-expanded') !== 'true');
		});
	});
	bindSourceHealthItems(list);

	function bindSourceHealthItems(container) {
		container.querySelectorAll(':scope > .source-health-item, :scope .source-health-outage-list > .source-health-item').forEach(item => {
			if (item.dataset.bound) return;
			item.dataset.bound = '1';
			item.addEventListener('click', () => openSourceHealthSeries(item.dataset.sourceId));
		});
	}

	// Clicking a row surfaces that series via the existing search filter
	// (rather than duplicating Series Settings' own source-management UI
	// here) - the user picks it up from there. Also clears every other
	// filter (status, rating, tags, etc.) so a series sitting outside the
	// currently-applied status/rating doesn't stay hidden despite matching
	// the search text - status and rating are set to the series' own
	// values, everything else is cleared entirely.
	function openSourceHealthSeries(sourceId) {
		const s = sourceHealthList.find(x => String(x.source_id) === sourceId)
			|| sourceHealthOutages.flatMap(o => o.sources || []).find(x => String(x.source_id) === sourceId);
		if (!s) return;

		applyFilterBookmarkState({
			status: s.status || 'reading',
			sort: state.sort,
			dir: state.dir,
			type: [], genre: [], rating: [], pubStatus: [], readableOn: [], customTags: []
		});

		const searchInput = document.getElementById('search-input');
		const mobileSearch = document.getElementById('mobile-search-input');
		if (searchInput) searchInput.value = s.series_title;
		if (mobileSearch) mobileSearch.value = s.series_title;

		document.getElementById(panelId)?.classList.add('hidden');
		loadPage();
	}
}

// updateUnreadErrorCount() itself now lives in notifications.js (loaded on
// every page, not just the dashboard) so every page's nav badge stays in
// sync - it's still called from here (see createMobileHeader()) to reapply
// the already-known count as soon as the mobile header's badge element exists.

// A search that found nothing: the server may send back the closest titles
// (typos, spelling variants). Shown as buttons under "No series found."
function renderSearchSuggestions(grid, suggestions) {
	if (!Array.isArray(suggestions) || suggestions.length === 0) return;

	const box = document.createElement('div');
	box.className = 'search-suggestions';
	const label = document.createElement('span');
	label.className = 'search-suggestions-label';
	label.textContent = 'Did you mean:';
	box.appendChild(label);

	suggestions.forEach((suggestion) => {
		const chip = document.createElement('button');
		chip.type = 'button';
		chip.className = 'search-suggestion-chip';
		chip.textContent = suggestion.title;
		chip.addEventListener('click', () => applySearchSuggestion(suggestion.title));
		box.appendChild(chip);
	});
	// keep the "No series found." line and the suggestions together
	grid.querySelector(':scope > p')?.classList.add('has-suggestions');
	grid.appendChild(box);
}

// A title search that found nothing in the library at all (not even hidden
// by a filter): offer to look it up on the sources instead - the Add
// modal's search, with that title, so the link found can be pasted right in.
// On mobile it saves the title to Save for Later instead.
function renderSourceSearchOffer(grid, query) {
	if (!query || /^(https?:\/\/|www\.)|\.(org|com|moe|to|xyz)\//i.test(query)) return;
	if (grid.querySelector('.search-hidden-matches')) return;
	const saveForLater = isMobileDevice();
	if (!saveForLater && typeof window.searchSourcesForTitle !== 'function') return;

	const box = document.createElement('div');
	box.className = 'search-source-offer';
	const text = document.createElement('span');
	text.textContent = 'Not in your library?';
	box.appendChild(text);
	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'search-suggestion-chip';
	if (saveForLater) {
		button.textContent = `Save "${query}" for later`;
		button.addEventListener('click', async () => {
			button.disabled = true;
			if (await saveLaterItem(query, '')) button.textContent = `Saved "${query}" for later`;
			else button.disabled = false;
		});
	} else {
		button.textContent = `Search the sources for "${query}"`;
		button.title = 'Opens the Add Series search on every source';
		button.addEventListener('click', () => window.searchSourcesForTitle(query));
	}
	box.appendChild(button);

	grid.querySelector(':scope > p')?.classList.add('has-suggestions');
	grid.appendChild(box);
}

// A search that matched series the Status and/or (usually default)
// Mature/Explicit rating filter is hiding ("3 more in Completed, 1 in Plan
// to Read (Mature). Search all statuses?"). hidden is the server's list of
// {status, rating, count} combos -- grouped by both together because a
// series can be hidden by a status mismatch AND an excluded rating at the
// same time (a Plan to Read series tagged Mature, with the default status
// filter and the default rating exclusion both active, matches neither
// dimension alone -- checking status in isolation found nothing for it,
// which is why this used to show no hint at all). With no results this
// sits under "No series found."; with some, above the cards.
function renderHiddenMatches(grid, hidden, hasResults) {
	const includeRatings = state.rating.filter(r => r.mode === 'include').map(r => r.name);
	const excludeRatings = state.rating.filter(r => r.mode === 'exclude').map(r => r.name);
	const isRatingHiding = (rating) => {
		if (!rating) return false;
		if (includeRatings.length > 0) return !includeRatings.includes(rating);
		return excludeRatings.includes(rating);
	};

	// The other filters hiding a match ('filtered' from the server), named
	// as the toolbar names them
	const activeFilterNames = [
		state.genre?.length && 'Tags',
		state.customTags?.length && 'Custom Tags',
		state.type?.length && 'Type',
		state.pubStatus?.length && 'Publication Status',
		state.readableOn?.length && 'Readable On'
	].filter(Boolean);

	const rows = (hidden || [])
		.slice()
		.sort((a, b) => b.count - a.count)
		.filter(r => r.count > 0)
		.map(({ status, rating, count, filtered }) => ({
			count,
			// null out whichever dimension isn't actually why it's hidden,
			// per the CURRENT client-side filter state (the response may be
			// a beat stale if the filters changed right as it arrived)
			status: (state.status !== 'all' && status !== state.status) ? status : null,
			rating: isRatingHiding(rating) ? rating : null,
			filtered: Boolean(filtered) && activeFilterNames.length > 0
		}))
		.filter(r => r.status || r.rating || r.filtered);
	if (rows.length === 0) return;

	const statusChanged = rows.some(r => r.status);
	const ratingsToShow = [...new Set(rows.filter(r => r.rating).map(r => r.rating))];
	const filtersHiding = rows.some(r => r.filtered);
	const filterLabel = activeFilterNames.length === 1
		? `the ${activeFilterNames[0]} filter`
		: `your ${activeFilterNames.join(' / ')} filters`;

	let firstStatusShown = false;
	const parts = rows.map(({ status, rating, count, filtered }) => {
		const bits = [];
		if (status) {
			const more = (!firstStatusShown && hasResults) ? 'more ' : '';
			firstStatusShown = true;
			bits.push(`${more}in ${STATUS_LABELS_FOR_BOOKMARKS[status] || status}`);
		}
		if (rating) bits.push(`tagged ${CONTENT_RATING_LABELS[rating] || rating}`);
		if (filtered) bits.push(`${!bits.length && hasResults ? 'more ' : ''}hidden by ${filterLabel}`);
		return `${count} ${bits.join(', ')}`;
	});

	const box = document.createElement('div');
	box.className = 'search-hidden-matches' + (hasResults ? '' : ' no-results');
	const text = document.createElement('span');
	text.textContent = parts.join(', ') + '.';
	box.appendChild(text);

	const button = document.createElement('button');
	button.type = 'button';
	button.className = 'search-suggestion-chip';
	if (ratingsToShow.length > 0 || filtersHiding) {
		// A plain status switch is one click via the Status dropdown's own
		// "All" option (searchAllStatuses), but dropping a rating exclusion
		// or the other filters has no such single control to reuse, so this
		// drives them all through applyFilterBookmarkState directly.
		button.textContent = 'Show anyway';
		button.addEventListener('click', () => showHiddenMatches(statusChanged, ratingsToShow, filtersHiding));
	} else {
		button.textContent = 'Search all statuses';
		button.addEventListener('click', searchAllStatuses);
	}
	box.appendChild(button);

	if (hasResults) {
		grid.prepend(box);
	} else {
		grid.querySelector(':scope > p')?.classList.add('has-suggestions');
		grid.appendChild(box);
	}
}

// "Show anyway" from renderHiddenMatches: switches to All Statuses and/or
// drops the given ratings' exclude entries (same effect as unchecking them
// down to neutral in the Tags dropdown) and/or clears the tag, custom tag,
// type, publication status and readable-on filters, keeping the search
// text and everything else as-is.
function showHiddenMatches(includeAllStatuses, ratingsToInclude, clearFilters = false) {
	const fs = captureCurrentFilterState();
	if (includeAllStatuses) fs.status = 'all';
	if (ratingsToInclude.length > 0) {
		fs.rating = fs.rating.filter(r => !ratingsToInclude.includes(r.name));
	}
	if (clearFilters) {
		fs.genre = [];
		fs.customTags = [];
		fs.type = [];
		fs.pubStatus = [];
		fs.readableOn = [];
	}
	applyFilterBookmarkState(fs);
	state.page = 1;
	loadPage();
}

// Same as picking "All Statuses" in the Status dropdown (which keeps the
// dropdown's label in step and reloads), with the search left as typed.
function searchAllStatuses() {
	const option = document.querySelector('#filter-status-container .option-item[data-value="all"]');
	if (option) {
		option.click();
		return;
	}
	state.status = 'all';
	state.page = 1;
	loadPage();
}

// Put a suggested title into the search box(es) and search for it. Both the
// desktop and the mobile box are set - loadPage() reads whichever has text.
function applySearchSuggestion(title) {
	const desktopSearch = document.getElementById('search-input');
	const mobileSearch = document.getElementById('mobile-search-input');
	if (desktopSearch) desktopSearch.value = title;
	if (mobileSearch) mobileSearch.value = title;
	document.querySelectorAll('.search-clear-btn').forEach(btn => btn.classList.add('show'));
	state.page = 1;
	loadPage();
}

// ─── Load Page (Main Logic) ───────────────────────────────────
// Refreshes one series' card without reloading the whole grid - used after
// Series Settings Save, which can touch title/cover/status/chapter/tags/
// primary source all at once, so (unlike btnAccept, which already knows
// the exact new value) this re-fetches that one series fresh and either
// replaces its card or removes it if it no longer matches the active
// status tab - other filters (search/genre/etc.) aren't re-checked, so a
// card that no longer matches one of those may linger until the next
// natural reload, which is an acceptable rare edge case here.
async function refreshSeriesCardInPlace(seriesId) {
	try {
		const res = await fetch(`/api/series/${seriesId}`);
		if (!res.ok) { loadPage(); return; }
		const freshSeries = await res.json();

		if (Array.isArray(state.allSeries)) {
			const idx = state.allSeries.findIndex(s => s.id === seriesId);
			if (idx !== -1) state.allSeries[idx] = freshSeries;
		}

		const oldCard = document.querySelector(`.series-card[data-series-id="${seriesId}"]`);
		if (!oldCard) return; // not on the current page/filter view - nothing to update

		if (state.status !== 'all' && freshSeries.status !== state.status) {
			oldCard.remove();
			return;
		}

		const newCard = renderSeriesCard(freshSeries);
		oldCard.replaceWith(newCard);
	} catch (e) {
		loadPage(); // fall back to a full reload on any unexpected error
	}
}

async function loadPage() {
	const seq = ++loadPageSeq;
	isLoadingPage = true;

	// Every filter/sort interaction ends up calling loadPage(), so this is
	// the one place that reliably catches "current filters no longer match
	// the active bookmark" without hooking every individual control.
	updateBookmarkUpdateButtonState();

	const { page, status, sort, dir, type, genre, rating, pubStatus, readableOn } = state;

	// FIX: Check both desktop and mobile search inputs
	const desktopSearch = document.getElementById('search-input');
	const mobileSearch = document.getElementById('mobile-search-input');
	const searchQuery = (desktopSearch?.value || mobileSearch?.value || '').trim();
	
	const iconEl = document.getElementById('sort-direction-icon');
	if (iconEl) {
		iconEl.innerHTML = SORT_ICONS[dir];
	}
	const sortBtn = document.getElementById('btn-sort-direction');
	if (sortBtn) {
		sortBtn.onclick = () => {
			state.dir = state.dir === 'asc' ? 'desc' : 'asc';
			loadPage();
		};
	}
	
	// Show skeleton cards immediately
	const seriesGrid = document.getElementById('series-grid');
	const isInitialLoad = !state.hasLoadedOnce;
	const skeletonCount = isInitialLoad ? 12 : 6;
	
	// Clear grid and show skeletons
	seriesGrid.innerHTML = '';
	for (let i = 0; i < skeletonCount; i++) {
		seriesGrid.appendChild(createSkeletonCard());
	}

	// #pagination only reserves visible space (padding) once
	// renderPagination() knows there's more than one page -- hide it
	// proactively while its total-pages count is still unknown, instead
	// of leaving whatever visibility it was left at from the previous
	// load, so skeletons don't get an extra gap above them that the
	// eventual loaded cards (single page) won't have.
	const paginationTop = document.getElementById('pagination');
	if (paginationTop) paginationTop.style.display = 'none';
	
	// Scroll to top smoothly on pagination
	if (state.page !== state.lastPage && state.lastPage !== undefined) {
		window.scrollTo({ top: 0, behavior: 'smooth' });
	}
	state.lastPage = state.page;
	
	let url = `/api/series?page=${page}&per_page=50&status=${encodeURIComponent(status)}&sort=${encodeURIComponent(sort)}&dir=${encodeURIComponent(dir)}`;
	if (searchQuery) {
		url += `&search=${encodeURIComponent(searchQuery)}`;
	}
	if (Array.isArray(state.type) && state.type.length > 0) {
		url += `&type=${encodeURIComponent(state.type.join(','))}`;
	}
	// Handle genre and rating with include/exclude modes
	if (Array.isArray(state.genre) && state.genre.length > 0) {
		const genreNames = state.genre.map(g => g.name).join(',');
		const genreModes = state.genre.map(g => g.mode).join(',');
		url += `&genre=${encodeURIComponent(genreNames)}`;
		url += `&genre_modes=${encodeURIComponent(genreModes)}`;
	}
	
	if (Array.isArray(state.rating) && state.rating.length > 0) {
		const ratingNames = state.rating.map(r => r.name).join(',');
		const ratingModes = state.rating.map(r => r.mode).join(',');
		url += `&rating=${encodeURIComponent(ratingNames)}`;
		url += `&rating_modes=${encodeURIComponent(ratingModes)}`;
	}
	if (Array.isArray(state.pubStatus) && state.pubStatus.length > 0) {
		url += `&pub_status=${encodeURIComponent(state.pubStatus.join(','))}`;
	}
	// NEW: Add readableOn filter
	if (Array.isArray(state.readableOn) && state.readableOn.length > 0) {
		url += `&readable_on=${encodeURIComponent(state.readableOn.join(','))}`;
	}
	if (Array.isArray(state.customTags) && state.customTags.length > 0) {
		url += `&custom_tags=${encodeURIComponent(state.customTags.join(','))}`;
	}

	try {
		// Fetch data (preload)
		const res = await fetch(url);
		if (!res.ok) throw new Error('Failed to load series');
		const data = await res.json();
		if (seq !== loadPageSeq) return; // a newer load has replaced this one

		// Store all series for reference
		state.allSeries = data.items;
		state.hasLoadedOnce = true;
		
		// Clear grid and render new cards with stagger effect
		seriesGrid.innerHTML = '';
		
		if (data.items.length === 0) {
			seriesGrid.innerHTML = '<p>No series found.</p>';
			renderSearchSuggestions(seriesGrid, data.suggestions);
		} else {
			// Render cards with chapters included, with slight stagger for visual polish
			data.items.forEach((series, index) => {
				const chapters = series.chapters || [];
				const card = renderSeriesCard(series, chapters);
				// Capped: only the first screen staggers - card 50 used to
				// wait 1.5s, so scrolling down found cards still fading in.
				card.style.animationDelay = `${Math.min(index, 12) * 0.03}s`;
				seriesGrid.appendChild(card);
			});
		}
		renderHiddenMatches(seriesGrid, data.hidden_matches, data.items.length > 0);
		if (data.items.length === 0) renderSourceSearchOffer(seriesGrid, searchQuery);

		renderPagination(data.current_page, data.total_pages, status, sort);
	} catch (err) {
		if (seq !== loadPageSeq) return;
		seriesGrid.innerHTML = `
			<div style="grid-column: 1 / -1; text-align: center; padding: 60px 20px; color: #ef4444;">
				<svg xmlns="http://www.w3.org/2000/svg" width="48" height="48" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="margin: 0 auto 16px; display: block;">
					<circle cx="12" cy="12" r="10"></circle>
					<line x1="12" y1="8" x2="12" y2="12"></line>
					<line x1="12" y1="16" x2="12.01" y2="16"></line>
				</svg>
				<p style="font-size: 18px; font-weight: 600; margin-bottom: 8px; color: white;">Failed to load series</p>
				<p style="font-size: 14px; color: #94a3b8; margin-bottom: 16px;">${escapeHtml(err.message)}</p>
				<button onclick="loadPage()" style="padding: 10px 20px; background: #1665f4; color: white; border: none; border-radius: 6px; cursor: pointer; font-size: 14px; font-weight: 500;">
					Retry
				</button>
			</div>
		`;
		console.error(err);
	} finally {
		// Only the newest load clears the flag
		if (seq === loadPageSeq) isLoadingPage = false;
	}
}

// ─── Multi-select helpers ─────────────────────────────────────
function updateTriggerText(trigger, selected, labelMap = null, defaultText = 'Select') {
	if (selected.length === 0) {
		trigger.textContent = defaultText;
	} else if (selected.length === 1) {
		const excluded = selected[0].startsWith('-');
		const value = excluded ? selected[0].slice(1) : selected[0];
		trigger.textContent = (excluded ? 'Not ' : '') + (labelMap?.[value] || value);
	} else {
		trigger.textContent = `${selected.length} Selected`;
	}
}

function closeAllMultiSelectMenus(exceptMenu = null) {
	document.querySelectorAll('.multi-select-menu, .single-select-menu, .bookmark-select-menu').forEach(menu => {
		if (menu !== exceptMenu) {
			menu.classList.add('hidden');
		}
	});
}

// The Content Type, Publication Status and Readable On checkboxes (desktop +
// mobile) are 3-state like the tags: data-mode driven, not .checked. This redraws them from state.
function syncIncludeExcludeCheckboxes() {
	[['type', 'filter-type-container'], ['pubStatus', 'filter-pub-status-container'], ['readableOn', 'filter-readable-on-container']].forEach(([stateKey, id]) => {
		document.querySelectorAll(`#${id} input[type="checkbox"], #mobile-${id} input[type="checkbox"]`).forEach(cb => {
			cb.checked = false;
			if (state[stateKey].includes(cb.value)) cb.dataset.mode = 'include';
			else if (state[stateKey].includes(`-${cb.value}`)) cb.dataset.mode = 'exclude';
			else delete cb.dataset.mode;
		});
	});
}

// setupStaticMultiSelect, but each option cycles off → include → exclude → off
function setupIncludeExcludeSelect(trigger, menu, checkboxes, stateKey, labelMap, defaultText) {
	setupStaticMultiSelect(trigger, menu, checkboxes, stateKey, labelMap, defaultText);

	checkboxes.forEach(cb => {
		cb.parentElement.addEventListener('click', (e) => {
			e.preventDefault(); // also keeps the plain checkbox 'change' handler from firing
			const included = cb.value;
			const excluded = `-${cb.value}`;
			const wasIncluded = state[stateKey].includes(included);
			const wasExcluded = state[stateKey].includes(excluded);
			state[stateKey] = state[stateKey].filter(v => v !== included && v !== excluded);
			if (wasIncluded) state[stateKey].push(excluded);
			else if (!wasExcluded) state[stateKey].push(included);
			state.page = 1;
			syncIncludeExcludeCheckboxes();
			updateTriggerText(trigger, state[stateKey], labelMap, defaultText);
			loadPage();
		});
	});
	// Runs after setupStaticMultiSelect's own handlers, which set the state
	menu.querySelectorAll('.btn-select-all, .btn-select-none').forEach(btn => {
		btn.addEventListener('click', syncIncludeExcludeCheckboxes);
	});
	syncIncludeExcludeCheckboxes();
}

function setupStaticMultiSelect(trigger, menu, checkboxes, stateKey, labelMap = null, defaultText = 'Select') {
  const isMobileDrawer = trigger.id.startsWith('mobile-');
  
  document.addEventListener('click', (e) => {
    if (!menu.contains(e.target) && e.target !== trigger && !menuClickStartedInside(menu)) {
      menu.classList.add('hidden');
    }
  });

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    menu.classList.toggle('hidden');
    if (!menu.classList.contains('hidden')) {
      closeAllMultiSelectMenus(menu);
      
	// Only set width for desktop (position handled by CSS)
      if (!isMobileDrawer) {
        const rect = trigger.getBoundingClientRect();
        menu.style.width = rect.width + 'px';
      }
    }
  });
  
  checkboxes.forEach(cb => {
    cb.addEventListener('change', () => {
      const selected = Array.from(checkboxes)
        .filter(cb => cb.checked)
        .map(cb => cb.value);
      state[stateKey] = selected;
      state.page = 1;
      loadPage();
      updateTriggerText(trigger, selected, labelMap, defaultText);
    });
  });
  
  const btnSelectAll = menu.querySelector('.btn-select-all');
  const btnSelectNone = menu.querySelector('.btn-select-none');
  if (btnSelectAll) {
    btnSelectAll.addEventListener('click', () => {
      checkboxes.forEach(cb => cb.checked = true);
      state[stateKey] = Array.from(checkboxes).map(cb => cb.value);
      state.page = 1;
      loadPage();
      menu.classList.add('hidden');
      updateTriggerText(trigger, state[stateKey], labelMap, defaultText);
    });
  }
  if (btnSelectNone) {
    btnSelectNone.addEventListener('click', () => {
      checkboxes.forEach(cb => cb.checked = false);
      state[stateKey] = [];
      state.page = 1;
      loadPage();
      menu.classList.add('hidden');
      updateTriggerText(trigger, [], labelMap, defaultText);
    });
  }
  
  checkboxes.forEach(cb => {
    cb.checked = state[stateKey].includes(cb.value);
  });
  updateTriggerText(trigger, state[stateKey], labelMap, defaultText);
}

function setupSingleSelect(trigger, menu, stateKey, labelMap, defaultValue) {
	const options = menu.querySelectorAll('.option-item');
	document.addEventListener('click', (e) => {
		if (!menu.contains(e.target) && e.target !== trigger && !menuClickStartedInside(menu)) {
			menu.classList.add('hidden');
		}
	});
	trigger.addEventListener('click', (e) => {
		e.stopPropagation();
		menu.classList.toggle('hidden');
		if (!menu.classList.contains('hidden')) {
			closeAllMultiSelectMenus(menu);
			const rect = trigger.getBoundingClientRect();
			menu.style.width = rect.width + 'px';
		}
	});
	options.forEach(option => {
		option.addEventListener('click', () => {
			const value = option.dataset.value;
			state[stateKey] = value;
			state.page = 1;
			options.forEach(opt => opt.classList.remove('selected'));
			option.classList.add('selected');
			trigger.textContent = labelMap[value] || value;
			menu.classList.add('hidden');
			loadPage();
		});
	});
	trigger.textContent = labelMap[state[stateKey]] || labelMap[defaultValue];
	options.forEach(opt => {
		if (opt.dataset.value === state[stateKey]) {
			opt.classList.add('selected');
		}
	});
}

// ─── Adding a series ──────────────────────────────────────────
// Attach more links to a series that already exists: [{ok, error}], one per link.
function addSourcesToSeries(seriesId, urls) {
	return Promise.all(urls.map(u =>
		fetch(`/api/series/${seriesId}/sources`, {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify({ source_url: u })
		}).then(async r => {
			const data = await r.json().catch(() => ({}));
			return { ok: r.ok && !data.error, error: data.error };
		}).catch(() => ({ ok: false, error: 'network error' }))
	));
}

// The Last Read chapter and custom tags picked in the Add Series preview
// ({chapter, volume, tagIds}), saved onto the series once it exists - the
// same requests Series Settings' Save sends, so they're logged the same way.
// True when everything saved (or there was nothing to save).
async function applyAddSeriesExtras(seriesId, extras) {
	if (!extras || !seriesId) return true;
	const requests = [];
	if (extras.chapter >= 0) {
		// _on_add: where the series is up to, not chapters read today
		const payload = { current_chapter: extras.chapter, _on_add: true };
		if (extras.volume !== null) payload.current_volume = extras.volume;
		requests.push(fetch(`/api/series/${seriesId}`, {
			method: 'PATCH',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(payload)
		}));
	}
	extras.tagIds.forEach(tagId => {
		requests.push(fetch(`/api/series/${seriesId}/custom-tags/${tagId}`, { method: 'POST' }));
	});
	const results = await Promise.all(requests.map(request => request.catch(() => null)));
	return results.every(res => res && res.ok);
}

// The series was added: save the chapter/tags picked for it, attach any
// further links that were pasted with it, and say so.
async function announceAddedSeries(statusData, extraUrls, extras = null) {
	const status = statusData.series?.status || document.getElementById('new-series-status')?.value || 'plan_to_read';
	const statusText = STATUS_LABELS_FOR_BOOKMARKS[status] || status;

	const extrasSaved = await applyAddSeriesExtras(statusData.id, extras);
	const chapterMsg = extrasSaved && extras?.chapter >= 0 ? ` at Ch. ${extras.chapter}` : '';
	const skipped = extras?.skippedSources || 0;
	const skippedMsg = skipped ? `, ${skipped} already-tracked link${skipped > 1 ? 's' : ''} skipped` : '';

	if (extraUrls.length && statusData.id) {
		const results = await addSourcesToSeries(statusData.id, extraUrls);
		const failedCount = results.filter(r => !r.ok).length;
		const extraMsg = failedCount === 0
			? `, +${results.length} source${results.length > 1 ? 's' : ''} added`
			: `, ${results.length - failedCount}/${results.length} extra source(s) added`;
		showNotification(`Series added to ${statusText}${chapterMsg}${extraMsg}${skippedMsg}`, 'added');
	} else {
		showNotification(`Series added to ${statusText}${chapterMsg}${skippedMsg}`, 'added');
	}
	if (!extrasSaved) {
		showNotification("The series was added, but its Last Read chapter or custom tags didn't save - set them in Series Settings", 'error', 8000);
	}
	loadGenres();
}

// POST /api/series and wait for the add queue to finish with it: resolves the
// finished task's result ({success: false, error} if it couldn't be started).
async function addSeriesToQueue(body) {
	try {
		const res = await fetch('/api/series', {
			method: 'POST',
			headers: { 'Content-Type': 'application/json' },
			body: JSON.stringify(body)
		});
		if (!res.ok) {
			const err = await res.json().catch(() => ({}));
			return { success: false, error: err.error || 'Unknown error' };
		}
		const { task_id } = await res.json();
		for (let attempt = 0; attempt < 60; attempt++) {
			const data = await (await fetch(`/api/series/add-status/${task_id}`)).json();
			if (data.status !== 'pending') return data;
			await new Promise(resolve => setTimeout(resolve, 1000));
		}
		return { success: false, error: 'Add timed out. It may still be processing in the background.' };
	} catch (e) {
		return { success: false, error: 'Network error' };
	}
}

// The add stopped because the new series shares a title with one that is
// already tracked (statusData.possible_duplicates, best match first): offer to
// attach the link to that series as another source, or add it as its own
// (with the chapter/tags picked in the Add Series preview, `extras`).
async function resolvePossibleDuplicate(statusData, url, extraUrls, status, extras = null) {
	const [match, ...others] = statusData.possible_duplicates;
	// "Title" (Status): the status tells apart tracked series that share a name
	const describe = (series) => {
		const statusText = STATUS_LABELS_FOR_BOOKMARKS[series.status];
		return statusText ? `"${series.title}" (${statusText})` : `"${series.title}"`;
	};
	const sameName = statusData.title.trim().toLowerCase() === match.title.trim().toLowerCase();
	let message = sameName
		? `You already track ${describe(match)}.`
		: `"${statusData.title}" shares a title with ${describe(match)}, which you already track.`;
	if (others.length) {
		message += ` Also similar: ${others.map(describe).join(', ')}.`;
	}
	message += ` Add this link as another source of ${others.length ? 'the first one' : 'it'}, or create a separate series?`;
	const choice = await showConfirmDialog({
		title: 'Already in your library?',
		message,
		confirmText: 'Add as a source',
		alternateText: 'Add as new series',
		cancelText: 'Cancel'
	});

	if (choice === true) {
		const results = await addSourcesToSeries(match.id, [url, ...extraUrls]);
		const failed = results.find(r => !r.ok);
		if (failed) {
			showNotification(`Failed to add source: ${failed.error || 'Unknown error'}`, 'error');
		} else {
			showNotification(`Added as a source of "${match.title}"`, 'added');
		}
	} else if (choice === 'alternate') {
		const data = await addSeriesToQueue({ source_url: url, status, allow_duplicate: true });
		if (!data.success) {
			showNotification('Failed to add series: ' + (data.error || 'Unknown error'), 'error');
		} else if (data.duplicate) {
			showNotification('Series already exists in your library', 'error');
		} else {
			await announceAddedSeries(data, extraUrls, extras);
		}
	}
}

// ─── Initial Setup ────────────────────────────────────────────
document.addEventListener('DOMContentLoaded', () => {
	updateSourceHealth();
	setInterval(updateSourceHealth, 30000);

	initBookmarkDropdown();
	initLaterList();
	const sourceHealthBtn = document.getElementById('btn-source-alert');
	const sourceHealthPanel = document.getElementById('source-health-panel');
	if (sourceHealthBtn && sourceHealthPanel) {
		sourceHealthBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			sourceHealthPanel.classList.toggle('hidden');
		});
		document.addEventListener('click', (e) => {
			if (!sourceHealthPanel.contains(e.target) && e.target !== sourceHealthBtn && !menuClickStartedInside(sourceHealthPanel)) {
				sourceHealthPanel.classList.add('hidden');
			}
		});
	}

	// /dashboard?search=<title> (the Stats page's series links) opens with
	// that search across all statuses
	const urlSearch = (new URLSearchParams(window.location.search).get('search') || '').trim();
	if (window.location.search) {
		window.history.replaceState({}, '', '/');
	}
	const btnAddSeries = document.getElementById('btn-add-series');
	const addModal = document.getElementById('add-series-modal');
	const editModal = document.getElementById('edit-series-modal');
	const searchInput = document.getElementById('search-input');

	// Status
	const statusTrigger = document.getElementById('filter-status-trigger');
	const statusMenu = document.querySelector('#filter-status-container .single-select-menu');
	setupSingleSelect(statusTrigger, statusMenu, 'status', {
		'all': 'All Statuses',
		'reading': 'Reading',
		'plan_to_read': 'Plan to Read',
		'on_hold': 'On Hold',
		'dropped': 'Dropped',
		'completed': 'Completed'
	}, 'reading');

	// Sort
	const sortTrigger = document.getElementById('sort-order-trigger');
	const sortMenu = document.querySelector('#sort-order-container .single-select-menu');
	setupSingleSelect(sortTrigger, sortMenu, 'sort', {
		'unread_first': 'Unread First',
		'title': 'Title (A→Z)',
		'latest_release': 'Chapter Released',
		'last_added': 'Last Added',
		'total_chapters': 'Total Chapters',
		'available_chapters': 'Available Chapters'
	}, 'unread_first');

	// Content Type
	const typeTrigger = document.getElementById('filter-type-trigger');
	const typeMenu = document.querySelector('#filter-type-container .multi-select-menu');
	const typeCheckboxes = typeMenu.querySelectorAll('input[type="checkbox"]');
	setupIncludeExcludeSelect(typeTrigger, typeMenu, typeCheckboxes, 'type', {
		'manga': 'Manga',
		'manhwa': 'Manhwa',
		'manhua': 'Manhua',
		'other': 'Other'
	}, 'Content Type');

	// NEW: Readable On filter
	const readableOnTrigger = document.getElementById('filter-readable-on-trigger');
	const readableOnMenu = document.querySelector('#filter-readable-on-container .multi-select-menu');
	const readableOnCheckboxes = readableOnMenu.querySelectorAll('input[type="checkbox"]');
	setupIncludeExcludeSelect(readableOnTrigger, readableOnMenu, readableOnCheckboxes, 'readableOn', {
		'mangadex': 'MangaDex',
		'kagane': 'Kagane',
		'atsu': 'Atsumaru',
		'asura': 'AsuraScans',
		'hive': 'HiveToons',
		'flame': 'Flame Comics',
		'thunder': 'Thunderscans',
		'comix': 'Comix'
	}, 'Readable On');

	// Genre (Tags) - NOW WITH CONTENT RATING INSIDE THE SAME DROPDOWN
	const genreTrigger = document.getElementById('filter-genre-trigger');
	const genreMenu = document.getElementById('filter-genre-menu');
	const genreListSection = genreMenu.querySelector('.genre-list-section');
	const ratingCheckboxes = genreMenu.querySelectorAll('.rating-checkbox');
	const clearAllBtn = document.getElementById('btn-clear-all-tags');
	const genreSearchInput = document.getElementById('filter-genre-search');
	const applyGenreSearch = setupTagSearch(genreSearchInput, genreListSection);

	// Close menu when clicking outside
	document.addEventListener('click', (e) => {
		if (!genreMenu.contains(e.target) && e.target !== genreTrigger && !menuClickStartedInside(genreMenu)) {
			genreMenu.classList.add('hidden');
		}
	});

	// Toggle menu on trigger click
	genreTrigger.addEventListener('click', (e) => {
		e.stopPropagation();
		genreMenu.classList.toggle('hidden');
		if (!genreMenu.classList.contains('hidden')) {
			closeAllMultiSelectMenus(genreMenu);
			const rect = genreTrigger.getBoundingClientRect();
			genreMenu.style.width = (rect.width * 1.6) + 'px';
			// Start each open with a fresh search and the cursor ready to type
			genreSearchInput.value = '';
			applyGenreSearch();
			genreSearchInput.focus();
			// Scroll to top when opening
			const scrollContainer = genreMenu.querySelector('.combined-tags-list');
			if (scrollContainer) {
				scrollContainer.scrollTop = 0;
			}
		}
	});
	
	function updateTagsTriggerText() {
		genreTrigger.textContent = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
	}
		
	// ADDED: Tags mode toggle button
	const tagsModeBtn = document.getElementById('btn-tags-mode');
	if (tagsModeBtn) {
		tagsModeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const currentMode = state.tagsMode;
			const newMode = currentMode === 'include' ? 'exclude' : 'include';
			state.tagsMode = newMode;
			
			// Update button appearance
			tagsModeBtn.dataset.mode = newMode;
			const icon = tagsModeBtn.querySelector('svg');
			const text = tagsModeBtn.querySelector('span');
			
			if (newMode === 'exclude') {
				// X icon for exclude
				icon.innerHTML = '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>';
				text.textContent = 'Exclude Mode';
			} else {
				// Checkmark icon for include
				icon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
				text.textContent = 'Include Mode';
			}

			// Keep the mobile toggle in sync too -- both read/write the
			// same state.tagsMode.
			const mobileTagsModeBtnSync = document.getElementById('mobile-btn-tags-mode');
			if (mobileTagsModeBtnSync) {
				mobileTagsModeBtnSync.dataset.mode = newMode;
				const mIcon = mobileTagsModeBtnSync.querySelector('svg');
				const mText = mobileTagsModeBtnSync.querySelector('span');
				mIcon.innerHTML = icon.innerHTML;
				mText.textContent = text.textContent;
			}

			// Reload if there are active filters
			if (state.genre.length > 0 || state.rating.length > 0) {
				state.page = 1;
				loadPage();
			}

			// Update trigger text
			updateTagsTriggerText();
		});
	}

	// Clear All button (clears genres + custom tags, restores ratings to their default: Mature/Explicit excluded)
	clearAllBtn.addEventListener('click', () => {
		state.genre = [];
		state.rating = getDefaultRatingState();
		state.customTags = [];
		state.page = 1;

		// Reset all checkboxes data-mode
		genreListSection.querySelectorAll('input[type="checkbox"]').forEach(cb => {
			delete cb.dataset.mode;
		});
		ratingCheckboxes.forEach(cb => {
			if (DEFAULT_EXCLUDED_RATINGS.includes(cb.value)) {
				cb.dataset.mode = 'exclude';
			} else {
				delete cb.dataset.mode;
			}
		});
		document.querySelectorAll('.custom-tags-section input[type="checkbox"]').forEach(cb => {
			cb.checked = false;
		});

		loadPage();
		updateTagsTriggerText();
	});

	// Setup rating checkboxes (3-state toggle: disabled → include → exclude → disabled)
	ratingCheckboxes.forEach(cb => {
		// Initialize state
		const existing = state.rating.find(r => r.name === cb.value);
		if (existing) {
			cb.dataset.mode = existing.mode;
		}
		
		// 3-state click handler
		cb.parentElement.addEventListener('click', (e) => {
			e.preventDefault();
			const current = state.rating.find(r => r.name === cb.value);
			
			// Remove current state
			state.rating = state.rating.filter(r => r.name !== cb.value);
			delete cb.dataset.mode;
			
			// Cycle: disabled → include → exclude → disabled
			if (!current) {
				// disabled → include
				state.rating.push({ name: cb.value, mode: 'include' });
				cb.dataset.mode = 'include';
			} else if (current.mode === 'include') {
				// include → exclude
				state.rating.push({ name: cb.value, mode: 'exclude' });
				cb.dataset.mode = 'exclude';
			}
			// else: exclude → disabled (already removed above)
			
			state.page = 1;
			loadPage();
			updateTagsTriggerText();
		});
	});

	// Reflect the default-excluded Mature/Explicit ratings in the trigger
	// label right away -- without this it shows the static "Tags" text
	// baked into the HTML until the user interacts with something, even
	// though the checkboxes themselves already render red X's for them.
	updateTagsTriggerText();

	// Load genres dynamically
	loadGenres = async function() {
		try {
			const res = await fetch('/api/genres');
			if (res.ok) {
				const genres = await res.json();
				genreListSection.innerHTML = '';
				genres.forEach(genre => {
					const label = document.createElement('label');
					const cb = document.createElement('input');
					cb.type = 'checkbox';
					cb.value = genre;
					
					// Initialize state
					const existing = state.genre.find(g => g.name === genre);
					if (existing) {
						cb.dataset.mode = existing.mode;
					}
					
					label.appendChild(cb);
					label.appendChild(document.createTextNode(genre));
					
					// 3-state click handler
					label.addEventListener('click', (e) => {
						e.preventDefault();
						const current = state.genre.find(g => g.name === genre);
						
						// Remove current state
						state.genre = state.genre.filter(g => g.name !== genre);
						delete cb.dataset.mode;
						
						// Cycle: disabled → include → exclude → disabled
						if (!current) {
							// disabled → include
							state.genre.push({ name: genre, mode: 'include' });
							cb.dataset.mode = 'include';
						} else if (current.mode === 'include') {
							// include → exclude
							state.genre.push({ name: genre, mode: 'exclude' });
							cb.dataset.mode = 'exclude';
						}
						// else: exclude → disabled (already removed above)
						
						state.page = 1;
						loadPage();
						updateTagsTriggerText();
					});
					
					genreListSection.appendChild(label);
				});
				applyGenreSearch();
			}
		} catch (e) {
			console.error('Failed to load genres:', e);
		}
	};

	// Load custom tags (user-defined, from the Series Settings modal) into
	// the same combined dropdown, between genres and rating. Simple
	// checked/unchecked -- unlike genres this has no exclude mode.
	const customTagsSection = genreMenu.querySelector('.custom-tags-section');
	loadCustomTagsFilterSection = async function() {
		if (!customTagsSection) return;
		try {
			const res = await fetch('/api/custom-tags');
			if (!res.ok) return;
			const tags = await res.json();
			customTagsSection.innerHTML = '';
			tags.forEach(tag => {
				const label = document.createElement('label');
				const cb = document.createElement('input');
				cb.type = 'checkbox';
				cb.value = tag.id;
				cb.checked = state.customTags.includes(tag.id);

				label.appendChild(cb);
				label.appendChild(document.createTextNode(tag.name));

				label.addEventListener('click', (e) => {
					e.preventDefault();
					if (state.customTags.includes(tag.id)) {
						state.customTags = state.customTags.filter(id => id !== tag.id);
						cb.checked = false;
					} else {
						state.customTags = [...state.customTags, tag.id];
						cb.checked = true;
					}
					state.page = 1;
					loadPage();
					updateTagsTriggerText();
				});

				customTagsSection.appendChild(label);
			});
		} catch (e) {
			console.error('Failed to load custom tags:', e);
		}
	};

	// Publication Status
	const pubStatusTrigger = document.getElementById('filter-pub-status-trigger');
	const pubStatusMenu = document.querySelector('#filter-pub-status-container .multi-select-menu');
	const pubStatusCheckboxes = pubStatusMenu.querySelectorAll('input[type="checkbox"]');
	setupIncludeExcludeSelect(pubStatusTrigger, pubStatusMenu, pubStatusCheckboxes, 'pubStatus', {
		'reading': 'Reading',
		'completed': 'Completed',
		'on_hold': 'On Hold',
		'dropped': 'Dropped',
		'plan_to_read': 'Plan to Read'
	}, 'Publication Status');

	loadGenres();
	loadCustomTagsFilterSection();

	if (searchInput) {
	let searchTimeout;
	const clearBtn = document.getElementById('search-clear-btn'); // ADDED
	
	searchInput.addEventListener('input', () => {
		clearTimeout(searchTimeout);
		searchTimeout = setTimeout(() => {
		state.page = 1;
		loadPage();
		}, 300);
		
		// ADDED: Show/hide clear button
		if (searchInput.value.trim()) {
		clearBtn?.classList.add('show');
		} else {
		clearBtn?.classList.remove('show');
		}
	});
	
	// ADDED: Clear button handler
	if (clearBtn) {
		clearBtn.addEventListener('click', () => {
		searchInput.value = '';
		clearBtn.classList.remove('show');
		state.page = 1;
		loadPage();
		});
	}
	}

	// Modals
	function closeAddSeriesModal() {
		addModal.classList.add('hidden');
		document.body.style.overflow = '';
		// html, not body, is the page's actual scrolling element on desktop
		// (style.css sets `html { overflow-y: scroll }` with no matching
		// height/overflow constraint on body), so body.style.overflow alone
		// never actually blocked scrolling while this modal was open.
		document.documentElement.style.overflow = '';
		resetAddPreview();
	}

	if (btnAddSeries) {
		btnAddSeries.addEventListener('click', () => {
			const input = document.getElementById('new-series-url');
			if (input) input.value = '';
			resetAddPreview();
			loadAddPreviewTags();
			resetAddSeriesModalView();
			refreshAddRelatedBadge();
			addModal.classList.remove('hidden');
			document.body.style.overflow = 'hidden';
			document.documentElement.style.overflow = 'hidden';
			if (input) input.focus();
		});
	}

	// ─── Add Series modal: cross-source title search view ────────
	// Same "open each source's own search page in a new tab" pattern as the
	// Kenmei import page's per-row search buttons - this isn't a real
	// aggregated search API, just a shortcut to the sites' own search UIs
	// so you can find the right link to paste back into the URL field.
	const SEARCH_SITES = ['mangadex', 'atsu', 'asura', 'hive', 'flame', 'thunder', 'comix', 'kagane'];

	function addSeriesSearchUrl(site, title) {
		const q = encodeURIComponent(title).replace(/%20/g, '+');
		switch (site) {
			case 'mangadex': return `https://mangadex.org/search?q=${q}`;
			case 'atsu': return `https://atsu.moe/explore?search=${q}`;
			// The address in use (it moves - see kagane_mirror.py), from the page's <meta>
			case 'kagane': return `${document.querySelector('meta[name="kagane-base"]')?.content || 'https://kagane.si'}/search?q=${q}&size=99`;
			case 'asura': return `https://asurascans.com/browse?q=${q}`;
			case 'hive': return `https://hivetoons.org/series/?searchTerm=${q}`;
			// Flame's search is client-side only and ignores this parameter -
			// the extension types it into the search box (content_source.js);
			// without it this is just the browse page
			case 'flame': return `https://flamecomics.xyz/browse?search=${q}`;
			case 'thunder': return `https://en-thunderscans.com/?s=${q}`;
			// What Comix's own header search opens - the plain ?keyword= browse
			// sorts by latest update, burying the actual match
			case 'comix': return `https://comix.to/browse?q=${q}&sort=relevance%3Adesc`;
		}
		return '#';
	}

	// Multiple window.open() calls from one handler get blocked by most
	// browsers except the first; simulating real <a> clicks (one per tab)
	// is treated much more leniently as long as it's still inside the
	// original user gesture.
	function openInNewTab(url) {
		const a = document.createElement('a');
		a.href = url;
		a.target = '_blank';
		a.rel = 'noopener';
		document.body.appendChild(a);
		a.click();
		a.remove();
	}

	const addSeriesUrlView = document.getElementById('add-series-url-view');
	const addSeriesSearchView = document.getElementById('add-series-search-view');
	const addSeriesSearchToggleBtn = document.getElementById('btn-add-series-search-toggle');
	const addSeriesModalTitle = document.getElementById('add-series-modal-title');
	const addSeriesSearchTitleInput = document.getElementById('add-series-search-title');
	const addSeriesSearchSubmitBtn = document.getElementById('btn-add-series-search-submit');
	const addSeriesSearchCancelBtn = document.getElementById('btn-add-search-cancel');

	const ADD_SERIES_SEARCH_ICON = addSeriesSearchToggleBtn ? addSeriesSearchToggleBtn.innerHTML : '';
	const ADD_SERIES_BACK_ICON = `
		<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
			<path d="M15 18l-6-6 6-6"/>
		</svg>
	`;

	function openAllAddSeriesSearches() {
		const title = addSeriesSearchTitleInput.value.trim();
		if (!title) return;
		SEARCH_SITES.forEach(site => openInNewTab(addSeriesSearchUrl(site, title)));
	}

	function resetAddSeriesModalView(keepSearchTitle = false) {
		if (!addSeriesUrlView || !addSeriesSearchView || !addSeriesSearchToggleBtn) return;
		addSeriesSearchView.classList.add('hidden');
		addSeriesUrlView.classList.remove('hidden');
		addSeriesSearchToggleBtn.innerHTML = ADD_SERIES_SEARCH_ICON;
		addSeriesSearchToggleBtn.title = 'Search across sources';
		document.getElementById('btn-add-series-related-toggle')?.classList.remove('hidden');
		if (addSeriesModalTitle) addSeriesModalTitle.textContent = 'Add New Series';
		if (addSeriesSearchTitleInput && !keepSearchTitle) addSeriesSearchTitleInput.value = '';
		syncAddModalWidth();
	}

	// Once the source tabs are open, the modal goes back to the link box,
	// focused - coming back with a link, it can be pasted straight away
	// instead of clicking the box first. The title stays in the search view
	// (the toggle) for another try. After the click/Enter has been handled
	// (by the page, or the extension that takes the search over), so the
	// button isn't hidden under the event.
	function backToAddLinkAfterSearch() {
		if (!addSeriesSearchTitleInput?.value.trim()) return;
		setTimeout(() => {
			if (addModal.classList.contains('hidden') || addSeriesSearchView.classList.contains('hidden')) return;
			resetAddSeriesModalView(true);
			document.getElementById('new-series-url')?.focus();
		}, 0);
	}

	// The modal's box to type in: the link box, or the title in the search view
	function focusAddModalInput() {
		// Not on touch screens: focusing pops the keyboard up
		if (addModal.classList.contains('hidden') || window.matchMedia('(pointer: coarse)').matches) return;
		const active = document.activeElement;
		if (active && addModal.contains(active) && active.matches('input, textarea, select')) return;
		const input = addSeriesSearchView && !addSeriesSearchView.classList.contains('hidden')
			? addSeriesSearchTitleInput
			: (addSeriesUrlView && !addSeriesUrlView.classList.contains('hidden') ? document.getElementById('new-series-url') : null);
		input?.focus();
	}
	// Coming back to the tab (from the source tabs) with focus on a button
	// or nowhere: put it back in the box, ready to type/paste
	window.addEventListener('focus', focusAddModalInput);

	// The dashboard's "Search sources" offer when a search finds nothing in
	// the library: the Add modal's search with that title, run right away.
	window.searchSourcesForTitle = (title) => {
		if (!btnAddSeries) return;
		btnAddSeries.click();
		searchAddSourcesFor(title);
	};

	// The open Add modal's search with that title, run right away
	function searchAddSourcesFor(title) {
		if (!addSeriesSearchToggleBtn || !addSeriesSearchTitleInput || !addSeriesSearchSubmitBtn) return;
		if (addSeriesSearchView.classList.contains('hidden')) addSeriesSearchToggleBtn.click();
		addSeriesSearchTitleInput.value = title;
		// The extension, when installed, takes this click over (K/Y/U)
		addSeriesSearchSubmitBtn.click();
		backToAddLinkAfterSearch();
	}

	// The extension's K/Y/U flow, started from the Add modal's search (or the
	// "Search the sources" offer): once every source tab is closed, the links
	// copied with Y ("url, url") land in the Add modal's link box as its
	// sources - opening the modal again if it was closed, unless another
	// modal is open (then they're only on the clipboard, as before).
	window.addEventListener('manga-tracker:source-links', (e) => {
		const links = typeof e.detail === 'string' ? e.detail : '';
		if (!links.trim() || !btnAddSeries) return;
		if (addModal.classList.contains('hidden')) {
			if (document.querySelector('.modal:not(.hidden)')) {
				showNotification('Links copied - paste them into Add Series', 'info');
				return;
			}
			btnAddSeries.click();
		} else if (addSeriesSearchView && !addSeriesSearchView.classList.contains('hidden')) {
			resetAddSeriesModalView(true);
		}
		if (!appendAddSources(links)) {
			showNotification('Those links are already in the list', 'info');
			return;
		}
		const input = document.getElementById('new-series-url');
		input?.focus();
		input?.setSelectionRange(input.value.length, input.value.length);
	});

	if (addSeriesUrlView && addSeriesSearchView && addSeriesSearchToggleBtn) {
		addSeriesSearchToggleBtn.addEventListener('click', () => {
			if (addSeriesSearchView.classList.contains('hidden')) {
				addSeriesUrlView.classList.add('hidden');
				addSeriesSearchView.classList.remove('hidden');
				addSeriesSearchToggleBtn.innerHTML = ADD_SERIES_BACK_ICON;
				addSeriesSearchToggleBtn.title = 'Back to paste a URL';
				document.getElementById('btn-add-series-related-toggle')?.classList.add('hidden');
				if (addSeriesModalTitle) addSeriesModalTitle.textContent = 'Search Series';
				syncAddModalWidth();
				addSeriesSearchTitleInput.focus();
			} else {
				resetAddSeriesModalView();
				document.getElementById('new-series-url')?.focus();
			}
		});

		addSeriesSearchTitleInput.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') {
				e.preventDefault();
				openAllAddSeriesSearches();
			}
		});
		// keyup/mouseup, not keydown/click: the extension stops those
		addSeriesSearchTitleInput.addEventListener('keyup', (e) => {
			if (e.key === 'Enter' && !e.isComposing) backToAddLinkAfterSearch();
		});

		if (addSeriesSearchSubmitBtn) {
			addSeriesSearchSubmitBtn.addEventListener('mouseup', (e) => {
				if (e.button === 0 || e.button === 1) backToAddLinkAfterSearch();
			});
			addSeriesSearchSubmitBtn.addEventListener('click', openAllAddSeriesSearches);
			addSeriesSearchSubmitBtn.addEventListener('auxclick', (e) => {
				if (e.button === 1) { // middle click
					e.preventDefault();
					openAllAddSeriesSearches();
				}
			});
			addSeriesSearchSubmitBtn.addEventListener('mousedown', (e) => {
				if (e.button === 1) e.preventDefault(); // avoid the autoscroll cursor on middle-click
			});
		}

		if (addSeriesSearchCancelBtn) {
			addSeriesSearchCancelBtn.addEventListener('click', closeAddSeriesModal);
		}
	}

// ─── Add Series modal: link preview ──────────────────────────────
// A recognised link is fetched as soon as it's pasted (/api/series/preview,
// which keeps what it fetched for the add that follows) and shown with the
// same Last Read / Status / Custom Tags controls as Series Settings; the
// chapter and tags are saved onto the series once it's added. Phones get the
// same thing reflowed full-screen (style.css, "ADD SERIES MODAL - MOBILE").
	const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
	// Mirrors the add worker's accepted links (_source_for_add in api.py);
	// `pattern`'s capture is the link without its scheme or "www.", and `id`
	// finds the site's own series id in it (as parse_source_link reads it -
	// AsuraScans' rotating -<hash> left out).
	const ADD_PREVIEW_SOURCES = [
		{ label: 'MangaDex', pattern: new RegExp(`^(?:https?://)?(?:www\\.)?(mangadex\\.org/title/${UUID_PATTERN}.*)$`, 'i'), id: new RegExp(`/title/(${UUID_PATTERN})`, 'i') },
		// /series/<uuid>, or (since 2026-11) /series/<title-slug>-<uuid>
		{ label: 'Kagane', pattern: new RegExp(`^(?:https?://)?(?:www\\.)?(kagane\\.[a-z]{2,10}/series/(?:[A-Za-z0-9-]*-)?${UUID_PATTERN}(?=[/?#]|$).*)$`, 'i'), id: new RegExp(`/series/(?:[A-Za-z0-9-]*-)?(${UUID_PATTERN})(?=[/?#]|$)`, 'i') },
		{ label: 'Atsumaru', pattern: /^(?:https?:\/\/)?(?:www\.)?(atsu\.moe\/(?:manga|read)\/[A-Za-z0-9_-]+.*)$/i, id: /\/(?:manga|read)\/([A-Za-z0-9_-]+)/ },
		{ label: 'AsuraScans', pattern: /^(?:https?:\/\/)?(?:www\.)?(asurascans\.com\/comics\/[A-Za-z0-9-]+.*)$/i, id: /\/comics\/([A-Za-z0-9-]+?)(?:-[0-9a-f]{8})?(?=[\/?#]|$)/i },
		{ label: 'HiveToons', pattern: /^(?:https?:\/\/)?(?:www\.)?(hivetoons\.org\/series\/[A-Za-z0-9-]+.*)$/i, id: /\/series\/([A-Za-z0-9-]+)/ },
		{ label: 'Flame Comics', pattern: /^(?:https?:\/\/)?(?:www\.)?(flamecomics\.xyz\/series\/\d+.*)$/i, id: /\/series\/(\d+)/ },
		{ label: 'Thunderscans', pattern: /^(?:https?:\/\/)?(?:www\.)?(en-thunderscans\.com\/comics\/[A-Za-z0-9_-]+.*)$/i, id: /\/comics\/([A-Za-z0-9_-]+)/ },
		{ label: 'Comix', pattern: /^(?:https?:\/\/)?(?:www\.)?(comix\.to\/title\/[A-Za-z0-9]+.*)$/i, id: /\/title\/([A-Za-z0-9]+)/ },
	];
	// The trackers store a series' publication status in reading-status
	// words (MangaDex's _STATUS_MAP: ongoing -> reading, hiatus -> on_hold...)
	const ADD_PUBLICATION_STATUS_LABELS = {
		reading: 'Ongoing', completed: 'Completed', on_hold: 'Hiatus', dropped: 'Cancelled'
	};
	const ADD_TAG_CHECK_SVG ='<svg xmlns="http://www.w3.org/2000/svg" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6L9 17l-5-5"/></svg>';

	const addPreviewEl = document.getElementById('add-preview');
	const addPreviewMessageEl = document.getElementById('add-preview-message');
	const addPreviewWarningEl = document.getElementById('add-preview-warning');
	let addPreviewState = 'idle'; // idle | loading | ready | tracked | error
	let addPreviewUrl = null;     // the link shown, or being fetched
	let addPreviewAbort = null;
	let addPreviewTimer = null;
	let addChapterRows = [];      // [{value, label, date}], "Not started" last
	let addChapterPick = -1;      // the Last Read number picked (-1 = not started)
	let addChapterPickLabel = 'Not started';
	let addPanelLink = null;      // the series (addLinkSeriesKey) the panel's picks were made for
	let addChapterMode = 'select';
	let addManualChapter = 0;
	let addManualVolume = null;
	let addTagIds = [];
	let addAllTags = [];
	// Every link pasted is a source (the first the primary); what its preview
	// said, by addLinkSeriesKey: {status: loading|ready|tracked|error, latest}
	const addSourceInfo = new Map();
	let addSourcesTimer = null;

	// A supported series link in the form the add accepts (https://, no
	// "www.", lower-case site name), or null.
	function normalizeAddLink(text) {
		const trimmed = (text || '').trim();
		for (const { pattern } of ADD_PREVIEW_SOURCES) {
			const match = trimmed.match(pattern);
			if (match) {
				const slash = match[1].indexOf('/');
				return `https://${match[1].slice(0, slash).toLowerCase()}${match[1].slice(slash)}`;
			}
		}
		return null;
	}

	// Which series a normalised link points at (site + its own id), so the
	// same series linked differently - with or without its title slug, a
	// ?tab=, a newer Asura hash - still counts as the same one.
	function addLinkSeriesKey(link) {
		for (const { label, pattern, id } of ADD_PREVIEW_SOURCES) {
			if (!pattern.test(link)) continue;
			const match = link.match(id);
			// Atsumaru's short ids are case-sensitive; the rest aren't
			if (!match) return link;
			return `${label}:${label === 'Atsumaru' ? match[1] : match[1].toLowerCase()}`;
		}
		return link;
	}

	// The link field's parts. The extension fills it comma-separated, but by
	// hand links may just as well be separated by spaces or new lines - or
	// pasted straight after one another ("...seriesAhttps://...seriesB").
	function addUrlParts(text) {
		return (text || '').replace(/(\S)(?=https?:\/\/)/gi, '$1 ').split(/[\s,]+/).filter(Boolean);
	}

	function firstAddUrl() {
		return addUrlParts(document.getElementById('new-series-url')?.value)[0] || '';
	}

	function syncAddModalWidth() {
		const content = addModal?.querySelector('.modal-content');
		if (!content || !addPreviewEl) return;
		const showing = !addPreviewEl.classList.contains('hidden')
			&& !document.getElementById('add-series-url-view')?.classList.contains('hidden');
		content.classList.toggle('add-series-wide', showing);
		// the Related list takes the same width (PC only - see style.css)
		content.classList.toggle('add-series-related',
			!document.getElementById('add-series-related-view')?.classList.contains('hidden'));
	}

	// Add only needs a supported link that isn't tracked already. It doesn't
	// wait for the preview: the add picks up the preview's fetch (waiting for
	// it if it's still running), and one that failed makes the add fetch for
	// itself and report its own error.
	function syncAddSubmitState() {
		const btn = document.getElementById('btn-add-submit');
		if (!btn) return;
		btn.disabled = !normalizeAddLink(firstAddUrl()) || addPreviewState === 'tracked';
	}

	// The line under the URL field: 'loading' (spinner), 'error' or 'info'.
	// `html` must already be escaped.
	function showAddMessage(html, kind = 'info') {
		if (!addPreviewMessageEl) return;
		if (!html) {
			addPreviewMessageEl.classList.add('hidden');
			addPreviewMessageEl.innerHTML = '';
			return;
		}
		addPreviewMessageEl.className = `add-preview-message${kind === 'error' ? ' error' : ''}`;
		addPreviewMessageEl.innerHTML = `${kind === 'loading' ? '<span class="add-preview-spinner"></span>' : ''}<span>${html}</span>`;
	}

	// The chapter/tags picked here, for announceAddedSeries() to save once the
	// series exists - null unless the panel is showing for the link (they can
	// be set before its preview has come back, or after it failed).
	function getAddSeriesExtras() {
		if (!['loading', 'ready', 'error'].includes(addPreviewState)) return null;
		if (addChapterMode === 'manual') {
			return { chapter: addManualChapter, volume: addManualVolume, tagIds: [...addTagIds] };
		}
		return { chapter: addChapterPick, volume: null, tagIds: [...addTagIds] };
	}

	// ── Last Read Chapter ──
	// Only the number is saved, so the picker also takes a typed number that
	// isn't in the site's list (or before the list has arrived).
	function resetAddChapterPick() {
		addChapterPick = -1;
		addChapterPickLabel = 'Not started';
		setAddChapterMode('select');
	}

	// Rows for a newly fetched chapter list; whatever was picked stays picked
	// (taking the list's own label when it's one of its chapters).
	function setAddChapterRows(chapters) {
		addChapterRows = [
			...chapterPickerOptions(chapters).map(({ chapter, label }) => ({ value: chapter.chapter_number, label, date: chapter.release_date })),
			{ value: -1, label: 'Not started', date: null }
		];
		const listed = addChapterRows.find(row => row.value === addChapterPick);
		if (listed) addChapterPickLabel = listed.label;
		renderAddChapterList();
	}

	function pickAddChapter(value, label) {
		addChapterPick = value;
		addChapterPickLabel = label;
		renderAddChapterList();
		closeAddPopovers();
	}

	function renderAddChapterList() {
		const list = document.getElementById('add-chapter-list');
		const query = (document.getElementById('add-chapter-search')?.value || '').trim().toLowerCase();
		if (list) {
			const rows = addChapterRows.filter(row => !query || row.label.toLowerCase().includes(query));
			// A typed number that isn't one of the listed chapters is offered as-is
			const typed = /^\d+(\.\d+)?$/.test(query) ? parseFloat(query) : null;
			if (typed !== null && !addChapterRows.some(row => row.value === typed)) {
				rows.unshift({ value: typed, label: `Ch.${typed}`, date: null });
			}
			const loadingNote = addPreviewState === 'loading' && addChapterRows.length === 1
				? '<p class="settings-cover-menu-empty">Loading chapters… type a number to set it now</p>'
				: '';
			list.innerHTML = loadingNote + rows.map(row => `
				<div class="settings-dropdown-item settings-dropdown-item-chapter${row.value === addChapterPick ? ' selected' : ''}" data-value="${row.value}" data-label="${escapeHtml(row.label)}">
					<span class="settings-dropdown-item-label">${escapeHtml(row.label)}</span>
					${row.date ? `<span class="settings-dropdown-item-date">${formatTimeAgo(row.date)}</span>` : ''}
				</div>
			`).join('');
		}
		const triggerText = document.getElementById('add-chapter-trigger-text');
		if (triggerText) triggerText.textContent = addChapterPickLabel;
	}

	function formatAddManualValues() {
		const chapEl = document.getElementById('add-manual-chapter-value');
		if (chapEl) chapEl.value = String(addManualChapter);
		const volEl = document.getElementById('add-manual-volume-value');
		if (volEl) {
			volEl.value = addManualVolume === null ? '' : addManualVolume;
			volEl.classList.toggle('settings-stepper-value-muted', addManualVolume === null);
		}
	}

	// Manual mode starts from the chapter picked in the dropdown, if any.
	function setAddChapterMode(mode) {
		addChapterMode = mode;
		if (mode === 'manual') {
			addManualChapter = addChapterPick >= 0 ? addChapterPick : 0;
			addManualVolume = null;
			formatAddManualValues();
		}
		document.getElementById('add-chapter-select-group')?.classList.toggle('hidden', mode === 'manual');
		document.getElementById('add-chapter-manual-group')?.classList.toggle('hidden', mode !== 'manual');
		const toggle = document.getElementById('add-chapter-mode-toggle');
		if (toggle) toggle.textContent = mode === 'manual' ? 'automatically' : 'manually';
	}

	// ── Status (the hidden #new-series-status select stays the value the add sends) ──
	function syncAddStatusUI() {
		const select = document.getElementById('new-series-status');
		const option = select?.options[select.selectedIndex];
		const text = document.getElementById('add-status-selector-text');
		if (text) text.textContent = option ? option.textContent.trim() : 'Reading';
		document.querySelectorAll('#add-status-list .settings-dropdown-item').forEach(item => {
			item.classList.toggle('selected', item.dataset.value === select?.value);
		});
	}

	// ── Custom Tags ──
	async function loadAddPreviewTags() {
		try {
			const res = await fetch('/api/custom-tags');
			addAllTags = res.ok ? await res.json() : [];
		} catch (e) {
			addAllTags = [];
		}
		renderAddTagsList();
	}

	function renderAddTagsList() {
		const list = document.getElementById('add-tags-list');
		if (list) {
			list.innerHTML = addAllTags.length
				? addAllTags.map(t => {
					const checked = addTagIds.includes(t.id);
					return `
						<div class="settings-tag-item${checked ? ' checked' : ''}" data-tag-id="${t.id}">
							<span class="settings-tag-checkbox">${checked ? ADD_TAG_CHECK_SVG : ''}</span>
							<span class="settings-tag-item-name">${escapeHtml(t.name)}</span>
						</div>
					`;
				}).join('')
				: '<p class="settings-cover-menu-empty">No tags yet -- create one below.</p>';
		}
		const textEl = document.getElementById('add-tags-selector-text');
		if (!textEl) return;
		const names = addTagIds.map(id => addAllTags.find(t => t.id === id)?.name).filter(Boolean);
		textEl.textContent = names.length === 0 ? 'Choose a custom tag'
			: names.length === 1 ? names[0]
			: `${names[0]} +${names.length - 1}`;
		textEl.classList.toggle('settings-tags-selector-muted', names.length === 0);
	}

	async function createAddPreviewTag() {
		const input = document.getElementById('add-tags-new-input');
		const name = input?.value.trim();
		if (!name) return;
		input.value = '';
		try {
			const res = await fetch('/api/custom-tags', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ name })
			});
			const data = await res.json().catch(() => ({}));
			if (!res.ok) {
				showNotification(data.error || 'Failed to create tag', 'error');
				return;
			}
			if (!addAllTags.find(t => t.id === data.id)) {
				addAllTags = [...addAllTags, { id: data.id, name: data.name }].sort((a, b) => a.name.localeCompare(b.name));
			}
			if (!addTagIds.includes(data.id)) addTagIds.push(data.id);
			renderAddTagsList();
			if (typeof loadCustomTagsFilterSection === 'function') loadCustomTagsFilterSection();
			if (typeof loadMobileCustomTagsFilterSection === 'function') loadMobileCustomTagsFilterSection();
		} catch (e) {
			showNotification('Failed to create tag', 'error');
		}
	}

	// ── Popovers (chapter, status, tags): one open at a time ──
	const ADD_POPOVERS = [
		{ menu: 'add-chapter-menu', trigger: 'add-chapter-trigger' },
		{ menu: 'add-status-menu', trigger: 'add-status-selector' },
		{ menu: 'add-tags-menu', trigger: 'add-tags-selector' },
		{ menu: 'add-source-menu', trigger: 'add-source-selector' },
	];

	function closeAddPopovers() {
		ADD_POPOVERS.forEach(({ menu, trigger }) => {
			document.getElementById(menu)?.classList.add('hidden');
			document.getElementById(trigger)?.classList.remove('open');
		});
	}

	ADD_POPOVERS.forEach(({ menu, trigger }) => {
		const menuEl = document.getElementById(menu);
		const triggerEl = document.getElementById(trigger);
		if (!menuEl || !triggerEl) return;
		triggerEl.addEventListener('click', () => {
			// Source opens once there's a link (its list + the add-a-link box)
			if (menu === 'add-source-menu' && !addSourceLinks().length) return;
			const wasHidden = menuEl.classList.contains('hidden');
			closeAddPopovers();
			if (!wasHidden) return;
			menuEl.classList.remove('hidden');
			triggerEl.classList.add('open');
			// On a phone the full-screen modal scrolls and a menu near the
			// bottom opens below the fold - bring it up into view
			if (isMobileDevice()) menuEl.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
			if (menu === 'add-chapter-menu') {
				const search = document.getElementById('add-chapter-search');
				search.value = '';
				renderAddChapterList();
				document.getElementById('add-chapter-list').scrollTop = 0;
				// Not on phones: it would pop the keyboard up over the list
				if (!isMobileDevice()) search.focus();
			}
		});
		// Picking a row redraws the list, so by the time a click reaches the
		// document its target is gone and would read as a click outside
		menuEl.addEventListener('click', (e) => e.stopPropagation());
	});

	document.addEventListener('click', (e) => {
		ADD_POPOVERS.forEach(({ menu, trigger }) => {
			const menuEl = document.getElementById(menu);
			if (!menuEl || menuEl.classList.contains('hidden')) return;
			const triggerEl = document.getElementById(trigger);
			if (!menuEl.contains(e.target) && !triggerEl?.contains(e.target) && !menuClickStartedInside(menuEl)) {
				menuEl.classList.add('hidden');
				triggerEl?.classList.remove('open');
			}
		});
	});

	document.getElementById('add-chapter-list')?.addEventListener('click', (e) => {
		const item = e.target.closest('.settings-dropdown-item');
		if (!item) return;
		pickAddChapter(parseFloat(item.dataset.value), item.dataset.label);
	});

	const addChapterSearch = document.getElementById('add-chapter-search');
	addChapterSearch?.addEventListener('input', renderAddChapterList);
	// Enter takes the first row - a typed number that isn't listed, if any
	addChapterSearch?.addEventListener('keydown', (e) => {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		const first = document.querySelector('#add-chapter-list .settings-dropdown-item');
		if (first) pickAddChapter(parseFloat(first.dataset.value), first.dataset.label);
	});

	document.getElementById('add-chapter-mode-toggle')?.addEventListener('click', (e) => {
		e.preventDefault();
		setAddChapterMode(addChapterMode === 'select' ? 'manual' : 'select');
	});

	document.getElementById('add-manual-chapter-minus')?.addEventListener('click', () => {
		addManualChapter = Math.max(0, addManualChapter - 1);
		formatAddManualValues();
	});
	document.getElementById('add-manual-chapter-plus')?.addEventListener('click', () => {
		addManualChapter = addManualChapter + 1;
		formatAddManualValues();
	});
	document.getElementById('add-manual-volume-minus')?.addEventListener('click', () => {
		if (addManualVolume === null) return;
		const n = parseInt(addManualVolume, 10) - 1;
		addManualVolume = n < 1 ? null : String(n);
		formatAddManualValues();
	});
	document.getElementById('add-manual-volume-plus')?.addEventListener('click', () => {
		const n = addManualVolume === null ? 0 : parseInt(addManualVolume, 10);
		addManualVolume = String(n + 1);
		formatAddManualValues();
	});
	// Typed values are tracked live but only clamped/reformatted on blur or
	// Enter, same as Series Settings' steppers
	document.getElementById('add-manual-chapter-value')?.addEventListener('input', (e) => {
		const val = parseFloat(e.target.value);
		if (!isNaN(val)) addManualChapter = val;
	});
	document.getElementById('add-manual-chapter-value')?.addEventListener('blur', () => {
		addManualChapter = Math.max(0, addManualChapter || 0);
		formatAddManualValues();
	});
	document.getElementById('add-manual-volume-value')?.addEventListener('input', (e) => {
		const raw = e.target.value.trim();
		if (raw === '') {
			addManualVolume = null;
		} else {
			const n = parseInt(raw, 10);
			if (!isNaN(n)) addManualVolume = String(n);
		}
	});
	document.getElementById('add-manual-volume-value')?.addEventListener('blur', () => {
		if (addManualVolume !== null) {
			const n = parseInt(addManualVolume, 10);
			addManualVolume = (isNaN(n) || n < 1) ? null : String(n);
		}
		formatAddManualValues();
	});
	['add-manual-chapter-value', 'add-manual-volume-value'].forEach(id => {
		document.getElementById(id)?.addEventListener('keydown', (e) => {
			if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
		});
	});

	document.getElementById('add-status-list')?.addEventListener('click', (e) => {
		const item = e.target.closest('.settings-dropdown-item');
		const select = document.getElementById('new-series-status');
		if (!item || !select) return;
		select.value = item.dataset.value;
		syncAddStatusUI();
		closeAddPopovers();
	});

	document.getElementById('add-tags-list')?.addEventListener('click', (e) => {
		const item = e.target.closest('.settings-tag-item');
		if (!item) return;
		const tagId = parseInt(item.dataset.tagId, 10);
		addTagIds = addTagIds.includes(tagId) ? addTagIds.filter(id => id !== tagId) : [...addTagIds, tagId];
		renderAddTagsList();
	});

	document.getElementById('add-tags-new-submit')?.addEventListener('click', createAddPreviewTag);
	document.getElementById('add-tags-new-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); createAddPreviewTag(); }
	});

	// ── Fetching and showing the preview ──
	function resetAddPreview() {
		clearTimeout(addPreviewTimer);
		addPreviewAbort?.abort();
		addPreviewAbort = null;
		addPreviewState = 'idle';
		addPreviewUrl = null;
		addPanelLink = null;
		addSourceInfo.clear();
		clearTimeout(addSourcesTimer);
		addTagIds = [];
		renderAddTagsList();
		resetAddChapterPick();
		setAddChapterRows([]);
		closeAddPopovers();
		addPreviewEl?.classList.add('hidden');
		addPreviewWarningEl?.classList.add('hidden');
		showAddMessage(null);
		syncAddStatusUI();
		closeAddRelatedView();
		syncAddModalWidth();
		syncAddSubmitState();
	}

	// The preview panel with nothing shown (no link, or not a supported one)
	function clearAddPreview(message) {
		clearTimeout(addPreviewTimer);
		addPreviewAbort?.abort();
		addPreviewAbort = null;
		addPreviewState = 'idle';
		addPreviewUrl = null;
		closeAddPopovers();
		addPreviewEl?.classList.add('hidden');
		showAddMessage(message ? escapeHtml(message) : null);
		syncAddModalWidth();
		syncAddSubmitState();
	}

	function handleAddUrlInput(e) {
		syncAddExtraSources(e);
		const text = firstAddUrl();
		const link = normalizeAddLink(text);
		if (!link) {
			clearAddPreview(text ? 'Not a series link from MangaDex, Kagane, Atsumaru, AsuraScans, HiveToons, Flame Comics, Thunderscans or Comix' : null);
			return;
		}
		// Already shown, or on its way (the timer below may still be pending)
		if (link === addPreviewUrl) return;
		clearTimeout(addPreviewTimer);
		addPreviewUrl = link;
		addPreviewState = 'loading';
		syncAddSubmitState();
		// A pasted link is fetched straight away; a typed one after a short
		// pause, so it isn't fetched at every keystroke
		if (e?.inputType === 'insertFromPaste') loadAddPreview(link);
		else addPreviewTimer = setTimeout(() => loadAddPreview(link), 300);
	}

	async function loadAddPreview(link) {
		addPreviewAbort?.abort();
		const controller = new AbortController();
		addPreviewAbort = controller;
		addPreviewUrl = link;
		addPreviewState = 'loading';
		const sourceLabel = ADD_PREVIEW_SOURCES.find(s => s.pattern.test(link))?.label || 'the site';
		// A different series starts from "Not started"; a retry of the same
		// one keeps what was already picked for it
		const seriesKey = addLinkSeriesKey(link);
		if (seriesKey !== addPanelLink) resetAddChapterPick();
		addPanelLink = seriesKey;

		// Placeholder panel while the site answers - its controls already work
		const img = document.getElementById('add-preview-cover');
		img.onerror = null;
		img.src = '/static/placeholder.png';
		document.getElementById('add-preview-title').textContent = '';
		document.getElementById('add-preview-subtitle').textContent = '';
		addSourceInfo.set(seriesKey, { status: 'loading' });
		renderAddSources();
		document.getElementById('add-preview-controls')?.classList.remove('hidden');
		addPreviewWarningEl?.classList.add('hidden');
		setAddChapterRows([]);
		addPreviewEl.classList.add('loading');
		addPreviewEl.classList.remove('hidden');
		showAddMessage(`Fetching from ${escapeHtml(sourceLabel)}…`, 'loading');
		syncAddModalWidth();
		syncAddSubmitState();

		let data;
		try {
			const res = await fetch(`/api/series/preview?url=${encodeURIComponent(link)}`, { signal: controller.signal });
			data = await res.json().catch(() => ({}));
			if (!res.ok) throw new Error(data.error || `Couldn't fetch this series from ${sourceLabel}`);
		} catch (e) {
			// A newer link (or closing the modal) took over
			if (controller !== addPreviewAbort || e.name === 'AbortError') return;
			addPreviewAbort = null;
			// The panel stays, so what was already set still goes with the add
			addPreviewState = 'error';
			addSourceInfo.set(addLinkSeriesKey(link), { status: 'error' });
			renderAddSources();
			addPreviewEl.classList.remove('loading');
			renderAddChapterList();
			const message = e instanceof TypeError ? 'Network error - check your connection' : e.message;
			showAddMessage(`${escapeHtml(message)} <a href="#" id="add-preview-retry">Retry</a>`, 'error');
			document.getElementById('add-preview-retry')?.addEventListener('click', (ev) => {
				ev.preventDefault();
				loadAddPreview(link);
			});
			syncAddModalWidth();
			syncAddSubmitState();
			return;
		}
		if (controller !== addPreviewAbort) return;
		addPreviewAbort = null;
		renderAddPreview(data);
	}

	function renderAddPreview(data) {
		const tracked = data.already_tracked;
		addPreviewEl.classList.remove('loading');
		showAddMessage(null);

		const img = document.getElementById('add-preview-cover');
		img.onerror = () => { img.onerror = null; img.src = '/static/placeholder.png'; };
		img.src = displayCoverUrl(((tracked ? tracked.cover_url : data.cover_url) || '/static/placeholder.png').replace(/\s+/g, ''));
		img.alt = tracked ? tracked.title : data.title;
		document.getElementById('add-preview-title').textContent = tracked ? tracked.title : data.title;
		addSourceInfo.set(addLinkSeriesKey(addPreviewUrl), addSourceInfoFrom(data));
		renderAddSources();
		const subtitle = document.getElementById('add-preview-subtitle');
		const controls = document.getElementById('add-preview-controls');

		if (tracked) {
			addPreviewState = 'tracked';
			const parts = ['In your library', STATUS_LABELS_FOR_BOOKMARKS[tracked.status] || tracked.status];
			if (tracked.current_chapter >= 0) parts.push(`read to Ch. ${tracked.current_chapter}`);
			subtitle.textContent = parts.filter(Boolean).join(' · ');
			controls?.classList.add('hidden');
			addPreviewWarningEl.innerHTML = 'This link is already tracked. <button type="button" id="add-preview-open-tracked">Open its settings</button>';
			addPreviewWarningEl.classList.remove('hidden');
			document.getElementById('add-preview-open-tracked')?.addEventListener('click', () => openTrackedSeriesFromAdd(tracked.id));
		} else {
			addPreviewState = 'ready';
			const parts = [];
			const publication = ADD_PUBLICATION_STATUS_LABELS[data.publication_status];
			if (publication) parts.push(publication);
			const count = data.chapters.length;
			parts.push(count ? `${count} chapter${count === 1 ? '' : 's'}` : 'No chapters yet');
			subtitle.textContent = parts.join(' · ');
			controls?.classList.remove('hidden');
			setAddChapterRows(data.chapters);

			// Same title as a tracked series: the add will ask whether this
			// link is another source of it, so just say so up front
			// (Open its settings; with more than one, Search shows them all)
			const [match, ...others] = data.possible_duplicates || [];
			if (match) {
				const statusText = STATUS_LABELS_FOR_BOOKMARKS[match.status];
				// Searched: the shared title most of them have in common (they
				// can each match through a different one), main title on a tie
				let searchTitle = match.title;
				let bestCount = 0;
				const matches = [match, ...others];
				matches.flatMap(m => m.shared_titles || []).forEach(title => {
					const count = matches.filter(m => (m.shared_titles || []).includes(title)).length;
					if (count > bestCount) {
						bestCount = count;
						searchTitle = title;
					}
				});
				addPreviewWarningEl.innerHTML = escapeHtml(`Shares a title with "${match.title}"${statusText ? ` (${statusText})` : ''}`
					+ `${others.length ? ` and ${others.length} more` : ''}, which you already track - adding will ask whether this link is another source of it.`)
					+ '<span class="add-preview-warning-actions">'
					+ `<button type="button" id="add-preview-open-match" title="${escapeHtml(match.title)}">Open its settings</button>`
					+ (others.length ? `<button type="button" id="add-preview-search-matches" title="Search &quot;${escapeHtml(searchTitle)}&quot; in every status">Search all ${matches.length}</button>` : '')
					+ '</span>';
				addPreviewWarningEl.classList.remove('hidden');
				document.getElementById('add-preview-open-match')?.addEventListener('click', () => openTrackedSeriesFromAdd(match.id));
				document.getElementById('add-preview-search-matches')?.addEventListener('click', () => searchDashboardFromAdd(searchTitle));
			} else {
				addPreviewWarningEl.classList.add('hidden');
			}
		}
		syncAddModalWidth();
		syncAddSubmitState();
	}

	async function openTrackedSeriesFromAdd(seriesId) {
		try {
			const res = await fetch(`/api/series/${seriesId}`);
			if (!res.ok) throw new Error('not found');
			const series = await res.json();
			closeAddSeriesModal();
			openEditModal(series);
		} catch (e) {
			showNotification('Failed to open that series', 'error');
		}
	}

	// ── Sources: every link in the field ──
	// The field's comma-separated parts that are supported links, in order -
	// the first part is the primary (the one previewed and added; the rest
	// are attached to the series once it exists).
	function addSourceLinks() {
		return addUrlParts(document.getElementById('new-series-url')?.value)
			.map(raw => ({ raw, link: normalizeAddLink(raw) }))
			.filter(source => source.link)
			.map(source => ({ ...source, label: ADD_PREVIEW_SOURCES.find(s => s.pattern.test(source.link))?.label || '' }));
	}

	function addSourceInfoFrom(data) {
		const tracked = data.already_tracked;
		if (tracked) return { status: 'tracked', latest: tracked.latest_chapter, seriesId: tracked.id, seriesTitle: tracked.title };
		return { status: 'ready', latest: data.latest_chapter };
	}

	// The links after the primary that are already tracked (on some series):
	// a link belongs to one series, so the add skips them rather than fail
	// to attach them - and they likely mean the series is tracked already
	function trackedExtraSources() {
		return addSourceLinks().slice(1)
			.map(source => ({ ...source, info: addSourceInfo.get(addLinkSeriesKey(source.link)) }))
			.filter(source => source.info?.status === 'tracked');
	}

	function renderTrackedExtrasWarning() {
		const warning = document.getElementById('add-source-warning');
		if (!warning) return;
		const tracked = trackedExtraSources();
		if (!tracked.length) {
			warning.classList.add('hidden');
			warning.innerHTML = '';
			return;
		}
		const [first] = tracked;
		const on = first.info.seriesTitle ? ` on "${first.info.seriesTitle}"` : '';
		const text = tracked.length === 1
			? `The ${first.label} link is already in your library${on} - adding will skip it.`
			: `${tracked.length} of these links are already in your library${on ? ` (one${on})` : ''} - adding will skip them.`;
		warning.dataset.seriesId = first.info.seriesId ?? '';
		warning.innerHTML = escapeHtml(text)
			+ '<span class="add-preview-warning-actions">'
			+ (first.info.seriesId ? '<button type="button" data-action="open">Open its settings</button>' : '')
			+ `<button type="button" data-action="remove">Remove from list</button>`
			+ '</span>';
		warning.classList.remove('hidden');
	}

	document.getElementById('add-source-warning')?.addEventListener('click', (e) => {
		const action = e.target.closest('[data-action]')?.dataset.action;
		if (action === 'open') {
			const seriesId = parseInt(e.currentTarget.dataset.seriesId, 10);
			if (seriesId) openTrackedSeriesFromAdd(seriesId);
		} else if (action === 'remove') {
			const input = document.getElementById('new-series-url');
			const drop = new Set(trackedExtraSources().map(source => source.raw));
			if (!input || !drop.size) return;
			input.value = addUrlParts(input.value).filter(part => !drop.has(part)).join(', ');
			handleAddUrlInput({ inputType: 'insertFromPaste' });
		}
	});

	// The links after the first are fetched too (same preview, kept by the
	// server for 10 minutes), for their latest chapter in the list and so
	// making one the primary shows it straight away
	function syncAddExtraSources(e) {
		clearTimeout(addSourcesTimer);
		const fetchExtras = () => {
			addSourceLinks().slice(1).forEach(({ link }) => {
				const key = addLinkSeriesKey(link);
				// fetched already - unless that failed, then the next change retries it
				if (addSourceInfo.has(key) && addSourceInfo.get(key).status !== 'error') return;
				addSourceInfo.set(key, { status: 'loading' });
				fetch(`/api/series/preview?url=${encodeURIComponent(link)}`)
					.then(res => res.json().then(data => res.ok ? addSourceInfoFrom(data) : { status: 'error' }))
					.catch(() => ({ status: 'error' }))
					.then(info => {
						// dropped by a reset (modal closed) in the meantime
						if (addSourceInfo.get(key)?.status !== 'loading') return;
						addSourceInfo.set(key, info);
						renderAddSources();
					});
			});
			renderAddSources();
		};
		// same pause as the primary, so a link being typed isn't fetched per key
		if (e?.inputType === 'insertFromPaste') fetchExtras();
		else addSourcesTimer = setTimeout(fetchExtras, 300);
	}

	function addSourceStatusText(info) {
		if (!info || info.status === 'loading') return '…';
		if (info.status === 'error') return "Couldn't fetch";
		const chapter = info.latest != null ? `Ch. ${info.latest}` : '';
		return info.status === 'tracked' ? `In your library${chapter ? ` · ${chapter}` : ''}` : (chapter || 'No chapters');
	}

	// The Source row (the primary, "+N" for the others) and its list
	function renderAddSources() {
		const sources = addSourceLinks();
		const primary = sources[0];
		const primaryInfo = primary ? addSourceInfo.get(addLinkSeriesKey(primary.link)) : null;
		document.getElementById('add-preview-source-name').textContent = primary?.label || '';
		document.getElementById('add-preview-source-chapter').textContent = primaryInfo?.latest != null ? `Ch. ${primaryInfo.latest}` : '';
		const more = document.getElementById('add-source-more');
		more.textContent = sources.length > 1 ? `+${sources.length - 1}` : '';
		more.classList.toggle('hidden', sources.length < 2);
		document.getElementById('add-source-chevron')?.classList.toggle('hidden', !sources.length);
		document.getElementById('add-source-selector')?.classList.toggle('has-choices', sources.length > 0);
		if (!sources.length) {
			document.getElementById('add-source-menu')?.classList.add('hidden');
			document.getElementById('add-source-selector')?.classList.remove('open');
		}

		renderTrackedExtrasWarning();

		const list = document.getElementById('add-source-list');
		if (!list) return;
		list.innerHTML = sources.map(({ link, label }, i) => {
			const info = addSourceInfo.get(addLinkSeriesKey(link));
			const warn = info?.status === 'tracked' || info?.status === 'error';
			return `
				<div class="settings-source-item add-source-item${i === 0 ? '' : ' add-source-item-choice'}" data-index="${i}" title="${escapeHtml(link)}">
					<span class="settings-source-dot ${i === 0 ? '' : 'inactive'}"></span>
					<span class="settings-source-item-name">${escapeHtml(label)}</span>
					${i === 0 ? '<span class="settings-source-item-badge">PRIMARY</span>' : ''}
					<span class="add-source-item-status${warn ? ' warn' : ''}">${escapeHtml(addSourceStatusText(info))}</span>
					<div class="settings-source-item-actions">
						${i === 0 ? '' : `
							<button type="button" class="btn-icon" data-action="primary" title="Make primary">
								<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
									<path d="M12 2l3.09 6.26L22 9.27l-5 4.87L18.18 21 12 17.77 5.82 21 7 14.14l-5-4.87 6.91-1.01L12 2z"/>
								</svg>
							</button>
						`}
						${isSafeUrl(link) ? `
							<a class="btn-icon" data-action="open" href="${escapeHtml(link)}" target="_blank" rel="noopener noreferrer" title="Open link">
								<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
									<path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
								</svg>
							</a>
						` : ''}
						<button type="button" class="btn-icon danger" data-action="remove" title="Remove this link">
							<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
								<path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
							</svg>
						</button>
					</div>
				</div>
			`;
		}).join('');
	}

	// Rewrites the link field with `index`'s link first (making it the
	// primary) or without it, and previews the new first link. The Last Read
	// picked so far stays: it's the same series from another site.
	function reorderAddSources(index, remove) {
		const input = document.getElementById('new-series-url');
		const chosen = addSourceLinks()[index];
		if (!input || !chosen) return;
		const parts = addUrlParts(input.value);
		parts.splice(parts.indexOf(chosen.raw), 1);
		if (!remove) parts.unshift(chosen.raw);
		input.value = parts.join(', ');
		const first = normalizeAddLink(parts[0] || '');
		if (first && addPanelLink) addPanelLink = addLinkSeriesKey(first);
		closeAddPopovers();
		handleAddUrlInput({ inputType: 'insertFromPaste' });
	}

	// Adds the links in `text` to the field as more sources (", "-separated,
	// the way the extension writes it), skipping unsupported ones and series
	// already in the list. Returns how many were added.
	function appendAddSources(text) {
		const input = document.getElementById('new-series-url');
		if (!input) return 0;
		const known = new Set(addSourceLinks().map(source => addLinkSeriesKey(source.link)));
		const fresh = [];
		addUrlParts(text).forEach(part => {
			const link = normalizeAddLink(part);
			if (!link || known.has(addLinkSeriesKey(link))) return;
			known.add(addLinkSeriesKey(link));
			fresh.push(part);
		});
		if (!fresh.length) return 0;
		input.value = [...addUrlParts(input.value), ...fresh].join(', ');
		handleAddUrlInput({ inputType: 'insertFromPaste' });
		return fresh.length;
	}

	// Pasting a link into a field that already has one adds it as another
	// source instead of gluing the two together - select all first to
	// replace instead
	document.getElementById('new-series-url')?.addEventListener('paste', (e) => {
		const input = e.target;
		const pasted = e.clipboardData?.getData('text') || '';
		const replacing = input.selectionStart === 0 && input.selectionEnd === input.value.length;
		if (replacing || !addSourceLinks().length || !addUrlParts(pasted).some(part => normalizeAddLink(part))) return;
		e.preventDefault();
		if (appendAddSources(pasted)) {
			input.setSelectionRange(input.value.length, input.value.length);
		} else {
			showNotification('That series link is already in the list', 'error');
		}
	});

	// The Source list's own "add another link" box
	function addSourceFromMenu() {
		const box = document.getElementById('add-source-new-input');
		if (!box?.value.trim()) return;
		if (appendAddSources(box.value)) {
			box.value = '';
		} else {
			showNotification('Not a new MangaDex, Kagane, Atsumaru, AsuraScans, HiveToons, Flame Comics, Thunderscans or Comix link', 'error');
		}
	}
	document.getElementById('add-source-new-submit')?.addEventListener('click', addSourceFromMenu);
	document.getElementById('add-source-new-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); addSourceFromMenu(); }
	});

	document.getElementById('add-source-list')?.addEventListener('click', (e) => {
		const row = e.target.closest('.add-source-item');
		if (!row) return;
		const index = parseInt(row.dataset.index, 10);
		const action = e.target.closest('[data-action]')?.dataset.action;
		if (action === 'open') {
			// a real link - the browser opens it (so middle-click works too)
			return;
		} else if (action === 'remove') {
			reorderAddSources(index, true);
		} else if (index > 0) {
			// the star, or anywhere else on the row
			reorderAddSources(index, false);
		}
	});

	// The dashboard searched for `title` across every status (with the
	// Mature/Explicit excludes set back to neutral), the same way a Stats
	// page /dashboard?search= link opens it, so every tracked series sharing
	// the title shows whatever the current filters are.
	function searchDashboardFromAdd(title) {
		closeAddSeriesModal();
		if (!searchInput) return;
		searchInput.value = title;
		document.getElementById('search-clear-btn')?.classList.add('show');
		const fs = captureCurrentFilterState();
		fs.status = 'all';
		fs.rating = [];
		applyFilterBookmarkState(fs);
		loadPage();
	}

	document.getElementById('add-preview-back')?.addEventListener('click', closeAddSeriesModal);

	const newSeriesUrlInput = document.getElementById('new-series-url');
	newSeriesUrlInput?.addEventListener('input', handleAddUrlInput);
	newSeriesUrlInput?.addEventListener('keydown', (e) => {
		if (e.key !== 'Enter') return;
		e.preventDefault();
		const btn = document.getElementById('btn-add-submit');
		if (btn && !btn.disabled) btn.click();
	});

// ─── Add Series modal: Related series view ───────────────────────
// Your series that have related series (sequels, spin-offs, side
// stories...): each with your status and links to its own sources, and its
// related ones behind "Show related" - each openable on MangaDex /
// Atsumaru, added from here, or opened if you track it already. Read while
// each series' chapters are fetched (backend/related_series.py), or all at
// once with "Check now". Newest first: whatever turned up since the last
// look is on top, marked New and counted on the button. Hiding a series
// keeps it hidden until another related series of it turns up. On phones
// the view goes full screen (style.css, "RELATED SERIES - MOBILE").
	const RELATION_LABELS = {
		prequel: 'Prequel', sequel: 'Sequel', main_story: 'Main story', side_story: 'Side story',
		spin_off: 'Spin-off', alternate_story: 'Alternate story', alternate_version: 'Alternate version',
		same_franchise: 'Same franchise', shared_universe: 'Shared universe', adapted_from: 'Adapted from',
		based_on: 'Based on', adaptation: 'Adaptation', preserialization: 'Pre-serialization',
		serialization: 'Serialization', colored: 'Colored', monochrome: 'Monochrome', doujinshi: 'Doujinshi'
	};
	// Chips in this order, anything else after them
	const RELATION_ORDER = Object.keys(RELATION_LABELS);
	// Off until turned on - fan works and recolours would bury the rest
	const RELATED_DEFAULT_HIDDEN = ['doujinshi', 'colored', 'monochrome'];
	const RELATED_HIDDEN_KEY = 'relatedHiddenRelations';
	const RELATED_SORT_KEY = 'relatedSort';
	const RELATED_TRACKED_KEY = 'relatedShowTracked';
	const RELATED_PAGE = 30;
	const addRelatedToggleBtn = document.getElementById('btn-add-series-related-toggle');
	const addRelatedView = document.getElementById('add-series-related-view');
	const ADD_RELATED_ICON_HTML = addRelatedToggleBtn ? addRelatedToggleBtn.innerHTML : '';
	const ADD_RELATED_OPEN_SVG = '<svg xmlns="http://www.w3.org/2000/svg" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/></svg>';
	let addRelatedData = null;     // /api/related-series
	let addRelatedShowHidden = false;
	let addRelatedLimit = RELATED_PAGE;
	let addRelatedPollTimer = null;
	// series ids whose related list is open - closed until asked for
	const addRelatedExpanded = new Set();

	function loadRelatedHiddenRelations() {
		try {
			const saved = JSON.parse(localStorage.getItem(RELATED_HIDDEN_KEY));
			if (Array.isArray(saved)) return new Set(saved);
		} catch (e) { /* storage unavailable */ }
		return new Set(RELATED_DEFAULT_HIDDEN);
	}
	let addRelatedHiddenRelations = loadRelatedHiddenRelations();

	// the related series you already track, listed too (the In library chip)
	let addRelatedShowTracked = true;
	try { if (localStorage.getItem(RELATED_TRACKED_KEY) === '0') addRelatedShowTracked = false; } catch (e) { /* ignore */ }
	// 'related': the newest related series first (the ones found since
	// their series' first check, latest first, then by when the site added
	// them); 'series': the series you added last first
	let addRelatedSort = 'related';
	const RELATED_SORTS = ['related', 'series'];
	try {
		const saved = localStorage.getItem(RELATED_SORT_KEY);
		if (RELATED_SORTS.includes(saved)) addRelatedSort = saved;
	} catch (e) { /* ignore */ }
	// Only the series with this reading status ('all': every one)
	const RELATED_STATUS_KEY = 'relatedStatus';
	let addRelatedStatus = 'all';
	try {
		const saved = localStorage.getItem(RELATED_STATUS_KEY);
		if (saved && STATUS_LABELS_FOR_BOOKMARKS[saved]) addRelatedStatus = saved;
	} catch (e) { /* ignore */ }

	// "Last added (related)": found since the first check wins, then the
	// site's date - compared as [found, added] strings, '' when unknown
	function relatedNewestKey(items) {
		return items.reduce((best, item) => {
			const key = [item.is_initial ? '' : item.first_seen_at, item.source_created_at || ''];
			return key[0] > best[0] || (key[0] === best[0] && key[1] > best[1]) ? key : best;
		}, ['', '']);
	}

	function sortAddRelated(entries) {
		const byKey = addRelatedSort === 'series'
			? entry => [entry.group.added_at || '', '']
			: entry => relatedNewestKey(entry.view.untracked);
		const keys = new Map(entries.map(entry => [entry, byKey(entry)]));
		return entries.sort((a, b) => {
			const ka = keys.get(a), kb = keys.get(b);
			if (ka[0] !== kb[0]) return ka[0] < kb[0] ? 1 : -1;
			if (ka[1] !== kb[1]) return ka[1] < kb[1] ? 1 : -1;
			return a.g - b.g;
		});
	}

	function saveRelatedHiddenRelations() {
		try { localStorage.setItem(RELATED_HIDDEN_KEY, JSON.stringify([...addRelatedHiddenRelations])); } catch (e) { /* ignore */ }
	}

	// A series' own page, opened where its related series are: MangaDex's
	// Related tab; Atsumaru has no tab or anchor (its Relations section is
	// near the bottom of a page built by script), so a text fragment scrolls
	// the browser to that heading. Other sites don't list relations.
	function relatedSectionUrl(url, sourceType) {
		const base = url.split('#')[0];
		if (sourceType === 'mangadex') return `${base.split('?')[0]}?tab=related`;
		if (sourceType === 'atsu') return `${base}#:~:text=Relations`;
		return url;
	}

	function relationLabel(relation) {
		return RELATION_LABELS[relation] || relation.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase());
	}

	// Shown with the chips as they're set: one of its relations is turned on
	function relationsShown(relations) {
		return relations.some(relation => !addRelatedHiddenRelations.has(relation));
	}

	// Hidden with its series: it was there when the series was hidden (a
	// related series that turned up since isn't). Any of its ids will do -
	// its ids are one series on several sites, so another site listing it
	// later is nothing new and doesn't bring the series back.
	function coveredByHide(ids, hiddenIds) {
		return !!hiddenIds && ids.some(id => hiddenIds.includes(id));
	}

	// A series' related ones the chips show, and whether the series is hidden
	// (all of those were there when it was hidden)
	// Hidden goes by the ones you don't track: a tracked one turning up
	// has nothing to add, so it doesn't bring the series back
	function relatedGroupView(group) {
		const related = group.related.filter(item => relationsShown(item.relations)
			&& (addRelatedShowTracked || !item.tracked));
		const untracked = related.filter(item => !item.tracked);
		return {
			related, untracked,
			hidden: related.length > 0 && !!group.hidden_ids
				&& untracked.every(item => coveredByHide(item.ids, group.hidden_ids))
		};
	}

	function isAddRelatedViewOpen() {
		return !!addRelatedView && !addRelatedView.classList.contains('hidden');
	}

	function setAddRelatedBadge(count) {
		// looked up each time: the button's contents are swapped for the back
		// arrow while the list is open, and put back as a new badge element
		const badge = document.getElementById('add-related-badge');
		if (!badge) return;
		badge.textContent = count > 99 ? '99+' : count;
		badge.classList.toggle('hidden', !count);
		if (addRelatedToggleBtn) {
			addRelatedToggleBtn.title = count
				? `Related series - ${count} new since you last looked`
				: 'Related series of your library (sequels, spin-offs...)';
		}
	}

	// The badge: new related series the list would show
	function refreshAddRelatedBadge() {
		if (!addRelatedToggleBtn) return;
		fetch('/api/related-series/summary')
			.then(res => res.ok ? res.json() : null)
			.then(data => {
				if (!data || isAddRelatedViewOpen()) return;
				setAddRelatedBadge(data.new.filter(item =>
					relationsShown(item.relations) && !coveredByHide(item.ids, item.hidden_ids)
					&& (addRelatedStatus === 'all' || item.series_status === addRelatedStatus)).length);
			})
			.catch(() => {});
	}

	async function loadAddRelated() {
		const res = await fetch('/api/related-series');
		if (!res.ok) throw new Error(`HTTP ${res.status}`);
		return res.json();
	}

	async function openAddRelatedView() {
		if (!addRelatedView || !addSeriesUrlView) return;
		closeAddPopovers();
		addSeriesUrlView.classList.add('hidden');
		addSeriesSearchView?.classList.add('hidden');
		addSeriesSearchToggleBtn?.classList.add('hidden');
		addRelatedView.classList.remove('hidden');
		addRelatedToggleBtn.innerHTML = ADD_SERIES_BACK_ICON;
		addRelatedToggleBtn.title = 'Back to adding a series';
		if (addSeriesModalTitle) addSeriesModalTitle.textContent = 'Related Series';
		syncAddModalWidth();
		addRelatedShowHidden = false;
		addRelatedLimit = RELATED_PAGE;
		addRelatedExpanded.clear();
		document.getElementById('add-related-list').innerHTML =
			'<p class="add-preview-message"><span class="add-preview-spinner"></span><span>Loading…</span></p>';
		try {
			addRelatedData = await loadAddRelated();
		} catch (e) {
			addRelatedData = null;
			document.getElementById('add-related-list').innerHTML =
				`<p class="add-preview-message error">Couldn't load the related series (${escapeHtml(e.message)})</p>`;
			return;
		}
		if (!isAddRelatedViewOpen()) return;
		renderAddRelated();
		// Looked at: what's New now stays marked until the list is next opened
		fetch('/api/related-series/seen', { method: 'POST' }).catch(() => {});
		if (addRelatedData.scan?.running) pollAddRelatedScan();
	}

	function closeAddRelatedView() {
		clearTimeout(addRelatedPollTimer);
		if (!isAddRelatedViewOpen()) return;
		addRelatedView.classList.add('hidden');
		addSeriesUrlView?.classList.remove('hidden');
		addSeriesSearchToggleBtn?.classList.remove('hidden');
		addRelatedToggleBtn.innerHTML = ADD_RELATED_ICON_HTML;
		if (addSeriesModalTitle) addSeriesModalTitle.textContent = 'Add New Series';
		setAddRelatedBadge(0);
		syncAddModalWidth();
	}

	// While "Check now" runs: its progress, and the list again once it's done
	function pollAddRelatedScan() {
		clearTimeout(addRelatedPollTimer);
		addRelatedPollTimer = setTimeout(async () => {
			if (!isAddRelatedViewOpen()) return;
			try {
				const data = await loadAddRelated();
				if (!isAddRelatedViewOpen()) return;
				// keep what's marked New from when the list was opened
				const wasNew = new Set((addRelatedData?.series || []).flatMap(group =>
					group.related.filter(item => item.is_new).map(item => item.ids.join(','))));
				data.series.forEach(group => group.related.forEach(item => {
					if (wasNew.has(item.ids.join(','))) item.is_new = true;
				}));
				addRelatedData = data;
				renderAddRelated();
				if (data.scan?.running) pollAddRelatedScan();
			} catch (e) {
				pollAddRelatedScan();
			}
		}, 3000);
	}

	function renderAddRelatedStatus() {
		const status = document.getElementById('add-related-status');
		const scanBtn = document.getElementById('btn-add-related-scan');
		const scan = addRelatedData?.scan;
		if (!status || !scan) return;
		const labels = { mangadex: 'MangaDex', atsu: 'Atsumaru' };
		if (scan.running) {
			status.innerHTML = `<span class="add-preview-spinner"></span><span>Checking ${escapeHtml(labels[scan.source] || '')} ${scan.total ? `${scan.done}/${scan.total}` : ''}…</span>`;
		} else {
			const text = `Relations known for ${scan.checked_series} of ${scan.total_series} series - `
				+ 'updated as their chapters are fetched'
				+ (scan.last_checked ? `, last ${formatTimeAgo(scan.last_checked).toLowerCase()}` : '');
			status.innerHTML = `<span>${escapeHtml(text)}${scan.error ? ` - <span class="error">${escapeHtml(scan.error)}</span>` : ''}</span>`;
		}
		if (scanBtn) scanBtn.disabled = !!scan.running;
	}

	function renderAddRelatedChips(views) {
		const chips = document.getElementById('add-related-chips');
		if (!chips) return;
		// every related series of the series that aren't hidden, chips aside
		const counts = new Map();
		addRelatedData.series.forEach((group, i) => {
			if (views[i].hidden) return;
			group.related.forEach(item => new Set(item.relations).forEach(relation =>
				counts.set(relation, (counts.get(relation) || 0) + 1)));
		});
		const relations = [...counts.keys()].sort((a, b) => {
			const rank = r => RELATION_ORDER.includes(r) ? RELATION_ORDER.indexOf(r) : RELATION_ORDER.length;
			return rank(a) - rank(b) || a.localeCompare(b);
		});
		const hiddenCount = views.filter(view => view.hidden).length;
		const allOn = relations.every(relation => !addRelatedHiddenRelations.has(relation));
		chips.dataset.relations = JSON.stringify(relations);
		// Select all, In library, then the relation types
		chips.innerHTML = (relations.length ? `
			<button type="button" class="add-related-chip add-related-chip-all" data-all-toggle="${allOn ? 'none' : 'all'}">
				${allOn ? 'Deselect all' : 'Select all'}
			</button>` : '') + `
			<button type="button" class="add-related-chip add-related-chip-library${addRelatedShowTracked ? ' active' : ''}" data-library-toggle="1" title="Also list the related series you already track">
				In library
			</button>` + relations.map(relation => `
			<button type="button" class="add-related-chip${addRelatedHiddenRelations.has(relation) ? '' : ' active'}" data-relation="${escapeHtml(relation)}">
				${escapeHtml(relationLabel(relation))} <span>${counts.get(relation)}</span>
			</button>
		`).join('') + (hiddenCount ? `
			<button type="button" class="add-related-chip add-related-chip-hidden${addRelatedShowHidden ? ' active' : ''}" data-hidden-toggle="1" title="The series you hid">
				Hidden <span>${hiddenCount}</span>
			</button>` : '');
	}

	function renderAddRelatedRow(item, g, i) {
		const details = [ADD_PUBLICATION_STATUS_LABELS[item.status] || '', item.medium === 'Novel' ? 'Novel' : ''];
		if (item.source_created_at) details.push(`added to MangaDex ${formatTimeAgo(item.source_created_at).toLowerCase()}`);
		else if (!item.is_initial) details.push(`found ${formatTimeAgo(item.first_seen_at).toLowerCase()}`);
		const tracked = item.tracked;
		const trackedStatus = tracked && STATUS_LABELS_FOR_BOOKMARKS[tracked.status] ? tracked.status : '';
		const cover = item.cover_url && (isSafeUrl(item.cover_url) || /^\/(?!\/)/.test(item.cover_url))
			? item.cover_url : '/static/placeholder.png';
		return `
			<div class="add-related-row${tracked ? ' tracked' : ''}" data-group="${g}" data-index="${i}">
				<img class="add-related-row-cover" src="${escapeHtml(displayCoverUrl(cover, 256))}" data-related-ids="${escapeHtml(item.ids.join(','))}" alt="" loading="lazy" referrerpolicy="no-referrer" />
				<div class="add-related-row-info">
					<div class="add-related-row-title">
						<span class="add-related-relation">${escapeHtml(item.relations.map(relationLabel).join(' · '))}</span>
						${item.is_new ? '<span class="add-related-new">NEW</span>' : ''}
						<span class="add-related-row-name" title="${escapeHtml(tracked ? `Tracked as "${tracked.title}"` : item.title)}">${escapeHtml(item.title)}</span>
						${tracked ? '<span class="add-related-in-library">In your library</span>' : ''}
						${trackedStatus ? `<span class="add-related-status-pill" data-status="${trackedStatus}">${escapeHtml(STATUS_LABELS_FOR_BOOKMARKS[trackedStatus])}</span>` : ''}
					</div>
					<div class="add-related-meta">${escapeHtml(details.filter(Boolean).join(' · '))}</div>
				</div>
				<div class="add-related-links">
					${item.links.filter(link => isSafeUrl(link.url)).map(link => `
						<a class="add-related-link" href="${escapeHtml(link.url)}" target="_blank" rel="noopener noreferrer" title="Open it on ${escapeHtml(link.source_label)}">
							${escapeHtml(link.source_label)} ${ADD_RELATED_OPEN_SVG}
						</a>`).join('')}
					${tracked
						? `<button type="button" class="add-related-use secondary" data-action="open" title="Open its Series Settings">Open</button>`
						: '<button type="button" class="add-related-use" data-action="use" title="Search the sites for it, to add it">Add</button>'}
				</div>
			</div>
		`;
	}

	// Covers of the related series shown - MangaDex's are looked up only
	// now, the first time each is shown, then kept (Atsumaru's come with
	// their relations). item.cover_url: null = not looked up yet, '' = none.
	// One request per cover, shared: a view asking for covers already on
	// their way (the list and the Settings window at once, or the list drawn
	// again) waits for that request instead of skipping them.
	const relatedCoverRequests = new Map(); // related id -> Promise of its cover (undefined: not found)
	async function loadRelatedRowCovers(items, container) {
		const wanted = items.filter(item => item.cover_url === null);
		if (!wanted.length) return;
		const ids = wanted.flatMap(item => item.ids).filter(id => !relatedCoverRequests.has(id));
		if (ids.length) {
			const request = fetch('/api/related-series/covers', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ ids })
			})
				.then(res => res.ok ? res.json() : { covers: {} })
				.then(data => data.covers || {})
				.catch(() => ({}));
			ids.forEach(id => relatedCoverRequests.set(id, request.then(covers => covers[id])));
			// the next time they're shown asks again (failed or not found yet)
			request.finally(() => ids.forEach(id => relatedCoverRequests.delete(id)));
		}
		// taken now, before anything's awaited and the map is cleared
		const waits = wanted.map(item => Promise.all(item.ids.map(id => relatedCoverRequests.get(id))));
		(await Promise.all(waits)).forEach((covers, i) => {
			const item = wanted[i];
			const found = covers.filter(cover => cover !== undefined);
			if (!found.length || item.cover_url !== null) return;
			item.cover_url = found.find(Boolean) || '';
			if (!item.cover_url || !isSafeUrl(item.cover_url)) return;
			container?.querySelectorAll(`img[data-related-ids="${item.ids.join(',')}"]`)
				.forEach(img => { img.src = displayCoverUrl(item.cover_url, 256); });
		});
	}

	// A cover that fails to load (a slow first download, a hiccup) is tried
	// twice more, a little later each time, before the placeholder stays
	document.addEventListener('error', (e) => {
		const img = e.target;
		if (!(img instanceof HTMLImageElement) || !img.classList.contains('add-related-row-cover')) return;
		if (img.src.includes('/static/placeholder.png')) return;
		const tries = parseInt(img.dataset.coverTries || '0', 10);
		if (tries >= 2) {
			img.src = '/static/placeholder.png';
			return;
		}
		img.dataset.coverTries = tries + 1;
		const url = img.src.replace(/[?&]retry=\d+$/, '');
		setTimeout(() => {
			if (img.isConnected) img.src = `${url}${url.includes('?') ? '&' : '?'}retry=${tries + 1}`;
		}, 1500 * (tries + 1));
	}, true);

	function renderAddRelated() {
		const list = document.getElementById('add-related-list');
		if (!list || !addRelatedData) return;
		const groups = addRelatedData.series;
		const views = groups.map(relatedGroupView);
		renderAddRelatedStatus();
		renderAddRelatedChips(views);
		if (addRelatedShowHidden && !views.some(view => view.hidden)) addRelatedShowHidden = false;
		const shown = sortAddRelated(groups.map((group, g) => ({ group, g, view: views[g] }))
			.filter(({ group, view }) => view.related.length && view.hidden === addRelatedShowHidden
				&& (addRelatedStatus === 'all' || group.status === addRelatedStatus)));

		if (!shown.length) {
			const scan = addRelatedData.scan;
			const never = scan && !scan.checked_series;
			list.innerHTML = `<p class="add-related-empty">${
				never && !scan.running ? 'Nothing read yet - it fills in as your series\' chapters are fetched, or "Check now" reads them all (MangaDex takes under a minute, Atsumaru longer).'
				: groups.length ? 'Nothing to show - try another status, or turning on more relation types above.'
				: 'No related series found that you don\'t already track.'}</p>`;
			return;
		}

		list.innerHTML = shown.slice(0, addRelatedLimit).map(({ group, g, view }) => {
			// our own /static/... path, not a protocol-relative //host link
			const cover = group.cover_url && (isSafeUrl(group.cover_url) || /^\/(?!\/)/.test(group.cover_url))
				? group.cover_url : '/static/placeholder.png';
			const open = addRelatedExpanded.has(group.series_id);
			const newCount = view.related.filter(item => item.is_new).length;
			const status = STATUS_LABELS_FOR_BOOKMARKS[group.status] ? group.status : '';
			return `
				<div class="add-related-group" data-group="${g}">
					<img class="add-related-cover" src="${escapeHtml(displayCoverUrl(cover, 256))}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.onerror=null;this.src='/static/placeholder.png'" />
					<div class="add-related-group-body">
						<div class="add-related-group-head">
							<button type="button" class="add-related-series" data-series-id="${group.series_id}" title="Open its Series Settings">${escapeHtml(group.title)}</button>
							${status ? `<span class="add-related-status-pill" data-status="${status}">${escapeHtml(STATUS_LABELS_FOR_BOOKMARKS[status])}</span>` : ''}
							<button type="button" class="add-related-dismiss" data-action="${addRelatedShowHidden ? 'unhide' : 'hide'}"
								title="${addRelatedShowHidden ? 'Show it in the list again' : 'Hide it - it comes back if another related series turns up'}">${addRelatedShowHidden ? 'Unhide' : 'Hide'}</button>
						</div>
						<div class="add-related-group-actions">
							${group.sources.filter(source => isSafeUrl(source.url)).map(source => `
								<a class="add-related-link" href="${escapeHtml(relatedSectionUrl(source.url, source.source_type))}" target="_blank" rel="noopener noreferrer"
									title="${['mangadex', 'atsu'].includes(source.source_type) ? 'Open its related series' : 'Open it'} on ${escapeHtml(READABLE_ON_LABELS_FOR_BOOKMARKS[source.source_type] || source.source_type)}">
									${escapeHtml(READABLE_ON_LABELS_FOR_BOOKMARKS[source.source_type] || source.source_type)} ${ADD_RELATED_OPEN_SVG}
								</a>`).join('')}
							<button type="button" class="add-related-toggle${open ? ' open' : ''}" data-action="toggle">
								${open ? 'Hide related' : `Show related (${view.related.length})`}
								${newCount ? `<span class="add-related-new">${newCount} NEW</span>` : ''}
							</button>
						</div>
						${open ? `<div class="add-related-rows">${view.related.map(item => renderAddRelatedRow(item, g, group.related.indexOf(item))).join('')}</div>` : ''}
					</div>
				</div>
			`;
		}).join('') + (shown.length > addRelatedLimit
			? `<button type="button" class="add-related-show-more" id="add-related-show-more">Show more (${shown.length - addRelatedLimit} series left)</button>`
			: '');
		// the rows of the open cards
		loadRelatedRowCovers(shown.slice(0, addRelatedLimit)
			.filter(({ group }) => addRelatedExpanded.has(group.series_id))
			.flatMap(({ view }) => view.related), list);
	}

	// A related series picked: its title is searched on the sites (as the
	// search view does), to add it from whichever has it - nothing is added
	// or previewed until a link is pasted. Its MangaDex/Atsumaru links are on
	// the row for when those are the ones wanted.
	function useAddRelated(item) {
		closeAddRelatedView();
		searchAddSourcesFor(item.title);
	}

	async function setAddRelatedHidden(group, hidden) {
		// every related id it has now, chips aside - one not among them brings it back
		const relatedIds = [...new Set(group.related.filter(item => !item.tracked).flatMap(item => item.ids))];
		try {
			const res = await fetch('/api/related-series/hide', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ series_id: group.series_id, related_ids: relatedIds, hidden })
			});
			if (!res.ok) throw new Error();
			group.hidden_ids = hidden ? relatedIds : null;
			renderAddRelated();
		} catch (e) {
			showNotification(hidden ? "Couldn't hide it" : "Couldn't bring it back", 'error');
		}
	}

	addRelatedToggleBtn?.addEventListener('click', () => {
		if (isAddRelatedViewOpen()) closeAddRelatedView();
		else openAddRelatedView();
	});
	document.getElementById('btn-add-related-back')?.addEventListener('click', closeAddRelatedView);

	document.getElementById('btn-add-related-scan')?.addEventListener('click', async () => {
		try {
			const res = await fetch('/api/related-series/scan', { method: 'POST' });
			const data = await res.json();
			if (!data.started && !data.scan?.running) showNotification('A check is already running', 'info');
			if (addRelatedData) {
				addRelatedData.scan = { ...data.scan, running: true };
				renderAddRelatedStatus();
			}
			pollAddRelatedScan();
		} catch (e) {
			showNotification("Couldn't start the check", 'error');
		}
	});

	const addRelatedSortSelect = document.getElementById('add-related-sort');
	if (addRelatedSortSelect) {
		addRelatedSortSelect.value = addRelatedSort;
		addRelatedSortSelect.addEventListener('change', () => {
			addRelatedSort = RELATED_SORTS.includes(addRelatedSortSelect.value) ? addRelatedSortSelect.value : 'related';
			try { localStorage.setItem(RELATED_SORT_KEY, addRelatedSort); } catch (e) { /* ignore */ }
			addRelatedLimit = RELATED_PAGE;
			renderAddRelated();
			document.getElementById('add-related-list')?.scrollTo(0, 0);
		});
	}

	const addRelatedStatusSelect = document.getElementById('add-related-status-filter');
	if (addRelatedStatusSelect) {
		addRelatedStatusSelect.value = addRelatedStatus;
		addRelatedStatusSelect.addEventListener('change', () => {
			addRelatedStatus = STATUS_LABELS_FOR_BOOKMARKS[addRelatedStatusSelect.value] ? addRelatedStatusSelect.value : 'all';
			try { localStorage.setItem(RELATED_STATUS_KEY, addRelatedStatus); } catch (e) { /* ignore */ }
			addRelatedLimit = RELATED_PAGE;
			renderAddRelated();
			document.getElementById('add-related-list')?.scrollTo(0, 0);
		});
	}

	document.getElementById('add-related-chips')?.addEventListener('click', (e) => {
		const chip = e.target.closest('.add-related-chip');
		if (!chip) return;
		if (chip.dataset.hiddenToggle) {
			addRelatedShowHidden = !addRelatedShowHidden;
		} else if (chip.dataset.libraryToggle) {
			addRelatedShowTracked = !addRelatedShowTracked;
			try { localStorage.setItem(RELATED_TRACKED_KEY, addRelatedShowTracked ? '1' : '0'); } catch (err) { /* ignore */ }
		} else if (chip.dataset.allToggle) {
			// every relation type listed on or off at once
			let listed = [];
			try { listed = JSON.parse(e.currentTarget.dataset.relations || '[]'); } catch (err) { /* none */ }
			if (chip.dataset.allToggle === 'all') addRelatedHiddenRelations.clear();
			else listed.forEach(relation => addRelatedHiddenRelations.add(relation));
			saveRelatedHiddenRelations();
		} else {
			const relation = chip.dataset.relation;
			if (addRelatedHiddenRelations.has(relation)) addRelatedHiddenRelations.delete(relation);
			else addRelatedHiddenRelations.add(relation);
			saveRelatedHiddenRelations();
		}
		addRelatedLimit = RELATED_PAGE;
		renderAddRelated();
	});

	document.getElementById('add-related-list')?.addEventListener('click', (e) => {
		if (e.target.closest('#add-related-show-more')) {
			addRelatedLimit += RELATED_PAGE;
			renderAddRelated();
			return;
		}
		// the site links are real links - the browser opens them
		if (e.target.closest('a')) return;
		const series = e.target.closest('.add-related-series');
		if (series) {
			openTrackedSeriesFromAdd(parseInt(series.dataset.seriesId, 10));
			return;
		}
		const action = e.target.closest('[data-action]')?.dataset.action;
		const groupEl = e.target.closest('.add-related-group');
		const group = groupEl ? addRelatedData?.series[parseInt(groupEl.dataset.group, 10)] : null;
		if (!group || !action) return;
		if (action === 'toggle') {
			if (addRelatedExpanded.has(group.series_id)) addRelatedExpanded.delete(group.series_id);
			else addRelatedExpanded.add(group.series_id);
			renderAddRelated();
		} else if (action === 'hide' || action === 'unhide') {
			setAddRelatedHidden(group, action === 'hide');
		} else if (action === 'use' || action === 'open') {
			const row = e.target.closest('.add-related-row');
			const item = row ? group.related[parseInt(row.dataset.index, 10)] : null;
			if (!item) return;
			if (action === 'open' && item.tracked) openTrackedSeriesFromAdd(item.tracked.id);
			else useAddRelated(item);
		}
	});

// ─── Series Settings: Related Series button ──────────────────────
// The related series of the series open in Settings, in a window on top of
// it (like the note's), so Settings' unsaved changes stay - only Add or
// Open leave it. Same rows as the Add modal's list: every relation type,
// the ones the chips there leave off (doujinshi...) and the ones you
// already track last. Full screen on phones (style.css, "RELATED SERIES -
// MOBILE").
	const relatedModal = document.getElementById('related-modal');
	let relatedModalItems = [];
	// 'all' | 'not_added' | 'library' - the window's switch, when it has
	// both; remembered from one window (and visit) to the next
	const RELATED_MODAL_FILTER_KEY = 'relatedModalFilter';
	const RELATED_MODAL_FILTERS = ['all', 'not_added', 'library'];
	let relatedModalFilter = 'all';
	try {
		const saved = localStorage.getItem(RELATED_MODAL_FILTER_KEY);
		if (RELATED_MODAL_FILTERS.includes(saved)) relatedModalFilter = saved;
	} catch (e) { /* storage unavailable */ }

	// ── The button: its count, greyed out while there's nothing to show ──
	function applySettingsRelatedButton(data) {
		const btn = document.getElementById('btn-related-series');
		if (!btn) return;
		const items = data.series[0]?.related || [];
		const notAdded = items.filter(item => !item.tracked).length;
		btn.disabled = !items.length;
		btn.textContent = items.length ? `Related Series (${items.length})` : 'Related Series';
		btn.title = items.length
			? `${items.length} related${notAdded ? ` · ${notAdded} not added yet` : ' · all in your library'}`
			: data.checked
				? "MangaDex and Atsumaru don't list any related series for it"
				: "Its related series haven't been read yet - Check Now reads them";
	}

	let settingsRelatedTicket = 0;
	async function refreshSettingsRelatedButton(seriesId = currentSeriesIdForEdit) {
		const btn = document.getElementById('btn-related-series');
		if (!btn || !seriesId) return;
		const ticket = ++settingsRelatedTicket;
		btn.disabled = true;
		btn.textContent = 'Related Series';
		btn.title = 'Looking up its related series…';
		try {
			const data = await takeSettingsData(settingsRelatedUrl(seriesId));
			// Settings moved on to another series in the meantime
			if (ticket !== settingsRelatedTicket || currentSeriesIdForEdit !== seriesId) return;
			applySettingsRelatedButton(data);
		} catch (e) {
			if (ticket !== settingsRelatedTicket) return;
			// couldn't tell - left usable, the window says what went wrong
			btn.disabled = false;
			btn.title = 'The series related to this one (sequels, spin-offs...)';
		}
	}
	// openEditModal (outside this block) calls it for every series opened
	window.refreshSettingsRelatedButton = refreshSettingsRelatedButton;

	function renderRelatedModalList() {
		const list = document.getElementById('related-modal-list');
		const filter = document.getElementById('related-modal-filter');
		const notAdded = relatedModalItems.filter(item => !item.tracked);
		const inLibrary = relatedModalItems.filter(item => item.tracked);
		// the switch only when there's something on both sides of it -
		// without it everything shows, the choice kept for the next series
		const hasSwitch = notAdded.length > 0 && inLibrary.length > 0;
		if (hasSwitch) {
			filter.innerHTML = [['all', 'All', relatedModalItems.length], ['not_added', 'Not added', notAdded.length], ['library', 'In library', inLibrary.length]]
				.map(([value, label, count]) => `
					<button type="button" class="related-modal-filter-btn${relatedModalFilter === value ? ' active' : ''}" data-filter="${value}">
						${label} <span>${count}</span>
					</button>`).join('');
			filter.classList.remove('hidden');
		} else {
			filter.classList.add('hidden');
			filter.innerHTML = '';
		}
		const shown = !hasSwitch ? relatedModalItems
			: relatedModalFilter === 'not_added' ? notAdded
			: relatedModalFilter === 'library' ? inLibrary : relatedModalItems;
		list.innerHTML = shown.map(item => renderAddRelatedRow(item, 0, relatedModalItems.indexOf(item))).join('');
		list.scrollTop = 0;
		loadRelatedRowCovers(shown, list);
	}

	function closeRelatedModal() {
		relatedModal?.classList.add('hidden');
	}

	async function openRelatedModal() {
		const seriesId = currentSeriesIdForEdit;
		if (!relatedModal || !seriesId) return;
		const list = document.getElementById('related-modal-list');
		const status = document.getElementById('related-modal-status');
		document.getElementById('related-modal-title').textContent = `Related to ${currentSeriesForEdit?.title || 'this series'}`;
		relatedModalItems = [];
		status.textContent = '';
		document.getElementById('related-modal-filter')?.classList.add('hidden');
		list.innerHTML = '<p class="add-preview-message"><span class="add-preview-spinner"></span><span>Loading…</span></p>';
		relatedModal.classList.remove('hidden');
		// focused so Escape reaches it (the keydown listener below)
		relatedModal.querySelector('.related-modal-content')?.focus();
		let data;
		try {
			const res = await fetch(`/api/related-series?series_id=${seriesId}`);
			if (!res.ok) throw new Error(`HTTP ${res.status}`);
			data = await res.json();
		} catch (e) {
			list.innerHTML = `<p class="add-preview-message error">Couldn't load its related series (${escapeHtml(e.message)})</p>`;
			return;
		}
		// closed, or Settings moved on to another series, in the meantime
		if (relatedModal.classList.contains('hidden') || currentSeriesIdForEdit !== seriesId) return;
		applySettingsRelatedButton(data);
		const items = data.series[0]?.related || [];
		// untracked first (newest first, as the server sorts them), the types
		// the chips leave off after them, the ones you track last
		const rank = item => item.tracked ? 2 : relationsShown(item.relations) ? 0 : 1;
		relatedModalItems = items.map((item, i) => ({ item, i }))
			.sort((a, b) => rank(a.item) - rank(b.item) || a.i - b.i)
			.map(({ item }) => item);
		if (!relatedModalItems.length) {
			list.innerHTML = `<p class="add-related-empty">${data.checked
				? 'MangaDex and Atsumaru don\'t list any related series for it.'
				: 'Its related series haven\'t been read yet - Check Now reads them (from MangaDex and Atsumaru).'}</p>`;
			return;
		}
		const tracked = relatedModalItems.filter(item => item.tracked).length;
		status.textContent = `${relatedModalItems.length} related`
			+ (tracked ? ` · ${tracked} in your library` : '') + ' · from MangaDex and Atsumaru';
		renderRelatedModalList();
	}

	document.getElementById('related-modal-filter')?.addEventListener('click', (e) => {
		const btn = e.target.closest('[data-filter]');
		if (!btn || btn.dataset.filter === relatedModalFilter) return;
		relatedModalFilter = btn.dataset.filter;
		try { localStorage.setItem(RELATED_MODAL_FILTER_KEY, relatedModalFilter); } catch (err) { /* ignore */ }
		renderRelatedModalList();
	});

	document.getElementById('btn-related-series')?.addEventListener('click', openRelatedModal);
	document.getElementById('btn-related-modal-close')?.addEventListener('click', closeRelatedModal);
	relatedModal?.addEventListener('click', (e) => {
		if (e.target === relatedModal && mousedownStartedOnBackdrop(e)) closeRelatedModal();
	});
	relatedModal?.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			closeRelatedModal();
		}
	});
	document.getElementById('related-modal-list')?.addEventListener('click', (e) => {
		// the site links are real links - the browser opens them
		if (e.target.closest('a')) return;
		const action = e.target.closest('[data-action]')?.dataset.action;
		const row = e.target.closest('.add-related-row');
		const item = row ? relatedModalItems[parseInt(row.dataset.index, 10)] : null;
		if (!item || !action) return;
		closeRelatedModal();
		if (action === 'open' && item.tracked) {
			openTrackedSeriesFromAdd(item.tracked.id);
		} else if (action === 'use') {
			// into the Add modal, its title searched on the sites
			closeEditSeriesModal();
			btnAddSeries?.click();
			useAddRelated(item);
		}
	});

// ─── Series Settings modal: Title picker (same dropdown pattern as the
// Source selector) ──────────────
// Picking a row or submitting a custom title only stages it locally (same
// convention as the cover/chapter pickers) -- nothing is sent until Save.
	function openTitleMenu() {
		document.getElementById('settings-title-menu')?.classList.remove('hidden');
		document.getElementById('settings-title-selector')?.classList.add('open');
	}

	function closeTitleMenu() {
		document.getElementById('settings-title-menu')?.classList.add('hidden');
		document.getElementById('settings-title-selector')?.classList.remove('open');
	}

	function applyTitle(newTitle) {
		newTitle = newTitle.trim();
		if (!newTitle) return;
		document.getElementById('edit-series-title-heading').textContent = newTitle;
		closeTitleMenu();
		updateSaveButtonState();
	}

	document.getElementById('settings-title-selector')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-title-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openTitleMenu();
	});

	document.getElementById('settings-title-menu')?.addEventListener('click', (e) => e.stopPropagation());

	document.getElementById('settings-title-list')?.addEventListener('click', (e) => {
		const item = e.target.closest('.settings-title-item');
		if (item) applyTitle(item.dataset.title);
	});

	document.getElementById('settings-title-custom-apply')?.addEventListener('click', () => {
		const input = document.getElementById('settings-title-custom-input');
		applyTitle(input.value);
		input.value = '';
	});

	document.getElementById('settings-title-custom-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') {
			e.preventDefault();
			document.getElementById('settings-title-custom-apply')?.click();
		}
	});

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('settings-title-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		const selector = document.getElementById('settings-title-selector');
		if (!menu.contains(e.target) && !selector?.contains(e.target) && !menuClickStartedInside(menu)) {
			closeTitleMenu();
		}
	});

// ─── Series Settings modal: hover-reveal cover-edit menu ─────────
// Picking a source thumbnail or applying a URL only stages pendingCoverUrl
// (same convention as the title) -- nothing is sent until Save is clicked.
// Uploading is the one exception: the file has to reach the server to get a
// URL at all, so that upload happens immediately, but the series row itself
// is still untouched until Save.
	// Moved to <body> and positioned from the pencil button's live
	// coordinates, like openTypeTagsMenu(): left inside the modal, a menu
	// taller than the cover was clipped by the modal and gave it a scrollbar.
	// Opens downwards unless there's clearly more room above, never taller
	// than the room it has.
	function openCoverMenu() {
		const menu = document.getElementById('settings-cover-menu');
		const trigger = document.getElementById('settings-cover-edit-btn');
		if (!menu || !trigger) return;
		if (menu.parentElement !== document.body) {
			document.body.appendChild(menu);
			menu.classList.add('settings-cover-menu-portal');
		}
		const rect = trigger.getBoundingClientRect();
		const width = Math.min(260, window.innerWidth - 16);
		menu.style.width = `${width}px`;
		menu.style.left = `${Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8))}px`;
		const below = window.innerHeight - rect.bottom - 16;
		const above = rect.top - 16;
		if (below >= 400 || below >= above) {
			menu.style.top = `${rect.bottom + 6}px`;
			menu.style.bottom = 'auto';
			menu.style.maxHeight = `${Math.max(below, 200)}px`;
		} else {
			menu.style.top = 'auto';
			menu.style.bottom = `${window.innerHeight - rect.top + 6}px`;
			menu.style.maxHeight = `${Math.max(above, 200)}px`;
		}
		menu.classList.remove('hidden');
		document.getElementById('settings-cover-col')?.classList.add('cover-menu-open');
		renderCoverSourceList();
		renderGalleryCoversList();
		renderCoverUploadsList();
	}

	function closeCoverMenu() {
		document.getElementById('settings-cover-menu')?.classList.add('hidden');
		document.getElementById('settings-cover-col')?.classList.remove('cover-menu-open');
	}

	// Stages a cover without closing the menu -- used for the auto-replace
	// that happens when the cover currently on screen gets deleted out from
	// under it, while the user may still be browsing/deleting other uploads.
	function stageCover(url) {
		if (!url) return;
		pendingCoverUrl = url;
		document.getElementById('edit-series-cover-img').src = displayCoverUrl(url);
		updateSaveButtonState();
	}

	function applyPendingCover(url) {
		if (!url) return;
		stageCover(url);
		closeCoverMenu();
	}

	// Unlike stageCover, this commits straight to the server instead of
	// waiting for Save -- used when the cover just got auto-replaced because
	// the file backing it was deleted, so the DB shouldn't be left pointing
	// at a now-dead URL until the user happens to hit Save.
	async function commitCoverChange(url) {
		if (!url || !currentSeriesIdForEdit) return;
		document.getElementById('edit-series-cover-img').src = displayCoverUrl(url);
		try {
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ cover_url: url })
			});
			if (res.ok) {
				if (originalSeriesValues) originalSeriesValues.cover_url = url;
				pendingCoverUrl = null;
				updateSaveButtonState();
				showNotification('Cover replaced and saved', 'read');
				loadPage();
			} else {
				showNotification('Failed to auto-save replacement cover', 'error');
				stageCover(url);
			}
		} catch (err) {
			showNotification('Failed to auto-save replacement cover', 'error');
			stageCover(url);
		}
	}

	// Picks a replacement when the cover currently staged/shown gets deleted:
	// prefer another upload, then a source's cover, then the placeholder.
	async function pickFallbackCover() {
		if (currentSeriesUploadsCache.length > 0) {
			return currentSeriesUploadsCache[0].cover_url;
		}
		const sources = currentSeriesSourcesPromise ? await currentSeriesSourcesPromise : [];
		const withCovers = sources.filter(s => s.cover_url);
		if (withCovers.length > 0) {
			const primary = withCovers.find(s => s.is_primary);
			return (primary || withCovers[0]).cover_url;
		}
		return '/static/placeholder.png';
	}

	const sourceTypeLabel = {
		mangadex: 'MangaDex', kagane: 'Kagane', atsu: 'Atsumaru',
		asura: 'AsuraScans', hive: 'HiveToons', flame: 'Flame Comics', thunder: 'Thunderscans', comix: 'Comix', unknown: 'Unknown'
	};

	async function renderCoverSourceList() {
		const list = document.getElementById('settings-cover-source-list');
		if (!list) return;
		list.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';
		const sources = currentSeriesSourcesPromise ? await currentSeriesSourcesPromise : [];
		const withCovers = sources.filter(s => s.cover_url);

		if (withCovers.length === 0) {
			list.innerHTML = '<p class="settings-cover-menu-empty">No source covers saved yet.</p>';
			return;
		}

		list.innerHTML = withCovers.map(s => `
			<img src="${escapeHtml(displayCoverUrl(s.cover_url, 256))}" class="settings-cover-source-thumb"
				data-cover-url="${escapeHtml(s.cover_url)}" referrerpolicy="no-referrer"
				title="${escapeHtml(sourceTypeLabel[s.source_type] || s.source_type)}" />
		`).join('');

		list.querySelectorAll('.settings-cover-source-thumb').forEach(thumb => {
			thumb.addEventListener('click', () => applyPendingCover(thumb.dataset.coverUrl));
		});
	}

	async function renderGalleryCoversList() {
		const list = document.getElementById('settings-cover-gallery-list');
		if (!list) return;
		list.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';
		const covers = currentSeriesGalleryCoversPromise ? await currentSeriesGalleryCoversPromise : [];

		if (covers.length === 0) {
			list.innerHTML = '<p class="settings-cover-menu-empty">No gallery covers yet (fetched when a MangaDex, Atsumaru or Kagane source is added).</p>';
			return;
		}

		const totalPages = Math.ceil(covers.length / GALLERY_COVERS_PER_PAGE);
		if (galleryCoverPage < 0 || galleryCoverPage >= totalPages) galleryCoverPage = 0;
		const start = galleryCoverPage * GALLERY_COVERS_PER_PAGE;
		const pageCovers = covers.slice(start, start + GALLERY_COVERS_PER_PAGE);

		const thumbsHtml = pageCovers.map(c => {
			// "Atsumaru · Vol. 2 (ko) - Cover from Naver Series": which
			// source it came from matters now that several share the list.
			const source = sourceTypeLabel[c.source_type] || c.source_type;
			const volume = c.volume ? `Vol. ${c.volume}` : 'No volume';
			const tooltip = `${source} · ${volume}${c.locale ? ` (${c.locale})` : ''}${c.note ? ` - ${c.note}` : ''}`;
			return `
				<img src="${escapeHtml(displayCoverUrl(c.cover_url, 256))}" class="settings-cover-source-thumb"
					data-cover-url="${escapeHtml(c.cover_url)}" referrerpolicy="no-referrer"
					title="${escapeHtml(tooltip)}" />
			`;
		}).join('');

		list.innerHTML = `
			<div class="gallery-cover-carousel">
				<div class="gallery-cover-page">${thumbsHtml}</div>
				<button type="button" class="gallery-cover-arrow gallery-cover-arrow-prev" id="gallery-cover-prev" title="Previous">‹</button>
				<button type="button" class="gallery-cover-arrow gallery-cover-arrow-next" id="gallery-cover-next" title="Next">›</button>
			</div>
			${totalPages > 1 ? `<p class="gallery-cover-counter">Page ${galleryCoverPage + 1} / ${totalPages}</p>` : ''}
		`;

		list.querySelectorAll('.settings-cover-source-thumb').forEach(thumb => {
			thumb.addEventListener('click', () => applyPendingCover(thumb.dataset.coverUrl));
		});
		// Wraparound in both directions - left from page 1 shows the last page.
		document.getElementById('gallery-cover-prev')?.addEventListener('click', () => {
			galleryCoverPage = (galleryCoverPage - 1 + totalPages) % totalPages;
			renderGalleryCoversList();
		});
		document.getElementById('gallery-cover-next')?.addEventListener('click', () => {
			galleryCoverPage = (galleryCoverPage + 1) % totalPages;
			renderGalleryCoversList();
		});
	}

	async function renderCoverUploadsList() {
		const list = document.getElementById('settings-cover-uploads-list');
		if (!list) return;
		list.innerHTML = '<p class="settings-cover-menu-empty">Loading…</p>';
		const uploads = currentSeriesUploadsPromise ? await currentSeriesUploadsPromise : currentSeriesUploadsCache;

		if (uploads.length === 0) {
			list.innerHTML = '<p class="settings-cover-menu-empty">No uploads yet.</p>';
			return;
		}

		list.innerHTML = uploads.map(u => `
			<div class="settings-cover-upload-item">
				<img src="${escapeHtml(u.cover_url)}" class="settings-cover-source-thumb"
					data-cover-url="${escapeHtml(u.cover_url)}" referrerpolicy="no-referrer" title="Uploaded" />
				<button type="button" class="settings-cover-upload-delete"
					data-cover-id="${u.id}" title="Delete this upload">×</button>
			</div>
		`).join('');

		list.querySelectorAll('.settings-cover-upload-item .settings-cover-source-thumb').forEach(thumb => {
			thumb.addEventListener('click', () => applyPendingCover(thumb.dataset.coverUrl));
		});

		list.querySelectorAll('.settings-cover-upload-delete').forEach(delBtn => {
			delBtn.addEventListener('click', async (e) => {
				e.stopPropagation();
				if (!currentSeriesIdForEdit) return;
				if (!(await showConfirmDialog({
						title: 'Delete this uploaded cover?',
						message: 'This cannot be undone.',
						confirmText: 'Delete',
						danger: true
					}))) return;

				const coverId = delBtn.dataset.coverId;
				const deletedEntry = currentSeriesUploadsCache.find(u => String(u.id) === coverId);

				try {
					const res = await fetch(`/api/series/${currentSeriesIdForEdit}/uploaded-covers/${coverId}`, {
						method: 'DELETE'
					});
					if (res.ok) {
						currentSeriesUploadsCache = currentSeriesUploadsCache.filter(u => String(u.id) !== coverId);
						currentSeriesUploadsPromise = Promise.resolve(currentSeriesUploadsCache);

						// If the cover on screen right now is the one just deleted,
						// don't leave it showing a broken image -- swap in a fallback
						// and save it immediately (the old file is already gone, so
						// there's nothing to "undo" by waiting for manual Save).
						const currentEffectiveCover = pendingCoverUrl !== null ? pendingCoverUrl : (originalSeriesValues?.cover_url || '');
						if (deletedEntry && currentEffectiveCover === deletedEntry.cover_url) {
							await commitCoverChange(await pickFallbackCover());
						}

						renderCoverUploadsList();
					} else {
						showNotification('Failed to delete cover', 'error');
					}
				} catch (err) {
					showNotification('Failed to delete cover', 'error');
				}
			});
		});
	}

	document.getElementById('settings-cover-edit-btn')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-cover-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openCoverMenu();
	});

	document.getElementById('settings-cover-menu')?.addEventListener('click', (e) => e.stopPropagation());
	// Scrolling the modal would leave the fixed-position menu floating where the button was
	document.querySelector('#edit-series-modal .settings-modal')?.addEventListener('scroll', closeCoverMenu, { passive: true });

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('settings-cover-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		if (!menu.contains(e.target) && e.target.id !== 'settings-cover-edit-btn' && !menuClickStartedInside(menu)) {
			closeCoverMenu();
		}
	});

	document.getElementById('settings-cover-url-apply')?.addEventListener('click', () => {
		const input = document.getElementById('settings-cover-url-input');
		const url = input.value.trim();
		if (!url) return;
		applyPendingCover(url);
		input.value = '';
	});

	document.getElementById('settings-cover-url-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') {
			e.preventDefault();
			document.getElementById('settings-cover-url-apply')?.click();
		}
	});

	document.getElementById('settings-cover-upload-btn')?.addEventListener('click', () => {
		document.getElementById('settings-cover-upload-input')?.click();
	});

	document.getElementById('settings-cover-upload-input')?.addEventListener('change', async (e) => {
		const file = e.target.files[0];
		e.target.value = '';
		if (!file || !currentSeriesIdForEdit) return;

		const btn = document.getElementById('settings-cover-upload-btn');
		const originalLabel = btn.textContent;
		btn.textContent = 'Uploading…';
		btn.disabled = true;

		try {
			const formData = new FormData();
			formData.append('cover', file);
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}/cover-upload`, {
				method: 'POST',
				body: formData
			});
			const data = await res.json();
			if (res.ok && data.cover_url) {
				currentSeriesUploadsCache = [
					{ id: data.id, cover_url: data.cover_url, uploaded_at: new Date().toISOString() },
					...currentSeriesUploadsCache
				];
				currentSeriesUploadsPromise = Promise.resolve(currentSeriesUploadsCache);
				applyPendingCover(data.cover_url);
			} else {
				showNotification(data.error || 'Upload failed', 'error');
			}
		} catch (err) {
			showNotification('Upload failed', 'error');
		} finally {
			btn.textContent = originalLabel;
			btn.disabled = false;
		}
	});

// ─── Series Settings modal: manual chapter/volume entry ──────────
	document.getElementById('chapter-mode-toggle')?.addEventListener('click', (e) => {
		e.preventDefault();
		if (chapterInputMode === 'select') enterManualChapterMode();
		else enterSelectChapterMode();
	});

	document.getElementById('manual-chapter-minus')?.addEventListener('click', () => {
		manualChapterValue = Math.max(0, manualChapterValue - 1);
		formatManualStepperValues();
		updateSaveButtonState();
	});
	document.getElementById('manual-chapter-plus')?.addEventListener('click', () => {
		manualChapterValue = manualChapterValue + 1;
		formatManualStepperValues();
		updateSaveButtonState();
	});
	document.getElementById('manual-volume-minus')?.addEventListener('click', () => {
		if (manualVolumeValue === null) return;
		const n = parseInt(manualVolumeValue, 10) - 1;
		manualVolumeValue = n < 1 ? null : String(n);
		formatManualStepperValues();
		updateSaveButtonState();
	});
	document.getElementById('manual-volume-plus')?.addEventListener('click', () => {
		const n = manualVolumeValue === null ? 0 : parseInt(manualVolumeValue, 10);
		manualVolumeValue = String(n + 1);
		formatManualStepperValues();
		updateSaveButtonState();
	});

	// Typing directly into either field: track the value live so the Save
	// button reacts immediately, but only clamp/reformat on blur or Enter --
	// reformatting on every keystroke would fight the cursor mid-edit.
	document.getElementById('manual-chapter-value')?.addEventListener('input', (e) => {
		const val = parseFloat(e.target.value);
		if (!isNaN(val)) manualChapterValue = val;
		updateSaveButtonState();
	});
	document.getElementById('manual-chapter-value')?.addEventListener('blur', () => {
		manualChapterValue = Math.max(0, manualChapterValue || 0);
		formatManualStepperValues();
		updateSaveButtonState();
	});
	document.getElementById('manual-chapter-value')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
	});

	document.getElementById('manual-volume-value')?.addEventListener('input', (e) => {
		const raw = e.target.value.trim();
		if (raw === '') {
			manualVolumeValue = null;
		} else {
			const n = parseInt(raw, 10);
			if (!isNaN(n)) manualVolumeValue = String(n);
		}
		updateSaveButtonState();
	});
	document.getElementById('manual-volume-value')?.addEventListener('blur', () => {
		if (manualVolumeValue !== null) {
			const n = parseInt(manualVolumeValue, 10);
			manualVolumeValue = (isNaN(n) || n < 1) ? null : String(n);
		}
		formatManualStepperValues();
		updateSaveButtonState();
	});
	document.getElementById('manual-volume-value')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); e.target.blur(); }
	});

// ─── Series Settings modal: Source selector open/close + add-source form ──
	function openSourceMenu() {
		document.getElementById('settings-source-menu')?.classList.remove('hidden');
		document.getElementById('settings-source-selector')?.classList.add('open');
	}

	function closeSourceMenu() {
		document.getElementById('settings-source-menu')?.classList.add('hidden');
		document.getElementById('settings-source-selector')?.classList.remove('open');
	}

	document.getElementById('settings-source-selector')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-source-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openSourceMenu();
	});

	document.getElementById('settings-source-menu')?.addEventListener('click', (e) => e.stopPropagation());

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('settings-source-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		const selector = document.getElementById('settings-source-selector');
		if (!menu.contains(e.target) && !selector?.contains(e.target) && !menuClickStartedInside(menu)) {
			closeSourceMenu();
		}
	});

	document.getElementById('settings-source-add-submit')?.addEventListener('click', async () => {
		const input = document.getElementById('settings-source-url-input');
		const url = input.value.trim();
		if (!url) return;
		input.value = '';
		await addSeriesSource(url);
	});

	document.getElementById('settings-source-url-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); document.getElementById('settings-source-add-submit')?.click(); }
	});

	// Same "open every source's search page in a new tab" shortcut as the
	// Add Series modal, but this one already knows the series' title (we're
	// inside its own Settings modal) so it searches immediately - no typing,
	// no separate search view. Reuses the Add Series modal's own
	// SEARCH_SITES/addSeriesSearchUrl/openInNewTab helpers.
	document.getElementById('settings-source-search-btn')?.addEventListener('click', () => {
		const title = document.getElementById('edit-series-title-heading')?.textContent.trim();
		if (!title) return;
		SEARCH_SITES.forEach(site => openInNewTab(addSeriesSearchUrl(site, title)));
	});

// ─── Series Settings modal: Tags picker open/close + create form ──
	function openTagsMenu() {
		// Plain left-aligned popover, full stop -- no dynamic width/position
		// juggling; left:0/width are fixed in CSS. It's meant to be allowed
		// to extend past the modal's edge, but .settings-modal has
		// overflow-y:auto, and per the CSS spec that forces overflow-x to
		// auto too (the "visible pairs with visible only" rule) -- so
		// anything that overflows horizontally gets clipped instead of
		// rendering on top. Escape that by reparenting to <body> as
		// position:fixed, positioned from the trigger's live coordinates.
		const menu = document.getElementById('settings-tags-menu');
		const trigger = document.getElementById('settings-tags-selector');
		if (!menu || !trigger) return;
		if (menu.parentElement !== document.body) {
			document.body.appendChild(menu);
			menu.classList.add('settings-tags-menu-portal');
		}
		const rect = trigger.getBoundingClientRect();
		menu.style.top = `${rect.bottom + 4}px`;
		menu.style.left = `${rect.left}px`;
		menu.classList.remove('hidden');
		// The 700px desktop modal never puts the trigger close enough to
		// the edge for this to matter, but on a narrow phone (Tags takes
		// the right half of its row) left:rect.left with the menu's fixed
		// 280px width can run straight off the right edge of the screen.
		// Measured after unhiding since offsetWidth is 0 while hidden.
		const overflowX = rect.left + menu.offsetWidth - window.innerWidth;
		if (overflowX > 0) {
			menu.style.left = `${Math.max(8, rect.left - overflowX - 8)}px`;
		}
	}

	function closeTagsMenu() {
		document.getElementById('settings-tags-menu')?.classList.add('hidden');
	}

	function openChapterSelectMenu() {
		document.getElementById('chapter-select-menu')?.classList.remove('hidden');
		document.getElementById('chapter-select-trigger')?.classList.add('open');
		// The list keeps whatever scrollTop it was left at otherwise -- since
		// it's the same DOM node reused for every series, that scroll position
		// would carry over even into a different series' chapter list.
		const list = document.getElementById('chapter-select-list');
		if (list) list.scrollTop = 0;
		const search = document.getElementById('chapter-select-search');
		if (search) {
			search.value = '';
			document.querySelectorAll('#chapter-select-list .settings-dropdown-item').forEach(item => {
				item.style.display = '';
			});
			// Auto-focusing pops the on-screen keyboard up immediately on
			// mobile, eating half the screen before the user's even seen
			// the chapter list they opened this to scroll through -- fine
			// on desktop where focusing just lets you start typing.
			if (!isMobileDevice()) search.focus();
		}
	}

	function closeChapterSelectMenu() {
		document.getElementById('chapter-select-menu')?.classList.add('hidden');
		document.getElementById('chapter-select-trigger')?.classList.remove('open');
	}

	function openStatusMenu() {
		document.getElementById('settings-status-menu')?.classList.remove('hidden');
		document.getElementById('settings-status-selector')?.classList.add('open');
	}

	function closeStatusMenu() {
		document.getElementById('settings-status-menu')?.classList.add('hidden');
		document.getElementById('settings-status-selector')?.classList.remove('open');
	}

	// All the Series Settings popovers (cover, source, tags, content type & tags, chapter, status, title)
	// are mutually exclusive. Each trigger's own stopPropagation() keeps its
	// click from ever reaching the document-level "close if clicked outside"
	// listeners the OTHERS rely on, so without this they'd stay open forever
	// once a different popover opens -- close everything before toggling.
	function closeAllSettingsPopovers() {
		closeCoverMenu();
		closeSourceMenu();
		closeTagsMenu();
		closeTypeTagsMenu();
		closeChapterSelectMenu();
		closeStatusMenu();
		closeTitleMenu();
	}

	document.getElementById('settings-tags-selector')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-tags-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openTagsMenu();
	});

	document.getElementById('settings-tags-menu')?.addEventListener('click', (e) => e.stopPropagation());

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('settings-tags-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		const selector = document.getElementById('settings-tags-selector');
		if (!menu.contains(e.target) && !selector?.contains(e.target) && !menuClickStartedInside(menu)) {
			closeTagsMenu();
		}
	});

	document.getElementById('settings-tags-new-submit')?.addEventListener('click', async () => {
		const input = document.getElementById('settings-tags-new-input');
		const name = input.value.trim();
		if (!name) return;
		input.value = '';
		await createAndApplyCustomTag(name);
	});

	document.getElementById('settings-tags-new-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); document.getElementById('settings-tags-new-submit')?.click(); }
	});

// ─── Series Settings modal: Content Type & Tags button ──
	document.getElementById('settings-typetags-selector')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-typetags-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openTypeTagsMenu();
	});

// ─── Series Settings modal: Chapter + Status custom dropdown open/close ──
	document.getElementById('chapter-select-trigger')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('chapter-select-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openChapterSelectMenu();
	});

	document.getElementById('chapter-select-menu')?.addEventListener('click', (e) => e.stopPropagation());

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('chapter-select-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		const trigger = document.getElementById('chapter-select-trigger');
		if (!menu.contains(e.target) && !trigger?.contains(e.target) && !menuClickStartedInside(menu)) {
			closeChapterSelectMenu();
		}
	});

	document.getElementById('chapter-select-search')?.addEventListener('input', (e) => {
		const query = e.target.value.toLowerCase().trim();
		document.querySelectorAll('#chapter-select-list .settings-dropdown-item').forEach(item => {
			const matches = !query || item.dataset.search.includes(query);
			item.style.display = matches ? '' : 'none';
		});
	});

	// Stages "Not started" the same way picking it from the dropdown would --
	// nothing is sent until Save, consistent with the rest of the chapter
	// controls. Switches out of manual mode first since "not started" has no
	// manual-entry equivalent (the steppers bottom out at chapter 0).
	document.getElementById('btn-reset-not-started')?.addEventListener('click', () => {
		if (chapterInputMode === 'manual') enterSelectChapterMode();
		const select = document.getElementById('edit-current-chapter');
		if (!select) return;
		select.value = '-1';
		select.dispatchEvent(new Event('change', { bubbles: true }));
		syncChapterCustomList();
	});

	document.getElementById('settings-status-selector')?.addEventListener('click', (e) => {
		e.stopPropagation();
		const menu = document.getElementById('settings-status-menu');
		const wasHidden = menu?.classList.contains('hidden');
		closeAllSettingsPopovers();
		if (wasHidden) openStatusMenu();
	});

	document.getElementById('settings-status-menu')?.addEventListener('click', (e) => e.stopPropagation());

	document.addEventListener('click', (e) => {
		const menu = document.getElementById('settings-status-menu');
		if (!menu || menu.classList.contains('hidden')) return;
		const selector = document.getElementById('settings-status-selector');
		if (!menu.contains(e.target) && !selector?.contains(e.target) && !menuClickStartedInside(menu)) {
			closeStatusMenu();
		}
	});

	document.querySelectorAll('#settings-status-list .settings-dropdown-item').forEach(item => {
		item.addEventListener('click', () => {
			const select = document.getElementById('edit-status');
			select.value = item.dataset.value;
			select.dispatchEvent(new Event('change', { bubbles: true }));
			syncStatusCustomUI();
			closeStatusMenu();
		});
	});

// ─── Series Settings modal: Save button commits title + chapter ──
	initSeriesTagsEditor();
	document.getElementById('edit-current-chapter')?.addEventListener('change', updateSaveButtonState);
	document.getElementById('edit-status')?.addEventListener('change', updateSaveButtonState);

	// Series note dialog
	document.getElementById('settings-note-btn')?.addEventListener('click', openNoteModal);
	document.querySelectorAll('#note-modal .note-modal-tab').forEach(btn => {
		btn.addEventListener('click', () => setNoteModalTab(btn.dataset.tab));
	});
	document.getElementById('note-modal-input')?.addEventListener('input', syncNoteModalFooter);
	document.getElementById('note-modal-close')?.addEventListener('click', requestCloseNoteModal);
	document.getElementById('note-modal-save')?.addEventListener('click', saveNoteFromModal);
	const noteModal = document.getElementById('note-modal');
	noteModal?.addEventListener('click', (e) => {
		if (e.target === noteModal && mousedownStartedOnBackdrop(e)) requestCloseNoteModal();
	});
	noteModal?.addEventListener('keydown', (e) => {
		if (e.key === 'Escape') {
			e.preventDefault();
			requestCloseNoteModal();
		} else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
			e.preventDefault();
			saveNoteFromModal();
		}
	});

	document.getElementById('btn-save-chapter')?.addEventListener('click', async () => {
		if (!currentSeriesIdForEdit) return;

		const { chapter: newChapter, volume: newVolume } = getPendingChapterAndVolume();
		const oldChapter = originalSeriesValues?.current_chapter ?? null;
		const chapterChanged = newChapter !== oldChapter;

		const oldVolume = originalSeriesValues?.current_volume ?? null;
		const volumeChanged = chapterInputMode === 'manual' && newVolume !== oldVolume;

		const heading = document.getElementById('edit-series-title-heading');
		const newTitle = heading.textContent;
		const oldTitle = originalSeriesValues?.title || '';
		const titleChanged = newTitle !== oldTitle;

		const coverChanged = pendingCoverUrl !== null && pendingCoverUrl !== (originalSeriesValues?.cover_url || '');

		const statusSelect = document.getElementById('edit-status');
		const newStatus = statusSelect ? statusSelect.value : null;
		const oldStatus = originalSeriesValues?.status || '';
		const statusChanged = statusSelect && newStatus !== oldStatus;

		const tagsChanged = tagIdSetsDiffer(pendingSeriesTagIds, currentSeriesTagIds);
		const tagsToAdd = pendingSeriesTagIds.filter(id => !currentSeriesTagIds.includes(id));
		const tagsToRemove = currentSeriesTagIds.filter(id => !pendingSeriesTagIds.includes(id));
		const primarySourceChanged = pendingPrimarySourceId !== currentPrimarySourceId;

		const newContentType = pendingContentType;
		const contentTypeEdited = contentTypeChanged();
		const newContentRating = pendingContentRating;
		const contentRatingEdited = contentRatingChanged();
		const seriesTagChanges = getSeriesTagChanges();
		const seriesTagsEdited = seriesTagChanges.add.length > 0 || seriesTagChanges.remove.length > 0;

		if (!chapterChanged && !volumeChanged && !titleChanged && !coverChanged && !statusChanged && !tagsChanged && !primarySourceChanged && !contentTypeEdited && !contentRatingEdited && !seriesTagsEdited) return;

		const payload = {};
		if (chapterChanged) payload.current_chapter = newChapter;
		if (volumeChanged) payload.current_volume = newVolume;
		if (titleChanged) payload.title = newTitle;
		if (coverChanged) payload.cover_url = pendingCoverUrl;
		if (statusChanged) payload.status = newStatus;
		if (contentTypeEdited) payload.source_type = newContentType;
		if (contentRatingEdited) payload.content_rating = newContentRating;

		try {
			const requests = [];
			if (Object.keys(payload).length > 0) {
				requests.push(fetch(`/api/series/${currentSeriesIdForEdit}`, {
					method: 'PATCH',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(payload)
				}));
			}
			tagsToAdd.forEach(tagId => {
				requests.push(fetch(`/api/series/${currentSeriesIdForEdit}/custom-tags/${tagId}`, { method: 'POST' }));
			});
			tagsToRemove.forEach(tagId => {
				requests.push(fetch(`/api/series/${currentSeriesIdForEdit}/custom-tags/${tagId}`, { method: 'DELETE' }));
			});
			if (seriesTagsEdited) {
				requests.push(fetch(`/api/series/${currentSeriesIdForEdit}/tags`, {
					method: 'PUT',
					headers: { 'Content-Type': 'application/json' },
					body: JSON.stringify(seriesTagChanges)
				}));
			}
			if (primarySourceChanged) {
				requests.push(fetch(`/api/series/${currentSeriesIdForEdit}/sources/${pendingPrimarySourceId}/primary`, { method: 'POST' }));
			}

			const results = await Promise.all(requests);
			const allOk = results.every(r => r.ok);

			if (allOk) {
				if (chapterChanged && originalSeriesValues) originalSeriesValues.current_chapter = newChapter;
				if (volumeChanged && originalSeriesValues) originalSeriesValues.current_volume = newVolume;
				if (titleChanged && originalSeriesValues) originalSeriesValues.title = newTitle;
				if (coverChanged && originalSeriesValues) {
					originalSeriesValues.cover_url = pendingCoverUrl;
					pendingCoverUrl = null;
				}
				if (statusChanged && originalSeriesValues) originalSeriesValues.status = newStatus;
				if (tagsChanged) currentSeriesTagIds = [...pendingSeriesTagIds];
				if (contentTypeEdited && originalSeriesValues) originalSeriesValues.source_type = newContentType;
				if (contentRatingEdited && originalSeriesValues) originalSeriesValues.content_rating = newContentRating;
				if (seriesTagsEdited) currentSeriesTags = [...pendingSeriesTags];
				if (primarySourceChanged) currentPrimarySourceId = pendingPrimarySourceId;
				const parts = [];
				if (titleChanged) parts.push('title');
				if (chapterChanged || volumeChanged) parts.push('chapter');
				if (coverChanged) parts.push('cover');
				if (statusChanged) parts.push('status');
				if (contentTypeEdited) parts.push('content type');
				if (contentRatingEdited) parts.push('content rating');
				if (seriesTagsEdited) parts.push('tags');
				if (tagsChanged) parts.push('custom tags');
				if (primarySourceChanged) parts.push('source');
				showNotification(`Updated ${parts.join(', ')}`, 'read');
				closeEditSeriesModal();
				refreshSeriesCardInPlace(currentSeriesIdForEdit);
			} else {
				const failed = results.find(r => !r.ok);
				const failure = await failed.json().catch(() => ({}));
				showNotification(failure.error || 'Failed to save changes', 'error');
			}
		} catch (e) {
			showNotification('Failed to save changes', 'error');
		}
		updateSaveButtonState();
	});

// ─── Modified Save Button Handler ─────────────────────────────
	document.getElementById('btn-edit-save')?.addEventListener('click', async () => {
		if (!currentSeriesIdForEdit) {
			showNotification('No series selected', 'error');
			return;
		}

		const chapterSelect = document.getElementById('edit-current-chapter');
		let currentChapterValue = chapterSelect?.value;
		let currentChapterNum = -1;
		if (currentChapterValue !== "-1") {
			currentChapterNum = parseFloat(currentChapterValue);
			if (isNaN(currentChapterNum)) {
				showNotification('Invalid chapter selection', 'error');
				return;
			}
		}

		const updates = {
			title: document.getElementById('edit-title')?.value || '',
			source_url: document.getElementById('edit-source-url')?.value || '',
			cover_url: document.getElementById('edit-cover-url')?.value || '',
			status: document.getElementById('edit-status')?.value || 'plan_to_read',
			current_chapter: currentChapterNum
		};

		try {
			// Save source changes first if any
			if (pendingSourceChanges.hasChanges) {
				await saveSourceChanges(currentSeriesIdForEdit);
			}

			// Then save other updates
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(updates)
			});

			if (res.ok) {
				const seriesTitle = updates.title || 'Series';
				
				// Only show notifications for actual changes (compare with original values)
				if (originalSeriesValues) {
					// Check chapter change
					if (updates.current_chapter !== originalSeriesValues.current_chapter) {
					const formatChapter = (ch) => ch === -1 ? 'Not started' : `Ch.${ch}`;
					const oldChapterText = formatChapter(originalSeriesValues.current_chapter);
					const newChapterText = formatChapter(updates.current_chapter);
					showNotification(`${seriesTitle} updated from ${oldChapterText} to ${newChapterText}`, 'read');
					}
					
					// Check status change
					if (updates.status !== originalSeriesValues.status) {
					const statusMap = {
						'reading': 'Reading',
						'plan_to_read': 'Plan to Read',
						'on_hold': 'On Hold',
						'dropped': 'Dropped',
						'completed': 'Completed'
					};
					const statusText = statusMap[updates.status] || updates.status;
					showNotification(`${seriesTitle} marked as ${statusText}`, 'edit');
					}
					
					// Check title change
					if (updates.title !== originalSeriesValues.title) {
					showNotification(`${seriesTitle} updated`, 'edit');
					}
					
					// Check cover change
					if (updates.cover_url !== originalSeriesValues.cover_url) {
					showNotification(`${seriesTitle} cover image updated`, 'edit');
					}
				}
				
				closeEditSeriesModal();
				loadPage();
			} else {
				const err = await res.json().catch(() => ({}));
				showNotification('Save failed: ' + (err.error || 'Unknown error'), 'error'); // CHANGED
			}
		} catch (e) {
			console.error('Save error:', e);
			showNotification('Network error: ' + e.message, 'error');
		}
	});

	// ─── Modified Cancel Button Handler ─────────────────────────────
	document.getElementById('btn-edit-cancel')?.addEventListener('click', async () => {
		if (pendingSourceChanges.hasChanges) {
			if (!(await confirmDiscardChanges())) {
				return;
			}
		}
		closeEditSeriesModal();
	});

	// ─── Modified Modal Close Handler ─────────────────────────────
	editModal?.addEventListener('click', async (e) => {
		if (e.target === editModal && mousedownStartedOnBackdrop(e)) {
			// A click beside the modal is easy to make by accident, so ask
			// before throwing away anything staged. The Save button is enabled
			// exactly when something differs from what's saved.
			updateSaveButtonState();
			const saveBtn = document.getElementById('btn-save-chapter');
			if (saveBtn && !saveBtn.disabled) {
				if (!(await confirmDiscardChanges('You have unsaved changes to this series.'))) {
					return;
				}
			}
			closeEditSeriesModal();
		}
	});

	// UPDATED: Reset with new readableOn field and tagsMode
	document.getElementById('btn-reset-filters')?.addEventListener('click', () => {
		state.status = 'reading';
		state.sort = 'unread_first';
		state.dir = 'asc';
		state.type = [];
		state.genre = [];
		state.rating = getDefaultRatingState();
		state.pubStatus = [];
		state.readableOn = [];
		state.customTags = [];
		state.tagsMode = 'include';  // ADDED: Reset to include mode
		state.page = 1;
		
		// ADDED: Reset tags mode button
		const tagsModeBtn = document.getElementById('btn-tags-mode');
		if (tagsModeBtn) {
			tagsModeBtn.dataset.mode = 'include';
			const icon = tagsModeBtn.querySelector('svg');
			const text = tagsModeBtn.querySelector('span');
			icon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
			text.textContent = 'Include Mode';
		}
		if (searchInput) searchInput.value = '';
		document.getElementById('filter-status-trigger').textContent = 'Reading';
		document.getElementById('sort-order-trigger').textContent = 'Unread First';
		document.querySelectorAll('.single-select-menu .option-item').forEach(opt => {
			opt.classList.remove('selected');
			if ((opt.dataset.value === 'reading' && opt.closest('#filter-status-container')) ||
				(opt.dataset.value === 'unread_first' && opt.closest('#sort-order-container'))) {
				opt.classList.add('selected');
			}
		});
		// Clear all checkboxes
		document.querySelectorAll(`
#filter-type-container input[type="checkbox"],
#filter-genre-container input[type="checkbox"],
#filter-genre-container .rating-checkbox,
#filter-pub-status-container input[type="checkbox"],
#filter-readable-on-container input[type="checkbox"]
`).forEach(cb => cb.checked = false);
		syncIncludeExcludeCheckboxes();
		// Genre checkboxes are also 3-state (data-mode driven, not .checked) --
		// clearing .checked above does nothing for them, which left the
		// red X / gray check styling stuck on screen after a reset.
		document.querySelectorAll('#filter-genre-container .genre-list-section input[type="checkbox"]').forEach(cb => {
			delete cb.dataset.mode;
		});
		// Rating checkboxes are 3-state (data-mode driven, not .checked) — restore Mature/Explicit to excluded
		document.querySelectorAll('#filter-genre-container .rating-checkbox').forEach(cb => {
			if (DEFAULT_EXCLUDED_RATINGS.includes(cb.value)) {
				cb.dataset.mode = 'exclude';
			} else {
				delete cb.dataset.mode;
			}
		});
		document.getElementById('filter-type-trigger').textContent = 'Content Type';
		// Not a flat 'Tags' -- Mature/Explicit go back to their default
		// excluded (red X) state, which formatTagsTriggerText reflects as
		// "+2 Selected" rather than implying nothing is selected.
		document.getElementById('filter-genre-trigger').textContent = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
		document.getElementById('filter-pub-status-trigger').textContent = 'Publication Status';
		document.getElementById('filter-readable-on-trigger').textContent = 'Readable On';  // NEW
		document.querySelectorAll('.multi-select-menu, .single-select-menu').forEach(menu => {
			menu.classList.add('hidden');
		});
		markDefaultBookmarkActive();
		updateSourceHealth();
		loadPage();
	});

	// Refresh
	document.getElementById('btn-refresh')?.addEventListener('click', async () => {
	if (isLoadingPage) return; // Prevent refresh during load

	const btn = document.getElementById('btn-refresh');

	// Add refreshing class to trigger animation
	btn.classList.add('refreshing');

	// Disable button during refresh
	btn.disabled = true;

	try {
		updateSourceHealth();
		await loadPage();
	} finally {
		// Remove animation class after page loads
		// Use timeout to ensure animation completes
		setTimeout(() => {
		btn.classList.remove('refreshing');
		btn.disabled = false;
		}, 600); // Match animation duration
	}
	});

	// Add Series
	let isAdding = false;
	document.getElementById('btn-add-submit')?.addEventListener('click', async () => {
		if (isAdding) return;
		const btn = document.getElementById('btn-add-submit');
		const originalText = btn.textContent;
		const urlInput = document.getElementById('new-series-url');
		// Multiple URLs can be pasted at once, comma-separated - the first
		// becomes the primary source, the rest get attached once the series
		// exists (same pattern as the Kenmei import page's per-row field).
		const urls = addUrlParts(urlInput?.value);
		let [url, ...extraUrls] = urls;
		const statusSelect = document.getElementById('new-series-status');
		const selectedStatus = statusSelect?.value || 'reading';
		if (!url) {
			showNotification('Please enter a URL', 'error');
			return;
		}
		// The chapter/tags picked in the preview, and the link in the form the
		// add accepts (a pasted "www." or scheme-less link included)
		const extras = getAddSeriesExtras();
		url = normalizeAddLink(url) || url;
		// Other links already tracked (on some series) can't be attached to
		// this one - left out, and counted for the "added" notice
		const skippedSources = extraUrls.filter(part =>
			addSourceInfo.get(addLinkSeriesKey(normalizeAddLink(part) || part))?.status === 'tracked');
		extraUrls = extraUrls.filter(part => !skippedSources.includes(part));
		if (extras) extras.skippedSources = skippedSources.length;
		isAdding = true;
		btn.disabled = true;
		btn.textContent = 'Adding...';
		urlInput.disabled = true;
		statusSelect.disabled = true;
		try {
			const res = await fetch('/api/series', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ source_url: url, status: selectedStatus, check_duplicates: true })
			});
			if (!res.ok) {
				const err = await res.json().catch(() => ({}));
				const errorMsg = err.error || 'Unknown error';
				showNotification(`Failed to add series: ${errorMsg}`, 'error');
				isAdding = false;
				loadPage();
				return; // Don't throw, just return
			}
			const { task_id } = await res.json();
			closeAddSeriesModal();
			let attempt = 0;
			const maxAttempts = 60;
			const poll = async () => {
				if (attempt >= maxAttempts) {
					showNotification('Add timed out. It may still be processing in the background.', 'error', 8000);
					loadPage();
					isAdding = false;
					return;
				}
				try {
					const statusRes = await fetch(`/api/series/add-status/${task_id}`);
					const statusData = await statusRes.json();
					if (statusData.status === 'pending') {
						attempt++;
						setTimeout(poll, 1000);
					} else {
						if (!statusData.success) {
							if (statusData.possible_duplicates?.length) {
								// Shares a title with a series already tracked - ask whether to
								// attach this link to it instead
								await resolvePossibleDuplicate(statusData, url, extraUrls, selectedStatus, extras);
							} else {
								// ADDED: Show error notification
								showNotification('Failed to add series: ' + (statusData.error || 'Unknown error'), 'error');
							}
						} else if (statusData.duplicate) {
							// ADDED: Show duplicate notification
							showNotification('Series already exists in your library', 'error');
						} else {
							// Success - series was added
							await announceAddedSeries(statusData, extraUrls, extras);
						}
						loadPage();
					}
				} catch (e) {
					if (attempt >= maxAttempts - 1) {
						showNotification('Network error during add. Please check logs.', 'error', 8000);
						loadPage();
					}
					isAdding = false;
				}
			};
			poll();
		} catch (e) {
			showNotification('Connection error - please try again', 'error');
			isAdding = false;
			loadPage();
		} finally {
			setTimeout(() => {
				btn.disabled = false;
				btn.textContent = originalText;
				if (urlInput) urlInput.disabled = false;
				if (statusSelect) statusSelect.disabled = false;
				isAdding = false;
				syncAddSubmitState();
			}, 500);
		}
	});

	// Cancel button handler
	document.getElementById('btn-add-cancel')?.addEventListener('click', () => {
	closeAddSeriesModal();
	});

	// Click-outside-to-close handler for Add Series modal
	document.getElementById('add-series-modal')?.addEventListener('click', (e) => {
	if (e.target.id === 'add-series-modal' && mousedownStartedOnBackdrop(e)) {
		closeAddSeriesModal();
	}
	});

	// Delete
	document.getElementById('btn-delete-series')?.addEventListener('click', () => {
		const seriesTitle = document.getElementById('edit-series-title-heading')?.textContent || 'this series';
		document.getElementById('series-delete-title').innerHTML =
			`This will permanently delete <strong>${escapeHtml(seriesTitle)}</strong>. This action cannot be undone.`;
		document.getElementById('series-delete-modal').classList.remove('hidden');
	});
	document.getElementById('series-delete-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'series-delete-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('series-delete-modal').classList.add('hidden');
		}
	});
	document.getElementById('btn-series-delete-cancel')?.addEventListener('click', () => {
		document.getElementById('series-delete-modal').classList.add('hidden');
	});
	document.getElementById('btn-series-delete-confirm')?.addEventListener('click', async () => {
		document.getElementById('series-delete-modal').classList.add('hidden');
		try {
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}`, {
				method: 'DELETE',
				headers: { 'Content-Type': 'application/json' }
			});
			if (res.ok) {
				const seriesTitle = document.getElementById('edit-series-title-heading')?.textContent || 'Series';
				showNotification(`${seriesTitle} deleted`, 'delete');

				closeEditSeriesModal();
				loadPage();
				loadGenres();
			} else {
				showNotification('Failed to delete series', 'error');
			}
		} catch (e) {
			showNotification('Network error: ' + e.message, 'error');
		}
	});


	// Check Now
	document.getElementById('btn-check-now-modal')?.addEventListener('click', async () => {
		const btn = document.getElementById('btn-check-now-modal');
		btn.disabled = true;
		btn.textContent = 'Checking...';
		try {
			const res = await fetch(`/api/series/${currentSeriesIdForEdit}/check-now`, { method: 'POST' });
			if (res.ok) {
				btn.textContent = '✓ Done';
				// a manual check re-reads its related series too
				window.refreshSettingsRelatedButton?.();
				setTimeout(() => {
					btn.textContent = 'Check Now';
					btn.disabled = false;
					loadPage();
				}, 1500);
			} else {
				btn.textContent = 'Error';
				setTimeout(() => { btn.disabled = false; btn.textContent = 'Check Now'; }, 1500);
			}
		} catch (e) {
			btn.textContent = 'Fail';
			setTimeout(() => { btn.disabled = false; btn.textContent = 'Check Now'; }, 1500);
		}
	});

	const backToTopBtn = document.getElementById('back-to-top');
	window.addEventListener('scroll', () => {
		if (window.scrollY > 300) {
			backToTopBtn.classList.add('show');
		} else {
			backToTopBtn.classList.remove('show');
		}
	});
	backToTopBtn.addEventListener('click', () => {
		window.scrollTo({ top: 0, behavior: 'smooth' });
	});

	// ─── Bulk Actions ───────────────────────────────────────────────
	// Bulk Read
	document.getElementById('btn-bulk-read')?.addEventListener('click', () => {
		const count = bulkState.selectedIds.size;
		document.getElementById('bulk-read-count').innerHTML =
			`This will mark <strong>${count} series</strong> as caught up to the latest chapter.`;
		document.getElementById('bulk-read-modal').classList.remove('hidden');
	});
	document.getElementById('btn-bulk-read-cancel')?.addEventListener('click', () => {
		document.getElementById('bulk-read-modal').classList.add('hidden');
	});
	document.getElementById('btn-bulk-read-confirm')?.addEventListener('click', async () => {
		const ids = Array.from(bulkState.selectedIds);
		document.getElementById('bulk-read-modal').classList.add('hidden');
		const bulkId = 'bulk_' + Date.now();  // Generate unique bulk ID
		let failCount = 0;
		await runLimited(ids, async id => {
			try {
				// The chapters the page loaded with the card - fetched only
				// for a series that has none here
				let chapters = state.allSeries?.find(s => s.id === id)?.chapters;
				if (!Array.isArray(chapters)) {
					const res = await fetch(`/api/series/${id}/chapters`);
					if (!res.ok) { failCount++; return; }
					chapters = await res.json();
				}
				if (chapters.length > 0) {
					const latestChapter = Math.max(...chapters.map(ch => ch.chapter_number));
					const patchRes = await fetch(`/api/series/${id}`, {
						method: 'PATCH',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							current_chapter: latestChapter,
							_bulk_id: bulkId,
							_is_bulk: true
						})
					});
					if (!patchRes.ok) failCount++;
				}
			} catch (e) {
				console.error(`Failed to update series ${id}:`, e);
				failCount++;
			}
		}, BULK_REQUEST_LIMIT);
		// ADDED: Show notification for bulk read
		const count = ids.length;
		if (failCount > 0) {
			showNotification(`${count - failCount}/${count} series marked as read (${failCount} failed - try again)`, 'error');
		} else {
			showNotification(`${count} series marked as read`, 'read');
		}
		exitBulkMode();
		loadPage();
	});

	// ─── Bulk Edit — REPLACED WITH MODAL FLOW ─────────────────────
	document.getElementById('btn-bulk-edit')?.addEventListener('click', () => {
		document.getElementById('bulk-edit-modal').classList.remove('hidden');
	});
	document.getElementById('btn-bulk-edit-cancel')?.addEventListener('click', () => {
		document.getElementById('bulk-edit-modal').classList.add('hidden');
	});
	document.querySelector('.bulk-edit-option[data-action="change-status"]')?.addEventListener('click', () => {
		document.getElementById('bulk-edit-modal').classList.add('hidden');
		document.getElementById('bulk-status-modal').classList.remove('hidden');
	});
	document.querySelectorAll('.status-option').forEach(option => {
		option.addEventListener('click', async () => {
			const newStatus = option.dataset.value;
			const ids = Array.from(bulkState.selectedIds);
			document.getElementById('bulk-status-modal').classList.add('hidden');
			const bulkId = 'bulk_' + Date.now();  // Generate unique bulk ID
			let failCount = 0;
			await runLimited(ids, async id => {
				try {
					const res = await fetch(`/api/series/${id}`, {
						method: 'PATCH',
						headers: { 'Content-Type': 'application/json' },
						body: JSON.stringify({
							status: newStatus,
							_bulk_id: bulkId,
							_is_bulk: true
						})
					});
					if (!res.ok) failCount++;
				} catch (e) {
					console.error(`Failed to update series ${id}:`, e);
					failCount++;
				}
			}, BULK_REQUEST_LIMIT);
			// ADDED: Show notification for bulk status change
			const count = ids.length;
			const statusMap = {
			'reading': 'Reading',
			'plan_to_read': 'Plan to Read',
			'on_hold': 'On Hold',
			'dropped': 'Dropped',
			'completed': 'Completed'
			};
			const statusText = statusMap[newStatus] || newStatus;
			if (failCount > 0) {
				showNotification(`${count - failCount}/${count} series status changed to ${statusText} (${failCount} failed - try again)`, 'error');
			} else {
				showNotification(`${count} series status changed to ${statusText}`, 'edit');
			}
			exitBulkMode();
			loadPage();
		});
	});
	document.getElementById('btn-status-back')?.addEventListener('click', () => {
		document.getElementById('bulk-status-modal').classList.add('hidden');
		document.getElementById('bulk-edit-modal').classList.remove('hidden');
	});

	// ─── Bulk Custom Tags ─────────────────────────────────────────
	document.querySelector('.bulk-edit-option[data-action="custom-tags"]')?.addEventListener('click', () => {
		document.getElementById('bulk-edit-modal').classList.add('hidden');
		document.getElementById('bulk-tags-modal').classList.remove('hidden');
		openBulkTagsModal();
	});
	document.getElementById('btn-bulk-tags-back')?.addEventListener('click', () => {
		document.getElementById('bulk-tags-modal').classList.add('hidden');
		document.getElementById('bulk-edit-modal').classList.remove('hidden');
	});
	document.getElementById('btn-bulk-tags-apply')?.addEventListener('click', applyBulkTags);

	// ─── Bulk Check Now ───────────────────────────────────────────
	document.querySelector('.bulk-edit-option[data-action="check-now"]')?.addEventListener('click', () => {
		document.getElementById('bulk-edit-modal').classList.add('hidden');
		bulkCheckNow();
	});
	document.getElementById('bulk-tags-new-submit')?.addEventListener('click', async () => {
		const input = document.getElementById('bulk-tags-new-input');
		const name = input.value.trim();
		if (!name || !bulkTagsState.loaded) return;
		input.value = '';
		await createBulkTag(name);
	});
	document.getElementById('bulk-tags-new-input')?.addEventListener('keydown', (e) => {
		if (e.key === 'Enter') { e.preventDefault(); document.getElementById('bulk-tags-new-submit')?.click(); }
	});

	// Close modals when clicking outside
	document.getElementById('bulk-edit-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'bulk-edit-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('bulk-edit-modal').classList.add('hidden');
		}
	});
	document.getElementById('bulk-status-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'bulk-status-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('bulk-status-modal').classList.add('hidden');
		}
	});
	document.getElementById('bulk-tags-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'bulk-tags-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('bulk-tags-modal').classList.add('hidden');
		}
	});
	document.getElementById('bulk-read-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'bulk-read-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('bulk-read-modal').classList.add('hidden');
		}
	});
	document.getElementById('bulk-delete-modal')?.addEventListener('click', (e) => {
		if (e.target.id === 'bulk-delete-modal' && mousedownStartedOnBackdrop(e)) {
			document.getElementById('bulk-delete-modal').classList.add('hidden');
		}
	});

	// Bulk Delete
	document.getElementById('btn-bulk-delete')?.addEventListener('click', () => {
		const count = bulkState.selectedIds.size;
		document.getElementById('bulk-delete-count').innerHTML =
			`This will permanently delete <strong>${count} series</strong>. This action cannot be undone.`;
		document.getElementById('bulk-delete-modal').classList.remove('hidden');
	});
	document.getElementById('btn-bulk-delete-cancel')?.addEventListener('click', () => {
		document.getElementById('bulk-delete-modal').classList.add('hidden');
	});
	document.getElementById('btn-bulk-delete-confirm')?.addEventListener('click', async () => {
		const ids = Array.from(bulkState.selectedIds);
		document.getElementById('bulk-delete-modal').classList.add('hidden');
		const bulkId = 'bulk_' + Date.now();  // Generate unique bulk ID
		let failCount = 0;
		await runLimited(ids, async id => {
			try {
				const res = await fetch(`/api/series/${id}?bulk_id=${encodeURIComponent(bulkId)}`, {
					method: 'DELETE'
				});
				if (!res.ok) failCount++;
			} catch (e) {
				console.error(`Failed to delete series ${id}:`, e);
				failCount++;
			}
		}, BULK_REQUEST_LIMIT);
		// ADDED: Show notification for bulk delete
		const count = ids.length;
		if (failCount > 0) {
			showNotification(`${count - failCount}/${count} series deleted (${failCount} failed - try again)`, 'error');
		} else {
			showNotification(`${count} series deleted`, 'delete');
		}
		exitBulkMode();
		loadPage();
		loadGenres();
	});

	// Initial load. A /dashboard?search= link is for one specific series, so
	// it searches every status with the Mature/Explicit excludes set back to
	// neutral - the rest of the default filters stay.
	if (urlSearch && searchInput) {
		searchInput.value = urlSearch;
		document.getElementById('search-clear-btn')?.classList.add('show');
		const fs = captureCurrentFilterState();
		fs.status = 'all';
		fs.rating = [];
		applyFilterBookmarkState(fs);
		loadPage();
	} else {
		loadPage();
	}
});

// ================================
// MOBILE UI FUNCTIONALITY
// Add this to the end of dashboard.js
// ================================

// Mobile state
const mobileState = {
  menuOpen: false,
  filterDrawerOpen: false,
  bottomSheetOpen: false,
  currentSeries: null,
  lastScrollY: 0,
  pendingChapter: null  // ADDED: Track unsaved chapter changes
};

// Bulk edit mode state
const bulkEditMobileState = {
  isMenuOpen: false,
  scrollY: 0
};

// ================================
// MOBILE DETECTION & INITIALIZATION
// ================================
function isMobileDevice() {
  return window.innerWidth <= 768;
}

// Helper function to format timestamps as "X time ago"
function formatTimeAgo(dateString) {
  if (!dateString) return 'Unknown';
  
  try {
    const date = new Date(dateString);
    const now = new Date();
    const diffMs = now - date;
    
    // Calculate time differences
    const diffMinutes = Math.floor(diffMs / (1000 * 60));
    const diffHours = Math.floor(diffMs / (1000 * 60 * 60));
    const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
    const diffMonths = Math.floor(diffDays / 30);
    const diffYears = Math.floor(diffDays / 365);
    
    // Return appropriate format with pluralization
    if (diffMinutes < 1) {
      return 'Just now';
    } else if (diffMinutes < 60) {
      return diffMinutes === 1 ? '1 minute ago' : `${diffMinutes} minutes ago`;
    } else if (diffHours < 24) {
      return diffHours === 1 ? '1 hour ago' : `${diffHours} hours ago`;
    } else if (diffDays < 30) {
      return diffDays === 1 ? '1 day ago' : `${diffDays} days ago`;
    } else if (diffMonths < 12) {
      return diffMonths === 1 ? '1 month ago' : `${diffMonths} months ago`;
    } else {
      return diffYears === 1 ? '1 year ago' : `${diffYears} years ago`;
    }
  } catch (e) {
    console.error('Failed to parse date:', dateString, e);
    return 'Unknown';
  }
}

// initMobile() runs on load and again on resize (for a window resized down
// to phone width), but must only build the mobile UI once: phones fire resize
// every time the address bar shows or hides while scrolling, and each run
// used to rebuild the header and add another scroll/click listener.
let mobileInitialized = false;

function initMobile() {
  if (!isMobileDevice() || mobileInitialized) return;
  mobileInitialized = true;

  // Create mobile header
  createMobileHeader();

  // Create mobile menu
  createMobileMenu();

  // Create filter drawer
  createFilterDrawer();

  // Create bottom sheet
  createBottomSheet();

  // Create bulk toolbar
  createBulkToolbar();

  // Create FAB buttons
  createFABButtons();

  // **ADD THIS LINE:**
  setupMobileControlPanel();

  // Setup scroll behavior
  setupMobileScroll();

  console.log('[Mobile] UI initialized');
}

// ================================
// MOBILE HEADER
// ================================
function createMobileHeader() {
  const header = document.querySelector('.header-full');
  if (!header) return;

  const navContainer = header.querySelector('.nav-container');
  if (!navContainer) return;

  navContainer.innerHTML = `
    <div class="mobile-header">
      <button class="hamburger-btn" id="mobile-menu-btn">
        <svg class="icon-menu" viewBox="0 0 24 24">
          <line x1="3" y1="12" x2="21" y2="12"></line>
          <line x1="3" y1="6" x2="21" y2="6"></line>
          <line x1="3" y1="18" x2="21" y2="18"></line>
        </svg>
        <span id="mobile-menu-btn-badge" class="hamburger-btn-dot" style="display:none;"></span>
      </button>
      <h1 style="font-size: 18px; font-weight: 600; margin: 0;">Manga Tracker</h1>
      <div class="mobile-source-health-wrap">
        <button class="hamburger-btn" id="mobile-btn-source-alert" title="Source Alerts">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 30 30" width="18" height="18">
            <path fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round" d="M25,27H7c-2.2,0-4-1.8-4-4V9c0-2.2,1.8-4,4-4h18c2.2,0,4,1.8,4,4v14C29,25.2,27.2,27,25,27z"/>
            <polyline fill="none" stroke="currentColor" stroke-width="3" stroke-linejoin="round" points="3,10 16,18 29,10 "/>
          </svg>
          <span id="mobile-source-health-count" class="source-health-badge" style="display:none;"></span>
        </button>
        <div id="mobile-source-health-panel" class="source-health-panel mobile-source-health-panel hidden">
          <p class="source-health-panel-title">Sources needing attention</p>
          <div id="mobile-source-health-list"></div>
        </div>
      </div>
    </div>
  `;

  document.getElementById('mobile-menu-btn')?.addEventListener('click', toggleMobileMenu);

  const mobileSourceHealthBtn = document.getElementById('mobile-btn-source-alert');
  const mobileSourceHealthPanel = document.getElementById('mobile-source-health-panel');
  if (mobileSourceHealthBtn && mobileSourceHealthPanel) {
    mobileSourceHealthBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      mobileSourceHealthPanel.classList.toggle('hidden');
    });
    document.addEventListener('click', (e) => {
      if (!mobileSourceHealthPanel.contains(e.target) && e.target !== mobileSourceHealthBtn && !menuClickStartedInside(mobileSourceHealthPanel)) {
        mobileSourceHealthPanel.classList.add('hidden');
      }
    });
  }

  // The header (and its source-health elements) is built after the page's
  // first fetch may have already run - reapply whatever state is already
  // known instead of leaving the mobile panel blank until the next 30s poll.
  renderSourceHealthUI();
  updateUnreadErrorCount();
}

// ================================
// HAMBURGER MENU
// ================================
function createMobileMenu() {
  const existingMenu = document.getElementById('mobile-menu-overlay');
  if (existingMenu) return;

  const menuHTML = `
    <div class="mobile-menu-overlay" id="mobile-menu-overlay"></div>
    <div class="mobile-menu" id="mobile-menu">
      <div class="mobile-menu-header">
        <h2>Menu</h2>
        <button class="hamburger-btn" id="mobile-menu-close">
          <svg class="icon-close" viewBox="0 0 24 24">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
      <div class="mobile-menu-links">
        <a href="/dashboard">Dashboard</a>
        <a href="https://kenmei.co/discovery" target="_blank">
          Discovery
          <svg style="width:16px;height:16px;" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
            <path d="M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6M15 3h6v6M10 14L21 3"/>
          </svg>
        </a>
        <a href="/scheduler">Scheduler</a>
        <a href="/errors">
          Errors
          <span id="mobile-error-badge" style="display:none;background:#e53e3e;color:white;font-size:11px;font-weight:bold;padding:2px 6px;border-radius:10px;"></span>
        </a>
        <a href="/backups">Backups</a>
        <a href="/logs">Activity Log</a>
        <a href="/stats">Stats</a>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', menuHTML);

  document.getElementById('mobile-menu-overlay')?.addEventListener('click', closeMobileMenu);
  document.getElementById('mobile-menu-close')?.addEventListener('click', closeMobileMenu);
}

function toggleMobileMenu() {
  if (mobileState.menuOpen) {
    closeMobileMenu();
  } else {
    openMobileMenu();
  }
}

function openMobileMenu() {
  mobileState.menuOpen = true;
  document.getElementById('mobile-menu-overlay')?.classList.add('active');
  document.getElementById('mobile-menu')?.classList.add('active');
  document.body.style.overflow = 'hidden';
}

function closeMobileMenu() {
  mobileState.menuOpen = false;
  document.getElementById('mobile-menu-overlay')?.classList.remove('active');
  document.getElementById('mobile-menu')?.classList.remove('active');
	document.body.style.overflow = '';
	document.body.style.position = '';
	document.body.style.width = '';
	document.body.style.top = '';
	window.scrollTo(0, mobileState.scrollY || 0);

}

// ================================
// FILTER DRAWER
// ================================
function createFilterDrawer() {
  const existingDrawer = document.getElementById('filter-drawer-overlay');
  if (existingDrawer) return;

  const drawerHTML = `
    <div class="filter-drawer-overlay" id="filter-drawer-overlay"></div>
    <div class="filter-drawer" id="filter-drawer">
      <div class="filter-drawer-header">
        <h2 style="font-size:18px;font-weight:600;margin:0;">Filters</h2>
        <button class="hamburger-btn" id="filter-drawer-close">
          <svg class="icon-close" viewBox="0 0 24 24">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
      <div class="filter-drawer-content">

        <!-- Sort Direction -->
        <div class="filter-section">
          <h3>Sort Direction</h3>
          <button class="control-input" id="mobile-sort-direction" style="width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px; margin-bottom: 8px;">
            <svg width="16" height="16" viewBox="0 0 22 22" fill="none" stroke="currentColor" stroke-width="2.5">
              ${SORT_ICONS[state.dir]}
            </svg>
            <span id="mobile-sort-direction-label">${state.dir === 'asc' ? 'Ascending' : 'Descending'}</span>
          </button>
        </div>

        <!-- Content Type -->
        <div class="filter-section">
          <h3>Content Type</h3>
          <div class="multi-select" id="mobile-filter-type-container">
            <button class="control-input multi-select-trigger" id="mobile-filter-type-trigger" style="width: 100%;">
              Content Type
            </button>
            <div class="multi-select-menu hidden">
              <label><input type="checkbox" value="manga"> Manga</label>
              <label><input type="checkbox" value="manhwa"> Manhwa</label>
              <label><input type="checkbox" value="manhua"> Manhua</label>
              <label><input type="checkbox" value="other"> Other</label>
              <button class="btn-select-all">Select All</button>
              <button class="btn-select-none">Clear</button>
            </div>
          </div>
        </div>

		<!-- Tags (Genres) -->
        <div class="filter-section">
          <h3>Tags</h3>
          <div class="multi-select" id="mobile-filter-genre-container">
            <button class="control-input multi-select-trigger" id="mobile-filter-genre-trigger" style="width: 100%;">
              Tags
            </button>
			<div class="multi-select-menu hidden" id="mobile-filter-genre-menu">
			<!-- ADDED: Mobile tags mode toggle -->
			<div class="tags-mode-toggle">
				<button class="btn-tags-mode" id="mobile-btn-tags-mode" data-mode="include">
				<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5">
					<path d="M20 6L9 17l-5-5"/>
				</svg>
				<span>Include Mode</span>
				</button>
			</div>

			<input type="search" class="tags-search-input" id="mobile-filter-genre-search" placeholder="Search tags..." autocomplete="off">

			<div class="combined-tags-list">
				<div class="genre-list-section"></div>
				<div style="border-top: 1px solid #334155; margin: 8px 0;"></div>
				<div class="custom-tags-section"></div>
				<div style="border-top: 1px solid #334155; margin: 8px 0;"></div>
				<div class="rating-section">
				<label><input type="checkbox" value="safe" class="rating-checkbox"> Safe</label>
				<label><input type="checkbox" value="mild" class="rating-checkbox"> Suggestive</label>
				<label><input type="checkbox" value="mature" class="rating-checkbox"> Mature</label>
				<label><input type="checkbox" value="explicit" class="rating-checkbox"> Explicit</label>
				</div>
			</div>
			<button class="btn-select-none" id="mobile-btn-clear-all-tags">Clear</button>
			</div>
          </div>
        </div>

        <!-- Publication Status -->
        <div class="filter-section">
          <h3>Publication Status</h3>
          <div class="multi-select" id="mobile-filter-pub-status-container">
            <button class="control-input multi-select-trigger" id="mobile-filter-pub-status-trigger" style="width: 100%;">
              Publication Status
            </button>
            <div class="multi-select-menu hidden">
              <label><input type="checkbox" value="reading"> Reading</label>
              <label><input type="checkbox" value="completed"> Completed</label>
              <label><input type="checkbox" value="on_hold"> On Hold</label>
              <label><input type="checkbox" value="dropped"> Dropped</label>
              <button class="btn-select-all">Select All</button>
              <button class="btn-select-none">Clear</button>
            </div>
          </div>
        </div>

        <!-- Readable On -->
        <div class="filter-section">
          <h3>Readable On</h3>
          <div class="multi-select" id="mobile-filter-readable-on-container">
            <button class="control-input multi-select-trigger" id="mobile-filter-readable-on-trigger" style="width: 100%;">
              Readable On
            </button>
            <div class="multi-select-menu hidden">
              <label><input type="checkbox" value="mangadex"> MangaDex</label>
              <label><input type="checkbox" value="kagane"> Kagane</label>
              <label><input type="checkbox" value="atsu"> Atsumaru</label>
              <label><input type="checkbox" value="asura"> AsuraScans</label>
              <label><input type="checkbox" value="hive"> HiveToons</label>
              <label><input type="checkbox" value="flame"> Flame Comics</label>
              <label><input type="checkbox" value="thunder"> Thunderscans</label>
              <label><input type="checkbox" value="comix"> Comix</label>
              <button class="btn-select-all">Select All</button>
              <button class="btn-select-none">Clear</button>
            </div>
          </div>
        </div>

        <!-- Bookmark (saved filter/sort views) -->
        <div class="filter-section">
          <h3>Saved Views</h3>
          <div class="single-select bookmark-select" id="mobile-filter-bookmark-container">
            <button class="control-input single-select-trigger bookmark-select-trigger" id="mobile-filter-bookmark-trigger" style="width: 100%;">
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>
              </svg>
              <span id="mobile-filter-bookmark-trigger-text">Default</span>
            </button>
            <div class="bookmark-select-menu hidden" id="mobile-filter-bookmark-menu">
              <div id="mobile-bookmark-menu-main">
                <input type="text" class="bookmark-search-input" id="mobile-bookmark-search-input" placeholder="Search views..." />
                <div class="bookmark-list" id="mobile-bookmark-list"></div>
                <div class="bookmark-menu-divider"></div>
                <button type="button" class="bookmark-action-btn" id="mobile-bookmark-update-btn" disabled>
                  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/>
                    <polyline points="17 21 17 13 7 13 7 21"/>
                    <polyline points="7 3 7 8 15 8"/>
                  </svg>
                  Update current view
                </button>
                <button type="button" class="bookmark-action-btn" id="mobile-bookmark-new-btn">
                  <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <line x1="12" y1="5" x2="12" y2="19"/>
                    <line x1="5" y1="12" x2="19" y2="12"/>
                  </svg>
                  Save as new view
                </button>
              </div>
              <div class="bookmark-new-view-form hidden" id="mobile-bookmark-new-view-form">
                <input type="text" class="bookmark-search-input" id="mobile-bookmark-new-view-name" placeholder="View name..." maxlength="60" />
                <div class="bookmark-new-view-form-actions">
                  <button type="button" class="bookmark-form-btn bookmark-form-cancel" id="mobile-bookmark-new-view-cancel">Cancel</button>
                  <button type="button" class="bookmark-form-btn bookmark-form-confirm" id="mobile-bookmark-new-view-confirm">Save</button>
                </div>
              </div>
              <button type="button" class="bookmark-action-btn" id="mobile-bookmark-manage-btn">
                <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="3"/>
                  <path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/>
                </svg>
                Manage views
              </button>
            </div>
          </div>
        </div>

      </div>
      <div class="filter-drawer-footer">
        <button class="btn-reset-filters-mobile" id="mobile-reset-filters">Reset All Filters</button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', drawerHTML);

  // Setup filter drawer events
  document.getElementById('filter-drawer-overlay')?.addEventListener('click', closeFilterDrawer);
  document.getElementById('filter-drawer-close')?.addEventListener('click', closeFilterDrawer);
  document.getElementById('mobile-reset-filters')?.addEventListener('click', resetMobileFilters);

  // Sort direction toggle
  const mobileSortDirBtn = document.getElementById('mobile-sort-direction');
  mobileSortDirBtn?.addEventListener('click', () => {
    state.dir = state.dir === 'asc' ? 'desc' : 'asc';
    mobileSortDirBtn.querySelector('svg').innerHTML = SORT_ICONS[state.dir];
    const label = document.getElementById('mobile-sort-direction-label');
    if (label) label.textContent = state.dir === 'asc' ? 'Ascending' : 'Descending';
    loadPage();
  });

  // Setup multi-select dropdowns (same as desktop)
  
  // Content Type
  const mobileTypeTrigger = document.getElementById('mobile-filter-type-trigger');
  const mobileTypeMenu = document.querySelector('#mobile-filter-type-container .multi-select-menu');
  const mobileTypeCheckboxes = mobileTypeMenu.querySelectorAll('input[type="checkbox"]');
  setupIncludeExcludeSelect(mobileTypeTrigger, mobileTypeMenu, mobileTypeCheckboxes, 'type', {
    'manga': 'Manga',
    'manhwa': 'Manhwa',
    'manhua': 'Manhua',
    'other': 'Other'
  }, 'Content Type');

  // Genres + Rating (Combined Tags)
  const mobileGenreTrigger = document.getElementById('mobile-filter-genre-trigger');
  const mobileGenreMenu = document.getElementById('mobile-filter-genre-menu');
  const mobileGenreListSection = mobileGenreMenu.querySelector('.genre-list-section');
  const mobileCustomTagsSection = mobileGenreMenu.querySelector('.custom-tags-section');
  const mobileRatingCheckboxes = mobileGenreMenu.querySelectorAll('.rating-checkbox');
  const mobileClearAllBtn = document.getElementById('mobile-btn-clear-all-tags');
  const mobileGenreSearchInput = document.getElementById('mobile-filter-genre-search');
  const applyMobileGenreSearch = setupTagSearch(mobileGenreSearchInput, mobileGenreListSection);

  // Close menu when clicking outside
  document.addEventListener('click', (e) => {
    if (!mobileGenreMenu.contains(e.target) && e.target !== mobileGenreTrigger && !menuClickStartedInside(mobileGenreMenu)) {
      mobileGenreMenu.classList.add('hidden');
    }
  });

  // Toggle menu on trigger click
  mobileGenreTrigger.addEventListener('click', (e) => {
    e.stopPropagation();
    mobileGenreMenu.classList.toggle('hidden');
    if (!mobileGenreMenu.classList.contains('hidden')) {
      closeAllMultiSelectMenus(mobileGenreMenu);
      // Fresh search each open; no autofocus here, it would pop the keyboard
      mobileGenreSearchInput.value = '';
      applyMobileGenreSearch();
      const scrollContainer = mobileGenreMenu.querySelector('.combined-tags-list');
      if (scrollContainer) {
        scrollContainer.scrollTop = 0;
      }
    }
  });

	// Update trigger text based on genres, ratings, and custom tags
	function updateMobileTagsTriggerText() {
		mobileGenreTrigger.textContent = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
	}

	// Tags mode toggle button -- found during a mobile-filter audit that
	// this button rendered and updated its own icon/label on reset, but
	// never actually had a click handler wired up, so tapping it did
	// nothing (the desktop version, #btn-tags-mode, has always worked).
	const mobileTagsModeBtn = document.getElementById('mobile-btn-tags-mode');
	if (mobileTagsModeBtn) {
		mobileTagsModeBtn.addEventListener('click', (e) => {
			e.stopPropagation();
			const newMode = state.tagsMode === 'include' ? 'exclude' : 'include';
			state.tagsMode = newMode;

			mobileTagsModeBtn.dataset.mode = newMode;
			const icon = mobileTagsModeBtn.querySelector('svg');
			const text = mobileTagsModeBtn.querySelector('span');
			if (newMode === 'exclude') {
				icon.innerHTML = '<line x1="18" y1="6" x2="6" y2="18"></line><line x1="6" y1="6" x2="18" y2="18"></line>';
				text.textContent = 'Exclude Mode';
			} else {
				icon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
				text.textContent = 'Include Mode';
			}

			// Keep the desktop toggle in sync too -- both read/write the
			// same state.tagsMode.
			const desktopTagsModeBtn = document.getElementById('btn-tags-mode');
			if (desktopTagsModeBtn) {
				desktopTagsModeBtn.dataset.mode = newMode;
				const desktopIcon = desktopTagsModeBtn.querySelector('svg');
				const desktopText = desktopTagsModeBtn.querySelector('span');
				desktopIcon.innerHTML = icon.innerHTML;
				desktopText.textContent = text.textContent;
			}

			if (state.genre.length > 0 || state.rating.length > 0) {
				state.page = 1;
				loadPage();
			}
		});
	}

	// Clear All button (clears genres + custom tags, restores ratings to their default: Mature/Explicit excluded)
  mobileClearAllBtn.addEventListener('click', () => {
    state.genre = [];
    state.rating = getDefaultRatingState();
    state.customTags = [];
    state.page = 1;

    // Reset all checkboxes data-mode
    mobileGenreListSection.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      delete cb.dataset.mode;
    });
    mobileCustomTagsSection?.querySelectorAll('input[type="checkbox"]').forEach(cb => {
      cb.checked = false;
    });
    mobileRatingCheckboxes.forEach(cb => {
      if (DEFAULT_EXCLUDED_RATINGS.includes(cb.value)) {
        cb.dataset.mode = 'exclude';
      } else {
        delete cb.dataset.mode;
      }
    });

    loadPage();
    updateMobileTagsTriggerText();
  });

	// Setup rating checkboxes (3-state toggle: disabled → include → exclude → disabled)
  mobileRatingCheckboxes.forEach(cb => {
    // Initialize state
    const existing = state.rating.find(r => r.name === cb.value);
    if (existing) {
      cb.dataset.mode = existing.mode;
    }
    
    // 3-state click handler
    cb.parentElement.addEventListener('click', (e) => {
      e.preventDefault();
      const current = state.rating.find(r => r.name === cb.value);
      
      // Remove current state
      state.rating = state.rating.filter(r => r.name !== cb.value);
      delete cb.dataset.mode;
      
      // Cycle: disabled → include → exclude → disabled
      if (!current) {
        // disabled → include
        state.rating.push({ name: cb.value, mode: 'include' });
        cb.dataset.mode = 'include';
      } else if (current.mode === 'include') {
        // include → exclude
        state.rating.push({ name: cb.value, mode: 'exclude' });
        cb.dataset.mode = 'exclude';
      }
      // else: exclude → disabled (already removed above)
      
      state.page = 1;
      loadPage();
      updateMobileTagsTriggerText();
    });
  });

  // Reflect the default-excluded Mature/Explicit ratings in the trigger
  // label right away, same as the desktop dropdown -- see the matching
  // comment there for why.
  updateMobileTagsTriggerText();

// Load genres dynamically (mobile version)
  loadMobileGenres = async function() {
    try {
      const res = await fetch('/api/genres');
      if (res.ok) {
        const genres = await res.json();
        mobileGenreListSection.innerHTML = '';
        genres.forEach(genre => {
          const label = document.createElement('label');
          const cb = document.createElement('input');
          cb.type = 'checkbox';
          cb.value = genre;
          
          // Initialize state
          const existing = state.genre.find(g => g.name === genre);
          if (existing) {
            cb.dataset.mode = existing.mode;
          }
          
          label.appendChild(cb);
          label.appendChild(document.createTextNode(genre));
          
          // 3-state click handler
          label.addEventListener('click', (e) => {
            e.preventDefault();
            const current = state.genre.find(g => g.name === genre);
            
            // Remove current state
            state.genre = state.genre.filter(g => g.name !== genre);
            delete cb.dataset.mode;
            
            // Cycle: disabled → include → exclude → disabled
            if (!current) {
              // disabled → include
              state.genre.push({ name: genre, mode: 'include' });
              cb.dataset.mode = 'include';
            } else if (current.mode === 'include') {
              // include → exclude
              state.genre.push({ name: genre, mode: 'exclude' });
              cb.dataset.mode = 'exclude';
            }
            // else: exclude → disabled (already removed above)
            
            state.page = 1;
            loadPage();
            updateMobileTagsTriggerText();
          });
          
          mobileGenreListSection.appendChild(label);
        });
        applyMobileGenreSearch();
      }
    } catch (e) {
      console.error('Failed to load genres:', e);
    }
  };

  loadMobileGenres();

  // Load custom tags dynamically (mobile version, mirrors the desktop
  // loadCustomTagsFilterSection)
  loadMobileCustomTagsFilterSection = async function() {
    if (!mobileCustomTagsSection) return;
    try {
      const res = await fetch('/api/custom-tags');
      if (!res.ok) return;
      const tags = await res.json();
      mobileCustomTagsSection.innerHTML = '';
      tags.forEach(tag => {
        const label = document.createElement('label');
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.value = tag.id;
        cb.checked = state.customTags.includes(tag.id);

        label.appendChild(cb);
        label.appendChild(document.createTextNode(tag.name));

        label.addEventListener('click', (e) => {
          e.preventDefault();
          if (state.customTags.includes(tag.id)) {
            state.customTags = state.customTags.filter(id => id !== tag.id);
            cb.checked = false;
          } else {
            state.customTags = [...state.customTags, tag.id];
            cb.checked = true;
          }
          state.page = 1;
          loadPage();
          updateMobileTagsTriggerText();
        });

        mobileCustomTagsSection.appendChild(label);
      });
    } catch (e) {
      console.error('Failed to load custom tags:', e);
    }
  };

  loadMobileCustomTagsFilterSection();

  // Publication Status
  const mobilePubStatusTrigger = document.getElementById('mobile-filter-pub-status-trigger');
  const mobilePubStatusMenu = document.querySelector('#mobile-filter-pub-status-container .multi-select-menu');
  const mobilePubStatusCheckboxes = mobilePubStatusMenu.querySelectorAll('input[type="checkbox"]');
  setupIncludeExcludeSelect(mobilePubStatusTrigger, mobilePubStatusMenu, mobilePubStatusCheckboxes, 'pubStatus', {
    'reading': 'Reading',
    'completed': 'Completed',
    'on_hold': 'On Hold',
    'dropped': 'Dropped',
    'plan_to_read': 'Plan to Read'
  }, 'Publication Status');

  // Readable On
  const mobileReadableOnTrigger = document.getElementById('mobile-filter-readable-on-trigger');
  const mobileReadableOnMenu = document.querySelector('#mobile-filter-readable-on-container .multi-select-menu');
  const mobileReadableOnCheckboxes = mobileReadableOnMenu.querySelectorAll('input[type="checkbox"]');
  setupIncludeExcludeSelect(mobileReadableOnTrigger, mobileReadableOnMenu, mobileReadableOnCheckboxes, 'readableOn', {
    'mangadex': 'MangaDex',
    'kagane': 'Kagane',
    'atsu': 'Atsumaru',
    'asura': 'AsuraScans',
    'hive': 'HiveToons',
    'flame': 'Flame Comics',
    'thunder': 'Thunderscans',
    'comix': 'Comix'
  }, 'Readable On');
}

function setupMobileControlPanel() {
  if (!isMobileDevice()) return;

  const row2 = document.querySelector('.control-row:nth-child(2)');
  if (!row2) return;

  // Check if mobile row already exists
  if (document.querySelector('.mobile-control-row-2')) return;

  // Create mobile row 2 container
  const mobileRow2 = document.createElement('div');
  mobileRow2.className = 'mobile-control-row-2';
  mobileRow2.style.cssText = 'display: flex; gap: 8px; width: 100%;';

  // Filter button
  const filterBtn = document.createElement('button');
  filterBtn.id = 'mobile-filter-btn';
  filterBtn.className = 'control-button square-button';
  filterBtn.innerHTML = `
    <svg class="icon-filter" viewBox="0 0 24 24" style="width:18px;height:18px;stroke:currentColor;fill:none;stroke-width:2;">
      <polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/>
    </svg>
  `;
  filterBtn.addEventListener('click', openFilterDrawer);

  // Save for Later button
  const laterBtn = document.createElement('button');
  laterBtn.id = 'mobile-btn-later-list';
  laterBtn.className = 'control-button square-button';
  laterBtn.title = 'Save for Later';
  laterBtn.innerHTML = `
    <svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
      <path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z"/>
      <line x1="9" y1="10" x2="15" y2="10"/>
      <line x1="12" y1="7" x2="12" y2="13"/>
    </svg>
  `;
  laterBtn.addEventListener('click', openLaterListModal);

	// Search input
	const searchContainer = document.createElement('div');
	searchContainer.className = 'control-search';
	searchContainer.style.flex = '1';
	searchContainer.innerHTML = `
	<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		<circle cx="11" cy="11" r="8"></circle>
		<path d="m21 21-4.35-4.35"></path>
	</svg>
	<input type="text" id="mobile-search-input" placeholder="Search..." />
	<!-- ADDED: Clear button for mobile search -->
	<button class="search-clear-btn" id="mobile-search-clear-btn" title="Clear search">
		<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true" class="h-5 w-5 text-gray-400 hover_text-gray-500"><path fill-rule="evenodd" d="M4.293 4.293a1 1 0 0 1 1.414 0L10 8.586l4.293-4.293a1 1 0 1 1 1.414 1.414L11.414 10l4.293 4.293a1 1 0 0 1-1.414 1.414L10 11.414l-4.293 4.293a1 1 0 0 1-1.414-1.414L8.586 10 4.293 5.707a1 1 0 0 1 0-1.414" clip-rule="evenodd"/></svg>
	</button>
	`;

	// Setup search functionality
	const searchInput = searchContainer.querySelector('input');
	const mobileClearBtn = searchContainer.querySelector('.search-clear-btn'); // ADDED
	let searchTimeout;

	// Carry over a search already in the desktop box (e.g. from a
	// /dashboard?search= link), which loadPage() is already filtering by
	const existingSearch = document.getElementById('search-input')?.value.trim();
	if (existingSearch) {
		searchInput.value = existingSearch;
		mobileClearBtn?.classList.add('show');
	}

	searchInput.addEventListener('input', () => {
	clearTimeout(searchTimeout);
	searchTimeout = setTimeout(() => {
		state.page = 1;
		loadPage();
	}, 300);
	
	// ADDED: Show/hide clear button
	if (searchInput.value.trim()) {
		mobileClearBtn?.classList.add('show');
	} else {
		mobileClearBtn?.classList.remove('show');
	}
	});

	// ADDED: Mobile clear button handler
	if (mobileClearBtn) {
	mobileClearBtn.addEventListener('click', () => {
		searchInput.value = '';
		mobileClearBtn.classList.remove('show');
		
		// ADDED: Also clear desktop search to keep them synced
		const desktopSearch = document.getElementById('search-input');
		if (desktopSearch) {
		desktopSearch.value = '';
		document.getElementById('search-clear-btn')?.classList.remove('show');
		}
		
		state.page = 1;
		loadPage();
	});
	}

  // Add elements to mobile row
  mobileRow2.appendChild(filterBtn);
  mobileRow2.appendChild(laterBtn);
  mobileRow2.appendChild(searchContainer);

  // Insert mobile row at the start of row 2
  row2.insertBefore(mobileRow2, row2.firstChild);

  console.log('[Mobile] Control panel configured');
}

// Add this to initMobile() function:
// setupMobileControlPanel();

// Also update the sort icon when state changes
function updateMobileSortIcon() {
  const mobileSortBtn = document.getElementById('mobile-sort-direction');
  if (mobileSortBtn && isMobileDevice()) {
    mobileSortBtn.querySelector('svg').innerHTML = SORT_ICONS[state.dir];
    const label = document.getElementById('mobile-sort-direction-label');
    if (label) label.textContent = state.dir === 'asc' ? 'Ascending' : 'Descending';
  }
}


async function loadMobileGenres() {
  try {
    const res = await fetch('/api/genres');
    if (res.ok) {
      const genres = await res.json();
      const dropdown = document.getElementById('mobile-tags');
      if (dropdown) {
        // Add genres as options
        genres.forEach(genre => {
          const option = document.createElement('option');
          option.value = genre;
          option.textContent = genre;
          dropdown.appendChild(option);
        });
      }
    }
  } catch (e) {
    console.error('Failed to load genres:', e);
  }
}

function syncMobileFilters(type) {
  // Not needed anymore - dropdowns handle this directly in their change events
}

function openFilterDrawer() {
  mobileState.filterDrawerOpen = true;
  document.getElementById('filter-drawer-overlay')?.classList.add('active');
  document.getElementById('filter-drawer')?.classList.add('active');
  document.body.style.overflow = 'hidden';

  // Sync dropdowns with current state
  const typeDropdown = document.getElementById('mobile-content-type');
  if (typeDropdown) {
    typeDropdown.value = state.type.length > 0 ? state.type[0] : '';
  }

  const tagsDropdown = document.getElementById('mobile-tags');
  if (tagsDropdown) {
    tagsDropdown.value = state.genre.length > 0 ? state.genre[0] : '';
  }

  const ratingDropdown = document.getElementById('mobile-rating');
  if (ratingDropdown) {
    ratingDropdown.value = state.rating.length > 0 ? state.rating[0] : '';
  }

  const pubStatusDropdown = document.getElementById('mobile-pub-status');
  if (pubStatusDropdown) {
    pubStatusDropdown.value = state.pubStatus.length > 0 ? state.pubStatus[0] : '';
  }

  const readableOnDropdown = document.getElementById('mobile-readable-on');
  if (readableOnDropdown) {
    readableOnDropdown.value = state.readableOn.length > 0 ? state.readableOn[0] : '';
  }
}

function closeFilterDrawer() {
  mobileState.filterDrawerOpen = false;
  document.getElementById('filter-drawer-overlay')?.classList.remove('active');
  document.getElementById('filter-drawer')?.classList.remove('active');
	document.body.style.overflow = '';
	document.body.style.position = '';
	document.body.style.width = '';
	document.body.style.top = '';
	window.scrollTo(0, mobileState.scrollY || 0);
}

function resetMobileFilters() {
  // Reset ALL state (including Status and Sort from control panel)
  state.status = 'reading';
  state.sort = 'unread_first';
  state.dir = 'asc';
  state.type = [];
  state.genre = [];
  state.rating = getDefaultRatingState();
  state.pubStatus = [];
  state.readableOn = [];
  state.customTags = [];
  state.tagsMode = 'include';  // ADDED: Reset tags mode
  state.page = 1;
  
  // ADDED: Reset desktop tags mode button
  const tagsModeBtn = document.getElementById('btn-tags-mode');
  if (tagsModeBtn) {
    tagsModeBtn.dataset.mode = 'include';
    const icon = tagsModeBtn.querySelector('svg');
    const text = tagsModeBtn.querySelector('span');
    icon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
    text.textContent = 'Include Mode';
  }
  
  // ADDED: Reset mobile tags mode button
  const mobileTagsBtn = document.getElementById('mobile-btn-tags-mode');  // CHANGED: Different variable name
  if (mobileTagsBtn) {
    mobileTagsBtn.dataset.mode = 'include';
    const mobileIcon = mobileTagsBtn.querySelector('svg');
    const mobileText = mobileTagsBtn.querySelector('span');
    mobileIcon.innerHTML = '<path d="M20 6L9 17l-5-5"/>';
    mobileText.textContent = 'Include Mode';
  }
  
  // Reset ALL multi-select checkboxes in mobile drawer
  document.querySelectorAll(`
    #mobile-filter-type-container input[type="checkbox"],
    #mobile-filter-genre-container input[type="checkbox"],
    #mobile-filter-genre-container .rating-checkbox,
    #mobile-filter-pub-status-container input[type="checkbox"],
    #mobile-filter-readable-on-container input[type="checkbox"]
  `).forEach(cb => cb.checked = false);
  syncIncludeExcludeCheckboxes();
  // Genre checkboxes are also 3-state (data-mode driven, not .checked) --
  // clearing .checked above does nothing for them, which left the red X /
  // gray check styling stuck on screen after a reset.
  document.querySelectorAll('#mobile-filter-genre-container .genre-list-section input[type="checkbox"]').forEach(cb => {
    delete cb.dataset.mode;
  });
  // Rating checkboxes are 3-state (data-mode driven, not .checked) — restore Mature/Explicit to excluded
  document.querySelectorAll('#mobile-filter-genre-container .rating-checkbox').forEach(cb => {
    if (DEFAULT_EXCLUDED_RATINGS.includes(cb.value)) {
      cb.dataset.mode = 'exclude';
    } else {
      delete cb.dataset.mode;
    }
  });

  // Reset trigger texts
  document.getElementById('mobile-filter-type-trigger').textContent = 'Content Type';
  // Not a flat 'Tags' -- Mature/Explicit go back to their default excluded
  // (red X) state, which formatTagsTriggerText reflects as "+2 Selected"
  // rather than implying nothing is selected. Using the same shared
  // helper as desktop instead of a different, out-of-sync hardcoded value
  // is what was causing this to only "sometimes" show +2.
  document.getElementById('mobile-filter-genre-trigger').textContent = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
  document.getElementById('mobile-filter-pub-status-trigger').textContent = 'Publication Status';
  document.getElementById('mobile-filter-readable-on-trigger').textContent = 'Readable On';
  
  // Reset desktop search if it exists
  const desktopSearch = document.getElementById('search-input');
  const mobileSearch = document.getElementById('mobile-search-input');
  if (desktopSearch) desktopSearch.value = '';
  if (mobileSearch) mobileSearch.value = '';
  
  // Update desktop UI elements (this function also runs from the mobile
  // "Reset All Filters" button, but the desktop elements still exist in
  // the DOM underneath the mobile layout and share the same state)
  const statusTrigger = document.getElementById('filter-status-trigger');
  const sortTrigger = document.getElementById('sort-order-trigger');
  const desktopTypeTrigger = document.getElementById('filter-type-trigger');
  const desktopGenreTrigger = document.getElementById('filter-genre-trigger');
  const desktopPubStatusTrigger = document.getElementById('filter-pub-status-trigger');
  const desktopReadableOnTrigger = document.getElementById('filter-readable-on-trigger');
  if (statusTrigger) statusTrigger.textContent = 'Reading';
  if (sortTrigger) sortTrigger.textContent = 'Unread First';
  if (desktopTypeTrigger) desktopTypeTrigger.textContent = 'Content Type';
  if (desktopGenreTrigger) desktopGenreTrigger.textContent = formatTagsTriggerText(state.genre.length, state.rating, state.customTags.length);
  if (desktopPubStatusTrigger) desktopPubStatusTrigger.textContent = 'Publication Status';
  if (desktopReadableOnTrigger) desktopReadableOnTrigger.textContent = 'Readable On';
  
  // Update sort direction icon
  const mobileSortBtn = document.getElementById('mobile-sort-direction');
  if (mobileSortBtn) {
    mobileSortBtn.querySelector('svg').innerHTML = SORT_ICONS['asc'];
    const mobileSortLabel = document.getElementById('mobile-sort-direction-label');
    if (mobileSortLabel) mobileSortLabel.textContent = 'Ascending';
  }
  
  // Update desktop status/sort selected states
  document.querySelectorAll('.single-select-menu .option-item').forEach(opt => {
    opt.classList.remove('selected');
    if ((opt.dataset.value === 'reading' && opt.closest('#filter-status-container')) ||
        (opt.dataset.value === 'unread_first' && opt.closest('#sort-order-container'))) {
      opt.classList.add('selected');
    }
  });
  
  // Close all menus
  document.querySelectorAll('.multi-select-menu, .single-select-menu').forEach(menu => {
    menu.classList.add('hidden');
  });
  
  markDefaultBookmarkActive();
  updateSourceHealth();
  loadPage();
  closeFilterDrawer();
}

// ================================
// BOTTOM SHEET
// ================================

// The sheet menu's "Mark as Read": progress jumps to the latest chapter,
// status becomes Reading, and the "want to read" custom tag comes off. Each
// part goes through its usual endpoint, so each is logged and undoable on
// its own in the Activity Log.
const WANT_TO_READ_TAG = 'want to read';

async function markSeriesFullyRead(series) {
	const latest = series.latest_chapter;
	const updates = {};
	if (latest != null && latest > series.current_chapter) updates.current_chapter = latest;
	if (series.status !== 'reading') updates.status = 'reading';

	try {
		if (Object.keys(updates).length) {
			const res = await fetch(`/api/series/${series.id}`, {
				method: 'PATCH',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify(updates)
			});
			if (!res.ok) throw new Error('save failed');
		}

		const tags = await fetch('/api/custom-tags').then(r => r.ok ? r.json() : []);
		const wantTag = tags.find(t => t.name.trim().toLowerCase() === WANT_TO_READ_TAG);
		let tagRemoved = false;
		if (wantTag) {
			const res = await fetch('/api/series/custom-tags/bulk', {
				method: 'POST',
				headers: { 'Content-Type': 'application/json' },
				body: JSON.stringify({ series_ids: [series.id], remove_tag_ids: [wantTag.id] })
			});
			if (!res.ok) throw new Error('tag removal failed');
			tagRemoved = (await res.json()).changed_series > 0;
		}

		if (!Object.keys(updates).length && !tagRemoved) {
			showNotification(`${series.title} is already read`, 'edit');
			return;
		}

		// Already saved above, so closing the sheet mustn't re-save a chapter
		// picked with its +/- over the top of it
		mobileState.pendingChapter = null;
		showNotification(`${series.title} marked as read`, 'read');
		await closeBottomSheet();
		// A card-only refresh only drops cards that left the status filter,
		// not ones that left a "want to read" custom-tag filter
		if (tagRemoved && state.customTags.includes(wantTag.id)) loadPage();
		else refreshSeriesCardInPlace(series.id);
		if (tagRemoved && typeof loadGenres === 'function') loadGenres();
	} catch (err) {
		console.error('Mark as read failed:', err);
		showNotification('Failed to mark as read - check your connection and try again', 'error');
	}
}

function createBottomSheet() {
  const existingSheet = document.getElementById('bottom-sheet-overlay');
  if (existingSheet) return;

  const sheetHTML = `
    <div class="bottom-sheet-overlay" id="bottom-sheet-overlay"></div>
    <div class="bottom-sheet" id="bottom-sheet">
      <div class="bottom-sheet-handle"></div>
      <div class="bottom-sheet-content">
		<div class="bottom-sheet-header">
		<h2 id="sheet-title"></h2>
		<div class="settings-wrapper">
			<button class="btn-sheet-settings" id="sheet-settings-btn">
				<svg class="icon-settings" viewBox="0 0 24 24">
				<circle cx="12" cy="12" r="1"></circle>
				<circle cx="12" cy="5" r="1"></circle>
				<circle cx="12" cy="19" r="1"></circle>
				</svg>
			</button>
			<div class="sheet-settings-menu" id="sheet-settings-menu">
			<button class="sheet-settings-option" data-action="edit">
				<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
				<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
				</svg>
				Edit
			</button>

			<button class="sheet-settings-option" data-action="go-to-source">
				<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
				</svg>
				Go to Source
			</button>

			<button class="sheet-settings-option" data-action="mark-read">
				<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
				<path d="M18 6L7 17l-5-5"/>
				<path d="M22 10l-7.5 7.5L13 16"/>
				</svg>
				Mark as Read
			</button>

			<button class="sheet-settings-option" data-action="copy-name">
				<svg width="20" height="20" viewBox="0 0 24 24" xmlns="http://www.w3.org/2000/svg" fill="currentColor">
				<path d="M2.5 1C1.676 1 1 1.676 1 2.5v8c0 .824.676 1.5 1.5 1.5H4v.5c0 .824.676 1.5 1.5 1.5h8c.824 0 1.5-.676 1.5-1.5v-8c0-.824-.676-1.5-1.5-1.5H12v-.5c0-.824-.676-1.5-1.5-1.5Zm0 1h8c.281 0 .5.219.5.5v8c0 .281-.219.5-.5.5h-8a.494.494 0 0 1-.5-.5v-8c0-.281.219-.5.5-.5M12 4h1.5c.281 0 .5.219.5.5v8c0 .281-.219.5-.5.5h-8a.494.494 0 0 1-.5-.5V12h5.5c.824 0 1.5-.676 1.5-1.5Z" transform="translate(.56 1.275)scale(1.43)"/>
				</svg>
				Copy Name
			</button>
			
			<button class="sheet-settings-option danger" data-action="delete">
				<svg width="20" height="20" viewBox="0 0 64 64" stroke-width="3" stroke="currentColor" fill="none">
				<path d="M45.49,54.87h-27a1,1,0,0,1-1-1l-2-36H48.46l-2,36A1,1,0,0,1,45.49,54.87Z"/>
				<path d="M51,17.86H13c-.28,0-.5-.16-.5-.35l.93-4.35a.49.49,0,0,1,.5-.3H50.07a.49.49,0,0,1,.5.3l.93,4.35C51.5,17.7,51.28,17.86,51,17.86Z"/>
				<line x1="24" y1="23.44" x2="24" y2="48.44"/>
				<line x1="32" y1="23.44" x2="32" y2="48.44"/>
				<line x1="40" y1="23.44" x2="40" y2="48.44"/>
				<path d="M25.73,12.86V7.57a1,1,0,0,1,1-1H37.27a1,1,0,0,1,1,1v5.29"/>
				</svg>
				Delete
			</button>
			</div>
		</div>
		</div>
        
		<div class="sheet-progress-section">
		<div class="sheet-chapter-row">
			<div class="sheet-chapter-value">
			<button class="btn-chapter-adjust" id="sheet-chapter-minus">
				<svg viewBox="0 0 24 24" style="width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2;">
				<line x1="5" y1="12" x2="19" y2="12"></line>
				</svg>
			</button>
			<span id="sheet-current-chapter">Ch.45</span>
			<span style="color:#64748b;margin:0 4px;">/</span>
			<span id="sheet-latest-chapter">Ch.50</span>
			<button class="btn-chapter-adjust" id="sheet-chapter-plus">
				<svg viewBox="0 0 24 24" style="width:16px;height:16px;stroke:currentColor;fill:none;stroke-width:2;">
				<line x1="12" y1="5" x2="12" y2="19"></line>
				<line x1="5" y1="12" x2="19" y2="12"></line>
				</svg>
			</button>
			</div>
		</div>
          
          <div class="sheet-progress-bar">
            <div class="sheet-progress-fill" id="sheet-progress-fill"></div>
          </div>
          
          <div class="sheet-metadata">
            <span id="sheet-updated">Updated: 2d ago</span>
            <span id="sheet-behind">5 behind</span>
          </div>
        </div>
        
        <div class="sheet-actions">
          <button class="btn-sheet-action secondary" id="sheet-search-btn">
            Search Ch.<span id="sheet-search-chapter">46</span>
          </button>
          <button class="btn-sheet-action primary" id="sheet-continue-btn">
            Continue to Ch.<span id="sheet-search-chapter">46</span>
          </button>
        </div>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', sheetHTML);

	document.getElementById('bottom-sheet-overlay')?.addEventListener('click', (e) => {
	e.stopPropagation();
	closeBottomSheet();
	});
	
	// CHANGED: Toggle settings menu instead of opening edit modal
	document.getElementById('sheet-settings-btn')?.addEventListener('click', (e) => {
	e.stopPropagation();
	const menu = document.getElementById('sheet-settings-menu');
	menu?.classList.toggle('active');
	});

	// ADDED: Close settings menu when clicking outside
	document.addEventListener('click', (e) => {
	const menu = document.getElementById('sheet-settings-menu');
	const settingsBtn = document.getElementById('sheet-settings-btn');
	
	if (menu && !menu.contains(e.target) && e.target !== settingsBtn && !settingsBtn?.contains(e.target) && !menuClickStartedInside(menu)) {
		menu.classList.remove('active');
	}
	});

	// ADDED: Settings menu actions
	document.addEventListener('click', async (e) => {
	const option = e.target.closest('.sheet-settings-option');
	if (!option || option.classList.contains('disabled')) return;

	const action = option.dataset.action;
	const series = mobileState.currentSeries;
	if (!series) return;

	// CHANGED: Only close menu for certain actions (not copy-name)
	if (action !== 'copy-name') {
	document.getElementById('sheet-settings-menu')?.classList.remove('active');
	}

	switch (action) {
		case 'edit':
		// A chapter picked with the sheet's +/- is saved first (as closing the
		// sheet would), so switching to Series Settings doesn't drop it.
		if (mobileState.pendingChapter !== null && mobileState.pendingChapter !== series.current_chapter) {
			try {
				const res = await saveChapter(series.id, mobileState.pendingChapter, series.current_chapter);
				if (!res.ok) {
					showNotification('Failed to save chapter - check your connection and try again', 'error');
					return;
				}
				series.current_chapter = mobileState.pendingChapter;
				refreshSeriesCardInPlace(series.id);
			} catch (err) {
				showNotification('Failed to save chapter', 'error');
				return;
			}
		}
		// Opens the same Series Settings modal as desktop's pencil-icon
		// Edit -- this used to be two separate, each-incomplete mobile
		// modals (a quick "Edit" for chapter/status/source, and a bare
		// "Settings" for just title/cover). One shared implementation
		// already has everything: cover editing, chapters, source,
		// status, tags, actions, and delete.
		openEditModal(series);
		// Close the bottom sheet WITHOUT unlocking scroll -- the settings
		// modal reuses the same lock and closeEditSeriesModal() (see its
		// close/cancel/save handlers) restores it properly when done.
		{
			const bottomSheet = document.getElementById('bottom-sheet');
			const overlay = document.getElementById('bottom-sheet-overlay');
			bottomSheet?.classList.remove('active');
			overlay?.classList.remove('active');
			if (bottomSheet) bottomSheet.style.transform = '';
			mobileState.bottomSheetOpen = false;
		}
		break;

		case 'go-to-source':		// CHANGED: Use pre-fetched URL
		const sourceUrl = mobileState.primarySourceUrl || series.source_url;
		if (isSafeUrl(sourceUrl)) window.open(sourceUrl, '_blank');
		break;

		case 'mark-read':
		await markSeriesFullyRead(series);
		break;

		case 'copy-name':
		const option = e.target.closest('.sheet-settings-option');
		const originalHTML = option.innerHTML;

		// CHANGED: Try multiple copy methods with fallback
		let copySuccess = false;

		// Method 1: Modern Clipboard API
		if (navigator.clipboard && navigator.clipboard.writeText) {
		try {
			await navigator.clipboard.writeText(series.title);
			copySuccess = true;
		} catch (err) {
			console.log('Clipboard API failed, trying fallback:', err);
		}
		}

		// Method 2: Fallback for older browsers/mobile
		if (!copySuccess) {
		try {
			const textArea = document.createElement('textarea');
			textArea.value = series.title;
			textArea.style.position = 'fixed';
			textArea.style.left = '-999999px';
			textArea.style.top = '-999999px';
			document.body.appendChild(textArea);
			textArea.focus();
			textArea.select();
			
			const successful = document.execCommand('copy');
			document.body.removeChild(textArea);
			
			if (successful) {
			copySuccess = true;
			}
		} catch (err) {
			console.error('Fallback copy failed:', err);
		}
		}

		if (copySuccess) {
		option.innerHTML = `
		<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
			<path d="M20 6L9 17l-5-5"/>
		</svg>
		Copied!
		`;

		setTimeout(() => {
			option.innerHTML = originalHTML;
		}, 1500);
		} else {
		showNotification('Failed to copy to clipboard', 'error');
		}

		// ADDED: Prevent menu from closing by stopping event propagation
		e.stopPropagation();
		return; // ADDED: Exit early without closing menu
		break;
		
		case 'delete':
		if (await confirmDeleteSeries(series.title)) {
			try {
			const res = await fetch(`/api/series/${series.id}`, {
				method: 'DELETE'
			});
			
			if (res.ok) {
				// ADDED: Show notification
				showNotification(`${series.title} deleted`, 'delete');
				
				closeBottomSheet();
				loadPage();
			if (typeof loadGenres === 'function') {
					loadGenres();
				}
			} else {
				showNotification('Failed to delete series', 'error'); // CHANGED
			}
			} catch (err) {
			console.error('Delete error:', err);
			showNotification('Error: ' + err.message, 'error'); 
			}
		}
		break;
	}
	});

  // Add swipe-down gesture with velocity detection
  let touchStartY = 0;
  let touchStartTime = 0;
  let lastTouchY = 0;
  let lastTouchTime = 0;
  let currentTranslateY = 0;
  let isDragging = false;
  const sheet = document.getElementById('bottom-sheet');
  
  sheet?.addEventListener('touchstart', (e) => {
    // Don't drag if touching a button
    if (e.target.closest('button')) {
      return;
    }
    
    // Allow dragging from anywhere in the sheet
    touchStartY = e.touches[0].clientY;
    touchStartTime = Date.now();
    lastTouchY = touchStartY;
    lastTouchTime = touchStartTime;
    currentTranslateY = 0;
    isDragging = true;
    sheet.style.transition = 'none'; // Disable transition during drag
  }, { passive: true });

  sheet?.addEventListener('touchmove', (e) => {
    if (!isDragging) return;
    
    const touchY = e.touches[0].clientY;
    const now = Date.now();
    const diff = touchY - touchStartY;
    
    // Track for velocity calculation
    lastTouchY = touchY;
    lastTouchTime = now;
    
    // Only allow downward movement
    if (diff > 0) {
      currentTranslateY = diff;
      sheet.style.transform = `translateY(${diff}px)`;
      
      // Add resistance effect when pulling far
      if (diff > 200) {
        const resistance = 200 + (diff - 200) * 0.3;
        sheet.style.transform = `translateY(${resistance}px)`;
      }
    }
  }, { passive: true });

  sheet?.addEventListener('touchend', (e) => {
    if (!isDragging) return;
    
    isDragging = false;
    sheet.style.transition = ''; // Re-enable transition
    
    // Calculate velocity (pixels per millisecond)
    const timeDiff = Date.now() - lastTouchTime;
    const distance = lastTouchY - touchStartY;
    const velocity = timeDiff > 0 ? distance / timeDiff : 0;
    
    // Close if:
    // 1. Dragged more than 100px, OR
    // 2. Fast swipe down (velocity > 0.5 px/ms) with at least 30px movement
    const shouldClose = currentTranslateY > 100 || (velocity > 0.5 && distance > 30);
    
    if (shouldClose) {
      closeBottomSheet();
    } else {
      // Snap back to original position
      sheet.style.transform = '';
    }
    
    currentTranslateY = 0;
  }, { passive: true });
  
  sheet?.addEventListener('touchcancel', (e) => {
    if (!isDragging) return;
    
    isDragging = false;
    sheet.style.transition = '';
    sheet.style.transform = '';
    currentTranslateY = 0;
  }, { passive: true });

}

function openBottomSheet(series) {
  mobileState.bottomSheetOpen = true;
  mobileState.currentSeries = series;
  mobileState.pendingChapter = series.current_chapter;
  // The sheet's Edit opens Series Settings - start loading it now, so it's
  // there by then (desktop does this on hover).
  prefetchSeriesSettings(series.id);

  // ADDED: Fetch and store primary source URL. Cleared first, so "Go to
  // Source" can never use the previously opened series' link while this
  // loads (it falls back to this series' own source_url meanwhile).
  mobileState.primarySourceUrl = null;
  fetch(`/api/series/${series.id}/sources`)
    .then(res => res.json())
    .then(data => {
      if (mobileState.currentSeries?.id !== series.id) return;
      const primarySource = (data.sources || []).find(s => s.is_primary);
      mobileState.primarySourceUrl = primarySource ? primarySource.source_url : series.source_url;
    })
    .catch(err => {
      console.error('Failed to get sources:', err);
      if (mobileState.currentSeries?.id === series.id) mobileState.primarySourceUrl = series.source_url;
    });

  // ADDED: Lock scrolling - MORE AGGRESSIVE (same as bulk edit menu)
  if (!mobileState.scrollY) { // CHANGED: Only save if not already saved
    mobileState.scrollY = window.scrollY;
  }
  document.body.style.overflow = 'hidden';
  document.body.style.position = 'fixed';
  document.body.style.width = '100%';
  document.body.style.top = `-${mobileState.scrollY}px`;
  document.getElementById('sheet-title').textContent = series.title;

  document.getElementById('sheet-current-chapter').textContent = 
  series.current_chapter === -1 ? 'Not started' : `Ch.${series.current_chapter}`;

  // ADDED: Set latest chapter
  document.getElementById('sheet-latest-chapter').textContent = 
  series.latest_chapter ? `Ch.${series.latest_chapter}` : 'Ch.?';
  
	// CHANGED: Format time as "X time ago" with proper pluralization
	const timeAgo = formatTimeAgo(series.latest_release);
	document.getElementById('sheet-updated').textContent = `Updated: ${timeAgo}`;

	// FIXED: Calculate behind count with proper rounding for floating-point precision
	const behindElement = document.getElementById('sheet-behind');
	let behindCount = 0;

	if (series.current_chapter === -1) {
	behindCount = series.latest_chapter || 0;
	} else {
	// Round to 1 decimal place to fix floating-point errors
	const rawDiff = (series.latest_chapter || 0) - series.current_chapter;
	behindCount = Math.round(rawDiff * 10) / 10;
	}

	if (behindCount === 0 && series.current_chapter !== -1) {
	// Show green "Up to date" with checkmark
	behindElement.innerHTML = `
		<svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:middle;margin-right:4px;">
		<path d="M20 6 9 17l-5-5"/>
		</svg>
		<span style="color:#4ade80;font-weight:500;">Up to date</span>
	`;
	} else {
	// Format the number nicely (remove .0 if it's a whole number)
	const displayCount = behindCount % 1 === 0 ? Math.floor(behindCount) : behindCount;
	const chapterWord = behindCount === 1 ? 'chapter' : 'chapters';
	behindElement.textContent = `${displayCount} ${chapterWord} behind`;
	}


  const progress = series.current_chapter === -1 ? 0 : (series.current_chapter / series.latest_chapter) * 100;
  const progressFill = document.getElementById('sheet-progress-fill');
  progressFill.style.width = `${Math.min(progress, 100)}%`;

  // ADDED: Change color to green when caught up
  if (series.unread_count === 0 && series.current_chapter !== -1) {
    progressFill.style.background = '#4ade80';
  } else {
    progressFill.style.background = '#3b82f6';
  }

  // FIXED: Calculate nextChapter BEFORE passing to setupBottomSheetButtons
  const nextChapter = searchChapterAfter(series.current_chapter);
  document.getElementById('sheet-search-chapter').textContent = nextChapter;

  // FIXED: Now pass the calculated nextChapter value
  setupBottomSheetButtons(series, nextChapter);

  document.getElementById('bottom-sheet-overlay')?.classList.add('active');
  document.getElementById('bottom-sheet')?.classList.add('active');
  document.body.style.overflow = 'hidden';
}

// The chapters the dashboard already loaded with this series' card - the
// sheet used to fetch them again (twice), so its Continue button kept the
// previous series' text ("All caught up"...) until they landed. Only a card
// without them (refreshed on its own) still fetches.
function sheetChapters(series) {
	if (Array.isArray(series.chapters)) return Promise.resolve(series.chapters);
	return fetch(`/api/series/${series.id}/chapters`).then(r => r.json());
}

function setupBottomSheetButtons(series, nextChapter) {
  // Search button - opens Google search for next chapter
	const searchBtn = document.getElementById('sheet-search-btn');
	if (searchBtn) {
	// Remove old listeners by cloning
	const newSearchBtn = searchBtn.cloneNode(true);
	searchBtn.parentNode.replaceChild(newSearchBtn, searchBtn);
	
	// Always show search button with appropriate chapter number
	newSearchBtn.style.display = 'flex';
	const searchChapterSpan = newSearchBtn.querySelector('#sheet-search-chapter');
	if (searchChapterSpan) {
		searchChapterSpan.textContent = nextChapter || 1;
	}
	
	newSearchBtn.addEventListener('click', () => {
		const chapterNum = searchChapterSpan ? searchChapterSpan.textContent : (nextChapter || 1);
		const query = encodeURIComponent(`${series.title} chapter ${chapterNum}`);
		window.open(`https://www.google.com/search?q=${query}`, '_blank');
	});
	}

  // Continue button - opens next chapter URL or first chapter if not started
  const continueBtn = document.getElementById('sheet-continue-btn');
  if (continueBtn) {
    // Remove old listeners by cloning
    const newContinueBtn = continueBtn.cloneNode(true);
    continueBtn.parentNode.replaceChild(newContinueBtn, continueBtn);
    
    // Nothing from the previous series while a fetched list loads
    if (!Array.isArray(series.chapters)) {
      newContinueBtn.textContent = 'Loading…';
      newContinueBtn.disabled = true;
    }
    sheetChapters(series)
      .then(chapters => {
        if (mobileState.currentSeries?.id !== series.id) return;
        if (chapters.length === 0) {
          newContinueBtn.textContent = 'No chapters';
          newContinueBtn.disabled = true;
          return;
        }

        // Sort chapters (reuse existing logic)
        const hasAnyNullVolume = chapters.some(ch => ch.volume == null || ch.volume === '');
        const useVolume = !hasAnyNullVolume;
        const comparator = useVolume ? compareChapters : (a, b) => a.chapter_number - b.chapter_number;
        const sorted = [...chapters].sort(comparator);

        let targetChapter = null;

        if (series.current_chapter === -1) {
          // Not started - go to first chapter
          targetChapter = sorted[0];
          newContinueBtn.textContent = `Continue to Ch.${targetChapter.chapter_number}`;
        } else {
          // Find current chapter index
          const currentIndex = sorted.findIndex(ch => ch.chapter_number === series.current_chapter);
          
          if (currentIndex >= 0 && currentIndex < sorted.length - 1) {
            // Go to next chapter
            targetChapter = sorted[currentIndex + 1];
            newContinueBtn.textContent = `Continue to Ch.${targetChapter.chapter_number}`;
          } else {
            // Already caught up
            newContinueBtn.textContent = 'All caught up';
            newContinueBtn.disabled = true;
          }
        }

        if (targetChapter) {
          newContinueBtn.disabled = false;
          newContinueBtn.addEventListener('click', () => {
            if (isSafeUrl(targetChapter.chapter_url)) window.open(targetChapter.chapter_url, '_blank');
          });
        }
      })
      .catch(err => {
        console.error('Failed to load chapters:', err);
        newContinueBtn.textContent = 'Error loading';
        newContinueBtn.disabled = true;
      });
  }

// Hold-to-repeat variables
let holdInterval = null;
let holdTimeout = null;

function startHoldRepeat(callback, initialDelay = 300, repeatInterval = 50) {
  // Clear any existing intervals
  if (holdInterval) clearInterval(holdInterval);
  if (holdTimeout) clearTimeout(holdTimeout);
  
  // Execute immediately on first press
  callback();
  
  // Wait for initial delay, then start repeating
  holdTimeout = setTimeout(() => {
    holdInterval = setInterval(callback, repeatInterval);
  }, initialDelay);
}

function stopHoldRepeat() {
  if (holdInterval) {
    clearInterval(holdInterval);
    holdInterval = null;
  }
  if (holdTimeout) {
    clearTimeout(holdTimeout);
    holdTimeout = null;
  }
}

	// Fetch and store chapters for navigation
	let sortedChapters = [];
	let currentChapterIndex = -1;
	let currentChapterOriginalIndex = -1;
	// See the desktop card's identical pendingChapterNumber/pendingHasExactMatch:
	// tracks the literal manually-set chapter number so it can still be shown
	// even when no tracked chapter matches it exactly.
	let currentChapterNumber = null;
	let currentChapterHasExactMatch = false;

	sheetChapters(series)
	.then(chapters => {
		if (mobileState.currentSeries?.id !== series.id) return;
		// Sort chapters using same logic as desktop
		const hasAnyNullVolume = chapters.some(ch => ch.volume == null || ch.volume === '');
		const useVolume = !hasAnyNullVolume;
		const comparator = useVolume ? compareChapters : (a, b) => a.chapter_number - b.chapter_number;
		sortedChapters = [...chapters].sort(comparator);

		// Find current chapter index
		if (mobileState.pendingChapter === -1) {
		currentChapterIndex = -1;
		} else {
		currentChapterNumber = mobileState.pendingChapter;
		const matches = sortedChapters
			.map((ch, idx) => ({ ch, idx }))
			.filter(item => item.ch.chapter_number === mobileState.pendingChapter);

		if (matches.length === 0) {
			// See the desktop card's identical fallback: fall back to the
			// highest tracked chapter at or below the manually-set target so
			// this reads as "caught up" instead of "not started".
			let fallbackIdx = -1;
			let fallbackChapterNum = -Infinity;
			sortedChapters.forEach((ch, idx) => {
				if (ch.chapter_number <= mobileState.pendingChapter && ch.chapter_number >= fallbackChapterNum) {
					fallbackChapterNum = ch.chapter_number;
					fallbackIdx = idx;
				}
			});
			currentChapterIndex = fallbackIdx;
		} else if (matches.length === 1) {
			currentChapterIndex = matches[0].idx;
			currentChapterHasExactMatch = true;
		} else {
			currentChapterHasExactMatch = true;
			// Multiple matches - pick highest volume if using volumes
			if (useVolume) {
			const best = matches.reduce((a, b) => {
				const volA = a.ch.volume ? parseFloat(a.ch.volume) || 0 : 0;
				const volB = b.ch.volume ? parseFloat(b.ch.volume) || 0 : 0;
				return volB > volA ? b : a;
			});
			currentChapterIndex = best.idx;
			} else {
			currentChapterIndex = matches[0].idx;
			}
		}
		}
		currentChapterOriginalIndex = currentChapterIndex;

		// Update chapter display format
		updateChapterDisplay();
	})
	.catch(err => {
		console.error('Failed to load chapters:', err);
	});

	function updateChapterDisplay() {
	const currentChapterEl = document.getElementById('sheet-current-chapter');
	const showingManualFallback = currentChapterNumber != null
		&& !currentChapterHasExactMatch
		&& currentChapterIndex === currentChapterOriginalIndex;
	if (showingManualFallback) {
		currentChapterEl.textContent = `Ch.${currentChapterNumber}`;
	} else if (currentChapterIndex === -1 || sortedChapters.length === 0) {
		currentChapterEl.textContent = 'Not started';
	} else {
		const ch = sortedChapters[currentChapterIndex];
		if (ch.is_oneshot) {
		currentChapterEl.textContent = 'Oneshot';
		} else if (ch.volume) {
		currentChapterEl.textContent = `Vol.${ch.volume} Ch.${ch.chapter_number}`;
		} else {
		currentChapterEl.textContent = `Ch.${ch.chapter_number}`;
		}
	}

	// ADDED: Update Search and Continue buttons
	updateSheetButtons();
	}

	function updateSheetButtons() {
	const searchBtn = document.getElementById('sheet-search-btn');
	const continueBtn = document.getElementById('sheet-continue-btn');
	const searchChapterSpan = document.getElementById('sheet-search-chapter');
	
	// Search always targets the whole chapter after what's shown as current
	// (see searchChapterAfter), independent of which chapter Continue opens.
	const showingManualFallback = currentChapterNumber != null
		&& !currentChapterHasExactMatch
		&& currentChapterIndex === currentChapterOriginalIndex;
	let shownCurrent = -1;
	if (showingManualFallback) shownCurrent = currentChapterNumber;
	else if (currentChapterIndex !== -1 && sortedChapters[currentChapterIndex]) shownCurrent = sortedChapters[currentChapterIndex].chapter_number;
	if (searchBtn && searchChapterSpan) {
		searchBtn.style.display = 'flex';
		searchChapterSpan.textContent = searchChapterAfter(shownCurrent);
	}

	// Determine next chapter to read
	let nextChapterNumber = null;
	let nextChapterUrl = null;

	if (sortedChapters.length === 0) {
		// No chapters available
		if (continueBtn) {
		continueBtn.textContent = 'No chapters';
		continueBtn.disabled = true;
		}
		return;
	}
	
	if (currentChapterIndex === -1) {
		// Not started - next is first chapter
		nextChapterNumber = sortedChapters[0].chapter_number;
		nextChapterUrl = sortedChapters[0].chapter_url;
	} else if (currentChapterIndex < sortedChapters.length - 1) {
		// Next chapter exists
		nextChapterNumber = sortedChapters[currentChapterIndex + 1].chapter_number;
		nextChapterUrl = sortedChapters[currentChapterIndex + 1].chapter_url;
	} else {
		// Already at last chapter
		if (continueBtn) {
		continueBtn.textContent = 'All caught up';
		continueBtn.disabled = true;
		}
		return;
	}

	// Update Continue button
	if (continueBtn) {
		continueBtn.textContent = `Continue to Ch.${nextChapterNumber}`;
		continueBtn.disabled = false;
		
		// Update click handler
		const newContinueBtn = continueBtn.cloneNode(true);
		continueBtn.parentNode.replaceChild(newContinueBtn, continueBtn);
		
		newContinueBtn.addEventListener('click', () => {
		if (isSafeUrl(nextChapterUrl)) window.open(nextChapterUrl, '_blank');
		});
	}
	}

	// Chapter - button - decrement (NO SAVE, with hold-to-repeat)
	const minusBtn = document.getElementById('sheet-chapter-minus');
	if (minusBtn) {
	const newMinusBtn = minusBtn.cloneNode(true);
	minusBtn.parentNode.replaceChild(newMinusBtn, minusBtn);
	
	const decrementChapter = () => {
		if (currentChapterIndex === -1) {
		stopHoldRepeat();
		return; // Already at "Not started"
		}
		
		if (currentChapterIndex === 0) {
		// Go to "Not started"
		currentChapterIndex = -1;
		mobileState.pendingChapter = -1;
		} else {
		// Go to previous chapter in list
		currentChapterIndex--;
		mobileState.pendingChapter = sortedChapters[currentChapterIndex].chapter_number;
		}
		
		updateChapterDisplay();
		updateSheetProgress(series);
	};
	
	// Mouse events
	newMinusBtn.addEventListener('mousedown', (e) => {
		e.preventDefault();
		startHoldRepeat(decrementChapter);
	});
	newMinusBtn.addEventListener('mouseup', stopHoldRepeat);
	newMinusBtn.addEventListener('mouseleave', stopHoldRepeat);
	
	// Touch events
	newMinusBtn.addEventListener('touchstart', (e) => {
		e.preventDefault();
		startHoldRepeat(decrementChapter);
	});
	newMinusBtn.addEventListener('touchend', stopHoldRepeat);
	newMinusBtn.addEventListener('touchcancel', stopHoldRepeat);
	}

	// Chapter + button - increment (NO SAVE, with hold-to-repeat)
	const plusBtn = document.getElementById('sheet-chapter-plus');
	if (plusBtn) {
	const newPlusBtn = plusBtn.cloneNode(true);
	plusBtn.parentNode.replaceChild(newPlusBtn, plusBtn);
	
	const incrementChapter = () => {
		if (sortedChapters.length === 0) {
		stopHoldRepeat();
		return; // No chapters available
		}
		
		if (currentChapterIndex === -1) {
		// Go to first chapter
		currentChapterIndex = 0;
		mobileState.pendingChapter = sortedChapters[0].chapter_number;
		} else if (currentChapterIndex < sortedChapters.length - 1) {
		// Go to next chapter in list
		currentChapterIndex++;
		mobileState.pendingChapter = sortedChapters[currentChapterIndex].chapter_number;
		} else {
		// Already at last chapter
		stopHoldRepeat();
		return;
		}
		
		updateChapterDisplay();
		updateSheetProgress(series);
	};
	
	// Mouse events
	newPlusBtn.addEventListener('mousedown', (e) => {
		e.preventDefault();
		startHoldRepeat(incrementChapter);
	});
	newPlusBtn.addEventListener('mouseup', stopHoldRepeat);
	newPlusBtn.addEventListener('mouseleave', stopHoldRepeat);
	
	// Touch events
	newPlusBtn.addEventListener('touchstart', (e) => {
		e.preventDefault();
		startHoldRepeat(incrementChapter);
	});
	newPlusBtn.addEventListener('touchend', stopHoldRepeat);
	newPlusBtn.addEventListener('touchcancel', stopHoldRepeat);
	}

}

function updateSheetProgress(series) {
  const progress = mobileState.pendingChapter === -1 ? 0 : (mobileState.pendingChapter / series.latest_chapter) * 100;
  const progressFill = document.getElementById('sheet-progress-fill');
  progressFill.style.width = `${Math.min(progress, 100)}%`;

  // FIXED: Calculate unread using subtraction but round to fix floating-point precision
  let unreadCount = 0;
  if (mobileState.pendingChapter === -1) {
    // Not started - use latest chapter as count
    unreadCount = series.latest_chapter || 0;
  } else {
    // Calculate difference and round to 1 decimal place to fix floating-point errors
    const rawDiff = series.latest_chapter - mobileState.pendingChapter;
    unreadCount = Math.round(rawDiff * 10) / 10;
  }
  
  // Change color to green when caught up
  if (unreadCount === 0 && mobileState.pendingChapter !== -1) {
    progressFill.style.background = '#4ade80';
  } else {
    progressFill.style.background = '#3b82f6';
  }
  
  // Update "behind" text
  const behindElement = document.getElementById('sheet-behind');
  if (unreadCount === 0 && mobileState.pendingChapter !== -1) {
    behindElement.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="#4ade80" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" style="display:inline-block;vertical-align:middle;margin-right:4px;">
        <path d="M20 6 9 17l-5-5"/>
      </svg>
      <span style="color:#4ade80;font-weight:500;">Up to date</span>
    `;
  } else {
    // Format the number nicely (remove .0 if it's a whole number)
    const displayCount = unreadCount % 1 === 0 ? Math.floor(unreadCount) : unreadCount;
    const chapterWord = unreadCount === 1 ? 'chapter' : 'chapters';
    behindElement.textContent = `${displayCount} ${chapterWord} behind`;
  }
}

async function closeBottomSheet(keepScrollLocked = false) {
  // ADDED: Save pending chapter changes before closing
  if (mobileState.currentSeries && mobileState.pendingChapter !== null &&
      mobileState.pendingChapter !== mobileState.currentSeries.current_chapter) {
    try {
		const res = await saveChapter(mobileState.currentSeries.id, mobileState.pendingChapter, mobileState.currentSeries.current_chapter);
		if (!res.ok) {
			showNotification('Failed to save chapter - check your connection and try again', 'error');
			return; // Don't close if save failed
		}
		refreshSeriesCardInPlace(mobileState.currentSeries.id); // Update just this card, same as desktop's btnAccept
    } catch (err) {
      console.error('Failed to save chapter:', err);
      showNotification('Failed to save chapter', 'error');
      return; // Don't close if save failed
    }
  }
  
  mobileState.bottomSheetOpen = false;
  mobileState.currentSeries = null;
  mobileState.pendingChapter = null;

  const bottomSheet = document.getElementById('bottom-sheet');
  const overlay = document.getElementById('bottom-sheet-overlay');
  
  overlay?.classList.remove('active');
  bottomSheet?.classList.remove('active');
  if (bottomSheet) bottomSheet.style.transform = '';
  
  // FIXED: Only unlock scrolling if not keeping it locked
  if (!keepScrollLocked) {
    const savedScrollY = mobileState.scrollY || 0;
    
    // Clear the saved scroll position
    mobileState.scrollY = 0;
    
    // Unlock body styles
    document.body.style.overflow = '';
    document.body.style.position = '';
    document.body.style.width = '';
    document.body.style.top = '';
    
    // Force reflow to ensure styles are applied
    document.body.offsetHeight;
    
    // Restore scroll position
    window.scrollTo(0, savedScrollY);
  }
}

// ================================
// MOBILE EDIT MODAL
// ================================
let mobilePendingSourceChanges = {
  hasChanges: false,
  primarySourceId: null,
  originalPrimaryId: null
};

async function openMobileEditModal(series) {
  // ADDED: Store series in mobileState for notifications
  mobileState.currentSeries = series;
  
  const modal = document.getElementById('mobile-edit-modal');
  document.getElementById('mobile-edit-series-id').value = series.id;
  document.getElementById('mobile-edit-status').value = series.status || 'plan_to_read';
  
  // Load sources
  await loadMobileSeriesSources(series.id);
  
  // Load chapters
  fetch(`/api/series/${series.id}/chapters`)
    .then(r => r.json())
    .then(chapters => {
      const select = document.getElementById('mobile-edit-current-chapter');
      select.innerHTML = '<option value="-1">Not started</option>';
      
      const hasAnyNullVolume = chapters.some(ch => ch.volume == null || ch.volume === '');
      const useVolumeLabels = !hasAnyNullVolume;
      const comparator = useVolumeLabels ? compareChapters : (a, b) => a.chapter_number - b.chapter_number;
      const sortedChapters = [...chapters].sort(comparator);
      const numeric = sortedChapters.filter(ch => !ch.is_oneshot).reverse();
      const oneshots = sortedChapters.filter(ch => ch.is_oneshot);
      
      function formatLabel(ch) {
        if (ch.is_oneshot) {
          return oneshots.length === 1 ? "Oneshot" : `Oneshot ${oneshots.indexOf(ch) + 1}`;
        }
        if (useVolumeLabels && ch.volume) {
          return `Vol.${ch.volume} Ch.${ch.chapter_number}`;
        }
        return `Ch.${ch.chapter_number}`;
      }
      
      numeric.forEach(ch => {
        const opt = document.createElement('option');
        opt.value = ch.chapter_number;
        opt.textContent = formatLabel(ch);
        if (ch.chapter_number === parseFloat(series.current_chapter)) {
          opt.selected = true;
        }
        select.appendChild(opt);
      });
      
      oneshots.forEach(ch => {
        const opt = document.createElement('option');
        opt.value = ch.chapter_number;
        opt.textContent = formatLabel(ch);
        if (ch.chapter_number === parseFloat(series.current_chapter)) {
          opt.selected = true;
        }
        select.appendChild(opt);
      });
    })
    .catch(err => console.error('Chapter load error:', err));
  
  // FIXED: Lock scrolling - SAME AS BOTTOM SHEET
  mobileState.scrollY = window.scrollY;
  document.body.style.overflow = 'hidden';
  document.body.style.position = 'fixed';
  document.body.style.width = '100%';
  document.body.style.top = `-${mobileState.scrollY}px`;
  
  modal.classList.remove('hidden');
  
  // Scroll modal to top
  const modalContent = modal.querySelector('.modal-content');
  if (modalContent) {
    modalContent.scrollTop = 0;
  }
}

async function loadMobileSeriesSources(seriesId) {
  try {
    const res = await fetch(`/api/series/${seriesId}/sources`);
    if (!res.ok) throw new Error('Failed to load sources');
    
    const data = await res.json();
    const container = document.getElementById('mobile-sources-list');
    
    if (data.sources.length === 0) {
      container.innerHTML = '<p class="loading-text">No sources found.</p>';
      return;
    }
    
    const primarySource = data.sources.find(s => s.is_primary);
    mobilePendingSourceChanges.originalPrimaryId = primarySource ? primarySource.id : null;
    mobilePendingSourceChanges.primarySourceId = mobilePendingSourceChanges.originalPrimaryId;
    mobilePendingSourceChanges.hasChanges = false;
    
    renderMobileSources(data.sources);
    initializeMobileDragAndDrop();
  } catch (err) {
    console.error('Failed to load sources:', err);
    document.getElementById('mobile-sources-list').innerHTML = '<p class="loading-text">Error loading sources.</p>';
  }
}

function renderMobileSources(sources) {
  const container = document.getElementById('mobile-sources-list');
  
  const sortedSources = [...sources].sort((a, b) => {
    if (a.id === mobilePendingSourceChanges.primarySourceId) return -1;
    if (b.id === mobilePendingSourceChanges.primarySourceId) return 1;
    return 0;
  });
    
  container.innerHTML = sortedSources.map(source => {    
	// FIXED: Always use source.source_type directly (don't read from DOM)
	const sourceTypeLabel = {
      'mangadex': 'MangaDex',
      'kagane': 'Kagane',
      'atsu': 'Atsumaru',
      'asura': 'AsuraScans',
      'hive': 'HiveToons',
      'flame': 'Flame Comics',
      'thunder': 'Thunderscans',
      'comix': 'Comix',
      'unknown': 'Unknown'
    }[source.source_type.toLowerCase()] || source.source_type;

    const isPrimary = source.id === mobilePendingSourceChanges.primarySourceId;
    
    return `
      <div class="source-item ${isPrimary ? 'primary' : ''}" data-source-id="${source.id}" data-source-type="${escapeHtml(source.source_type)}" draggable="true">
        <div class="source-drag-handle">
          <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="currentColor">
            <circle cx="9" cy="5" r="1.5"/>
            <circle cx="9" cy="12" r="1.5"/>
            <circle cx="9" cy="19" r="1.5"/>
            <circle cx="15" cy="5" r="1.5"/>
            <circle cx="15" cy="12" r="1.5"/>
            <circle cx="15" cy="19" r="1.5"/>
          </svg>
        </div>
        <div class="source-info">
          <div class="source-type">
            ${escapeHtml(sourceTypeLabel)}
            ${isPrimary ? '<span class="primary-badge">PRIMARY</span>' : ''}
          </div>
          <div class="source-url">${escapeHtml(source.source_url)}</div>
        </div>
        <div class="source-actions">
          <button class="btn-icon" data-action="open" data-url="${escapeHtml(source.source_url)}" title="Open Source">
            <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
              <path d="M15 3h6v6M10 14L21 3M18 13v6a2 2 0 01-2 2H5a2 2 0 01-2-2V8a2 2 0 012-2h6"/>
            </svg>
          </button>
          ${!isPrimary && sortedSources.length > 1 ? `
            <button class="btn-icon danger" onclick="removeMobileSource(${document.getElementById('mobile-edit-series-id').value}, ${source.id})" title="Remove Source">
              <svg xmlns="http://www.w3.org/2000/svg" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
                <path d="M3 6h18M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"/>
              </svg>
            </button>
          ` : ''}
        </div>
      </div>
    `;
  }).join('');

  container.querySelectorAll('[data-action="open"]').forEach(btn => {
    btn.addEventListener('click', () => {
      if (isSafeUrl(btn.dataset.url)) window.open(btn.dataset.url, '_blank');
    });
  });
}

function initializeMobileDragAndDrop() {
  const container = document.getElementById('mobile-sources-list');
  if (!container) return;
  
  let draggedElement = null;
  
  // ADDED: Touch support for mobile drag-and-drop
  let touchStartY = 0;
  let touchCurrentY = 0;
  let isDragging = false;
  let draggedTouchElement = null;
  
  container.addEventListener('touchstart', (e) => {
    const sourceItem = e.target.closest('.source-item');
    if (!sourceItem) return;
    
    // Don't drag if touching a button
    if (e.target.closest('button')) return;
    
    draggedTouchElement = sourceItem;
    touchStartY = e.touches[0].clientY;
    isDragging = true;
    
    sourceItem.classList.add('dragging');
  }, { passive: true });
  
  container.addEventListener('touchmove', (e) => {
    if (!isDragging || !draggedTouchElement) return;
    
    touchCurrentY = e.touches[0].clientY;
    const afterElement = getDragAfterElement(container, touchCurrentY);
    
    if (afterElement == null) {
      container.appendChild(draggedTouchElement);
    } else {
      container.insertBefore(draggedTouchElement, afterElement);
    }
  }, { passive: true });
  
  container.addEventListener('touchend', (e) => {
    if (!isDragging || !draggedTouchElement) return;
    
    draggedTouchElement.classList.remove('dragging');
    isDragging = false;
    
    // Update primary source after drag
    const sourceItems = container.querySelectorAll('.source-item:not(.sources-help-text)');
    if (sourceItems.length > 0) {
      const newPrimaryId = parseInt(sourceItems[0].dataset.sourceId);
      
      if (newPrimaryId !== mobilePendingSourceChanges.primarySourceId) {
        mobilePendingSourceChanges.primarySourceId = newPrimaryId;
        mobilePendingSourceChanges.hasChanges = true;
        
        const currentSources = Array.from(sourceItems).map(item => ({
          id: parseInt(item.dataset.sourceId),
          source_type: item.dataset.sourceType, // CHANGED: Read from data attribute
          source_url: item.querySelector('.source-url').textContent,
          is_primary: parseInt(item.dataset.sourceId) === newPrimaryId
        }));
        
        renderMobileSources(currentSources);
        initializeMobileDragAndDrop();
      }
    }
    
    draggedTouchElement = null;
  }, { passive: true });
  
  container.addEventListener('touchcancel', () => {
    if (draggedTouchElement) {
      draggedTouchElement.classList.remove('dragging');
    }
    isDragging = false;
    draggedTouchElement = null;
  }, { passive: true });
  
  // Mouse drag events (for desktop testing)
  container.addEventListener('dragstart', (e) => {
    if (e.target.classList.contains('source-item')) {
      draggedElement = e.target;
      e.target.classList.add('dragging');
    }
  });
  
  container.addEventListener('dragend', (e) => {
    if (e.target.classList.contains('source-item')) {
      e.target.classList.remove('dragging');
      draggedElement = null;
    }
  });
  
  container.addEventListener('dragover', (e) => {
    e.preventDefault();
    const afterElement = getDragAfterElement(container, e.clientY);
    const dragging = document.querySelector('.dragging');
    
    if (afterElement == null) {
      container.appendChild(dragging);
    } else {
      container.insertBefore(dragging, afterElement);
    }
  });
  
  container.addEventListener('drop', (e) => {
    e.preventDefault();
    
    const sourceItems = container.querySelectorAll('.source-item:not(.sources-help-text)');
    if (sourceItems.length > 0) {
      const newPrimaryId = parseInt(sourceItems[0].dataset.sourceId);
      
      if (newPrimaryId !== mobilePendingSourceChanges.primarySourceId) {
        mobilePendingSourceChanges.primarySourceId = newPrimaryId;
        mobilePendingSourceChanges.hasChanges = true;
        
        const currentSources = Array.from(sourceItems).map(item => ({
          id: parseInt(item.dataset.sourceId),
          source_type: item.dataset.sourceType, // CHANGED: Read from data attribute
          source_url: item.querySelector('.source-url').textContent,
          is_primary: parseInt(item.dataset.sourceId) === newPrimaryId
        }));
        
        renderMobileSources(currentSources);
        initializeMobileDragAndDrop();
      }
    }
  });
}

async function removeMobileSource(seriesId, sourceId) {
  if (!(await confirmRemoveSource())) {
    return;
  }
  
  try {
    const res = await fetch(`/api/series/${seriesId}/sources/${sourceId}`, {
      method: 'DELETE'
    });
    
    if (res.ok) {
      // Get series title - use same approach as saveMobileEditModal
      let series = null;
      
      // Try mobileState.currentSeries first
      if (mobileState.currentSeries && mobileState.currentSeries.id == seriesId) {
        series = mobileState.currentSeries;
      }
      
      // Fallback: Fetch from API to get accurate series data
      if (!series) {
        const tempRes = await fetch(`/api/series?page=1&per_page=9999`);
        const tempData = await tempRes.json();
        series = tempData.items.find(s => s.id == seriesId);
      }
      
      const seriesTitle = series?.title || 'Series';
      showNotification(`Source removed from ${seriesTitle}`, 'source_removed');
      
      await loadMobileSeriesSources(seriesId);
    } else {
      const data = await res.json();
      showNotification('Failed to remove source: ' + (data.error || 'Unknown error'), 'error'); // CHANGED

    }
  } catch (err) {
    console.error('Failed to remove source:', err);
    showNotification('Error: ' + err.message, 'error');
  }
}

function showMobileAddSourceForm() {
  document.getElementById('mobile-add-source-form').classList.remove('hidden');
  document.getElementById('mobile-new-source-url').focus();
}

function hideMobileAddSourceForm() {
  document.getElementById('mobile-add-source-form').classList.add('hidden');
  document.getElementById('mobile-new-source-url').value = '';
}

async function addMobileNewSource() {
  const url = document.getElementById('mobile-new-source-url').value.trim();
  const seriesId = document.getElementById('mobile-edit-series-id').value;
  
  if (!url) {
    showNotification('Please enter a source URL', 'error');
    return;
  }
  
  if (!url.startsWith('https://mangadex.org/') && !/^https:\/\/kagane\.[a-z]{2,10}\//.test(url) && !url.startsWith('https://atsu.moe/') && !url.startsWith('https://asurascans.com/comics/') && !url.startsWith('https://hivetoons.org/series/') && !url.startsWith('https://flamecomics.xyz/series/') && !url.startsWith('https://en-thunderscans.com/comics/') && !url.startsWith('https://comix.to/title/')) {
    showNotification('This source is not supported', 'error');
    return;
  }
  
  // Check if source already exists in the UI
  const existingSources = document.querySelectorAll('#mobile-sources-list .source-item');
  for (const sourceItem of existingSources) {
    const existingUrl = sourceItem.querySelector('.source-url')?.textContent?.trim();
    if (existingUrl === url) {
      showNotification('Source already exists', 'error');
      return;
    }
  }
  
  try {
    const res = await fetch(`/api/series/${seriesId}/sources`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ source_url: url })
    });
    
if (res.ok) {
      // Get series title - use same approach as saveMobileEditModal
      let series = null;
      
      // Try mobileState.currentSeries first
      if (mobileState.currentSeries && mobileState.currentSeries.id == seriesId) {
        series = mobileState.currentSeries;
      }
      
      // Fallback: Fetch from API to get accurate series data
      if (!series) {
        const tempRes = await fetch(`/api/series?page=1&per_page=9999`);
        const tempData = await tempRes.json();
        series = tempData.items.find(s => s.id == seriesId);
      }
      
      const seriesTitle = series?.title || 'Series';
      showNotification(`Source added to ${seriesTitle}`, 'source_added');
      
      hideMobileAddSourceForm();
      await loadMobileSeriesSources(seriesId);

    } else {
      const data = await res.json().catch(() => ({}));
      const errorMsg = data.error || 'Unknown error';
      
      if (res.status === 500) {
        showNotification('Failed to add source - please check if it already exists or try again', 'error');
      } else if (errorMsg.toLowerCase().includes('already exists') || errorMsg.toLowerCase().includes('duplicate')) {
        showNotification('Source already exists', 'error');
      } else {
        showNotification(errorMsg, 'error');
      }
    }
  } catch (err) {
    console.error('Failed to add source:', err);
    showNotification('Network error - please try again', 'error');
  }
}

// Mobile Edit Save/Cancel handlers
document.getElementById('mobile-btn-edit-save')?.addEventListener('click', async () => {
  const seriesId = document.getElementById('mobile-edit-series-id').value;
  if (!seriesId) {
    showNotification('No series selected', 'error');
    return;
  }
  
  const chapterSelect = document.getElementById('mobile-edit-current-chapter');
  let currentChapterValue = chapterSelect?.value;
  let currentChapterNum = -1;
  if (currentChapterValue !== "-1") {
    currentChapterNum = parseFloat(currentChapterValue);
    if (isNaN(currentChapterNum)) {
      showNotification('Invalid chapter selection', 'error');
      return;
    }
  }
  
  const updates = {
    status: document.getElementById('mobile-edit-status')?.value || 'plan_to_read',
    current_chapter: currentChapterNum
  };
  
  try {
    // FIXED: Fetch specific series by ID to get accurate current values
    // Don't use page list API as it may be filtered by status
    let series = null;
    
    // First try to get from mobileState if it has fresh data
    if (mobileState.currentSeries && mobileState.currentSeries.id == seriesId) {
      series = mobileState.currentSeries;
    }
    
    // Fallback: Fetch ALL series without status filter to find this one
    if (!series) {
      const tempRes = await fetch(`/api/series?page=1&per_page=9999&status=all`);
      const tempData = await tempRes.json();
      series = tempData.items.find(s => s.id == seriesId);
    }
    
    const seriesTitle = series?.title || 'Series';
    const originalStatus = series?.status;
    const originalChapter = series?.current_chapter;
    
    // ADDED: Save source changes first and show notification
    if (mobilePendingSourceChanges.hasChanges) {
      const res = await fetch(`/api/series/${seriesId}/sources/${mobilePendingSourceChanges.primarySourceId}/primary`, {
        method: 'POST'
      });
      
      if (res.ok) {
        showNotification(`Primary source changed for ${seriesTitle}`, 'edit');
        mobilePendingSourceChanges.hasChanges = false;
        mobilePendingSourceChanges.originalPrimaryId = mobilePendingSourceChanges.primarySourceId;
      }
    }
    
	const res = await fetch(`/api/series/${seriesId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates)
    });
    
	if (res.ok) {
		// ADDED: Show notifications ONLY for actual changes
		let hasChanges = false;
		
		// Check status change
		if (originalStatus !== undefined && updates.status !== originalStatus) {
			const statusMap = {
			'reading': 'Reading',
			'plan_to_read': 'Plan to Read',
			'on_hold': 'On Hold',
			'dropped': 'Dropped',
			'completed': 'Completed'
			};
			const statusText = statusMap[updates.status] || updates.status;
			showNotification(`${seriesTitle} marked as ${statusText}`, 'edit');
			hasChanges = true;
		}
		
		// Check chapter change
		if (originalChapter !== undefined && updates.current_chapter !== originalChapter) {
			const formatChapter = (ch) => ch === -1 ? 'Not started' : `Ch.${ch}`;
			const oldChapterText = formatChapter(originalChapter);
			const newChapterText = formatChapter(updates.current_chapter);
			showNotification(`${seriesTitle} updated from ${oldChapterText} to ${newChapterText}`, 'read');
			hasChanges = true;
		}
		
		// ADDED: Update mobileState.currentSeries with new values to prevent stale data
		if (mobileState.currentSeries && mobileState.currentSeries.id == seriesId) {
			mobileState.currentSeries.status = updates.status;
			mobileState.currentSeries.current_chapter = updates.current_chapter;
		}
		
		document.getElementById('mobile-edit-modal').classList.add('hidden');
		document.body.style.overflow = '';
		document.body.style.position = '';
		document.body.style.width = '';
		document.body.style.top = '';
		window.scrollTo(0, mobileState.scrollY || 0);
		loadPage();
	} else {
		const err = await res.json().catch(() => ({}));
		showNotification('Save failed: ' + (err.error || 'Unknown error'), 'error'); // CHANGED
	}
  } catch (e) {
    console.error('Save error:', e);
    showNotification('Network error: ' + e.message, 'error'); // CHANGED
  }
});

document.getElementById('mobile-btn-edit-cancel')?.addEventListener('click', async () => {
  if (mobilePendingSourceChanges.hasChanges) {
    if (!(await confirmDiscardChanges())) {
      return;
    }
  }
  document.getElementById('mobile-edit-modal').classList.add('hidden');
  // FIXED: Unlock scrolling - SAME AS BOTTOM SHEET
  document.body.style.overflow = '';
  document.body.style.position = '';
  document.body.style.width = '';
  document.body.style.top = '';
  window.scrollTo(0, mobileState.scrollY || 0);
});

document.getElementById('mobile-btn-reset-not-started')?.addEventListener('click', () => {
  const seriesId = document.getElementById('mobile-edit-series-id').value;
  if (seriesId && mobileState.currentSeries) {
    saveChapter(seriesId, -1, mobileState.currentSeries.current_chapter).then((res) => {
      if (!res.ok) {
        showNotification('Failed to save chapter - check your connection and try again', 'error');
        return;
      }
      document.getElementById('mobile-edit-modal').classList.add('hidden');
      // FIXED: Unlock scrolling - SAME AS BOTTOM SHEET
      document.body.style.overflow = '';
      document.body.style.position = '';
      document.body.style.width = '';
      document.body.style.top = '';
      window.scrollTo(0, mobileState.scrollY || 0);
      loadPage();
    }).catch(() => {
      showNotification('Failed to save chapter', 'error');
    });
  }
});

// Click outside to close Edit modal
document.getElementById('mobile-edit-modal')?.addEventListener('click', async (e) => {
  if (e.target.id === 'mobile-edit-modal' && mousedownStartedOnBackdrop(e)) {
    if (mobilePendingSourceChanges.hasChanges) {
      if (!(await confirmDiscardChanges())) {
        return;
      }
    }
    document.getElementById('mobile-edit-modal').classList.add('hidden');
    // FIXED: Unlock scrolling - SAME AS BOTTOM SHEET
    document.body.style.overflow = '';
    document.body.style.position = '';
    document.body.style.width = '';
    document.body.style.top = '';
    window.scrollTo(0, mobileState.scrollY || 0);
  }
});

// ================================
// MOBILE SETTINGS MODAL
// ================================
async function openMobileSettingsModal(series) {
  const modal = document.getElementById('mobile-settings-modal');
  document.getElementById('mobile-settings-series-id').value = series.id;
  document.getElementById('mobile-settings-title').value = series.title || '';
  document.getElementById('mobile-settings-cover-url').value = series.cover_url || '';
  
  // FIXED: Check if already locked (coming from bottom sheet)
  const isAlreadyLocked = document.body.style.overflow === 'hidden';
  
  if (!isAlreadyLocked) {
    // Save current scroll position if not already saved
    mobileState.scrollY = window.scrollY;
    
    // Lock scrolling - SIMPLE VERSION
    document.body.style.overflow = 'hidden';
    document.body.style.position = 'fixed';
    document.body.style.width = '100%';
    document.body.style.top = `-${mobileState.scrollY}px`;
  }
  // If already locked, keep existing scroll lock from bottom sheet
  
  modal.classList.remove('hidden');
  
  // Scroll modal to top
  const modalContent = modal.querySelector('.modal-content');
  if (modalContent) {
    modalContent.scrollTop = 0;
  }
}

// Mobile Settings Save/Cancel handlers
document.getElementById('mobile-btn-settings-save')?.addEventListener('click', async () => {
  const seriesId = document.getElementById('mobile-settings-series-id').value;
  if (!seriesId) {
    showNotification('No series selected', 'error');
    return;
  }
  
  const updates = {
    title: document.getElementById('mobile-settings-title')?.value || '',
    cover_url: document.getElementById('mobile-settings-cover-url')?.value || ''
  };
  
  try {
    // CHANGED: Fetch current series data to get accurate original values
    let series = null;
    
    if (state.allSeries) {
      series = state.allSeries.find(s => s.id == seriesId);
    }
    
    if (!series && mobileState.currentSeries && mobileState.currentSeries.id == seriesId) {
      series = mobileState.currentSeries;
    }
    
    if (!series) {
      const tempRes = await fetch(`/api/series?page=1&per_page=9999`);
      const tempData = await tempRes.json();
      series = tempData.items.find(s => s.id == seriesId);
    }
    
    const originalTitle = series?.title || '';
    const originalCover = series?.cover_url || '';
    
    const res = await fetch(`/api/series/${seriesId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates)
    });
    
	if (res.ok) {
		// CHANGED: Show notifications ONLY for actual changes
		const seriesTitle = updates.title || originalTitle || 'Series';
		
		// Check title change - only if actually different
		if (originalTitle && updates.title && updates.title !== originalTitle) {
			showNotification(`${seriesTitle} updated`, 'edit');
		}
		
		// Check cover change - only if actually different
		if (updates.cover_url !== originalCover) {
			showNotification(`${seriesTitle} cover image updated`, 'edit');
		}
		
		const savedScrollY = mobileState.scrollY || 0;
		document.getElementById('mobile-settings-modal').classList.add('hidden');
		
		document.body.style.overflow = '';
		document.body.style.position = '';
		document.body.style.width = '';
		document.body.style.top = '';
		
		setTimeout(() => {
			window.scrollTo(0, savedScrollY);
		}, 0);
		
		loadPage();
	} else {
		const err = await res.json().catch(() => ({}));
		showNotification('Save failed: ' + (err.error || 'Unknown error'), 'error'); // CHANGED
	}  
  } catch (e) {
    console.error('Save error:', e);
    showNotification('Network error: ' + e.message, 'error');
  }
});

document.getElementById('mobile-btn-settings-cancel')?.addEventListener('click', () => {
  const savedScrollY = mobileState.scrollY || 0; // CHANGED: Save before clearing
  document.getElementById('mobile-settings-modal').classList.add('hidden');
  
  // FIXED: Unlock scrolling - SAME AS BOTTOM SHEET
  document.body.style.overflow = '';
  document.body.style.position = '';
  document.body.style.width = '';
  document.body.style.top = '';
  
  // CHANGED: Restore scroll after unlocking
  setTimeout(() => {
    window.scrollTo(0, savedScrollY);
  }, 0);
});

document.getElementById('mobile-btn-check-now')?.addEventListener('click', async () => {
  const seriesId = document.getElementById('mobile-settings-series-id').value;
  const btn = document.getElementById('mobile-btn-check-now');
  btn.disabled = true;
  btn.textContent = 'Checking...';
  
  try {
    const res = await fetch(`/api/series/${seriesId}/check-now`, { method: 'POST' });
    if (res.ok) {
      btn.textContent = '✓ Done';
      setTimeout(() => {
        btn.textContent = 'Check Now';
        btn.disabled = false;
        loadPage();
      }, 1500);
    } else {
      btn.textContent = 'Error';
      setTimeout(() => { btn.disabled = false; btn.textContent = 'Check Now'; }, 1500);
    }
  } catch (e) {
    btn.textContent = 'Fail';
    setTimeout(() => { btn.disabled = false; btn.textContent = 'Check Now'; }, 1500);
  }
});

document.getElementById('mobile-btn-delete-series')?.addEventListener('click', async () => {
  const seriesId = document.getElementById('mobile-settings-series-id').value;
  const title = document.getElementById('mobile-settings-title').value;
  
  if (!(await confirmDeleteSeries(title))) return;
  
  try {
    const res = await fetch(`/api/series/${seriesId}`, {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' }
    });
    
	if (res.ok) {
		// ADDED: Show notification
		showNotification(`${title} deleted`, 'delete');
	
		const savedScrollY = mobileState.scrollY || 0;
		document.getElementById('mobile-settings-modal').classList.add('hidden');
	
		document.body.style.overflow = '';
		document.body.style.position = '';
		document.body.style.width = '';
		document.body.style.top = '';
	
		setTimeout(() => {
			window.scrollTo(0, savedScrollY);
		}, 0);
	
		loadPage();
		if (typeof loadGenres === 'function') {
			loadGenres();
		}
	} else {
		showNotification('Failed to delete series', 'error'); // CHANGED
	}
  } catch (e) {
    showNotification('Network error: ' + e.message, 'error');
  }
});

// Click outside to close Settings modal
document.getElementById('mobile-settings-modal')?.addEventListener('click', (e) => {
  if (e.target.id === 'mobile-settings-modal' && mousedownStartedOnBackdrop(e)) {
    const savedScrollY = mobileState.scrollY || 0; // CHANGED: Save before clearing
    document.getElementById('mobile-settings-modal').classList.add('hidden');
    
    // FIXED: Unlock scrolling - SAME AS BOTTOM SHEET
    document.body.style.overflow = '';
    document.body.style.position = '';
    document.body.style.width = '';
    document.body.style.top = '';
    
    // CHANGED: Restore scroll after unlocking
    setTimeout(() => {
      window.scrollTo(0, savedScrollY);
    }, 0);
  }
});

// ================================
// BULK TOOLBAR
// ================================
function createBulkToolbar() {
  const existingToolbar = document.getElementById('bulk-toolbar-overlay');
  if (existingToolbar) return;

  const toolbarHTML = `
    <div class="bulk-toolbar-overlay" id="bulk-toolbar-overlay"></div>
    <div class="bulk-toolbar" id="bulk-toolbar">
      <div class="bulk-toolbar-header">
        <button class="btn-close-bulk" id="close-bulk-toolbar">
          <svg class="icon-close" viewBox="0 0 24 24">
            <line x1="18" y1="6" x2="6" y2="18"></line>
            <line x1="6" y1="6" x2="18" y2="18"></line>
          </svg>
        </button>
      </div>
      <div class="bulk-toolbar-actions">
        <button class="btn-bulk-action read" id="mobile-bulk-read">
          <svg viewBox="0 0 24 24" style="width:20px;height:20px;stroke:currentColor;fill:none;stroke-width:2;">
            <polyline points="9 11 12 14 22 4"></polyline>
            <path d="M21 12v7a2 2 0 01-2 2H5a2 2 0 01-2-2V5a2 2 0 012-2h11"></path>
          </svg>
          Mark Read (<span id="mobile-bulk-count">0</span>)
        </button>
        <button class="btn-bulk-action edit" id="mobile-bulk-edit">
          <svg class="icon-edit" viewBox="0 0 24 24" style="width:20px;height:20px;">
            <path d="M11 4H4a2 2 0 00-2 2v14a2 2 0 002 2h14a2 2 0 002-2v-7"></path>
            <path d="M18.5 2.5a2.121 2.121 0 013 3L12 15l-4 1 1-4 9.5-9.5z"></path>
          </svg>
          Edit
        </button>
        <button class="btn-bulk-action delete" id="mobile-bulk-delete">
          <svg class="icon-trash" viewBox="0 0 24 24" style="width:20px;height:20px;">
            <polyline points="3 6 5 6 21 6"></polyline>
            <path d="M19 6v14a2 2 0 01-2 2H7a2 2 0 01-2-2V6m3 0V4a2 2 0 012-2h4a2 2 0 012 2v2"></path>
          </svg>
          Delete
        </button>
      </div>
    </div>
  `;

  document.body.insertAdjacentHTML('beforeend', toolbarHTML);

  document.getElementById('bulk-toolbar-overlay')?.addEventListener('click', exitMobileBulkMode);
  document.getElementById('close-bulk-toolbar')?.addEventListener('click', exitMobileBulkMode);

  // Connect to existing bulk action handlers
  document.getElementById('mobile-bulk-read')?.addEventListener('click', () => {
    document.getElementById('btn-bulk-read')?.click();
  });
  document.getElementById('mobile-bulk-edit')?.addEventListener('click', () => {
    document.getElementById('btn-bulk-edit')?.click();
  });
  document.getElementById('mobile-bulk-delete')?.addEventListener('click', () => {
    document.getElementById('btn-bulk-delete')?.click();
  });
}

// ================================
// BULK EDIT OVERLAY
// ================================
function createBulkEditOverlay() {
  const existingOverlay = document.getElementById('bulk-edit-overlay');
  if (existingOverlay) return;

  const overlayHTML = `
    <div class="bulk-edit-overlay" id="bulk-edit-overlay"></div>
  `;

  document.body.insertAdjacentHTML('beforeend', overlayHTML);

  // Close when clicking overlay
  document.getElementById('bulk-edit-overlay')?.addEventListener('click', closeBulkEditMenu);
}


function openBulkEditMenu() {
  bulkEditMobileState.isMenuOpen = true;
  
  // Save current scroll position
  bulkEditMobileState.scrollY = window.scrollY;
  
  const fabBtn = document.getElementById('fab-bulk-edit');
  const overlay = document.getElementById('bulk-edit-overlay');
  
  // Change FAB to X icon
  if (fabBtn) {
    fabBtn.classList.add('active');
    fabBtn.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <line x1="18" y1="6" x2="6" y2="18"></line>
        <line x1="6" y1="6" x2="18" y2="18"></line>
      </svg>
    `;
  }
  
  // Show overlay
  if (overlay) {
    overlay.classList.add('active');
  }
  
  // Show action FABs with stagger animation (bottom to top)
  setTimeout(() => {
    document.getElementById('fab-bulk-delete-action')?.classList.add('show');
  }, 50);
  setTimeout(() => {
    document.getElementById('fab-bulk-edit-action')?.classList.add('show');
  }, 100);
  setTimeout(() => {
    document.getElementById('fab-bulk-read')?.classList.add('show');
  }, 150);
  
  // Lock scrolling - MORE AGGRESSIVE
  document.body.style.overflow = 'hidden';
  document.body.style.position = 'fixed';
  document.body.style.width = '100%';
  document.body.style.top = `-${bulkEditMobileState.scrollY}px`;
}

function closeBulkEditMenu() {
  bulkEditMobileState.isMenuOpen = false;
  
  const fabBtn = document.getElementById('fab-bulk-edit');
  const overlay = document.getElementById('bulk-edit-overlay');
  
  // Hide action FABs
  document.getElementById('fab-bulk-read')?.classList.remove('show');
  document.getElementById('fab-bulk-edit-action')?.classList.remove('show');
  document.getElementById('fab-bulk-delete-action')?.classList.remove('show');
  
  // Change X back to edit icon
  if (fabBtn) {
    fabBtn.classList.remove('active');
    fabBtn.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
        <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
        <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
      </svg>
    `;
  }
  
  // Hide overlay
  if (overlay) {
    overlay.classList.remove('active');
  }
  
  // Unlock scrolling and restore position
  document.body.style.overflow = '';
  document.body.style.position = '';
  document.body.style.width = '';
  document.body.style.top = '';
  
  // Restore scroll position
  window.scrollTo(0, bulkEditMobileState.scrollY);
}

function toggleBulkEditMenu() {
  if (bulkEditMobileState.isMenuOpen) {
    closeBulkEditMenu();
  } else {
    openBulkEditMenu();
  }
}


function showBulkToolbar() {
  document.getElementById('bulk-toolbar-overlay')?.classList.add('active');
  document.getElementById('bulk-toolbar')?.classList.add('active');
  document.getElementById('mobile-bulk-count').textContent = bulkState.selectedIds.size;
}

function hideBulkToolbar() {
  document.getElementById('bulk-toolbar-overlay')?.classList.remove('active');
  document.getElementById('bulk-toolbar')?.classList.remove('active');
}

function exitMobileBulkMode() {
  exitBulkMode();
  hideBulkToolbar();
}

// Override enterBulkMode for mobile
const originalEnterBulkMode = window.enterBulkMode;
window.enterBulkMode = function() {
  if (isMobileDevice()) {
    bulkState.isBulkMode = true;
    document.querySelectorAll('.series-card').forEach(card => {
      card.classList.add('bulk-mode');
    });
    
    // JUST SWAP FAB BUTTONS
    const fabContainer = document.getElementById('fab-container');
    const bulkFAB = document.getElementById('fab-bulk-edit');
    
    if (fabContainer) fabContainer.classList.add('hidden');
    if (bulkFAB) bulkFAB.style.display = 'flex';
    
    // NEW: Check if we should show back-to-top
    if (window.scrollY > 300) {
      document.getElementById('back-to-top')?.classList.add('show-bulk');
    }
    
  } else {
    originalEnterBulkMode();
  }
};

// Override exitBulkMode for mobile
const originalExitBulkMode = window.exitBulkMode;
window.exitBulkMode = function() {
  if (isMobileDevice()) {
    // Close bulk edit menu if open
    if (bulkEditMobileState.isMenuOpen) {
      closeBulkEditMenu();
    }
    
    bulkState.isBulkMode = false;
    bulkState.selectedIds.clear();
    document.querySelectorAll('.series-card').forEach(card => {
      card.classList.remove('bulk-mode', 'selected');
    });
    
    // JUST SWAP BACK FAB BUTTONS
    const fabContainer = document.getElementById('fab-container');
    const bulkFAB = document.getElementById('fab-bulk-edit');
    
    if (fabContainer) fabContainer.classList.remove('hidden');
    if (bulkFAB) bulkFAB.style.display = 'none';
    
    // NEW: Hide back-to-top when exiting bulk mode
    document.getElementById('back-to-top')?.classList.remove('show-bulk');
    
  } else {
    originalExitBulkMode();
  }
};


// ================================
// FAB BUTTONS
// ================================
function createFABButtons() {
  const existingFAB = document.getElementById('fab-container');
  if (existingFAB) return;

  const fabHTML = `
    <div class="fab-container" id="fab-container">
      <button class="fab-secondary" id="fab-secondary">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" style="width:20px;height:20px;">
          <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path>
        </svg>
      </button>
      <button class="fab-primary" id="fab-primary">
        <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" style="width:24px;height:24px;">
          <path stroke-linecap="round" stroke-linejoin="round" d="M12 4v16m8-8H4"></path>
        </svg>
      </button>
    </div>
    
    <!-- Bulk Edit FABs (hidden by default) -->
	<button class="fab-bulk-action" id="fab-bulk-read" data-label="Set chapter to last read">
	<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
		<path stroke-linecap="round" stroke-linejoin="round" d="M9 12l2 2 4-4m6 2a9 9 0 11-18 0 9 9 0 0118 0z"></path>
	</svg>
	</button>

	<button class="fab-bulk-action" id="fab-bulk-edit-action" data-label="Edit">
	<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
		<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
	</svg>
	</button>

	<button class="fab-bulk-action" id="fab-bulk-delete-action" data-label="Delete">
	<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor">
		<path stroke-linecap="round" stroke-linejoin="round" d="M19 7l-.867 12.142A2 2 0 0116.138 21H7.862a2 2 0 01-1.995-1.858L5 7m5 4v6m4-6v6m1-10V4a1 1 0 00-1-1h-4a1 1 0 00-1 1v3M4 7h16"></path>
	</svg>
	</button>

	<button class="fab-bulk-edit" id="fab-bulk-edit" style="display: none;">
	<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2">
		<path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
		<path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z"/>
	</svg>
	</button>
  `;

  document.body.insertAdjacentHTML('beforeend', fabHTML);

  document.getElementById('fab-primary')?.addEventListener('click', () => {
    document.getElementById('btn-add-series')?.click();
  });

  // UPDATED: Refresh with rotation animation
  document.getElementById('fab-secondary')?.addEventListener('click', async () => {
    const fabSecondary = document.getElementById('fab-secondary');
    
    if (window.scrollY > 300) {
      // Back to top behavior
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } else {
      // Refresh behavior with animation
      if (fabSecondary.disabled) return;
      
      fabSecondary.classList.add('refreshing');
      fabSecondary.disabled = true;

      try {
        updateSourceHealth();
        await loadPage();
      } finally {
        setTimeout(() => {
          fabSecondary.classList.remove('refreshing');
          fabSecondary.disabled = false;
        }, 600);
      }
    }
  });

  // Bulk edit FAB click handler
  document.getElementById('fab-bulk-edit')?.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    toggleBulkEditMenu();
  });

  // Bulk action FAB handlers
  document.getElementById('fab-bulk-read')?.addEventListener('click', () => {
    closeBulkEditMenu();
    document.getElementById('btn-bulk-read')?.click();
  });

  document.getElementById('fab-bulk-edit-action')?.addEventListener('click', () => {
    closeBulkEditMenu();
    document.getElementById('btn-bulk-edit')?.click();
  });

  document.getElementById('fab-bulk-delete-action')?.addEventListener('click', () => {
    closeBulkEditMenu();
    document.getElementById('btn-bulk-delete')?.click();
  });
  
  // Create overlay when FAB is created
  createBulkEditOverlay();
}


function updateFABIcon() {
  const fabSecondary = document.getElementById('fab-secondary');
  if (!fabSecondary) return;

  if (window.scrollY > 300) {
    fabSecondary.innerHTML = `
      <svg class="icon-chevron-up" viewBox="0 0 24 24" style="width:20px;height:20px;stroke:currentColor;fill:none;stroke-width:2;stroke-linecap:round;stroke-linejoin:round;">
        <polyline points="18 15 12 9 6 15"></polyline>
      </svg>
    `;
  } else {
    fabSecondary.innerHTML = `
      <svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" stroke="currentColor" style="width:20px;height:20px;">
        <path stroke-linecap="round" stroke-linejoin="round" d="M4 4v5h.582m15.356 2A8.001 8.001 0 004.582 9m0 0H9m11 11v-5h-.581m0 0a8.003 8.003 0 01-15.357-2m15.357 2H15"></path>
      </svg>
    `;
  }
}


function hideFABButtons() {
  document.getElementById('fab-container')?.classList.add('hidden');
}

function showFABButtons() {
  document.getElementById('fab-container')?.classList.remove('hidden');
}

// ================================
// SCROLL BEHAVIOR
// ================================
function setupMobileScroll() {
  let ticking = false;

  window.addEventListener('scroll', () => {
    if (!ticking) {
      window.requestAnimationFrame(() => {
        handleMobileScroll();
        ticking = false;
      });
      ticking = true;
    }
  }, { passive: true });
}

function handleMobileScroll() {
  const currentScrollY = window.scrollY;
  const header = document.querySelector('.header-full');
  const backToTop = document.getElementById('back-to-top');

  // Hide header when scrolling down past 300px
  if (currentScrollY > 300 && currentScrollY > mobileState.lastScrollY) {
    header?.classList.add('hidden-mobile');
  } else if (currentScrollY < 50) {
    header?.classList.remove('hidden-mobile');
  }

  // Update FAB icon
  updateFABIcon();

  // NEW: Show back-to-top in bulk mode when scrolled
  if (bulkState.isBulkMode && currentScrollY > 300) {
    backToTop?.classList.add('show-bulk');
  } else {
    backToTop?.classList.remove('show-bulk');
  }

  mobileState.lastScrollY = currentScrollY;
}


// MOBILE CARD TAP BEHAVIOR - COMPLETE REPLACEMENT
// Add this to dashboard.js around line 1800

// ================================
// CARD TAP BEHAVIOR
// ================================

// Override renderSeriesCard to add mobile tap behavior
const originalRenderSeriesCard = window.renderSeriesCard;
window.renderSeriesCard = function(series, chapters = null) {
  // Pass the chapters through: when loadPage() already has them (from
  // /api/series) the card must not refetch them, once per card.
  const card = originalRenderSeriesCard(series, chapters);
  
  if (isMobileDevice()) {
    // Hide checkbox completely on mobile
    const checkbox = card.querySelector('.series-checkbox');
    if (checkbox) {
      checkbox.style.display = 'none';
    }

    // Long-press variables
    let pressTimer = null;
    let touchStartTime = 0;
    let touchStartY = 0;
    const longPressDuration = 500;
    let touchMoved = false;
    let longPressTriggered = false;

    card.addEventListener('touchstart', (e) => {
      if (e.target.closest('button') || e.target.closest('a')) return;
      
      touchStartTime = Date.now();
      touchStartY = e.touches[0].clientY;
      touchMoved = false;
      longPressTriggered = false;
      
      pressTimer = setTimeout(() => {
        if (!touchMoved) {
          longPressTriggered = true;
          toggleCardSelection(series.id);
          
          card.style.transform = 'scale(0.95)';
          setTimeout(() => {
            card.style.transform = '';
          }, 100);
        }
      }, longPressDuration);
    });

    card.addEventListener('touchmove', (e) => {
      const touchY = e.touches[0].clientY;
      const deltaY = Math.abs(touchY - touchStartY);
      
      if (deltaY > 10) {
        touchMoved = true;
        clearTimeout(pressTimer);
      }
    });

    card.addEventListener('touchend', (e) => {
      clearTimeout(pressTimer);
      
      const touchDuration = Date.now() - touchStartTime;
      
      // If long-press was triggered, don't do anything on touchend
      if (longPressTriggered) {
        longPressTriggered = false;
        return;
      }
      
      // Short tap - only if not moved and wasn't a long press
      if (touchDuration < longPressDuration && !touchMoved) {
        if (e.target.closest('button') || e.target.closest('a')) return;
        
        e.preventDefault();
        
        if (bulkState.isBulkMode) {
          toggleCardSelection(series.id);
        } else {
          openBottomSheet(series);
        }
      }
    });

    card.addEventListener('touchcancel', () => {
      clearTimeout(pressTimer);
      touchMoved = false;
      longPressTriggered = false;
    });
  }
  
  return card;
};

// ================================
// INITIALIZATION
// ================================
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initMobile);
} else {
  initMobile();
}

// Re-initialize on window resize
let resizeTimeout;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimeout);
  resizeTimeout = setTimeout(() => {
    if (isMobileDevice()) {
      initMobile();
    }
  }, 250);
});

console.log('[Mobile] Script loaded');