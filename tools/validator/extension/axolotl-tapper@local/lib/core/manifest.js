// Skin manifest validation (ARCHITECTURE §4, D-029–D-036, D-040). Pure module: no GNOME imports (D-019, D-037).
//
// validateSkin({manifest, keys, glyphs}) takes the already parsed JSON of `manifest.json`, the keyboard key map and
// the font glyph map and returns either {ok: true, skin} (a deeply frozen, normalized model, see docs/plans/M4.md
// "Normalized skin") or {ok: false, errors} (at most MAX_ERRORS fixed-vocabulary messages, each
// "<field path>: <what>").
// It never throws. Only known fields are copied; lookups by input-provided keys go through Maps or null-prototype
// objects built from validated data, so JSON keys such as `__proto__` or `constructor` have no effect.
//
// referencedJsonFiles(manifest) returns the plain file names of the key map and the glyph map (or null), so the loader
// can read them before calling validateSkin.

export const MAX_ERRORS = 20;

// Skin format version (D-061): "MAJOR.MINOR". A loader accepts every minor of the majors it knows (minors only add
// optional fields, which older loaders ignore) and rejects any other major. Legacy manifests carry `"format": 1`
// (= 1.0). 1.1 (M8): `variants` (colour variants), effect `slide`. 1.2 (M11, D-085): `rig`, `blockedSlots`, layer
// `anchors` / `anchorTilt` (docs/SKIN_STANDARD.md §2). 1.3 (M13 C2, D-094): `part:*` layers, optional arms / eyes,
// eye `style`, torso `typing` frames, `needs` (features a loader must have, else it refuses the skin).
export const FORMAT_MAJOR = 1;
export const FORMAT_MINOR = 3;
// `needs` this loader has (CHARACTERS.md §2). An unknown need fails the skin with "needs: unsupported".
export const KNOWN_NEEDS = Object.freeze(['arms-none', 'eyes-none', 'eyes-static', 'eyes-screen']);
export const EYE_STYLES = Object.freeze(['shine', 'pupil', 'static', 'screen']);
// Extra body parts (ears, tail, horns, ...): free ids, each following a parent layer (CHARACTERS.md §2).
export const PART_RE = /^part:[a-z][a-z0-9-]{0,23}$/;
const FORMAT_RE = /^([0-9]{1,3})\.([0-9]{1,3})$/;

// Colour variants (D-062): layers whose sheets a palette may recolour; 'eyes' means the eyes' lid sheet.
export const VARIANT_LAYERS = Object.freeze(['gills', 'torso', 'head', 'armL', 'armR', 'eyes']);   // + part:* layers
export const VARIANT_NAME_RE = /^[a-z][a-z0-9]{0,15}$/;
export const DEFAULT_VARIANT = 'default';

// Clothes (SKIN_STANDARD §2, §5): anchor points a layer may carry, and the wearable slots a skin may block.
export const ANCHOR_NAMES = Object.freeze(['hat', 'glasses', 'neck', 'top', 'handL', 'handR', 'back']);
export const WEARABLE_SLOTS = Object.freeze(['hat', 'glasses', 'top', 'neck', 'gloves', 'other']);
export const RIG_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

export const LIMITS = Object.freeze({
    CANVAS_MAX: 256,
    LAYERS_MAX: 32,
    FRAMES_MAX: 1024,
    SHEET_PX_MAX: 4096,
    KEYS_MAX: 256,
    GLYPHS_MAX: 512,
    ALIASES_MAX: 64,
    LETTERS_MAX: 16,
    EFFECTS_MAX: 16,
    MS_MIN: 1,
    MS_MAX: 5000,
    FOLLOW_DEPTH_MAX: 4,
    SHINE_MAX: 4,
    CODE_MAX: 767,
    ANIM_MAX: 64,
    BLINKS_MAX: 16,
    BLINK_STEPS_MAX: 16,
    POS_MAX: 1024,      // |at| and similar canvas coordinates
    OFFSET_MAX: 64,     // |carry| / |lean| entries
    RANGE_MAX: 8,       // |mouse range|
    VARIANTS_MAX: 8,
    PALETTE_MAX: 16,    // colour pairs per variant
    SLIDE_MAX: 16,
});

export const REQUIRED_LAYERS = Object.freeze(['torso', 'head', 'keyboard', 'mouse']);
// eyes needs `needs: eyes-none` to be left out, the arms (both or neither) `needs: arms-none` (format 1.3)
export const OPTIONAL_LAYERS = Object.freeze(['gills', 'desk', 'eyes', 'armL', 'armR']);
export const REQUIRED_EFFECTS = Object.freeze(['zzz', 'question']);
// sparkle: validated if present, unused since D-046; censored: privacy-mode bar over the eyes (D-046)
export const OPTIONAL_EFFECTS = Object.freeze(['sweat', 'sparkle', 'censored']);
export const ZONES = Object.freeze(['L', 'C', 'R']);
export const GAZE_COLUMNS = 5;

const KNOWN_LAYERS = new Set([...REQUIRED_LAYERS, ...OPTIONAL_LAYERS]);
const KNOWN_EFFECTS = new Set([...REQUIRED_EFFECTS, ...OPTIONAL_EFFECTS]);
const FILE_RE = /^[A-Za-z0-9_-]+\.(png|json)$/;
const ID_RE = /^[A-Za-z][A-Za-z0-9_-]{0,31}$/;
const NAME_RE = /^[A-Za-z][A-Za-z0-9_]{0,31}$/;
const CODE_RE = /^(0|[1-9][0-9]{0,2})$/;
const OFFSET_KEY_RE = /^-?[0-9]{1,2},-?[0-9]{1,2}$/;
const COLOUR_RE = /^#[0-9a-fA-F]{6}$/;
const PATH_KEY_RE = /^[A-Za-z0-9_,-]{1,32}$/;

// ------------------------------------------------------------------------------------------------ small helpers

function own(obj, key) {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
        ? obj[key] : undefined;
}

function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

// Own enumerable string keys of a plain JSON object, bounded.
function keysOf(obj, max = 4096) {
    const out = Object.keys(obj);
    return out.length > max ? out.slice(0, max) : out;
}

function pathKey(k) {
    return typeof k === 'string' && PATH_KEY_RE.test(k) ? k : '?';
}

export function deepFreeze(v) {
    if (v !== null && typeof v === 'object' && !Object.isFrozen(v)) {
        Object.freeze(v);
        for (const k of Object.keys(v))
            deepFreeze(v[k]);
    }
    return v;
}

// Read-only Map view: get/has/size/keys/values/entries/forEach/iteration. The backing Map is private.
export class FrozenMap {
    #map;

    constructor(entries) {
        this.#map = new Map(entries);
        Object.freeze(this);
    }

    get size() {
        return this.#map.size;
    }

    get(k) {
        return this.#map.get(k);
    }

    has(k) {
        return this.#map.has(k);
    }

    keys() {
        return this.#map.keys();
    }

    values() {
        return this.#map.values();
    }

    entries() {
        return this.#map.entries();
    }

    forEach(fn) {
        this.#map.forEach((v, k) => fn(v, k, this));
    }

    [Symbol.iterator]() {
        return this.#map.entries();
    }
}

