// Axolotl Tapper skin market website: reads index.json, stats.json and tags.json and does everything in the
// browser. Routes: #/ (browse), #/pack/<owner>/<id>, #/tag/<tag>, #/help (tag questions).
// Pack text is user-supplied: it is only ever set with textContent / attributes, never as HTML.
const REPO = 'https://github.com/meawxo/axolotl-tapper-skins';
const SLOTS = ['hat', 'glasses', 'top', 'neck', 'gloves', 'other'];
const SORTS = {stars: 'Most stars', newest: 'Newest', downloads: 'Most downloaded', trending: 'Trending (30 days)'};

const main = document.getElementById('main');
let packs = [], stats = {}, vocab = [];
const state = {q: '', kind: '', rig: '', licence: '', author: '', tags: new Set(), hideFan: false, sort: 'stars'};

function el(tag, attrs = {}, ...kids) {
    const e = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
        if (k === 'on')
            Object.entries(v).forEach(([ev, f]) => e.addEventListener(ev, f));
        else if (v !== null && v !== undefined && v !== false)
            e.setAttribute(k, v === true ? '' : v);
    }
    for (const k of kids.flat())
        e.append(k instanceof Node ? k : document.createTextNode(String(k)));
    return e;
}

const statOf = p => stats[p.key] ?? {stars: 0, downloads: 0, trend: 0, tags: {}};
const kindLabel = p => p.kind === 'skin' ? 'Skin' : `Item · ${p.slot}`;
const label = t => vocab.find(v => v.id === t)?.label ?? t;

async function getJson(name) {
    const r = await fetch(name, {cache: 'no-cache'});
    if (!r.ok)
        throw new Error(name);
    return r.json();
}

function card(p) {
    const s = statOf(p);
    return el('a', {class: 'card', href: `#/pack/${p.key}`},
        el('img', {class: 'preview', src: p.preview, alt: '', loading: 'lazy', width: 192, height: 144}),
        el('h3', {}, p.name),
        el('div', {class: 'meta'}, `${kindLabel(p)} · by ${p.author}`),
        el('div', {class: 'meta'}, `★ ${s.stars} · ⬇ ${s.downloads}${p.rig ? ` · Fits: ${p.rig}` : ''}`),
        el('div', {class: 'chips'}, p.tags.map(t => el('span', {class: 'chip'}, label(t)))));
}

function matches(p) {
    const q = state.q.trim().toLowerCase();
    const kindOk = !state.kind || (state.kind === 'skin' ? p.kind === 'skin' : p.slot === state.kind);
    return kindOk && (!state.rig || p.rig === state.rig) && (!state.licence || p.licence === state.licence) &&
        (!state.author || p.author === state.author) && (!state.hideFan || !p.fanArtOf) &&
        [...state.tags].every(t => p.tags.includes(t)) &&
        (!q || [p.name, p.author, ...p.tags].some(s => s.toLowerCase().includes(q)));
}

function sorted(list) {
    const by = {
        stars: p => statOf(p).stars, downloads: p => statOf(p).downloads, trending: p => statOf(p).trend ?? 0,
        newest: p => Date.parse(p.updated),
    }[state.sort];
    return [...list].sort((a, b) => by(b) - by(a) || a.name.localeCompare(b.name));
}

function select(key, options, all) {
    return el('select', {'aria-label': all, on: {change: e => { state[key] = e.target.value; render(); }}},
        el('option', {value: ''}, all),
        Object.entries(options).map(([v, l]) => el('option', {value: v, selected: state[key] === v}, l)));
}

