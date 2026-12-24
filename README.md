# Axolotl Tapper skins

Free, community-made skins and items for [Axolotl Tapper](https://github.com/meawxo/axolotl-tapper), the desktop
axolotl that types along with you.

**Browse:** https://meawxo.github.io/axolotl-tapper-skins/ or, in the app, Settings → Customize character… →
Skin market.

## Submit a pack
1. Make a `.zip` of your pack folder (flat, no sub-folders): `manifest.json` (a skin) or `item.json` (an item),
   its PNG sheets, and a **192 × 144 `preview.png`** (8-bit RGBA).
2. Open [Submit or update a pack](https://github.com/meawxo/axolotl-tapper-skins/issues/new?template=submit.yml),
   drag the zip into the form, fill it in. You need a GitHub account; your numeric account id becomes the pack's
   owner.
3. A bot checks it within a minute or two. If it passes, it is published at once and the issue is closed. If not,
   the bot says why: edit the issue, attach the fixed zip, and it runs again.

To update a pack, submit it again with the same id and a higher version. To hide it, use
[Remove my pack](https://github.com/meawxo/axolotl-tapper-skins/issues/new?template=remove.yml).
At most 5 submissions per account per day.

## Pack rules
- Format: the app's skin / item standard (`formatVersion` 1.x). Items take name, version, licence and tags from
  `item.json`; skins give them in the form.
- File names `[A-Za-z0-9_-]+.png|json`, ≤ 64 files, ≤ 4 MiB zipped, ≤ 16 MiB unpacked, PNG sheets exactly the size
  the manifest implies.
- Licence: CC BY-SA 4.0, CC BY 4.0 or CC0 1.0. Art derived from Axolotl Tapper's own art stays CC BY-SA 4.0.
- Your own work only. No real people. Free: no ads, no paid content, no "official" wording.
- **Fan art** (characters owned by someone else) is allowed when marked as fan art with the owner named; it gets the
  `fan-art` tag and is removed at once when the owner asks. Your licence covers only your drawing, not the
  character.

## Stars and tags
- ★ Star a pack: 👍 on the first post of its Discussion (one per account).
- Tags: each tag is a bot comment in the Discussion; 👍 = fits, 👎 = doesn't. A tag disappears once at least 5 votes
  put its score (Wilson lower bound) under 0.3. Suggest a tag by replying `+tag: name`; it shows once it has 3 👍.
- Counters update every 6 hours.

## Report
[Report a pack](https://github.com/meawxo/axolotl-tapper-skins/issues/new?template=report.yml): copied art, your
character, real people. Maintainers remove first and ask later.

## How it works
Everything runs on free GitHub features; there is no server.

| Part | Where |
|---|---|
| Packs | Release assets (one release per pack version) |
| Catalogue | `packs/<owner-id>/<pack-id>/pack.json` + `preview.png` |
| Check + publish | `.github/workflows/submit.yml` → `tools/market.py check` (read-only job, no secrets) → `publish` |
| Stats | `.github/workflows/stats.yml` every 6 h → `stats/` |
| Website | `site/` + generated `index.json` / `stats.json`, deployed by `.github/workflows/pages.yml` |
| Removal | `remove.yml` (owner via issue form; maintainer takedown via "Run workflow", deletes the assets too) |

Nothing from a pack is ever executed: the zip is read by our own reader (flat names, size caps, CRC) and checked by a
copy of the app's validator (`tools/validator/`). Tests: `python3 -m unittest discover -s tests` (needs `gjs`).

Code: MIT (`LICENSE`). Each pack: the licence its author chose.
