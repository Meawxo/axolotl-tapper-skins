"""Tests for tools/market.py: zip safety, form parsing, the full submission check (runs the copied app validator
under gjs), index format and tag scores. Run: python3 -m unittest discover -s tests"""
import io
import json
import shutil
import struct
import sys
import tempfile
import unittest
import zipfile
import zlib
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "tools"))
import market  # noqa: E402


def png(w: int, h: int) -> bytes:
    """A transparent 8-bit RGBA PNG."""
    def chunk(t, d):
        return struct.pack(">I", len(d)) + t + d + struct.pack(">I", zlib.crc32(t + d))
    raw = b"".join(b"\0" + b"\0" * 4 * w for _ in range(h))
    return (b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", struct.pack(">IIBBBBB", w, h, 8, 6, 0, 0, 0))
            + chunk(b"IDAT", zlib.compress(raw)) + chunk(b"IEND", b""))


def make_zip(files: dict[str, bytes]) -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        for n, b in files.items():
            z.writestr(n, b)
    return buf.getvalue()


HAT = {"formatVersion": "1.0", "kind": "wearable", "version": "1.0.0", "author": "someone",
       "licence": "CC-BY-SA-4.0", "slot": "hat", "id": "test-hat", "name": "Test hat", "tags": ["cute"],
       "anchor": "hat", "pivot": [15, 11], "src": "hat.png", "frameSize": [30, 13],
       "frames": {"-2": 1, "-1": 0, "0": 0, "1": 0, "2": 2}}
TOP = {"formatVersion": "1.0", "kind": "wearable", "version": "1.0.0", "author": "someone",
       "licence": "CC0-1.0", "slot": "top", "id": "test-top", "name": "Test top", "tags": [],
       "fits": ["axolotl-v1"], "overlays": [{"on": "torso", "src": "top.png", "z": "above"}]}
CONFIRM = "- [X] I drew this\n- [X] No real people\n- [X] Free"


def form(**extra) -> dict:
    f = {"Pack": "zip", "Confirmations": CONFIRM, "Fan art": "- [ ] fan", "Character owner (fan art only)": ""}
    f.update(extra)
    return f


def hat_zip(**item) -> bytes:
    return make_zip({"item.json": json.dumps({**HAT, **item}).encode(), "hat.png": png(90, 13),
                     "preview.png": png(192, 144)})


