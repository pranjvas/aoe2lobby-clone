// Crawlable pages for the Maps view's data: /maps/ (the busy maps) and /maps/<slug> (one map's regular players and the lobbies
// open on it now). Plain server-rendered HTML, so search engines read them without running the site's script, and a
// sitemap listing them. Pure functions: server.js passes the data in.
const crypto = require('crypto');
const { AUTO_LADDERS } = require('./map-history');

const SITE_URL = 'https://aoe2lobby.online';
const SITE_NAME = 'AoE2Lobby.online';
// Maps with fewer players or lobbies get a page (the Maps tab links to it) but stay out of search results, the sitemap
// and the /maps/ list
const INDEX_MIN_PLAYERS = 50;
const INDEX_MIN_LOBBIES = 20;
const TOP_PLAYERS = 100; // players listed on a map's page
const OPEN_LOBBIES = 25; // open lobbies listed on a map's page
const RELATED_MAPS = 20; // other busy maps linked from a map's page
const LADDER_NAMES = { '0': 'Unranked', '3': 'RM 1v1', '4': 'RM Team', '13': 'EW 1v1', '14': 'EW Team' };

function esc(value) {
    return String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

// Text as one line of at most max characters, cut on a code point with an ellipsis
function clip(text, max) {
    const chars = Array.from(String(text).replace(/[\x00-\x1F\x7F\s]+/g, ' ').trim());
    return chars.length > max ? chars.slice(0, max - 1).join('').trimEnd() + '…' : chars.join('');
}

const number = n => Number(n || 0).toLocaleString('en-US');
const date = ms => new Date(ms).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'UTC' });
const isoDate = ms => new Date(ms).toISOString().slice(0, 10);
function ordinal(n) {
    const tens = n % 100, ones = n % 10;
    const suffix = tens >= 11 && tens <= 13 ? 'th' : ones === 1 ? 'st' : ones === 2 ? 'nd' : ones === 3 ? 'rd' : 'th';
    return n + suffix;
}

// The URL slug of a map name: lower case, letters (any script) and digits kept, everything else one hyphen; '' when
// nothing is left (names like "?")
function mapSlug(name) {
    return String(name).normalize('NFKC').toLowerCase()
        .replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/g, '')
        .slice(0, 80).replace(/-+$/, '');
}

// list: maps, busiest first ([{ name, lobbies, players, last }]). Each map with a non-empty slug gets a page; names that
// share a slug each get a short hash of the name added, so every page keeps its address whatever the counts do.
function slugIndex(list) {
    const groups = new Map();
    for (const m of list) {
        const slug = mapSlug(m.name);
        if (!slug) continue;
        if (!groups.has(slug)) groups.set(slug, []);
        groups.get(slug).push(m);
    }
    const bySlug = new Map(), slugOf = new Map();
    for (const [slug, maps] of groups) {
        for (const m of maps) {
            const own = maps.length === 1 ? slug : `${slug}-${crypto.createHash('sha1').update(m.name).digest('hex').slice(0, 6)}`;
            bySlug.set(own, m);
            slugOf.set(m.name, own);
        }
    }
    return { bySlug, slugOf };
}

const isIndexable = m => m.players >= INDEX_MIN_PLAYERS && m.lobbies >= INDEX_MIN_LOBBIES;
const mapPath = slug => `/maps/${encodeURIComponent(slug)}`;

// allStats: { ladder: { rating, games, winp } } -> the most played ladder's { ladder, rating, games, winp }, or null
function mainLadder(allStats) {
    let best = null;
    if (allStats && typeof allStats === 'object') {
        // The stored stats also hold DM, console and event ladders; the most played is picked among these five, as Auto does
        for (const ladder of AUTO_LADDERS) {
            const s = Object.hasOwn(allStats, ladder) ? allStats[ladder] : null;
            if (s && typeof s === 'object' && Number.isFinite(s.games) && (!best || s.games > best.games)) best = { ladder, ...s };
        }
    }
    if (!best) return null;
    const num = v => (typeof v === 'number' && Number.isFinite(v) ? v : null);
    return { ladder: best.ladder, rating: num(best.rating), games: num(best.games) ?? 0, winp: num(best.winp) };
}

// The header's Mods link icon: a gold puzzle piece (the same as index.html's)
const MODS_ICON = '<svg class="nav-mods-icon" viewBox="0 0 24 24" aria-hidden="true"><defs><linearGradient id="navModsGold" x1="0" y1="0" x2="1" y2="1">' +
    '<stop offset="0" stop-color="#f8e39a"/><stop offset=".55" stop-color="#d4af37"/><stop offset="1" stop-color="#8f6a1c"/></linearGradient></defs>' +
    '<path fill="url(#navModsGold)" stroke="#5a4210" stroke-width=".6" d="M10 3.5a2 2 0 0 1 4 0V5h4a1 1 0 0 1 1 1v4h1.5a2 2 0 0 1 0 4H19v4a1 1 0 0 1-1 1h-4v-1.5a2 2 0 0 0-4 0V19H6a1 1 0 0 1-1-1v-4h1.5a2 2 0 0 0 0-4H5V6a1 1 0 0 1 1-1h4z"/></svg>';

// Click-to-sort headings for tables marked data-sortable (see table-sort.js; a file because the site's
// Content-Security-Policy allows no inline script)
const SORT_SCRIPT = '<script src="/table-sort.js?v=1" defer></script>';
// The live chat panel (chat.js, as index.html loads it); a map's page opens that map's room
const CHAT_SRC = '/chat.js?v=4';
const chatScript = chat => !chat ? '' : `    <script src="${CHAT_SRC}" defer${chat.room ? ` data-room="${esc(chat.room)}" data-room-name="${esc(chat.name)}"` : ''}></script>\n`;

