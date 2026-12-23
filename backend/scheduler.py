import threading
import time
import sqlite3
import os
import concurrent.futures
from collections import Counter
from datetime import datetime, timezone, timedelta
from .database import get_db, release_db
from .source_links import is_kagane_url
from .trackers.mangadex import extract_manga_id, get_latest_chapters, get_status_and_related
from .trackers.kagane import extract_series_id, get_series_info
from .trackers import atsu as atsu_tracker
from .trackers import asura as asura_tracker
from .trackers import hivetoons as hive_tracker
from .trackers import flamecomics as flame_tracker
from .trackers import thunderscans as thunder_tracker
from .trackers import comix as comix_tracker
from .backup_manager import BackupManager
from .series_backup_manager import SeriesBackupManager
from .discord_backup_uploader import DiscordBackupUploader
from . import related_series

class MangaScheduler:
    def __init__(self):
        self.active = True
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.cleanup_thread = threading.Thread(target=self._cleanup_logs, daemon=True)

        # ✅ FIX: Use absolute paths
        project_root = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
        db_path = os.path.join(project_root, "data", "tracker.db")
        backups_root = os.path.join(project_root, "backups")

        self.backup_manager = BackupManager(
            db_path=db_path,
            backup_dir=os.path.join(backups_root, "database"),
            backup_interval_hours=1,  # Backup every hour
            retention_days=7,         # Keep for 7 days
            max_size_mb=2048          # ...but never let total size pass 2 GB either
        )

        self.series_backup_manager = SeriesBackupManager(
            backup_dir=os.path.join(backups_root, "series_csv"),
            backup_interval_hours=24,  # Kenmei-style CSV snapshot once a day
            retention_days=30
        )

        self.discord_backup_uploader = DiscordBackupUploader(self.backup_manager)

        # Per-status fetch state for the /scheduler page - tracked in memory
        # since none of this (last activity, live scan progress) needs to
        # survive a restart, unlike everything else the scheduler touches.
        #
        # "How many are left to fetch" is deliberately NOT tracked here at
        # all - get_status_summary() derives it live from the DB every call
        # (last_check vs. each status's interval), so it can never drift out
        # of sync with reality the way an in-memory counter can.
        #
        # What IS tracked here is just scan progress, for the progress bar,
        # in two independent tracks merged for display in
        # get_status_summary():
        #  - manual_* : a "Scan Now" run - a single fixed batch of series ids
        #    captured up front, so current/total is exact for its whole life.
        #  - background_* : one background tick's batch for this status.
        #    Deliberately scoped to a single tick (not a multi-tick "wave"):
        #    due series are snapshotted once at tick start, so this is always
        #    an exact, bounded count/total with nothing to reconcile against
        #    new arrivals - anything that becomes due mid-tick simply isn't
        #    part of this tick's batch and waits for the next one, which
        #    starts its own fresh background_progress_current/total at 0.
        self._status_lock = threading.Lock()
        self._status_state = {
            status: {
                'last_scanned_at': None,
                'manual_scanning': False,
                'manual_progress_current': 0,
                'manual_progress_total': 0,
                'background_scanning': False,
                'background_progress_current': 0,
                'background_progress_total': 0,
                # Whole-status sweep tracking for the "Left to Fetch" stat -
                # separate from due_count ("Due Now") and from the per-tick
                # background_* progress bar above. When a lap of this status
                # starts (the first background tick with something due, or a
                # Scan Now) this records the moment; "Left to Fetch" is then
                # the number of series whose last_check is still older than
                # it, read straight from the DB. None = no lap in progress,
                # shown as 0. Set only by the scanning code itself - the
                # count used to be kept by the /scheduler page's polling, so
                # a lap that started while the page was closed was never
                # counted and opening the page mid-fetch showed a wrong or
                # stuck number.
                'sweep_started_at': None,
                # Caps the displayed "Due Now" number while a scan is in
                # flight, so it can only fall (as fetches complete) rather
                # than also rising (as new series cross their own interval
                # mid-scan) - the two effects landing on the same number at
                # once is what reads as "not really decreasing". Captured
                # fresh the moment a scan starts, cleared the moment it
                # ends so the display re-syncs to the true live count
                # (which may jump up) while nothing is actively fetching.
                'due_count_ceiling': None,
                # Set by cancel_status(). While True, get_status_summary()
                # forces Due Now/Left to Fetch/scanning/progress to 0 for
                # this status regardless of live state. Purely a DISPLAY
                # override - cleared the moment this status next actually
                # starts scanning (manual or background), same as before.
                # It is NOT what protects against stale completions (see
                # scan_generation below) - a bool can't tell "this old run"
                # apart from "a newer run that already started", which is
                # exactly the gap that let a straggling completion from an
                # already-cancelled run get miscounted into whatever scan
                # was active by the time it finally finished.
                'cancelled': False,
                # Bumped every time a fresh scan starts for this status
                # (background tick or manual Scan Now) AND on every
                # cancel_status() call. Each tick/run captures its own
                # generation number locally and compares it against the
                # live value before applying any completion to shared
                # state - a completion whose captured generation no longer
                # matches is from a superseded run (cancelled, or simply an
                # old tick that's still draining an unkillable in-flight
                # fetch) and is ignored, no matter what's running now. This
                # is what actually prevents cross-run bleed; 'cancelled'
                # alone can't, since it gets cleared as soon as anything
                # new starts.
                'scan_generation': 0,
            }
            for status in ('reading', 'plan_to_read', 'on_hold', 'dropped', 'completed')
        }
        # Futures currently submitted for each status, so cancel_status()
        # can cancel the ones that haven't started running yet (a queued
        # Future can be cancelled outright; one already mid-fetch can't be
        # force-killed - no cross-thread interrupt in Python - so it just
        # finishes naturally in the background, its result ignored because
        # 'cancelled' is checked before that status's state gets updated).
        self._active_futures = {
            status: set()
            for status in ('reading', 'plan_to_read', 'on_hold', 'dropped', 'completed')
        }
        # Source Sites' "check series" runs: {source_type: {'current', 'total'}}
        # while one is running (scan_site_series_now)
        self._site_scans = {}
        self._site_scans_lock = threading.Lock()

    def _cleanup_logs(self):
        """Background thread to cleanup old activity logs every 24 hours."""
        while self.active:
            try:
                from .activity_logger import cleanup_old_logs
                cleanup_old_logs()
                # Sleep for 24 hours
                time.sleep(86400)
            except Exception as e:
                print(f"[Cleanup] Error: {e}")
                time.sleep(3600)  # Retry in 1 hour on error

    def _get_browser_lane_series_ids(self, source_type):
        """Series ids with at least one source of this type. The Kagane browser
        client (camoufox_kagane.py) is a singleton with its own internal
        lock serializing every fetch (each can take up to ~40s waiting out
        a Cloudflare challenge) - submitting several to the general 8-way
        pool just wastes worker slots blocked on that lock instead of doing
        real parallel work for the other trackers, so these get routed to
        their own single-worker lane instead. Comix's browser client
        (camoufox_comix.py) is serialized the same way and gets a lane of
        its own (source_type='comix'), so the two browsers don't queue
        behind each other."""
        from .site_pause import is_paused
        if is_paused(source_type):
            return set()  # not fetched at all - no reason to queue them one at a time
        conn = get_db()
        cursor = conn.cursor()
        cursor.execute("SELECT DISTINCT series_id FROM series_sources WHERE source_type = ?", (source_type,))
        ids = {r[0] for r in cursor.fetchall()}
        release_db(conn)
        return ids

    @staticmethod
    def _count_unswept(last_checks, since):
        """How many of these last_check values (ISO strings or None) are
        older than `since`, i.e. haven't been fetched this lap yet."""
        count = 0
        for last_check in last_checks:
            if not last_check or datetime.fromisoformat(last_check.replace('Z', '+00:00')) < since:
                count += 1
        return count

    def get_check_interval(self, status):
        intervals = {
            'reading': 1800,
            'plan_to_read': 10800,
            'on_hold': 86400,
            'dropped': 604800,
            'completed': 604800
        }
        return intervals.get(status, 604800)

    # Lower number = scanned first. A freshly bulk-imported library (or a
    # restart after being offline a while) can put hundreds/thousands of
    # series in "due" state simultaneously (every series starts with
    # last_check=NULL, which is always due); without this, the time-sensitive
    # "reading" tier would just wait behind whatever order the DB happens to
    # return, potentially for a long time.
    STATUS_SCAN_PRIORITY = {
        'reading': 0,
        'on_hold': 1,
        'plan_to_read': 2,
        'dropped': 3,
        'completed': 3,
    }

    # Series are scanned this many at a time per tick (each series itself
    # already fans out to its own sources concurrently inside scan_series).
    # At ~1.5-2s per series scanned one at a time, a status whose series all
    # share a last_check timestamp (e.g. right after a restart) could take
    # longer to clear than its own check interval, permanently falling
    # behind - 8-way concurrency here keeps a few hundred series comfortably
    # inside a single 60s tick instead of dribbling out over many ticks.
    CONCURRENT_SCAN_WORKERS = 8

    # Most series other than "reading" scanned per tick; the rest wait for
    # the next one. Whatever gets thousands due at once (a restart, a slow
    # tick) would otherwise be sent out as one long burst - ~3,000 requests to
    # each of MangaDex and Atsumaru, every 3 hours from then on since they
    # all fall due together again - with "reading" stuck waiting behind it.
    # Plan to Read needs ~10 a minute to be done every 3 hours; this gives
    # about twice that.
    MAX_OTHER_SERIES_PER_TICK = 60

    def _run(self):
        from .database import get_db, release_db  # Ensure consistent import
        while self.active:
            try:
                conn = get_db()
                cursor = conn.cursor()
                cursor.execute("SELECT id, status, last_check FROM series")
                series_list = cursor.fetchall()
                release_db(conn)

                now = datetime.now(timezone.utc)

                due = []
                for (sid, status, last_check) in series_list:
                    if last_check:
                        last = datetime.fromisoformat(last_check.replace('Z', '+00:00'))
                        next_check = last + timedelta(seconds=self.get_check_interval(status))
                        if now < next_check:
                            continue
                    due.append((sid, status, last_check))

                # Reading first, then most-overdue within the same status
                # (NULL last_check -- never checked -- sorts as oldest).
                due.sort(key=lambda row: (
                    self.STATUS_SCAN_PRIORITY.get(row[1], 4),
                    row[2] or ''
                ))
                reading = [row for row in due if row[1] == 'reading']
                others = [row for row in due if row[1] != 'reading']
                due = reading + others[:self.MAX_OTHER_SERIES_PER_TICK]

                # Snapshot this tick's batch size per status for the
                # /scheduler page's progress bar. Scoped to just this tick -
                # see the __init__ comment on background_* for why. Skip any
                # status a manual Scan Now already owns, so this doesn't
                # corrupt or prematurely end that run.
                due_counts_by_status = {}
                for _, status, _ in due:
                    due_counts_by_status[status] = due_counts_by_status.get(status, 0) + 1
                last_checks_by_status = {}
                for _, status, last_check in series_list:
                    last_checks_by_status.setdefault(status, []).append(last_check)

                # Each status due this tick gets its own generation number,
                # captured locally - see __init__'s comment on
                # scan_generation for why a boolean 'cancelled' flag alone
                # isn't enough to protect against a completion that's still
                # trickling in from an already-superseded run.
                tick_generation = {}
                with self._status_lock:
                    for status, state in self._status_state.items():
                        if state['manual_scanning']:
                            continue
                        count = due_counts_by_status.get(status, 0)
                        state['background_scanning'] = count > 0
                        state['background_progress_current'] = 0
                        state['background_progress_total'] = count
                        if count > 0:
                            # A fresh tick's worth of work for this status is
                            # about to start - a prior cancel_status() call
                            # only meant "stop what was happening then", not
                            # "never scan this status again".
                            state['cancelled'] = False
                            state['scan_generation'] += 1
                            self._active_futures[status] = set()
                            # Start a new lap unless one is still under way
                            # (series left over from it are simply part of
                            # this tick's due batch).
                            if state['sweep_started_at'] is None or not self._count_unswept(
                                    last_checks_by_status.get(status, []), state['sweep_started_at']):
                                state['sweep_started_at'] = now
                        tick_generation[status] = state['scan_generation']

                kagane_ids = self._get_browser_lane_series_ids('kagane')
                comix_ids = self._get_browser_lane_series_ids('comix')

                tick_start = time.time()
                submitted = 0
                with concurrent.futures.ThreadPoolExecutor(max_workers=self.CONCURRENT_SCAN_WORKERS) as executor, \
                     concurrent.futures.ThreadPoolExecutor(max_workers=1) as kagane_executor, \
                     concurrent.futures.ThreadPoolExecutor(max_workers=1) as comix_executor:
                    future_to_item = {}
                    for sid, status, last_check in due:
                        if not self.active:
                            break
                        pool = kagane_executor if sid in kagane_ids else comix_executor if sid in comix_ids else executor
                        future = pool.submit(self.scan_series, sid)
                        future_to_item[future] = (sid, status)
                        if status in self._active_futures:
                            with self._status_lock:
                                self._active_futures[status].add(future)
                        submitted += 1

                    for future in concurrent.futures.as_completed(future_to_item):
                        sid, status = future_to_item[future]
                        with self._status_lock:
                            current_gen = self._status_state[status]['scan_generation'] \
                                if status in self._status_state else None
                        if current_gen != tick_generation.get(status):
                            # This tick's generation for this status has
                            # moved on (cancelled, or superseded by a manual
                            # scan) since this future was submitted - it's
                            # stale, ignore it regardless of what's running
                            # now.
                            continue
                        try:
                            future.result()
                        except Exception as e:
                            # scan_series() catches its own errors, so this is
                            # only for something unexpected escaping it (a
                            # cancelled-before-it-started future also raises
                            # here, harmlessly, as CancelledError).
                            print(f"[Scheduler] Unhandled error during concurrent scan: {e}")
                        if status in self._status_state:
                            with self._status_lock:
                                state = self._status_state[status]
                                if state['scan_generation'] != tick_generation.get(status):
                                    continue
                                state['last_scanned_at'] = \
                                    datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
                                if state['background_scanning']:
                                    state['background_progress_current'] += 1

                # This tick's batch is fully processed (the as_completed loop
                # above only returns once every submitted future is done) -
                # clear background_scanning so the progress bar disappears
                # between ticks instead of sitting at "N / N" until the next
                # one starts. Leaves manual Scan Now runs alone.
                with self._status_lock:
                    for status, state in self._status_state.items():
                        if state['manual_scanning']:
                            continue
                        state['background_scanning'] = False
                        state['background_progress_current'] = 0
                        state['background_progress_total'] = 0

                if submitted:
                    print(f"[Scheduler] Tick scanned {submitted} due series in "
                          f"{time.time() - tick_start:.1f}s ({self.CONCURRENT_SCAN_WORKERS} workers)")

                time.sleep(60)
            except Exception as e:
                print(f"[Scheduler] Background error: {e}")
                from .database import release_leaked_db
                release_leaked_db()
                time.sleep(60)

    def _update_last_check(self, series_id, conn):
        timestamp = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
        cursor = conn.cursor()
        cursor.execute("UPDATE series SET last_check = ? WHERE id = ?", (timestamp, series_id))

    def _process_chapters(self, series_id, chapters, conn, bump_last_check=True):
        """Store a series' merged chapter list. bump_last_check=False leaves
        its last_check alone (a check of a single site: the series' other
        sources weren't fetched, so it isn't any less due)."""
        cursor = conn.cursor()
        now = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
        # Only touch the rows that changed. Nearly every scan finds the same
        # list as last time, and rewriting all of a series' chapters on each
        # of the ~20-30k scans a day was ~15 GB/day of disk writes for a
        # 32 MB database. Rows are compared on every stored column; readers
        # sort by chapter_number, so which row ids survive doesn't matter.
        # volume/raw_chapter are TEXT columns: SQLite stores a number given
        # for them as its text (Comix's volume 3.0 comes back "3.0"), so
        # compare them as text too or such rows would never match.
        def as_text(v):
            return v if v is None or isinstance(v, str) else str(v)
        wanted = Counter(
            (
                as_text(ch.get('volume')),
                as_text(ch.get('raw_chapter', str(ch['chapter_number']))),
                ch['chapter_number'],
                ch['release_date'],
                ch['chapter_url'],
                int(ch.get('is_oneshot', False)),
                ch.get('source_type'),
                ch.get('provider'),
            )
            for ch in chapters
        )
        cursor.execute("""
            SELECT id, volume, raw_chapter, chapter_number, release_date,
                   chapter_url, is_oneshot, source_type, provider
            FROM chapters WHERE series_id = ?
        """, (series_id,))
        stale_ids = []
        for row in cursor.fetchall():
            key = (row[1], row[2], row[3], row[4], row[5], int(row[6] or 0), row[7], row[8])
            if wanted[key] > 0:
                wanted[key] -= 1
            else:
                stale_ids.append(row[0])
        if stale_ids:
            cursor.executemany("DELETE FROM chapters WHERE id = ?", [(i,) for i in stale_ids])
        new_rows = [(series_id, *key) for key, n in wanted.items() for _ in range(n)]
        if new_rows:
            cursor.executemany("""
                INSERT INTO chapters (
                    series_id, volume, raw_chapter, chapter_number,
                    release_date, chapter_url, is_oneshot, source_type, provider
                ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """, new_rows)
        if chapters:
            latest_ch = max(ch['chapter_number'] for ch in chapters)
            latest_release = max(
                (ch['release_date'] for ch in chapters
                 if ch['chapter_number'] == latest_ch and ch['release_date']),
                default=''
            )
            cursor.execute("""
                UPDATE series
                SET latest_chapter = ?, latest_release = ?, total_chapters = ?, last_check = COALESCE(?, last_check)
                WHERE id = ?
            """, (
                latest_ch,
                latest_release,
                len(chapters),
                now if bump_last_check else None,
                series_id
            ))
        else:
            # No chapters left (e.g. the only source that had any was just
            # removed): reset the latest-chapter columns too, the way a
            # series that never had chapters stores them - otherwise the old
            # source's "Ch. 116" lingers in Series Settings with nothing behind it.
            cursor.execute("""
                UPDATE series
                SET latest_chapter = NULL, latest_release = NULL, total_chapters = 0, last_check = COALESCE(?, last_check)
                WHERE id = ?
            """, (now if bump_last_check else None, series_id))
        conn.commit()

    def _fetch_source_chapters(self, source, series_id=None, force_related=False):
        """Fetch the chapter list for a single source, plus its publication
        status when that's worth having: (chapters, status), where status is
        None if the source isn't primary or doesn't report one. Runs on a
        worker thread from scan_series's ThreadPoolExecutor -- raises on
        failure so the caller's future.result() surfaces the error
        per-source. MangaDex and Atsumaru also report the series' related
        series (sequels, spin-offs...), recorded for the Add modal's Related
        list (related_series.py) - from requests made anyway, except for a
        MangaDex source that isn't primary: one extra request, once a day
        (or whenever force_related - a check asked for by hand)."""
        source_url = source['source_url']
        source_type = source['source_type']

        print(f"[Scheduler] Fetching from {source_type}: {source_url}")

        if source_type == 'mangadex':
            manga_id = extract_manga_id(source_url)
            if not manga_id:
                return None, None
            chapters = get_latest_chapters(manga_id, limit=100)
            status = None
            if source.get('is_primary') or (series_id and (force_related or related_series.needs_check(series_id, 'mangadex'))):
                # The chapter feed doesn't carry the status, so it's one extra
                # request - made for a primary source, the only one whose
                # status is used, and the same request returns the related
                # series. A hiccup here must not throw away the chapters.
                try:
                    reported, related = get_status_and_related(manga_id)
                    if source.get('is_primary'):
                        status = reported
                    if series_id:
                        related_series.record(series_id, 'mangadex', related)
                except Exception as status_error:
                    print(f"[Scheduler] Couldn't read MangaDex status for {manga_id}: {status_error}")
            return chapters, status
        elif source_type == 'kagane':
            kagane_id = extract_series_id(source_url)
            if not kagane_id:
                return None, None
            kagane_info = get_series_info(kagane_id)
            return (kagane_info['chapters'], kagane_info.get('status')) if kagane_info else (None, None)
        elif source_type == 'atsu':
            atsu_id = atsu_tracker.extract_series_id(source_url)
            if not atsu_id:
                return None, None
            atsu_info = atsu_tracker.get_series_info(atsu_id)
            if not atsu_info:
                return None, None
            if series_id:
                related_series.record(series_id, 'atsu', atsu_info.get('related'))
            # A third value flags an empty list that the user's bans caused
            return atsu_info['chapters'], atsu_info.get('status'), atsu_info.get('all_banned', False)
        elif source_type == 'asura':
            asura_id = asura_tracker.extract_series_id(source_url)
            if not asura_id:
                return None, None
            asura_info = asura_tracker.get_series_info(asura_id)
            return (asura_info['chapters'], asura_info.get('status')) if asura_info else (None, None)
        elif source_type == 'hive':
            hive_id = hive_tracker.extract_series_id(source_url)
            if not hive_id:
                return None, None
            hive_info = hive_tracker.get_series_info(hive_id)
            return (hive_info['chapters'], hive_info.get('status')) if hive_info else (None, None)
        elif source_type == 'flame':
            flame_id = flame_tracker.extract_series_id(source_url)
            if not flame_id:
                return None, None
            flame_info = flame_tracker.get_series_info(flame_id)
            return (flame_info['chapters'], flame_info.get('status')) if flame_info else (None, None)
        elif source_type == 'thunder':
            thunder_id = thunder_tracker.extract_series_id(source_url)
            if not thunder_id:
                return None, None
            thunder_info = thunder_tracker.get_series_info(thunder_id)
            return (thunder_info['chapters'], thunder_info.get('status')) if thunder_info else (None, None)
        elif source_type == 'comix':
            comix_id = comix_tracker.extract_series_id(source_url)
            if not comix_id:
                return None, None
            comix_info = comix_tracker.get_series_info(comix_id)
            return (comix_info['chapters'], comix_info.get('status')) if comix_info else (None, None)
        return None, None

    def _update_source_status(self, series_id, status):
        """Store the primary source's publication status on the series (the
        value the Publication Status filter reads). The trackers report
        'plan_to_read' for a status they don't recognise - that says nothing
        about the series, so it never replaces a status already stored."""
        if not status or status == 'plan_to_read':
            return
        conn = get_db()
        try:
            cursor = conn.cursor()
            cursor.execute(
                "UPDATE series SET source_status = ? "
                "WHERE id = ? AND (source_status IS NULL OR source_status != ?)",
                (status, series_id, status)
            )
            if cursor.rowcount:
                print(f"[Scheduler] Series {series_id}: publication status is now {status}")
        finally:
            release_db(conn)

    @staticmethod
    def _merge_chapters(all_chapters, primary_source=None):
        """
        Deduplicate every source's chapters by chapter_number, sorted.

        The primary source's copy of a chapter always wins, so its links
        are the ones used wherever it has the chapter; other sources only
        fill in chapter numbers the primary doesn't have. Among candidates
        of equal standing (several non-primary sources, or one source's
        own repost duplicates) the most recent one wins outright - both
        its link and its own release_date - so a different source picking
        up the latest chapter correctly updates last-release to that
        source's date.

        The "use the earliest date" smoothing only applies *within* a
        single source's own repost duplicates (e.g. a second Atsumaru
        scanlator group reposting a chapter that's been out for a while
        under the same chapter number) so that repost can't make an
        already-released chapter look freshly dropped - it must not reach
        across sources, or a source with an earlier (or just
        differently-timestamped) copy can hijack last-release even when a
        different source's copy is the one actually chosen.
        """
        def is_primary(ch):
            if not primary_source:
                return False
            if ch.get('source_id') is not None:
                return ch['source_id'] == primary_source['id']
            # Chapter Fixes overrides carry no source_id, only the type.
            return ch.get('source_type') == primary_source['source_type']

        def date_rank(ch):
            # Undated, then dated only by when it went up on the site (Kagane
            # without a published date - later than the real release for a
            # mirrored backlog), then a real release date.
            date = ch.get('release_date') or ''
            return (0 if not date else 1 if ch.get('date_is_upload') else 2), date

        def is_newer(ch, existing):
            # Safe comparison: treat None/empty as oldest; on a tie (both
            # undated, or the new one undated) keep the existing one. A real
            # date beats an upload date whatever the two dates are.
            return bool(ch.get('release_date')) and date_rank(ch) > date_rank(existing)

        merged_chapters = {}
        # What the merge would pick ignoring the primary preference - only
        # used to borrow a release date when the primary's copy has none
        # (Kagane often reports no dates), so preferring the primary's link
        # doesn't blank out a date another source knows.
        newest_by_date = {}
        earliest_dates = {}
        for ch in all_chapters:
            ch_num = ch['chapter_number']
            ch_date = ch.get('release_date') or ''
            dkey = (ch['source_type'], ch_num)
            if ch_date and (dkey not in earliest_dates or ch_date < earliest_dates[dkey]):
                earliest_dates[dkey] = ch_date

            if ch_num not in newest_by_date or is_newer(ch, newest_by_date[ch_num]):
                newest_by_date[ch_num] = ch

            if ch_num not in merged_chapters:
                merged_chapters[ch_num] = ch
                continue

            existing = merged_chapters[ch_num]
            # A down source's carried-over copy only fills a gap: any copy
            # from a source that answered this scan wins over it.
            if bool(ch.get('stale')) != bool(existing.get('stale')):
                if existing.get('stale'):
                    merged_chapters[ch_num] = ch
                continue
            if is_primary(ch) != is_primary(existing):
                if is_primary(ch):
                    merged_chapters[ch_num] = ch
                continue

            # Keep the one with the most recent release date
            if is_newer(ch, existing):
                if existing.get('release_date'):
                    print(f"[Scheduler] Ch.{ch_num}: Using {ch['source_type']} "
                          f"(newer: {ch_date} vs {existing['release_date']})")
                merged_chapters[ch_num] = ch

        for ch_num, ch in merged_chapters.items():
            dkey = (ch['source_type'], ch_num)
            fallback = newest_by_date[ch_num]
            if dkey not in earliest_dates or (ch.get('date_is_upload') and date_rank(fallback)[0] == 2):
                # Borrow the date from another source: the chosen copy has
                # none, or only an upload date where another knows the real one
                dkey = (fallback['source_type'], ch_num)
                ch['date_is_upload'] = fallback.get('date_is_upload', False)
            if dkey in earliest_dates:
                ch['release_date'] = earliest_dates[dkey]

        final_chapters = list(merged_chapters.values())
        final_chapters.sort(key=lambda x: x['chapter_number'])
        return final_chapters

    def scan_series(self, series_id, force_related=False, only_source_type=None):
        """
        Scan all sources for a series and merge chapters.
        Fix for Bug #2: Now properly merges chapters from multiple sources.
        force_related: re-read its related series from every source now,
        for a check asked for by hand (see _fetch_source_chapters).
        only_source_type: fetch just this site's source (Source Sites'
        "check series"); the others keep what they supplied last time and
        the series' last_check is left alone.
        Sources of a site paused on the Scheduler page (site_pause.py) are
        never fetched: they keep what they supplied last time, unchanged.
        """
        from .site_pause import is_paused, SitePaused
        bump = only_source_type is None
        try:
            from .database import get_series_sources, get_db, release_db
            
            # Get all sources for this series
            sources = get_series_sources(series_id)
            
            if not sources:
                print(f"[Scheduler] No sources found for series {series_id}")
                # *** FIX: Try to fetch from legacy source_url column ***
                conn_legacy = get_db()
                cursor_legacy = conn_legacy.cursor()
                cursor_legacy.execute("SELECT source_url FROM series WHERE id = ?", (series_id,))
                row = cursor_legacy.fetchone()
                release_db(conn_legacy)
                
                if row and row[0]:
                    print(f"[Scheduler] Found legacy source_url, creating source entry...")
                    # Create missing source entry
                    from .database import add_source_to_series
                    source_url = row[0]
                    source_type = 'mangadex' if 'mangadex.org' in source_url else 'kagane' if is_kagane_url(source_url) else 'atsu' if 'atsu.moe' in source_url else 'asura' if 'asurascans.com' in source_url else 'hive' if 'hivetoons.org' in source_url else 'flame' if 'flamecomics.xyz' in source_url else 'thunder' if 'en-thunderscans.com' in source_url else 'comix' if 'comix.to' in source_url else 'unknown'
                    add_source_to_series(series_id, source_url, source_type, is_primary=True)
                    # Retry getting sources
                    sources = get_series_sources(series_id)
                
                if not sources:
                    # Still counts as checked, or it stays due forever and
                    # its status's lap never finishes.
                    if bump:
                        conn_none = get_db()
                        try:
                            self._update_last_check(series_id, conn_none)
                        finally:
                            release_db(conn_none)
                    return

            # Not fetched this time: a paused site's sources, and every other
            # site's when checking only one
            skipped = [s for s in sources
                       if is_paused(s['source_type'])
                       or (only_source_type and s['source_type'] != only_source_type)]
            if len(skipped) == len(sources):
                # Nothing to fetch - the chapters stay exactly as they are.
                # Still counts as checked, or it stays due every tick.
                if bump:
                    conn_none = get_db()
                    try:
                        self._update_last_check(series_id, conn_none)
                    finally:
                        release_db(conn_none)
                return

            all_chapters = []
            successful_sources = 0
            sources_reached = 0  # fetch didn't raise, whether or not it returned chapters
            reached_ids = set()
            primary_status = None  # publication status reported by the primary source

            # The chapters each source supplied last time. A source that had
            # chapters and now reports none is far more likely broken (a
            # failed chapter-list request, a page-format change its parser
            # doesn't match) than emptied, so its stored chapters are kept
            # and it counts as a failure (Source Alerts) instead of the
            # series silently losing every chapter.
            previous_by_source = {}
            conn_prev = get_db()
            try:
                cursor_prev = conn_prev.cursor()
                cursor_prev.execute("""
                    SELECT chapter_number, volume, raw_chapter, release_date,
                           chapter_url, is_oneshot, source_type, provider
                    FROM chapters WHERE series_id = ? AND source_type IS NOT NULL
                """, (series_id,))
                for row in cursor_prev.fetchall():
                    previous_by_source.setdefault(row[6], []).append({
                        'chapter_number': row[0], 'volume': row[1], 'raw_chapter': row[2],
                        'release_date': row[3], 'chapter_url': row[4],
                        'is_oneshot': bool(row[5]), 'source_type': row[6], 'provider': row[7],
                    })
            finally:
                release_db(conn_prev)

            def keep_unfetched(source):
                # What a source not fetched this time supplied last time,
                # as it was (not marked stale: nothing says it's out of
                # date), and it keeps its place as primary
                for ch in previous_by_source.get(source['source_type']) or []:
                    ch['source_id'] = source['id']
                    ch['source_url'] = source['source_url']
                    all_chapters.append(ch)
                reached_ids.add(source['id'])

            for source in skipped:
                keep_unfetched(source)
            skipped_ids = {s['id'] for s in skipped}

            # Fetch chapters from all sources concurrently instead of one at a
            # time -- each source is an independent network call, and the
            # merge step below is already order-independent (it compares
            # release dates rather than relying on iteration order).
            with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, len(sources) - len(skipped))) as executor:
                future_to_source = {
                    executor.submit(self._fetch_source_chapters, source, series_id, force_related): source
                    for source in sources if source['id'] not in skipped_ids
                }
                from .database import record_source_success, record_source_failure

                for future in concurrent.futures.as_completed(future_to_source):
                    source = future_to_source[future]
                    source_type = source['source_type']
                    try:
                        result = future.result()
                        chapters, status = result[0], result[1]
                        emptied_by_bans = len(result) > 2 and result[2]
                    except SitePaused:
                        # Paused while this scan was under way
                        keep_unfetched(source)
                        continue
                    except Exception as source_error:
                        print(f"[Scheduler] Error fetching from {source_type}: {source_error}")
                        try:
                            record_source_failure(source['id'], str(source_error))
                        except Exception:
                            pass
                        # Down (outage, Cloudflare...): keep what it supplied
                        # last time so its chapters don't vanish, but marked
                        # stale - any working source's copy of a chapter wins
                        # over it in the merge, primary or not.
                        for ch in previous_by_source.get(source_type) or []:
                            ch['source_id'] = source['id']
                            ch['source_url'] = source['source_url']
                            ch['stale'] = True
                            all_chapters.append(ch)
                        # Kagane already logs its own scan failures (with
                        # more specific context) inside camoufox_kagane.py's
                        # browser client, several layers below this - only
                        # MangaDex/Atsu/Asura had no /errors visibility at
                        # all for an ongoing source failure, just the
                        # Source Alerts bell above.
                        if source_type != 'kagane':
                            try:
                                from .error_logger import log_error
                                conn_title = get_db()
                                cursor_title = conn_title.cursor()
                                cursor_title.execute("SELECT title FROM series WHERE id = ?", (series_id,))
                                row_title = cursor_title.fetchone()
                                release_db(conn_title)
                                title = row_title[0] if row_title else f"Series #{series_id}"
                                log_error(source['source_url'], str(source_error), series_title=title)
                            except Exception:
                                pass
                        continue

                    previous = previous_by_source.get(source_type)
                    if emptied_by_bans:
                        # Every provider/link of this source is banned for
                        # the series: drop its chapters so the other sources
                        # supply them, rather than keeping the banned ones.
                        print(f"[Scheduler] Every {source_type} chapter is banned for series {series_id} - "
                              f"using the other sources")
                    elif not chapters and previous:
                        print(f"[Scheduler] {source_type} returned no chapters for series {series_id} "
                              f"(had {len(previous)}) - keeping the stored ones")
                        try:
                            record_source_failure(
                                source['id'],
                                f"Returned no chapters (had {len(previous)}) - kept the stored ones"
                            )
                        except Exception:
                            pass
                        for ch in previous:
                            ch['source_id'] = source['id']
                            ch['source_url'] = source['source_url']
                            ch['stale'] = True
                        all_chapters.extend(previous)
                        continue

                    try:
                        record_source_success(source['id'])
                    except Exception:
                        pass
                    try:
                        # Lifts an acknowledged outage once this link is back
                        from .error_logger import note_source_ok
                        note_source_ok(source['source_url'])
                    except Exception:
                        pass
                    sources_reached += 1
                    reached_ids.add(source['id'])
                    if source.get('is_primary') and status:
                        primary_status = status

                    if chapters:
                        try:
                            # The site works - clears a "down" from the last site check
                            from .site_health import note_site_ok
                            note_site_ok(source_type)
                        except Exception:
                            pass
                        # Tag chapters with source info
                        for ch in chapters:
                            ch['source_id'] = source['id']
                            ch['source_type'] = source_type
                            ch['source_url'] = source['source_url']
                        all_chapters.extend(chapters)
                        successful_sources += 1
                        print(f"[Scheduler] Got {len(chapters)} chapters from {source_type}")
                    else:
                        print(f"[Scheduler] No chapters from {source_type}")

            print(f"[Scheduler] Total raw chapters: {len(all_chapters)} from {successful_sources} sources")

            # The series' publication status follows its primary source. Done
            # before the chapter merge below (which can return early) since it
            # doesn't depend on there being any chapters.
            if primary_status:
                try:
                    self._update_source_status(series_id, primary_status)
                except Exception as status_error:
                    print(f"[Scheduler] Couldn't update publication status for series {series_id}: {status_error}")

            # Apply user corrections (ban a specific bad link, or
            # replace/inject a chapter) before merging. Runs regardless of
            # fetch success so a manual-only chapter still shows up even
            # during a total source outage. Bans target one exact
            # chapter_url rather than "this source's copy of this chapter
            # number" - a source like Atsumaru can have more than one
            # scanlator group's link for the same chapter number, and
            # banning one must not take the other down with it.
            from .database import get_chapter_overrides, set_chapter_override_providers
            overrides = get_chapter_overrides(series_id)
            if overrides:
                # This scan sees every live link with its provider (banned
                # links included, as they're only dropped below) - note on
                # each correction who its link belongs to, for the Fixes page.
                provider_by_url = {
                    ch['chapter_url']: ch['provider']
                    for ch in all_chapters if ch.get('chapter_url') and ch.get('provider')
                }
                # A banned Atsumaru link usually isn't among the chapters
                # returned (only one posting per chapter is), but the fetch
                # just saw it - ask the tracker.
                for o in overrides:
                    if o['source_type'] == 'atsu' and o['chapter_url'] and o['chapter_url'] not in provider_by_url:
                        seen = atsu_tracker.posting_provider(o['chapter_url'])
                        if seen:
                            provider_by_url[o['chapter_url']] = seen
                provider_updates = {
                    o['id']: provider_by_url[o['chapter_url']]
                    for o in overrides
                    if o['chapter_url'] in provider_by_url and o.get('provider') != provider_by_url[o['chapter_url']]
                }
                if provider_updates:
                    try:
                        set_chapter_override_providers(provider_updates)
                    except Exception as provider_err:
                        print(f"[Scheduler] Couldn't store correction providers for {series_id}: {provider_err}")
                banned_urls = {o['chapter_url'] for o in overrides if o['is_banned'] and o['chapter_url']}
                if banned_urls:
                    all_chapters = [
                        ch for ch in all_chapters
                        if ch['chapter_url'] not in banned_urls
                    ]
                for o in overrides:
                    if o['is_banned']:
                        continue
                    key = (o['source_type'], o['chapter_number'])
                    live_entries = [
                        ch for ch in all_chapters
                        if (ch['source_type'], ch['chapter_number']) == key
                    ]
                    all_chapters = [
                        ch for ch in all_chapters
                        if (ch['source_type'], ch['chapter_number']) != key
                    ]
                    # An override fixes the *link*; it shouldn't permanently
                    # freeze whatever release_date happened to be known at
                    # the moment it was saved. A source can report a
                    # chapter before it's finished timestamping it (e.g.
                    # AsuraScans briefly returning no date for a just-posted
                    # chapter) - prefer whatever this scan's live fetch says
                    # now, falling back to the override's stored date only
                    # if the source doesn't currently report this chapter
                    # at all, so the date self-heals on a later scan instead
                    # of staying blank forever.
                    live_release_date = next(
                        (e['release_date'] for e in live_entries if e.get('release_date')), None
                    )
                    all_chapters.append({
                        'chapter_number': o['chapter_number'],
                        'volume': o['volume'],
                        'raw_chapter': o['raw_chapter'] or str(o['chapter_number']),
                        'release_date': live_release_date or o['release_date'],
                        'chapter_url': o['chapter_url'],
                        'is_oneshot': o['is_oneshot'],
                        'provider': provider_by_url.get(o['chapter_url']) or o.get('provider'),
                        'source_id': None,
                        'source_type': o['source_type'],
                        'source_url': None,
                    })

            if sources_reached == 0 and not overrides:
                # Every source is down: nothing new is known, so the stored
                # chapters stay exactly as they are (links included).
                if bump:
                    conn = get_db()
                    try:
                        self._update_last_check(series_id, conn)
                    finally:
                        release_db(conn)
                return

            # *** FIX: Improved chapter merging logic ***
            if not all_chapters:
                conn = get_db()
                try:
                    if sources_reached == 0:
                        # Every source failed to fetch (outage, Cloudflare
                        # block, etc.) - this says nothing about whether
                        # chapters still exist, so don't touch them.
                        if bump:
                            self._update_last_check(series_id, conn)
                    else:
                        # At least one source was actually reached and
                        # confirmed zero chapters - a legitimate empty
                        # result (e.g. a source with chapters was just
                        # removed and the remaining ones have none), not a
                        # failure. Clear stale chapters instead of leaving
                        # orphaned rows behind forever.
                        self._process_chapters(series_id, [], conn, bump_last_check=bump)
                finally:
                    release_db(conn)
                return
            
            # The primary's links win the merge - unless it's down, then the
            # next working source (oldest added first) stands in for it
            # until it's back.
            primary = (next((s for s in sources if s['id'] in reached_ids), None)
                       or next((s for s in sources if s.get('is_primary')), None))
            final_chapters = self._merge_chapters(all_chapters, primary)
            
            print(f"[Scheduler] Final merged chapters: {len(final_chapters)}")
            
            # Save to database
            conn = get_db()
            try:
                self._process_chapters(series_id, final_chapters, conn, bump_last_check=bump)
                print(f"[Scheduler] Successfully saved {len(final_chapters)} chapters for series {series_id}")
            finally:
                release_db(conn)
                        
        except Exception as e:
            from .error_logger import log_error
            from .database import release_leaked_db
            # get_db() below would deadlock on a connection this thread
            # never released before the error
            release_leaked_db()
            try:
                conn_err = get_db()
                cursor_err = conn_err.cursor()
                cursor_err.execute("SELECT title FROM series WHERE id = ?", (series_id,))
                row_err = cursor_err.fetchone()
                title = row_err[0] if row_err else f"Series #{series_id}"
                release_db(conn_err)
            except:
                title = f"Series #{series_id}"
            log_error(
                source_url=f"series:{series_id}",
                error_message=str(e),
                series_title=title
            )
            print(f"[Scheduler] Scan error for {series_id}: {e}")

            # Still bump last_check even though this scan failed unexpectedly -
            # otherwise a series that keeps throwing (bad data, a bug in a
            # tracker module, etc.) stays permanently "due", gets retried
            # every single tick forever, and pins the /scheduler page's
            # "next fetch" countdown at "Due now" indefinitely even though
            # every other series in its status is scanning normally.
            try:
                conn_fail = get_db()
                try:
                    self._update_last_check(series_id, conn_fail)
                finally:
                    release_db(conn_fail)
            except Exception as update_err:
                print(f"[Scheduler] Failed to update last_check after scan error for {series_id}: {update_err}")


    def get_status_summary(self):
        """Per-reading-status fetch info for the /scheduler page: how many
        series are due right now ("Due Now"), how many still haven't been
        fetched this sweep of the whole status ("Left to Fetch"), when the
        next one comes due, and any live scan-now progress."""
        from .database import get_db, release_db

        conn = get_db()
        cursor = conn.cursor()
        cursor.execute("SELECT id, status, last_check FROM series")
        rows = cursor.fetchall()
        release_db(conn)

        now = datetime.now(timezone.utc)
        rows_by_status = {status: [] for status in self._status_state}
        for sid, status, last_check in rows:
            if status in rows_by_status:
                rows_by_status[status].append(last_check)

        result = {}
        with self._status_lock:
            for status, entries in rows_by_status.items():
                interval = self.get_check_interval(status)
                due_count = 0
                soonest_due_at = None
                for last_check in entries:
                    if last_check:
                        last = datetime.fromisoformat(last_check.replace('Z', '+00:00'))
                        due_at = last + timedelta(seconds=interval)
                    else:
                        due_at = now  # never checked -- due immediately
                    if due_at <= now:
                        due_count += 1
                    if soonest_due_at is None or due_at < soonest_due_at:
                        soonest_due_at = due_at

                state = self._status_state[status]

                if state['cancelled']:
                    # Forced to 0/idle by cancel_status() until this status
                    # next actually starts scanning - skip the normal
                    # due/sweep computation entirely so a live due_count
                    # doesn't immediately re-activate the sweep on the very
                    # next poll.
                    result[status] = {
                        'total_series': len(entries),
                        'due_count': 0,
                        'left_to_fetch': 0,
                        'last_scanned_at': state['last_scanned_at'],
                        'next_due_at': soonest_due_at.isoformat().replace('+00:00', 'Z') if soonest_due_at else None,
                        'scanning': False,
                        'progress_current': 0,
                        'progress_total': 0,
                    }
                    continue

                if state['manual_scanning']:
                    scanning = True
                    progress_current = state['manual_progress_current']
                    progress_total = state['manual_progress_total']
                elif state['background_scanning']:
                    scanning = True
                    progress_current = state['background_progress_current']
                    progress_total = state['background_progress_total']
                else:
                    scanning = False
                    progress_current = 0
                    progress_total = 0

                # "Left to Fetch": series in this status not fetched since
                # the current lap started (see __init__'s sweep_started_at).
                # Read from the DB, so it's right no matter when the page
                # was opened; the lap ends once it reaches 0.
                left_to_fetch = 0
                if state['sweep_started_at'] is not None:
                    left_to_fetch = self._count_unswept(entries, state['sweep_started_at'])
                    if not left_to_fetch and not scanning:
                        state['sweep_started_at'] = None

                # "Due Now" display: a running minimum of the live due_count
                # while a scan is in flight, so it can only fall as fetches
                # complete - never rise mid-scan just because other series
                # cross their own interval in the meantime (that's the "two
                # effects landing on the same number at once" thrashing).
                # Cleared the instant nothing is scanning, so it still
                # catches back up to reality (up or down) between scans.
                if scanning:
                    if state['due_count_ceiling'] is None:
                        state['due_count_ceiling'] = due_count
                    else:
                        state['due_count_ceiling'] = min(state['due_count_ceiling'], due_count)
                    due_count_display = state['due_count_ceiling']
                else:
                    state['due_count_ceiling'] = None
                    due_count_display = due_count

                result[status] = {
                    'total_series': len(entries),
                    'due_count': due_count_display,
                    'left_to_fetch': left_to_fetch,
                    'last_scanned_at': state['last_scanned_at'],
                    'next_due_at': soonest_due_at.isoformat().replace('+00:00', 'Z') if soonest_due_at else None,
                    'scanning': scanning,
                    'progress_current': progress_current,
                    'progress_total': progress_total,
                }
        return result

    def scan_status_now(self, status):
        """Force-scan every series with this reading status right now,
        ignoring each one's normal check interval. Runs on a background
        thread so the triggering request returns immediately; progress is
        polled via get_status_summary(). Returns False if this status is
        already mid-scan (caller should refuse to start another)."""
        if status not in self._status_state:
            return False

        with self._status_lock:
            state = self._status_state[status]
            # Refuse if either a manual scan or the current background tick
            # already owns this status - avoids two scans hammering the same
            # sources at once.
            if state['manual_scanning'] or state['background_scanning']:
                return False
            state['manual_scanning'] = True
            state['manual_progress_current'] = 0
            state['manual_progress_total'] = 0
            # A fresh manual run is starting - a prior cancel_status() call
            # only meant "stop what was happening then". Bump the
            # generation so any straggling completion from an old run
            # (cancelled or otherwise superseded) can never be mistaken
            # for one of THIS run's - see __init__'s scan_generation note.
            state['cancelled'] = False
            state['scan_generation'] += 1
            my_generation = state['scan_generation']
            self._active_futures[status] = set()
            # Scan Now fetches the whole status, so it's always a fresh lap.
            state['sweep_started_at'] = datetime.now(timezone.utc)

        def _worker():
            try:
                from .database import get_db, release_db
                conn = get_db()
                cursor = conn.cursor()
                cursor.execute("SELECT id FROM series WHERE status = ?", (status,))
                series_ids = [r[0] for r in cursor.fetchall()]
                release_db(conn)

                with self._status_lock:
                    self._status_state[status]['manual_progress_total'] = len(series_ids)

                kagane_ids = self._get_browser_lane_series_ids('kagane')
                comix_ids = self._get_browser_lane_series_ids('comix')

                with concurrent.futures.ThreadPoolExecutor(max_workers=self.CONCURRENT_SCAN_WORKERS) as executor, \
                     concurrent.futures.ThreadPoolExecutor(max_workers=1) as kagane_executor, \
                     concurrent.futures.ThreadPoolExecutor(max_workers=1) as comix_executor:
                    future_to_sid = {}
                    for sid in series_ids:
                        if not self.active:
                            break
                        pool = kagane_executor if sid in kagane_ids else comix_executor if sid in comix_ids else executor
                        future = pool.submit(self.scan_series, sid)
                        future_to_sid[future] = sid
                        with self._status_lock:
                            self._active_futures[status].add(future)

                    for future in concurrent.futures.as_completed(future_to_sid):
                        sid = future_to_sid[future]
                        with self._status_lock:
                            if self._status_state[status]['scan_generation'] != my_generation:
                                continue  # superseded (cancelled, or overtaken) - ignore
                        try:
                            future.result()
                        except Exception as e:
                            print(f"[Scheduler] Unhandled error during scan_status_now('{status}'): {e}")
                        with self._status_lock:
                            if self._status_state[status]['scan_generation'] != my_generation:
                                continue
                            self._status_state[status]['manual_progress_current'] += 1
                            self._status_state[status]['last_scanned_at'] = \
                                datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
            except Exception as e:
                print(f"[Scheduler] scan_status_now('{status}') error: {e}")
            finally:
                with self._status_lock:
                    self._status_state[status]['manual_scanning'] = False

        threading.Thread(target=_worker, daemon=True).start()
        return True

    def cancel_status(self, status):
        """Cancel this status's fetching only - no other status is
        affected. Stops the whole in-progress scan (manual or background),
        not just whatever's in the currently-running batch: every series
        for this status still queued (not yet started) is cancelled
        outright, and completions arriving after this point - including
        ones already mid-fetch when cancel was clicked, which Python can't
        force-kill mid-network-call - are simply ignored instead of being
        applied to this status's state. Due Now and Left to Fetch both
        drop to 0 immediately and stay there until this status next starts
        a scan on its own (manual or the next background tick due)."""
        if status not in self._status_state:
            return False

        with self._status_lock:
            state = self._status_state[status]
            state['cancelled'] = True
            # Invalidates every future already submitted for this status,
            # including ones already mid-fetch that we can't force-kill -
            # whenever they finally complete, their captured generation
            # won't match this new value, so _run()/scan_status_now() will
            # ignore them even if a completely different scan has started
            # for this status by then. This is what actually prevents a
            # stale completion from bleeding into a later run's counters
            # (see __init__'s scan_generation note) - 'cancelled' alone
            # can't, since it gets cleared as soon as anything new starts.
            state['scan_generation'] += 1
            state['manual_scanning'] = False
            state['background_scanning'] = False
            state['manual_progress_current'] = 0
            state['manual_progress_total'] = 0
            state['background_progress_current'] = 0
            state['background_progress_total'] = 0
            state['sweep_started_at'] = None
            state['due_count_ceiling'] = None
            futures = list(self._active_futures.get(status, ()))
            self._active_futures[status] = set()

        for future in futures:
            future.cancel()  # no-op (returns False) if already running/done
        return True

    def scan_site_series_now(self, source_type):
        """Source Sites' "check series": fetch this site's source of every
        series that has one, now, and nothing else (scan_series with
        only_source_type). Background thread; progress in
        site_scan_progress(). Stops early if the site gets paused. Returns
        False if one is already running for this site, or it's paused."""
        from .site_pause import is_paused
        if is_paused(source_type):
            return False
        with self._site_scans_lock:
            if source_type in self._site_scans:
                return False
            self._site_scans[source_type] = {'current': 0, 'total': 0}

        def _worker():
            try:
                conn = get_db()
                try:
                    cursor = conn.cursor()
                    cursor.execute("SELECT DISTINCT series_id FROM series_sources WHERE source_type = ?",
                                   (source_type,))
                    series_ids = [r[0] for r in cursor.fetchall()]
                finally:
                    release_db(conn)
                with self._site_scans_lock:
                    self._site_scans[source_type]['total'] = len(series_ids)
                # All on one site: gentler than a status scan's 8 workers,
                # and one at a time for the browser-based sites
                workers = 1 if source_type in ('kagane', 'comix') else 4
                with concurrent.futures.ThreadPoolExecutor(max_workers=workers) as executor:
                    futures = [executor.submit(self._site_scan_one, source_type, sid) for sid in series_ids]
                    for future in concurrent.futures.as_completed(futures):
                        try:
                            future.result()
                        except Exception as e:
                            print(f"[Scheduler] Unhandled error during scan_site_series_now('{source_type}'): {e}")
                        with self._site_scans_lock:
                            self._site_scans[source_type]['current'] += 1
            except Exception as e:
                print(f"[Scheduler] scan_site_series_now('{source_type}') error: {e}")
            finally:
                with self._site_scans_lock:
                    self._site_scans.pop(source_type, None)

        threading.Thread(target=_worker, daemon=True).start()
        return True

    def _site_scan_one(self, source_type, series_id):
        from .site_pause import is_paused
        if not self.active or is_paused(source_type):
            return  # paused mid-run: the rest are skipped
        self.scan_series(series_id, only_source_type=source_type)

    def site_scan_progress(self):
        """{source_type: {'current', 'total'}} for each "check series" running."""
        with self._site_scans_lock:
            return {t: dict(p) for t, p in self._site_scans.items()}

    def start_scanning(self):
        self.thread.start()
        self.cleanup_thread.start()
        self.backup_manager.start()
        self.series_backup_manager.start()
        self.discord_backup_uploader.start()
        # the "Has Related" custom tag, brought up to date once after startup
        # (after that, whenever relations change)
        related_series.schedule_tag_sync(60)
        # Is each source site up? Checked every 30 minutes (site_health.py)
        from . import site_health
        threading.Thread(
            target=site_health.run_loop,
            args=(self.fetch_for_site_check, lambda: self.active),
            daemon=True,
        ).start()

    def fetch_for_site_check(self, source):
        """One source fetched exactly as a scan does - the site check's probe
        (no series_id: nothing about the series gets recorded)."""
        if source['source_type'] == 'kagane':
            # Goes out even while scans leave a broken Kagane alone
            from .camoufox_kagane import kagane_browser
            with kagane_browser.as_site_check():
                return self._fetch_source_chapters(source)
        return self._fetch_source_chapters(source)

    def stop(self):
        self.active = False