function nullObj(entries) {
    const o = Object.create(null);
    for (const [k, v] of entries)
        o[k] = v;
    return o;
}

// ------------------------------------------------------------------------------------------------ validation context

class Ctx {
    constructor() {
        this.errors = [];
        this.sheets = new Map();   // src -> {frameW, frameH, frameCount, columns, width, height}
    }

    err(path, what) {
        if (this.errors.length < MAX_ERRORS)
            this.errors.push(`${path}: ${what}`);
        return null;
    }

    get failed() {
        return this.errors.length > 0;
    }

    obj(path, v, required = true) {
        if (v === undefined && !required)
            return null;
        if (v === undefined)
            return this.err(path, 'missing');
        if (!isObj(v))
            return this.err(path, 'not an object');
        return v;
    }

    int(path, v, min, max) {
        if (v === undefined)
            return this.err(path, 'missing');
        if (!Number.isInteger(v))
            return this.err(path, 'not an integer');
        if (v < min || v > max)
            return this.err(path, 'out of range');
        return v + 0;
    }

    // [int, int] with each in [min, max].
    pair(path, v, min, max) {
        if (v === undefined)
            return this.err(path, 'missing');
        if (!Array.isArray(v) || v.length !== 2)
            return this.err(path, 'not a pair');
        const a = this.int(`${path}[0]`, v[0], min, max);
        const b = this.int(`${path}[1]`, v[1], min, max);
        return a === null || b === null ? null : [a, b];
    }

    file(path, v, ext) {
        if (v === undefined)
            return this.err(path, 'missing');
        if (typeof v !== 'string' || !FILE_RE.test(v))
            return this.err(path, 'bad file name');
        if (!v.endsWith(`.${ext}`))
            return this.err(path, 'bad file type');
        return v;
    }

    // Registers a sprite sheet; the same file referenced twice must have the same geometry.
    sheet(path, src, frameW, frameH, frameCount, columns) {
        if (src === null || frameW === null || frameH === null || frameCount === null || columns === null)
            return null;
        const width = Math.min(frameCount, columns) * frameW;
        const height = Math.ceil(frameCount / columns) * frameH;
        if (width > LIMITS.SHEET_PX_MAX || height > LIMITS.SHEET_PX_MAX)
            return this.err(path, 'sheet too large');
        const s = {frameW, frameH, frameCount, columns, width, height};
        const prev = this.sheets.get(src);
        if (prev) {
            if (prev.frameW !== frameW || prev.frameH !== frameH || prev.frameCount !== frameCount ||
                prev.columns !== columns)
                return this.err(path, 'sheet geometry mismatch');
            return prev;
        }
        this.sheets.set(src, s);
        return s;
    }

    // Sheet geometry from `frameSize`, `frameCount`, `columns` fields of `o`.
    sheetFields(path, o, src) {
        const size = this.pair(`${path}.frameSize`, own(o, 'frameSize'), 1, LIMITS.SHEET_PX_MAX);
        const count = this.int(`${path}.frameCount`, own(o, 'frameCount'), 1, LIMITS.FRAMES_MAX);
        const cols = this.int(`${path}.columns`, own(o, 'columns'), 1, LIMITS.FRAMES_MAX);
        if (!size)
            return null;
        return this.sheet(path, src, size[0], size[1], count, cols);
    }

    frame(path, v, sheet) {
        if (!sheet)
            return null;
        const f = this.int(path, v, 0, LIMITS.FRAMES_MAX - 1);
        if (f === null)
            return null;
        if (f >= sheet.frameCount)
            return this.err(path, 'unknown frame');
        return f;
    }

    // [hover, press]
    framePair(path, v, sheet) {
        if (!Array.isArray(v) || v.length !== 2)
            return this.err(path, 'not a pair');
        const a = this.frame(`${path}[0]`, v[0], sheet);
        const b = this.frame(`${path}[1]`, v[1], sheet);
        return a === null || b === null ? null : [a, b];
    }

    // {name: [frame, ...]} -> null-proto object of frozen arrays.
    frames(path, v, sheet) {
        const o = this.obj(path, v, false);
        if (!o)
            return nullObj([]);
        const out = [];
        for (const k of keysOf(o, 64)) {
            const p = `${path}.${pathKey(k)}`;
            if (!NAME_RE.test(k)) {
                this.err(p, 'bad name');
                continue;
            }
            const list = o[k];
            if (!Array.isArray(list) || list.length < 1 || list.length > LIMITS.ANIM_MAX) {
                this.err(p, 'bad frame list');
                continue;
            }
            const fr = list.map((f, i) => this.frame(`${p}[${i}]`, f, sheet));
            if (fr.every(f => f !== null))
                out.push([k, fr]);
        }
        return nullObj(out);
    }
}

// ------------------------------------------------------------------------------------------------ public helpers

// File names of the key map and glyph map referenced by a manifest (validated plain names), or null.
export function referencedJsonFiles(manifest) {
    try {
        const layers = own(manifest, 'layers');
        if (!Array.isArray(layers) || layers.length > LIMITS.LAYERS_MAX)
            return null;
        let keys = null;
        for (const l of layers) {
            if (own(l, 'id') === 'keyboard')
                keys = own(l, 'keys');
        }
        const glyphs = own(own(manifest, 'letters'), 'glyphs');
        const ok = v => typeof v === 'string' && FILE_RE.test(v) && v.endsWith('.json');
        return ok(keys) && ok(glyphs) ? Object.freeze({keys, glyphs}) : null;
    } catch {
        return null;
    }
}

// The key of `zone` whose rect centre is nearest the zone's mean centre (D-038); ties -> list order.
function zoneRepresentatives(keyList) {
    const rep = Object.create(null);
    for (const z of ZONES) {
        const ks = keyList.filter(k => k.zone === z);
        if (ks.length === 0)
            continue;
        const cx = k => k.rect[0] + k.rect[2] / 2;
        const cy = k => k.rect[1] + k.rect[3] / 2;
        const mx = ks.reduce((s, k) => s + cx(k), 0) / ks.length;
        const my = ks.reduce((s, k) => s + cy(k), 0) / ks.length;
        let best = null;
        let bestD = Infinity;
        for (const k of ks) {
            const d = (cx(k) - mx) ** 2 + (cy(k) - my) ** 2;
            if (d < bestD) {
                bestD = d;
                best = k.code;
            }
        }
        rep[z] = best;
    }
    // A zone without keys borrows the centre zone's representative (or the first key).
    for (const z of ZONES) {
        if (rep[z] === undefined)
            rep[z] = rep.C ?? rep.L ?? rep.R ?? keyList[0].code;
    }
    return rep;
}

// ------------------------------------------------------------------------------------------------ sections

