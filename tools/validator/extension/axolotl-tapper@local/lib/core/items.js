// Clothing items (M11 P1, D-085; docs/SKIN_STANDARD.md §2–§5, docs/plans/CUSTOMIZATION.md §3–§4). Pure module: no
// GNOME imports, never throws on bad input, never logs.
//
// validateItem(json)           -> {ok: true, item} | {ok: false, errors}: a wearable's item.json, normalized.
//                                 Only `kind: "wearable"` is supported so far (props / effects / letters: later).
// parseOutfit(value)           -> {slot: {id, version}}: the `outfit` setting (JSON string or object); unknown slots
//                                 and malformed ids are dropped.
// outfitString(outfit)         -> the setting's JSON string for {slot: "id@version" | {id, version} | null}.
// parseOutfitSlots(value)      -> the `outfit-slots` setting (D-079): always 5 entries, each null or
//                                 {name, skin, colour, outfit: {slot: "id@version"}}; anything malformed -> null.
// outfitSlotsString(slots)     -> the setting's JSON string (entries normalized the same way).
// itemSheets(item, skin)       -> Map src -> sheet geometry (anchored: one row of frames; fitted: the dressed layer's)
// unavailable(item, skin)      -> null if the skin can wear it, else 'blocked' | 'no anchor' | 'no rig'
// bake(skin, rgba, worn)       -> {skin, sheets}: the worn items drawn into the body layers' sheets (§4 of the plan).
//                                 rgba: {get(src)} -> {pixels: Uint8Array, width, height, rowstride} for (at least) the
//                                 dressed layers; worn: [{item, sheets: Map src -> rgba}]. Returns a new skin (frame
//                                 sizes and `at` of grown layers changed) and a Map of the replaced sheets only.
import {LIMITS, ANCHOR_NAMES, WEARABLE_SLOTS, RIG_RE, VARIANT_NAME_RE, deepFreeze} from './manifest.js';

export const ITEM_FORMAT_MAJOR = 1;
export const ITEM_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const VERSION_RE = /^(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})\.(0|[1-9][0-9]{0,3})$/;
export const LICENCES = Object.freeze(['CC-BY-SA-4.0', 'CC-BY-4.0', 'CC0-1.0']);
export const SPRITE_MAX = 48;          // anchored sprite frame, each side
export const PIVOT_MAX = 64;
const MAX_ERRORS = 20;
const FILE_RE = /^[A-Za-z0-9_-]+\.png$/;
const TAG_RE = /^[a-z0-9][a-z0-9-]{0,23}$/;
const TILTS = ['-2', '-1', '0', '1', '2'];
const OVERLAY_LAYERS = ['head', 'torso', 'armL', 'armR', 'gills'];

// Slot -> the folders under items/ that hold it (CUSTOMIZATION §5); slot -> layers its fitted overlays may dress.
export const SLOT_FOLDERS = Object.freeze({hat: ['hats'], glasses: ['glasses'], top: ['tshirts', 'shirts', 'jackets'],
    neck: ['scarves'], gloves: ['gloves'], other: ['other']});
const SLOT_LAYERS = {hat: ['head'], glasses: ['head'], top: ['torso', 'armL', 'armR'], neck: ['torso'],
    gloves: ['armL', 'armR'], other: OVERLAY_LAYERS};
// Draw order inside one body layer, bottom -> top (SKIN_STANDARD §5).
export const SLOT_ORDER = Object.freeze(['glasses', 'hat', 'top', 'neck', 'gloves', 'other']);

const own = (o, k) => Object.prototype.hasOwnProperty.call(o, k) ? o[k] : undefined;
const isObj = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const isInt = (v, min, max) => Number.isInteger(v) && v >= min && v <= max;
const pairOf = (v, min, max) => Array.isArray(v) && v.length === 2 && isInt(v[0], min, max) && isInt(v[1], min, max)
    ? [v[0], v[1]] : null;

