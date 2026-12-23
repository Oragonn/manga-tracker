# backend/trackers/atsu.py

import os
import re
import time
import threading
import requests

from .redirects import watch_redirects, SiteRedirectError
from ..site_pause import guard_session, SitePaused
from collections import OrderedDict
from datetime import datetime, timezone

from ..tag_utils import merge_tag_lists

# Redirected to another site = down or moved, said straight away
_session = guard_session(watch_redirects(requests.Session()), 'atsu')
_session.headers.update({
    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36'
})

_last_call = 0
_last_call_lock = threading.Lock()
# 1s apart: the server shares its IP address with the browser you read in, so
# a burst of scans can get you blocked there too
_MIN_DELAY = 1.0
_MAX_RETRIES = 3

# Cloudflare's "Sorry, you have been blocked" (a 403 on the API): every
# request is held back for a while instead of keeping the block going, longer
# each time it's still there - same as Comix (camoufox_comix.py)
_BLOCK_PAUSE = 3600  # seconds
_BLOCK_PAUSE_MAX = 6 * 3600
_block_lock = threading.Lock()
_blocked_until = 0
_block_pause = _BLOCK_PAUSE


class AtsuBlocked(RuntimeError):
    """Atsumaru's Cloudflare has blocked this IP address - nothing is sent
    to it until the pause is over."""


def _blocked_error():
    return AtsuBlocked("Atsumaru has blocked this IP address (Cloudflare) - requests paused until "
                       + time.strftime('%H:%M', time.localtime(_blocked_until)))


def _check_block_pause():
    if time.time() < _blocked_until:
        raise _blocked_error()


def _note_answer(resp):
    """Start (or lengthen) the pause if this API answer is a block."""
    global _blocked_until, _block_pause
    with _block_lock:
        if resp.status_code == 403:
            # Several scans run at once: only the first one's 403 counts
            if time.time() >= _blocked_until:
                _blocked_until = time.time() + _block_pause
                _block_pause = min(_block_pause * 2, _BLOCK_PAUSE_MAX)
                print(f"[Atsumaru] {_blocked_error()}")
            raise _blocked_error()
        if resp.status_code == 200 and time.time() >= _blocked_until:
            _block_pause = _BLOCK_PAUSE

CDN_BASE = "https://cdn.atsu.moe/static/"

# Cloudflare now 403s cross-site <img> embeds of cdn.atsu.moe (blocks requests
# carrying Sec-Fetch-Site: cross-site) while still allowing plain server-side
# fetches like this module's own requests.Session - hotlinking the CDN URL
# straight into the dashboard just shows a broken image. Same fix as
# camoufox_kagane.py's cover caching: download the cover once here (where
# it isn't a cross-site embed) and serve it from our own origin instead.
_COVER_DIR = os.path.join(os.path.dirname(__file__), '..', '..', 'web', 'static', 'uploads', 'atsu_covers')

def _delayed_get(url, **kwargs):
    global _last_call
    for attempt in range(_MAX_RETRIES):
        # The scheduler thread and the add-series queue worker both call
        # into this module concurrently, so the throttle read+write needs
        # to be atomic or two threads can both see a stale _last_call and
        # fire requests back-to-back, defeating the rate limit.
        with _last_call_lock:
            _check_block_pause()
            now = time.time()
            if now - _last_call < _MIN_DELAY:
                time.sleep(_MIN_DELAY - (now - _last_call))
            _last_call = time.time()
        try:
            resp = _session.get(url, timeout=15, **kwargs)
            if resp.status_code == 429:
                time.sleep(2 ** attempt)
                continue
            # The CDN's 403s are about one image, not a block
            if url.startswith('https://atsu.moe/'):
                _note_answer(resp)
            return resp
        except (SiteRedirectError, SitePaused, AtsuBlocked):
            raise
        except Exception:
            if attempt == _MAX_RETRIES - 1:
                raise
            time.sleep(2 ** attempt)
    raise Exception("Max retries exceeded")