function validateKeys(c, keysJson, kbSheet) {
    const root = c.obj('keys', keysJson);
    if (!root)
        return null;
    const list = own(root, 'keys');
    if (!Array.isArray(list))
        return c.err('keys.keys', 'not an array');
    if (list.length < 1 || list.length > LIMITS.KEYS_MAX)
        return c.err('keys.keys', 'out of range');
    const seen = new Set();
    const out = [];
    list.forEach((k, i) => {
        const p = `keys.keys[${i}]`;
        if (!c.obj(p, k))
            return;
        const code = c.int(`${p}.code`, own(k, 'code'), 0, LIMITS.CODE_MAX);
        const rect = own(k, 'rect');
        let r = null;
        if (!Array.isArray(rect) || rect.length !== 4) {
            c.err(`${p}.rect`, 'not a rect');
        } else {
            const v = rect.map((n, j) => c.int(`${p}.rect[${j}]`, n, j < 2 ? 0 : 1, LIMITS.SHEET_PX_MAX));
            if (v.every(n => n !== null)) {
                if (kbSheet && (v[0] + v[2] > kbSheet.frameW || v[1] + v[3] > kbSheet.frameH))
                    c.err(`${p}.rect`, 'outside frame');
                else
                    r = v;
            }
        }
        const zone = own(k, 'zone');
        if (!ZONES.includes(zone))
            c.err(`${p}.zone`, 'bad zone');
        if (code !== null && seen.has(code))
            c.err(`${p}.code`, 'duplicate');
        if (code !== null)
            seen.add(code);
        if (code !== null && r && ZONES.includes(zone))
            out.push({code, rect: r, zone});
    });
    return out;
}

function validateFont(c, letters, glyphsJson) {
    const root = c.obj('glyphs', glyphsJson);
    const font = c.file('letters.font', own(letters, 'font'), 'png');
    const cols = c.int('letters.columns', own(letters, 'columns'), 1, LIMITS.FRAMES_MAX);
    if (!root)
        return null;
    const cell = c.pair('glyphs.cell', own(root, 'cell'), 1, 64);
    const advance = c.int('glyphs.advance', own(root, 'advance'), 1, 64);
    const g = c.obj('glyphs.glyphs', own(root, 'glyphs'));
    const glyphs = new Map();
    let maxFrame = -1;
    if (g) {
        const names = Object.keys(g);
        if (names.length < 1 || names.length > LIMITS.GLYPHS_MAX) {
            c.err('glyphs.glyphs', 'out of range');
        } else {
            for (const ch of names) {
                const p = `glyphs.glyphs.${pathKey(ch)}`;
                if (Array.from(ch).length !== 1) {
                    c.err(p, 'not a single character');
                    continue;
                }
                const f = c.int(p, g[ch], 0, LIMITS.FRAMES_MAX - 1);
                if (f !== null) {
                    glyphs.set(ch, f);
                    maxFrame = Math.max(maxFrame, f);
                }
            }
        }
    }
    const aliases = new Map();
    const a = c.obj('glyphs.aliases', own(root, 'aliases'), false);
    if (a) {
        const names = Object.keys(a);
        if (names.length > LIMITS.ALIASES_MAX) {
            c.err('glyphs.aliases', 'out of range');
        } else {
            for (const name of names) {
                const p = `glyphs.aliases.${pathKey(name)}`;
                const v = a[name];
                if (name.length < 1 || name.length > 16)
                    c.err(p, 'bad name');
                else if (typeof v !== 'string' || Array.from(v).length !== 1)
                    c.err(p, 'not a single character');
                else if (g && !glyphs.has(v))
                    c.err(p, 'no glyph');
                else
                    aliases.set(name, v);
            }
        }
    }
    if (!cell || advance === null || cols === null || font === null || maxFrame < 0)
        return null;
    // The manifest has no frame count for the font: every glyph frame must exist, and the first row is full.
    const count = Math.max(maxFrame + 1, cols);
    const sheet = c.sheet('letters.font', font, cell[0], cell[1], count, cols);
    if (!sheet)
        return null;
    return {sheet: font, cell, advance, aliases: new FrozenMap(aliases), glyphs: new FrozenMap(glyphs)};
}

function validateLetters(c, letters, canvas) {
    if (!c.obj('letters', letters))
        return null;
    if (own(letters, 'from') !== 'key')
        c.err('letters.from', 'unsupported');
    const fallback = c.pair('letters.fallback', own(letters, 'fallback'), 0, LIMITS.CANVAS_MAX);
    if (fallback && canvas && (fallback[0] >= canvas.w || fallback[1] >= canvas.h))
        c.err('letters.fallback', 'outside canvas');
    const rise = c.int('letters.rise', own(letters, 'rise'), 1, LIMITS.CANVAS_MAX);
    const ttlMs = c.int('letters.ttlMs', own(letters, 'ttlMs'), 1, 10000);
    const fadeMs = c.int('letters.fadeMs', own(letters, 'fadeMs'), 1, 10000);
    const sway = c.int('letters.sway', own(letters, 'sway'), 1, 32);
    const swayMs = c.int('letters.swayMs', own(letters, 'swayMs'), 1, 10000);
    const max = c.int('letters.max', own(letters, 'max'), 1, LIMITS.LETTERS_MAX);
    if (ttlMs !== null && fadeMs !== null && fadeMs > ttlMs)
        c.err('letters.fadeMs', 'longer than ttlMs');
    return {fallback, rise, ttlMs, fadeMs, sway, swayMs, max};
}

function validateEffects(c, effects, layerIds, canvas) {
    if (!Array.isArray(effects))
        return c.err('effects', effects === undefined ? 'missing' : 'not an array');
    if (effects.length > LIMITS.EFFECTS_MAX)
        return c.err('effects', 'too many');
    const out = Object.create(null);
    effects.forEach((e, i) => {
        if (!isObj(e))
            return c.err(`effects[${i}]`, 'not an object');
        const id = own(e, 'id');
        if (typeof id !== 'string' || !ID_RE.test(id))
            return c.err(`effects[${i}].id`, 'bad id');
        if (!KNOWN_EFFECTS.has(id))
            return null; // unknown effects are ignored
        const p = `effects.${id}`;
        if (out[id])
            return c.err(`${p}.id`, 'duplicate');
        const src = c.file(`${p}.src`, own(e, 'src'), 'png');
        const sheet = c.sheetFields(p, e, src);
        const frames = c.frames(`${p}.frames`, own(e, 'frames'), sheet);
        const first = Object.keys(frames)[0];
        if (sheet && first === undefined)
            c.err(`${p}.frames`, 'missing');
        const ms = c.int(`${p}.ms`, own(e, 'ms'), LIMITS.MS_MIN, LIMITS.MS_MAX);
        const follow = own(e, 'follow');
        if (follow !== undefined && follow !== null && !layerIds.has(follow))
            c.err(`${p}.follow`, 'unknown layer');
        const atRaw = own(e, 'at');
        let at = null;
        if (atRaw === 'letters') {
            at = 'letters';
        } else {
            at = c.pair(`${p}.at`, atRaw, -LIMITS.POS_MAX, LIMITS.POS_MAX);
            if (at && canvas && sheet && (at[0] < -sheet.frameW || at[1] < -sheet.frameH || at[0] >= canvas.w ||
                at[1] >= canvas.h))
                c.err(`${p}.at`, 'outside canvas');
        }
        if ((id === 'sparkle') !== (atRaw === 'letters'))
            c.err(`${p}.at`, 'unsupported'); // only sparkle moves like a letter; the others need a canvas point
        const slideRaw = own(e, 'slide');
        const slide = slideRaw === undefined ? 0 : c.int(`${p}.slide`, slideRaw, 0, LIMITS.SLIDE_MAX) ?? 0;
        out[id] = {sheet: src, frames: first !== undefined ? frames[first] : [], at,
            follow: typeof follow === 'string' && layerIds.has(follow) ? follow : null, ms, slide};
        return null;
    });
    for (const id of REQUIRED_EFFECTS) {
        if (!out[id])
            c.err(`effects.${id}`, 'missing');
    }
    return out;
}