export function validateItem(json) {
    const errors = [];
    const err = (path, what) => {
        if (errors.length < MAX_ERRORS)
            errors.push(`${path}: ${what}`);
        return null;
    };
    try {
        if (!isObj(json))
            return {ok: false, errors: ['item: not an object']};
        const fv = own(json, 'formatVersion');
        const m = typeof fv === 'string' ? /^([0-9]{1,3})\.([0-9]{1,3})$/.exec(fv) : null;
        if (!m)
            err('formatVersion', fv === undefined ? 'missing' : 'bad version');
        else if (Number(m[1]) !== ITEM_FORMAT_MAJOR)
            err('formatVersion', 'unsupported major version');
        if (own(json, 'kind') !== 'wearable')
            err('kind', 'unsupported');
        const slot = own(json, 'slot');
        if (!WEARABLE_SLOTS.includes(slot))
            err('slot', 'unknown slot');
        const id = own(json, 'id');
        if (typeof id !== 'string' || !ITEM_ID_RE.test(id))
            err('id', 'bad id');
        const name = own(json, 'name');
        if (typeof name !== 'string' || name.length < 1 || name.length > 64 || /\p{Cc}/u.test(name))
            err('name', 'bad name');
        const version = own(json, 'version');
        if (typeof version !== 'string' || !VERSION_RE.test(version))
            err('version', 'bad version');
        const author = own(json, 'author');
        if (typeof author !== 'string' || !/^[A-Za-z0-9-]{1,39}$/.test(author))
            err('author', 'bad author');
        if (!LICENCES.includes(own(json, 'licence')))
            err('licence', 'unsupported licence');
        const tags = own(json, 'tags') ?? [];
        if (!Array.isArray(tags) || tags.length > 10 || !tags.every(t => typeof t === 'string' && TAG_RE.test(t)))
            err('tags', 'bad list');
        const recolour = own(json, 'recolour') ?? true;
        if (typeof recolour !== 'boolean')
            err('recolour', 'not a boolean');

        const item = {id, name, version, slot, author, tags: Array.isArray(tags) ? [...tags] : [], recolour};
        const anchored = own(json, 'anchor') !== undefined;
        const fitted = own(json, 'fits') !== undefined;
        if (anchored === fitted) {
            err('item', anchored ? 'both anchor and fits' : 'needs anchor or fits');
        } else if (anchored) {
            item.anchor = own(json, 'anchor');
            if (!ANCHOR_NAMES.includes(item.anchor))
                err('anchor', 'unknown anchor');
            item.pivot = pairOf(own(json, 'pivot'), -PIVOT_MAX, PIVOT_MAX) ?? err('pivot', 'bad pair');
            item.src = typeof own(json, 'src') === 'string' && FILE_RE.test(json.src) ? json.src
                : err('src', 'bad file name');
            item.frameSize = pairOf(own(json, 'frameSize'), 1, SPRITE_MAX) ?? err('frameSize', 'bad size');
            const fr = own(json, 'frames') ?? {0: 0};
            item.frames = [0, 0, 0, 0, 0];  // index tilt + 2 -> sprite frame
            if (!isObj(fr) || !Object.keys(fr).every(k => TILTS.includes(k)) ||
                !Object.values(fr).every(v => isInt(v, 0, 15))) {
                err('frames', 'bad map');
            } else {
                const base = own(fr, '0') ?? 0;
                item.frames = TILTS.map(k => own(fr, k) ?? base);
            }
            item.frameCount = Math.max(...item.frames) + 1;
        } else {
            const fits = own(json, 'fits');
            if (!Array.isArray(fits) || fits.length < 1 || fits.length > 8 ||
                !fits.every(r => typeof r === 'string' && RIG_RE.test(r)))
                err('fits', 'bad list');
            item.fits = Array.isArray(fits) ? [...fits] : [];
            const ov = own(json, 'overlays');
            item.overlays = [];
            if (!Array.isArray(ov) || ov.length < 1 || ov.length > 8) {
                err('overlays', 'bad list');
            } else {
                const seen = new Set();
                ov.forEach((o, i) => {
                    const p = `overlays[${i}]`;
                    if (!isObj(o))
                        return err(p, 'not an object');
                    const on = own(o, 'on');
                    const src = own(o, 'src');
                    const z = own(o, 'z') ?? 'above';
                    if (!OVERLAY_LAYERS.includes(on) || (WEARABLE_SLOTS.includes(slot) &&
                        !SLOT_LAYERS[slot].includes(on)))
                        return err(`${p}.on`, 'bad layer');
                    if (typeof src !== 'string' || !FILE_RE.test(src))
                        return err(`${p}.src`, 'bad file name');
                    if (z !== 'above' && z !== 'behind')
                        return err(`${p}.z`, 'bad value');
                    if (seen.has(src))
                        return err(`${p}.src`, 'duplicate');
                    seen.add(src);
                    item.overlays.push({on, src, z});
                    return null;
                });
            }
        }
        if (errors.length > 0)
            return {ok: false, errors};
        return {ok: true, item: deepFreeze(item)};
    } catch {
        return {ok: false, errors: ['item: invalid']};
    }
}