// The page around the content: the site's header, stylesheet, icons, preview tags and analytics. chat: the live chat
// panel ({} for its usual room, { room, name } for a map's), or none.
function page({ title, description, path, indexable, jsonLd, body, stylesHref, chat }) {
    const url = SITE_URL + path;
    return `<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>${esc(title)}</title>
    <meta name="description" content="${esc(description)}">
    <link rel="canonical" href="${esc(url)}">
    <meta name="robots" content="${indexable ? 'index, follow, max-image-preview:large' : 'noindex, follow'}">
    <meta name="theme-color" content="#0d1117">
    <link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
    <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
    <link rel="manifest" href="/site.webmanifest">
    <meta property="og:type" content="website">
    <meta property="og:site_name" content="${SITE_NAME}">
    <meta property="og:title" content="${esc(title)}">
    <meta property="og:description" content="${esc(description)}">
    <meta property="og:url" content="${esc(url)}">
    <meta property="og:image" content="${SITE_URL}/og-image.png">
    <meta property="og:image:width" content="1200">
    <meta property="og:image:height" content="630">
    <meta name="twitter:card" content="summary_large_image">
    <script type="application/ld+json">${JSON.stringify(jsonLd).replace(/</g, '\\u003c')}</script>
    <link rel="stylesheet" href="${esc(stylesHref)}">
</head>
<body>
    <div class="bg-shape shape-1"></div>
    <div class="bg-shape shape-2"></div>
    <div class="bg-shape shape-3"></div>
    <div class="app-container">
        <header class="navbar">
            <a class="nav-logo nav-home" href="/">
                <span class="logo-icon">🛡️</span>
                <span class="nav-brand">AoE2<span>Lobby</span> <small class="nav-tagline">Live AoE2 lobby browser &amp; lobby finder</small></span>
            </a>
            <a class="nav-mods-link${path === '/mods' ? ' is-current' : ''}" href="/mods"${path === '/mods' ? ' aria-current="page"' : ''}>${MODS_ICON}<span>Mods</span></a>
        </header>
        <main class="main-content seo-page">
${body}
        </main>
        <footer class="seo-footer">
            <p><a href="/">Live lobbies</a> · <a href="/treaty-lobbies">Treaty lobbies</a> · <a href="/spectate">Spectate</a> · <a href="/maps/">Maps</a> · <a href="/replay">Replay viewer</a> · <a href="/mods">Mods</a></p>
            <p>${SITE_NAME} is a fan-made <a href="/">Age of Empires 2 lobby browser</a>. It isn't affiliated with Microsoft, Xbox Game Studios, World's Edge or Forgotten Empires.</p>
        </footer>
    </div>
${body.includes('data-sortable') ? SORT_SCRIPT + '\n' : ''}${chatScript(chat)}    <!-- Cloudflare Web Analytics --><script type='module' src='https://static.cloudflareinsights.com/beacon.min.js' data-cf-beacon='{"token": "f2cacd7749024f8ba136403fdf2d8b78"}'></script><!-- End Cloudflare Web Analytics -->
</body>
</html>
`;
}

function breadcrumbs(items) {
    const html = items.map((it, i) => i === items.length - 1
        ? `<span aria-current="page">${esc(it.name)}</span>`
        : `<a href="${esc(it.path)}">${esc(it.name)}</a>`).join(' <span aria-hidden="true">›</span> ');
    const jsonLd = {
        '@type': 'BreadcrumbList',
        itemListElement: items.map((it, i) => ({ '@type': 'ListItem', position: i + 1, name: it.name, item: SITE_URL + it.path }))
    };
    return { html: `            <nav class="seo-breadcrumbs" aria-label="Breadcrumb">${html}</nav>`, jsonLd };
}