// Per-frame offset list of length `n`: [dx, dy] each, or (eyes) {left, right} / null.
function validateCarry(c, path, list, n, eyes) {
    if (!Array.isArray(list))
        return c.err(path, 'not an array');
    if (list.length !== n)
        return c.err(path, 'wrong length');
    const out = [];
    for (let i = 0; i < list.length; i++) {
        const e = list[i];
        const p = `${path}[${i}]`;
        if (eyes) {
            if (e === null) {
                out.push(null);
                continue;
            }
            if (!isObj(e)) {
                c.err(p, 'not an object');
                continue;
            }
            const l = c.pair(`${p}.left`, own(e, 'left'), -LIMITS.OFFSET_MAX, LIMITS.OFFSET_MAX);
            const r = c.pair(`${p}.right`, own(e, 'right'), -LIMITS.OFFSET_MAX, LIMITS.OFFSET_MAX);
            out.push(l && r ? {left: l, right: r} : null);
        } else {
            out.push(c.pair(p, e, -LIMITS.OFFSET_MAX, LIMITS.OFFSET_MAX) ?? [0, 0]);
        }
    }
    return out;
}

// "needs": ["arms-none", ...] (format 1.3): every entry must be a feature this loader has.
function validateNeeds(c, raw) {
    if (raw === undefined)
        return [];
    if (!Array.isArray(raw) || raw.length > 8 || !raw.every(n => typeof n === 'string'))
        return c.err('needs', 'bad list') ?? [];
    if (!raw.every(n => KNOWN_NEEDS.includes(n)))
        return c.err('needs', 'unsupported') ?? [];
    return [...new Set(raw)];
}

// Eye styles (format 1.3): shine / pupil (a sprite moves inside each eye: today's eyes), static (blinks only),
// screen (one face sprite per gaze direction, 3 x 3). static and screen need their `needs` entry.
function validateEyes(c, p, l, canvas, needs) {
    const styleRaw = own(l, 'style');
    const style = styleRaw === undefined ? 'shine' : EYE_STYLES.includes(styleRaw) ? styleRaw
        : c.err(`${p}.style`, 'unsupported');
    if ((style === 'static' || style === 'screen') && !needs.includes(`eyes-${style}`))
        c.err('needs', `eyes-${style} missing`);
    if (style === 'static' || style === 'screen')
        return validateSimpleEyes(c, p, l, canvas, style);
    return {style: style ?? 'shine', ...validateShineEyes(c, p, l, canvas)};
}

// static / screen eyes: lids + blinks optional for screen; screen adds face sheet + 9 frames (row-major: up, level,
// down x left, centre, right as the viewer sees it) at faceAt.
function validateSimpleEyes(c, p, l, canvas, style) {
    let face = null;
    let ok = true;
    if (style === 'screen') {
        const src = c.file(`${p}.face`, own(l, 'face'), 'png');
        const size = c.pair(`${p}.faceSize`, own(l, 'faceSize'), 1, 128);
        const cols = c.int(`${p}.columns`, own(l, 'columns'), 1, LIMITS.FRAMES_MAX);
        const at = c.pair(`${p}.faceAt`, own(l, 'faceAt'), -LIMITS.POS_MAX, LIMITS.POS_MAX);
        const fr = own(l, 'faceFrames');
        let frames = null;
        if (!Array.isArray(fr) || fr.length !== 9)
            c.err(`${p}.faceFrames`, fr === undefined ? 'missing' : 'wrong length');
        else
            frames = fr.map((f, i) => c.int(`${p}.faceFrames[${i}]`, f, 0, LIMITS.FRAMES_MAX - 1));
        ok = Boolean(src && size && cols !== null && at && frames && frames.every(f => f !== null));
        if (ok) {
            const count = Math.max(...frames) + 1;
            ok = Boolean(c.sheet(`${p}.face`, src, size[0], size[1], Math.max(count, cols), cols));
            face = {sheet: src, size, at, frames};
        }
    }
    const hasLids = own(l, 'lids') !== undefined || style === 'static';
    const shine = hasLids ? validateShineEyes(c, p, l, canvas, false) : null;
    return {style, face, pupilSheet: null, pupilSize: null, pupilFrames: {left: null, right: null},
        shine: {left: null, right: null}, shineOffsets: {left: [], right: []},
        lidSheet: shine?.lidSheet ?? null, lidSize: shine?.lidSize ?? null,
        lidFrames: shine?.lidFrames ?? new FrozenMap([]), lidAt: shine?.lidAt ?? {left: null, right: null},
        blinks: shine?.blinks ?? [], _ok: ok && (!hasLids || shine._ok)};
}

function validateShineEyes(c, p, l, canvas, withPupil = true) {
    if (!withPupil)
        return validateLids(c, p, l);
    const pupil = c.file(`${p}.pupil`, own(l, 'pupil'), 'png');
    const pupilSize = c.pair(`${p}.pupilSize`, own(l, 'pupilSize'), 1, 64);
    const pupilCols = c.int(`${p}.columns`, own(l, 'columns'), 1, LIMITS.FRAMES_MAX);
    const pf = c.obj(`${p}.pupilFrames`, own(l, 'pupilFrames'));
    const pupilFrames = {left: null, right: null};
    let maxPupil = -1;
    for (const side of ['left', 'right']) {
        const f = pf ? c.int(`${p}.pupilFrames.${side}`, own(pf, side), 0, LIMITS.FRAMES_MAX - 1) : null;
        pupilFrames[side] = f;
        if (f !== null)
            maxPupil = Math.max(maxPupil, f);
    }
    let pupilSheet = null;
    if (pupil && pupilSize && pupilCols !== null && maxPupil >= 0)
        pupilSheet = c.sheet(`${p}.pupil`, pupil, pupilSize[0], pupilSize[1], Math.max(maxPupil + 1, pupilCols), pupilCols);

    const shine = {left: null, right: null};
    for (const side of ['left', 'right']) {
        shine[side] = c.pair(`${p}.${side}`, own(l, side), 0, LIMITS.CANVAS_MAX);
        if (shine[side] && canvas && (shine[side][0] >= canvas.w || shine[side][1] >= canvas.h))
            c.err(`${p}.${side}`, 'outside canvas');
    }
    const so = c.obj(`${p}.shineOffsets`, own(l, 'shineOffsets'));
    const shineOffsets = {left: [], right: []};
    for (const side of ['left', 'right']) {
        const list = so ? own(so, side) : undefined;
        const sp = `${p}.shineOffsets.${side}`;
        if (!so)
            continue;
        if (!Array.isArray(list) || list.length < 1 || list.length > 81) {
            c.err(sp, list === undefined ? 'missing' : 'bad list');
            continue;
        }
        list.forEach((o, i) => {
            const v = c.pair(`${sp}[${i}]`, o, -LIMITS.SHINE_MAX, LIMITS.SHINE_MAX);
            if (v)
                shineOffsets[side].push(v);
        });
    }

    const lid = validateLids(c, p, l);
    return {pupilSheet: pupil, pupilSize, pupilFrames, shine, shineOffsets, ...lid,
        _ok: Boolean(pupilSheet && lid._ok)};
}

