# backend/database.py
import sqlite3
import os
import json
from datetime import datetime, timezone, timedelta  # ADDED: timedelta
import threading
import functools
from threading import Lock
import glob
import re

from .tag_utils import load_tag_rules, resolve_tag
from .source_links import clean_source_url, is_kagane_url, is_kagane_domain, kagane_base
from .search_utils import build_searchable_text

# Bump when the format of series.searchable_text changes; init_db rebuilds
# every row once whenever the stored version differs.
SEARCH_TEXT_VERSION = '3'

def series_search_titles(title, title_en, title_romaji, title_native, alt_titles):
    """Every title of a series in the order build_searchable_text() wants
    them (main title first). alt_titles may be a JSON string, a list, a dict
    of {language: title}, or a lone string, depending on which source wrote
    it and how old the row is."""
    if isinstance(alt_titles, str):
        try:
            alt_titles = json.loads(alt_titles)
        except ValueError:
            alt_titles = [alt_titles]
    if isinstance(alt_titles, dict):
        alt_titles = list(alt_titles.values())
    elif not isinstance(alt_titles, list):
        alt_titles = [str(alt_titles)] if alt_titles else []
    return [title, title_en, title_romaji, title_native, *alt_titles]

DB_PATH = "data/tracker.db"
_db_lock = Lock()
# The connection (if any) the current thread holds the global lock with, so
# release_leaked_db() can free it when code between get_db() and release_db()
# raised without a try/finally - otherwise the lock stays held forever and
# every later request and scan hangs.
_db_holder = threading.local()

# Ensure data dir exists early
os.makedirs("data", exist_ok=True)

def get_db():
    _db_lock.acquire()
    try:
        conn = sqlite3.connect(DB_PATH, detect_types=sqlite3.PARSE_DECLTYPES, timeout=20.0)
        conn.execute("PRAGMA journal_mode=WAL;")
        conn.execute("PRAGMA busy_timeout=10000;")  # 10s wait for lock
        # *** FIX 1: Ensure foreign keys are enabled to trigger CASCADE deletes ***
        conn.execute("PRAGMA foreign_keys = ON;")
    except BaseException:
        _db_lock.release()
        raise
    _db_holder.conn = conn
    return conn

def release_db(conn, commit=True):
    """Commit (or, with commit=False, roll back - for error paths, so a
    half-done change is never saved), close, and release global lock."""
    try:
        if commit:
            conn.commit()
        else:
            conn.rollback()
    except:
        conn.rollback()
        raise
    finally:
        if getattr(_db_holder, 'conn', None) is conn:
            _db_holder.conn = None
        conn.close()
        _db_lock.release()

def release_leaked_db():
    """Roll back and release a connection this thread took with get_db() but
    never released (an exception escaped before release_db ran). Safe to call
    at any point where the thread shouldn't be holding one - the end of a
    request, or of a scan. Returns True if something was released."""
    conn = getattr(_db_holder, 'conn', None)
    if conn is None:
        return False
    print("[Database] Releasing a DB connection that was never released (an error skipped release_db)")
    release_db(conn, commit=False)
    return True

