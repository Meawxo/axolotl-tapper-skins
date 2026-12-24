// Keyboard types (D-049): a skin's base layers draw the full (100 %) keyboard; `manifest.keyboards.<type>.layers`
// holds per-layer overrides for smaller boards (TKL, compact): keyboard/desk sheet, key map, positions, arm tables.
// Pure module, no GNOME dependencies.
//
// applyKeyboard(manifest, type) -> {manifest, type}
//   A new manifest object with the type's overrides applied to the base layers, or the manifest itself (type 'full')
//   for 'full', an unknown type, or a skin without that type. Only whitelisted fields of whitelisted layers are
//   copied; everything copied is validated afterwards by validateSkin() like any manifest field (file names, sizes,
//   frame indices), so an override can't do anything a base manifest can't.
// keyboardTypes(manifest) -> ['full', ...]   the types a skin offers (prefs)

export const DEFAULT_KEYBOARD = 'full';
export const KEYBOARD_TYPE_RE = /^[a-z][a-z0-9]{0,15}$/;
const MAX_TYPES = 8;

const OVERRIDES = Object.freeze({
    keyboard: Object.freeze(['src', 'keys', 'at', 'frameSize', 'frameCount', 'columns']),
    desk: Object.freeze(['src', 'at', 'frameSize', 'frameCount', 'columns']),
    mouse: Object.freeze(['at']),
    // each type has its own arm frames in the base sheets: the keys sit elsewhere relative to the body (centred group)
    armL: Object.freeze(['reach', 'reachMouseMode']),
    armR: Object.freeze(['reach', 'mouseReach']),
});

function own(obj, key) {
    return obj !== null && typeof obj === 'object' && Object.prototype.hasOwnProperty.call(obj, key)
        ? obj[key] : undefined;
}

function isObj(v) {
    return v !== null && typeof v === 'object' && !Array.isArray(v);
}

function typesOf(manifest) {
    const kbs = own(manifest, 'keyboards');
    if (!isObj(kbs))
        return [];
    return Object.keys(kbs).filter(k => KEYBOARD_TYPE_RE.test(k) && k !== DEFAULT_KEYBOARD && isObj(kbs[k]))
        .slice(0, MAX_TYPES);
}

export function keyboardTypes(manifest) {
    return [DEFAULT_KEYBOARD, ...typesOf(manifest)];
}

export function applyKeyboard(manifest, type) {
    if (typeof type !== 'string' || type === DEFAULT_KEYBOARD || !typesOf(manifest).includes(type))
        return {manifest, type: DEFAULT_KEYBOARD};
    const patch = own(own(manifest.keyboards, type), 'layers');
    const layers = own(manifest, 'layers');
    if (!isObj(patch) || !Array.isArray(layers))
        return {manifest, type: DEFAULT_KEYBOARD};
    const out = Object.assign(Object.create(null), manifest);
    out.layers = layers.map(l => {
        const id = own(l, 'id');
        const fields = typeof id === 'string' && Object.prototype.hasOwnProperty.call(OVERRIDES, id)
            ? OVERRIDES[id] : null;
        const p = fields ? own(patch, id) : undefined;
        if (!isObj(p) || !isObj(l))
            return l;
        const copy = Object.assign(Object.create(null), l);
        for (const f of fields) {
            const v = own(p, f);
            if (v !== undefined)
                copy[f] = v;
        }
        return copy;
    });
    return {manifest: out, type};
}