// /maps/: the maps whose pages are in search results (isIndexable), busiest first, each numbered by its place among all
// maps (as its own page says). The less played maps' pages are noindex: links to them would only spread this page's
// weight thin (it had 1,370 rows and 589 KB in Dec 2026), so the page points to the Maps tab for them instead.
function renderMapsIndex({ list, slugOf, since, stylesHref }) {
    const shown = [];
    list.forEach((m, i) => { if (isIndexable(m) && slugOf.has(m.name)) shown.push({ m, rank: i + 1 }); });
    const others = list.length - shown.length;
    const crumbs = breadcrumbs([{ name: 'Lobbies', path: '/' }, { name: 'Maps', path: '/maps/' }]);
    const rows = shown.map(({ m, rank }) => `                    <tr>
                        <td class="seo-num" data-v="${rank}">${number(rank)}</td>
                        <td class="seo-map"><a href="${esc(mapPath(slugOf.get(m.name)))}">${esc(m.name)}</a></td>
                        <td class="seo-num" data-v="${m.lobbies || 0}">${number(m.lobbies)}</td>
                        <td class="seo-num" data-v="${m.players || 0}">${number(m.players)}</td>
                        <td class="seo-date" data-v="${m.last || ''}">${m.last ? date(m.last) : ''}</td>
                    </tr>`).join('\n');
    const sinceText = since ? ` since ${date(since)}` : '';
    const body = `${crumbs.html}
            <section class="glass-panel seo-panel">
                <h1>Age of Empires II maps in custom lobbies</h1>
                <p class="seo-lead">The ${number(shown.length)} maps with at least ${INDEX_MIN_PLAYERS} players and ${INDEX_MIN_LOBBIES} lobbies in Age of Empires II: Definitive Edition multiplayer lobbies${sinceText}, busiest first. Open one to see the players who join its lobbies most often, with their ratings and win rates, and its lobbies open right now.</p>
                <p>The <a href="/">AoE2 lobby browser</a> shows every open lobby live, and its <a href="/?view=maps"><strong>Maps</strong> tab</a> lists all of a map's players, with sorting and search, for less played maps too.</p>
            </section>
            <section class="glass-panel seo-panel">
                <h2>Maps by lobbies seen</h2>
                <div class="seo-table-wrap">
                <table class="seo-table seo-maps" data-sortable>
                    <thead><tr><th class="seo-num" data-sort="num" data-sort-asc title="Place among all maps by lobbies seen">#</th><th data-sort="text">Map</th><th class="seo-num" data-sort="num" aria-sort="descending">Lobbies</th><th class="seo-num" data-sort="num">Players</th><th data-sort="num">Last lobby</th></tr></thead>
                    <tbody>
${rows}
                    </tbody>
                </table>
                </div>
                ${others > 0 ? `<p class="seo-note">The numbers are each map's place among all ${number(list.length)} maps seen. The other ${number(others)}, with fewer players or lobbies, are left out here; the busiest of them are in the <a href="/?view=maps">Maps tab</a>, with all of their players.</p>` : ''}
            </section>`;
    const description = `${number(shown.length)} Age of Empires II: DE maps played in multiplayer lobbies${sinceText}, busiest first, with how many lobbies and players each has had and who plays each map most.`;
    return page({
        title: `AoE2 maps in custom lobbies – who plays each map | ${SITE_NAME}`,
        description: clip(description, 200),
        path: '/maps/',
        indexable: true,
        jsonLd: { '@context': 'https://schema.org', '@graph': [crumbs.jsonLd, { '@type': 'CollectionPage', name: 'Age of Empires II maps in custom lobbies', url: `${SITE_URL}/maps/` }] },
        body,
        stylesHref,
        chat: {}
    });
}

// A lobby's title as the lobby list shows it: one whose UTF-8 bytes arrived as Latin-1 characters is read again as UTF-8,
// as app.js does with decodeURIComponent(escape(title))
function lobbyTitle(raw) {
    let title = typeof raw === 'string' && raw ? raw : 'Age of Empires II Game';
    if (/[\x80-\xff]/.test(title) && /^[\x00-\xff]*$/.test(title)) {
        try { title = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(title, 'latin1')); } catch (e) { }
    }
    return title;
}

// A lobby's people: [players in it, joinable slots, AI slots]. maxPlayers counts only joinable slots, as in app.js
function lobbySlots(l) {
    const players = Array.isArray(l.players) ? l.players.filter(p => p && typeof p === 'object') : [];
    return [players, Number(l.maxPlayers) || 8, Number(l.aiSlots) || 0];
}

// One open lobby on the map, as a list item. extra: more facts (already HTML) put before the host
function lobbyItem(l, isMatchId, extra = []) {
    const [players, max, ai] = lobbySlots(l);
    const host = players[0]?.name;
    const facts = [
        ...extra,
        host ? `host ${esc(host)}` : '',
        `${players.length}/${max} players${ai ? ` + ${ai} AI` : ''}`,
        l.matchType && l.matchType !== 'Unknown' ? esc(l.matchType) : '',
        l.server ? esc(l.server) : ''
    ].filter(Boolean).join(' · ');
    const action = l.isPasswordProtected ? '<span class="seo-tag">Password</span>'
        : players.length >= max ? '<span class="seo-tag">Full</span>'
        : isMatchId(String(l.id)) ? `<a class="seo-join" href="aoe2de://0/${esc(l.id)}">Join</a>` : '';
    return `                    <li><span class="seo-lobby-title">${esc(clip(lobbyTitle(l.title), 80))}</span> <span class="seo-lobby-facts">${facts}</span> ${action}</li>`;
}

// --- The home page's lobby snapshot ------------------------------------------------------------------------------------
// The lobby grid as the server last saw it, so the page has its lobbies before the script runs, and search engines (which
// may not fetch /api/) see them too. The cards use app.js's card classes; app.js keeps them until its first list arrives
// and then replaces them with its own cards.
const HOME_LOBBIES = 24;

// A lobby's map and game type as app.js names them (parseRelicLobby)
function lobbyMapName(l) {
    const map = typeof l.map === 'string' && l.map ? l.map : 'Unknown Map';
    return ['my map', 'custom map'].includes(map.toLowerCase()) ? 'Custom Scenario' : map;
}
function lobbyGameType(l, title) {
    const t = title.toLowerCase();
    const matchType = typeof l.matchType === 'string' && l.matchType && l.matchType !== 'Unknown' ? l.matchType : null;
    if (matchType === 'Custom Scenario') return 'Custom';
    if (matchType) return matchType;
    return t.includes('empire') ? 'Empire Wars' : t.includes('death') ? 'Death Match' : 'Random Map';
}
function mapIcon(map) {
    const m = map.toLowerCase();
    return m.includes('arena') ? '&#x1F3F0;' : m.includes('nomad') ? '&#x26FA;' : m.includes('black forest') ? '&#x1F332;'
        : m.includes('arabia') ? '&#x1F3DC;' : '&#x1F5FA;';
}
// A setting worth showing: text or a number, not "Unknown"
const known = v => (typeof v === 'string' || typeof v === 'number') && v !== '' && v !== 'Unknown' ? String(v) : null;
const treatyMinutes = l => parseInt(l.treaty, 10) || 0;

// mapLink: lower-case map name -> its page's path, for the maps that have an indexed page
function mapNameHtml(map, mapLink) {
    const href = mapLink && mapLink.get(map.toLowerCase());
    return href ? `<a href="${esc(href)}">${esc(map)}</a>` : esc(map);
}

function snapshotCard(l, mapLink, isMatchId) {
    const title = lobbyTitle(l.title);
    const map = lobbyMapName(l);
    const [players, max, ai] = lobbySlots(l);
    const host = players[0]?.name || 'Unknown';
    const joinable = !l.isPlaying && isMatchId(String(l.id));
    const badge = (cls, text, tip) => `<span class="badge ${cls}"${tip ? ` title="${tip}"` : ''}>${text}</span>`;
    const age = known(l.startingAge), res = known(l.resources), treaty = treatyMinutes(l);
    const tags = [
        l.isPasswordProtected ? badge('password-badge', '&#x1F511; Password') : '',
        known(l.matchType) ? badge('match-type-badge', esc(l.matchType)) : '',
        known(l.mapSize) ? badge('map-size-badge', `&#x1F5FA; ${esc(l.mapSize)}`, 'Map Size') : '',
        known(l.population) ? badge('pop-badge', `&#x1F465; ${esc(l.population)}`, 'Population') : '',
        known(l.speed) ? badge('speed-badge', `&#x23E9; ${esc(l.speed)}`, 'Speed') : '',
        badge('mod-info-badge', `&#x2699; ${esc(known(l.modInfo) || 'No Mods')}`, 'Mod Info'),
        treaty > 0 ? badge('treaty-badge', `&#x1F91D; Treaty ${treaty} min`, 'Treaty Length') : '',
        age ? badge(`age-badge${age !== 'Standard' && age !== 'Dark Age' ? ' custom-setting' : ''}`, `&#x1F3F0; ${age === 'Standard' ? 'Standard Age' : esc(age)}`, 'Starting Age') : '',
        res ? badge(`resources-badge${res !== 'Standard' && res !== 'Low' ? ' custom-setting' : ''}`, `&#x1FA99; ${res === 'Standard' ? 'Standard Res' : esc(res) + ' Res'}`, 'Starting Resources') : ''
    ].filter(Boolean).join('');
    const fill = Math.min(100, Math.round(players.length / max * 100));
    return `<div class="lobby-card ssr-card">
    <div class="card-header">
        <div class="host-info">
            <div class="host-name"><span class="host-label">${esc(host)}</span></div>
            <div class="game-title" title="${esc(title)}">${esc(title)}</div>
        </div>
        <div class="server-badge">${l.isPlaying ? '<span style="color: #d4af37">&#x1F512; Full</span>' : '<span style="color: #2ea043">&#x23F3; Waiting</span>'} ${esc(l.server || '')}</div>
    </div>
    <div class="card-body">
        <div class="map-icon-wrapper" style="position: relative;"><div class="map-icon">${mapIcon(map)}</div></div>
        <div class="game-details">
            <div class="detail-row"><span class="detail-icon" style="opacity: 0.7;">⚔️</span> <span style="font-weight: 500;">${esc(lobbyGameType(l, title))}</span></div>
            <div class="detail-row"><span class="detail-icon" style="opacity: 0.7;">🗺️</span> <span style="font-weight: 500;">${mapNameHtml(map, mapLink)}</span></div>
            <div class="tags-row">${tags}</div>
        </div>
    </div>
    <div class="card-footer">
        <div class="players-count">
            <span class="players-count-text">&#x1F464; ${players.length}/${max}${ai ? ` <span class="ai-count" title="Slots filled by AI">· ${ai} AI</span>` : ''}</span>
            <div class="fill-bar"><div class="fill-progress" style="width: ${fill}%"></div></div>
        </div>
        ${joinable ? `<a href="aoe2de://0/${esc(l.id)}" class="btn-join">Join Game</a>` : `<a href="#" class="btn-join disabled">${l.isPlaying ? 'Lobby Full' : 'Cannot Join'}</a>`}
    </div>
</div>`;
}

// list: the current lobby list (/api/lobbies' matches). Open lobbies first, at most `max`, in the list's own order
function lobbySnapshotHtml(list, { mapLink, isMatchId, max = HOME_LOBBIES }) {
    const shown = [...list.filter(l => !l.isPlaying), ...list.filter(l => l.isPlaying)].slice(0, max);
    return shown.map(l => { try { return snapshotCard(l, mapLink, isMatchId); } catch (e) { return ''; } }).join('\n');
}

