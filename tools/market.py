#!/usr/bin/env python3
"""Axolotl Tapper skin market: everything the workflows do (README.md "How it works"). Standard library only;
GitHub calls go through the `gh` CLI with the workflow's GITHUB_TOKEN.

  check OUT        issue form (env ISSUE_BODY, AUTHOR_ID, AUTHOR_LOGIN) -> OUT/pack.zip + OUT/meta.json, or
                   OUT/result.json with the errors (exit 1). Read-only: needs no write token.
  publish OUT      OUT from `check` -> release asset, packs/<owner>/<id>/, Discussion + tag comments (no git)
  remove           "Remove my pack" form (env ISSUE_BODY, AUTHOR_ID) -> pack.json "removed": true (no git)
  takedown KEY     maintainer: KEY "owner/id" removed and its release assets deleted (no git)
  stats            stars, downloads, tag votes -> stats/stats.json + stats/history.json; "+tag:" replies become
                   candidate tags (no git)
  build-site OUT   site/ + generated index.json, stats.json, previews, per-pack pack.json -> OUT

Nothing from a pack is ever executed: the zip is read by read_zip() below and checked by tools/validator/ (the
app's own validator, run under gjs on the JSON files only).
"""
from __future__ import annotations

import datetime as dt
import hashlib
import json
import math
import os
import re
import shutil
import struct
import subprocess
import sys
import tempfile
import urllib.request
import zlib
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PACKS = ROOT / "packs"
STATS = ROOT / "stats"
REPO = os.environ.get("GITHUB_REPOSITORY", "meawxo/axolotl-tapper-skins")
ASSET_BASE = "https://github.com/meawxo/axolotl-tapper-skins/releases/download/"  # what the app accepts (NET3)
CATEGORY = os.environ.get("DISCUSSION_CATEGORY", "Show and tell")

# the app's limits (lib/packs.js, lib/skin.js, lib/market.js, lib/core/items.js)
ZIP_MAX = 4 * 1024 * 1024
UNPACKED_MAX = 16 * 1024 * 1024
JSON_MAX = 1024 * 1024
PNG_MAX = 8 * 1024 * 1024
MAX_FILES = 64
NAME_RE = re.compile(r"^[A-Za-z0-9_-]+\.(png|json)\Z")
ID_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,63}\Z")
VERSION_RE = re.compile(r"^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\Z")
TAG_RE = re.compile(r"^[a-z0-9][a-z0-9-]{0,23}\Z")  # items.js; the app's market accepts up to 32
LICENCES = ("CC-BY-SA-4.0", "CC-BY-4.0", "CC0-1.0")
SLOTS = ("hat", "glasses", "top", "neck", "gloves", "other")
TEXT_MAX = 64
MAX_TAGS = 10
PER_DAY = 5
ATTACH_RE = re.compile(r"https://github\.com/(?:user-attachments/files|meawxo/axolotl-tapper-skins/files)"
                       r"/[0-9]{1,12}/[A-Za-z0-9._-]{1,128}\.zip", re.I)
ATTACH_HOSTS = ("github.com",)
ATTACH_REDIRECT_SUFFIX = ".githubusercontent.com"
PROPOSE_RE = re.compile(r"^\+tag:\s*([a-z0-9][a-z0-9-]{0,23})\s*\Z")
CANDIDATE_UP = 3


class Refused(Exception):
    """A submission problem the uploader can fix; the message is shown on the issue."""


def text_ok(v) -> bool:
    return isinstance(v, str) and 0 < len(v) <= TEXT_MAX and not any(ord(c) < 32 or 127 <= ord(c) < 160 for c in v)


def today() -> str:
    return dt.datetime.now(dt.timezone.utc).date().isoformat()


def vkey(v: str) -> tuple[int, ...]:
    return tuple(int(x) for x in v.split("."))


# ------------------------------------------------------------------------------------------------ issue form

def parse_form(body: str) -> dict[str, str]:
    """GitHub renders an issue form as '### Label' sections; returns label -> text ('' for '_No response_')."""
    out: dict[str, str] = {}
    for part in re.split(r"^### +", body or "", flags=re.M)[1:]:
        label, _, value = part.partition("\n")
        value = value.strip()
        out[label.strip()] = "" if value == "_No response_" else value
    return out