def extract_series_id(url):
    """Extract Atsumaru manga ID from a series URL (https://atsu.moe/manga/2VgNt)
    or a read/chapter URL (https://atsu.moe/read/2VgNt/xxxxxx) — atsu.moe often
    redirects a pasted series link straight to the latest chapter, so both
    forms need to resolve to the same manga ID."""
    match = re.search(r'https://atsu\.moe/(?:manga|read)/([A-Za-z0-9_-]+)', url)
    return match.group(1) if match else None

def _download_cover(poster, get=None):
    """Download poster's largest available image to _COVER_DIR, keyed by its
    own filename (stable per cover asset, same as Kagane's image_id keying)
    so repeat fetches of an unchanged cover skip the download entirely.
    Returns a local /static/... URL, or None if there's no poster or the
    download fails (a missing cover shouldn't fail the whole fetch)."""
    if not poster:
        return None
    path = poster.get('largeImage') or poster.get('mediumImage') or poster.get('image')
    if not path:
        return None

    filename = os.path.basename(path)
    local_path = os.path.join(_COVER_DIR, filename)
    if os.path.exists(local_path):
        return f"/static/uploads/atsu_covers/{filename}"

    try:
        resp = (get or _delayed_get)(f"{CDN_BASE}{path}")
        if resp.status_code != 200:
            return None
        os.makedirs(_COVER_DIR, exist_ok=True)
        # Write-then-rename so a half-written file (killed mid-download) can
        # never be mistaken for a cached cover by the exists() check above.
        tmp_path = f"{local_path}.{threading.get_ident()}.part"
        with open(tmp_path, 'wb') as f:
            f.write(resp.content)
        os.replace(tmp_path, local_path)
        return f"/static/uploads/atsu_covers/{filename}"
    except Exception:
        return None

def relations_from_page(mp):
    """The series an Atsumaru mangaPage lists under Relations (Sequel,
    SpinOff, SideStory, Adaptation...) as [{id, relation, title, poster,
    medium}] - `relation` in snake_case ('side_story'), the same words
    MangaDex uses where the two overlap, and `poster` the CDN path of its
    cover (downloaded only when it's shown - see download_poster). Related
    novels are kept, with medium 'Novel'. Its Recommendations / Similar lists aren't
    relations and are left out."""
    related = []
    for rel in (mp or {}).get('relations') or []:
        manga = rel.get('manga') or {}
        if not manga.get('id'):
            continue
        related.append({
            'id': manga['id'],
            'relation': re.sub(r'(?<=[a-z])(?=[A-Z])', '_', rel.get('type') or 'related').lower(),
            'title': (manga.get('title') or 'Untitled').strip(),
            'poster': manga.get('mediumImage') or manga.get('image'),
            'medium': manga.get('medium'),
        })
    return related

def get_related(manga_id):
    """relations_from_page() for one manga, for a check on its own (the
    chapter scan gets them from get_series_info's 'related' instead).
    Raises if the page can't be fetched."""
    resp = _delayed_get("https://atsu.moe/api/manga/page", params={'id': manga_id})
    if resp.status_code != 200:
        raise Exception(f"Atsumaru API returned HTTP {resp.status_code} for manga {manga_id}")
    mp = resp.json().get('mangaPage')
    if not mp:
        raise Exception(f"Atsumaru API returned no mangaPage for {manga_id}")
    return relations_from_page(mp)

_POSTER_PATH = re.compile(r'^posters/[A-Za-z0-9_-]+(?:-(?:small|medium|large))?\.(?:jpe?g|png|webp|avif)$')

def _cdn_get(url):
    """A plain request for a static image on cdn.atsu.moe - not through
    _delayed_get, whose throttle paces the API: a cover shown in the
    Related list would otherwise wait its turn behind every chapter scan's
    API calls (the lock isn't fair, so under a busy scheduler it could
    wait for good)."""
    return _session.get(url, timeout=15)

