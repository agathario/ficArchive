"""
assets/pdf_original_convert.py
==============================
Convert a PDF of a fic that was never posted on AO3 (Google Docs, Ellipsus,
etc.) into the AO3 download layout, so phase4_process.py can handle it.
There's no metadata page in these PDFs, so the script asks you for
title/author/rating/ship; summary and tags can be added later via the
override CSVs.

Needs pdfplumber (pip install pdfplumber).

Just run it and answer the questions:

    python assets/pdf_original_convert.py

(You can also pass the PDF path to skip the first question.)
Questions with a [default] in brackets can be skipped by pressing Enter.

Writes staging/<same name>.html. Chapter headings are found as centered
lines starting with Chapter/Prologue/Epilogue (with an optional title on
the next centered line); emoji/symbol-only lines become centered dividers.
After reading the PDF it shows the chapters it found and lets you reorder
them if they came out of order.
"""

import html
import re
import sys
from datetime import date
from pathlib import Path

import pdfplumber

sys.path.insert(0, str(Path(__file__).parent))
import pdf_convert as pc

HEADING = re.compile(r"^(prologue|epilogue|chapter\s*\d+)\b\s*[:—–-]?\s*(.*)$", re.I)


def has_letters(t):
    return re.search(r"[A-Za-z]{2}", t) is not None


def chapters_from(paras):
    chapters, expect_title, skip_divider = [], False, False
    for p in paras:
        t = p["text"].replace("(cid:0)", "").strip()
        h = p["html"].replace("(cid:0)", "").strip()
        if not t:
            continue
        m = HEADING.match(t)
        if m and (p["centered"] or p["heading"]) and len(t) < 90:
            label = m.group(1).strip()
            num = re.search(r"\d+", label)
            label = f"Chapter {int(num.group())}" if num else label.title()
            chapters.append({"heading": label, "title": m.group(2).strip(), "body": []})
            expect_title, skip_divider = not m.group(2).strip(), True
            continue
        if chapters and expect_title and (p["centered"] or p["heading"]) and has_letters(t):
            chapters[-1]["title"] = t
            expect_title = False
            continue
        expect_title = False
        if not has_letters(t) and skip_divider:
            skip_divider = False      # decorative rule under the chapter heading
            continue
        skip_divider = False
        if not chapters:
            chapters.append({"heading": "", "title": "", "body": []})
        center = p["centered"] or not has_letters(t)
        chapters[-1]["body"].append(('<p class="center">' if center else "<p>") + h + "</p>")
    for c in chapters:
        c["full"] = f'{c["heading"]}: {c["title"]}' if c["heading"] and c["title"] else c["heading"] or c["title"]
    return chapters


RATINGS = ["General Audiences", "Teen And Up Audiences", "Mature", "Explicit", "Not Rated"]
STAGING = Path(__file__).resolve().parent.parent / "staging"


def ask(question, default=None, required=False):
    """Ask a question; Enter keeps the default. Required questions repeat until answered."""
    hint = f" [{default}]" if default else ""
    while True:
        ans = input(f"{question}{hint}: ").strip()
        if ans:
            return ans
        if default is not None:
            return default
        if not required:
            return ""
        print("  (this one's required)")


def ask_yes_no(question, default=False):
    hint = "Y/n" if default else "y/N"
    while True:
        ans = input(f"{question} ({hint}): ").strip().lower()
        if not ans:
            return default
        if ans in ("y", "yes"):
            return True
        if ans in ("n", "no"):
            return False


def clean_path(raw):
    """Handle paths dragged into the terminal (quotes, backslash-escaped spaces)."""
    raw = raw.strip()
    if len(raw) >= 2 and raw[0] == raw[-1] and raw[0] in "'\"":
        raw = raw[1:-1]
    return Path(re.sub(r"\\(.)", r"\1", raw)).expanduser()


def ask_pdf():
    pdfs = sorted(STAGING.glob("*.pdf")) if STAGING.is_dir() else []
    if pdfs:
        print("PDFs in staging:")
        for i, f in enumerate(pdfs, 1):
            print(f"  {i}. {f.name}")
    while True:
        ans = ask("Which PDF? (number, or drag the file in)", required=True)
        if ans.isdigit() and 1 <= int(ans) <= len(pdfs):
            return pdfs[int(ans) - 1]
        path = clean_path(ans)
        if path.is_file():
            return path
        print(f"  can't find {path}")


def ask_rating():
    print("Rating:")
    for i, r in enumerate(RATINGS, 1):
        print(f"  {i}. {r}")
    while True:
        ans = ask("Pick a number", required=True)
        if ans.isdigit() and 1 <= int(ans) <= len(RATINGS):
            return RATINGS[int(ans) - 1]
        match = [r for r in RATINGS if r.lower().startswith(ans.lower())]
        if len(match) == 1:
            return match[0]
        print("  pick 1-5")