def ticked(value: str) -> bool:
    return bool(re.search(r"^- \[[xX]\]", value, re.M))


def field(form: dict[str, str], prefix: str) -> str:
    """The value of the first label starting with prefix (labels carry hints after the key words)."""
    return next((v for k, v in form.items() if k.startswith(prefix)), "")


# ------------------------------------------------------------------------------------------------ zip

def read_zip(data: bytes) -> dict[str, bytes]:
    """The app's readZip (lib/packs.js) in Python: flat plain names, stored / deflate only, size caps, CRC."""
    if not 22 <= len(data) <= ZIP_MAX:
        raise Refused(f"the .zip must be 22 B to {ZIP_MAX // 1024 // 1024} MiB")
    eocd = data.rfind(b"PK\x05\x06", max(0, len(data) - 22 - 0xFFFF))
    if eocd < 0 or eocd + 22 > len(data):
        raise Refused("not a .zip file")
    disk, cd_disk, n_disk, count, cd_size, cd_off = struct.unpack_from("<HHHHII", data, eocd + 4)
    if disk or cd_disk or n_disk != count or cd_off + cd_size > eocd:
        raise Refused("zip layout refused (multi-part or damaged)")
    if not 1 <= count <= MAX_FILES:
        raise Refused(f"a pack has 1 to {MAX_FILES} files")
    out: dict[str, bytes] = {}
    total, p, end = 0, cd_off, cd_off + cd_size
    for _ in range(count):
        if p + 46 > end or data[p:p + 4] != b"PK\x01\x02":
            raise Refused("zip layout refused")
        flags, method = struct.unpack_from("<HH", data, p + 8)
        crc, csize, usize, nlen, xlen, clen = struct.unpack_from("<IIIHHH", data, p + 16)
        lho = struct.unpack_from("<I", data, p + 42)[0]
        name = data[p + 46:p + 46 + nlen].decode("latin-1")
        p += 46 + nlen + xlen + clen
        if p > end:
            raise Refused("zip layout refused")
        if not NAME_RE.match(name) or name in out:
            raise Refused(f"file names must be plain [A-Za-z0-9_-]+.png|json in one flat folder (got {name[:80]!r})")
        if flags & 1 or method not in (0, 8):
            raise Refused("zip: only stored or deflate, no encryption")
        total += usize
        if usize > (JSON_MAX if name.endswith(".json") else PNG_MAX) or total > UNPACKED_MAX:
            raise Refused("pack too large unpacked")
        if lho + 30 > cd_off or data[lho:lho + 4] != b"PK\x03\x04":
            raise Refused("zip layout refused")
        start = lho + 30 + sum(struct.unpack_from("<HH", data, lho + 26))
        if start + csize > cd_off:
            raise Refused("zip layout refused")
        comp = data[start:start + csize]
        if method == 0:
            if csize != usize:
                raise Refused("zip: wrong file size")
            raw = comp
        else:
            d = zlib.decompressobj(-15)
            raw = d.decompress(comp, usize + 1)  # never inflates more than the declared size + 1
        if len(raw) != usize or zlib.crc32(raw) != crc:
            raise Refused(f"{name}: damaged in the zip")
        out[name] = raw
    return out


def png_info(b: bytes) -> tuple[int, int, int, int] | None:
    if len(b) < 29 or b[:8] != b"\x89PNG\r\n\x1a\n" or b[12:16] != b"IHDR":
        return None
    return struct.unpack(">IIBB", b[16:26])


def run_validator(files: dict[str, bytes]) -> list[str]:
    """tools/validator (the app's own rules) on the unpacked files; returns its error lines."""
    with tempfile.TemporaryDirectory() as tmp:
        d = Path(tmp) / "pack"
        d.mkdir()
        for n, b in files.items():
            (d / n).write_bytes(b)
        r = subprocess.run([sys.executable, "-I", str(ROOT / "tools/validator/tools/validate_skin.py"), str(d)],
                           capture_output=True, text=True, timeout=120)
    lines = r.stdout.splitlines()
    if any("gjs not found" in l for l in lines):
        return ["server: gjs is missing, the pack could not be checked (maintainers: install gjs)"]
    errors = [l[len("error: "):] for l in lines if l.startswith("error: ")]
    return errors or ([] if r.returncode == 0 else [f"validator failed ({r.returncode})"])