// --- /treaty-lobbies: the treaty lobbies open now ------------------------------------------------------------------------
const TREATY_LOBBIES = 50;

// "Post-Imperial Age (4), Standard (3)": the values of one setting across the lobbies, most common first
function settingCounts(lobbies, pick) {
    const counts = new Map();
    for (const l of lobbies) {
        const v = pick(l);
        if (v) counts.set(v, (counts.get(v) || 0) + 1);
    }
    return [...counts].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])));
}

// The page's "last 7 days": the treaty lobbies the server has counted (map-history.js, treatyStats), shown once they cover
// a day and are enough to say something
const TREATY_HISTORY_MS = 7 * 24 * 3600 * 1000;
const TREATY_HISTORY_MIN_SPAN = 24 * 3600 * 1000;
const TREATY_HISTORY_MIN_LOBBIES = 20;

// history: treatyStats' answer for the last TREATY_HISTORY_MS (or null); now: when it was read
function treatyHistoryHtml(history, now, mapLink) {
    if (!history || !history.recordedSince || history.total < TREATY_HISTORY_MIN_LOBBIES) return '';
    const start = Math.max(history.recordedSince, now - TREATY_HISTORY_MS);
    const span = now - start;
    if (span < TREATY_HISTORY_MIN_SPAN) return '';
    const whole = history.recordedSince <= now - TREATY_HISTORY_MS;
    const days = span / (24 * 3600 * 1000);
    const list = (pairs, fmt = v => esc(v)) => pairs.map(([v, c]) => `${fmt(v)} (${number(c)})`).join(', ');
    const hour = h => `${String(h).padStart(2, '0')}:00–${String((h + 1) % 24).padStart(2, '0')}:00`;
    const facts = [
        ['Treaty length', list(history.treaty, v => `${esc(v)} min`)],
        ['Most played maps', list(history.maps, v => mapNameHtml(String(v), mapLink))],
        ['Starting age', list(history.ages)],
        ['Resources', list(history.resources)],
        ['Population', list(history.population)],
        ['Busiest hours (UTC)', list(history.hours.slice(0, 4), hour)]
    ].filter(([, text]) => text).map(([label, text]) => `                    <li><strong>${label}:</strong> ${text}</li>`);
    const perDay = Math.round(history.total / days);
    const quiet = history.hours.length === 24 ? history.hours[history.hours.length - 1] : null;
    const quietest = quiet ? ` The quietest hour was ${hour(quiet[0])} UTC, with ${number(quiet[1])} ${quiet[1] === 1 ? 'lobby' : 'lobbies'}.` : '';
    return `
            <section class="glass-panel seo-panel">
                <h2>${whole ? 'Treaty lobbies in the last 7 days' : `Treaty lobbies since ${date(start)}`}</h2>
                <p>${number(history.total)} Age of Empires II: DE lobbies with a treaty opened ${whole ? 'in the last 7 days' : `since ${date(start)}`}, about ${number(perDay)} a day; ${number(history.filled)} of them filled every slot. Counted from the lobby list every 15 seconds; each lobby counts once, with the settings it had last.${quietest}</p>
                <ul class="seo-facts">
${facts.join('\n')}
                </ul>
            </section>`;
}

// lobbies: the open lobbies with a treaty; openCount: every open lobby; mapLink as for the snapshot; history and now as
// for treatyHistoryHtml
function renderTreatyPage({ lobbies, openCount, lobbiesAt, history = null, now = Date.now(), mapLink, stylesHref, isMatchId }) {
    const path = '/treaty-lobbies';
    const crumbs = breadcrumbs([{ name: 'Lobbies', path: '/' }, { name: 'Treaty lobbies', path }]);
    const asOf = lobbiesAt ? `${new Date(lobbiesAt).toISOString().slice(11, 16)} UTC` : '';
    const n = lobbies.length;
    const shown = lobbies.slice(0, TREATY_LOBBIES);
    const items = shown.map(l => lobbyItem(l, isMatchId, [
        `<strong>${treatyMinutes(l)} min treaty</strong>`,
        mapNameHtml(lobbyMapName(l), mapLink),
        known(l.startingAge) ? `${esc(known(l.startingAge) === 'Standard' ? 'standard start' : known(l.startingAge))}` : '',
        known(l.resources) ? `${esc(l.resources)} resources` : '',
        known(l.population) ? `${esc(l.population)} pop` : ''
    ].filter(Boolean)));
    const listSection = n
        ? `                <ul class="seo-lobbies">
${items.join('\n')}
                </ul>
                <p class="seo-note">${n > shown.length ? `${number(n)} open, the first ${shown.length} shown. ` : ''}As of ${asOf}. The <a href="/?treaty=any">lobby list</a> shows new treaty lobbies the moment they open.</p>`
        : `                <p>No treaty lobby is open right now${asOf ? ` (as of ${asOf})` : ''}. They come and go through the day: the <a href="/?treaty=any">lobby list with Treaty set to “Has Treaty”</a> shows a new one the moment it opens.</p>`;

    const list = (pairs, fmt = v => esc(v)) => pairs.map(([v, c]) => `${fmt(v)} (${c})`).join(', ');
    // One line per setting that at least one lobby has a value for
    const facts = [
        ['Treaty length', list(settingCounts(lobbies, treatyMinutes), v => `${v} min`)],
        ['Map', list(settingCounts(lobbies, lobbyMapName).slice(0, 8), v => mapNameHtml(v, mapLink))],
        ['Starting age', list(settingCounts(lobbies, l => known(l.startingAge)))],
        ['Resources', list(settingCounts(lobbies, l => known(l.resources)))],
        ['Population', list(settingCounts(lobbies, l => known(l.population)))]
    ].filter(([, text]) => text).map(([label, text]) => `                    <li><strong>${label}:</strong> ${text}</li>`);
    const settings = n >= 2 && facts.length ? `
            <section class="glass-panel seo-panel">
                <h2>Treaty settings in these lobbies</h2>
                <ul class="seo-facts">
${facts.join('\n')}
                </ul>
            </section>` : '';

    const body = `${crumbs.html}
            <section class="glass-panel seo-panel">
                <h1>AoE2 treaty lobbies open now</h1>
                <p class="seo-lead">Every Age of Empires II: DE multiplayer lobby with a treaty, live from the game's lobby list: the treaty length, map, starting age, resources and players of each, and a Join link that opens the lobby in the game. In a treaty game nobody can attack another player until the treaty time runs out, so everyone builds up first.</p>
                <p class="seo-stats"><span><strong>${number(n)}</strong> treaty ${n === 1 ? 'lobby' : 'lobbies'} open</span><span><strong>${number(openCount)}</strong> open lobbies in all</span>${asOf ? `<span>as of <strong>${asOf}</strong></span>` : ''}</p>
                <p><a class="seo-button" href="/?treaty=any">Live treaty lobbies in the lobby list</a></p>
            </section>
            <section class="glass-panel seo-panel">
                <h2>Treaty lobbies you can join</h2>
${listSection}
            </section>${settings}${treatyHistoryHtml(history, now, mapLink)}
            <section class="glass-panel seo-panel">
                <h2>Finding treaty games in Age of Empires II</h2>
                <details>
                    <summary>What is a treaty game?</summary>
                    <p>The lobby's host sets a treaty length in minutes. Until it runs out, players can't attack each other, so a treaty game starts with a long build-up of economy, defences and army. The length is shown on every lobby here and on the lobby cards of the <a href="/">lobby list</a>.</p>
                </details>
                <details>
                    <summary>How do I find treaty lobbies?</summary>
                    <p>This page lists them, and is rebuilt every two minutes. For a live list, open the <a href="/?treaty=any">lobby list with Treaty set to “Has Treaty”</a>: it updates every few seconds, and you can also filter by map, starting age, resources, mods and minimum ELO. Each card shows the treaty length, and <strong>Join Game</strong> opens the lobby in Age of Empires II: DE.</p>
                </details>
                <details>
                    <summary>Can I join a treaty lobby with a password?</summary>
                    <p>Yes, if you know the password: the game asks for it when you join. Lobbies with no free slot are marked Full.</p>
                </details>
            </section>`;

    const description = n
        ? `${number(n)} Age of Empires II: DE treaty ${n === 1 ? 'lobby' : 'lobbies'} open now, with treaty length, map, starting age and resources for each. Join in one click; the lobby list updates live.`
        : 'Age of Empires II: DE treaty lobbies, live: treaty length, map, starting age and resources for each lobby, and one-click join. The lobby list updates live.';
    return page({
        title: `AoE2 Treaty Lobbies – live treaty games to join | ${SITE_NAME}`,
        description: clip(description, 200),
        path,
        indexable: true,
        jsonLd: { '@context': 'https://schema.org', '@graph': [crumbs.jsonLd, { '@type': 'CollectionPage', name: 'AoE2 treaty lobbies open now', url: SITE_URL + path, about: { '@type': 'VideoGame', name: 'Age of Empires II: Definitive Edition' } }] },
        body,
        stylesHref
    });
}

