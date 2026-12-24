// Helper for tools/validate_skin.py: runs the extension's own skin validator (lib/core/manifest.js) on a skin
// directory, once per keyboard type, and prints one JSON object: {ok, results: [{keyboard, ok, errors, sheets}],
// variants}. Reads only <dir>/<plain name>.json files named by the manifest.
// An item folder (item.json, no manifest.json; D-085) is checked with lib/core/items.js instead: one result
// {keyboard: 'item'}; fitted items get their sheet sizes from the rig's reference skin (axolotl-v1: pixel-axolotl).
// Usage: gjs -m tools/validate_skin.js SKIN_OR_ITEM_DIR
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import System from 'system';

import {validateSkin, referencedJsonFiles} from '../extension/axolotl-tapper@local/lib/core/manifest.js';
import {applyKeyboard, keyboardTypes} from '../extension/axolotl-tapper@local/lib/core/keyboards.js';
import {variantNames} from '../extension/axolotl-tapper@local/lib/core/variants.js';
import {validateItem, itemSheets} from '../extension/axolotl-tapper@local/lib/core/items.js';

const RIG_SKINS = {'axolotl-v1': 'pixel-axolotl'};
const SKINS = GLib.build_filenamev([GLib.path_get_dirname(GLib.filename_from_uri(import.meta.url)[0]), '..',
    'extension', 'axolotl-tapper@local', 'skins']);

const PLAIN = /^[A-Za-z0-9_-]+\.json$/;

function readJson(dir, name) {
    if (typeof name !== 'string' || !PLAIN.test(name))
        return {error: `${name}: not a plain .json file name`};
    try {
        const [, bytes] = Gio.File.new_for_path(GLib.build_filenamev([dir, name])).load_contents(null);
        return {value: JSON.parse(new TextDecoder('utf-8').decode(bytes))};
    } catch (e) {
        return {error: `${name}: ${e instanceof SyntaxError ? 'invalid JSON' : 'cannot read'}`};
    }
}

const dir = ARGV[0];
const out = {ok: false, results: [], variants: []};
const isItem = GLib.file_test(GLib.build_filenamev([dir, 'item.json']), GLib.FileTest.EXISTS) &&
    !GLib.file_test(GLib.build_filenamev([dir, 'manifest.json']), GLib.FileTest.EXISTS);
const man = readJson(dir, isItem ? 'item.json' : 'manifest.json');
if (isItem) {
    const res = {keyboard: 'item', ok: false, errors: [], sheets: {}};
    const v = man.error ? {ok: false, errors: [man.error]} : validateItem(man.value);
    if (!v.ok) {
        res.errors.push(...v.errors);
    } else {
        // anchored items need no skin; fitted ones are measured against each rig they list that we have a skin for
        const rigs = v.item.anchor ? [null] : v.item.fits.filter(r => RIG_SKINS[r]);
        if (rigs.length === 0)
            res.errors.push('fits: no known rig to check the overlay sizes against');
        for (const rig of rigs) {
            let skin = {layers: [], sheets: {}};
            if (rig) {
                const sd = GLib.build_filenamev([SKINS, RIG_SKINS[rig]]);
                const m = readJson(sd, 'manifest.json').value;
                const refs = referencedJsonFiles(m);
                skin = validateSkin({manifest: m, keys: readJson(sd, refs.keys).value,
                    glyphs: readJson(sd, refs.glyphs).value}).skin;
            }
            for (const [src, g] of itemSheets(v.item, skin))
                res.sheets[src] = {width: g.width, height: g.height};
        }
        res.ok = res.errors.length === 0;
    }
    out.results.push(res);
} else if (man.error) {
    out.results.push({keyboard: 'full', ok: false, errors: [man.error], sheets: {}});
} else {
    for (const type of keyboardTypes(man.value)) {
        const {manifest} = applyKeyboard(man.value, type);
        const refs = referencedJsonFiles(manifest);
        const res = {keyboard: type, ok: false, errors: [], sheets: {}};
        if (!refs) {
            res.errors.push('manifest: the keyboard layer needs "keys" and letters need "glyphs" (plain .json names)');
        } else {
            const keys = readJson(dir, refs.keys);
            const glyphs = readJson(dir, refs.glyphs);
            for (const r of [keys, glyphs]) {
                if (r.error)
                    res.errors.push(r.error);
            }
            if (!keys.error && !glyphs.error) {
                const v = validateSkin({manifest, keys: keys.value, glyphs: glyphs.value});
                if (v.ok) {
                    res.ok = true;
                    for (const [src, g] of Object.entries(v.skin.sheets))
                        res.sheets[src] = {width: g.width, height: g.height};
                    if (type === 'full')
                        out.variants = variantNames(v.skin);
                } else {
                    res.errors.push(...v.errors);
                }
            }
        }
        out.results.push(res);
    }
}
out.ok = out.results.length > 0 && out.results.every(r => r.ok);
print(JSON.stringify(out));
System.exit(0);