# ------------------------------------------------------------------------------------------------ packs on disk

def pack_dir(owner: int, pid: str) -> Path:
    return PACKS / str(owner) / pid


def load_pack(owner: int, pid: str) -> dict | None:
    f = pack_dir(owner, pid) / "pack.json"
    return json.loads(f.read_text()) if f.is_file() else None


def all_packs() -> list[dict]:
    return [json.loads(f.read_text()) for f in sorted(PACKS.glob("*/*/pack.json"))]


def save_pack(p: dict) -> None:
    d = pack_dir(p["owner"], p["id"])
    d.mkdir(parents=True, exist_ok=True)
    (d / "pack.json").write_text(json.dumps(p, indent=2, ensure_ascii=False) + "\n")


# ------------------------------------------------------------------------------------------------ gh

def gh(*args: str, input: str | None = None) -> str:
    r = subprocess.run(["gh", *args], capture_output=True, text=True, input=input)
    if r.returncode != 0:
        raise RuntimeError(f"gh {args[0]} {args[1] if len(args) > 1 else ''} failed: {r.stderr.strip()[:500]}")
    return r.stdout


def graphql(query: str, **variables) -> dict:
    args = ["api", "graphql", "-f", f"query={query}"]
    for k, v in variables.items():
        args += ["-F" if isinstance(v, int) else "-f", f"{k}={v}"]
    out = json.loads(gh(*args))
    if out.get("errors"):
        raise RuntimeError(f"graphql: {out['errors']}")
    return out["data"]


