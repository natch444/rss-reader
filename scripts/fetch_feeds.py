#!/usr/bin/env python3
"""Fetch every feed in feeds.config.json and write a single JSON snapshot.

Runs in GitHub Actions (no CORS, no proxy), so the page only has to load one
same-origin file. Standard library only.

Usage: python3 scripts/fetch_feeds.py [--config feeds.config.json] [--out data/feeds.json]
"""
import argparse
import html
import json
import os
import re
import sys
import urllib.request
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from html.parser import HTMLParser

MAX_ITEMS = 20
DESC_LEN = 280
TIMEOUT = 20
USER_AGENT = "Mozilla/5.0 (compatible; static-rss-reader/1.0)"


class _TextExtractor(HTMLParser):
    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self._skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in ("script", "style"):
            self._skip += 1

    def handle_endtag(self, tag):
        if tag in ("script", "style") and self._skip:
            self._skip -= 1

    def handle_data(self, data):
        if not self._skip:
            self.parts.append(data)


def html_to_text(raw):
    if not raw:
        return ""
    p = _TextExtractor()
    try:
        p.feed(raw)
        p.close()
        text = "".join(p.parts)
    except Exception:
        text = re.sub(r"<[^>]+>", " ", raw)
    return re.sub(r"\s+", " ", html.unescape(text)).strip()


def truncate(text, n=DESC_LEN):
    if len(text) <= n:
        return text
    cut = text[:n].rsplit(" ", 1)[0]
    return cut.rstrip(" ,.;:") + "…"


def parse_date(value):
    if not value:
        return None
    value = value.strip()
    dt = None
    try:
        dt = parsedate_to_datetime(value)
    except (TypeError, ValueError, IndexError):
        try:
            dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
        except ValueError:
            return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def local(tag):
    return tag.rsplit("}", 1)[-1] if isinstance(tag, str) else ""


def child_text(el, *names):
    for name in names:
        for c in el:
            if local(c.tag) == name and (c.text or "").strip():
                return c.text.strip()
    return ""


def item_link(el):
    alt = None
    for c in el:
        if local(c.tag) != "link":
            continue
        if (c.text or "").strip():
            return c.text.strip()
        href = c.get("href")
        if href and c.get("rel", "alternate") == "alternate":
            return href
        alt = alt or href
    return alt or child_text(el, "guid", "id")


def parse_feed(xml_bytes):
    root = ET.fromstring(xml_bytes)
    entries = [e for e in root.iter() if local(e.tag) in ("item", "entry")]
    items = []
    for e in entries:
        link = item_link(e)
        if not link.startswith(("http://", "https://")):
            continue
        desc = html_to_text(child_text(e, "description", "summary", "content", "encoded"))
        if desc.startswith("Article URL:"):  # hnrss boilerplate, no real summary
            desc = ""
        items.append({
            "title": html_to_text(child_text(e, "title")) or "(untitled)",
            "link": link,
            "description": truncate(desc),
            "date": parse_date(child_text(e, "pubDate", "published", "updated", "date")),
        })
    items.sort(key=lambda i: i["date"] or "", reverse=True)
    return items[:MAX_ITEMS]


def fetch(feed):
    out = {k: feed[k] for k in ("name", "url", "category")}
    try:
        req = urllib.request.Request(feed["url"], headers={
            "User-Agent": USER_AGENT,
            "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml, */*",
        })
        with urllib.request.urlopen(req, timeout=TIMEOUT) as resp:
            out["items"] = parse_feed(resp.read())
        out["error"] = None
        print(f"ok   {len(out['items']):>3} items  {feed['name']}", file=sys.stderr)
    except Exception as exc:  # one broken feed must not break the others
        out["items"] = []
        out["error"] = f"{type(exc).__name__}: {exc}"[:200]
        print(f"FAIL {feed['name']}: {out['error']}", file=sys.stderr)
    return out


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--config", default="feeds.config.json")
    ap.add_argument("--out", default="data/feeds.json")
    args = ap.parse_args()

    with open(args.config, encoding="utf-8") as f:
        feeds = json.load(f)

    with ThreadPoolExecutor(max_workers=8) as pool:
        results = list(pool.map(fetch, feeds))

    snapshot = {
        "generatedAt": datetime.now(timezone.utc).isoformat().replace("+00:00", "Z"),
        "feeds": results,
    }
    os.makedirs(os.path.dirname(args.out) or ".", exist_ok=True)
    with open(args.out, "w", encoding="utf-8") as f:
        json.dump(snapshot, f, ensure_ascii=False, separators=(",", ":"))

    failed = sum(1 for r in results if r["error"])
    print(f"wrote {args.out}: {len(results) - failed}/{len(results)} feeds ok", file=sys.stderr)
    # Only fail the build if every feed failed (likely a network outage).
    return 1 if failed == len(results) else 0


if __name__ == "__main__":
    sys.exit(main())