// --- /spectate: the games in progress ------------------------------------------------------------------------------------
// What the home page's Spectate view lists (the server's games in progress), as a page of its own: the highest-rated
// games, the newest lobby games and the busiest maps. Each game links its match page and the game's own spectate link.
const SPECTATE_TOP = 30;   // highest-rated games listed
const SPECTATE_LOBBY = 20; // newest lobby games listed
const SPECTATE_MAPS = 12;  // maps listed by games in progress

// A game's sides: its teams in order, then each player with no team (as server.js's spectateSides)
function gameSides(players) {
    const teams = new Map(), solo = [];
    for (const p of players) {
        if (p.team === null || p.team === undefined) solo.push([p]);
        else if (teams.has(p.team)) teams.get(p.team).push(p);
        else teams.set(p.team, [p]);
    }
    return [...[...teams.keys()].sort((a, b) => a - b).map(t => teams.get(t)), ...solo];
}
const gamePlayers = g => (Array.isArray(g.players) ? g.players : []).filter(p => p && typeof p === 'object');
// "4v4" when every player has a team, else "5 players"
function gameShape(g) {
    const players = gamePlayers(g), sides = gameSides(players);
    if (sides.length >= 2 && players.every(p => p.team !== null && p.team !== undefined)) return sides.map(s => s.length).join('v');
    return `${players.length} player${players.length === 1 ? '' : 's'}`;
}
// The average rating of the game's rated players (each on the game's own ladder), or null with fewer than two
function gameRating(g) {
    const ratings = gamePlayers(g).filter(p => p.kind === 'human' && Number.isFinite(p.rating)).map(p => p.rating);
    return ratings.length >= 2 ? Math.round(ratings.reduce((a, b) => a + b, 0) / ratings.length) : null;
}
const isLobbyGame = g => !g.isRanked && !g.isQuickPlay;
// "Ranked RM 1v1", "Quick Play RM 2v2" (the matchmaking games' own titles) or "Lobby game"
function gameKind(g) {
    if (isLobbyGame(g)) return 'Lobby game';
    return typeof g.title === 'string' && g.title ? g.title : g.isRanked ? 'Ranked' : 'Quick Play';
}
// "Name (1850, Mayans)": the rating and civ when known; a game that hides civs never shows them
function gamePlayerHtml(p, g) {
    if (p.kind !== 'human') return 'AI';
    const facts = [Number.isFinite(p.rating) ? String(Math.round(p.rating)) : '', !g.civsHidden && typeof p.civ === 'string' ? esc(p.civ) : ''].filter(Boolean);
    return esc(clip(String(p.name || 'Player'), 30)) + (facts.length ? ` (${facts.join(', ')})` : '');
}
function gameItem(g, mapLink, isMatchId) {
    const players = gamePlayers(g), sides = gameSides(players);
    const map = lobbyMapName(g);
    const head = isLobbyGame(g) ? clip(lobbyTitle(g.title), 80)
        : players.length === 2 ? `${clip(String(players[0].name || 'Player'), 30)} vs ${clip(String(players[1].name || 'Player'), 30)}`
        : `${map} ${gameShape(g)}`;
    const rating = gameRating(g);
    const started = Number.isFinite(g.startTime) ? new Date(g.startTime * 1000).toISOString().slice(11, 16) : '';
    const facts = [
        mapNameHtml(map, mapLink),
        esc(isLobbyGame(g) ? `Lobby game, ${gameShape(g)}` : gameKind(g)),
        rating !== null ? `average rating ${rating}` : '',
        started ? `started ${started} UTC` : '',
        g.server ? esc(g.server) : ''
    ].filter(Boolean).join(' · ');
    const id = String(g.id);
    const actions = isMatchId(id)
        ? `<a class="seo-join" href="/spectate/${esc(id)}">Details</a> <a class="seo-join" href="aoe2de://1/${esc(id)}" title="Opens Age of Empires II: DE as a spectator">Watch</a>` : '';
    const matchup = sides.map(s => s.map(p => gamePlayerHtml(p, g)).join(', ')).join(' <strong>vs</strong> ');
    return `                    <li><span class="seo-lobby-title">${esc(head)}</span> <span class="seo-lobby-facts">${facts}</span> ${actions}
                        <div class="seo-lobby-facts">${matchup}</div></li>`;
}