def recent_submissions(login: str) -> int:
    since = (dt.datetime.now(dt.timezone.utc) - dt.timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    q = f"repo:{REPO} is:issue label:submission author:{login} created:>={since}"
    return int(gh("api", "-X", "GET", "search/issues", "-f", f"q={q}", "--jq", ".total_count").strip() or 0)


def download_attachment(url: str) -> bytes:
    class Redirects(urllib.request.HTTPRedirectHandler):
        def redirect_request(self, req, fp, code, msg, headers, newurl):
            host = urllib.request.urlparse(newurl).hostname or ""
            if not newurl.startswith("https://") or not (host in ATTACH_HOSTS or host.endswith(ATTACH_REDIRECT_SUFFIX)):
                raise Refused("the attachment redirected to an unexpected host")
            return super().redirect_request(req, fp, code, msg, headers, newurl)

    opener = urllib.request.build_opener(Redirects)
    req = urllib.request.Request(url, headers={"User-Agent": "axolotl-tapper-skins"})
    try:
        with opener.open(req, timeout=30) as r:
            data = r.read(ZIP_MAX + 1)
    except Refused:
        raise
    except Exception:
        raise Refused("could not download the attached .zip; attach it again")
    if len(data) > ZIP_MAX:
        raise Refused("the .zip is larger than 4 MiB")
    return data


# ------------------------------------------------------------------------------------------------ check

def check_submission(form: dict[str, str], owner: int, login: str, data: bytes) -> dict:
    """Every rule a submission must pass; returns the meta `publish` needs. Raises Refused."""
    problems: list[str] = []
    if len(re.findall(r"^- \[[xX]\]", field(form, "Confirmations"), re.M)) < 3:
        problems.append("tick all three confirmations")
    fan = ticked(field(form, "Fan art"))
    fan_owner = field(form, "Character owner")
    if fan and not text_ok(fan_owner):
        problems.append("fan art: name the character's owner (up to 64 characters)")
    files = read_zip(data)
    is_skin, is_item = "manifest.json" in files, "item.json" in files
    if is_skin == is_item:
        raise Refused("a pack has either manifest.json (a skin) or item.json (an item) at the top of the zip")
    prev = files.get("preview.png")
    info = png_info(prev) if prev else None
    if not info or info[:2] != (192, 144) or info[2:] != (8, 6):
        problems.append("preview.png: needed, an 8-bit RGBA PNG of exactly 192 × 144 (SKIN_STANDARD §3)")
    problems += run_validator(files)
    try:
        man = json.loads(files["manifest.json" if is_skin else "item.json"])
    except ValueError:
        raise Refused("the manifest is not valid JSON") from None
    if not isinstance(man, dict):
        raise Refused("the manifest is not a JSON object")

    if is_skin:
        pid, slot, rig = man.get("name"), None, man.get("rig")
        name = field(form, "Display name") or pid
        version, licence = field(form, "Version"), field(form, "Licence")
        tags = [t.strip().lower() for t in re.split(r"[,\s]+", field(form, "Tags")) if t.strip()]
    else:
        pid, slot, rig = man.get("id"), man.get("slot"), None
        fits = man.get("fits")
        if isinstance(fits, list) and fits and isinstance(fits[0], str):
            rig = fits[0]
        name, version, licence, tags = man.get("name"), man.get("version"), man.get("licence"), man.get("tags", [])
    if not isinstance(pid, str) or not ID_RE.match(pid):
        raise Refused("pack id must match [a-z0-9][a-z0-9-]{0,63}")
    if rig is not None and not (isinstance(rig, str) and ID_RE.match(rig)):
        rig = None
    if not text_ok(name):
        problems.append("name: 1 to 64 characters, no control characters")
    if not isinstance(version, str) or not VERSION_RE.match(version):
        problems.append("version: x.y.z, e.g. 1.0.0")
    if licence not in LICENCES:
        problems.append(f"licence: one of {', '.join(LICENCES)}")
    if not isinstance(tags, list) or len(tags) > MAX_TAGS or not all(isinstance(t, str) and TAG_RE.match(t)
                                                                      for t in tags):
        problems.append(f"tags: up to {MAX_TAGS}, each [a-z0-9][a-z0-9-]{{0,23}}")
        tags = []
    tags = list(dict.fromkeys(tags))
    if fan and "fan-art" not in tags:
        tags = tags[:MAX_TAGS - 1] + ["fan-art"]
    if problems:
        raise Refused("\n".join(dict.fromkeys(problems)))

    old = load_pack(owner, pid)
    for p in all_packs():
        # skins install into one folder per name, so a skin id is taken market-wide (lib/packs.js)
        if p["owner"] != owner and p["id"] == pid and (is_skin or p["kind"] == "skin"):
            raise Refused(f"the id {pid!r} is taken by another author's skin; pick another id")
    if old:
        if old["kind"] != ("skin" if is_skin else "item") or old.get("slot") != slot:
            raise Refused("an update must keep the kind and slot; use a new id for a different pack")
        if vkey(version) <= vkey(old["versions"][-1]["version"]):
            raise Refused(f"version {version} must be newer than {old['versions'][-1]['version']}")
    return {"id": pid, "owner": owner, "author": login, "kind": "skin" if is_skin else "item", "slot": slot,
            "name": name, "version": version, "licence": licence, "tags": tags, "rig": rig,
            "fanArtOf": fan_owner if fan else None, "sha256": hashlib.sha256(data).hexdigest(), "size": len(data)}


def cmd_check(out: Path) -> int:
    out.mkdir(parents=True, exist_ok=True)
    body, owner, login = os.environ.get("ISSUE_BODY", ""), int(os.environ["AUTHOR_ID"]), os.environ["AUTHOR_LOGIN"]
    try:
        if recent_submissions(login) > PER_DAY:
            raise Refused(f"at most {PER_DAY} submissions per account per day; try again tomorrow")
        urls = ATTACH_RE.findall(body)
        if len(urls) != 1:
            raise Refused("attach exactly one .zip (drag it into the \"Pack\" box)")
        data = download_attachment(urls[0])
        meta = check_submission(parse_form(body), owner, login, data)
    except Refused as e:
        (out / "result.json").write_text(json.dumps({"ok": False, "errors": str(e).splitlines()}))
        print(f"refused: {e}")
        return 1
    (out / "pack.zip").write_bytes(data)
    (out / "meta.json").write_text(json.dumps(meta))
    (out / "result.json").write_text(json.dumps({"ok": True, "errors": []}))
    print(f"ok: {meta['owner']}/{meta['id']} {meta['version']}")
    return 0


# ------------------------------------------------------------------------------------------------ publish

def repo_ids() -> tuple[str, str]:
    owner, name = REPO.split("/")
    r = graphql("query($o:String!,$n:String!){repository(owner:$o,name:$n){id "
                "discussionCategories(first:25){nodes{id name}}}}", o=owner, n=name)["repository"]
    cat = next((c["id"] for c in r["discussionCategories"]["nodes"] if c["name"] == CATEGORY), None)
    if not cat:
        raise RuntimeError(f"no Discussion category {CATEGORY!r}; enable Discussions on the repo")
    return r["id"], cat


def add_comment(discussion: str, body: str) -> dict:
    c = graphql("mutation($d:ID!,$b:String!){addDiscussionComment(input:{discussionId:$d,body:$b})"
                "{comment{id url}}}", d=discussion, b=body)["addDiscussionComment"]["comment"]
    return {"id": c["id"], "url": c["url"]}


def tag_comment(discussion: str, tag: str) -> dict:
    return add_comment(discussion, f"Tag: {tag}\n\n👍 = this tag fits, 👎 = it doesn't.")


def cmd_publish(out: Path) -> int:
    # The artifact comes from the read-only check job; nothing in it is trusted. Every check runs again here, under
    # the market-write lock and on the latest main, with the owner from the event payload (env), not from meta.json.
    data = (out / "pack.zip").read_bytes()
    meta = check_submission(parse_form(os.environ.get("ISSUE_BODY", "")), int(os.environ["AUTHOR_ID"]),
                            os.environ["AUTHOR_LOGIN"], data)
    files = read_zip(data)
    owner, pid, version = meta["owner"], meta["id"], meta["version"]
    tag = f"{owner}-{pid}-v{version}"
    asset = f"{pid}-{version}.zip"
    with tempfile.TemporaryDirectory() as tmp:
        (Path(tmp) / asset).write_bytes(data)
        gh("release", "create", tag, str(Path(tmp) / asset), "--repo", REPO, "--title", f"{pid} {version}",
           "--notes", f"Pack `{owner}/{pid}` version {version}. sha256 `{meta['sha256']}`")
    p = load_pack(owner, pid) or {"id": pid, "owner": owner, "kind": meta["kind"], "versions": [],
                                  "tagComments": {}, "removed": False}
    for k in ("slot", "name", "author", "licence", "tags", "rig", "fanArtOf"):
        p[k] = meta[k]
    p["removed"] = False
    p["versions"].append({"version": version, "date": today(), "tag": tag, "url": f"{ASSET_BASE}{tag}/{asset}",
                          "sha256": meta["sha256"], "size": meta["size"]})
    d = pack_dir(owner, pid)
    d.mkdir(parents=True, exist_ok=True)
    (d / "preview.png").write_bytes(files["preview.png"])
    try:
        if not p.get("discussion"):
            rid, cat = repo_ids()
            site = f"https://{REPO.split('/')[0].lower()}.github.io/{REPO.split('/')[1]}/#/pack/{owner}/{pid}"
            disc = graphql("mutation($r:ID!,$c:ID!,$t:String!,$b:String!){createDiscussion(input:{repositoryId:$r,"
                           "categoryId:$c,title:$t,body:$b}){discussion{id number url}}}", r=rid, c=cat,
                           t=f"{meta['name']} ({meta['kind']}) by {meta['author']}",
                           b=f"![preview](https://raw.githubusercontent.com/{REPO}/main/packs/{owner}/{pid}/"
                             f"preview.png)\n\n**👍 this post to star the pack.** Vote 👍 / 👎 on the tag comments "
                             f"below; reply `+tag: name` to suggest a tag.\n\n{site}")["createDiscussion"]["discussion"]
            p.update(discussion=disc["id"], discussionNumber=disc["number"], discussionUrl=disc["url"])
        for t in p["tags"]:
            if t not in p["tagComments"]:
                p["tagComments"][t] = tag_comment(p["discussion"], t)
    finally:
        save_pack(p)  # whatever got created is recorded, even if a later Discussion call failed
    (out / "done.txt").write_text(f"{owner}/{pid} {version}")
    print(f"published {owner}/{pid} {version}")
    return 0


# ------------------------------------------------------------------------------------------------ remove

def cmd_remove() -> int:
    owner = int(os.environ["AUTHOR_ID"])
    pid = field(parse_form(os.environ.get("ISSUE_BODY", "")), "Pack id").strip()
    p = load_pack(owner, pid) if ID_RE.match(pid) else None
    if not p:
        print(f"refused: you have no pack with the id {pid[:64]!r}")
        return 1
    p["removed"] = True
    save_pack(p)
    print(f"removed {owner}/{pid}")
    return 0


def cmd_takedown(key: str) -> int:
    m = re.fullmatch(r"([0-9]{1,12})/([a-z0-9][a-z0-9-]{0,63})", key)
    p = load_pack(int(m[1]), m[2]) if m else None
    if not p:
        print(f"no pack {key!r}")
        return 1
    for v in p["versions"]:
        subprocess.run(["gh", "release", "delete", v["tag"], "--repo", REPO, "--yes", "--cleanup-tag"])
    p["removed"] = True
    p["takenDown"] = today()
    save_pack(p)
    (pack_dir(p["owner"], p["id"]) / "preview.png").unlink(missing_ok=True)
    print(f"taken down {key}")
    return 0


# ------------------------------------------------------------------------------------------------ stats

def wilson(up: int, down: int, z: float = 1.96) -> float:
    """Lower bound of the 95 % Wilson interval of up / (up + down); 0 without votes."""
    n = up + down
    if n == 0:
        return 0.0
    ph = up / n
    return (ph + z * z / (2 * n) - z * math.sqrt((ph * (1 - ph) + z * z / (4 * n)) / n)) / (1 + z * z / n)


def tag_visible(up: int, down: int) -> bool:
    # SKIN_MARKET §6: the uploader's tags start visible; hidden once 5+ votes put the score under 0.3
    return not (up + down >= 5 and wilson(up, down) < 0.3)


def votes(node: dict) -> tuple[int, int]:
    g = {r["content"]: r["reactors"]["totalCount"] for r in node.get("reactionGroups") or []}
    return g.get("THUMBS_UP", 0), g.get("THUMBS_DOWN", 0)


def release_downloads() -> dict[str, int]:
    out: dict[str, int] = {}
    for page in json.loads(gh("api", "--paginate", "--slurp", f"repos/{REPO}/releases?per_page=100")):
        for rel in page:
            out[rel["tag_name"]] = sum(a["download_count"] for a in rel["assets"])
    return out


def vocabulary() -> set[str]:
    return {t["id"] for t in json.loads((ROOT / "tags.json").read_text())["tags"]}


def cmd_stats() -> int:
    vocab = vocabulary()
    packs = [p for p in all_packs() if p.get("discussion")]
    downloads = release_downloads()
    q = ("query($ids:[ID!]!){nodes(ids:$ids){... on Discussion{id reactionGroups{content reactors{totalCount}} "
         "comments(first:100){nodes{id url body reactionGroups{content reactors{totalCount}}}}}}}")
    nodes: dict[str, dict] = {}
    for i in range(0, len(packs), 50):
        ids = [p["discussion"] for p in packs[i:i + 50]]
        out = json.loads(gh("api", "graphql", "--input", "-", input=json.dumps({"query": q, "variables": {"ids": ids}})))
        for n in (out.get("data") or {}).get("nodes") or []:
            if n:
                nodes[n["id"]] = n
    stats: dict[str, dict] = {}
    for p in all_packs():
        key = f"{p['owner']}/{p['id']}"
        entry = {"stars": 0, "downloads": sum(downloads.get(v["tag"], 0) for v in p["versions"]), "tags": {}}
        n = nodes.get(p.get("discussion") or "")
        if n:
            entry["stars"] = votes(n)[0]
            # shortcut: only the first 100 comments are read; enough until a pack gets busy, then paginate
            comments = {c["id"]: c for c in n["comments"]["nodes"]}
            changed = False
            for c in comments.values():
                m = PROPOSE_RE.match(c["body"].strip())
                # only words from tags.json: a free-text suggestion could put anything into index.json
                if m and m[1] in vocab and m[1] not in p["tagComments"] and len(p["tagComments"]) < 3 * MAX_TAGS:
                    p["tagComments"][m[1]] = tag_comment(p["discussion"], m[1])
                    changed = True
            if changed:
                save_pack(p)
            for t, tc in p["tagComments"].items():
                up, down = votes(comments.get(tc["id"], {}))
                entry["tags"][t] = {"up": up, "down": down, "comment": tc["id"], "url": tc["url"]}
        stats[key] = entry
    STATS.mkdir(exist_ok=True)
    (STATS / "stats.json").write_text(json.dumps({"updated": today(), "packs": stats}, indent=1, sort_keys=True)
                                      + "\n")
    hist_f = STATS / "history.json"
    hist = json.loads(hist_f.read_text()) if hist_f.is_file() else {}
    hist[today()] = {k: v["stars"] for k, v in stats.items()}
    keep = sorted(hist)[-31:]
    hist_f.write_text(json.dumps({d: hist[d] for d in keep}, indent=1, sort_keys=True) + "\n")
    print(f"stats for {len(stats)} packs")
    return 0


# ------------------------------------------------------------------------------------------------ site

def shown_tags(p: dict, tags: dict) -> list[str]:
    """Uploader tags that votes haven't hidden, then candidates with at least 3 👍 (SKIN_MARKET §6)."""
    def ud(t: str) -> tuple[int, int]:
        v = tags.get(t, {})
        return v.get("up", 0), v.get("down", 0)

    out = [t for t in p["tags"] if tag_visible(*ud(t))]
    out += [t for t in p.get("tagComments", {}) if t not in p["tags"] and ud(t)[0] >= CANDIDATE_UP and tag_visible(*ud(t))]
    return out[:MAX_TAGS]


def build_index(packs: list[dict], stats: dict) -> dict:
    entries = []
    for p in packs:
        if not p["versions"]:
            continue
        v = p["versions"][-1]
        key = f"{p['owner']}/{p['id']}"
        e = {"id": p["id"], "owner": p["owner"], "kind": p["kind"], "name": p["name"], "author": p["author"],
             "licence": p["licence"], "tags": shown_tags(p, stats.get(key, {}).get("tags", {})),
             "updated": v["date"], "version": v["version"], "preview": f"packs/{key}/preview.png",
             "url": v["url"], "sha256": v["sha256"], "size": v["size"], "removed": bool(p.get("removed"))}
        if p["kind"] == "item":
            e["slot"] = p["slot"]
        for k in ("fanArtOf", "rig"):
            if p.get(k):
                e[k] = p[k]
        if p.get("discussion"):
            e["discussion"], e["discussionNumber"] = p["discussion"], p["discussionNumber"]
        entries.append(e)
    return {"format": 1, "packs": entries}


def cmd_build_site(out: Path) -> int:
    if out.exists():
        shutil.rmtree(out)
    shutil.copytree(ROOT / "site", out)
    stats_f = STATS / "stats.json"
    stats = json.loads(stats_f.read_text()).get("packs", {}) if stats_f.is_file() else {}
    hist_f = STATS / "history.json"
    hist = json.loads(hist_f.read_text()) if hist_f.is_file() else {}
    oldest = hist[min(hist)] if hist else {}
    packs = all_packs()
    for p in packs:
        key = f"{p['owner']}/{p['id']}"
        s = stats.setdefault(key, {"stars": 0, "downloads": 0, "tags": {}})
        s["trend"] = max(0, s["stars"] - oldest.get(key, 0))  # stars gained over the kept history (≤ 30 days)
        dst = out / "packs" / str(p["owner"]) / p["id"]
        dst.mkdir(parents=True, exist_ok=True)
        if (pack_dir(p["owner"], p["id"]) / "preview.png").is_file():
            shutil.copy(pack_dir(p["owner"], p["id"]) / "preview.png", dst / "preview.png")
        (dst / "pack.json").write_text(json.dumps(p))
    (out / "index.json").write_text(json.dumps(build_index(packs, stats), separators=(",", ":")))
    (out / "stats.json").write_text(json.dumps({"packs": stats}, separators=(",", ":")))
    shutil.copy(ROOT / "tags.json", out / "tags.json")
    (out / ".nojekyll").write_text("")
    print(f"site with {len(packs)} packs -> {out}")
    return 0


def main(argv: list[str]) -> int:
    cmds = {"check": lambda a: cmd_check(Path(a[0])), "publish": lambda a: cmd_publish(Path(a[0])),
            "remove": lambda a: cmd_remove(), "takedown": lambda a: cmd_takedown(a[0]),
            "stats": lambda a: cmd_stats(), "build-site": lambda a: cmd_build_site(Path(a[0]))}
    if not argv or argv[0] not in cmds:
        print(__doc__)
        return 2
    return cmds[argv[0]](argv[1:])


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
