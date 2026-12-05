#!/usr/bin/env python3
"""Collect bounded catalog sitemap evidence from the public edge."""

import argparse
from datetime import datetime, timezone
from html.parser import HTMLParser
import json
import re
import subprocess
import xml.etree.ElementTree as ET


ORIGINS = {
    "staging": "https://next.togetherweown.com",
    "production": "https://togetherweown.com",
}
SITEMAP_PATH = "/sitemap_index.xml?catalog="
NS = "{http://www.sitemaps.org/schemas/sitemap/0.9}"
INDEX_BYTES = 8 * 1024 * 1024
PAGE_BYTES = 2 * 1024 * 1024
METADATA_BYTES = 4096
GAME_PAGE_SIZE = 1000
INDEX_PAGE_LIMIT = 50_000
ISSUE_LIMIT = 20


class ProbeError(Exception):
    pass


def get(url, byte_limit):
    # Disable curl config and URL globbing. Curl does not follow redirects by default.
    args = [
        "curl", "--disable", "--silent", "--globoff", "--proto", "=https",
        "--max-time", "10", "--max-filesize", str(byte_limit),
        "--user-agent", "two-web-catalog-sitemap-check/1.0",
        "--write-out", "\n%{content_type}\n%{http_code}", "--", url,
    ]
    try:
        with subprocess.Popen(args, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL) as curl:
            output = curl.stdout.read(byte_limit + METADATA_BYTES + 1)
            if len(output) > byte_limit + METADATA_BYTES:
                curl.kill()
                raise ProbeError("response exceeds byte limit")
            code = curl.wait()
    except OSError as error:
        raise ProbeError("curl could not start or read the response") from error
    if code == 63:
        raise ProbeError("response exceeds byte limit")
    if code != 0:
        raise ProbeError(f"transfer failed (curl exit {code})")
    parts = output.rsplit(b"\n", 2)
    if len(parts) != 3 or not re.fullmatch(rb"[1-5][0-9]{2}", parts[2]):
        raise ProbeError("response status unavailable")
    body, content_type, status = parts
    if len(body) > byte_limit or len(content_type) > METADATA_BYTES:
        raise ProbeError("response exceeds byte limit")
    return int(status), content_type.split(b";", 1)[0].strip().lower(), body


class SitemapTree(ET.TreeBuilder):
    def doctype(self, name, pubid, system):
        raise ProbeError("XML document type is forbidden")


def sitemap_entries(url, root_name, entry_name, entry_limit, byte_limit):
    status, content_type, body = get(url, byte_limit)
    if status != 200:
        raise ProbeError(f"HTTP {status}, expected 200")
    if content_type not in (b"application/xml", b"text/xml"):
        raise ProbeError("expected XML content type")
    try:
        root = ET.fromstring(body, parser=ET.XMLParser(target=SitemapTree()))
    except (ET.ParseError, LookupError, ValueError) as error:
        raise ProbeError("malformed sitemap XML") from error
    if root.tag != NS + root_name or not 1 <= len(root) <= entry_limit:
        raise ProbeError(f"expected {root_name} with 1 to {entry_limit} entries")
    if any(entry.tag != NS + entry_name for entry in root):
        raise ProbeError(f"expected {entry_name} elements in {root_name}")
    return root


def location(entry):
    locs = entry.findall(NS + "loc")
    if len(locs) == 1 and len(locs[0]) == 0:
        return (locs[0].text or "").strip()
    return ""


class CanonicalLinks(HTMLParser):
    def __init__(self):
        super().__init__()
        self.in_head = False
        self.template_depth = 0
        self.hrefs = []

    def handle_starttag(self, tag, attrs):
        if tag == "head" and not self.template_depth:
            self.in_head = True
        if not self.in_head:
            return
        if tag == "template":
            self.template_depth += 1
        if tag == "body" and not self.template_depth:
            self.in_head = False
        if tag == "link" and not self.template_depth:
            attributes = dict(attrs)
            if "canonical" in (attributes.get("rel") or "").lower().split():
                self.hrefs.append(attributes.get("href"))

    def handle_endtag(self, tag):
        if tag == "template" and self.template_depth:
            self.template_depth -= 1
        if tag == "head" and not self.template_depth:
            self.in_head = False