// games: the games in progress (none when the list isn't current); at: when the list was built (ms)
function renderSpectatePage({ games, at, mapLink, stylesHref, isMatchId }) {
    const path = '/spectate';
    const crumbs = breadcrumbs([{ name: 'Lobbies', path: '/' }, { name: 'Spectate', path }]);
    const asOf = at ? `${new Date(at).toISOString().slice(11, 16)} UTC` : '';
    const n = games.length;
    const ranked = games.filter(g => g.isRanked).length, quick = games.filter(g => g.isQuickPlay).length;
    const lobbyGames = games.filter(isLobbyGame);
    const top = games.map(g => [g, gameRating(g)]).filter(([, r]) => r !== null).sort((a, b) => b[1] - a[1] || b[0].startTime - a[0].startTime)
        .slice(0, SPECTATE_TOP).map(([g]) => g);
    const newest = [...lobbyGames].sort((a, b) => b.startTime - a.startTime).slice(0, SPECTATE_LOBBY);
    const maps = settingCounts(games, lobbyMapName).slice(0, SPECTATE_MAPS);
    const liveLink = '<a href="/?view=spectate">live Spectate list</a>';

    const section = (title, list, note) => !list.length ? '' : `
            <section class="glass-panel seo-panel">
                <h2>${title}</h2>
                <ul class="seo-lobbies">
${list.map(g => gameItem(g, mapLink, isMatchId)).join('\n')}
                </ul>
                <p class="seo-note">${note}</p>
            </section>`;
    const lists = n
        ? section('Highest-rated AoE2 games in progress', top, `The ${top.length} games with the highest average rating, of ${number(n)} in progress${asOf ? ` as of ${asOf}` : ''}. Each rating is the player's rating on the game's own ladder. The ${liveLink} has them all, with search and filters.`)
            + section('Lobby games you can watch', newest, `The newest of ${number(lobbyGames.length)} lobby ${lobbyGames.length === 1 ? 'game' : 'games'} in progress: games from public lobbies that allow spectators, listed from the moment the lobby launches.`)
            + (maps.length < 2 ? '' : `
            <section class="glass-panel seo-panel">
                <h2>Maps being played now</h2>
                <ul class="seo-facts">
${maps.map(([map, count]) => `                    <li>${mapNameHtml(map, mapLink)}: ${number(count)} ${count === 1 ? 'game' : 'games'} in progress</li>`).join('\n')}
                </ul>
            </section>`)
        : `
            <section class="glass-panel seo-panel">
                <h2>Games in progress</h2>
                <p>No game in progress is listed right now. The ${liveLink} shows games the moment they start.</p>
            </section>`;

    const body = `${crumbs.html}
            <section class="glass-panel seo-panel">
                <h1>AoE2 live games to spectate</h1>
                <p class="seo-lead">Age of Empires II: DE games in progress that you can watch: ranked and Quick Play games, and games from public lobbies that allow spectators. Each game shows its map, its players with their ratings and civilizations, and a Watch link that opens it in the game as a spectator.</p>
                ${n ? `<p class="seo-stats"><span><strong>${number(n)}</strong> ${n === 1 ? 'game' : 'games'} in progress</span><span><strong>${number(ranked)}</strong> ranked</span><span><strong>${number(quick)}</strong> Quick Play</span><span><strong>${number(lobbyGames.length)}</strong> from lobbies</span>${asOf ? `<span>as of <strong>${asOf}</strong></span>` : ''}</p>` : ''}
                <p><a class="seo-button" href="/?view=spectate">Open the live Spectate list</a></p>
            </section>${lists}
            <section class="glass-panel seo-panel">
                <h2>Spectating Age of Empires II games</h2>
                <details>
                    <summary>How do I spectate an AoE2 game?</summary>
                    <p>Press <strong>Watch</strong> on a game. Your browser opens Age of Empires II: DE and joins that game as a spectator; the game needs to be installed and you need to be signed in. <strong>Details</strong> opens the game's own page on this site, with a link you can share.</p>
                </details>
                <details>
                    <summary>Why does a game start late when I spectate?</summary>
                    <p>A game can have a spectator delay, so that players can't watch their own game to scout. Spectators then see the game that many minutes behind. In the ${liveLink}, the Spectate button of a game that has just started shows a countdown until its delay has passed.</p>
                </details>
                <details>
                    <summary>Which games are listed?</summary>
                    <p>Ranked and Quick Play games in progress, and games from public lobbies that allow spectators. This page is rebuilt every two minutes and shows the highest-rated games and the newest lobby games; the ${liveLink} updates by itself and has every game, with search by player, map or title, filters by game type and server, and sorting. Quick Play has a rating of its own that the live data doesn't include, so Quick Play games show no ratings.</p>
                </details>
                <details>
                    <summary>Can I watch a game after it has ended?</summary>
                    <p>Yes. A finished game's page shows the winner and the rating changes, and the <a href="/replay">replay viewer</a> plays the game back in your browser from its replay file, with no game needed.</p>
                </details>
                <details>
                    <summary>Can I get an alert when a player starts a game?</summary>
                    <p>Yes. Press the star next to a player's name in the ${liveLink} or on a game's page to follow them. While AoE2Lobby.online is open in a tab, you get an alert when they start a game you can watch.</p>
                </details>
                <p>Looking for a game to play instead? The <a href="/">AoE2 lobby browser</a> lists every open lobby, and <a href="/treaty-lobbies">treaty lobbies</a> have a page of their own.</p>
            </section>`;

    const description = n
        ? `${number(n)} Age of Empires II: DE games in progress to spectate now: ranked, Quick Play and lobby games, with every player's rating and civilization. Watch in game in one click.`
        : 'Age of Empires II: DE games in progress to spectate: ranked, Quick Play and lobby games, with every player\'s rating and civilization. Watch in game in one click.';
    return page({
        title: `AoE2 Spectate – live Age of Empires 2 games to watch | ${SITE_NAME}`,
        description: clip(description, 200),
        path,
        indexable: true,
        jsonLd: { '@context': 'https://schema.org', '@graph': [crumbs.jsonLd, { '@type': 'CollectionPage', name: 'AoE2 live games to spectate', url: SITE_URL + path, about: { '@type': 'VideoGame', name: 'Age of Empires II: Definitive Edition' } }] },
        body,
        stylesHref
    });
}

