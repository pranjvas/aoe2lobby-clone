// --- Live chat ------------------------------------------------------------------------------------------------------------
// An "All players" room (global) and one room per map, named by the map pages' slugs (/maps/<slug>), so a map's room is
// the same wherever it is opened. A page follows one room over server-sent events (GET /api/chat/stream?room=, the way
// the lobby list arrives) and sends with POST /api/chat. Built here rather than on a chat product: an XMPP server with
// converse.js, or hack.chat's WebSocket server, would each be a second server with a client of its own, and peer-to-peer
// chats show visitors each other's addresses.
// No accounts: a visitor picks a name, and every message carries a tag, 4 hex digits of a keyed hash of their address, so
// two people with one name can be told apart and a moderator can mute one. 16 bits can't single out an address, and
// nothing longer is kept; addresses are only used in memory, for the limits. Each room keeps its last ROOM_KEEP messages,
// however old, in chat_history.json over restarts (deploy/push.sh keeps the file), with the key (so tags stay the same)
// and the mutes (by tag). A page gets the newest PAGE_MESSAGES when it opens a room (the whole room could be 500 KB, and a
// slow page cut off while it arrives would start over) and older ones by PAGE_MESSAGES: GET /api/chat/older?room=&before=.
// Moderation, two ways in, the same actions: { op: "check" | "recent" | "mutes" | "delete" | "mute" | "unmute" | "clear",
// id, tag, minutes, name, room, purge }.
// - In the page: POST /api/chat/mod with the moderators' key in the body ("key"; a body is never logged, and Caddy logs
//   headers). The key is made on first start at modKeyFile, outside the deployed folder like the relay key, and only its
//   hash is held. A page signs in by typing /mod in the chat (chat.js); messages starting /mod, or holding the key, are
//   never sent. Wrong keys: MOD_FAILS_MAX per address in MOD_FAILS_WINDOW_MS. Each action is logged, without the key.
// - On the server itself: POST /api/chat/admin with no key, answered only to a request made there (curl to
//   127.0.0.1:3002, without Caddy's X-Forwarded-For; the Caddyfile also refuses the path).
'use strict';
const fs = require('fs');
const crypto = require('crypto');

const GLOBAL = 'global';
const GLOBAL_NAME = 'All players';
const ROOM_KEEP = 1500;
const PAGE_MESSAGES = 100;
const TEXT_MAX = 300;
const NAME_MIN = 2, NAME_MAX = 20;
const BODY_MAX = 4096;
const STREAM_MAX = 3000, STREAM_PER_IP = 10;
const PING_MS = 25000;
const ONLINE_EVERY_MS = 3000;
// Per address: a bucket of BUCKET messages that refills one every REFILL_MS, at least GAP_MS apart, and not the same text
// twice in SAME_TEXT_MS. All addresses together: at most GLOBAL_MAX messages in GLOBAL_WINDOW_MS.
const BUCKET = 5, REFILL_MS = 3000, GAP_MS = 1000, SAME_TEXT_MS = 30000;
const GLOBAL_MAX = 40, GLOBAL_WINDOW_MS = 10000;
const SAVE_MS = 30000;
const MUTE_DEFAULT_MIN = 24 * 60, MUTE_MAX_MIN = 365 * 24 * 60;
const MOD_FAILS_MAX = 10, MOD_FAILS_WINDOW_MS = 10 * 60 * 1000;
const ROOMS_LIST_MAX = 60, ROOMS_SEARCH_MAX = 30;
// Names that would pass for the site's own staff
const RESERVED_NAMES = /^(admin|administrator|moderator|mod|mods|staff|system|server|aoe2lobby|aoe2lobbyonline|official|support)$/;
// The worst slurs, masked (a gaming chat swears; these aren't banter). Letters can be swapped for look-alike digits.
const SLURS = [
    /\bn[i1!|]gg(?:er|ers|a|as|ah|uh|az|ur)\b/giu,
    /\bf[a@4]gg?(?:ot|ots|y|s)?\b/giu,
    /\bk[i1]kes?\b/giu,
    /\bch[i1]nks?\b/giu,
    /\btr[a@4]nn(?:y|ies)\b/giu,
    /\br[e3]t[a@4]rds?\b/giu
];