// Eyelid sheet, frames, positions and blink programs (every eye style with lids).
function validateLids(c, p, l) {
    const lids = c.file(`${p}.lids`, own(l, 'lids'), 'png');
    const lidSize = c.pair(`${p}.lidSize`, own(l, 'lidSize'), 1, 64);
    const lf = c.obj(`${p}.lidFrames`, own(l, 'lidFrames'));
    const lidFrames = new Map();
    let maxLid = -1;
    if (lf) {
        const names = keysOf(lf, 64);
        if (names.length < 1)
            c.err(`${p}.lidFrames`, 'missing');
        for (const name of names) {
            const lp = `${p}.lidFrames.${pathKey(name)}`;
            if (!NAME_RE.test(name)) {
                c.err(lp, 'bad name');
                continue;
            }
            const f = c.int(lp, lf[name], 0, LIMITS.FRAMES_MAX - 1);
            if (f !== null) {
                lidFrames.set(name, f);
                maxLid = Math.max(maxLid, f);
            }
        }
    }
    let lidSheet = null;
    if (lids && lidSize && maxLid >= 0) {
        // Lid sheets carry no frame count/columns: one entry per frame, packed like build_sprites (≤ 4096 px rows).
        const count = maxLid + 1;
        const cols = Math.max(1, Math.min(count, Math.floor(LIMITS.SHEET_PX_MAX / lidSize[0])));
        lidSheet = c.sheet(`${p}.lids`, lids, lidSize[0], lidSize[1], count, cols);
    }
    const la = c.obj(`${p}.lidAt`, own(l, 'lidAt'));
    const lidAt = {left: null, right: null};
    for (const side of ['left', 'right'])
        lidAt[side] = la ? c.pair(`${p}.lidAt.${side}`, own(la, side), -LIMITS.POS_MAX, LIMITS.POS_MAX) : null;

    const b = c.obj(`${p}.blinks`, own(l, 'blinks'));
    const blinks = [];
    if (b) {
        const names = Object.keys(b);
        if (names.length < 1 || names.length > LIMITS.BLINKS_MAX)
            c.err(`${p}.blinks`, 'out of range');
        for (const name of names.slice(0, LIMITS.BLINKS_MAX)) {
            const bp = `${p}.blinks.${pathKey(name)}`;
            if (!NAME_RE.test(name)) {
                c.err(bp, 'bad name');
                continue;
            }
            const steps = b[name];
            if (!Array.isArray(steps) || steps.length < 1 || steps.length > LIMITS.BLINK_STEPS_MAX) {
                c.err(bp, 'bad step list');
                continue;
            }
            const out = [];
            steps.forEach((st, i) => {
                const sp = `${bp}[${i}]`;
                if (!isObj(st))
                    return c.err(sp, 'not an object');
                const step = {left: null, right: null, ms: c.int(`${sp}.ms`, own(st, 'ms'), LIMITS.MS_MIN, LIMITS.MS_MAX)};
                for (const side of ['left', 'right']) {
                    const v = own(st, side);
                    if (v === undefined)
                        continue;
                    if (typeof v !== 'string' || !lidFrames.has(v))
                        c.err(`${sp}.${side}`, 'unknown lid frame');
                    else
                        step[side] = lidFrames.get(v);
                }
                out.push(step);
                return null;
            });
            blinks.push({name, steps: out});
        }
    }
    return {lidSheet: lids, lidSize, lidFrames: new FrozenMap(lidFrames), lidAt, blinks, _ok: Boolean(lidSheet)};
}

// Walks follow chains: unknown targets, cycles and depth (> FOLLOW_DEPTH_MAX hops) are errors.
// "anchors": {"<name>": [[x, y] | null, ...one per frame]} -> null-proto object of frozen lists (D-085).
function validateAnchors(c, p, raw, sheet) {
    const o = c.obj(`${p}.anchors`, raw, false);
    if (!o || !sheet)
        return nullObj([]);
    const out = [];
    for (const name of keysOf(o, 16)) {
        const ap = `${p}.anchors.${pathKey(name)}`;
        if (!ANCHOR_NAMES.includes(name)) {
            c.err(ap, 'unknown anchor');
            continue;
        }
        const list = o[name];
        if (!Array.isArray(list) || list.length !== sheet.frameCount) {
            c.err(ap, 'bad list');
            continue;
        }
        const pts = list.map((v, i) => v === null ? null
            : c.pair(`${ap}[${i}]`, v, -LIMITS.POS_MAX, LIMITS.POS_MAX));
        out.push([name, pts]);
    }
    return nullObj(out);
}

// "anchorTilt": [-2..2, ...one per frame] or absent (= all 0).
function validateAnchorTilt(c, p, raw, sheet) {
    if (raw === undefined || !sheet)
        return null;
    if (!Array.isArray(raw) || raw.length !== sheet.frameCount)
        return c.err(`${p}.anchorTilt`, 'bad list');
    return raw.map((v, i) => c.int(`${p}.anchorTilt[${i}]`, v, -2, 2));
}

function checkFollow(c, layers) {
    const byId = new Map(layers.map(l => [l.id, l]));
    for (const l of layers) {
        if (l.follow === null)
            continue;
        if (!byId.has(l.follow)) {
            c.err(`layers.${l.id}.follow`, 'unknown layer');
            continue;
        }
        let cur = l;
        let depth = 0;
        const seen = new Set([l.id]);
        while (cur.follow !== null) {
            const next = byId.get(cur.follow);
            if (!next)
                break;
            if (seen.has(next.id)) {
                c.err(`layers.${l.id}.follow`, 'cycle');
                break;
            }
            seen.add(next.id);
            depth++;
            if (depth > LIMITS.FOLLOW_DEPTH_MAX) {
                c.err(`layers.${l.id}.follow`, 'too deep');
                break;
            }
            cur = next;
        }
    }
}

// "formatVersion": "1.1" (or legacy "format": 1) -> {major, minor}; unknown majors are rejected (D-061).
function validateFormat(c, m) {
    const fv = own(m, 'formatVersion');
    const legacy = own(m, 'format');
    let major = null;
    let minor = 0;
    if (fv !== undefined) {
        const match = typeof fv === 'string' ? FORMAT_RE.exec(fv) : null;
        if (!match)
            return c.err('formatVersion', 'bad version');
        major = Number(match[1]);
        minor = Number(match[2]);
        if (legacy !== undefined && legacy !== major)
            c.err('format', 'disagrees with formatVersion');
    } else if (legacy === undefined) {
        return c.err('formatVersion', 'missing');
    } else if (Number.isInteger(legacy)) {
        major = legacy;
    } else {
        return c.err('format', 'bad version');
    }
    if (major !== FORMAT_MAJOR)
        return c.err('formatVersion', 'unsupported major version');
    return {major, minor};
}

