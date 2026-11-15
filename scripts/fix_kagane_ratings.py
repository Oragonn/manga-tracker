"""
One-time fix: re-reads the content rating of Kagane series that were stored
as "safe" while Kagane's rating couldn't be read.

In 2026-11 Kagane stopped sending its content_rating field (it now sends
age_rating + is_pornographic), and the tracker treats a missing rating as
"safe" - so every Kagane series added (or Kagane source attached) since then
got "safe", whatever it really is. New adds read the new fields
(trackers/kagane.kagane_content_rating); this puts the ones already stored
right.

Only Kagane sources whose own stored rating is "safe" (or that have none
stored, on a series rated "safe") are fetched - a non-safe one was read
before the change and is right. For each:
  * the source's own metadata gets Kagane's real rating;
  * the series' rating is changed too, but only if it came from Kagane: it
    still equals the "safe" the source stored, and the series has no
    MangaDex source (the one source whose rating outranks Kagane's).
    A rating you changed by hand isn't "safe" any more, so it's left alone.

Usage: venv\\Scripts\\python.exe scripts\\fix_kagane_ratings.py [--apply]
(or venv/bin/python3 scripts/fix_kagane_ratings.py --apply on Linux)

Without --apply it only lists what would change. Safe to re-run. It starts
its own Kagane browser (one series every couple of seconds); run it from the
project root, same as the server, so it opens the same data/tracker.db.
"""
import argparse
import sys
import time
from pathlib import Path

PROJECT_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(PROJECT_ROOT))

from backend.database import init_db, get_db, release_db
from backend.source_metadata import load_source_metadata, metadata_from_info, save_source_metadata


def main():
    # A title like "...♡" mustn't crash the run on a console that can't print it
    sys.stdout.reconfigure(errors='replace')
    parser = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    parser.add_argument('--apply', action='store_true', help='write the changes (default: only list them)')
    args = parser.parse_args()

    init_db()
    conn = get_db()
    cursor = conn.cursor()
    cursor.execute("""
        SELECT ss.id, ss.series_id, ss.source_url, ss.metadata, s.title, s.content_rating,
               EXISTS (SELECT 1 FROM series_sources m
                       WHERE m.series_id = s.id AND m.source_type = 'mangadex') AS has_mangadex
        FROM series_sources ss
        JOIN series s ON s.id = ss.series_id
        WHERE ss.source_type = 'kagane'
        ORDER BY s.title COLLATE NOCASE
    """)
    rows = cursor.fetchall()
    release_db(conn)

    candidates = []
    for source_id, series_id, url, raw_meta, title, series_rating, has_mangadex in rows:
        meta = load_source_metadata(raw_meta)
        stored = meta.get('content_rating') if meta else None
        # A source with nothing stored only matters when its series is
        # "safe" - otherwise the series' rating didn't come out of the bug.
        if stored == 'safe' or (stored is None and series_rating == 'safe'):
            candidates.append((source_id, series_id, url, meta, stored, title, series_rating, has_mangadex))

    print(f"{len(rows)} Kagane sources, {len(candidates)} stored as safe (or unrated) to re-check."
          f"{'' if args.apply else ' DRY RUN - nothing will be written (pass --apply).'}\n")

    # Imported only now: importing the Kagane tracker starts its browser.
    from backend.trackers.kagane import extract_series_id, get_series_info

    series_changed = sources_changed = failed = 0
    for i, (source_id, series_id, url, meta, stored, title, series_rating, has_mangadex) in enumerate(candidates, 1):
        prefix = f"[{i}/{len(candidates)}]"
        kagane_id = extract_series_id(url)
        if not kagane_id:
            print(f"{prefix} [skip] {title}: no Kagane id in {url}")
            failed += 1
            continue
        try:
            info = get_series_info(kagane_id)
        except Exception as e:
            print(f"{prefix} [fail] {title}: {str(e)[:120]}")
            failed += 1
            continue
        if not info:
            print(f"{prefix} [fail] {title}: nothing returned")
            failed += 1
            continue
        rating = info.get('content_rating') or 'safe'

        new_meta = dict(meta) if meta else metadata_from_info(info)
        source_needs_update = meta is None or new_meta.get('content_rating') != rating
        new_meta['content_rating'] = rating

        series_note = ''
        update_series = False
        if rating != series_rating:
            if series_rating != 'safe':
                series_note = f" (series kept as {series_rating}: not from Kagane / set by hand)"
            elif has_mangadex:
                series_note = " (series kept as safe: its MangaDex source's rating wins)"
            else:
                update_series = True

        if not source_needs_update and not update_series:
            print(f"{prefix} [same] {title}: {rating}{series_note}")
            continue

        if args.apply:
            conn = get_db()
            cursor = conn.cursor()
            save_source_metadata(cursor, source_id, new_meta)
            if update_series:
                cursor.execute("UPDATE series SET content_rating = ? WHERE id = ? AND content_rating = 'safe'",
                               (rating, series_id))
            release_db(conn)  # commits

        sources_changed += 1
        if update_series:
            series_changed += 1
            print(f"{prefix} [ok]   {title}: safe -> {rating}")
        else:
            print(f"{prefix} [src]  {title}: Kagane source {stored or 'unrated'} -> {rating}{series_note}")
        time.sleep(1)

    verb = 'changed' if args.apply else 'would change'
    print(f"\nDone: {series_changed} series {verb} rating, {sources_changed} Kagane source(s) {verb}, "
          f"{failed} couldn't be fetched.")


if __name__ == '__main__':
    main()
