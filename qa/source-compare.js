// QA: our live lobby and Spectate lists side by side with aoe2lobby.com's, read at the same moment, field by field.
// Reads aoe2lobby.com's two public sockets (the lobby and spectate lists and every ladder's ratings) for WAIT_MS, then
// our /api/lobbies, /api/spectate and the detail of up to DETAIL_MAX shared games, and writes every difference.
// Usage: node qa/source-compare.js [reportDir] [ourBase]   (Node 22+; ourBase https://aoe2lobby.online by default)
// Prints a summary; writes <reportDir>/source-compare.json with every difference and both sides' raw data.
const fs = require('fs');
const path = require('path');

const REPORT_DIR = process.argv[2] || '.';
const BASE = (process.argv[3] || 'https://aoe2lobby.online').replace(/\/+$/, '');
const WAIT_MS = 25000;
const DETAIL_MAX = 60;
// Every ladder aoe2lobby.com's sockets send: console RM/EW 15-18, Return of Rome 25/26, RBW El Reinado 27/28 (5, Battle
// Royale, and 29/30, RBW Londinium, it doesn't send: kept as a canary)
// Note: its data host blocks addresses that read it a lot (the server on 28 Nov 2026, this PC on 29 Nov): run this rarely.
const LADDERS = ['0', '1', '2', '3', '4', '5', '13', '14', '15', '16', '17', '18', '25', '26', '27', '28', '29', '30'];
const OUR_LADDERS = ['0', '1', '2', '3', '4', '13', '14', '15', '16', '17', '18', '25', '26', '27', '28'];
const STAT_FIELDS = ['rating', 'games', 'wins', 'streak', 'highest'];
// The readable names server.js shows for aoe2lobby.com's Azure region labels (as in qa/settings-compare.js)
const REGION_NAMES = {
    brazilsouth: 'Brazil', australiasoutheast: 'Australia', ukwest: 'UK', southeastasia: 'Southeast Asia',
    westeurope: 'West Europe', westus3: 'US West', koreacentral: 'Korea', centralindia: 'India',
    eastus: 'US East', chilecentral: 'Chile', southcentralus: 'US South Central'
};
const CIV_LABEL_FIXES = { Aztec: 'Aztecs', OldPersians: 'Persians', OldRomans: 'Romans', LacViet: 'Lac Viet' };

function readSocket(ctx) {
    return new Promise((resolve) => {
        const state = { schema: null, matches: {}, elo: {}, observers: {}, messages: 0, error: null, removed: 0 };
        let ws;
        try { ws = new WebSocket(`wss://data.aoe2lobby.com/ws/${ctx}/`); } catch (e) { state.error = e.message; return resolve(state); }
        const done = () => { try { ws.close(); } catch (e) { } resolve(state); };
        const timer = setTimeout(done, WAIT_MS);
        ws.onerror = (e) => { state.error = String(e.message || e.type); clearTimeout(timer); done(); };
        ws.onopen = () => ws.send(JSON.stringify({ action: 'subscribe', type: 'elotypes', context: ctx, ids: LADDERS }));
        ws.onmessage = (msg) => {
            let data;
            try { data = JSON.parse(msg.data); } catch (e) { return; }
            state.messages++;
            if (data.schema) state.schema = data.schema;
            const all = data[`${ctx}_match_all`];
            if (all && typeof all === 'object') state.matches = { ...all };
            const upd = data[`${ctx}_match_update`];
            if (upd && typeof upd === 'object') for (const [id, m] of Object.entries(upd)) state.matches[id] = m;
            const rem = data[`${ctx}_match_remove`];
            if (rem && typeof rem === 'object') for (const id of Object.values(rem)) { if (state.matches[id]) { delete state.matches[id]; state.removed++; } }
            const obs = data[`${ctx}_observers_update`];
            if (obs && typeof obs === 'object') Object.assign(state.observers, obs);
            const elo = data[`${ctx}_elo_update`];
            if (elo && typeof elo === 'object') for (const [t, players] of Object.entries(elo)) Object.assign(state.elo[t] ||= {}, players);
        };
    });
}

