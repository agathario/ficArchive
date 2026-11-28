"""
assets/epub_convert.py
======================
One-off converter for fic .epub files (one chapter per xhtml file, AO3 work
ID in the dc:identifier, e.g. "urn:ao3:89311266"). Rebuilds the work in the
same layout as an AO3 HTML download and writes it to staging/ as
{workID}_{slug}.html, ready for phase4_process.py.

    python assets/epub_convert.py ~/Downloads/Some_Fic.epub [options]

The epub only carries title, author, summary and fandoms, so the rest of the
AO3 preface can be filled in by hand:

    --rating "Explicit"  --relationship "Agatha Harkness/Rio Vidal"
    --words 65003  --chapters "6/?"  --published 2026-01-01  --updated 2026-11-01

Words defaults to a count of the chapter text, chapters to "N/?", and
updated to the epub's dcterms:modified date.

Skips any work ID already in archive/ or staging/.
"""

import argparse
import html
import re
import sys
import warnings
import zipfile
from pathlib import Path, PurePosixPath
from urllib.parse import quote

from bs4 import BeautifulSoup, XMLParsedAsHTMLWarning

warnings.filterwarnings("ignore", category=XMLParsedAsHTMLWarning)

sys.path.insert(0, str(Path(__file__).resolve().parent))
from mht_convert import STAGING_DIR, existing_ids, slugify  # noqa: E402


def tag_link(name: str) -> str:
    url = "https://archiveofourown.org/tags/" + quote(name.replace("/", "*s*"), safe="*()")
    return f'<a href="{url}">{html.escape(name)}</a>'


def read_epub(path: Path):
    """Return (opf soup, [chapter soups in spine order])."""
    z = zipfile.ZipFile(path)
    container = BeautifulSoup(z.read("META-INF/container.xml"), "html.parser")
    opf_path = container.find("rootfile")["full-path"]
    opf = BeautifulSoup(z.read(opf_path), "html.parser")
    root = PurePosixPath(opf_path).parent
    items = {i["id"]: i for i in opf.find_all("item")}
    chapters = []
    for ref in opf.find("spine").find_all("itemref"):
        item = items[ref["idref"]]
        if "nav" in item.get("properties", "") or item["id"] == "cover":
            continue
        doc = BeautifulSoup(z.read(str(root / item["href"])), "html.parser")
        if doc.find("h2"):
            chapters.append(doc)
    return opf, chapters


def chapter_body(doc) -> str:
    body = doc.select_one("div.chapter-body") or doc.body
    for p in body.find_all("p"):
        if not p.get_text().replace("\xa0", "").strip() and not p.find("img"):
            p.decompose()
        elif p.get("align") == "justify":
            del p["align"]
    return body.decode_contents().strip()


def build(opf, chapters, work_id: str, args) -> tuple[str, str]:
    md = opf.find("metadata")
    get = lambda name: (md.find(name).get_text(strip=True) if md.find(name) else "")
    title = get("dc:title")
    authors = [c.get_text(strip=True) for c in md.find_all("dc:creator")] or ["Anonymous"]
    author_names = ", ".join(authors)
    author_html = ", ".join(
        f'<a rel="author" href="https://archiveofourown.org/users/{html.escape(a)}/pseuds/{html.escape(a)}">{html.escape(a)}</a>'
        for a in authors
    )
    fandoms = [s.get_text(strip=True) for s in md.find_all("dc:subject")]
    summary = get("dc:description")
    # html.parser treats <meta> as void, so read the date from the raw OPF
    modified = re.search(r'dcterms:modified"/?>(\d{4}-\d{2}-\d{2})', str(opf))
    updated = args.updated or (modified.group(1) if modified else "")

    bodies = [chapter_body(c) for c in chapters]
    words = args.words or sum(
        len(BeautifulSoup(b, "html.parser").get_text(" ").split()) for b in bodies
    )

    rows = []
    if args.rating:
        rows.append(f"<dt>Rating:</dt>\n<dd>{tag_link(args.rating)}</dd>")
    if fandoms:
        rows.append(f"<dt>Fandoms:</dt>\n<dd>{', '.join(tag_link(f) for f in fandoms)}</dd>")
    if args.relationship:
        rows.append(f"<dt>Relationships:</dt>\n<dd>{', '.join(tag_link(r) for r in args.relationship)}</dd>")
    rows.append("<dt>Language:</dt>\n<dd>English</dd>")
    stat_lines = []
    if args.published:
        stat_lines.append(f"Published: {args.published}")
    if updated:
        stat_lines.append(f"Updated: {updated}")
    stat_lines.append(f"Words: {int(words):,}")
    stat_lines.append(f"Chapters: {args.chapters or f'{len(chapters)}/?'}")
    rows.append("<dt>Stats:</dt>\n<dd>\n" + "\n".join(stat_lines) + "\n</dd>")

    pre_extra = ""
    if summary:
        pre_extra = f'<p>Summary</p>\n<blockquote class="userstuff"><p>{html.escape(summary)}</p></blockquote>\n'

    chapters_html = []
    for doc, body in zip(chapters, bodies):
        heading = doc.find("h2").get_text(" ", strip=True)
        chapters_html.append(
            f'<div class="meta group">\n<h2 class="heading">{html.escape(heading)}</h2>\n</div>\n'
            f'<div class="userstuff">\n{body}\n</div>\n'
        )

    url = f"https://archiveofourown.org/works/{work_id}"
    t = html.escape(title)
    doc = f"""<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
<head>
<meta charset="utf-8" />
<title>{t} - {html.escape(author_names)} - {html.escape(', '.join(fandoms))}</title>
</head>
<body>

<div id="preface">
<h2 class="toc-heading">Preface</h2>
<p class="message">
<b>{t}</b><br />
Posted originally on the <a href="https://archiveofourown.org/">Archive of Our Own</a> at <a href="{url}">{url}</a>.
</p>
<div class="meta">
<dl class="tags">
{chr(10).join(rows)}
</dl>
<h1>{t}</h1>
<div class="byline">by {author_html}</div>
{pre_extra}</div>
</div>

<div id="chapters" class="userstuff">
{chr(10).join(chapters_html)}
</div>

<div id="afterword">
<h2 class="toc-heading">Afterword</h2>
</div>

</body>
</html>
"""
    return doc, title


def main():
    ap = argparse.ArgumentParser(description="Convert a fic .epub to AO3-style HTML in staging/.")
    ap.add_argument("epub", type=Path)
    ap.add_argument("--work-id", help="AO3 work ID (default: from the epub's identifier)")
    ap.add_argument("--rating")
    ap.add_argument("--relationship", action="append", help="repeat for several")
    ap.add_argument("--words", type=int)
    ap.add_argument("--chapters", help='e.g. "6/?" or "12/12"')
    ap.add_argument("--published", help="YYYY-MM-DD")
    ap.add_argument("--updated", help="YYYY-MM-DD")
    args = ap.parse_args()

    opf, chapters = read_epub(args.epub.expanduser())
    work_id = args.work_id
    if not work_id:
        ident = opf.find("dc:identifier")
        m = re.search(r"(\d{4,})", ident.get_text() if ident else "")
        if not m:
            sys.exit("No AO3 work ID in the epub; pass --work-id")
        work_id = m.group(1)
    if work_id in existing_ids():
        sys.exit(f"SKIP  {work_id}: already in archive/ or staging/")

    doc, title = build(opf, chapters, work_id, args)
    out = STAGING_DIR / slugify(work_id, title)
    out.write_text(doc, encoding="utf-8")
    print(f"OK    {out.name}  ({len(chapters)} ch)")


if __name__ == "__main__":
    main()