export function parseOutfit(value) {
    let o = value;
    if (typeof value === 'string') {
        try {
            o = JSON.parse(value);
        } catch {
            return {};
        }
    }
    const out = {};
    if (!isObj(o))
        return out;
    for (const slot of WEARABLE_SLOTS) {
        const v = own(o, slot);
        const at = typeof v === 'string' ? v.indexOf('@') : -1;
        if (at < 0)
            continue;
        const id = v.slice(0, at), version = v.slice(at + 1);
        if (ITEM_ID_RE.test(id) && VERSION_RE.test(version))
            out[slot] = {id, version};
    }
    return out;
}

export function outfitString(outfit) {
    const out = {};
    for (const slot of WEARABLE_SLOTS) {
        const v = outfit?.[slot];
        if (typeof v === 'string')
            out[slot] = v;
        else if (v?.id && v?.version)
            out[slot] = `${v.id}@${v.version}`;
    }
    return JSON.stringify(out);
}

export const OUTFIT_SLOT_COUNT = 5;
export const OUTFIT_NAME_MAX = 24;

function outfitSlot(v) {
    if (!isObj(v))
        return null;
    const name = own(v, 'name'), skin = own(v, 'skin'), colour = own(v, 'colour');
    if (typeof name !== 'string' || name.trim().length < 1 || [...name].length > OUTFIT_NAME_MAX ||
        /\p{Cc}/u.test(name) || typeof skin !== 'string' || !ITEM_ID_RE.test(skin) ||
        typeof colour !== 'string' || !VARIANT_NAME_RE.test(colour))
        return null;
    const outfit = JSON.parse(outfitString(parseOutfit(own(v, 'outfit'))));
    return {name: name.trim(), skin, colour, outfit};
}

export function parseOutfitSlots(value) {
    let a = value;
    if (typeof value === 'string') {
        try {
            a = JSON.parse(value);
        } catch {
            a = null;
        }
    }
    return Array.from({length: OUTFIT_SLOT_COUNT}, (_, i) => Array.isArray(a) ? outfitSlot(a[i]) : null);
}

export function outfitSlotsString(slots) {
    return JSON.stringify(parseOutfitSlots(slots));
}

function anchorLayer(skin, anchor) {
    return skin.layers.find(l => l.anchors?.[anchor]) ?? null;
}

export function unavailable(item, skin) {
    if (skin.blockedSlots?.includes(item.slot))
        return 'blocked';
    if (item.anchor)
        return anchorLayer(skin, item.anchor) ? null : 'no anchor';
    if (!skin.rig || !item.fits.includes(skin.rig))
        return 'no rig';
    return item.overlays.every(o => skin.layers.some(l => l.id === o.on && l.sheet)) ? null : 'no rig';
}

export function itemSheets(item, skin) {
    const out = new Map();
    if (item.anchor) {
        const [w, h] = item.frameSize;
        out.set(item.src, {frameW: w, frameH: h, frameCount: item.frameCount, columns: item.frameCount,
            width: w * item.frameCount, height: h});
    } else {
        for (const o of item.overlays) {
            const l = skin.layers.find(x => x.id === o.on);
            const g = l && skin.sheets[l.sheet];
            if (g)
                out.set(o.src, {...g});
        }
    }
    return out;
}

// Straight-alpha "over" of src pixel (si) onto dst pixel (di).
function over(dst, di, src, si) {
    const sa = src[si + 3];
    if (sa === 0)
        return;
    if (sa === 255) {
        dst[di] = src[si];
        dst[di + 1] = src[si + 1];
        dst[di + 2] = src[si + 2];
        dst[di + 3] = 255;
        return;
    }
    const da = dst[di + 3] * (255 - sa) / 255;
    const a = sa + da;
    for (let k = 0; k < 3; k++)
        dst[di + k] = Math.round((src[si + k] * sa + dst[di + k] * da) / a);
    dst[di + 3] = Math.round(a);
}

// Draws frame `f` of `sheet` (rgba + geometry) at (x, y) inside frame `cell` of `out`, clipped to the cell.
// copy: the cell is still empty there, so rows are copied instead of blended (the arms are ~1 Mpx each).
function blitFrame(out, cell, sheet, geo, f, x, y, copy = false) {
    const sx0 = (f % geo.columns) * geo.frameW, sy0 = Math.floor(f / geo.columns) * geo.frameH;
    const i0 = Math.max(0, -x), i1 = Math.min(geo.frameW, cell.w - x);
    if (i1 <= i0)
        return;
    const src = sheet.pixels, dst = out.pixels;
    for (let j = Math.max(0, -y); j < geo.frameH && y + j < cell.h; j++) {
        const si = (sy0 + j) * sheet.rowstride + (sx0 + i0) * 4;
        const di = (cell.y + y + j) * out.rowstride + (cell.x + x + i0) * 4;
        if (copy) {
            dst.set(src.subarray(si, si + (i1 - i0) * 4), di);
            continue;
        }
        for (let k = 0; k < (i1 - i0) * 4; k += 4) {
            if (src[si + k + 3] !== 0)
                over(dst, di + k, src, si + k);
        }
    }
}