def add_source_to_series(series_id, source_url, source_type, is_primary=False, cover_url=None):
    """
    Add a new source to an existing series.
    If is_primary=True, demotes the current primary source.
    """
    source_url = clean_source_url(source_url)
    conn = get_db()
    cursor = conn.cursor()

    try:
        # If setting as primary, demote current primary
        if is_primary:
            cursor.execute("""
                UPDATE series_sources
                SET is_primary = 0
                WHERE series_id = ?
            """, (series_id,))

        # Add new source
        cursor.execute("""
            INSERT INTO series_sources (series_id, source_url, source_type, is_primary, cover_url)
            VALUES (?, ?, ?, ?, ?)
        """, (series_id, source_url, source_type, int(is_primary), cover_url))
        
        source_id = cursor.lastrowid
        release_db(conn)
        return source_id
        
    except Exception as e:
        print(f"[Database] Failed to add source: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def migrate_to_multi_source():
    """
    Migrate from single source_url to multi-source architecture.
    Creates series_sources table and migrates existing data.
    """
    conn = get_db()
    cursor = conn.cursor()
    
    try:
        # Check if migration already done
        cursor.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='series_sources'")
        if cursor.fetchone():
            # Table exists from an earlier version of this migration -- make
            # sure newer columns added since then are present too.
            cursor.execute("PRAGMA table_info(series_sources)")
            existing_columns = {row[1] for row in cursor.fetchall()}
            if "cover_url" not in existing_columns:
                cursor.execute("ALTER TABLE series_sources ADD COLUMN cover_url TEXT")
                print("[Migration] Added cover_url column to series_sources")
            if "consecutive_failures" not in existing_columns:
                cursor.execute("ALTER TABLE series_sources ADD COLUMN consecutive_failures INTEGER DEFAULT 0")
                cursor.execute("ALTER TABLE series_sources ADD COLUMN last_error TEXT")
                cursor.execute("ALTER TABLE series_sources ADD COLUMN last_failure_at DATETIME")
                print("[Migration] Added source-health columns to series_sources")
            if "metadata" not in existing_columns:
                # What each source contributes to its series (titles, tags,
                # content rating) - see backend/source_metadata.py
                cursor.execute("ALTER TABLE series_sources ADD COLUMN metadata TEXT")
                print("[Migration] Added metadata column to series_sources")
            print("[Migration] Multi-source tables already exist, skipping migration")
            release_db(conn)
            return
        
        print("[Migration] Starting multi-source migration...")
        
        # 1. Create new series_sources table
        cursor.execute("""
            CREATE TABLE series_sources (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                series_id INTEGER NOT NULL,
                source_url TEXT NOT NULL UNIQUE,
                source_type TEXT NOT NULL,
                is_primary BOOLEAN DEFAULT 0,
                cover_url TEXT,
                last_check DATETIME,
                added_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                consecutive_failures INTEGER DEFAULT 0,
                last_error TEXT,
                last_failure_at DATETIME,
                metadata TEXT,
                FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
            )
        """)
        
        # 2. Create indexes for performance
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_sources_series ON series_sources(series_id)")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_sources_primary ON series_sources(series_id, is_primary)")
        cursor.execute("CREATE UNIQUE INDEX IF NOT EXISTS idx_sources_url ON series_sources(source_url)")
        
        # 3. Migrate existing series.source_url to series_sources
        cursor.execute("SELECT id, source_url, last_check, cover_url FROM series WHERE source_url IS NOT NULL")
        existing_series = cursor.fetchall()

        migrated_count = 0
        for series_id, source_url, last_check, cover_url in existing_series:
            # Detect source type
            if 'mangadex.org' in source_url:
                source_type = 'mangadex'
            elif is_kagane_url(source_url):
                source_type = 'kagane'
            elif 'atsu.moe' in source_url:
                source_type = 'atsu'
            elif 'asurascans.com' in source_url:
                source_type = 'asura'
            elif 'hivetoons.org' in source_url:
                source_type = 'hive'
            else:
                source_type = 'unknown'

            cursor.execute("""
                INSERT INTO series_sources (series_id, source_url, source_type, is_primary, last_check, cover_url)
                VALUES (?, ?, ?, 1, ?, ?)
            """, (series_id, source_url, source_type, last_check, cover_url))
            migrated_count += 1
        
        print(f"[Migration] Migrated {migrated_count} series to multi-source format")
        
        # 4. Keep source_url column for backward compatibility (will be deprecated later)
        # Don't drop it yet to avoid breaking existing code during transition
        
        release_db(conn)
        print("[Migration] Multi-source migration completed successfully!")
        
    except Exception as e:
        print(f"[Migration] Failed: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        raise

def get_series_sources(series_id):
    """Get all sources for a series, primary first then oldest first - also
    the order the scan falls back through when the primary is down (see
    MangaScheduler.scan_series)."""
    conn = get_db()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT id, source_url, source_type, is_primary, last_check, cover_url,
               consecutive_failures, last_error
        FROM series_sources
        WHERE series_id = ?
        ORDER BY is_primary DESC, added_at ASC
    """, (series_id,))

    rows = cursor.fetchall()
    release_db(conn)

    sources = []
    for row in rows:
        sources.append({
            'id': row[0],
            'source_url': row[1],
            'source_type': row[2],
            'is_primary': bool(row[3]),
            'last_check': row[4],
            'cover_url': row[5],
            # Whether its last fetch worked - Series Settings' green/red dot
            'consecutive_failures': row[6] or 0,
            'last_error': row[7]
        })

    return sources


def get_series_sources_bulk(series_ids):
    """Sources for many series at once, as {series_id: [dicts]} - used by
    the Chapter Fixes page's table to avoid one request per row."""
    if not series_ids:
        return {}
    conn = get_db()
    cursor = conn.cursor()
    try:
        placeholders = ','.join(['?'] * len(series_ids))
        cursor.execute(f"""
            SELECT series_id, id, source_url, source_type, is_primary, last_check, cover_url
            FROM series_sources
            WHERE series_id IN ({placeholders})
            ORDER BY series_id, is_primary DESC, added_at ASC
        """, series_ids)
        rows = cursor.fetchall()
        release_db(conn)
        result = {}
        for row in rows:
            result.setdefault(row[0], []).append({
                'id': row[1],
                'source_url': row[2],
                'source_type': row[3],
                'is_primary': bool(row[4]),
                'last_check': row[5],
                'cover_url': row[6]
            })
        return result
    except Exception as e:
        print(f"[Database] Failed to get bulk series sources: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return {}


def record_source_failure(source_id, error_msg):
    """Bumps a source's consecutive-failure streak - called by the
    scheduler when a source's fetch raises. Feeds the dashboard's
    source-health indicator; doesn't touch the series-level last_check,
    which keeps advancing even while this one source is broken."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("""
            UPDATE series_sources
            SET consecutive_failures = consecutive_failures + 1,
                last_error = ?,
                last_failure_at = ?
            WHERE id = ?
        """, (str(error_msg)[:500], datetime.now(timezone.utc).isoformat(), source_id))
    finally:
        release_db(conn)


def record_source_success(source_id):
    """Resets a source's failure streak - called whenever its fetch
    succeeds, including a legitimate zero-new-chapters result (that's not
    a failure, just nothing new)."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("""
            UPDATE series_sources
            SET consecutive_failures = 0, last_error = NULL, last_failure_at = NULL
            WHERE id = ?
              AND (consecutive_failures IS NOT 0 OR last_error IS NOT NULL OR last_failure_at IS NOT NULL)
        """, (source_id,))
    finally:
        release_db(conn)


def get_unhealthy_sources(threshold=3):
    """Sources with >= threshold consecutive failures, joined with their
    series' title - backs the dashboard's source-health dropdown."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT ss.id, ss.series_id, s.title, ss.source_type, ss.source_url,
               ss.consecutive_failures, ss.last_error, ss.last_failure_at,
               s.status, s.content_rating
        FROM series_sources ss
        JOIN series s ON s.id = ss.series_id
        WHERE ss.consecutive_failures >= ?
        ORDER BY ss.consecutive_failures DESC, ss.last_failure_at DESC
    """, (threshold,))
    rows = cursor.fetchall()
    release_db(conn)
    return [
        {
            'source_id': r[0],
            'series_id': r[1],
            'series_title': r[2],
            'source_type': r[3],
            'source_url': r[4],
            'consecutive_failures': r[5],
            'last_error': r[6],
            'last_failure_at': r[7],
            'status': r[8],
            'content_rating': r[9]
        }
        for r in rows
    ]


def get_all_series_for_backup():
    """Get all series with their primary source, shaped for the Kenmei-style CSV backup."""
    conn = get_db()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT s.title, s.status, s.current_chapter, src.source_type, src.source_url
        FROM series s
        LEFT JOIN series_sources src
            ON src.series_id = s.id AND src.is_primary = 1
        ORDER BY s.title COLLATE NOCASE
    """)

    rows = cursor.fetchall()
    release_db(conn)

    series = []
    for row in rows:
        series.append({
            'title': row[0],
            'status': row[1],
            'current_chapter': row[2],
            'source_type': row[3],
            'source_url': row[4]
        })

    return series


def set_primary_source(series_id, source_id):
    """Set a source as primary for a series."""
    conn = get_db()
    cursor = conn.cursor()
    
    try:
        # Refuse a source that isn't this series' own - demoting first and
        # then finding nothing to promote would leave the series with no
        # primary source at all.
        cursor.execute("SELECT 1 FROM series_sources WHERE id = ? AND series_id = ?", (source_id, series_id))
        if not cursor.fetchone():
            release_db(conn)
            return False

        # Demote all sources for this series
        cursor.execute("""
            UPDATE series_sources 
            SET is_primary = 0 
            WHERE series_id = ?
        """, (series_id,))
        
        # Promote the selected source
        cursor.execute("""
            UPDATE series_sources
            SET is_primary = 1
            WHERE id = ? AND series_id = ?
        """, (source_id, series_id))

        # Keep the legacy series.source_url column in sync with the new
        # primary - "Go to Source" and duplicate-URL detection both still
        # read it directly and otherwise never see the change.
        cursor.execute("SELECT source_url FROM series_sources WHERE id = ? AND series_id = ?", (source_id, series_id))
        new_primary_url = cursor.fetchone()
        if new_primary_url:
            cursor.execute("UPDATE series SET source_url = ? WHERE id = ?", (new_primary_url[0], series_id))

        release_db(conn)
        return True
        
    except Exception as e:
        print(f"[Database] Failed to set primary source: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def remove_source(source_id):
    """Remove a source (only if not primary or not last source)."""
    conn = get_db()
    cursor = conn.cursor()
    
    try:
        # Check if primary
        cursor.execute("SELECT series_id, is_primary FROM series_sources WHERE id = ?", (source_id,))
        row = cursor.fetchone()
        
        if not row:
            release_db(conn)
            return False
        
        series_id, is_primary = row
        
        # Count total sources for this series
        cursor.execute("SELECT COUNT(*) FROM series_sources WHERE series_id = ?", (series_id,))
        count = cursor.fetchone()[0]
        
        # Don't allow removing the last source
        if count <= 1:
            release_db(conn)
            return False
        
        # Don't allow removing primary source (must change primary first)
        if is_primary:
            release_db(conn)
            return False
        
        # Delete the source
        cursor.execute("DELETE FROM series_sources WHERE id = ?", (source_id,))
        
        release_db(conn)
        return True
        
    except Exception as e:
        print(f"[Database] Failed to remove source: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def _chapter_override_row_to_dict(row):
    return {
        'id': row[0], 'source_type': row[1], 'chapter_number': row[2],
        'is_banned': bool(row[3]), 'volume': row[4], 'raw_chapter': row[5],
        'title': row[6], 'release_date': row[7], 'chapter_url': row[8],
        'is_oneshot': bool(row[9]), 'created_at': row[10], 'updated_at': row[11],
        'provider': row[12],
    }


_CHAPTER_OVERRIDE_COLUMNS = """
    id, source_type, chapter_number, is_banned, volume, raw_chapter,
    title, release_date, chapter_url, is_oneshot, created_at, updated_at, provider
"""


def get_chapter_overrides(series_id):
    """All chapter_overrides rows for a series, as a list of dicts, ordered by chapter_number."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute(f"""
            SELECT {_CHAPTER_OVERRIDE_COLUMNS} FROM chapter_overrides
            WHERE series_id = ? ORDER BY chapter_number ASC
        """, (series_id,))
        rows = cursor.fetchall()
        release_db(conn)
        return [_chapter_override_row_to_dict(r) for r in rows]
    except Exception as e:
        print(f"[Database] Failed to get chapter overrides: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return []


def get_chapter_overrides_bulk(series_ids):
    """Overrides for many series at once, as {series_id: [dicts]} - used by
    the Chapter Fixes page's paginated table to avoid one request per row."""
    if not series_ids:
        return {}
    conn = get_db()
    cursor = conn.cursor()
    try:
        placeholders = ','.join(['?'] * len(series_ids))
        cursor.execute(f"""
            SELECT series_id, {_CHAPTER_OVERRIDE_COLUMNS} FROM chapter_overrides
            WHERE series_id IN ({placeholders})
            ORDER BY series_id, chapter_number ASC
        """, series_ids)
        rows = cursor.fetchall()
        release_db(conn)
        result = {}
        for row in rows:
            result.setdefault(row[0], []).append(_chapter_override_row_to_dict(row[1:]))
        return result
    except Exception as e:
        print(f"[Database] Failed to get bulk chapter overrides: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return {}


def get_chapter_override_by_id(override_id):
    """A single chapter_overrides row (with series_id included), or None."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute(f"""
            SELECT series_id, {_CHAPTER_OVERRIDE_COLUMNS} FROM chapter_overrides
            WHERE id = ?
        """, (override_id,))
        row = cursor.fetchone()
        release_db(conn)
        if not row:
            return None
        result = _chapter_override_row_to_dict(row[1:])
        result['series_id'] = row[0]
        return result
    except Exception as e:
        print(f"[Database] Failed to get chapter override: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def upsert_chapter_override(series_id, source_type, chapter_number, is_banned,
                             volume=None, raw_chapter=None, title=None,
                             release_date=None, chapter_url=None, is_oneshot=False):
    """Create or update a correction. A ban (is_banned=True) targets one
    exact chapter_url - multiple bans can coexist for the same (series,
    source, chapter number) as long as their links differ, since a source
    like Atsumaru can have more than one candidate link per chapter number.
    An edit/manual-add (is_banned=False) targets the (series, source,
    chapter number) slot itself - only one such row exists at a time.
    Returns the row's id, or None on failure."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        if is_banned:
            cursor.execute("""
                INSERT INTO chapter_overrides
                    (series_id, source_type, chapter_number, is_banned, volume, raw_chapter,
                     title, release_date, chapter_url, is_oneshot, updated_at)
                VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(series_id, source_type, chapter_number, chapter_url)
                WHERE is_banned = 1 DO UPDATE SET
                    volume = excluded.volume,
                    raw_chapter = excluded.raw_chapter,
                    title = excluded.title,
                    release_date = excluded.release_date,
                    is_oneshot = excluded.is_oneshot,
                    updated_at = CURRENT_TIMESTAMP
            """, (
                series_id, source_type, chapter_number,
                volume, raw_chapter, title, release_date, chapter_url, int(bool(is_oneshot))
            ))
            cursor.execute("""
                SELECT id FROM chapter_overrides
                WHERE series_id = ? AND source_type = ? AND chapter_number = ?
                  AND chapter_url IS ? AND is_banned = 1
            """, (series_id, source_type, chapter_number, chapter_url))
        else:
            cursor.execute("""
                INSERT INTO chapter_overrides
                    (series_id, source_type, chapter_number, is_banned, volume, raw_chapter,
                     title, release_date, chapter_url, is_oneshot, updated_at)
                VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(series_id, source_type, chapter_number)
                WHERE is_banned = 0 DO UPDATE SET
                    volume = excluded.volume,
                    raw_chapter = excluded.raw_chapter,
                    title = excluded.title,
                    release_date = excluded.release_date,
                    chapter_url = excluded.chapter_url,
                    is_oneshot = excluded.is_oneshot,
                    updated_at = CURRENT_TIMESTAMP
            """, (
                series_id, source_type, chapter_number,
                volume, raw_chapter, title, release_date, chapter_url, int(bool(is_oneshot))
            ))
            cursor.execute("""
                SELECT id FROM chapter_overrides
                WHERE series_id = ? AND source_type = ? AND chapter_number = ? AND is_banned = 0
            """, (series_id, source_type, chapter_number))
        row = cursor.fetchone()
        release_db(conn)
        return row[0] if row else None
    except Exception as e:
        print(f"[Database] Failed to upsert chapter override: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def delete_chapter_override(override_id):
    """Remove a correction entirely, reverting that (source, chapter) to raw source behavior."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id FROM chapter_overrides WHERE id = ?", (override_id,))
        if not cursor.fetchone():
            release_db(conn)
            return False
        cursor.execute("DELETE FROM chapter_overrides WHERE id = ?", (override_id,))
        release_db(conn)
        return True
    except Exception as e:
        print(f"[Database] Failed to delete chapter override: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def set_chapter_override_providers(providers_by_id):
    """Store the provider of each correction's link ({override_id: name})."""
    if not providers_by_id:
        return
    conn = get_db()
    try:
        conn.cursor().executemany(
            "UPDATE chapter_overrides SET provider = ? WHERE id = ?",
            [(name, override_id) for override_id, name in providers_by_id.items()]
        )
    finally:
        release_db(conn)


def migrate_chapter_overrides_ban_by_url():
    """One-time rebuild of chapter_overrides for installs created before
    per-link bans: the original schema had an unconditional
    UNIQUE(series_id, source_type, chapter_number), which only ever allowed
    one row - ban or edit - per (series, source, chapter number). That's too
    coarse for a source like Atsumaru, where two scanlator groups can each
    post their own link for the same chapter number: banning one shouldn't
    take the other down with it. SQLite can't drop an inline UNIQUE via
    ALTER TABLE, so this rebuilds the table with two partial unique indexes
    instead (see the CREATE TABLE comment in init_db()). Safe to call every
    startup - no-ops once already migrated or on a fresh install (which
    already gets the new schema directly from init_db())."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT name FROM sqlite_master WHERE type='table' AND name='chapter_overrides'")
        if not cursor.fetchone():
            release_db(conn)
            return

        cursor.execute("SELECT sql FROM sqlite_master WHERE type='table' AND name='chapter_overrides'")
        table_sql = cursor.fetchone()
        if not table_sql or 'UNIQUE(series_id, source_type, chapter_number)' not in (table_sql[0] or ''):
            release_db(conn)
            return  # already on the new schema

        print("[Database] Migrating chapter_overrides to allow per-link bans...")
        cursor.execute("ALTER TABLE chapter_overrides RENAME TO chapter_overrides_old")
        cursor.execute("""
            CREATE TABLE chapter_overrides (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                series_id INTEGER NOT NULL,
                source_type TEXT NOT NULL,
                chapter_number REAL NOT NULL,
                is_banned BOOLEAN NOT NULL DEFAULT 0,
                volume TEXT,
                raw_chapter TEXT,
                title TEXT,
                release_date DATETIME,
                chapter_url TEXT,
                is_oneshot BOOLEAN DEFAULT 0,
                created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
                FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
            )
        """)
        cursor.execute("""
            INSERT INTO chapter_overrides
                (id, series_id, source_type, chapter_number, is_banned, volume, raw_chapter,
                 title, release_date, chapter_url, is_oneshot, created_at, updated_at)
            SELECT id, series_id, source_type, chapter_number, is_banned, volume, raw_chapter,
                   title, release_date, chapter_url, is_oneshot, created_at, updated_at
            FROM chapter_overrides_old
        """)
        cursor.execute("DROP TABLE chapter_overrides_old")
        cursor.execute("CREATE INDEX IF NOT EXISTS idx_chapter_overrides_series ON chapter_overrides(series_id)")
        cursor.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_overrides_override_unique
                ON chapter_overrides(series_id, source_type, chapter_number)
                WHERE is_banned = 0
        """)
        cursor.execute("""
            CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_overrides_ban_unique
                ON chapter_overrides(series_id, source_type, chapter_number, chapter_url)
                WHERE is_banned = 1
        """)
        conn.commit()
        print("[Database] chapter_overrides migration complete")
        release_db(conn)
    except Exception as e:
        print(f"[Database] chapter_overrides migration failed: {e}")
        try:
            conn.rollback()
        except:
            pass
        try:
            release_db(conn, commit=False)
        except:
            pass


def add_series_cover(series_id, cover_url):
    """Record an uploaded cover so it can be picked again later without re-uploading."""
    conn = get_db()
    cursor = conn.cursor()

    try:
        cursor.execute("""
            INSERT INTO series_covers (series_id, cover_url)
            VALUES (?, ?)
        """, (series_id, cover_url))
        cover_id = cursor.lastrowid
        release_db(conn)
        return cover_id
    except Exception as e:
        print(f"[Database] Failed to record series cover: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def get_series_covers(series_id):
    """Get all covers previously uploaded for a series, most recent first."""
    conn = get_db()
    cursor = conn.cursor()

    cursor.execute("""
        SELECT id, cover_url, uploaded_at
        FROM series_covers
        WHERE series_id = ?
        ORDER BY uploaded_at DESC, id DESC
    """, (series_id,))

    rows = cursor.fetchall()
    release_db(conn)

    return [
        {'id': row[0], 'cover_url': row[1], 'uploaded_at': row[2]}
        for row in rows
    ]


def delete_series_cover(cover_id, series_id):
    """Delete a previously-uploaded cover record. Returns its cover_url (so
    the caller can also remove the file on disk) or None if not found."""
    conn = get_db()
    cursor = conn.cursor()

    try:
        cursor.execute(
            "SELECT cover_url FROM series_covers WHERE id = ? AND series_id = ?",
            (cover_id, series_id)
        )
        row = cursor.fetchone()
        if not row:
            release_db(conn)
            return None

        cursor.execute("DELETE FROM series_covers WHERE id = ?", (cover_id,))
        release_db(conn)
        return row[0]
    except Exception as e:
        print(f"[Database] Failed to delete series cover: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def save_gallery_covers(series_id, source_type, covers):
    """Bulk-store one source's full cover gallery for a series. `covers` is
    a list of {cover_url, volume, locale, note} dicts (all but cover_url
    optional). INSERT OR IGNORE against the (series_id, cover_url) unique
    constraint so re-fetching (a backfill re-run, or a second source of the
    same site added later) doesn't duplicate rows."""
    if not covers:
        return
    conn = get_db()
    cursor = conn.cursor()
    try:
        for c in covers:
            cursor.execute("""
                INSERT OR IGNORE INTO gallery_covers (series_id, source_type, cover_url, volume, locale, note)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (series_id, source_type, c.get('cover_url'), c.get('volume'), c.get('locale'), c.get('note')))
    finally:
        release_db(conn)


def get_gallery_covers(series_id):
    """The full cover gallery for a series across all its sources: grouped
    by source (MangaDex, then Atsumaru, then Kagane), each group ordered by
    volume where possible (non-numeric volumes - specials, TBD, etc. -
    sort first)."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT id, source_type, cover_url, volume, locale, note
        FROM gallery_covers
        WHERE series_id = ?
        ORDER BY CASE source_type WHEN 'mangadex' THEN 0 WHEN 'atsu' THEN 1 WHEN 'kagane' THEN 2 ELSE 3 END,
                 CAST(volume AS REAL) ASC, id ASC
    """, (series_id,))
    rows = cursor.fetchall()
    release_db(conn)
    return [
        {'id': row[0], 'source_type': row[1], 'cover_url': row[2],
         'volume': row[3], 'locale': row[4], 'note': row[5]}
        for row in rows
    ]


def get_custom_tags():
    """All custom tags, alphabetical."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT id, name FROM custom_tags ORDER BY name COLLATE NOCASE")
    rows = cursor.fetchall()
    release_db(conn)
    return [{'id': row[0], 'name': row[1]} for row in rows]


def create_custom_tag(name):
    """Create a tag, or return the id of the existing one with that name
    (case-insensitive) so re-typing an existing tag never creates a dup."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id FROM custom_tags WHERE name = ? COLLATE NOCASE", (name,))
        existing = cursor.fetchone()
        if existing:
            release_db(conn)
            return existing[0]

        cursor.execute("INSERT INTO custom_tags (name) VALUES (?)", (name,))
        tag_id = cursor.lastrowid
        release_db(conn)
        return tag_id
    except Exception as e:
        print(f"[Database] Failed to create custom tag: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def delete_custom_tag(tag_id):
    """Delete a tag globally -- series_custom_tags rows cascade with it."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("DELETE FROM custom_tags WHERE id = ?", (tag_id,))
        deleted = cursor.rowcount > 0
        release_db(conn)
        return deleted
    except Exception as e:
        print(f"[Database] Failed to delete custom tag: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def get_series_custom_tag_ids(series_id):
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT tag_id FROM series_custom_tags WHERE series_id = ?", (series_id,))
    rows = cursor.fetchall()
    release_db(conn)
    return [row[0] for row in rows]


def add_custom_tag_to_series(series_id, tag_id):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "INSERT OR IGNORE INTO series_custom_tags (series_id, tag_id) VALUES (?, ?)",
            (series_id, tag_id)
        )
        release_db(conn)
        return True
    except Exception as e:
        print(f"[Database] Failed to attach custom tag: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def bulk_change_series_custom_tags(series_ids, add_tag_ids, remove_tag_ids):
    """Add/remove custom tags across many series in one transaction (the
    dashboard's bulk Edit). Only touches series that actually change.
    Returns one dict per changed series -- id, title, and the tag names
    before/added/removed -- for the caller to log (logging opens its own
    connection, so it can't happen while this one holds the lock)."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT id, name FROM custom_tags")
        tag_names = dict(cursor.fetchall())
        add_ids = [t for t in add_tag_ids if t in tag_names]
        remove_ids = [t for t in remove_tag_ids if t in tag_names and t not in add_ids]

        changes = []
        for series_id in series_ids:
            cursor.execute("SELECT title FROM series WHERE id = ?", (series_id,))
            row = cursor.fetchone()
            if not row:
                continue
            cursor.execute("SELECT tag_id FROM series_custom_tags WHERE series_id = ?", (series_id,))
            current = {r[0] for r in cursor.fetchall()}
            to_add = [t for t in add_ids if t not in current]
            to_remove = [t for t in remove_ids if t in current]
            if not to_add and not to_remove:
                continue
            for tag_id in to_add:
                cursor.execute(
                    "INSERT OR IGNORE INTO series_custom_tags (series_id, tag_id) VALUES (?, ?)",
                    (series_id, tag_id)
                )
            for tag_id in to_remove:
                cursor.execute(
                    "DELETE FROM series_custom_tags WHERE series_id = ? AND tag_id = ?",
                    (series_id, tag_id)
                )
            changes.append({
                'series_id': series_id,
                'title': row[0],
                'before': sorted((tag_names[t] for t in current if t in tag_names), key=str.lower),
                'added': [tag_names[t] for t in to_add],
                'removed': [tag_names[t] for t in to_remove],
            })
        release_db(conn)
        return changes
    except Exception as e:
        print(f"[Database] Bulk custom tag change failed: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def revert_custom_tag_change(series_id, new_value):
    """Undo one 'custom_tags' Activity Log entry: take off the tags it added
    and put back the ones it removed. Goes by name, so a removed tag that
    has since been deleted outright is recreated."""
    new_value = new_value or {}
    for name in new_value.get('added', []):
        conn = get_db()
        cursor = conn.cursor()
        cursor.execute("SELECT id FROM custom_tags WHERE name = ? COLLATE NOCASE", (name,))
        row = cursor.fetchone()
        release_db(conn)
        if row:
            remove_custom_tag_from_series(series_id, row[0])
    for name in new_value.get('removed', []):
        tag_id = create_custom_tag(name)
        if tag_id is not None:
            add_custom_tag_to_series(series_id, tag_id)


def remove_custom_tag_from_series(series_id, tag_id):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute(
            "DELETE FROM series_custom_tags WHERE series_id = ? AND tag_id = ?",
            (series_id, tag_id)
        )
        release_db(conn)
        return True
    except Exception as e:
        print(f"[Database] Failed to detach custom tag: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def _clean_tag_names(names):
    """Strip and de-duplicate (case-insensitively) a list of tag names,
    dropping blanks."""
    cleaned = []
    seen = set()
    for name in names or []:
        name = str(name or '').strip()
        if name and name.casefold() not in seen:
            seen.add(name.casefold())
            cleaned.append(name)
    return cleaned


def create_tag_merge(sources, target):
    """Fold every tag in `sources` into `target` (which needn't exist as a
    tag yet). Merge targets are always kept flat -- if `target` is itself
    merged into something, that final tag is used instead, and anything
    already merged into one of `sources` is re-pointed at the final tag -- so
    a tag is only ever one hop from its result.

    Raises ValueError with a user-readable message if the request doesn't
    make sense (nothing is written in that case). Returns what was done, in
    the shape the Activity Log stores so it can be undone:
    {'created': n, 'target': the tag merged into, 'sources': [tags merged],
     'repointed': [{'tag', 'target'}, ...]} where `repointed` lists the
    existing rules that had to be moved to the final tag, with the target
    each one had before."""
    target = str(target or '').strip()
    sources = _clean_tag_names(sources)
    if not sources:
        raise ValueError('Pick at least one tag to merge')
    if not target:
        raise ValueError('Enter the tag to merge into')
    source_keys = {name.casefold() for name in sources}
    if target.casefold() in source_keys:
        raise ValueError(f"'{target}' can't be merged into itself")

    conn = get_db()
    try:
        cursor = conn.cursor()
        rules = load_tag_rules(cursor)
        for name in sources:
            if name.casefold() in rules:
                raise ValueError(f"'{name}' already has a rule - remove it first")
        final = resolve_tag(target, rules)
        if final is None:
            raise ValueError(f"'{target}' is banned - unban it first")
        if final.casefold() in source_keys:
            raise ValueError(f"Merging into '{target}' would loop back on itself")

        repointed = [
            {'tag': r['tag'], 'target': r['target']}
            for r in rules.values()
            if r['action'] == 'merge' and r['target_key'] in source_keys
        ]
        for name in sources:
            cursor.execute(
                "INSERT INTO tag_rules (tag, tag_key, action, target, target_key) VALUES (?, ?, 'merge', ?, ?)",
                (name, name.casefold(), final, final.casefold())
            )
            cursor.execute(
                "UPDATE tag_rules SET target = ?, target_key = ? WHERE action = 'merge' AND target_key = ?",
                (final, final.casefold(), name.casefold())
            )
        return {'created': len(sources), 'target': final, 'sources': sources, 'repointed': repointed}
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


def create_tag_bans(tags):
    """Ban every tag in `tags`. Raises ValueError with a user-readable message
    (writing nothing) if one already has a rule, or is what other tags are
    merged into -- banning that would silently take all of them with it.
    Returns the list of tags banned."""
    tags = _clean_tag_names(tags)
    if not tags:
        raise ValueError('Pick at least one tag to ban')

    conn = get_db()
    try:
        cursor = conn.cursor()
        rules = load_tag_rules(cursor)
        for name in tags:
            if name.casefold() in rules:
                raise ValueError(f"'{name}' already has a rule - remove it first")
            aliases = [r['tag'] for r in rules.values()
                       if r['action'] == 'merge' and r['target_key'] == name.casefold()]
            if aliases:
                shown = ', '.join(f"'{a}'" for a in aliases[:3]) + (' ...' if len(aliases) > 3 else '')
                raise ValueError(f"'{name}' is what {shown} merge into - unmerge them first")

        for name in tags:
            cursor.execute(
                "INSERT INTO tag_rules (tag, tag_key, action) VALUES (?, ?, 'ban')",
                (name, name.casefold())
            )
        return tags
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


def delete_tag_rule(rule_id):
    """Remove one rule (un-ban, or take one tag back out of a merge). Returns
    the rule that was removed ({'tag', 'action', 'target'}), or None if there
    was no such rule."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("SELECT tag, action, target FROM tag_rules WHERE id = ?", (rule_id,))
        row = cursor.fetchone()
        if not row:
            return None
        cursor.execute("DELETE FROM tag_rules WHERE id = ?", (rule_id,))
        return {'tag': row[0], 'action': row[1], 'target': row[2]}
    finally:
        release_db(conn)


def delete_tag_merge_group(target):
    """Take every tag back out of the merge into `target`. Returns the rules
    that were removed, as [{'tag', 'target'}] (empty if there was no such
    merge)."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        key = str(target or '').strip().casefold()
        cursor.execute(
            "SELECT tag, target FROM tag_rules WHERE action = 'merge' AND target_key = ? ORDER BY id",
            (key,)
        )
        removed = [{'tag': row[0], 'target': row[1]} for row in cursor.fetchall()]
        cursor.execute("DELETE FROM tag_rules WHERE action = 'merge' AND target_key = ?", (key,))
        return removed
    finally:
        release_db(conn)


def revert_tag_merge(sources, target, repointed):
    """Undo a create_tag_merge: drop the merge rules it created for `sources`
    and point the rules it had to re-point at `target` back to where they
    were. Anything that has since been changed by hand is left alone, so this
    is safe to run after later edits (a source that's already been unmerged
    is simply skipped)."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        for name in _clean_tag_names(sources):
            cursor.execute(
                "DELETE FROM tag_rules WHERE action = 'merge' AND tag_key = ?",
                (name.casefold(),)
            )
        target_key = str(target or '').strip().casefold()
        for rule in repointed or []:
            old_target = str(rule.get('target') or '').strip()
            if not old_target:
                continue
            cursor.execute(
                "UPDATE tag_rules SET target = ?, target_key = ? "
                "WHERE action = 'merge' AND tag_key = ? AND target_key = ?",
                (old_target, old_target.casefold(), str(rule.get('tag') or '').strip().casefold(), target_key)
            )
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


def revert_tag_bans(tags):
    """Undo a create_tag_bans: lift the bans on `tags` (skipping any that are
    already gone)."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        for name in _clean_tag_names(tags):
            cursor.execute(
                "DELETE FROM tag_rules WHERE action = 'ban' AND tag_key = ?",
                (name.casefold(),)
            )
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


# --- Chapter provider bans (Fixes page > Chapter tab > Providers) ---
# A source like Atsumaru carries several scanlator groups' postings of the
# same series ("Delta", "Gamma", "Gamma 2", ...). A provider can be banned
# for one series: the tracker drops its postings BEFORE it picks one posting
# per chapter number, so another provider's copy of that chapter wins instead
# of the chapter disappearing. Bans are keyed by casefolded name.

# Last ban keys read per (source, source url), for a caller that already
# holds the DB lock (get_db() isn't reentrant, so reading again from that
# thread would hang).
_provider_ban_cache = {}


def get_provider_ban_keys_for_source(source_type, source_url):
    """The casefolded names of the providers banned for whichever series
    tracks `source_url` (the canonical source URL, as stored)."""
    cache_key = (source_type, source_url)
    if getattr(_db_holder, 'conn', None) is not None:
        return set(_provider_ban_cache.get(cache_key, ()))
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT DISTINCT pb.name_key
            FROM provider_bans pb
            JOIN series_sources ss
              ON ss.series_id = pb.series_id AND ss.source_type = pb.source_type
            WHERE pb.source_type = ? AND ss.source_url = ?
        """, (source_type, source_url))
        keys = {row[0] for row in cursor.fetchall()}
    finally:
        release_db(conn)
    _provider_ban_cache[cache_key] = frozenset(keys)
    return keys


_banned_link_cache = {}


def get_banned_chapter_urls_for_source(source_type, source_url):
    """The exact chapter links banned (Fixes page > Current Chapters > Ban)
    for whichever series tracks `source_url`. The tracker skips them before
    it picks one posting per chapter, so another group's copy is used."""
    cache_key = (source_type, source_url)
    if getattr(_db_holder, 'conn', None) is not None:
        return set(_banned_link_cache.get(cache_key, ()))
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT DISTINCT co.chapter_url
            FROM chapter_overrides co
            JOIN series_sources ss
              ON ss.series_id = co.series_id AND ss.source_type = co.source_type
            WHERE co.is_banned = 1 AND co.chapter_url IS NOT NULL
              AND co.source_type = ? AND ss.source_url = ?
        """, (source_type, source_url))
        urls = {row[0] for row in cursor.fetchall()}
    finally:
        release_db(conn)
    _banned_link_cache[cache_key] = frozenset(urls)
    return urls


def get_series_provider_bans(series_id):
    """Every provider banned for one series, oldest ban first."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT id, source_type, name, name_key, created_at FROM provider_bans
            WHERE series_id = ? ORDER BY id
        """, (series_id,))
        return [
            {'id': row[0], 'source_type': row[1], 'name': row[2], 'name_key': row[3], 'created_at': row[4]}
            for row in cursor.fetchall()
        ]
    finally:
        release_db(conn)


def create_series_provider_ban(series_id, source_type, name):
    """Ban one provider for one series. Raises ValueError (writing nothing)
    for a blank name or one already banned there. Returns the ban's id."""
    name = str(name or '').strip()
    if not name:
        raise ValueError('Pick a provider to ban')
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT name FROM provider_bans WHERE series_id = ? AND source_type = ? AND name_key = ?",
            (series_id, source_type, name.casefold())
        )
        row = cursor.fetchone()
        if row:
            raise ValueError(f"'{row[0]}' is already banned for this series")
        cursor.execute(
            "INSERT INTO provider_bans (series_id, source_type, name, name_key) VALUES (?, ?, ?, ?)",
            (series_id, source_type, name, name.casefold())
        )
        return cursor.lastrowid
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


def delete_series_provider_ban(series_id, ban_id):
    """Lift one ban. Returns the removed ban ({'source_type', 'name'}), or
    None if the series has no such ban."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute(
            "SELECT source_type, name FROM provider_bans WHERE id = ? AND series_id = ?",
            (ban_id, series_id)
        )
        row = cursor.fetchone()
        if not row:
            return None
        cursor.execute("DELETE FROM provider_bans WHERE id = ?", (ban_id,))
        return {'source_type': row[0], 'name': row[1]}
    finally:
        release_db(conn)


def remove_series_provider_ban_by_name(series_id, source_type, name):
    """Undo a create_series_provider_ban (a no-op if it's already gone)."""
    conn = get_db()
    try:
        conn.cursor().execute(
            "DELETE FROM provider_bans WHERE series_id = ? AND source_type = ? AND name_key = ?",
            (series_id, source_type, str(name or '').strip().casefold())
        )
    finally:
        release_db(conn)


def record_source_providers(source_type, site_id, chapter_counts):
    """Remember which providers a source's series has right now
    ({name: chapter count}, banned ones included), replacing what was
    recorded for it before - the Fixes page lists them so one can be banned.
    Skipped (never waits) when this thread already holds the DB lock."""
    if getattr(_db_holder, 'conn', None) is not None:
        return
    conn = get_db()
    try:
        cursor = conn.cursor()
        # Unchanged since last time (nearly every scan): write nothing.
        # last_seen isn't read anywhere, so it isn't worth a disk write per scan.
        cursor.execute(
            "SELECT name, chapter_count FROM source_providers WHERE source_type = ? AND site_id = ?",
            (source_type, site_id)
        )
        if dict(cursor.fetchall()) == dict(chapter_counts):
            return
        cursor.execute(
            "DELETE FROM source_providers WHERE source_type = ? AND site_id = ?",
            (source_type, site_id)
        )
        now = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
        for name, count in chapter_counts.items():
            cursor.execute("""
                INSERT OR REPLACE INTO source_providers
                    (source_type, site_id, name, name_key, chapter_count, last_seen)
                VALUES (?, ?, ?, ?, ?, ?)
            """, (source_type, site_id, name, name.casefold(), count, now))
    except Exception:
        conn.rollback()
        raise
    finally:
        release_db(conn)


def get_recorded_providers(source_type, site_id):
    """The providers recorded for one source series, as [{name,
    chapter_count}], or None if it hasn't been fetched since recording began."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT name, chapter_count FROM source_providers
            WHERE source_type = ? AND site_id = ?
        """, (source_type, site_id))
        rows = cursor.fetchall()
    finally:
        release_db(conn)
    if not rows:
        return None
    return [{'name': row[0], 'chapter_count': row[1]} for row in rows]


def get_later_items():
    """All "Save for Later" entries, newest first."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT id, title, url, created_at
        FROM later_items
        ORDER BY id DESC
    """)
    rows = cursor.fetchall()
    release_db(conn)
    return [
        {'id': row[0], 'title': row[1], 'url': row[2], 'created_at': row[3]}
        for row in rows
    ]


def create_later_item(title, url):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("""
            INSERT INTO later_items (title, url)
            VALUES (?, ?)
        """, (title, url))
        new_id = cursor.lastrowid
        release_db(conn)
        return new_id
    except Exception as e:
        print(f"[Database] Failed to create later item: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def update_later_item(item_id, title, url):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("UPDATE later_items SET title = ?, url = ? WHERE id = ?", (title, url, item_id))
        updated = cursor.rowcount > 0
        release_db(conn)
        return updated
    except Exception as e:
        print(f"[Database] Failed to update later item: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def delete_later_item(item_id):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("DELETE FROM later_items WHERE id = ?", (item_id,))
        deleted = cursor.rowcount > 0
        release_db(conn)
        return deleted
    except Exception as e:
        print(f"[Database] Failed to delete later item: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def get_filter_bookmarks():
    """All saved filter bookmarks, built-in ("Default") first, then by
    saved position."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT id, name, is_builtin, position, filter_state
        FROM filter_bookmarks
        ORDER BY is_builtin DESC, position ASC, id ASC
    """)
    rows = cursor.fetchall()
    release_db(conn)
    result = []
    for row in rows:
        try:
            filter_state = json.loads(row[4])
        except Exception:
            filter_state = {}
        result.append({
            'id': row[0],
            'name': row[1],
            'is_builtin': bool(row[2]),
            'position': row[3],
            'filter_state': filter_state
        })
    return result


def create_filter_bookmark(name, filter_state):
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT COALESCE(MAX(position), -1) + 1 FROM filter_bookmarks")
        next_position = cursor.fetchone()[0]
        cursor.execute("""
            INSERT INTO filter_bookmarks (name, is_builtin, position, filter_state)
            VALUES (?, 0, ?, ?)
        """, (name, next_position, json.dumps(filter_state)))
        new_id = cursor.lastrowid
        release_db(conn)
        return new_id
    except Exception as e:
        print(f"[Database] Failed to create filter bookmark: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return None


def update_filter_bookmark(bookmark_id, name=None, filter_state=None):
    """Returns (ok, error_message). Refuses to touch the built-in bookmark -
    it always reflects the app's actual defaults, nothing to rename or
    re-save it to."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT is_builtin FROM filter_bookmarks WHERE id = ?", (bookmark_id,))
        row = cursor.fetchone()
        if not row:
            release_db(conn)
            return False, 'Bookmark not found'
        if row[0]:
            release_db(conn)
            return False, 'The Default bookmark cannot be modified'
        if name is not None:
            cursor.execute("UPDATE filter_bookmarks SET name = ? WHERE id = ?", (name, bookmark_id))
        if filter_state is not None:
            cursor.execute(
                "UPDATE filter_bookmarks SET filter_state = ? WHERE id = ?",
                (json.dumps(filter_state), bookmark_id)
            )
        release_db(conn)
        return True, None
    except Exception as e:
        print(f"[Database] Failed to update filter bookmark: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False, str(e)


def delete_filter_bookmark(bookmark_id):
    """Returns (ok, error_message). Refuses to delete the built-in bookmark."""
    conn = get_db()
    cursor = conn.cursor()
    try:
        cursor.execute("SELECT is_builtin FROM filter_bookmarks WHERE id = ?", (bookmark_id,))
        row = cursor.fetchone()
        if not row:
            release_db(conn)
            return False, 'Bookmark not found'
        if row[0]:
            release_db(conn)
            return False, 'The Default bookmark cannot be deleted'
        cursor.execute("DELETE FROM filter_bookmarks WHERE id = ?", (bookmark_id,))
        release_db(conn)
        return True, None
    except Exception as e:
        print(f"[Database] Failed to delete filter bookmark: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False, str(e)


def init_db():
    os.makedirs("data", exist_ok=True)
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("PRAGMA foreign_keys = ON;")

    try:
        from .activity_logger import init_activity_log_table
        release_db(conn)
        init_activity_log_table()
        conn = get_db()
        cursor = conn.cursor()
    except Exception as e:
        print(f"[Init DB] Activity log init failed: {e}")


    # --- 1. Create tables if not exist ---
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS series (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            title_en TEXT,
            title_romaji TEXT,
            title_native TEXT,
            source_url TEXT NOT NULL UNIQUE,
            cover_url TEXT,
            banner_url TEXT,
            status TEXT NOT NULL CHECK(status IN ('reading', 'plan_to_read', 'on_hold', 'dropped', 'completed')),
            source_status TEXT,
            source_type TEXT DEFAULT 'other',
            anilist_id INTEGER,
            alt_titles TEXT,
            current_chapter REAL NOT NULL DEFAULT -1,
            current_volume TEXT,       
            latest_chapter REAL,
            total_chapters INTEGER DEFAULT 0, 
            latest_release DATETIME,
            last_check DATETIME,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            genres TEXT,
            content_rating TEXT DEFAULT 'unknown'
        )
    """)

    # *** FIX 1: Ensure chapters table has proper CASCADE delete ***
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS chapters (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL,
            volume TEXT,
            raw_chapter TEXT,
            chapter_number REAL NOT NULL,
            title TEXT,
            release_date DATETIME,
            chapter_url TEXT,
            is_oneshot BOOLEAN DEFAULT 0,
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
        )
    """)

    cursor.execute("""
        CREATE TABLE IF NOT EXISTS meta (
            key TEXT PRIMARY KEY,
            value TEXT
        )
    """)

    # Covers a user has uploaded for a series, kept around (even after the
    # series moves on to a different cover) so the settings-modal cover
    # picker can offer "one you already uploaded" without re-uploading it.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS series_covers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL,
            cover_url TEXT NOT NULL,
            uploaded_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
        )
    """)
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_series_covers_series ON series_covers(series_id)")

    # The full cover gallery (one entry per volume/locale variant, not just
    # the single cover_url the tracker normally picks) - fetched
    # automatically whenever a MangaDex, Atsumaru or Kagane source is added,
    # so the Series Settings cover picker can offer every variant. Started
    # life as mangadex_covers, before the other two sites' galleries joined it.
    cursor.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='mangadex_covers'")
    has_old_gallery_table = cursor.fetchone() is not None
    cursor.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='gallery_covers'")
    has_new_gallery_table = cursor.fetchone() is not None
    if has_old_gallery_table and not has_new_gallery_table:
        cursor.execute("ALTER TABLE mangadex_covers RENAME TO gallery_covers")
        cursor.execute("DROP INDEX IF EXISTS idx_mangadex_covers_series")
        print("[Migration] Renamed mangadex_covers to gallery_covers")

    cursor.execute("""
        CREATE TABLE IF NOT EXISTS gallery_covers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL,
            source_type TEXT NOT NULL DEFAULT 'mangadex',
            cover_url TEXT NOT NULL,
            volume TEXT,
            locale TEXT,
            note TEXT,
            fetched_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE,
            UNIQUE(series_id, cover_url)
        )
    """)
    # A renamed table predates these two columns; every row it already holds
    # is a MangaDex cover, which is exactly what the source_type default says.
    cursor.execute("PRAGMA table_info(gallery_covers)")
    gallery_columns = {row[1] for row in cursor.fetchall()}
    if "source_type" not in gallery_columns:
        cursor.execute("ALTER TABLE gallery_covers ADD COLUMN source_type TEXT NOT NULL DEFAULT 'mangadex'")
    if "note" not in gallery_columns:
        cursor.execute("ALTER TABLE gallery_covers ADD COLUMN note TEXT")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_gallery_covers_series ON gallery_covers(series_id)")

    # User-defined tags (distinct from the scraped `genres` column) -- a
    # shared, reusable vocabulary the user builds up from the Series Settings
    # modal, filterable from the same dropdown as genres/rating.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS custom_tags (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS series_custom_tags (
            series_id INTEGER NOT NULL,
            tag_id INTEGER NOT NULL,
            PRIMARY KEY (series_id, tag_id),
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE,
            FOREIGN KEY (tag_id) REFERENCES custom_tags(id) ON DELETE CASCADE
        )
    """)
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_series_custom_tags_series ON series_custom_tags(series_id)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_series_custom_tags_tag ON series_custom_tags(tag_id)")

    # Rules from the Fixes page's Tag tab, applied to the scraped `genres`
    # values whenever they're read (see tag_utils.py) -- never written back,
    # so deleting a rule restores the original tags. 'merge' folds `tag`
    # into `target`, 'ban' hides `tag`; *_key hold the casefolded names the
    # rules are matched on.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS tag_rules (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            tag TEXT NOT NULL,
            tag_key TEXT NOT NULL UNIQUE,
            action TEXT NOT NULL CHECK (action IN ('merge', 'ban')),
            target TEXT,
            target_key TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_tag_rules_target ON tag_rules(target_key)")

    # Chapter providers (scanlator groups, e.g. Atsumaru's "Delta"/"Gamma")
    # banned for one series on the Fixes page - the tracker drops their
    # postings before picking one per chapter. An early, never-released
    # version of this table was global (no series_id) - drop it if it's
    # still empty so the per-series one below can be created.
    cursor.execute("PRAGMA table_info(provider_bans)")
    provider_ban_columns = {row[1] for row in cursor.fetchall()}
    if provider_ban_columns and 'series_id' not in provider_ban_columns:
        cursor.execute("SELECT COUNT(*) FROM provider_bans")
        if cursor.fetchone()[0] == 0:
            cursor.execute("DROP TABLE provider_bans")
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS provider_bans (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL,
            source_type TEXT NOT NULL,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(series_id, source_type, name_key),
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
        )
    """)

    # Which providers each source series had when last fetched, keyed by the
    # site's own series id (not ours, so the tracker can write it without
    # knowing which series it's fetching for). The Fixes page lists a
    # series' providers from it so one can be banned.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS source_providers (
            source_type TEXT NOT NULL,
            site_id TEXT NOT NULL,
            name TEXT NOT NULL,
            name_key TEXT NOT NULL,
            chapter_count INTEGER,
            last_seen DATETIME,
            PRIMARY KEY (source_type, site_id, name_key)
        )
    """)

    # Quick-capture scratch list ("Save for Later") for a title or link the
    # user wants to check out later - freeform text, unrelated to the
    # tracked series table, until they act on it and delete it.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS later_items (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT,
            url TEXT,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)

    # Series related to the library's (sequels, spin-offs...) as MangaDex and
    # Atsumaru list them, read while each series' chapters are fetched (see
    # backend/related_series.py). A row is kept once seen - first_seen_at is
    # when it turned up, so a relation that appears later is listed above the
    # rest - and is_initial marks those found by a series' first check (its
    # starting point, not "new"). related_series_from says which tracked
    # series it's related to and how; related_checked when each series'
    # relations were last read from each site.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS related_series (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            source_type TEXT NOT NULL,
            source_id TEXT NOT NULL,
            url TEXT NOT NULL,
            title TEXT,
            cover_url TEXT,
            status TEXT,
            medium TEXT,
            source_created_at TEXT,
            first_seen_at TEXT NOT NULL,
            is_initial INTEGER DEFAULT 0,
            UNIQUE (source_type, source_id)
        )
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS related_series_from (
            related_id INTEGER NOT NULL REFERENCES related_series(id) ON DELETE CASCADE,
            series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
            relation TEXT NOT NULL,
            source_type TEXT NOT NULL,
            UNIQUE (related_id, series_id, relation)
        )
    """)
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_related_from_series ON related_series_from(series_id)")
    # cover_url: fetched only when a related series is shown (see
    # related_series.fill_covers) - '' once looked up and there's none
    cursor.execute("PRAGMA table_info(related_series)")
    if 'cover_url' not in [row[1] for row in cursor.fetchall()]:
        cursor.execute("ALTER TABLE related_series ADD COLUMN cover_url TEXT")
    # A tracked series hidden from the Related list, with the related series
    # it had then (related_series ids, JSON) - one that turns up later brings
    # it back.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS related_hidden (
            series_id INTEGER PRIMARY KEY REFERENCES series(id) ON DELETE CASCADE,
            related_ids TEXT NOT NULL,
            hidden_at TEXT NOT NULL
        )
    """)
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS related_checked (
            series_id INTEGER NOT NULL REFERENCES series(id) ON DELETE CASCADE,
            source_type TEXT NOT NULL,
            checked_at TEXT NOT NULL,
            PRIMARY KEY (series_id, source_type)
        )
    """)

    # Saved filter/sort combinations ("bookmarks") the dashboard's bookmark
    # dropdown lets you switch between in one click. "Default" is seeded
    # below and protected (is_builtin) - it always exists and always
    # reflects the app's actual default filters, as a safe fallback.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS filter_bookmarks (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            is_builtin BOOLEAN DEFAULT 0,
            position INTEGER DEFAULT 0,
            filter_state TEXT NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
    """)
    cursor.execute("SELECT COUNT(*) FROM filter_bookmarks WHERE is_builtin = 1")
    if cursor.fetchone()[0] == 0:
        default_filter_state = json.dumps({
            'status': 'reading',
            'sort': 'unread_first',
            'dir': 'asc',
            'type': [],
            'genre': [],
            'rating': [
                {'name': 'mature', 'mode': 'exclude'},
                {'name': 'explicit', 'mode': 'exclude'}
            ],
            'pubStatus': [],
            'readableOn': [],
            'customTags': []
        })
        cursor.execute("""
            INSERT INTO filter_bookmarks (name, is_builtin, position, filter_state)
            VALUES ('Default', 1, 0, ?)
        """, (default_filter_state,))
        print("[Database] Seeded built-in 'Default' filter bookmark")

    # Per-series corrections a user makes when a source's chapter data is
    # wrong (e.g. Atsumaru mislabeling another series' content under a
    # chapter number, or two Atsumaru scanlator groups both posting the
    # same chapter number under different links). is_banned=1 rows target
    # one exact chapter_url (a source like Atsumaru can have more than one
    # candidate link per chapter number, so banning one must not take a
    # different, still-valid one down with it) - multiple ban rows can
    # coexist for the same (series, source, chapter number) as long as
    # their chapter_url differs (idx_chapter_overrides_ban_unique below).
    # is_banned=0 rows replace a source's chapter with a corrected link (an
    # edit) or inject a chapter that source never reported
    # (source_type='manual') - only one such row per (series, source,
    # chapter number) (idx_chapter_overrides_override_unique below), since
    # only one "corrected" version makes sense at a time. Applied by the
    # scheduler's scan_series() on every scan so it survives the normal
    # chapters-table wipe-and-reinsert.
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS chapter_overrides (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            series_id INTEGER NOT NULL,
            source_type TEXT NOT NULL,
            chapter_number REAL NOT NULL,
            is_banned BOOLEAN NOT NULL DEFAULT 0,
            volume TEXT,
            raw_chapter TEXT,
            title TEXT,
            release_date DATETIME,
            chapter_url TEXT,
            is_oneshot BOOLEAN DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            FOREIGN KEY (series_id) REFERENCES series(id) ON DELETE CASCADE
        )
    """)

    # --- 2. Add missing columns to existing tables ---
    cursor.execute("PRAGMA table_info(series)")
    columns = {row[1] for row in cursor.fetchall()}

    if "searchable_text" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN searchable_text TEXT")

    if "genres" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN genres TEXT")

    if "content_rating" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN content_rating TEXT DEFAULT 'unknown'")

    if "source_type" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN source_type TEXT DEFAULT 'other'")

    # Free-text personal note from the Series Settings modal
    if "notes" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN notes TEXT")
    
    if "created_at" not in columns:
        cursor.execute("ALTER TABLE series ADD COLUMN created_at DATETIME DEFAULT CURRENT_TIMESTAMP")
        # Backfill existing series with a reasonable timestamp (use last_check or now)
        cursor.execute("""
            UPDATE series 
            SET created_at = COALESCE(last_check, CURRENT_TIMESTAMP)
            WHERE created_at IS NULL
        """)
        print("[Database] Added and backfilled created_at column")

    cursor.execute("PRAGMA table_info(chapters)")
    chapters_columns = {row[1] for row in cursor.fetchall()}
    if "source_type" not in chapters_columns:
        # Lets the Chapter Fixes page know which source actually supplied
        # the currently-stored copy of a chapter, so it can only offer to
        # auto-fill a link when it's confident it's that source's own link.
        cursor.execute("ALTER TABLE chapters ADD COLUMN source_type TEXT")
    if "provider" not in chapters_columns:
        # Which group posted the stored copy (Atsumaru's "Delta", "Gamma"...),
        # shown on the Fixes page. NULL for sources without providers.
        cursor.execute("ALTER TABLE chapters ADD COLUMN provider TEXT")

    cursor.execute("PRAGMA table_info(chapter_overrides)")
    if "provider" not in {row[1] for row in cursor.fetchall()}:
        # The provider of a banned/edited link, filled in by the scheduler
        # whenever a scan sees that link (see scan_series)
        cursor.execute("ALTER TABLE chapter_overrides ADD COLUMN provider TEXT")

    # --- 3. Set default meta values ---
    cursor.execute("""
        INSERT OR IGNORE INTO meta (key, value)
        VALUES 
            ('last_dashboard_visit', '1970-01-01T00:00:00Z'),
            ('schema_version', '2')
    """)

    # --- 4. Create indexes ---
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_series_status ON series(status)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_series_title ON series(title)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_chapters_series ON chapters(series_id)")
    cursor.execute("CREATE INDEX IF NOT EXISTS idx_chapter_overrides_series ON chapter_overrides(series_id)")
    cursor.execute("""
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_overrides_override_unique
            ON chapter_overrides(series_id, source_type, chapter_number)
            WHERE is_banned = 0
    """)
    cursor.execute("""
        CREATE UNIQUE INDEX IF NOT EXISTS idx_chapter_overrides_ban_unique
            ON chapter_overrides(series_id, source_type, chapter_number, chapter_url)
            WHERE is_banned = 1
    """)

    release_db(conn)

