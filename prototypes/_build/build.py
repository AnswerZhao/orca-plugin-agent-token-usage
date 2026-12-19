#!/usr/bin/env python3
"""Inline _build/data.json into _src/*.html and write self-contained prototypes/*.html."""
import pathlib
root = pathlib.Path(__file__).resolve().parent.parent
data = (root / "_build" / "data.json").read_text()
for src in sorted((root / "_src").glob("*.html")):
    html = src.read_text()
    if "__DATA__" in html:
        html = html.replace("__DATA__", data)
    (root / src.name).write_text(html)
    print(src.name, len(html.encode()), "bytes")