// /maps/<slug>: the map's numbers, its open lobbies (lobbies: the current list, already narrowed to this map), its
// TOP_PLAYERS most frequent players and links to other busy maps
function renderMapPage({ map, slug, rank, since, players, lobbies, lobbiesAt, related, slugOf, stylesHref, isMatchId }) {
    const name = map.name;
    const path = mapPath(slug);
    const crumbs = breadcrumbs([{ name: 'Lobbies', path: '/' }, { name: 'Maps', path: '/maps/' }, { name, path }]);
    const sinceText = since ? ` since ${date(since)}` : '';
    const place = rank === 1 ? 'the busiest map' : rank > 1 ? `the ${ordinal(rank)} busiest map` : 'one of the maps';
    const lead = `${esc(name)} is ${place} in the Age of Empires II: DE multiplayer lobbies we track. ` +
        `${number(map.lobbies)} ${esc(name)} ${map.lobbies === 1 ? 'lobby has' : 'lobbies have'} been opened${sinceText}, with ${number(map.players)} different ${map.players === 1 ? 'player' : 'players'}. ` +
        `Below are the ${esc(name)} lobbies open right now and the players who join its lobbies most often.`;

    const open = lobbies.slice(0, OPEN_LOBBIES);
    const asOf = lobbiesAt ? ` As of ${new Date(lobbiesAt).toISOString().slice(11, 16)} UTC.` : '';
    const lobbySection = open.length
        ? `                <ul class="seo-lobbies">
${open.map(l => lobbyItem(l, isMatchId)).join('\n')}
                </ul>
                <p class="seo-note">${lobbies.length > open.length ? `${number(lobbies.length)} open, the first ${open.length} shown.` : ''}${asOf} The <a href="/">lobby list</a> updates live.</p>`
        : `                <p>No ${esc(name)} lobby is open right now.${asOf} The <a href="/">lobby list</a> updates live, so check it for new ones.</p>`;

    const rows = players.map((p, i) => {
        const s = mainLadder(p.allStats);
        const rating = s && s.rating != null ? `${number(s.rating)} <small>${esc(LADDER_NAMES[s.ladder] || 'ladder ' + s.ladder)}</small>` : '–';
        const games = s ? number(s.games) : '–';
        const winp = s && s.games > 0 && s.winp != null ? `${s.winp}%` : '–';
        const nameHtml = Number.isInteger(p.id) && p.id > 0
            ? `<a href="https://www.aoe2insights.com/user/relic/${p.id}" target="_blank" rel="nofollow noopener" title="AoE2Insights profile">${esc(p.name)}</a>`
            : esc(p.name);
        const value = v => (typeof v === 'number' && Number.isFinite(v) ? v : '');
        return `                    <tr>
                        <td class="seo-num">${i + 1}</td>
                        <td class="seo-player">${nameHtml}</td>
                        <td class="seo-num" data-v="${value(p.count)}">${number(p.count)}</td>
                        <td class="seo-num" data-v="${s ? value(s.rating) : ''}">${rating}</td>
                        <td class="seo-num" data-v="${s ? value(s.games) : ''}">${games}</td>
                        <td class="seo-num" data-v="${s && s.games > 0 ? value(s.winp) : ''}">${winp}</td>
                        <td class="seo-date" data-v="${value(p.lastSeen)}">${p.lastSeen ? date(p.lastSeen) : ''}</td>
                    </tr>`;
    }).join('\n');
    const playersSection = players.length
        ? `                <p>The ${players.length === 1 ? 'player' : `${number(players.length)} players`} seen in the most ${esc(name)} lobbies${sinceText}. A player counts once per lobby. Rating, games and win rate are for each player's most played ladder, as last seen in a lobby.</p>
                <div class="seo-table-wrap">
                <table class="seo-table seo-players" data-sortable>
                    <thead><tr><th class="seo-num" data-sort="num" data-sort-asc>#</th><th data-sort="text">Player</th><th class="seo-num" data-sort="num" aria-sort="descending">Lobbies</th><th class="seo-num" data-sort="num">Rating</th><th class="seo-num" data-sort="num">Games</th><th class="seo-num" data-sort="num">Win rate</th><th data-sort="num">Last seen</th></tr></thead>
                    <tbody>
${rows}
                    </tbody>
                </table>
                </div>`
        : `                <p>Nobody has been seen in ${esc(name)} lobbies so far.</p>`;

    const relatedLinks = related.filter(m => m.name !== name && slugOf.has(m.name)).slice(0, RELATED_MAPS)
        .map(m => `<a href="${esc(mapPath(slugOf.get(m.name)))}">${esc(m.name)}</a>`).join(' · ');
    const allLink = `/?map=${encodeURIComponent(name)}`;

    const body = `${crumbs.html}
            <section class="glass-panel seo-panel">
                <h1>${esc(name)}: AoE2 lobbies and regular players</h1>
                <p class="seo-lead">${lead}</p>
                <p class="seo-stats"><span><strong>${number(map.lobbies)}</strong> lobbies</span><span><strong>${number(map.players)}</strong> players</span><span><strong>${lobbies.length}</strong> open now</span>${map.last ? `<span>last lobby <strong>${date(map.last)}</strong></span>` : ''}</p>
                <p><a class="seo-button" href="${esc(allLink)}">All ${number(map.players)} players in the Maps tab</a></p>
            </section>
            <section class="glass-panel seo-panel">
                <h2>${esc(name)} lobbies open now</h2>
${lobbySection}
            </section>
            <section class="glass-panel seo-panel">
                <h2>Who plays ${esc(name)} most</h2>
${playersSection}
                ${map.players > players.length ? `<p><a href="${esc(allLink)}">See all ${number(map.players)} players</a>, sorted by rating, win rate, games or who's in a lobby now, in the Maps tab.</p>` : ''}
            </section>
            <section class="glass-panel seo-panel">
                <h2>Other busy maps</h2>
                <p class="seo-links">${relatedLinks}</p>
                <p><a href="/maps/">All busy maps</a></p>
            </section>`;

    const description = `${number(map.players)} players in ${number(map.lobbies)} ${name} lobbies${sinceText}: who plays ${name} most in Age of Empires II: DE, their ratings and win rates, and the ${name} lobbies open now.`;
    return page({
        title: `${clip(name, 40)} – AoE2 lobbies and players | ${SITE_NAME}`,
        description: clip(description, 200),
        path,
        indexable: isIndexable(map),
        jsonLd: { '@context': 'https://schema.org', '@graph': [crumbs.jsonLd] },
        body,
        stylesHref,
        chat: { room: slug, name: map.name } // the map's own chat room
    });
}

// /mods: pv's published mods, last updated first, each with what it changes and the lobbies and games using it now.
// mods: [{ id, name, summary, tag, version, created, updated, fileSize, downloads, installs, ratings, link, thumb,
// lobbies: [lobby list entries], games: [{ id, map, startTime, players }] }]; readAt: when the numbers were read.
function renderModsPage({ author, readAt, mods, lobbiesAt, stylesHref, isMatchId }) {
    const path = '/mods';
    const title = `Mods by ${author}`;
    const crumbs = breadcrumbs([{ name: 'Lobbies', path: '/' }, { name: title, path }]);
    const day = iso => { const t = Date.parse(iso || ''); return isNaN(t) ? '' : date(t); };
    const total = mods.reduce((n, m) => n + (m.downloads || 0), 0);
    const inUse = mods.filter(m => m.lobbies.length || m.games.length);
    const asOf = lobbiesAt ? ` As of ${new Date(lobbiesAt).toISOString().slice(11, 16)} UTC.` : '';
    const lobbyLine = l => {
        const filled = (Array.isArray(l.players) ? l.players.length : 0) + (Number(l.aiSlots) || 0);
        const max = Number(l.maxPlayers) || 8;
        const action = l.isPasswordProtected ? '<span class="seo-tag">Password</span>'
            : l.isPlaying || filled >= max ? '<span class="seo-tag">Full</span>'
            : isMatchId(String(l.id)) ? `<a class="seo-join" href="aoe2de://0/${esc(l.id)}">Join</a>` : '';
        return `<li><span class="mod-live-dot" aria-hidden="true"></span>Lobby <span class="seo-lobby-title">${esc(clip(l.title || 'Age of Empires II Game', 70))}</span> <span class="seo-lobby-facts">${filled}/${max} players${l.map ? ` · ${esc(l.map)}` : ''}</span> ${action}</li>`;
    };
    const gameLine = g => {
        const mins = Math.max(0, Math.floor((Date.now() / 1000 - g.startTime) / 60));
        return `<li><span class="mod-live-dot mod-live-game" aria-hidden="true"></span>Game on ${esc(g.map)} <span class="seo-lobby-facts">${g.players} ${g.players === 1 ? 'player' : 'players'} · started ${mins < 1 ? 'just now' : `${mins} min ago`}</span> ` +
            `<a class="seo-join" href="aoe2de://1/${esc(g.id)}" title="Opens Age of Empires II: DE as a spectator">Spectate</a> <a href="/spectate/${esc(g.id)}">Details</a></li>`;
    };
    const card = (m, i) => {
        const link = esc(m.link);
        const live = [...m.lobbies.map(lobbyLine), ...m.games.map(gameLine)];
        const text = String(m.summary || '').split(/\n{2,}/).map(p => p.trim()).filter(Boolean).map(p => `<p>${esc(p)}</p>`).join('');
        const facts = [m.tag, m.version && `v${m.version}`, m.fileSize ? `${(m.fileSize / 1048576).toFixed(1)} MB` : '',
            m.created && `created ${day(m.created)}`, `ID ${m.id}`].filter(Boolean).map(esc).join(' · ');
        return `                <article class="mod-card" id="mod-${m.id}">
                    ${m.thumb ? `<a class="mod-card-thumb" href="${link}" target="_blank" rel="noopener noreferrer" tabindex="-1" aria-hidden="true"><img src="${esc(m.thumb)}" alt="" width="256" height="144"${i >= 4 ? ' loading="lazy"' : ''}></a>` : ''}
                    <div class="mod-card-body">
                        <h3 class="mod-card-name"><a href="${link}" target="_blank" rel="noopener noreferrer">${esc(m.name)}</a></h3>
                        <p class="mod-card-meta">${number(m.downloads)} ${m.downloads === 1 ? 'download' : 'downloads'} · ${number(m.installs)} ${m.installs === 1 ? 'install' : 'installs'}${m.ratings ? ` · ${number(m.ratings)} ${m.ratings === 1 ? 'rating' : 'ratings'}` : ''}${m.updated ? ` · updated ${day(m.updated)}` : ''}</p>
                        ${live.length ? `<ul class="mod-card-live">${live.join('')}</ul>` : ''}
                        <div class="mod-card-text">${text}</div>
                        <p class="mod-card-facts">${facts} · <a href="${link}" target="_blank" rel="noopener noreferrer">Open on ageofempires.com</a></p>
                    </div>
                </article>`;
    };
    const inUseSection = inUse.length
        ? `                <ul class="mod-card-live">
${inUse.flatMap(m => [...m.lobbies.map(l => lobbyLine(l).replace('<li>', `<li><a class="mod-in-use-name" href="#mod-${m.id}">${esc(m.name)}</a>: `)), ...m.games.map(g => gameLine(g).replace('<li>', `<li><a class="mod-in-use-name" href="#mod-${m.id}">${esc(m.name)}</a>: `))]).join('\n')}
                </ul>
                <p class="seo-note">${asOf} The <a href="/">lobby list</a> updates live.</p>`
        : `                <p>None of these mods is in an open lobby or a game in progress right now.${asOf}</p>`;
    const body = `${crumbs.html}
            <section class="glass-panel seo-panel">
                <h1>${esc(title)}</h1>
                <p class="seo-lead">Every Age of Empires II: DE mod ${esc(author)} has published on ageofempires.com, last updated first, with what each one changes and the lobbies and games using it right now. To play one, subscribe to it in the game's Mods menu, then pick it as the data mod when you host a lobby.</p>
                <p class="seo-stats"><span><strong>${number(mods.length)}</strong> mods</span><span><strong>${number(total)}</strong> downloads</span><span><strong>${number(inUse.length)}</strong> in use now</span></p>
            </section>
            <section class="glass-panel seo-panel">
                <h2>In use now</h2>
${inUseSection}
            </section>
            <section class="glass-panel seo-panel">
                <h2>All ${number(mods.length)} mods</h2>
                <div class="mod-cards">
${mods.map(card).join('\n')}
                </div>
                <p class="seo-note">Downloads and installs as listed on ageofempires.com${readAt ? ` on ${day(readAt)}` : ''}. A mod's page there needs a free sign-in.</p>
            </section>`;
    return page({
        title: `${title} – Age of Empires II: DE mods | ${SITE_NAME}`,
        description: clip(`${number(mods.length)} Age of Empires II: DE mods by ${author}: 2x2 farms, bigger houses, flying Trade Carts, passable military buildings and more. What each changes, downloads, and the lobbies using them now.`, 200),
        path,
        indexable: mods.length > 0,
        jsonLd: { '@context': 'https://schema.org', '@graph': [crumbs.jsonLd] },
        body,
        stylesHref
    });
}

function renderNotFound({ stylesHref }) {
    const body = `            <section class="glass-panel seo-panel">
                <h1>Map not found</h1>
                <p>No map has this address. It may have been renamed, or not been seen in a lobby yet.</p>
                <p><a href="/maps/">All busy maps</a> · <a href="/">Live lobbies</a></p>
            </section>`;
    return page({ title: `Map not found | ${SITE_NAME}`, description: 'No map has this address.', path: '/maps/', indexable: false, jsonLd: { '@context': 'https://schema.org', '@type': 'WebPage' }, body, stylesHref });
}

// urls: [{ path, lastmod (ms or null) }]
function renderSitemap(urls) {
    const items = urls.map(u => `    <url>
        <loc>${esc(SITE_URL + u.path)}</loc>${u.lastmod ? `
        <lastmod>${isoDate(u.lastmod)}</lastmod>` : ''}
    </url>`).join('\n');
    return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${items}
</urlset>
`;
}

// The home page's links to the busiest indexable maps (they read after "Each busy map has a page of its own")
function popularMapsHtml(list, slugOf, count = 12) {
    const maps = list.filter(m => isIndexable(m) && slugOf.has(m.name)).slice(0, count);
    if (maps.length < 2) return '';
    const links = maps.map(m => `<a href="${esc(mapPath(slugOf.get(m.name)))}">${esc(m.name)}</a>`);
    return `, such as ${links.slice(0, -1).join(', ')} and ${links[links.length - 1]}`;
}

module.exports = {
    SITE_URL, INDEX_MIN_PLAYERS, INDEX_MIN_LOBBIES, TOP_PLAYERS,
    mapSlug, slugIndex, isIndexable, mapPath, mainLadder,
    renderMapsIndex, renderMapPage, renderModsPage, renderNotFound, renderSitemap, popularMapsHtml, lobbySnapshotHtml,
    renderTreatyPage, renderSpectatePage, treatyMinutes, TREATY_HISTORY_MS
};