def ask_date(question, default):
    while True:
        ans = ask(question, default)
        try:
            date.fromisoformat(ans)
            return ans
        except ValueError:
            print("  use YYYY-MM-DD, e.g. 2026-03-14")


def ask_order(n):
    while True:
        ans = ask("Reorder chapters? (e.g. 1,2,3,5,4,6 — Enter to keep as is)")
        if not ans:
            return None
        try:
            order = [int(x) for x in ans.replace(" ", "").split(",")]
        except ValueError:
            order = []
        if order and all(1 <= i <= n for i in order):
            return order
        print(f"  use comma-separated numbers between 1 and {n}")


def show_chapters(chapters):
    for i, c in enumerate(chapters, 1):
        print(f"  {i}. {c['full'] or '(no heading)'}  — {len(c['body'])} paragraphs")


def main():
    src = clean_path(sys.argv[1]) if len(sys.argv) > 1 else ask_pdf()
    if not src.is_file():
        sys.exit(f"can't find {src}")
    print(f"\nConverting {src.name}\n")

    title = ask("Title", required=True)
    author = ask("Author", required=True)
    rating = ask_rating()
    ship = ask("Ship (e.g. Agatha Harkness/Rio Vidal)", required=True)

    print("\nOptional — press Enter to keep the [default]:")
    fandom = ask("Fandom", "Agatha All Along (TV)")
    characters = ask("Characters", ", ".join(re.split(r"\s*[/&]\s*", ship)))
    wip = ask_yes_no("Still in progress (WIP)?")
    when = ask_date("Date published/updated (YYYY-MM-DD)", date.today().isoformat())

    print("\nReading PDF...")
    with pdfplumber.open(src) as pdf:
        lines = pc.read_lines(pdf)
    chapters = chapters_from(pc.paragraphs(lines, *pc.layout_stats(lines)))
    print(f"Found {len(chapters)} chapters:")
    show_chapters(chapters)
    if len(chapters) > 1:
        order = ask_order(len(chapters))
        if order:
            chapters = [chapters[i - 1] for i in order]

    words = sum(len(re.sub(r"<[^>]+>", " ", b).split()) for c in chapters for b in c["body"])
    n = len(chapters)
    e = html.escape
    chs = "".join(
        (f'<div class="meta group">\n<h2 class="heading">{e(c["full"])}</h2>\n</div>\n' if c["full"] else "")
        + '<div class="userstuff">\n' + "\n".join(c["body"]) + "\n</div>\n"
        for c in chapters
    )
    status_line = f"Updated: {when}" if wip else f"Completed: {when}"
    doc = f"""<!DOCTYPE html PUBLIC "-//W3C//DTD XHTML 1.0 Strict//EN" "http://www.w3.org/TR/xhtml1/DTD/xhtml1-strict.dtd">
<html xmlns="http://www.w3.org/1999/xhtml" xml:lang="en" lang="en">
<head>
<meta charset="utf-8" />
<title>{e(title)} - {e(author)} - {e(fandom)}</title>
</head>
<body>

<div id="preface">
<h2 class="toc-heading">Preface</h2>
<p class="message">
<b>{e(title)}</b><br />
Not posted on the Archive of Our Own.
</p>
<div class="meta">
<dl class="tags">
<dt>Rating:</dt>
<dd>{e(rating)}</dd>
<dt>Fandoms:</dt>
<dd>{e(fandom)}</dd>
<dt>Relationships:</dt>
<dd>{e(ship)}</dd>
<dt>Characters:</dt>
<dd>{e(characters)}</dd>
<dt>Language:</dt>
<dd>English</dd>
<dt>Stats:</dt>
<dd>
Published: {when}
{status_line}
Words: {words:,}
Chapters: {n}/{"?" if wip else n}
</dd>
</dl>
<h1>{e(title)}</h1>
<div class="byline">by <a rel="author" href="#">{e(author)}</a></div>
</div>
</div>

<div id="chapters" class="userstuff">
{chs}</div>

<div id="afterword">
<h2 class="toc-heading">Afterword</h2>
</div>

</body>
</html>
"""
    out = src.with_suffix(".html")
    out.write_text(doc, encoding="utf-8")
    print(f"\nWrote {out}  ({n} chapters, {words:,} words)")
    show_chapters(chapters)

if __name__ == "__main__":
    try:
        main()
    except (KeyboardInterrupt, EOFError):
        print("\ncancelled")