def sample_game(url, game_url, report):
    sample = {"url": url, "status": None, "self_canonical": None}
    report["samples"].append(sample)
    try:
        status, content_type, body = get(url, PAGE_BYTES)
        sample["status"] = status
        if status != 200:
            raise ProbeError(f"HTTP {status}, expected 200")
        if content_type != b"text/html":
            raise ProbeError("expected HTML content type")
        parser = CanonicalLinks()
        try:
            parser.feed(body.decode("utf-8", errors="replace"))
            parser.close()
        except AssertionError as error:
            raise ProbeError("malformed game HTML") from error
        sample["self_canonical"] = parser.hrefs == [url]
        if len(parser.hrefs) != 1:
            raise ProbeError(f"expected one canonical in the HTML head, found {len(parser.hrefs)}")
        if not sample["self_canonical"]:
            actual = parser.hrefs[0] or ""
            detail = actual if game_url.fullmatch(actual) else "invalid or off-origin URL"
            raise ProbeError(f"canonical mismatch ({detail})")
    except ProbeError as error:
        add_issue(report, url, str(error))


def add_issue(report, where, reason):
    report["issue_count"] += 1
    if len(report["issues"]) < ISSUE_LIMIT:
        report["issues"].append({"where": where, "reason": reason})


def check_boundary(url, game_url, report, seen):
    boundary = {"url": url, "entries": None}
    report["boundaries"].append(boundary)
    try:
        entries = sitemap_entries(url, "urlset", "url", GAME_PAGE_SIZE, PAGE_BYTES)
    except ProbeError as error:
        add_issue(report, url, str(error))
        return
    boundary["entries"] = len(entries)
    # Sample actual entry positions so invalid entries cannot shift coverage.
    sample_positions = {0, len(entries) // 2, len(entries) - 1}
    for i, entry in enumerate(entries):
        loc = location(entry)
        if not game_url.fullmatch(loc):
            add_issue(report, url, f"entry {i + 1}: invalid or off-origin game URL")
            continue
        if loc in seen:
            add_issue(report, url, f"entry {i + 1}: duplicate game URL {loc}")
            continue
        seen.add(loc)
        if i in sample_positions:
            sample_game(loc, game_url, report)


def check(origin):
    index = origin + SITEMAP_PATH + "index"
    report = {
        "checked_at": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "index": index,
        "children": None,
        "boundaries": [],
        "samples": [],
        "issue_count": 0,
        "issues": [],
    }
    try:
        entries = sitemap_entries(index, "sitemapindex", "sitemap", INDEX_PAGE_LIMIT, INDEX_BYTES)
    except ProbeError as error:
        add_issue(report, index, str(error))
        return report

    report["children"] = len(entries)
    child_base = origin + SITEMAP_PATH
    for page, entry in enumerate(entries, start=1):
        if location(entry) != f"{child_base}{page}":
            add_issue(report, index, f"entry {page}: expected {child_base}{page}")
    if report["issue_count"]:
        return report

    game_url = re.compile(
        re.escape(origin) + r"/games/(?=[a-z0-9-]{1,55}$)[a-z0-9]+(?:-[a-z0-9]+)*"
    )
    seen = set()
    check_boundary(f"{child_base}1", game_url, report, seen)
    if len(entries) > 1:
        check_boundary(f"{child_base}{len(entries)}", game_url, report, seen)
    return report


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--target", required=True, choices=ORIGINS)
    args = parser.parse_args()
    report = check(ORIGINS[args.target])
    print(json.dumps(report, indent=2))
    return int(report["issue_count"] > 0)


if __name__ == "__main__":
    raise SystemExit(main())