# ✅ RUN MULTI-SOURCE MIGRATION
    migrate_to_multi_source()
    migrate_chapter_overrides_ban_by_url()

    # Run backfill AFTER releasing DB lock
    clean_stored_source_urls()
    move_kagane_links_to_current_domain()
    repair_double_encoded_columns()
    rebuild_searchable_text_if_needed()
    backfill_searchable_text()

    # ✅ INITIALIZE STATS HISTORY TABLE
    init_stats_history_table()

def update_last_dashboard_visit():
    now = datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute(
        "UPDATE meta SET value = ? WHERE key = 'last_dashboard_visit'",
        (now,)
    )
    release_db(conn)

def get_series_page(page=1, per_page=50):
    offset = (page - 1) * per_page
    conn = get_db()
    conn.row_factory = sqlite3.Row
    cursor = conn.cursor()
    cursor.execute("""
        SELECT *,
               COALESCE(latest_chapter, 0) - current_chapter AS unread_count
        FROM series
        ORDER BY title
        LIMIT ? OFFSET ?
    """, (per_page, offset))
    rows = cursor.fetchall()
    release_db(conn)
    return [dict(row) for row in rows]

def get_series_count():
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT COUNT(*) FROM series")
    count = cursor.fetchone()[0]
    release_db(conn)
    return count

