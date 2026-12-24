#!/usr/bin/env python3
"""Validate an Axolotl Tapper skin directory (D-061). See docs/SKINS.md.

Checks, in order:
  1. files: every file is a plain name ([A-Za-z0-9_-]+.png|json), no symlinks, size caps (JSON 1 MiB, PNG 8 MiB);
  2. manifest basics: valid JSON, "formatVersion" "MAJOR.MINOR" (or legacy "format": 1), a supported major, style;
  3. the real validator: the extension's lib/core/manifest.js run under gjs for every keyboard type, exactly the
     rules the GNOME extension applies when it loads the skin (skipped with a warning if gjs is missing);
  4. images: every sheet the validator names exists and is an 8-bit RGBA PNG of exactly the implied size, all
     sheets together decode to at most 16 Mi pixels;
  5. warnings for files nothing references.

An item folder (item.json instead of manifest.json, D-085) gets steps 1, 3 (lib/core/items.js), 4 and 5.

Usage: python3 tools/validate_skin.py [SKIN_OR_ITEM_DIR]   (default: the bundled pixel-axolotl skin)
Exit status: 0 valid, 1 invalid, 2 usage error. Standard library only.
"""
from __future__ import annotations

import json
import re
import shutil
import struct
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DEFAULT = ROOT / "extension" / "axolotl-tapper@local" / "skins" / "pixel-axolotl"
HELPER = ROOT / "tools" / "validate_skin.js"
FILE_RE = re.compile(r"^[A-Za-z0-9_-]+\.(png|json)$")
FORMAT_RE = re.compile(r"^([0-9]{1,3})\.([0-9]{1,3})$")
SUPPORTED_MAJOR = 1
KNOWN_MINOR = 2
JSON_MAX = 1024 * 1024
PNG_MAX = 8 * 1024 * 1024
MAX_PIXELS = 16 * 1024 * 1024
PNG_SIG = b"\x89PNG\r\n\x1a\n"


def png_header(path: Path) -> tuple[int, int, int, int] | None:
    """(width, height, bit depth, colour type) from the IHDR chunk, or None."""
    with path.open("rb") as f:
        head = f.read(29)
    if len(head) < 29 or head[:8] != PNG_SIG or head[12:16] != b"IHDR":
        return None
    w, h, depth, ctype = struct.unpack(">IIBB", head[16:26])
    return w, h, depth, ctype


def check_files(skin: Path, errors: list[str]) -> None:
    for p in sorted(skin.iterdir()):
        if p.is_symlink():
            errors.append(f"{p.name}: symlinks are refused")
        elif p.is_dir():
            errors.append(f"{p.name}/: sub-directories are not used; put every file next to manifest.json")
        elif not FILE_RE.match(p.name):
            errors.append(f"{p.name}: file names must match [A-Za-z0-9_-]+.png|json")
        else:
            cap = JSON_MAX if p.suffix == ".json" else PNG_MAX
            if p.stat().st_size > cap:
                errors.append(f"{p.name}: larger than {cap // 1024} KiB")


def check_basics(man: dict, errors: list[str], warnings: list[str]) -> None:
    fv, legacy = man.get("formatVersion"), man.get("format")
    if fv is None and legacy is None:
        errors.append('manifest: "formatVersion" missing (e.g. "1.1")')
        return
    if fv is not None:
        m = FORMAT_RE.match(fv) if isinstance(fv, str) else None
        if not m:
            errors.append(f'manifest: formatVersion {fv!r} is not "MAJOR.MINOR"')
            return
        major, minor = int(m[1]), int(m[2])
    else:
        major, minor = legacy, 0
        warnings.append('manifest: only the legacy "format": 1; add "formatVersion": "1.1"')
    if major != SUPPORTED_MAJOR:
        errors.append(f"manifest: format major version {major} is not supported (this release reads {SUPPORTED_MAJOR}.x)")
    elif minor > KNOWN_MINOR:
        warnings.append(f"manifest: format {major}.{minor} is newer than this release knows ({SUPPORTED_MAJOR}.{KNOWN_MINOR});"
                        " fields it doesn't know are ignored")
    if man.get("style") != "pixel":
        errors.append(f"manifest: style {man.get('style')!r} is not supported (pixel)")