def download_poster(path):
    """A related series' cover (a CDN path relations_from_page() gave),
    downloaded once and served from our origin like every Atsumaru cover;
    None if it isn't a poster path or the download fails."""
    if not path or not _POSTER_PATH.match(path):
        return None
    return _download_cover({'image': path}, get=_cdn_get)

def get_gallery(manga_id):
    """Every cover in Atsumaru's gallery for a manga - the set its
    /manga/<id>/gallery page shows: one per volume or season, in any
    language - not just the single poster get_series_info() picks. Each is
    downloaded into the local cache like that poster is (the CDN blocks
    hotlinking), so every returned cover_url is a local /static/... path.
    Returns [{cover_url, volume, locale, note}]; a cover whose download
    fails is skipped. Raises if the gallery list itself can't be fetched -
    callers treat this as optional/best-effort and should catch accordingly.
    """
    if not manga_id:
        raise ValueError("manga_id is required")

    resp = _delayed_get("https://atsu.moe/api/manga/gallery", params={'mangaId': manga_id})
    if resp.status_code != 200:
        raise Exception(f"Atsumaru gallery returned HTTP {resp.status_code} for manga {manga_id}")

    covers = []
    for entry in resp.json().get('covers') or []:
        # Gallery entries carry the same image/mediumImage/largeImage keys
        # as the page response's poster, so the same downloader applies.
        local_url = _download_cover(entry)
        if not local_url:
            continue
        covers.append({
            'cover_url': local_url,
            'volume': entry.get('volume'),
            'locale': entry.get('language'),
            'note': entry.get('note')
        })
    return covers

# {chapter link: provider} for EVERY posting (not just the one kept per
# chapter) of the last few manga fetched, so the scheduler can name the
# provider of a banned link that isn't returned any more. Bounded, since a
# full scheduler pass fetches every tracked manga.
_recent_postings = OrderedDict()
_recent_postings_lock = threading.Lock()
_RECENT_POSTINGS_MAX = 64

def posting_provider(chapter_url):
    """The provider of an Atsumaru chapter link, if a recent fetch saw it."""
    match = re.search(r'atsu\.moe/read/([A-Za-z0-9_-]+)/', chapter_url or '')
    if not match:
        return None
    with _recent_postings_lock:
        return (_recent_postings.get(match.group(1)) or {}).get(chapter_url)

def _banned_provider_keys(manga_id):
    """Casefolded names of the scanlator groups banned on the Fixes page for
    the series tracking this manga. A DB problem means nothing is banned
    rather than a failed fetch - the chapters themselves still matter."""
    try:
        from ..database import get_provider_ban_keys_for_source
        return get_provider_ban_keys_for_source('atsu', f"https://atsu.moe/manga/{manga_id}")
    except Exception as e:
        print(f"[Atsumaru] Couldn't read banned providers: {e}")
        return set()

def _banned_chapter_urls(manga_id):
    """The exact chapter links banned on the Fixes page for the series
    tracking this manga (same fallback as _banned_provider_keys)."""
    try:
        from ..database import get_banned_chapter_urls_for_source
        return get_banned_chapter_urls_for_source('atsu', f"https://atsu.moe/manga/{manga_id}")
    except Exception as e:
        print(f"[Atsumaru] Couldn't read banned chapter links: {e}")
        return set()

def _record_providers(manga_id, provider_counts):
    """Best-effort: remember which groups this manga has, so the Fixes page
    can list them for banning."""
    try:
        from ..database import record_source_providers
        record_source_providers('atsu', manga_id, provider_counts)
    except Exception as e:
        print(f"[Atsumaru] Couldn't record providers for {manga_id}: {e}")

def record_providers_only(manga_id):
    """Look up and record which groups a manga has, without fetching its
    chapters or cover - one light request, for a series the Fixes page
    shows before it has been fetched since recording began. Raises if the
    request fails."""
    resp = _delayed_get("https://atsu.moe/api/manga/page", params={'id': manga_id})
    if resp.status_code != 200:
        raise Exception(f"Atsumaru API returned HTTP {resp.status_code} for manga {manga_id}")
    mp = resp.json().get('mangaPage') or {}
    names = {(s.get('name') or '').strip() for s in (mp.get('scanlators') or [])}
    from ..database import record_source_providers
    record_source_providers('atsu', manga_id, {name: None for name in names if name})