function browse(fixedTag = null) {
    if (fixedTag)
        state.tags = new Set([fixedTag]);
    const uniq = f => Object.fromEntries([...new Set(packs.map(f).filter(Boolean))].sort().map(v => [v, v]));
    const tagCounts = new Map();
    packs.forEach(p => p.tags.forEach(t => tagCounts.set(t, (tagCounts.get(t) ?? 0) + 1)));
    const search = el('input', {type: 'search', placeholder: 'Search name, author, tag', value: state.q,
        'aria-label': 'Search', on: {input: e => { state.q = e.target.value; drawGrid(); }}});
    const grid = el('div', {class: 'grid'});
    const count = el('p', {class: 'muted'});
    function drawGrid() {
        const list = sorted(packs.filter(matches));
        count.textContent = `${list.length} pack${list.length === 1 ? '' : 's'}`;
        grid.replaceChildren(...list.map(card));
    }
    main.replaceChildren(
        fixedTag ? el('h2', {}, `Tag: ${label(fixedTag)} `, el('a', {class: 'button alt', href: '#/help'},
            'Help tag')) : '',
        el('div', {class: 'filters'}, search,
            select('kind', {skin: 'Skins', ...Object.fromEntries(SLOTS.map(s => [s, `Items: ${s}`]))}, 'All kinds'),
            select('rig', uniq(p => p.rig), 'Any rig'),
            select('licence', uniq(p => p.licence), 'Any licence'),
            select('author', uniq(p => p.author), 'Any author'),
            el('label', {}, el('input', {type: 'checkbox', checked: state.hideFan,
                on: {change: e => { state.hideFan = e.target.checked; drawGrid(); }}}), ' Hide fan art'),
            el('select', {'aria-label': 'Sort', on: {change: e => { state.sort = e.target.value; drawGrid(); }}},
                Object.entries(SORTS).map(([v, l]) => el('option', {value: v, selected: state.sort === v}, l)))),
        el('div', {class: 'chips'}, [...tagCounts].sort((a, b) => b[1] - a[1]).map(([t, n]) =>
            el('button', {class: `chip${state.tags.has(t) ? ' on' : ''}`, 'aria-pressed': String(state.tags.has(t)),
                on: {click: () => { state.tags.has(t) ? state.tags.delete(t) : state.tags.add(t); render(); }}},
            `${label(t)} (${n})`))),
        count, grid,
        packs.length ? '' : el('p', {class: 'note'}, 'No packs yet. ',
            el('a', {href: `${REPO}/issues/new?template=submit.yml`}, 'Submit the first one!')));
    drawGrid();
}

async function packPage(key) {
    const p = packs.find(x => x.key === key);
    if (!p) {
        main.replaceChildren(el('p', {}, 'This pack is not in the market (it may have been removed). ',
            el('a', {href: '#/'}, 'Browse all packs')));
        return;
    }
    const s = statOf(p);
    let full = null;
    try {
        full = await getJson(`packs/${p.key}/pack.json`);
    } catch {
        // versions table is optional
    }
    const disc = full?.discussionUrl;
    main.replaceChildren(el('div', {class: 'pack'},
        el('img', {class: 'preview', src: p.preview, alt: `Preview of ${p.name}`, width: 576, height: 432}),
        el('div', {},
            el('h2', {}, p.name),
            el('p', {class: 'meta'}, `${kindLabel(p)} · by ${p.author} · version ${p.version} · updated ${p.updated}`),
            el('p', {}, `★ ${s.stars} stars · ⬇ ${s.downloads} downloads${p.rig ? ` · Fits: ${p.rig}` : ''}`),
            p.fanArtOf ? el('p', {class: 'note'}, `Fan art, character owned by ${p.fanArtOf}. The licence covers ` +
                'only the uploader\'s drawing, not the character.') : '',
            el('p', {}, 'Licence: ', el('a', {href: licenceUrl(p.licence)}, p.licence)),
            el('a', {class: 'button', href: p.url}, 'Download .zip'),
            disc ? el('a', {class: 'button alt', href: disc}, '★ Star (👍 on GitHub)') : '',
            el('div', {class: 'note'}, el('strong', {}, 'Install in Axolotl Tapper: '),
                'Settings → Customize character… → Skin market, then Install. Or download the .zip and drop it ' +
                'onto the Customize window.'),
            el('h3', {}, 'Tags'),
            el('table', {}, el('tr', {}, el('th', {}, 'Tag'), el('th', {}, '👍'), el('th', {}, '👎'), el('th', {}, '')),
                Object.entries(s.tags ?? {}).map(([t, v]) => el('tr', {},
                    el('td', {}, el('a', {href: `#/tag/${t}`}, label(t)), p.tags.includes(t) ? '' : ' (hidden)'),
                    el('td', {}, v.up), el('td', {}, v.down),
                    el('td', {}, v.url ? el('a', {href: v.url}, 'vote') : ''))),
                disc ? el('tr', {}, el('td', {colspan: 4}, el('a', {href: disc}, 'Suggest a tag'),
                    ' (reply "+tag: name")')) : ''),
            full ? [el('h3', {}, 'Versions'), el('table', {}, [...full.versions].reverse().map(v => el('tr', {},
                el('td', {}, v.version), el('td', {}, v.date), el('td', {}, el('a', {href: v.url}, 'zip')),
                el('td', {class: 'meta'}, `sha256 ${v.sha256.slice(0, 12)}…`))))] : '')));
}