def run_validator(skin: Path) -> dict | None:
    gjs = shutil.which("gjs")
    if not gjs:
        return None
    r = subprocess.run([gjs, "-m", str(HELPER), str(skin)], capture_output=True, text=True, timeout=60)
    try:
        return json.loads(r.stdout.strip().splitlines()[-1])
    except (ValueError, IndexError):
        return {"ok": False, "results": [{"keyboard": "?", "ok": False,
                                          "errors": [f"validator failed: {r.stderr.strip()[:300]}"], "sheets": {}}]}


def check_images(skin: Path, sheets: dict[str, dict], errors: list[str]) -> None:
    total = 0
    for src, g in sorted(sheets.items()):
        p = skin / src
        if not p.is_file():
            errors.append(f"{src}: missing")
            continue
        hdr = png_header(p)
        if hdr is None:
            errors.append(f"{src}: not a PNG")
            continue
        w, h, depth, ctype = hdr
        if depth != 8 or ctype != 6:
            errors.append(f"{src}: must be 8-bit RGBA (colour type 6), is depth {depth} type {ctype}")
        if (w, h) != (g["width"], g["height"]):
            errors.append(f"{src}: is {w}x{h}, the manifest implies {g['width']}x{g['height']}"
                          " (frameSize × min(frameCount, columns) by rows)")
        total += w * h
    if total > MAX_PIXELS:
        errors.append(f"sheets: {total} pixels in total, at most {MAX_PIXELS}")


def main(argv: list[str]) -> int:
    if len(argv) > 1 or (argv and argv[0] in ("-h", "--help")):
        print(__doc__)
        return 2
    skin = Path(argv[0]) if argv else DEFAULT
    if not skin.is_dir():
        print(f"error: {skin} is not a directory", file=sys.stderr)
        return 2
    errors: list[str] = []
    warnings: list[str] = []
    check_files(skin, errors)
    name = "item.json" if (skin / "item.json").exists() and not (skin / "manifest.json").exists() else "manifest.json"
    try:
        man = json.loads((skin / name).read_text(encoding="utf-8"))
    except FileNotFoundError:
        errors.append(f"{name}: missing")
        man = None
    except (ValueError, UnicodeDecodeError) as e:
        errors.append(f"{name}: invalid JSON ({e})")
        man = None
    referenced: set[str] = {name}
    variants: list[str] = []
    if isinstance(man, dict):
        if name == "manifest.json":
            check_basics(man, errors, warnings)
        result = run_validator(skin)
        if result is None:
            warnings.append("gjs not found: the full manifest rules were not checked")
        else:
            for r in result["results"]:
                errors += [e if r["keyboard"] == "item" else f"[keyboard {r['keyboard']}] {e}" for e in r["errors"]]
                referenced |= set(r["sheets"])
                check_images(skin, r["sheets"], errors)
            variants = result.get("variants", [])
        for l in man.get("layers", []) if isinstance(man.get("layers"), list) else []:
            if isinstance(l, dict) and isinstance(l.get("keys"), str):
                referenced.add(l["keys"])
        for kb in (man.get("keyboards") or {}).values():
            for patch in ((kb or {}).get("layers") or {}).values():
                if isinstance(patch, dict) and isinstance(patch.get("keys"), str):
                    referenced.add(patch["keys"])
        letters = man.get("letters")
        if isinstance(letters, dict) and isinstance(letters.get("glyphs"), str):
            referenced.add(letters["glyphs"])
    elif man is not None:
        errors.append(f"{name}: not an object")
    if not errors:
        for p in sorted(skin.iterdir()):
            if p.is_file() and p.name not in referenced:
                warnings.append(f"{p.name}: not referenced by {name}")
    errors = list(dict.fromkeys(errors))
    for w in warnings:
        print(f"warning: {w}")
    for e in errors:
        print(f"error: {e}")
    if errors:
        print(f"{skin.name}: INVALID ({len(errors)} error(s))")
        return 1
    extra = f"; colours: {', '.join(variants)}" if variants else ""
    print(f"{skin.name}: valid{extra}")
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