def get_series_info(manga_id):
    """
    Fetch series metadata and chapters from Atsumaru's JSON API (no auth,
    no browser automation needed). Returns a dict shaped like
    kagane.get_series_info's return value:
    {title, cover_url, status, chapters, alt_titles, genres, content_rating, source_type}
    Raises on a genuine fetch failure (network error, bad status, missing
    body) so callers - the scheduler in particular - can tell "broken" from
    "legitimately nothing new" instead of getting None for both.
    """
    if not manga_id:
        raise ValueError("manga_id is required")

    try:
        page_resp = _delayed_get("https://atsu.moe/api/manga/page", params={'id': manga_id})
        if page_resp.status_code != 200:
            raise Exception(f"Atsumaru API returned HTTP {page_resp.status_code} for manga {manga_id}")
        mp = page_resp.json().get('mangaPage')
        if not mp:
            raise Exception(f"Atsumaru API returned no mangaPage for {manga_id}")

        # Net community upvotes per scanlator, keyed by the same id each
        # chapter posting carries as scanlationMangaId - lets us pick the
        # community-preferred posting below instead of guessing from dates.
        scanlator_scores = {
            s['id']: (s.get('score') or 0) for s in (mp.get('scanlators') or []) if s.get('id')
        }
        scanlator_names = {
            s['id']: s['name'].strip()
            for s in (mp.get('scanlators') or []) if s.get('id') and (s.get('name') or '').strip()
        }
        banned_providers = _banned_provider_keys(manga_id)
        banned_urls = _banned_chapter_urls(manga_id)

        # The chapter list is a secondary call - if it fails, fall back to
        # whatever's embedded in the page response rather than treating the
        # whole source as broken (metadata itself already succeeded).
        chapters_resp = _delayed_get("https://atsu.moe/api/manga/allChapters", params={'mangaId': manga_id})
        raw_chapters = chapters_resp.json().get('chapters', []) if chapters_resp.status_code == 200 else mp.get('chapters', [])

        # Multiple scanlator groups can post the same chapter number - keep
        # only the highest-upvoted group's posting (its link *and* its own
        # date) instead of picking by upload recency, so a downvoted or
        # low-quality repost can't outrank the version readers actually
        # prefer, and a late repost of an already-out chapter can't make it
        # look freshly dropped. Ties (most postings have no votes at all,
        # scoring 0-0) fall back to whichever posting is oldest.
        # Postings by a provider banned for this series on the Fixes page, and
        # exact links banned there, are skipped first - so another provider's
        # copy of that chapter wins instead of the chapter disappearing.
        by_number = {}
        seen_numbers = set()
        provider_counts = {}
        posting_providers = {}
        skipped_by_bans = 0
        for ch in raw_chapters:
            number = ch.get('number')
            if number is None:
                continue
            chapter_url = f"https://atsu.moe/read/{manga_id}/{ch['id']}"
            provider = scanlator_names.get(ch.get('scanlationMangaId'))
            if provider:
                provider_counts[provider] = provider_counts.get(provider, 0) + 1
                posting_providers[chapter_url] = provider
            if chapter_url in banned_urls or (provider and provider.casefold() in banned_providers):
                skipped_by_bans += 1
                continue
            seen_numbers.add(number)
            created_at_ms = ch.get('createdAt')
            release_date = None
            if created_at_ms:
                release_date = datetime.fromtimestamp(created_at_ms / 1000, tz=timezone.utc).isoformat().replace('+00:00', 'Z')
            chapter_number = float(number)
            candidate = {
                'chapter_number': chapter_number,
                'title': ch.get('title'),
                'release_date': release_date,
                'chapter_url': chapter_url,
                'is_oneshot': False,
                'provider': provider,
                '_score': scanlator_scores.get(ch.get('scanlationMangaId'), 0)
            }
            existing = by_number.get(chapter_number)
            if existing is None or candidate['_score'] > existing['_score']:
                by_number[chapter_number] = candidate
            elif candidate['_score'] == existing['_score']:
                existing_date = existing['release_date'] or ''
                if release_date and (not existing_date or release_date < existing_date):
                    by_number[chapter_number] = candidate

        chapters = list(by_number.values())
        for c in chapters:
            del c['_score']
        chapters.sort(key=lambda c: c['chapter_number'])
        _record_providers(manga_id, provider_counts)
        with _recent_postings_lock:
            _recent_postings[manga_id] = posting_providers
            _recent_postings.move_to_end(manga_id)
            while len(_recent_postings) > _RECENT_POSTINGS_MAX:
                _recent_postings.popitem(last=False)

        # Atsumaru has no oneshot flag of its own -- a oneshot just shows up
        # as a lone "Chapter 0" (possibly posted by more than one group).
        # Same heuristic as mangadex.py: nothing published except chapter 0.
        if seen_numbers == {0}:
            for c in chapters:
                c['is_oneshot'] = True

        status_map = {
            'Ongoing': 'reading',
            'Completed': 'completed',
            'Hiatus': 'on_hold',
            'Canceled': 'dropped',   # Atsumaru's UI/API use the single-L spelling
            'Cancelled': 'dropped'   # kept in case either spelling shows up
        }
        status = status_map.get(mp.get('status'), 'plan_to_read')

        genres = [g['name'] for g in mp.get('genres', []) if g.get('name')]
        # 'tags' is the much larger taxonomy (themes, tropes, character types,
        # demographics...) -- genres alone only covers a handful of broad ones.
        tags = [t['name'] for t in (mp.get('tags') or []) if t.get('name')]

        # isAdult alone only distinguishes Pornographic from everything else.
        # Atsumaru's 'tags' field carries hierarchical namePaths like
        # "Sexual Content > Intensity > Ecchi" or "Sexual Content > Nudity",
        # which mirror the site's own Safe/Suggestive/Erotica/Pornographic
        # filter. Any Sexual Content tag other than the mild Ecchi intensity
        # one (Nudity, Sexual Acts, Erotica intensity, etc.) means Mature,
        # even when isAdult is false.
        tag_paths = [t.get('namePath') or '' for t in (mp.get('tags') or [])]
        sexual_paths = [p for p in tag_paths if p.startswith('Sexual Content')]
        has_heavy_sexual_content = any(
            p != 'Sexual Content > Intensity > Ecchi' for p in sexual_paths
        )
        is_hentai_genre = 'Hentai' in genres

        if mp.get('isAdult') or is_hentai_genre:
            content_rating = 'explicit'
        elif has_heavy_sexual_content:
            content_rating = 'mature'
        elif sexual_paths:
            content_rating = 'mild'
        else:
            content_rating = 'safe'

        type_map = {
            'Manga': 'manga',
            'Manwha': 'manhwa',  # Atsumaru's own data has this typo, not "Manhwa"
            'Manhwa': 'manhwa',
            'Manhua': 'manhua'
        }
        source_type = type_map.get(mp.get('type'), 'other')

        alt_titles = [t for t in (mp.get('otherNames') or []) if t]
        if mp.get('englishTitle'):
            alt_titles.append(mp['englishTitle'])

        return {
            'title': mp.get('title') or 'Unknown Title',
            'cover_url': _download_cover(mp.get('poster')),
            'status': status,
            'chapters': chapters,
            'alt_titles': alt_titles,
            'genres': merge_tag_lists(genres, tags),
            'content_rating': content_rating,
            'source_type': source_type,
            # Every posting was banned on the Fixes page - an empty chapter
            # list that's intended, not a broken fetch
            'all_banned': not chapters and skipped_by_bans > 0,
            # read off the same page, for the Related list (related_series.py)
            'related': relations_from_page(mp),
        }
    except Exception as e:
        print(f"[Atsumaru] Error fetching manga {manga_id}: {e}")
        raise