export function bake(skin, rgba, worn) {
    const order = w => SLOT_ORDER.indexOf(w.item.slot);
    const list = worn.filter(w => unavailable(w.item, skin) === null).sort((a, b) => order(a) - order(b));
    const sheets = new Map();
    const geos = {...skin.sheets};
    const layers = skin.layers.map(l => {
        // per layer: [{kind: 'fit', z, sheet, geo} | {kind: 'anchor', sheet, geo, item}]
        const parts = [];
        for (const {item, sheets: s} of list) {
            if (item.anchor) {
                if (anchorLayer(skin, item.anchor) === l)
                    parts.push({kind: 'anchor', item, sheet: s.get(item.src), geo: itemSheets(item, skin).get(item.src)});
            } else {
                for (const o of item.overlays) {
                    if (o.on === l.id)
                        parts.push({kind: 'fit', z: o.z, sheet: s.get(o.src), geo: skin.sheets[l.sheet]});
                }
            }
        }
        const base = rgba.get(l.sheet);
        const g = skin.sheets[l.sheet];
        if (parts.length === 0 || !base || !g || parts.some(p => !p.sheet || !p.geo))
            return l;

        // grow the frame so no anchored sprite is clipped (CUSTOMIZATION §4)
        let x0 = 0, y0 = 0, x1 = g.frameW, y1 = g.frameH;
        const place = (p, f) => {
            const pt = l.anchors[p.item.anchor][f];
            if (!pt)
                return null;
            const tilt = l.anchorTilt?.[f] ?? 0;
            return {x: pt[0] - p.item.pivot[0], y: pt[1] - p.item.pivot[1], frame: p.item.frames[tilt + 2]};
        };
        for (const p of parts) {
            if (p.kind !== 'anchor')
                continue;
            for (let f = 0; f < g.frameCount; f++) {
                const at = place(p, f);
                if (!at)
                    continue;
                x0 = Math.min(x0, at.x);
                y0 = Math.min(y0, at.y);
                x1 = Math.max(x1, at.x + p.geo.frameW);
                y1 = Math.max(y1, at.y + p.geo.frameH);
            }
        }
        const fw = x1 - x0, fh = y1 - y0, ox = -x0, oy = -y0;
        const columns = Math.max(1, Math.min(g.frameCount, Math.floor(LIMITS.SHEET_PX_MAX / fw)));
        const width = Math.min(g.frameCount, columns) * fw, height = Math.ceil(g.frameCount / columns) * fh;
        if (width > LIMITS.SHEET_PX_MAX || height > LIMITS.SHEET_PX_MAX)
            return l;  // can't grow this far: leave the layer undressed
        const out = {pixels: new Uint8Array(width * height * 4), width, height, rowstride: width * 4};
        const hasBehind = parts.some(p => p.kind === 'fit' && p.z === 'behind');
        for (let f = 0; f < g.frameCount; f++) {
            const cell = {x: (f % columns) * fw, y: Math.floor(f / columns) * fh, w: fw, h: fh};
            for (const p of parts) {
                if (p.kind === 'fit' && p.z === 'behind')
                    blitFrame(out, cell, p.sheet, p.geo, f, ox, oy);
            }
            blitFrame(out, cell, base, g, f, ox, oy, !hasBehind);
            for (const p of parts) {
                if (p.kind === 'fit' && p.z === 'above') {
                    blitFrame(out, cell, p.sheet, p.geo, f, ox, oy);
                } else if (p.kind === 'anchor') {
                    const at = place(p, f);
                    if (at)
                        blitFrame(out, cell, p.sheet, p.geo, at.frame, ox + at.x, oy + at.y);
                }
            }
        }
        sheets.set(l.sheet, out);
        geos[l.sheet] = {frameW: fw, frameH: fh, frameCount: g.frameCount, columns, width, height};
        if (ox === 0 && oy === 0)
            return l;
        const anchors = Object.create(null);
        for (const [k, pts] of Object.entries(l.anchors))
            anchors[k] = pts.map(pt => pt && [pt[0] + ox, pt[1] + oy]);
        return {...l, at: [l.at[0] - ox, l.at[1] - oy], anchors};
    });
    if (sheets.size === 0)
        return {skin, sheets};
    const sheetsObj = Object.create(null);
    Object.assign(sheetsObj, geos);
    return {skin: deepFreeze({...skin, sheets: sheetsObj, layers}), sheets};
}