class Repo(unittest.TestCase):
    """Each test gets an empty packs/ folder."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.patch = mock.patch.multiple(market, PACKS=self.tmp / "packs", STATS=self.tmp / "stats")
        self.patch.start()

    def tearDown(self):
        self.patch.stop()
        shutil.rmtree(self.tmp)


class ZipTests(unittest.TestCase):
    def test_reads_plain_zip(self):
        files = market.read_zip(make_zip({"item.json": b"{}", "a.png": b"x" * 100}))
        self.assertEqual(files, {"item.json": b"{}", "a.png": b"x" * 100})

    def test_refuses_paths_and_bad_names(self):
        for name in ("../evil.json", "dir/item.json", "/abs.json", "x.js", "a b.png"):
            with self.assertRaises(market.Refused, msg=name):
                market.read_zip(make_zip({name: b"{}"}))

    def test_refuses_bomb_and_lies(self):
        with self.assertRaises(market.Refused):
            market.read_zip(make_zip({"a.json": b" " * (market.JSON_MAX + 1)}))
        data = bytearray(make_zip({"a.png": b"y" * 1000}))
        cd = data.rfind(b"PK\x01\x02")
        struct.pack_into("<I", data, cd + 24, 10)  # claims 10 bytes unpacked
        with self.assertRaises(market.Refused):
            market.read_zip(bytes(data))

    def test_trailing_newline_is_refused(self):
        for rx, v in ((market.NAME_RE, "a.png\n"), (market.ID_RE, "abc\n"), (market.TAG_RE, "cute\n"),
                      (market.VERSION_RE, "1.0.0\n")):
            self.assertIsNone(rx.match(v), v)
        with self.assertRaises(market.Refused):
            market.read_zip(make_zip({"x.png\n": b""}))

    def test_refuses_not_zip_and_too_many(self):
        with self.assertRaises(market.Refused):
            market.read_zip(b"not a zip at all, definitely not" * 2)
        with self.assertRaises(market.Refused):
            market.read_zip(make_zip({f"f{i}.png": b"" for i in range(65)}))


class FormTests(unittest.TestCase):
    def test_parse(self):
        body = "### Pack\n\n[x.zip](https://github.com/user-attachments/files/1/x.zip)\n\n### Version (skins only)" \
               "\n\n_No response_\n\n### Confirmations\n\n- [X] a\n- [ ] b\n"
        f = market.parse_form(body)
        self.assertEqual(f["Version (skins only)"], "")
        self.assertEqual(market.field(f, "Version"), "")
        self.assertTrue(market.ticked(f["Confirmations"]))
        self.assertEqual(market.ATTACH_RE.findall(body), ["https://github.com/user-attachments/files/1/x.zip"])

    def test_attachment_hosts(self):
        self.assertEqual(market.ATTACH_RE.findall("https://evil.com/user-attachments/files/1/x.zip"), [])
        self.assertEqual(market.ATTACH_RE.findall("https://github.com/other/repo/files/1/x.zip"), [])


@unittest.skipUnless(shutil.which("gjs"), "gjs needed for the app validator")
class CheckTests(Repo):
    def test_anchored_item_passes(self):
        meta = market.check_submission(form(), 42, "someone", hat_zip())
        self.assertEqual((meta["id"], meta["kind"], meta["slot"], meta["version"], meta["tags"]),
                         ("test-hat", "item", "hat", "1.0.0", ["cute"]))

    def test_fitted_item_measured_against_rig(self):
        good = make_zip({"item.json": json.dumps(TOP).encode(), "top.png": png(180, 20), "preview.png": png(192, 144)})
        self.assertEqual(market.check_submission(form(), 42, "x", good)["rig"], "axolotl-v1")
        bad = make_zip({"item.json": json.dumps(TOP).encode(), "top.png": png(36, 20), "preview.png": png(192, 144)})
        with self.assertRaisesRegex(market.Refused, "180x20"):
            market.check_submission(form(), 42, "x", bad)

    def test_refusals(self):
        with self.assertRaisesRegex(market.Refused, "confirmations"):
            market.check_submission(form(Confirmations="- [X] a"), 42, "x", hat_zip())
        with self.assertRaisesRegex(market.Refused, "preview"):
            market.check_submission(form(), 42, "x", make_zip({"item.json": json.dumps(HAT).encode(),
                                                               "hat.png": png(90, 13), "preview.png": png(10, 10)}))
        with self.assertRaisesRegex(market.Refused, "owner"):
            market.check_submission(form(**{"Fan art": "- [X] fan"}), 42, "x", hat_zip())
        with self.assertRaisesRegex(market.Refused, "licence"):
            market.check_submission(form(), 42, "x", hat_zip(licence="MIT"))

    def test_fan_art_tag(self):
        meta = market.check_submission(form(**{"Fan art": "- [X] fan", "Character owner (fan art only)": "Ex Inc."}),
                                       42, "x", hat_zip())
        self.assertEqual((meta["fanArtOf"], meta["tags"]), ("Ex Inc.", ["cute", "fan-art"]))

    def test_update_needs_newer_version_and_same_owner_scope(self):
        market.save_pack({"id": "test-hat", "owner": 42, "kind": "item", "slot": "hat",
                          "versions": [{"version": "1.0.0"}]})
        with self.assertRaisesRegex(market.Refused, "newer"):
            market.check_submission(form(), 42, "x", hat_zip())
        self.assertEqual(market.check_submission(form(), 42, "x", hat_zip(version="1.1.0"))["version"], "1.1.0")
        # another author may use the same item id (items are keyed per owner)
        self.assertEqual(market.check_submission(form(), 7, "y", hat_zip())["owner"], 7)


@unittest.skipUnless(shutil.which("gjs"), "gjs needed for the app validator")
class PublishTests(Repo):
    def test_publish_rechecks_and_ignores_a_forged_meta(self):
        out = self.tmp / "out"
        out.mkdir()
        (out / "pack.zip").write_bytes(hat_zip())
        (out / "meta.json").write_text(json.dumps({"owner": 999, "id": "someone-else"}))
        body = "### Confirmations\n\n" + CONFIRM
        env = {"ISSUE_BODY": body, "AUTHOR_ID": "42", "AUTHOR_LOGIN": "me"}
        with mock.patch.dict("os.environ", env), mock.patch.object(market, "gh", return_value=""), \
                mock.patch.object(market, "graphql", side_effect=RuntimeError("no network in tests")):
            with self.assertRaises(RuntimeError):
                market.cmd_publish(out)       # stops at the Discussion call, after the files are written
        p = market.load_pack(42, "test-hat")
        self.assertEqual((p["owner"], p["author"], p["versions"][0]["version"]), (42, "me", "1.0.0"))
        self.assertIsNone(market.load_pack(999, "someone-else"))
        market.save_pack({**p, "versions": [{"version": "1.0.0"}]})
        with mock.patch.dict("os.environ", env), self.assertRaisesRegex(market.Refused, "newer"):
            market.cmd_publish(out)


class IndexTests(Repo):
    def pack(self, **kw):
        p = {"id": "test-hat", "owner": 42, "kind": "item", "slot": "hat", "name": "Test hat", "author": "someone",
             "licence": "CC-BY-SA-4.0", "tags": ["cute", "dark"], "rig": None, "fanArtOf": None, "removed": False,
             "discussion": "D_kwDOabc", "discussionNumber": 3, "tagComments": {"cute": {"id": "DC_1", "url": "u"},
                                                                                "dark": {"id": "DC_2", "url": "u"},
                                                                                "new": {"id": "DC_3", "url": "u"}},
             "versions": [{"version": "1.0.0", "date": "2026-12-24", "tag": "42-test-hat-v1.0.0",
                           "url": market.ASSET_BASE + "42-test-hat-v1.0.0/test-hat-1.0.0.zip",
                           "sha256": "a" * 64, "size": 1234}]}
        p.update(kw)
        return p

    def test_entry_matches_app_format(self):
        e = market.build_index([self.pack()], {})["packs"][0]
        self.assertEqual(e["preview"], "packs/42/test-hat/preview.png")
        self.assertTrue(e["url"].startswith("https://github.com/meawxo/axolotl-tapper-skins/releases/download/"))
        self.assertNotIn("rig", e)
        self.assertEqual((e["discussion"], e["discussionNumber"], e["slot"]), ("D_kwDOabc", 3, "hat"))

    def test_tag_votes(self):
        tags = {"dark": {"up": 0, "down": 6}, "new": {"up": 3, "down": 0}}
        self.assertEqual(market.build_index([self.pack()], {"42/test-hat": {"tags": tags}})["packs"][0]["tags"],
                         ["cute", "new"])

    def test_wilson(self):
        self.assertEqual(market.wilson(0, 0), 0)
        self.assertLess(market.wilson(2, 0), market.wilson(200, 10))
        self.assertTrue(market.tag_visible(1, 3))
        self.assertFalse(market.tag_visible(0, 5))

    def test_build_site(self):
        market.save_pack(self.pack())
        (market.pack_dir(42, "test-hat") / "preview.png").write_bytes(png(192, 144))
        out = self.tmp / "site"
        market.cmd_build_site(out)
        index = json.loads((out / "index.json").read_text())
        self.assertEqual(index["format"], 1)
        self.assertTrue((out / "packs/42/test-hat/preview.png").is_file())
        self.assertEqual(json.loads((out / "stats.json").read_text())["packs"]["42/test-hat"]["stars"], 0)

    def test_remove_only_own(self):
        market.save_pack(self.pack())
        with mock.patch.dict("os.environ", {"AUTHOR_ID": "7", "ISSUE_BODY": "### Pack id\n\ntest-hat"}):
            self.assertEqual(market.cmd_remove(), 1)
        with mock.patch.dict("os.environ", {"AUTHOR_ID": "42", "ISSUE_BODY": "### Pack id\n\ntest-hat"}):
            self.assertEqual(market.cmd_remove(), 0)
        self.assertTrue(market.load_pack(42, "test-hat")["removed"])


if __name__ == "__main__":
    unittest.main()
