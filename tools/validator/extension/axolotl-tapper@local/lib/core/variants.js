// Colour variants (D-062). Pure module (no GNOME dependencies).
//
// A skin's `variants` (validated by manifest.js) lists the layers a palette may recolour and named palettes of exact
// colour swaps. Renderers apply them to the decoded sheets once, when the skin loads; drawing is unchanged.
//
// variantNames(skin)              -> ['default', ...names]  (prefs and settings validation)
// variantSheets(skin, name)       -> {name, sheets: Set<src>, map: Map<0xRRGGBB, 0xRRGGBB>}; name 'default' (or one
//                                    the skin doesn't have) gives an empty set: nothing is recoloured
// recolorRgba(pixels, width, height, rowstride, map) -> a new Uint8Array; exact RGB matches swap their colour, alpha
//                                    and every other pixel stay as they are
import {DEFAULT_VARIANT} from './manifest.js';

export {DEFAULT_VARIANT};

export function variantNames(skin) {
    return [DEFAULT_VARIANT, ...(skin?.variants?.names ?? [])];
}

export function variantSheets(skin, name) {
    const v = skin?.variants;
    const palette = v && typeof name === 'string' && name !== DEFAULT_VARIANT && v.names.includes(name)
        ? v.palettes[name] : null;
    if (!palette)
        return {name: DEFAULT_VARIANT, sheets: new Set(), map: new Map()};
    const sheets = new Set();
    for (const id of v.layers) {
        if (id === 'eyes') {
            if (skin.eyes?.lidSheet)
                sheets.add(skin.eyes.lidSheet);
            continue;
        }
        const layer = skin.layers.find(l => l.id === id);
        if (layer?.sheet)
            sheets.add(layer.sheet);
    }
    return {name, sheets, map: new Map(palette.map(([from, to]) => [from, to]))};
}

export function recolorRgba(pixels, width, height, rowstride, map) {
    const out = new Uint8Array(pixels);
    if (!(map instanceof Map) || map.size === 0)
        return out;
    for (let y = 0; y < height; y++) {
        let i = y * rowstride;
        for (let x = 0; x < width; x++, i += 4) {
            if (out[i + 3] === 0)
                continue;
            const to = map.get((out[i] << 16) | (out[i + 1] << 8) | out[i + 2]);
            if (to !== undefined) {
                out[i] = (to >> 16) & 0xff;
                out[i + 1] = (to >> 8) & 0xff;
                out[i + 2] = to & 0xff;
            }
        }
    }
    return out;
}