// Text from the page as one clean line: control and invisible format characters go (but the joiner emoji are built
// with), runs of whitespace become one space, and stacks of combining marks are cut to two
function cleanLine(value) {
    if (typeof value !== 'string') return '';
    return value.normalize('NFC')
        .replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, ' ')
        .replace(/\p{Cf}/gu, c => (c === '‍' ? c : ''))
        .replace(/(\p{M}{2})\p{M}+/gu, '$1')
        .replace(/\s+/gu, ' ')
        .trim();
}

const length = s => Array.from(s).length;

// { name } or { error }
function checkName(value) {
    const name = cleanLine(value);
    if (length(name) < NAME_MIN || length(name) > NAME_MAX) return { error: `Pick a name of ${NAME_MIN} to ${NAME_MAX} characters` };
    if (!/[\p{L}\p{N}]/u.test(name)) return { error: 'A name needs a letter or a digit' };
    if (name.includes('#')) return { error: "A name can't have # in it" };
    const bare = name.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]/g, '');
    if (RESERVED_NAMES.test(bare) || bare.startsWith('admin') || bare.startsWith('moderator')) return { error: 'That name is taken by the site' };
    return { name };
}

function maskSlurs(text) {
    let out = text;
    for (const re of SLURS) out = out.replace(re, m => '*'.repeat(length(m)));
    return out;
}

const publicMessage = m => ({ id: m.id, at: m.at, name: m.name, tag: m.tag, text: m.text });
const isTag = v => typeof v === 'string' && /^[0-9a-f]{4}$/.test(v);