async function getJson(url) {
    const r = await fetch(url, { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
    return r.json();
}

const label = (schema, field, value) => (value === null || value === undefined) ? null : (schema?.[field]?.[String(value)] ?? null);
const civLabel = (schema, id) => { const l = label(schema, 'civilization', id); return l ? (CIV_LABEL_FIXES[l] || l) : null; };
const same = (a, b) => String(a ?? '') === String(b ?? '');

(async () => {
    const started = Date.now();
    const [lobbyFeed, specFeed] = await Promise.all([readSocket('lobby'), readSocket('spectate')]);
    const [ourLobbies, ourSpec] = await Promise.all([getJson(`${BASE}/api/lobbies`), getJson(`${BASE}/api/spectate`)]);
    const schema = lobbyFeed.schema || specFeed.schema;
    const diffs = []; // every difference: { area, kind, id, ... }
    const add = (d) => diffs.push(d);
    const tally = {};
    const count = (k, n = 1) => { tally[k] = (tally[k] || 0) + n; };

    // ---------- Lobbies ----------
    const theirL = new Map(Object.values(lobbyFeed.matches).map(m => [String(m.matchid), m]));
    const ourL = new Map((ourLobbies.matches || []).map(m => [String(m.id), m]));
    for (const [id, t] of theirL) {
        if (ourL.has(id)) continue;
        const humans = Object.values(t.slots || {}).filter(s => s && s.profileid).length;
        add({ area: 'lobby', kind: 'theirs-only', id, title: t.description, humans, password: t.password, observable: t.observable, created: t.created_time ? Math.round(started / 1000 - t.created_time) + 's ago' : null, slotsTaken: t.slots_taken, slotsTotal: t.slots_total });
        count('lobby theirs-only');
    }
    for (const [id, o] of ourL) {
        if (theirL.has(id)) continue;
        add({ area: 'lobby', kind: 'ours-only', id, title: o.title, players: (o.players || []).length, lastSeenAgo: o.lastSeen ? Math.round((started - o.lastSeen) / 1000) + 's' : null, isPlaying: o.isPlaying });
        count('lobby ours-only');
    }
    const SETTINGS = [['matchType', 'mode', 'label'], ['mapSize', 'size', 'label'], ['population', 'population', 'raw'], ['speed', 'speed', 'label'],
        ['startingAge', 'starting_age', 'label'], ['resources', 'resources', 'label'], ['treaty', 'treaty_length', 'raw'], ['modInfo', 'data_mod', 'mod'],
        ['server', 'server', 'region'], ['map', 'map_name', 'map'], ['title', 'description', 'raw'], ['isPasswordProtected', 'password', 'raw']];
    const expect = (kind, field, value, t) => {
        if (kind === 'mod') return value || 'No Mods';
        if (kind === 'label') return label(schema, field, value) ?? String(value);
        if (kind === 'region') { const raw = label(schema, field, value); return REGION_NAMES[raw] ?? String(raw); }
        if (kind === 'map') return label(schema, 'mapid', t.mapid) ?? value;
        return value;
    };
    let lobbiesCompared = 0, lobbyPlayersCompared = 0;
    for (const [id, o] of ourL) {
        const t = theirL.get(id);
        if (!t) continue;
        lobbiesCompared++;
        for (const [ourKey, theirKey, kind] of SETTINGS) {
            const want = expect(kind, theirKey, t[theirKey], t);
            if (!same(o[ourKey], want)) { add({ area: 'lobby', kind: 'setting', field: ourKey, id, ours: o[ourKey], theirs: want, theirsRaw: t[theirKey] }); count(`lobby setting ${ourKey}`); }
        }
        const theirSlots = Object.values(t.slots || {}).filter(s => s && s.profileid);
        const ourPlayers = new Map((o.players || []).filter(p => +p.id > 0).map(p => [String(p.id), p]));
        const theirIds = new Set(theirSlots.map(s => String(s.profileid)));
        for (const s of theirSlots) {
            const pid = String(s.profileid);
            const p = ourPlayers.get(pid);
            if (!p) { add({ area: 'lobby', kind: 'player theirs-only', id, pid, name: s.name }); count('lobby player theirs-only'); continue; }
            lobbyPlayersCompared++;
            if (!same(p.name, s.name)) { add({ area: 'lobby', kind: 'player name', id, pid, ours: p.name, theirs: s.name }); count('lobby player name'); }
            const civ = s.civilization === null || s.civilization === undefined ? null : civLabel(schema, s.civilization);
            if (!same(p.civ || null, civ)) { add({ area: 'lobby', kind: 'player civ', id, pid, ours: p.civ, theirs: civ, theirsRaw: s.civilization, hidden: t.hide_civilizations }); count('lobby player civ'); }
            if (!!p.steamProfile !== !!s.steam_profile) { add({ area: 'lobby', kind: 'player steam link', id, pid, ours: p.steamProfile || null, theirs: s.steam_profile || null }); count('lobby player steam link'); }
            for (const ladder of LADDERS) {
                const th = lobbyFeed.elo[ladder]?.[pid] || null, ou = p.allStats?.[ladder] || null;
                if (!th && !ou) continue;
                if (!OUR_LADDERS.includes(ladder)) { if (th) count(`lobby ladder ${ladder} (not offered by us)`); continue; }
                if (th && !ou) { add({ area: 'lobby', kind: 'rating missing', ladder, id, pid, name: s.name, theirs: th }); count(`lobby rating missing ladder ${ladder}`); continue; }
                if (ou && !th) { count(`lobby rating ours-only ladder ${ladder}`); continue; }
                const fields = STAT_FIELDS.filter(f => !same(ou[f], th[f]));
                if (fields.length) { add({ area: 'lobby', kind: 'rating differs', ladder, id, pid, name: s.name, fields, ours: ou, theirs: th }); count(`lobby rating differs ladder ${ladder}`); for (const f of fields) count(`lobby rating field ${f}`); }
                else count(`lobby rating same ladder ${ladder}`);
            }
        }
        for (const [pid, p] of ourPlayers) if (!theirIds.has(pid)) { add({ area: 'lobby', kind: 'player ours-only', id, pid, name: p.name }); count('lobby player ours-only'); }
    }

    // ---------- Spectate ----------
    const theirS = new Map(Object.values(specFeed.matches).map(m => [String(m.matchid), m]));
    const ourS = new Map((ourSpec.games || []).map(g => [String(g.id), g]));
    const specKind = (t) => t.match_typeid === 0 ? 'custom' : 'matchmaking';
    const ourKind = (g) => g.isRanked || g.isQuickPlay ? 'matchmaking' : 'custom';
    for (const [id, t] of theirS) {
        if (ourS.has(id)) { count(`spectate both ${specKind(t)}`); continue; }
        add({ area: 'spectate', kind: 'theirs-only', id, type: t.match_typeid, sort: specKind(t), title: t.description, startedAgo: t.start_time ? Math.round(started / 1000 - t.start_time) + 's' : null, observable: t.observable, delay: t.observer_delay, humans: Object.values(t.slots || {}).filter(s => s && s.profileid).length });
        count(`spectate theirs-only ${specKind(t)}`);
    }
    for (const [id, g] of ourS) {
        if (theirS.has(id)) continue;
        add({ area: 'spectate', kind: 'ours-only', id, sort: ourKind(g), title: g.title, startedAgo: g.startTime ? Math.round(started / 1000 - g.startTime) + 's' : null, map: g.map, humans: g.players.filter(p => p.kind === 'human').length });
        count(`spectate ours-only ${ourKind(g)}`);
    }
    const detailIds = [];
    for (const [id, g] of ourS) {
        const t = theirS.get(id);
        if (!t) continue;
        const map = label(schema, 'mapid', t.mapid) ?? t.map_name;
        if (!same(g.map, map)) { add({ area: 'spectate', kind: 'map', id, ours: g.map, theirs: map, theirsRaw: [t.mapid, t.map_name] }); count('spectate map'); }
        const humans = Object.values(t.slots || {}).filter(s => s && s.profileid);
        const ais = Object.values(t.slots || {}).filter(s => s && s.status === 2).length;
        if (ais !== g.players.filter(p => p.kind === 'ai').length) { add({ area: 'spectate', kind: 'ai count', id, ours: g.players.filter(p => p.kind === 'ai').length, theirs: ais }); count('spectate ai count'); }
        const ourP = new Map(g.players.filter(p => p.kind === 'human').map(p => [String(p.id), p]));
        for (const s of humans) {
            const pid = String(s.profileid), p = ourP.get(pid);
            if (!p) { add({ area: 'spectate', kind: 'player theirs-only', id, pid, name: s.name }); count('spectate player theirs-only'); continue; }
            count('spectate players compared');
            if (!same(p.name, s.name)) { add({ area: 'spectate', kind: 'player name', id, pid, ours: p.name, theirs: s.name }); count('spectate player name'); }
            const civ = civLabel(schema, s.civilization);
            if (!same(p.civ, civ)) { add({ area: 'spectate', kind: 'player civ', id, pid, ours: p.civ, theirs: civ, theirsRaw: s.civilization, hidden: t.hide_civilizations }); count('spectate player civ'); }
            const team = Number.isInteger(s.team) && s.team >= 2 && s.team <= 5 ? s.team - 1 : null;
            if (!same(p.team, team)) { add({ area: 'spectate', kind: 'player team', id, pid, ours: p.team, theirs: team, theirsRaw: s.team }); count('spectate player team'); }
            const color = Number.isInteger(s.color) && s.color >= 0 && s.color <= 7 ? s.color + 1 : null;
            if (!same(p.color, color)) { add({ area: 'spectate', kind: 'player color', id, pid, ours: p.color, theirs: color, theirsRaw: s.color }); count('spectate player color'); }
            for (const ladder of OUR_LADDERS) {
                const th = specFeed.elo[ladder]?.[pid]?.rating ?? null, ou = p.ratings?.[ladder] ?? null;
                if (th === null && ou === null) continue;
                if (ou === null) { add({ area: 'spectate', kind: 'rating missing', ladder, id, pid, name: s.name, theirs: specFeed.elo[ladder][pid] }); count(`spectate rating missing ladder ${ladder}`); continue; }
                if (th === null) { count(`spectate rating ours-only ladder ${ladder}`); continue; }
                if (!same(ou, th)) { add({ area: 'spectate', kind: 'rating differs', ladder, id, pid, name: s.name, ours: ou, theirs: th }); count(`spectate rating differs ladder ${ladder}`); }
                else count(`spectate rating same ladder ${ladder}`);
            }
        }
        for (const [pid, p] of ourP) if (!humans.some(s => String(s.profileid) === pid)) { add({ area: 'spectate', kind: 'player ours-only', id, pid, name: p.name }); count('spectate player ours-only'); }
        if (detailIds.length < DETAIL_MAX) detailIds.push(id);
    }
    // Per-ladder stats (games, wins, streak, highest) are on the detail only
    for (const id of detailIds) {
        let d;
        try { d = await getJson(`${BASE}/api/spectate/${id}`); } catch (e) { count('spectate detail failed'); continue; }
        const g = d.game || d;
        for (const p of (g.players || []).filter(p => p.kind === 'human')) {
            for (const ladder of OUR_LADDERS) {
                const th = specFeed.elo[ladder]?.[String(p.id)], ou = p.stats?.[ladder];
                if (!th || !ou) continue;
                const fields = ['games', 'wins', 'streak', 'highest'].filter(f => !same(ou[f], th[f]));
                if (fields.length) { add({ area: 'spectate', kind: 'stats differ', ladder, id, pid: p.id, name: p.name, fields, ours: ou, theirs: th }); count(`spectate stats differ ladder ${ladder}`); for (const f of fields) count(`spectate stats field ${f}`); }
                else count(`spectate stats same ladder ${ladder}`);
            }
        }
    }

    const report = {
        at: new Date(started).toISOString(), base: BASE,
        feeds: { lobby: { error: lobbyFeed.error, messages: lobbyFeed.messages, lobbies: theirL.size, ladders: Object.fromEntries(Object.entries(lobbyFeed.elo).map(([k, v]) => [k, Object.keys(v).length])) },
            spectate: { error: specFeed.error, messages: specFeed.messages, games: theirS.size, ladders: Object.fromEntries(Object.entries(specFeed.elo).map(([k, v]) => [k, Object.keys(v).length])) } },
        ours: { lobbies: ourL.size, feed: ourLobbies.feed, spectateGames: ourS.size, spectateStale: ourSpec.stale },
        lobbiesCompared, lobbyPlayersCompared, spectateDetailsChecked: detailIds.length,
        tally: Object.fromEntries(Object.entries(tally).sort()), diffs,
        raw: { theirLobbies: lobbyFeed.matches, theirSpectate: specFeed.matches, theirLobbyElo: lobbyFeed.elo, theirSpectateElo: specFeed.elo, ourLobbies, ourSpectate: ourSpec, schema }
    };
    fs.mkdirSync(REPORT_DIR, { recursive: true });
    fs.writeFileSync(path.join(REPORT_DIR, 'source-compare.json'), JSON.stringify(report));
    console.log(JSON.stringify({ at: report.at, feeds: report.feeds, ours: report.ours, lobbiesCompared, lobbyPlayersCompared, spectateDetailsChecked: detailIds.length }, null, 1));
    for (const [k, v] of Object.entries(report.tally)) console.log(`  ${k}: ${v}`);
    const byKind = {};
    for (const d of diffs) (byKind[`${d.area} ${d.kind}`] ||= []).push(d);
    for (const [k, list] of Object.entries(byKind)) {
        console.log(`--- ${k} (${list.length}), first 4:`);
        for (const d of list.slice(0, 4)) console.log('   ', JSON.stringify(d).slice(0, 400));
    }
})().catch(e => { console.error(e); process.exit(1); });