// "variants": {"layers": [...], "palettes": {"<name>": {"#rrggbb": "#rrggbb", ...}}} (D-062). Normalized to
// {layers, names, palettes: {name: [[fromRGB, toRGB], ...]}} with colours as 0xRRGGBB integers.
function validateVariants(c, raw, layerIds) {
    if (raw === undefined)
        return {layers: [], names: [], palettes: nullObj([])};
    if (!isObj(raw))
        return c.err('variants', 'not an object');
    const layersRaw = own(raw, 'layers');
    const layers = [];
    if (!Array.isArray(layersRaw) || layersRaw.length === 0 || layersRaw.length > LIMITS.LAYERS_MAX) {
        c.err('variants.layers', layersRaw === undefined ? 'missing' : 'bad list');
    } else {
        for (const id of layersRaw) {
            if (typeof id !== 'string' || !(VARIANT_LAYERS.includes(id) || PART_RE.test(id)) || !layerIds.has(id) ||
                layers.includes(id))
                c.err('variants.layers', 'bad layer');
            else
                layers.push(id);
        }
    }
    const palRaw = own(raw, 'palettes');
    if (!isObj(palRaw))
        return c.err('variants.palettes', palRaw === undefined ? 'missing' : 'not an object');
    const keys = Object.keys(palRaw);
    if (keys.length > LIMITS.VARIANTS_MAX)
        return c.err('variants.palettes', 'too many');
    const names = [];
    const palettes = Object.create(null);
    for (const name of keys) {
        if (!VARIANT_NAME_RE.test(name) || name === DEFAULT_VARIANT) {
            c.err('variants.palettes', 'bad name');
            continue;
        }
        const pal = palRaw[name];
        const p = `variants.palettes.${name}`;
        if (!isObj(pal)) {
            c.err(p, 'not an object');
            continue;
        }
        const pairs = Object.keys(pal);
        if (pairs.length === 0 || pairs.length > LIMITS.PALETTE_MAX) {
            c.err(p, pairs.length === 0 ? 'empty' : 'too many');
            continue;
        }
        const list = [];
        for (const from of pairs) {
            const to = pal[from];
            if (!COLOUR_RE.test(from) || typeof to !== 'string' || !COLOUR_RE.test(to)) {
                c.err(p, 'bad colour');
                break;
            }
            list.push(Object.freeze([parseInt(from.slice(1), 16), parseInt(to.slice(1), 16)]));
        }
        if (list.length === pairs.length) {
            names.push(name);
            palettes[name] = Object.freeze(list);
        }
    }
    return {layers, names, palettes};
}

// ------------------------------------------------------------------------------------------------ main