function create({ file, modKeyFile, clientIp, readBody, maps, liveMaps }) {
    // maps(): { bySlug: Map(slug -> { name }) }; liveMaps(): Map(map name -> open lobbies now); modKeyFile: where the
    // moderators' key is kept (none: no moderating from the page)
    let secret = crypto.randomBytes(32);
    let lastId = 0;
    const rooms = new Map(); // room -> { messages: [], clients: Set(res), ips: Map(ip -> connections), onlineSent }
    const mutes = new Map(); // tag -> { until (ms), name (the name they used, for the moderators' list) }
    const modFails = new Map(); // ip -> { count, at }: wrong moderator keys
    let modKeyHash = null;
    const limits = new Map(); // ip -> { tokens, at, lastAt, lastText }
    const ipConns = new Map(); // ip -> stream connections, all rooms
    let streams = 0;
    let recent = []; // times of the last messages, all rooms (GLOBAL_WINDOW_MS)
    let dirty = false;

    load();
    loadModKey();

    function room(id) {
        let r = rooms.get(id);
        if (!r) rooms.set(id, r = { messages: [], clients: new Set(), ips: new Map(), onlineSent: -1 });
        return r;
    }

    // The room a page asked for, or null: global, a map with a page, or a room that already has messages (a map whose
    // slug changed keeps its old room)
    function roomId(value) {
        if (typeof value !== 'string' || !value || value.length > 120) return null;
        if (value === GLOBAL) return GLOBAL;
        if (maps().bySlug.has(value)) return value;
        return rooms.get(value)?.messages.length ? value : null;
    }

    function roomName(id) {
        if (id === GLOBAL) return GLOBAL_NAME;
        return maps().bySlug.get(id)?.name ?? id;
    }

    function loadModKey() {
        if (!modKeyFile) return;
        let key = '';
        try { key = fs.readFileSync(modKeyFile, 'utf8').trim(); } catch (e) { }
        if (!key) {
            key = crypto.randomBytes(24).toString('base64url');
            try {
                fs.writeFileSync(modKeyFile, key + '\n', { mode: 0o600, flag: 'wx' });
            } catch (e) {
                console.error('Chat: making the moderator key failed:', e.message);
                return;
            }
        }
        modKeyHash = crypto.createHash('sha256').update(key).digest();
    }

    const isModKey = v => typeof v === 'string' && v.length >= 16 && v.length <= 200 && modKeyHash !== null &&
        crypto.timingSafeEqual(crypto.createHash('sha256').update(v).digest(), modKeyHash);

    const tagOf = ip => crypto.createHmac('sha256', secret).update(String(ip)).digest('hex').slice(0, 4);

    function totalOnline() {
        return ipConns.size;
    }

    function load() {
        let data;
        try {
            data = JSON.parse(fs.readFileSync(file, 'utf8'));
        } catch (e) {
            if (e.code !== 'ENOENT') console.error('Chat: reading the history failed:', e.message);
            return;
        }
        if (data?.version !== 1) return;
        if (typeof data.secret === 'string' && /^[0-9a-f]{64}$/.test(data.secret)) secret = Buffer.from(data.secret, 'hex');
        if (Number.isSafeInteger(data.lastId) && data.lastId > 0) lastId = data.lastId;
        const now = Date.now();
        for (const [id, list] of Object.entries(data.rooms && typeof data.rooms === 'object' ? data.rooms : {})) {
            if (!Array.isArray(list) || typeof id !== 'string' || id.length > 120) continue;
            const messages = list.filter(m => m && Number.isSafeInteger(m.id) && Number.isFinite(m.at) &&
                typeof m.name === 'string' && typeof m.text === 'string' && isTag(m.tag))
                .map(publicMessage)
                .slice(-ROOM_KEEP);
            if (messages.length) room(id).messages = messages;
            for (const m of messages) if (m.id > lastId) lastId = m.id;
        }
        for (const [tag, until, name] of Array.isArray(data.mutes) ? data.mutes.filter(Array.isArray) : []) {
            if (isTag(tag) && Number.isFinite(until) && until > now) mutes.set(tag, { until, name: typeof name === 'string' ? cleanLine(name).slice(0, 40) : '' });
        }
        let count = 0;
        for (const r of rooms.values()) count += r.messages.length;
        console.log(`Chat: ${count} messages in ${rooms.size} rooms from the history`);
    }

    function save(force) {
        if (!dirty && !force) return;
        dirty = false;
        const now = Date.now();
        const out = {};
        for (const [id, r] of rooms) if (r.messages.length) out[id] = r.messages;
        for (const [tag, m] of mutes) if (m.until <= now) mutes.delete(tag);
        const body = JSON.stringify({
            version: 1, savedAt: now, lastId, secret: secret.toString('hex'), rooms: out,
            mutes: [...mutes].map(([tag, m]) => [tag, m.until, m.name])
        });
        const tmp = `${file}.${process.pid}.tmp`;
        try {
            fs.writeFileSync(tmp, body);
            fs.renameSync(tmp, file);
        } catch (e) {
            console.error('Chat: saving the history failed:', e.message);
            try { fs.unlinkSync(tmp); } catch (e2) { }
        }
    }

    function write(res, text) {
        if (res.writableLength > 256 * 1024) { res.destroy(); return; }
        res.write(text);
    }

    function broadcast(id, payload) {
        const r = rooms.get(id);
        if (!r || !r.clients.size) return;
        const text = `data: ${JSON.stringify(payload)}\n\n`;
        for (const res of r.clients) write(res, text);
    }

    function json(res, status, body, headers = {}) {
        res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...headers });
        res.end(JSON.stringify(body));
    }

    // A browser sends Origin with every POST: refuse other sites' pages (a form elsewhere can't post JSON here anyway)
    function sameOrigin(req) {
        const origin = req.headers.origin;
        if (!origin) return true;
        try { return new URL(origin).host === req.headers.host; } catch (e) { return false; }
    }

    // ms to wait before this address may send this text (0: now)
    function waitFor(ip, text, now) {
        let l = limits.get(ip);
        if (!l) limits.set(ip, l = { tokens: BUCKET, at: now, lastAt: 0, lastText: '' });
        l.tokens = Math.min(BUCKET, l.tokens + (now - l.at) / REFILL_MS);
        l.at = now;
        if (text === l.lastText && now - l.lastAt < SAME_TEXT_MS) return { same: true, ms: SAME_TEXT_MS - (now - l.lastAt) };
        if (now - l.lastAt < GAP_MS) return { ms: GAP_MS - (now - l.lastAt) };
        if (l.tokens < 1) return { ms: Math.ceil((1 - l.tokens) * REFILL_MS) };
        return null;
    }

    async function receive(req, res) {
        if (!sameOrigin(req)) return json(res, 403, { error: 'Sent from another site' });
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return json(res, 415, { error: 'Send JSON' });
        let body;
        try {
            body = JSON.parse((await readBody(req, BODY_MAX)).toString('utf8'));
        } catch (e) {
            if (!res.headersSent && !res.destroyed) json(res, 400, { error: 'Bad request' });
            return;
        }
        if (!body || typeof body !== 'object') return json(res, 400, { error: 'Bad request' });
        const id = roomId(body.room);
        if (!id) return json(res, 404, { error: 'No such room' });
        const named = checkName(body.name);
        if (named.error) return json(res, 400, { error: named.error, field: 'name' });
        const text = cleanLine(body.text);
        if (!text) return json(res, 400, { error: 'Type a message first' });
        if (length(text) > TEXT_MAX) return json(res, 400, { error: `Messages can be up to ${TEXT_MAX} characters` });
        // The moderators' sign-in, typed in the chat by a page that doesn't know it (an old chat.js), and the key itself
        if (/^\/mod\b/i.test(text)) return json(res, 400, { error: "That's a command, so it wasn't sent" });
        if (text.split(' ').some(isModKey)) return json(res, 400, { error: "That's the moderators' key, so it wasn't sent" });
        const ip = clientIp(req), now = Date.now();
        const tag = tagOf(ip);
        const muted = mutes.get(tag);
        if (muted && muted.until > now) return json(res, 403, { error: "You can't send messages in this chat for now" });
        const wait = waitFor(ip, text, now);
        if (wait) {
            const s = Math.max(1, Math.ceil(wait.ms / 1000));
            return json(res, 429, { error: wait.same ? 'You just sent that' : `Slow down: you can send again in ${s} s`, retryIn: s },
                { 'Retry-After': String(s) });
        }
        recent = recent.filter(t => now - t < GLOBAL_WINDOW_MS);
        if (recent.length >= GLOBAL_MAX) return json(res, 503, { error: 'The chat is very busy: try again in a few seconds', retryIn: 5 });
        recent.push(now);
        const l = limits.get(ip);
        l.tokens -= 1;
        l.lastAt = now;
        l.lastText = text;
        const message = { id: ++lastId, at: now, name: named.name, tag, text: maskSlurs(text) };
        const r = room(id);
        r.messages.push(message);
        if (r.messages.length > ROOM_KEEP) r.messages.splice(0, r.messages.length - ROOM_KEEP);
        dirty = true;
        broadcast(id, { t: 'msg', m: publicMessage(message) });
        json(res, 200, { ok: true, id: message.id });
    }

    function stream(req, res, query) {
        const id = roomId(query.get('room') || GLOBAL);
        if (!id) return json(res, 404, { error: 'No such room' });
        if (req.method === 'HEAD') {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            return res.end();
        }
        const ip = clientIp(req);
        if (streams >= STREAM_MAX || (ipConns.get(ip) || 0) >= STREAM_PER_IP) {
            res.writeHead(503, { 'Content-Type': 'text/plain; charset=utf-8', 'Retry-After': '30', 'Cache-Control': 'no-store' });
            return res.end('Too many chat connections');
        }
        const r = room(id);
        streams++;
        r.clients.add(res);
        r.ips.set(ip, (r.ips.get(ip) || 0) + 1);
        ipConns.set(ip, (ipConns.get(ip) || 0) + 1);
        res.on('close', () => {
            if (!r.clients.delete(res)) return;
            streams--;
            const n = (r.ips.get(ip) || 1) - 1;
            if (n > 0) r.ips.set(ip, n); else r.ips.delete(ip);
            const t = (ipConns.get(ip) || 1) - 1;
            if (t > 0) ipConns.set(ip, t); else ipConns.delete(ip);
        });
        res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-cache', 'X-Accel-Buffering': 'no' });
        res.write('retry: 3000\n\n');
        write(res, `data: ${JSON.stringify({
            t: 'hist', room: id, name: roomName(id), you: tagOf(ip), online: r.ips.size, total: totalOnline(),
            messages: r.messages.slice(-PAGE_MESSAGES).map(publicMessage), more: r.messages.length > PAGE_MESSAGES
        })}\n\n`);
    }

    // The messages before one (an id), newest PAGE_MESSAGES of them, oldest first; more: there are older ones still
    function older(res, query) {
        const id = roomId(query.get('room') || GLOBAL);
        if (!id) return json(res, 404, { error: 'No such room' });
        const before = Number(query.get('before'));
        if (!Number.isSafeInteger(before) || before <= 0) return json(res, 400, { error: 'Bad request' });
        const list = rooms.get(id)?.messages || [];
        let end = list.length;
        while (end > 0 && list[end - 1].id >= before) end--;
        const start = Math.max(0, end - PAGE_MESSAGES);
        json(res, 200, { messages: list.slice(start, end).map(publicMessage), more: start > 0 });
    }

    // The rooms to offer: global, rooms with people in them or recent messages, then maps with open lobbies now. With
    // q, every map whose name has it.
    function listRooms(res, query) {
        const q = cleanLine(query.get('q') || '').toLowerCase().slice(0, 60);
        const { bySlug } = maps();
        const lobbies = liveMaps();
        const entry = id => {
            const r = rooms.get(id);
            const name = roomName(id);
            return {
                room: id, name, online: r ? r.ips.size : 0, last: r?.messages.at(-1)?.at ?? null,
                lobbies: id === GLOBAL ? null : (lobbies.get(name) || 0)
            };
        };
        const score = e => [e.room === GLOBAL ? 1 : 0, e.online, e.last ?? 0, e.lobbies ?? 0];
        const byScore = (a, b) => {
            const sa = score(a), sb = score(b);
            for (let i = 0; i < sa.length; i++) if (sa[i] !== sb[i]) return sb[i] - sa[i];
            return a.name.localeCompare(b.name);
        };
        let list;
        if (q) {
            list = [];
            if (GLOBAL_NAME.toLowerCase().includes(q)) list.push(entry(GLOBAL));
            for (const [slug, m] of bySlug) if (String(m.name).toLowerCase().includes(q)) list.push(entry(slug));
            list = list.sort(byScore).slice(0, ROOMS_SEARCH_MAX);
        } else {
            const ids = new Set([GLOBAL]);
            for (const [id, r] of rooms) if (r.ips.size || r.messages.length) ids.add(id);
            const slugOf = new Map();
            for (const [slug, m] of bySlug) slugOf.set(m.name, slug);
            for (const name of lobbies.keys()) if (slugOf.has(name)) ids.add(slugOf.get(name));
            list = [...ids].filter(id => id === GLOBAL || bySlug.has(id) || rooms.get(id)?.messages.length)
                .map(entry).sort(byScore).slice(0, ROOMS_LIST_MAX);
        }
        json(res, 200, { total: totalOnline(), rooms: list });
    }

    function muteList() {
        const now = Date.now();
        return [...mutes].filter(([, m]) => m.until > now).map(([tag, m]) => ({ tag, until: m.until, name: m.name }))
            .sort((a, b) => a.until - b.until);
    }

    // The name a tag used last, for the list of mutes
    function lastName(tag) {
        let last = null;
        for (const r of rooms.values()) for (const m of r.messages) if (m.tag === tag && (!last || m.at > last.at)) last = m;
        return last ? last.name : '';
    }

    // A moderation action: { status, body }
    function moderate(body) {
        const op = body && body.op;
        const now = Date.now();
        const out = (status, b) => ({ status, body: b });
        if (op === 'check') return out(200, { ok: true, mutes: muteList() });
        if (op === 'mutes') return out(200, { mutes: muteList() });
        if (op === 'recent') {
            const list = [];
            for (const [id, r] of rooms) {
                if (body.room && body.room !== id) continue;
                for (const m of r.messages) list.push({ room: id, ...publicMessage(m) });
            }
            list.sort((a, b) => a.id - b.id);
            const n = Number.isSafeInteger(body.n) && body.n > 0 ? Math.min(body.n, 1000) : 50;
            return out(200, { messages: list.slice(-n) });
        }
        if (op === 'delete') {
            if (!Number.isSafeInteger(body.id)) return out(400, { error: 'id: a message id' });
            for (const [id, r] of rooms) {
                const i = r.messages.findIndex(m => m.id === body.id);
                if (i < 0) continue;
                r.messages.splice(i, 1);
                dirty = true;
                broadcast(id, { t: 'del', ids: [body.id] });
                return out(200, { ok: true, room: id });
            }
            return out(404, { error: 'That message is already gone' });
        }
        if (op === 'mute' || op === 'unmute') {
            if (!isTag(body.tag)) return out(400, { error: 'tag: 4 hex digits' });
            let removed = 0;
            if (op === 'unmute') {
                mutes.delete(body.tag);
            } else {
                const minutes = Number.isFinite(body.minutes) && body.minutes > 0 ? Math.min(body.minutes, MUTE_MAX_MIN) : MUTE_DEFAULT_MIN;
                const name = cleanLine(typeof body.name === 'string' ? body.name : '').slice(0, 40) || lastName(body.tag);
                mutes.set(body.tag, { until: now + minutes * 60000, name });
                if (body.purge) {
                    for (const [id, r] of rooms) {
                        const gone = r.messages.filter(m => m.tag === body.tag).map(m => m.id);
                        if (!gone.length) continue;
                        r.messages = r.messages.filter(m => m.tag !== body.tag);
                        removed += gone.length;
                        broadcast(id, { t: 'del', ids: gone, tag: body.tag }); // tag: older ones a page still shows go too
                    }
                }
            }
            dirty = true;
            return out(200, { ok: true, removed, until: mutes.get(body.tag)?.until ?? null, mutes: muteList() });
        }
        if (op === 'clear') {
            if (typeof body.room !== 'string') return out(400, { error: 'room: a room id' });
            const r = rooms.get(body.room);
            const gone = r ? r.messages.map(m => m.id) : [];
            if (gone.length) {
                r.messages = [];
                dirty = true;
                broadcast(body.room, { t: 'del', ids: gone, all: true });
            }
            return out(200, { ok: true, removed: gone.length });
        }
        return out(400, { error: 'op: check, recent, mutes, delete, mute, unmute or clear' });
    }

    // Only from the server itself: Caddy always adds X-Forwarded-For, and the Caddyfile refuses the path too
    async function admin(req, res) {
        const local = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
        if (!local || req.headers['x-forwarded-for'] !== undefined) return json(res, 404, { error: 'Not found' });
        let body;
        try { body = JSON.parse((await readBody(req, BODY_MAX)).toString('utf8')); } catch (e) { return json(res, 400, { error: 'Bad JSON' }); }
        const r = moderate(body);
        json(res, r.status, r.body);
    }

    // From a moderator's page, with the key
    async function mod(req, res) {
        if (!sameOrigin(req)) return json(res, 403, { error: 'Sent from another site' });
        if (!/^application\/json\b/i.test(String(req.headers['content-type'] || ''))) return json(res, 415, { error: 'Send JSON' });
        const ip = clientIp(req), now = Date.now();
        let fails = modFails.get(ip);
        if (fails && now - fails.at >= MOD_FAILS_WINDOW_MS) { modFails.delete(ip); fails = null; }
        if (fails && fails.count >= MOD_FAILS_MAX) {
            const s = Math.ceil((MOD_FAILS_WINDOW_MS - (now - fails.at)) / 1000);
            return json(res, 429, { error: 'Too many wrong keys: try again later', retryIn: s }, { 'Retry-After': String(s) });
        }
        let body;
        try {
            body = JSON.parse((await readBody(req, BODY_MAX)).toString('utf8'));
        } catch (e) {
            if (!res.headersSent && !res.destroyed) json(res, 400, { error: 'Bad request' });
            return;
        }
        if (!modKeyHash) return json(res, 503, { error: 'Moderating from the page is off' });
        if (!isModKey(body && body.key)) {
            if (!fails) modFails.set(ip, fails = { count: 0, at: now });
            fails.count++;
            return json(res, 401, { error: "That isn't the moderators' key" });
        }
        const r = moderate(body);
        if (r.status === 200 && !['check', 'mutes', 'recent'].includes(body.op)) {
            const what = body.op === 'delete' ? `message ${body.id} in ${r.body.room}` : body.op === 'clear' ? `room ${body.room}` : `tag ${body.tag}`;
            console.log(`Chat: a moderator ran ${body.op} on ${what}${r.body.removed ? `, ${r.body.removed} messages removed` : ''}`);
        }
        json(res, r.status, r.body);
    }

    // true when the request was a chat one (answered here)
    async function handle(req, res, pathname, query) {
        if (pathname === '/api/chat/admin' && req.method === 'POST') { await admin(req, res); return true; }
        if (pathname === '/api/chat/mod' && req.method === 'POST') { await mod(req, res); return true; }
        if (pathname === '/api/chat' && req.method === 'POST') { await receive(req, res); return true; }
        if (req.method !== 'GET' && req.method !== 'HEAD') return false;
        if (pathname === '/api/chat/stream') { stream(req, res, query); return true; }
        if (pathname === '/api/chat/older') { older(res, query); return true; }
        if (pathname === '/api/chat/rooms') { listRooms(res, query); return true; }
        return false;
    }

    // Each room's count of people, when it changed; a ping keeps proxies from closing a quiet stream
    const onlineTimer = setInterval(() => {
        const total = totalOnline();
        for (const [id, r] of rooms) {
            if (!r.clients.size) continue;
            const key = r.ips.size * 100000 + total;
            if (key === r.onlineSent) continue;
            r.onlineSent = key;
            broadcast(id, { t: 'online', online: r.ips.size, total });
        }
    }, ONLINE_EVERY_MS);
    onlineTimer.unref();
    const pingTimer = setInterval(() => {
        for (const r of rooms.values()) for (const res of r.clients) write(res, ': ping\n\n');
    }, PING_MS);
    pingTimer.unref();
    const saveTimer = setInterval(() => save(false), SAVE_MS);
    saveTimer.unref();
    // Limits of addresses that have been quiet long enough to have a full bucket again
    const sweepTimer = setInterval(() => {
        const now = Date.now();
        for (const [ip, l] of limits) if (now - l.lastAt > Math.max(SAME_TEXT_MS, BUCKET * REFILL_MS)) limits.delete(ip);
        for (const [ip, f] of modFails) if (now - f.at >= MOD_FAILS_WINDOW_MS) modFails.delete(ip);
    }, 60000);
    sweepTimer.unref();

    function shutdown() {
        for (const r of rooms.values()) for (const res of r.clients) res.end();
        save(true);
    }

    return { handle, shutdown, save };
}

module.exports = { create, cleanLine, checkName, maskSlurs, GLOBAL };