def update_series(series_id, updates):
    conn = get_db()
    cursor = conn.cursor()
    set_clause = ", ".join([f"{k} = ?" for k in updates.keys()])
    values = list(updates.values()) + [series_id]
    cursor.execute(f"UPDATE series SET {set_clause} WHERE id = ?", values)
    release_db(conn)

def add_series(title, source_url, status="plan_to_read", cover_url=None, banner_url=None, anilist_id=None,
               title_en=None, title_romaji=None, title_native=None, source_status=None, alt_titles=None,
               genres=None, content_rating=None, source_type=None):
    """
    Add a new series AND create its primary source entry.
    This is the critical fix for Bug #1.
    """
    source_url = clean_source_url(source_url)
    conn = get_db()
    cursor = conn.cursor()

    try:
        # Ensure table has required columns (for backward compatibility)
        cursor.execute("PRAGMA table_info(series)")
        columns = {row[1] for row in cursor.fetchall()}
        
        # An Activity Log undo passes a deleted series' genres/alt_titles back
        # as the raw JSON text they were stored as -- decode it first, or it
        # would be encoded a second time and the restored series would lose
        # every tag.
        alt_titles = _decode_snapshot_json(alt_titles)
        genres = _decode_snapshot_json(genres)

        alt_titles_json = json.dumps(alt_titles, ensure_ascii=False) if alt_titles else None
        genres_json = json.dumps(genres, ensure_ascii=False) if genres else None
        
        # Build searchable text from all title fields
        searchable_text = build_searchable_text(
            series_search_titles(title, title_en, title_romaji, title_native, alt_titles)
        )

        # Build column list and values dynamically
        cols = [
            "title", "title_en", "title_romaji", "title_native",
            "source_url", "cover_url", "banner_url", "anilist_id",
            "status", "source_status", "alt_titles", "searchable_text"
        ]
        vals = [
            title, title_en, title_romaji, title_native,
            source_url, cover_url, banner_url, anilist_id,
            status, source_status, alt_titles_json, searchable_text
        ]
        
        # Add optional fields if columns exist
        if "genres" in columns:
            cols.append("genres")
            vals.append(genres_json)
        if "content_rating" in columns:
            cols.append("content_rating")
            vals.append(content_rating)
        if "source_type" in columns:
            cols.append("source_type")
            vals.append(source_type)
        
        placeholders = ", ".join(["?"] * len(cols))
        col_names = ", ".join(cols)
        
        cursor.execute(f"""
            INSERT INTO series ({col_names})
            VALUES ({placeholders})
        """, vals)
        
        series_id = cursor.lastrowid
        
        # *** FIX: Create primary source entry ***
        # Detect source type from URL
        if 'mangadex.org' in source_url:
            detected_source_type = 'mangadex'
        elif is_kagane_url(source_url):
            detected_source_type = 'kagane'
        elif 'atsu.moe' in source_url:
            detected_source_type = 'atsu'
        elif 'asurascans.com' in source_url:
            detected_source_type = 'asura'
        elif 'hivetoons.org' in source_url:
            detected_source_type = 'hive'
        elif 'flamecomics.xyz' in source_url:
            detected_source_type = 'flame'
        elif 'en-thunderscans.com' in source_url:
            detected_source_type = 'thunder'
        elif 'comix.to' in source_url:
            detected_source_type = 'comix'
        else:
            detected_source_type = 'unknown'
        
        cursor.execute("""
            INSERT INTO series_sources (series_id, source_url, source_type, is_primary, cover_url)
            VALUES (?, ?, ?, 1, ?)
        """, (series_id, source_url, detected_source_type, cover_url))
        
        release_db(conn)
        return series_id
        
    except sqlite3.IntegrityError as e:
        # CRITICAL: Release the lock before re-raising
        try:
            release_db(conn, commit=False)
        except:
            pass
        # Re-raise so caller can handle it
        raise
    except Exception as e:
        # CRITICAL: Release the lock on ANY error
        try:
            release_db(conn, commit=False)
        except:
            pass
        raise