const licenceUrl = l => ({
    'CC-BY-SA-4.0': 'https://creativecommons.org/licenses/by-sa/4.0/',
    'CC-BY-4.0': 'https://creativecommons.org/licenses/by/4.0/',
    'CC0-1.0': 'https://creativecommons.org/publicdomain/zero/1.0/',
})[l] ?? '#';

// NameMC-style questions: the least-voted tag on a pack not asked about this session (SKIN_MARKET §7)
function help() {
    const asked = new Set(JSON.parse(sessionStorage.getItem('asked') ?? '[]'));
    let best = null;
    for (const p of packs) {
        if (asked.has(p.key))
            continue;
        for (const [tag, v] of Object.entries(statOf(p).tags ?? {})) {
            if (v.url && (!best || v.up + v.down < best.votes))
                best = {p, tag, url: v.url, votes: v.up + v.down};
        }
    }
    const done = () => {
        asked.add(best.p.key);
        sessionStorage.setItem('asked', JSON.stringify([...asked]));
        help();
    };
    if (!best) {
        main.replaceChildren(el('p', {class: 'question'}, 'No more questions for now. Thank you! ',
            el('a', {href: '#/'}, 'Browse packs')));
        return;
    }
    main.replaceChildren(el('div', {class: 'question'},
        el('img', {class: 'preview', src: best.p.preview, alt: `Preview of ${best.p.name}`}),
        el('p', {}, 'Is this tag (', el('strong', {}, label(best.tag)), ') right for ',
            el('a', {href: `#/pack/${best.p.key}`}, best.p.name), '?'),
        el('a', {class: 'button', href: best.url, target: '_blank', rel: 'noopener', on: {click: done}}, 'Yes (👍)'),
        el('a', {class: 'button', href: best.url, target: '_blank', rel: 'noopener', on: {click: done}}, 'No (👎)'),
        el('button', {class: 'button alt', on: {click: done}}, 'Skip'),
        el('p', {class: 'meta'}, 'Yes / No open the tag comment on GitHub: click 👍 or 👎 there.')));
}

function render() {
    const parts = location.hash.replace(/^#\/?/, '').split('/');
    if (parts[0] === 'pack' && parts.length === 3)
        packPage(`${parts[1]}/${parts[2]}`);
    else if (parts[0] === 'tag' && parts[1])
        browse(decodeURIComponent(parts[1]));
    else if (parts[0] === 'help')
        help();
    else
        browse();
}

async function start() {
    try {
        const [index, st, tags] = await Promise.all([getJson('index.json'), getJson('stats.json').catch(() => ({})),
            getJson('tags.json').catch(() => ({tags: []}))]);
        packs = (index.packs ?? []).filter(p => !p.removed).map(p => ({...p, key: `${p.owner}/${p.id}`}));
        stats = st.packs ?? {};
        vocab = tags.tags ?? [];
    } catch {
        main.replaceChildren(el('p', {}, 'The catalogue could not be loaded. Try again later.'));
        return;
    }
    addEventListener('hashchange', () => { window.scrollTo(0, 0); render(); });
    render();
}

start();