function validate(input) {
    const c = new Ctx();
    if (!isObj(input))
        return {c, skin: c.err('input', 'not an object')};
    const m = c.obj('manifest', own(input, 'manifest'));
    if (!m)
        return {c, skin: null};

    const formatVersion = validateFormat(c, m);
    if (own(m, 'style') !== 'pixel')
        c.err('style', 'unsupported');
    const nameRaw = own(m, 'name');
    const name = typeof nameRaw === 'string' && /^[A-Za-z0-9 _-]{1,64}$/.test(nameRaw) ? nameRaw : null;
    if (name === null)
        c.err('name', 'bad name');
    const cv = c.pair('canvas', own(m, 'canvas'), 1, LIMITS.CANVAS_MAX);
    const canvas = cv ? {w: cv[0], h: cv[1]} : null;
    const highlight = own(m, 'highlight');
    if (typeof highlight !== 'string' || !COLOUR_RE.test(highlight))
        c.err('highlight', highlight === undefined ? 'missing' : 'bad colour');

    // ---- layers: first pass (ids, sheets, generic fields)
    const rawLayers = own(m, 'layers');
    if (!Array.isArray(rawLayers))
        return {c, skin: c.err('layers', rawLayers === undefined ? 'missing' : 'not an array')};
    if (rawLayers.length > LIMITS.LAYERS_MAX)
        return {c, skin: c.err('layers', 'too many')};
    const layers = [];
    const raw = Object.create(null); // id -> raw layer object
    const sheetOf = Object.create(null); // id -> sheet geometry
    rawLayers.forEach((l, i) => {
        if (!isObj(l))
            return c.err(`layers[${i}]`, 'not an object');
        const id = own(l, 'id');
        if (typeof id !== 'string' || !(ID_RE.test(id) || PART_RE.test(id)))
            return c.err(`layers[${i}].id`, 'bad id');
        if (!KNOWN_LAYERS.has(id) && !PART_RE.test(id))
            return null; // unknown layers are ignored
        const p = `layers.${id}`;
        if (raw[id])
            return c.err(`${p}.id`, 'duplicate');
        raw[id] = l;
        const followRaw = own(l, 'follow');
        let follow = null;
        if (followRaw !== undefined && followRaw !== null) {
            if (typeof followRaw !== 'string' || !(ID_RE.test(followRaw) || PART_RE.test(followRaw)) || followRaw === id)
                c.err(`${p}.follow`, 'unknown layer');
            else
                follow = followRaw;
        }
        if (id === 'eyes') {
            if (own(l, 'type') !== 'eyes')
                c.err(`${p}.type`, 'unsupported');
            layers.push({id, sheet: null, at: [0, 0], follow, frames: nullObj([]), default: 0, carry: nullObj([]),
                lean: null, anchors: nullObj([]), anchorTilt: null});
            return null;
        }
        const src = c.file(`${p}.src`, own(l, 'src'), 'png');
        const sheet = c.sheetFields(p, l, src);
        sheetOf[id] = sheet;
        const atRaw = own(l, 'at');
        const at = atRaw === undefined ? [0, 0] : c.pair(`${p}.at`, atRaw, -LIMITS.POS_MAX, LIMITS.POS_MAX);
        if (at && canvas && sheet && (at[0] >= canvas.w || at[1] >= canvas.h || at[0] + sheet.frameW <= 0 ||
            at[1] + sheet.frameH <= 0))
            c.err(`${p}.at`, 'outside canvas');
        const frames = c.frames(`${p}.frames`, own(l, 'frames'), sheet);
        let def = 0;
        if (own(l, 'default') !== undefined) {
            def = c.frame(`${p}.default`, own(l, 'default'), sheet) ?? 0;
        } else {
            const first = Object.values(frames)[0];
            def = first ? first[0] : 0;
        }
        let lean = null;
        if (id === 'armL' || id === 'armR') {
            const lr = own(l, 'lean');
            if (lr === undefined)
                c.err(`${p}.lean`, 'missing');
            else if (sheet)
                lean = validateCarry(c, `${p}.lean`, lr, sheet.frameCount, false);
        }
        layers.push({id, sheet: src, at: at ?? [0, 0], follow, frames, default: def, carry: nullObj([]), lean,
            anchors: validateAnchors(c, p, own(l, 'anchors'), sheet),
            anchorTilt: validateAnchorTilt(c, p, own(l, 'anchorTilt'), sheet)});
        return null;
    });
    for (const id of REQUIRED_LAYERS) {
        if (!raw[id])
            c.err(`layers.${id}`, 'missing');
    }
    const needs = validateNeeds(c, own(m, 'needs'));
    const hasArms = Boolean(raw.armL || raw.armR);
    if (hasArms) {
        for (const arm of ['armL', 'armR']) {
            if (!raw[arm])
                c.err(`layers.${arm}`, 'missing');
        }
    } else if (!needs.includes('arms-none')) {
        c.err('layers.armL', 'missing');
    }
    if (!raw.eyes && !needs.includes('eyes-none'))
        c.err('layers.eyes', 'missing');
    if (c.failed)
        return {c, skin: null};

    const ids = new Set(layers.map(l => l.id));
    const L = Object.create(null);
    for (const l of layers)
        L[l.id] = l;
    checkFollow(c, layers);

    // ---- carry (needs every layer's frame count and follow)
    for (const l of layers) {
        if (l.id === 'eyes')
            continue;
        const cr = c.obj(`layers.${l.id}.carry`, own(raw[l.id], 'carry'), false);
        if (!cr || !sheetOf[l.id])
            continue;
        const out = [];
        for (const child of keysOf(cr, 64)) {
            if (!ids.has(child))
                continue; // carry for an unknown/ignored layer
            const cp = `layers.${l.id}.carry.${child}`;
            if (L[child].follow !== l.id) {
                c.err(cp, 'not a follower');
                continue;
            }
            const list = validateCarry(c, cp, cr[child], sheetOf[l.id].frameCount, child === 'eyes');
            if (list)
                out.push([child, list]);
        }
        l.carry = nullObj(out);
    }
    const eyesParent = L.eyes ? L.eyes.follow : null;
    if (eyesParent && L[eyesParent] && !L[eyesParent].carry.eyes)
        c.err(`layers.${eyesParent}.carry.eyes`, 'missing');

    // ---- head
    const headSheet = sheetOf.head;
    const hf = L.head.frames;
    const gaze = {};
    for (const [row, anim] of [['level', 'tilt'], ['up', 'tiltUp'], ['down', 'tiltDown']]) {
        if (!hf[anim])
            c.err(`layers.head.frames.${anim}`, 'missing');
        else if (hf[anim].length !== GAZE_COLUMNS)
            c.err(`layers.head.frames.${anim}`, 'wrong length');
        else
            gaze[row] = hf[anim];
    }
    for (const anim of ['sleep', 'surprised']) {
        if (!hf[anim])
            c.err(`layers.head.frames.${anim}`, 'missing');
    }

    // ---- torso, gills
    for (const anim of ['idle', 'sleep']) {
        if (!L.torso.frames[anim])
            c.err(`layers.torso.frames.${anim}`, 'missing');
    }
    if (L.gills) {
        for (const anim of ['calm', 'busy']) {
            if (!L.gills.frames[anim])
                c.err(`layers.gills.frames.${anim}`, 'missing');
        }
    }
    // parts: follow a layer; `idle` loops with breathing, optional `busy` (typing, like the gills) and `sleep`
    for (const l of layers) {
        if (!PART_RE.test(l.id))
            continue;
        if (l.follow === null)
            c.err(`layers.${l.id}.follow`, 'missing');
        if (!l.frames.idle)
            c.err(`layers.${l.id}.frames.idle`, 'missing');
    }

    // ---- arms: rest, must follow a root layer (the lean root)
    let leanRoot = null;
    for (const arm of hasArms ? ['armL', 'armR'] : []) {
        if (!L[arm].frames.rest)
            c.err(`layers.${arm}.frames.rest`, 'missing');
        const parent = L[arm].follow;
        if (parent === null || !L[parent] || L[parent].follow !== null)
            c.err(`layers.${arm}.follow`, 'not a root layer');
        else if (leanRoot !== null && leanRoot !== parent)
            c.err(`layers.${arm}.follow`, 'mismatch');
        else
            leanRoot = parent;
    }

    // ---- keyboard
    const kbSheet = sheetOf.keyboard;
    c.file('layers.keyboard.keys', own(raw.keyboard, 'keys'), 'json');
    const keyList = validateKeys(c, own(input, 'keys'), kbSheet);

    // ---- reach / owner
    const reach = {armL: new Map(), armR: new Map()};
    for (const arm of hasArms ? ['armL', 'armR'] : []) {
        const r = c.obj(`layers.${arm}.reach`, own(raw[arm], 'reach'));
        if (!r)
            continue;
        const names = Object.keys(r);
        if (names.length > LIMITS.KEYS_MAX) {
            c.err(`layers.${arm}.reach`, 'too many');
            continue;
        }
        for (const k of names) {
            const rp = `layers.${arm}.reach.${pathKey(k)}`;
            if (!CODE_RE.test(k) || Number(k) > LIMITS.CODE_MAX) {
                c.err(rp, 'bad key code');
                continue;
            }
            const fp = c.framePair(rp, r[k], sheetOf[arm]);
            if (fp)
                reach[arm].set(Number(k), fp);
        }
    }
    const owner = new Map();
    const keyMap = new Map();
    if (keyList) {
        for (const k of keyList) {
            keyMap.set(k.code, {rect: k.rect, zone: k.zone});
            const inL = reach.armL.has(k.code);
            const inR = reach.armR.has(k.code);
            if (!hasArms)
                continue; // no arms: the keys only light up and the body bounces (CHARACTERS.md §2)
            if (inL && inR)
                c.err(`layers.armR.reach.${k.code}`, 'owned twice');
            else if (!inL && !inR)
                c.err(`keys.${k.code}`, 'not owned');
            else
                owner.set(k.code, inL ? 'armL' : 'armR');
        }
        for (const arm of ['armL', 'armR']) {
            for (const code of reach[arm].keys()) {
                if (!keyMap.has(code))
                    c.err(`layers.${arm}.reach.${code}`, 'not on keyboard');
            }
        }
    }

    // reachMouseMode (armL): covers armL's reach keys, optionally more (D-044)
    const reachMouseMode = new Map();
    const rmm = hasArms ? c.obj('layers.armL.reachMouseMode', own(raw.armL, 'reachMouseMode')) : null;
    if (rmm) {
        for (const k of keysOf(rmm, LIMITS.KEYS_MAX)) {
            const rp = `layers.armL.reachMouseMode.${pathKey(k)}`;
            if (!CODE_RE.test(k) || Number(k) > LIMITS.CODE_MAX) {
                c.err(rp, 'bad key code');
                continue;
            }
            const fp = c.framePair(rp, rmm[k], sheetOf.armL);
            if (fp)
                reachMouseMode.set(Number(k), fp);
        }
        for (const code of reach.armL.keys()) {
            if (!reachMouseMode.has(code))
                c.err(`layers.armL.reachMouseMode.${code}`, 'not covered');
        }
        // may also cover armR's keys: armL types them while armR holds the mouse (D-044)
        for (const code of reachMouseMode.keys()) {
            if (keyList && !keyMap.has(code))
                c.err(`layers.armL.reachMouseMode.${code}`, 'not on keyboard');
        }
    }

    // ---- mouse: range, buttons, highlights; armR.mouseReach covers range
    const mouseSheet = sheetOf.mouse;
    const rg = own(raw.mouse, 'range');
    let range = null;
    if (!Array.isArray(rg) || rg.length !== 2) {
        c.err('layers.mouse.range', rg === undefined ? 'missing' : 'not a pair');
    } else {
        const x = c.pair('layers.mouse.range[0]', rg[0], -LIMITS.RANGE_MAX, LIMITS.RANGE_MAX);
        const y = c.pair('layers.mouse.range[1]', rg[1], -LIMITS.RANGE_MAX, LIMITS.RANGE_MAX);
        if (x && y) {
            if (x[0] > 0 || x[1] < 0 || y[0] > 0 || y[1] < 0)
                c.err('layers.mouse.range', 'out of range');
            else
                range = [x, y];
        }
    }
    const buttons = Object.create(null);
    const bt = c.obj('layers.mouse.buttons', own(raw.mouse, 'buttons'), false);
    if (bt) {
        for (const b of ['left', 'right', 'middle']) {
            const rect = own(bt, b);
            if (rect === undefined)
                continue;
            const bp = `layers.mouse.buttons.${b}`;
            if (!Array.isArray(rect) || rect.length !== 4) {
                c.err(bp, 'not a rect');
                continue;
            }
            const v = rect.map((n, j) => c.int(`${bp}[${j}]`, n, j < 2 ? 0 : 1, LIMITS.SHEET_PX_MAX));
            if (v.some(n => n === null))
                continue;
            if (mouseSheet && (v[0] + v[2] > mouseSheet.frameW || v[1] + v[3] > mouseSheet.frameH))
                c.err(bp, 'outside frame');
            else
                buttons[b] = v;
        }
    }
    let highlights = null;
    const hl = c.obj('layers.mouse.highlights', own(raw.mouse, 'highlights'));
    if (hl) {
        const hp = 'layers.mouse.highlights';
        const src = c.file(`${hp}.src`, own(hl, 'src'), 'png');
        const sheet = c.sheetFields(hp, hl, src);
        if (sheet && mouseSheet && (sheet.frameW !== mouseSheet.frameW || sheet.frameH !== mouseSheet.frameH))
            c.err(`${hp}.frameSize`, 'mismatch');
        const fr = c.obj(`${hp}.frames`, own(hl, 'frames'));
        if (fr) {
            const h = {sheet: src, left: null, right: null, middle: null, wheel: null};
            for (const b of ['left', 'right', 'middle'])
                h[b] = c.frame(`${hp}.frames.${b}`, own(fr, b), sheet);
            const w = own(fr, 'wheel');
            if (!Array.isArray(w) || w.length !== 3) {
                c.err(`${hp}.frames.wheel`, w === undefined ? 'missing' : 'wrong length');
            } else {
                const wf = w.map((f, i) => c.frame(`${hp}.frames.wheel[${i}]`, f, sheet));
                if (wf.every(f => f !== null))
                    h.wheel = wf;
            }
            highlights = h;
        }
    }
    const mouseReach = new Map();
    const mr = hasArms ? c.obj('layers.armR.mouseReach', own(raw.armR, 'mouseReach')) : null;
    if (mr) {
        for (const k of keysOf(mr, 1024)) {
            const rp = `layers.armR.mouseReach.${pathKey(k)}`;
            if (!OFFSET_KEY_RE.test(k)) {
                c.err(rp, 'bad offset');
                continue;
            }
            const fp = c.framePair(rp, mr[k], sheetOf.armR);
            if (fp) {
                const [dx, dy] = k.split(',').map(Number);
                mouseReach.set(`${dx + 0},${dy + 0}`, fp);
            }
        }
        if (range) {
            for (let dy = range[1][0]; dy <= range[1][1]; dy++) {
                for (let dx = range[0][0]; dx <= range[0][1]; dx++) {
                    if (!mouseReach.has(`${dx},${dy}`))
                        c.err(`layers.armR.mouseReach.${dx},${dy}`, 'not covered');
                }
            }
        }
    }

    // ---- eyes
    const eyes = raw.eyes ? validateEyes(c, 'layers.eyes', raw.eyes, canvas, needs) : null;

    // ---- letters + font, effects
    const lettersRaw = own(m, 'letters');
    const letters = validateLetters(c, lettersRaw, canvas);
    if (letters)
        c.file('letters.glyphs', own(lettersRaw, 'glyphs'), 'json');
    const font = letters ? validateFont(c, lettersRaw, own(input, 'glyphs')) : null;
    const effects = validateEffects(c, own(m, 'effects'), ids, canvas);
    const variants = validateVariants(c, own(m, 'variants'), ids);
    const rigRaw = own(m, 'rig');
    const rig = rigRaw === undefined ? null : typeof rigRaw === 'string' && RIG_RE.test(rigRaw) ? rigRaw
        : c.err('rig', 'bad id');
    const blockedRaw = own(m, 'blockedSlots');
    let blockedSlots = [];
    if (blockedRaw !== undefined) {
        if (!Array.isArray(blockedRaw) || blockedRaw.length > WEARABLE_SLOTS.length ||
            !blockedRaw.every(s => WEARABLE_SLOTS.includes(s)))
            c.err('blockedSlots', 'bad list');
        else
            blockedSlots = [...new Set(blockedRaw)];
    }

    if (c.failed || !keyList || !font || (eyes && !eyes._ok) || !highlights || !range || !canvas ||
        (hasArms && !leanRoot))
        return {c, skin: c.failed ? null : c.err('manifest', 'invalid')};

    // ---- assemble
    if (eyes)
        delete eyes._ok;
    const headCarryEyes = L[eyesParent]?.carry.eyes ?? [];
    const sheets = nullObj([...c.sheets.entries()]);
    const skin = {
        name,
        formatVersion,
        canvas,
        highlight: highlight.toLowerCase(),
        sheets,
        layers,
        leanRoot,
        keyboard: {layer: 'keyboard', keys: new FrozenMap(keyMap), zoneRep: zoneRepresentatives(keyList)},
        mouse: {layer: 'mouse', range, buttons, highlights},
        arms: hasArms ? {
            armL: {reach: new FrozenMap(reach.armL), reachMouseMode: new FrozenMap(reachMouseMode),
                rest: L.armL.frames.rest[0], lean: L.armL.lean},
            armR: {reach: new FrozenMap(reach.armR), mouseReach: new FrozenMap(mouseReach),
                rest: L.armR.frames.rest[0], lean: L.armR.lean},
        } : null,
        owner: new FrozenMap(owner),
        head: {
            gaze,
            sleep: hf.sleep[0],
            surprised: hf.surprised[0],
            default: L.head.default,
            carryEyes: headCarryEyes,
        },
        eyes,
        font,
        letters,
        effects,
        variants,
        rig,
        blockedSlots,
        needs,
    };
    void headSheet;
    return {c, skin: deepFreeze(skin)};
}

export function validateSkin(input) {
    try {
        const {c, skin} = validate(input);
        if (skin && !c.failed)
            return Object.freeze({ok: true, skin});
        const errors = c.errors.length > 0 ? c.errors : ['manifest: invalid'];
        return Object.freeze({ok: false, errors: Object.freeze(errors.slice(0, MAX_ERRORS))});
    } catch {
        return Object.freeze({ok: false, errors: Object.freeze(['manifest: invalid'])});
    }
}