def get_progress_history_for_stats(series_id):
    """The series' still-live 'progress' log entries, as plain JSON-safe
    dicts - for stapling onto a 'deleted' log entry's old_value snapshot
    (call this BEFORE delete_series()) so that undoing the delete can restore
    the exact chapters_read this series contributed, without needing to find
    those activity_log rows again afterward - the delete clears series_id off
    them (ON DELETE SET NULL) and marks them can_undo = 0."""
    conn = get_db()
    try:
        cursor = conn.cursor()
        cursor.execute("""
            SELECT timestamp, old_value, new_value FROM activity_log
            WHERE series_id = ? AND action_type = 'progress' AND can_undo = 1
        """, (series_id,))
        rows = cursor.fetchall()
    finally:
        release_db(conn)
    history = []
    for timestamp, old_str, new_str in rows:
        try:
            history.append({
                'timestamp': timestamp,
                'old_value': json.loads(old_str) if old_str else {},
                'new_value': json.loads(new_str) if new_str else {},
            })
        except Exception:
            continue
    return history

def delete_series(series_id):
    """
    Delete a series and all its chapters (CASCADE).
    Returns True if successful, False otherwise.
    """
    try:
        conn = get_db()
        cursor = conn.cursor()
        
        # CHANGED: Get series info BEFORE deleting for stats tracking
        cursor.execute("SELECT created_at FROM series WHERE id = ?", (series_id,))
        series_data = cursor.fetchone()

        if not series_data:
            release_db(conn)
            return False

        created_at = series_data[0]

        # Snapshot the series' still-live progress history before it's gone -
        # ON DELETE SET NULL clears series_id off these activity_log rows the
        # moment the series row below is deleted, so this has to happen first.
        cursor.execute("""
            SELECT timestamp, old_value, new_value FROM activity_log
            WHERE series_id = ? AND action_type = 'progress' AND can_undo = 1
        """, (series_id,))
        progress_rows = cursor.fetchall()
        if progress_rows:
            # Deleting the series makes reverting any one of these
            # individually meaningless (and, since their stats are about to
            # be reversed together below, undoing one afterwards would
            # double-reverse it) - so they stop being undoable here.
            cursor.execute("""
                UPDATE activity_log SET can_undo = 0
                WHERE series_id = ? AND action_type = 'progress' AND can_undo = 1
            """, (series_id,))

        # Delete series (chapters will be auto-deleted via CASCADE)
        cursor.execute("DELETE FROM series WHERE id = ?", (series_id,))
        deleted = cursor.rowcount > 0

        release_db(conn)

        # ADDED: Update stats to reflect deletion
        if deleted and created_at:
            try:
                adjust_stats_for_deletion(created_at, progress_rows)
            except Exception as stats_err:
                print(f"[Database] Failed to adjust stats for deletion: {stats_err}")

        return deleted
    except Exception as e:
        print(f"[Database] Delete series {series_id} failed: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False

def _decode_snapshot_json(value):
    """Decode the JSON text of a list/dict column (genres, alt_titles) back
    into the list/dict it holds; anything else passes through unchanged.

    The Activity Log snapshots a deleted series with those columns as their
    raw JSON text, so restoring one hands add_series a *string*."""
    if isinstance(value, str):
        try:
            decoded = json.loads(value)
        except ValueError:
            return value
        if isinstance(decoded, (list, dict)):
            return decoded
    return value


def repair_double_encoded_columns():
    """One-time repair for series restored by an Activity Log undo before
    add_series learned to decode snapshot values: their `genres` / `alt_titles`
    were stored as JSON text wrapped in a second layer of JSON (a string
    containing '["Action", ...]'), which nothing can read, so the restored
    series had lost every tag.

    Decodes those values back into real lists. Only a value that decodes to a
    string which itself decodes to a list/dict is touched, so correct rows and
    anything unrelated are left alone, and it is safe to run on every start.
    Returns how many values were repaired."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT id, genres, alt_titles FROM series")
    repaired = 0
    for series_id, genres, alt_titles in cursor.fetchall():
        fixed = {}
        for column, value in (('genres', genres), ('alt_titles', alt_titles)):
            if not value:
                continue
            try:
                outer = json.loads(value)
            except ValueError:
                continue
            if not isinstance(outer, str):
                continue
            inner = _decode_snapshot_json(outer)
            if isinstance(inner, (list, dict)):
                fixed[column] = json.dumps(inner, ensure_ascii=False)
        if fixed:
            assignments = ', '.join(f"{column} = ?" for column in fixed)
            # searchable_text was built from the garbled alt titles; clearing
            # it lets backfill_searchable_text() (runs right after) rebuild it
            reset_search = ", searchable_text = NULL" if 'alt_titles' in fixed else ""
            cursor.execute(
                f"UPDATE series SET {assignments}{reset_search} WHERE id = ?",
                (*fixed.values(), series_id)
            )
            repaired += len(fixed)
    release_db(conn)
    if repaired:
        print(f"[Database] Repaired {repaired} double-encoded genres/alt_titles value(s) on restored series")
    return repaired


def clean_stored_source_urls():
    """One-time cleanup of source links saved with a "?tab=art"-style query
    (or a #fragment) still on them, before add_series / add_source_to_series
    started stripping it. Rewrites series.source_url and
    series_sources.source_url in place.

    A row whose cleaned link is already used by another row of the same table
    is left as it is - source_url is unique, and merging two entries is not
    something a startup repair should decide. Only rows that actually change
    are touched, so it is safe to run on every start. Returns how many links
    were rewritten."""
    conn = get_db()
    cursor = conn.cursor()
    rewritten = 0
    skipped = 0
    for table in ('series', 'series_sources'):
        cursor.execute(
            f"SELECT id, source_url FROM {table} "
            "WHERE source_url LIKE '%?%' OR source_url LIKE '%#%' OR source_url != TRIM(source_url)"
        )
        for row_id, source_url in cursor.fetchall():
            cleaned = clean_source_url(source_url)
            if not cleaned or cleaned == source_url:
                continue
            cursor.execute(
                f"SELECT 1 FROM {table} WHERE source_url = ? AND id != ?", (cleaned, row_id)
            )
            if cursor.fetchone():
                skipped += 1
                print(f"[Database] Left {table} #{row_id} alone - {cleaned} is already stored on another row")
                continue
            cursor.execute(f"UPDATE {table} SET source_url = ? WHERE id = ?", (cleaned, row_id))
            rewritten += 1
    release_db(conn)
    if rewritten:
        print(f"[Database] Stripped the query string from {rewritten} stored source link(s)"
              + (f" ({skipped} skipped as duplicates)" if skipped else ""))
    return rewritten


# Every column holding a link that can point at Kagane. chapter_overrides
# has to move along with chapters: a banned chapter is matched by its link.
_KAGANE_LINK_COLUMNS = (
    ('series', 'source_url'),
    ('series_sources', 'source_url'),
    ('chapters', 'chapter_url'),
    ('chapter_overrides', 'chapter_url'),
    ('later_items', 'url'),
    ('related_series', 'url'),
)


def move_kagane_links_to_current_domain():
    """Rewrite stored Kagane links on any other Kagane domain (kagane.org,
    .to, ...) to the one in use (source_links.kagane_domain()), so source
    links, chapter-reader links and per-link chapter bans all point at the
    site that answers. Kagane's ids are the same on every domain, so only the
    host changes. Runs at startup and whenever the site check moves Kagane
    to another address (kagane_mirror.py).

    A row whose new link is already stored on another row of a unique column
    is left as it is (UPDATE OR IGNORE) - two series holding the same Kagane
    series is for the user to merge, not a startup repair. Only rows on
    another domain are touched, so it is safe to run on every start. Returns
    how many links were rewritten."""
    base = kagane_base()
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT name FROM sqlite_master WHERE type = 'table'")
    tables = {row[0] for row in cursor.fetchall()}
    rewritten = 0
    try:
        for table, column in _KAGANE_LINK_COLUMNS:
            if table not in tables:
                continue
            # Every Kagane host this column has links on ("https://kagane.org")
            cursor.execute(
                f"SELECT DISTINCT substr({column}, 1, instr(substr({column}, 9), '/') + 7) "
                f"FROM {table} WHERE {column} LIKE 'https://kagane.%/%'"
            )
            hosts = [row[0] for row in cursor.fetchall()]
            for old_base in hosts:
                if old_base == base or not is_kagane_domain(old_base[len('https://'):]):
                    continue
                pattern = old_base + '/%'
                cursor.execute(
                    f"UPDATE OR IGNORE {table} SET {column} = ? || substr({column}, ?) "
                    f"WHERE {column} LIKE ?",
                    (base, len(old_base) + 1, pattern)
                )
                rewritten += cursor.rowcount
                cursor.execute(f"SELECT COUNT(*) FROM {table} WHERE {column} LIKE ?", (pattern,))
                still_old = cursor.fetchone()[0]
                if still_old:
                    print(f"[Database] Left {still_old} {table}.{column} link(s) on {old_base} - "
                          f"the {base} link is already stored on another row")
        conn.commit()
    finally:
        release_db(conn)
    if rewritten:
        print(f"[Database] Moved {rewritten} stored Kagane link(s) to {base}")
    return rewritten


def backfill_searchable_text(rebuild_all=False):
    """Fill in searchable_text for series that have none - or, with
    rebuild_all, rewrite it for every series. Returns how many rows were
    written."""
    conn = get_db()
    cursor = conn.cursor()
    where = "" if rebuild_all else "WHERE searchable_text IS NULL OR searchable_text = ''"
    cursor.execute(f"SELECT id, title, title_en, title_romaji, title_native, alt_titles FROM series {where}")
    rows = cursor.fetchall()
    for row in rows:
        series_id, title, title_en, title_romaji, title_native, alt_titles_json = row
        try:
            alt_titles = json.loads(alt_titles_json) if alt_titles_json else None
        except ValueError:
            alt_titles = None  # unreadable - leave those out rather than index the junk

        searchable_text = build_searchable_text(
            series_search_titles(title, title_en, title_romaji, title_native, alt_titles)
        )
        cursor.execute("UPDATE series SET searchable_text = ? WHERE id = ?", (searchable_text, series_id))
    conn.commit()
    release_db(conn)
    return len(rows)


def rebuild_searchable_text_if_needed():
    """Rewrite every series' searchable_text once per SEARCH_TEXT_VERSION -
    i.e. the first start after the way titles are normalised and stored
    changed - so rows written by an older version don't linger beside new
    ones. Returns how many rows were rewritten (0 once it's up to date)."""
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM meta WHERE key = 'search_text_version'")
    row = cursor.fetchone()
    release_db(conn)
    if row and row[0] == SEARCH_TEXT_VERSION:
        return 0

    rewritten = backfill_searchable_text(rebuild_all=True)
    conn = get_db()
    conn.execute(
        "INSERT OR REPLACE INTO meta (key, value) VALUES ('search_text_version', ?)",
        (SEARCH_TEXT_VERSION,)
    )
    release_db(conn)
    print(f"[Database] Rebuilt the search text of {rewritten} series")
    return rewritten

def get_unread_reading_count():
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("SELECT value FROM meta WHERE key = 'last_dashboard_visit'")
    last_visit = cursor.fetchone()[0]
    cursor.execute("""
        SELECT COUNT(*)
        FROM series s
        WHERE s.status = 'reading'
          AND s.latest_chapter > s.current_chapter
          AND s.latest_release > ?
    """, (last_visit,))
    count = cursor.fetchone()[0]
    release_db(conn)
    return count

# === HISTORICAL STATS TRACKING ===

def init_stats_history_table():
    """Create table for storing historical reading statistics."""
    conn = get_db()
    cursor = conn.cursor()
    
    cursor.execute("""
        CREATE TABLE IF NOT EXISTS stats_history (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            period_type TEXT NOT NULL,  -- 'day', 'week', 'month', 'year'
            period_start TEXT NOT NULL,  -- ISO format date
            period_end TEXT NOT NULL,    -- ISO format date
            series_added INTEGER DEFAULT 0,
            chapters_read INTEGER DEFAULT 0,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
            UNIQUE(period_type, period_start)
        )
    """)
    
    cursor.execute("""
        CREATE INDEX IF NOT EXISTS idx_stats_period ON stats_history(period_type, period_start)
    """)
    
    release_db(conn)
    print("[Database] Stats history table initialized")


def save_period_stats(period_type, period_start, period_end, series_added, chapters_read):
    """Save statistics for a completed period."""
    conn = get_db()
    cursor = conn.cursor()
    
    try:
        cursor.execute("""
            INSERT OR REPLACE INTO stats_history 
            (period_type, period_start, period_end, series_added, chapters_read)
            VALUES (?, ?, ?, ?, ?)
        """, (period_type, period_start, period_end, series_added, chapters_read))
        
        release_db(conn)
        return True
    except Exception as e:
        print(f"[Database] Failed to save period stats: {e}")
        try:
            release_db(conn, commit=False)
        except:
            pass
        return False


def get_stats_history(period_type=None, limit=100):
    """Retrieve historical stats, optionally filtered by period type."""
    conn = get_db()
    cursor = conn.cursor()
    
    if period_type:
        cursor.execute("""
            SELECT period_type, period_start, period_end, series_added, chapters_read, created_at
            FROM stats_history
            WHERE period_type = ?
            ORDER BY period_start DESC
            LIMIT ?
        """, (period_type, limit))
    else:
        cursor.execute("""
            SELECT period_type, period_start, period_end, series_added, chapters_read, created_at
            FROM stats_history
            ORDER BY period_start DESC
            LIMIT ?
        """, (limit,))
    
    rows = cursor.fetchall()
    release_db(conn)
    
    history = []
    for row in rows:
        history.append({
            'period_type': row[0],
            'period_start': row[1],
            'period_end': row[2],
            'series_added': row[3],
            'chapters_read': row[4],
            'created_at': row[5]
        })
    
    return history


def get_yearly_totals():
    """Get total series added and chapters read for each year."""
    conn = get_db()
    cursor = conn.cursor()
    
    cursor.execute("""
        SELECT 
            substr(period_start, 1, 4) as year,
            SUM(series_added) as total_series_added,
            SUM(chapters_read) as total_chapters_read
        FROM stats_history
        WHERE period_type = 'year'
        GROUP BY year
        ORDER BY year DESC
    """)
    
    rows = cursor.fetchall()
    release_db(conn)
    
    yearly_totals = []
    for row in rows:
        yearly_totals.append({
            'year': row[0],
            'series_added': row[1],
            'chapters_read': row[2]
        })

    return yearly_totals


def update_current_period_stats():
    """
    Update stats for current day/week/month/year.
    Call this whenever a series is added or chapters are read.
    """
    from datetime import datetime, timezone, timedelta
    import json
    
    conn = None
    try:
        now = stats_now()
        conn = get_db()
        cursor = conn.cursor()
        
        # === TODAY ===
        today_start = now.replace(hour=0, minute=0, second=0, microsecond=0)
        today_end = now.replace(hour=23, minute=59, second=59, microsecond=999999)
        today_str = today_start.date().isoformat()
        
        # Count series added today (DATETIME() turns the local times into
        # UTC, which created_at is in)
        cursor.execute("""
            SELECT COUNT(*) FROM series
            WHERE DATETIME(created_at) >= DATETIME(?) AND DATETIME(created_at) <= DATETIME(?)
        """, (today_start.isoformat(), today_end.isoformat()))
        series_added_today = cursor.fetchone()[0] or 0
        
        # Count chapters read today
        chapters_read_today = chapters_read_between(cursor, today_start)
        
        # Save today's stats
        cursor.execute("""
            INSERT OR REPLACE INTO stats_history 
            (period_type, period_start, period_end, series_added, chapters_read)
            VALUES (?, ?, ?, ?, ?)
        """, ('day', today_str, today_str, series_added_today, chapters_read_today))
        
        # === THIS WEEK ===
        week_start = (now - timedelta(days=now.weekday())).replace(hour=0, minute=0, second=0, microsecond=0)
        week_end = (week_start + timedelta(days=6)).replace(hour=23, minute=59, second=59, microsecond=999999)
        week_str = week_start.date().isoformat()
        
        cursor.execute("""
            SELECT COUNT(*) FROM series
            WHERE DATETIME(created_at) >= DATETIME(?) AND DATETIME(created_at) <= DATETIME(?)
        """, (week_start.isoformat(), now.isoformat()))
        series_added_week = cursor.fetchone()[0] or 0
        
        chapters_read_week = chapters_read_between(cursor, week_start)
        
        cursor.execute("""
            INSERT OR REPLACE INTO stats_history 
            (period_type, period_start, period_end, series_added, chapters_read)
            VALUES (?, ?, ?, ?, ?)
        """, ('week', week_str, week_end.date().isoformat(), series_added_week, chapters_read_week))
        
        # === THIS MONTH ===
        month_start = now.replace(day=1, hour=0, minute=0, second=0, microsecond=0)
        month_end = (month_start + timedelta(days=32)).replace(day=1) - timedelta(seconds=1)
        month_str = month_start.date().isoformat()
        
        cursor.execute("""
            SELECT COUNT(*) FROM series
            WHERE DATETIME(created_at) >= DATETIME(?) AND DATETIME(created_at) <= DATETIME(?)
        """, (month_start.isoformat(), now.isoformat()))
        series_added_month = cursor.fetchone()[0] or 0
        
        chapters_read_month = chapters_read_between(cursor, month_start)
        
        cursor.execute("""
            INSERT OR REPLACE INTO stats_history 
            (period_type, period_start, period_end, series_added, chapters_read)
            VALUES (?, ?, ?, ?, ?)
        """, ('month', month_str, month_end.date().isoformat(), series_added_month, chapters_read_month))
        
        # === THIS YEAR ===
        year_start = now.replace(month=1, day=1, hour=0, minute=0, second=0, microsecond=0)
        year_end = year_start.replace(year=year_start.year + 1) - timedelta(seconds=1)
        year_str = year_start.date().isoformat()
        
        cursor.execute("""
            SELECT COUNT(*) FROM series
            WHERE DATETIME(created_at) >= DATETIME(?) AND DATETIME(created_at) <= DATETIME(?)
        """, (year_start.isoformat(), now.isoformat()))
        series_added_year = cursor.fetchone()[0] or 0
        
        # Not recounted from activity_log: it only keeps the last
        # ACTIVITY_LOG_RETENTION_DAYS (30) of progress, so a recount would
        # shrink the year to about a month. This month's figure (just
        # computed above) plus the stored rows of the year's earlier months.
        cursor.execute("""
            SELECT COALESCE(SUM(chapters_read), 0) FROM stats_history
            WHERE period_type = 'month' AND period_start >= ? AND period_start < ?
        """, (year_str, month_str))
        chapters_read_year = round(cursor.fetchone()[0] + chapters_read_month, 1)
        
        cursor.execute("""
            INSERT OR REPLACE INTO stats_history 
            (period_type, period_start, period_end, series_added, chapters_read)
            VALUES (?, ?, ?, ?, ?)
        """, ('year', year_str, year_end.date().isoformat(), series_added_year, chapters_read_year))
        
        print(f"[Stats] Updated current period stats: Today={series_added_today}s/{chapters_read_today}ch, Week={series_added_week}s/{chapters_read_week}ch, Month={series_added_month}s/{chapters_read_month}ch, Year={series_added_year}s/{chapters_read_year}ch")
        
    except Exception as e:
        print(f"[Stats] Failed to update current period stats: {e}")
        import traceback
        traceback.print_exc()
    finally:
        if conn is not None:
            try:
                release_db(conn)
            except Exception as release_err:
                print(f"[Stats] Failed to release DB in update_current_period_stats: {release_err}")

def _parse_activity_timestamp(timestamp_str):
    """Parses either timestamp format this app stores: activity_log's own
    ISO-8601 with a trailing 'Z', or series.created_at from SQLite's DEFAULT
    CURRENT_TIMESTAMP, which is UTC but stored with no timezone marker (e.g.
    "2026-08-28 15:30:00", not ISO 8601) and so comes back naive -- attach
    UTC explicitly or it can't be compared against an aware datetime."""
    dt = datetime.fromisoformat(timestamp_str.replace('Z', '+00:00'))
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt

def _chapter_progress_delta(old_value, new_value):
    """The change in chapters one 'progress' activity-log entry made:
    starting a series counts every chapter up to the new one, a reset to
    "Not started" takes them all back. Summed per series and day by
    progress_chapters_read(), which is what's counted. The chapter picked
    when adding a series (flagged on_add) is where it was already up to,
    not chapters read that day, so it counts for nothing."""
    old_ch = (old_value or {}).get('chapter', -1)
    new_ch = (new_value or {}).get('chapter', -1)
    if (new_value or {}).get('on_add'):
        return 0.0
    if new_ch >= 0:
        if old_ch == -1:
            return float(new_ch)
        if old_ch >= 0:
            return float(new_ch) - float(old_ch)
        return 0.0
    if new_ch == -1 and old_ch >= 0:
        return -float(old_ch)
    return 0.0

# The days the Stats page counts in: the user's own (Paris), not UTC - a
# chapter read at 1am belongs to that day, not the one before (it broke the
# streak of a day read only after midnight). TIMEZONE in .env (an IANA name
# like "Europe/Paris") sets another. Stats rows from before this were cut
# in UTC; scripts/recount_daily_reads.py recounts the ones the log covers.
DEFAULT_STATS_TIMEZONE = 'Europe/Paris'

def stats_tz():
    return _stats_zone(os.environ.get('TIMEZONE') or DEFAULT_STATS_TIMEZONE)

@functools.lru_cache(maxsize=None)
def _stats_zone(name):
    # cached: it's asked for every progress entry counted, so a bad name
    # warns once rather than once per entry
    from zoneinfo import ZoneInfo
    try:
        return ZoneInfo(name)
    except Exception:
        print(f"[Stats] Unknown TIMEZONE {name!r} - using {DEFAULT_STATS_TIMEZONE}")
        return ZoneInfo(DEFAULT_STATS_TIMEZONE)

def stats_now():
    return datetime.now(stats_tz())

def stats_day(timestamp):
    """The stats day ('YYYY-MM-DD') a UTC timestamp (the activity log's
    text, or a datetime) falls on."""
    if not isinstance(timestamp, datetime):
        timestamp = _parse_activity_timestamp(str(timestamp))
    return timestamp.astimezone(stats_tz()).date().isoformat()

def stats_day_start(day):
    """The start of a stats day ('YYYY-MM-DD'), as an aware datetime."""
    return datetime.fromisoformat(day).replace(tzinfo=stats_tz())

def _log_time(moment):
    """An aware datetime as the activity log writes its timestamps (UTC,
    trailing Z), so the two compare as text."""
    return moment.astimezone(timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%fZ')

def _progress_value(value):
    if isinstance(value, str):
        try:
            return json.loads(value) if value else {}
        except ValueError:
            return {}
    return value or {}

def progress_chapters_by_day(rows):
    """{(series key, stats day): chapters read} over 'progress' activity-log
    rows (series key, timestamp, old_value, new_value - values as dicts or
    their JSON text), the day as stats_day() gives it: each series' net
    change of progress that day, never below 0. Taking a series back cancels what was read of it that same day
    (overshot to 110, back to 109), but no more: correcting a chapter set on
    another day (Snow & Ink, 25 since September, put back to 11) used to
    take 14 off that day's reading of everything else - a day with 10
    chapters read came out at -4 and broke the streak."""
    nets = {}
    for key, timestamp, old_value, new_value in rows:
        delta = _chapter_progress_delta(_progress_value(old_value), _progress_value(new_value))
        day = stats_day(timestamp)
        nets[(key, day)] = nets.get((key, day), 0.0) + delta
    return {k: max(0.0, v) for k, v in nets.items()}

def chapters_read_between(cursor, start, end=None):
    """Chapters read from start up to end (aware datetimes; end not
    included, None = now) - the live (not undone) progress entries, counted
    by progress_chapters_by_day()."""
    end_text = _log_time(end) if end is not None else None
    cursor.execute("""
        SELECT id, series_id, timestamp, old_value, new_value
        FROM activity_log
        WHERE action_type = 'progress' AND can_undo = 1
          AND timestamp >= ? AND (? IS NULL OR timestamp < ?)
    """, (_log_time(start), end_text, end_text))
    rows = [(series_id if series_id is not None else f'log{log_id}', ts, old, new)
            for log_id, series_id, ts, old, new in cursor.fetchall()]
    return round(sum(progress_chapters_by_day(rows).values()), 1)

def _apply_stats_delta(cursor, event_time, chapters_delta=0.0, series_delta=0):
    """Adds chapters_delta/series_delta (either can be negative, to reverse
    something that was already counted) to the day/week/month/year
    stats_history rows that event_time's OWN moment falls into - not "now".
    A row that was never created (nothing happened in that bucket yet, or it
    predates daily-row tracking) is nothing to correct, so the UPDATE just
    matches zero rows there."""
    if not chapters_delta and not series_delta:
        return
    day_start = event_time.astimezone(stats_tz()).replace(hour=0, minute=0, second=0, microsecond=0)
    week_start = day_start - timedelta(days=day_start.weekday())
    month_start = day_start.replace(day=1)
    year_start = day_start.replace(month=1, day=1)
    for period_type, period_start in (
        ('day', day_start), ('week', week_start), ('month', month_start), ('year', year_start)
    ):
        cursor.execute("""
            UPDATE stats_history
            SET chapters_read = MAX(0, chapters_read + ?),
                series_added = MAX(0, series_added + ?)
            WHERE period_type = ? AND period_start = ?
        """, (chapters_delta, series_delta, period_type, period_start.date().isoformat()))

def adjust_stats_for_progress_undo(timestamp_str, old_value, new_value, series_id, log_id):
    """Reverses the chapters_read a 'progress' activity-log entry (log_id)
    added, at the day/week/month/year buckets its OWN timestamp falls in -
    call this when that entry is undone, or a chapter marked read on a past
    day would inflate that day's (and week's/month's/year's) totals forever,
    since reverting series.current_chapter alone never touches stats_history.
    What it added is its series' count for that day with it, less without it
    (see progress_chapters_by_day). The entry is closed out (can_undo = 0)
    here, so a bulk undo reversing several of one series' entries in a row
    counts each against the ones still standing."""
    conn = None
    try:
        event_time = _parse_activity_timestamp(timestamp_str)
        conn = get_db()
        cursor = conn.cursor()
        day_start = stats_day_start(stats_day(event_time))
        cursor.execute("""
            SELECT id, timestamp, old_value, new_value FROM activity_log
            WHERE series_id = ? AND action_type = 'progress' AND can_undo = 1
              AND timestamp >= ? AND timestamp < ?
        """, (series_id, _log_time(day_start), _log_time(day_start + timedelta(days=1))))
        rows = cursor.fetchall()
        others = [(series_id, ts, old, new) for entry_id, ts, old, new in rows if entry_id != log_id]
        with_it = others + [(series_id, timestamp_str, old_value, new_value)]
        added = sum(progress_chapters_by_day(with_it).values()) - sum(progress_chapters_by_day(others).values())
        _apply_stats_delta(cursor, event_time, chapters_delta=-added)
        cursor.execute("UPDATE activity_log SET can_undo = 0 WHERE id = ?", (log_id,))
    except Exception as e:
        print(f"[Stats] Failed to reverse stats for undone progress: {e}")
    finally:
        if conn is not None:
            try:
                release_db(conn)
            except Exception as release_err:
                print(f"[Stats] Failed to release DB in adjust_stats_for_progress_undo: {release_err}")

def adjust_stats_for_deletion(created_at_str, progress_rows=()):
    """
    Adjust stats when a series is deleted: decrements series_added for the
    day/week/month/year it was originally added in (whichever of those the
    deletion is still within - unlike a same-day undo, a series added weeks
    ago that gets deleted still needs ITS OWN past buckets corrected, not
    just today's), and reverses every not-yet-undone chapter-progress entry
    logged for it, each at its own timestamp's buckets - otherwise chapters
    read on a since-deleted series stay counted in Reading history forever.

    progress_rows: (timestamp, old_value, new_value) tuples for that
    series' still-live 'progress' log entries, snapshotted by the caller
    BEFORE the delete - series_id on those rows is cleared the moment the
    series is gone (ON DELETE SET NULL), so they can't be looked up after.
    """
    conn = None
    try:
        created_at = _parse_activity_timestamp(created_at_str)
        conn = get_db()
        cursor = conn.cursor()

        _apply_stats_delta(cursor, created_at, series_delta=-1)

        # Its count for each day it was read (see progress_chapters_by_day)
        days = progress_chapters_by_day([(0, ts, old, new) for ts, old, new in progress_rows])
        for (_, day), read in days.items():
            try:
                _apply_stats_delta(cursor, stats_day_start(day), chapters_delta=-read)
            except Exception:
                continue

        print(f"[Stats] Adjusted stats for deleted series (created: {created_at.date()}, "
              f"{len(progress_rows)} progress entries reversed over {len(days)} day(s))")

    except Exception as e:
        print(f"[Stats] Failed to adjust stats for deletion: {e}")
        import traceback
        traceback.print_exc()
    finally:
        if conn is not None:
            try:
                release_db(conn)
            except Exception as release_err:
                print(f"[Stats] Failed to release DB in adjust_stats_for_deletion: {release_err}")

def restore_stats_for_series(created_at_str, progress_history=()):
    """
    The inverse of adjust_stats_for_deletion(): re-adds series_added at the
    day/week/month/year the series was ORIGINALLY added in (not wherever
    "now" is when it's restored), and every progress entry's chapters_read,
    each at its own original timestamp's buckets - called when a 'deleted'
    log entry is undone, so restoring a series puts Reading history back
    exactly where it was before the delete, not where a fresh add today
    would put it.

    progress_history: the list of {'timestamp', 'old_value', 'new_value'}
    entries get_progress_history_for_stats() captured before the delete, off
    the 'deleted' log's old_value snapshot.
    """
    conn = None
    try:
        created_at = _parse_activity_timestamp(created_at_str)
        conn = get_db()
        cursor = conn.cursor()

        _apply_stats_delta(cursor, created_at, series_delta=1)

        days = progress_chapters_by_day([(0, entry['timestamp'], entry.get('old_value'), entry.get('new_value'))
                                         for entry in progress_history if entry.get('timestamp')])
        for (_, day), read in days.items():
            try:
                _apply_stats_delta(cursor, stats_day_start(day), chapters_delta=read)
            except Exception:
                continue

        print(f"[Stats] Restored stats for undeleted series (created: {created_at.date()}, "
              f"{len(progress_history)} progress entries restored over {len(days)} day(s))")

    except Exception as e:
        print(f"[Stats] Failed to restore stats for undeleted series: {e}")
    finally:
        if conn is not None:
            try:
                release_db(conn)
            except Exception as release_err:
                print(f"[Stats] Failed to release DB in restore_stats_for_series: {release_err}")

def cleanup_old_stats(keep_days=90, keep_years=True):
    """
    Clean up old statistics to prevent database bloat.
    
    Args:
        keep_days: How many days of daily stats to keep (default: 90)
        keep_years: If True, never delete yearly stats (default: True)
    """
    from datetime import datetime, timezone, timedelta
    
    conn = None
    try:
        now = datetime.now(timezone.utc)
        cutoff_date = (now - timedelta(days=keep_days)).date().isoformat()
        
        conn = get_db()
        cursor = conn.cursor()
        
        # Delete old daily stats (keep last 90 days)
        cursor.execute("""
            DELETE FROM stats_history 
            WHERE period_type = 'day' 
            AND period_start < ?
        """, (cutoff_date,))
        deleted_days = cursor.rowcount
        
        # Delete old weekly stats (keep last ~1 year = 52 weeks)
        week_cutoff = (now - timedelta(days=365)).date().isoformat()
        cursor.execute("""
            DELETE FROM stats_history 
            WHERE period_type = 'week' 
            AND period_start < ?
        """, (week_cutoff,))
        deleted_weeks = cursor.rowcount
        
        # Delete old monthly stats (keep last 2 years = 24 months)
        month_cutoff = (now - timedelta(days=730)).date().isoformat()
        cursor.execute("""
            DELETE FROM stats_history 
            WHERE period_type = 'month' 
            AND period_start < ?
        """, (month_cutoff,))
        deleted_months = cursor.rowcount
        
        # NEVER delete yearly stats (keep forever)
        
        release_db(conn)
        print(f"[Stats Cleanup] Removed {deleted_days} old daily stats, {deleted_weeks} old weekly stats, {deleted_months} old monthly stats")
        
    except Exception as e:
        print(f"[Stats Cleanup] Failed: {e}")
        if conn:
            try:
                release_db(conn, commit=False)
            except:
                pass