// AoE2 DE spectator remote: controls the game you're spectating, from outside it.
//
//   node tools/spectate-remote/remote.js      (or double-click start.cmd)
//
// A bar sits over the game (Ctrl+Alt+S hides and shows it) with pause, replay speed, the player to watch, fog of war,
// view lock, all visible, and the two things the game itself can't do: GO LIVE (Ctrl+Alt+L) fast-forwards to the newest
// moment the game has and plays on from there, and a timeline to go to any later moment: click it, type a time
// (Ctrl+Alt+J), or skip a minute (Ctrl+Alt+]).
//
// How: the game writes its recording of the game being watched as it plays it, a sync step every 60-125 ms, so the
// newest recording says exactly where the view has got to (clock.js). Going somewhere is the game's own replay keys,
// pressed for you (input.ps1, keys read from your hotkey profile): fastest speed until the recording reaches the time,
// then normal speed. Only forward: the game turns its Restart off while spectating. How fast it gets there is up to
// the PC: late in a big game it may play little faster than normal (tested: 1.8x on an 8-player game at 2 hours).
//
// It only ever presses keys while you're spectating: a recording of a game you're playing holds camera records, and
// then the remote refuses everything, so it can never pause or speed up a game you play.
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { spawn } = require('child_process');
const { RecordingClock } = require('./clock.js');
const ReplayParse = require('../../replay-parse.js');

const GAME_DIR = path.join(os.homedir(), 'Games', 'Age of Empires 2 DE');
const SITE = (process.env.SPECTATE_SITE || 'https://aoe2lobby.online').replace(/\/+$/, '');
const USE_SITE = !process.argv.includes('--no-site');
// --dry: no bar and nothing pressed; prints what it sees and what it would press. Actions can be typed on stdin
// (live, forward, back, goto 12:30, pause, ...)
const DRY = process.argv.includes('--dry');
// --verbose: also prints the bar's status line whenever it changes. In any mode, actions can be typed into the console
const VERBOSE = DRY || process.argv.includes('--verbose');
const SETTINGS = path.join(__dirname, '.bar-position');
const TICK_MS = 100;
const SCAN_MS = 2000;            // how often the savegame folders are looked at for a newer recording
const STATE_MS = 250;            // how often the bar is told what to show
const RATE_WINDOW_MS = 2000;     // the playback rate is game time moved over this much real time
const STALE_MS = 10 * 60000;     // a recording not written for this long is no game being watched
const STALL_MS = 8000;           // fast-forwarding with no game time moving for this long: something's wrong
const LIVE_ASK_MS = 60000;
const LOAD_MS = 15000;           // a game's loading screen, between its launch and its first second
const KEY_HOLD_MS = 60;
const FASTER_PRESSES = 5;        // past the fastest preset; more presses than speeds is harmless
// At live the view plays no faster than the game itself (x1.0), however fast it's set. At the fastest speed, this pace
// (with a little slack) held for LIVE_HOLD_MS means caught up, unless the view is more than FAR_BEHIND_MS behind the
// estimate of live: late in a big game the PC alone can slow playback nearly to the game's pace (x1.17 seen, 3 Dec 2026).
const LIVE_PACE = 1.05;
const LIVE_HOLD_MS = 8000;
const FAR_BEHIND_MS = 10 * 60000;
const SPEED_FACTORS = { Slow: 1.0, Casual: 1.5, Normal: 1.7, Fast: 2.0 };
const PLAYER_COLORS = { 1: '#405BFF', 2: '#FF0000', 3: '#00FF00', 4: '#FFFF00', 5: '#00FFFF', 6: '#FF57B3', 7: '#797979', 8: '#FF9600' };

// The game's spectator commands by their string ids in the hotkey profile, and the keys this PC had (3 Dec 2026) for
// when the profile can't be read. mods: 1 Ctrl, 2 Alt, 4 Shift
const COMMANDS = {
    pause: { id: 19323, vk: 0x72, mods: 0 },        // Pause Game: F3
    faster: { id: 20031, vk: 0x6B, mods: 0 },       // Replay Speed Up: Numpad +
    slower: { id: 20032, vk: 0x6D, mods: 0 },       // Replay Speed Down: Numpad -
    speedSlow: { id: 20033, vk: 0x25, mods: 1 },    // Set Speed to Slow: Ctrl+Left
    speedNormal: { id: 20034, vk: 0x26, mods: 1 },  // Set Speed to Default: Ctrl+Up
    speedFast: { id: 20035, vk: 0x28, mods: 1 },    // Set Speed to Fast: Ctrl+Down
    speedMax: { id: 20036, vk: 0x27, mods: 1 }      // Set Speed to Extra Fast: Ctrl+Right
};
for (let n = 0; n <= 8; n++) COMMANDS[`watch${n}`] = { id: 20037 + n, vk: n ? 0x6F + n : 0x78, mods: 5 }; // Gaia, players 1-8: Ctrl+Shift+F9, F1-F8

// The spectator panel's checkboxes have no hotkeys: clicked at their place in the game's 1920x1080 layout (bottom left,
// read off a screenshot on 3 Dec 2026), scaled to the window. Its Restart button is greyed out while spectating, so
// the game can't go back then: only forward.
const PANEL = {
    lock: [31, 952],
    fog: [31, 969],
    allVisible: [31, 987]
};
const NO_BACK = 'The game can\'t go back while you spectate (its Restart button is off then): only forward.';

const state = {
    file: null, clock: null, scannedAt: 0,
    info: null, infoFor: null, infoLoading: false,
    samples: [], movedAt: 0,
    live: null, liveAskedAt: 0,
    liveOffset: null,            // { file, ms }: how far the estimate of live was ahead of the view when it caught up
    task: null,
    note: '', noteAt: 0,
    sentState: ''
};

const log = (...a) => console.log(new Date().toTimeString().slice(0, 8), ...a);
const sleep = ms => new Promise(r => setTimeout(r, ms));

function clock(ms) {
    const s = Math.max(0, Math.floor(ms / 1000));
    const h = Math.floor(s / 3600), m = Math.floor(s / 60) % 60, pad = n => String(n).padStart(2, '0');
    return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

// "12:30" or "1:02:03", or a plain number of minutes ("25", "7.5"); null if it isn't a time
function parseClock(text) {
    const s = String(text).trim();
    if (/^\d{1,4}([.,]\d+)?$/.test(s)) return Math.round(Number(s.replace(',', '.')) * 60000);
    const m = /^(?:(\d{1,3}):)?(\d{1,3}):(\d{1,2})$/.exec(s);
    if (!m) return null;
    const h = Number(m[1] || 0), min = Number(m[2]), sec = Number(m[3]);
    if (sec > 59 || (m[1] && min > 59)) return null;
    return ((h * 60 + min) * 60 + sec) * 1000;
}

function note(text) {
    state.note = text;
    state.noteAt = Date.now();
    log(text);
}

// ------------------------------------------------------------------ the hotkey profile
// profile/Hotkeys.hkp is raw deflate. Each binding follows the marker "GroupHeaderGuard": i32 key, i32 string id, then
// Ctrl, Alt, Shift and mouse bytes
function readHotkeys(profileDir) {
    const found = {};
    try {
        const buf = zlib.inflateRawSync(fs.readFileSync(path.join(profileDir, 'Hotkeys.hkp')));
        const tag = Buffer.from('GroupHeaderGuard');
        for (let at = buf.indexOf(tag); at >= 0; at = buf.indexOf(tag, at + 1)) {
            const p = at + tag.length;
            if (p + 12 > buf.length) break;
            const key = buf.readInt32LE(p), id = buf.readInt32LE(p + 4);
            found[id] = { vk: key, mods: (buf[p + 8] ? 1 : 0) | (buf[p + 9] ? 2 : 0) | (buf[p + 10] ? 4 : 0) };
        }
    } catch (e) {
        log('Hotkey profile not read, using the keys this PC had:', e.message);
        return;
    }
    for (const [name, c] of Object.entries(COMMANDS)) {
        const b = found[c.id];
        if (!b) continue;
        if (b.vk > 0) { c.vk = b.vk; c.mods = b.mods; } else { c.vk = 0; log(`"${name}" has no key in the game's hotkeys: bind it there to use it here`); }
    }
}

// ------------------------------------------------------------------ the recording
function savegameDirs() {
    try {
        return fs.readdirSync(GAME_DIR, { withFileTypes: true }).filter(d => d.isDirectory())
            .map(d => path.join(GAME_DIR, d.name, 'savegame')).filter(d => fs.existsSync(d));
    } catch (e) { return []; }
}

function newestRecording() {
    let best = null;
    for (const dir of savegameDirs()) {
        let names;
        try { names = fs.readdirSync(dir); } catch (e) { continue; }
        for (const name of names) {
            if (!/\.aoe2record$/i.test(name)) continue;
            const file = path.join(dir, name);
            try {
                const st = fs.statSync(file);
                if (!best || st.mtimeMs > best.mtime) best = { file, mtime: st.mtimeMs };
            } catch (e) { }
        }
    }
    return best;
}

function watchNewest() {
    const now = Date.now();
    if (now - state.scannedAt < SCAN_MS) return;
    state.scannedAt = now;
    const best = newestRecording();
    if (!best || best.file === state.file) return;
    // A recording that isn't being written is an old game: only a newer one replaces the one followed
    if (state.clock && best.mtime <= state.clock.writtenAt) return;
    state.file = best.file;
    state.clock = new RecordingClock(best.file);
    state.info = null;
    state.infoFor = null;
    state.live = null;
    state.liveAskedAt = 0;
    state.liveOffset = null;
    state.samples = [];
    log('Following', path.basename(best.file));
}

// The players and the game speed, from the file's header, once per recording
async function loadInfo() {
    const c = state.clock;
    if (!c || state.infoLoading || state.infoFor === c || c.watched !== true) return;
    state.infoLoading = true;
    try {
        const bytes = new Uint8Array(fs.readFileSync(c.file));
        const model = await ReplayParse.parseFile(bytes, async b => new Uint8Array(zlib.inflateRawSync(b)), () => { });
        if (state.clock !== c) return;
        state.info = {
            players: model.players.map(p => ({ n: p.number, name: p.name, color: PLAYER_COLORS[p.color] || '#cccccc', profileId: p.human ? p.profileId : null })),
            factor: SPEED_FACTORS[model.settings.speed] || 1.7,
            speed: model.settings.speed,
            delayMin: model.settings.spectatorDelay || 0
        };
        log(`${model.players.length} players, ${model.settings.speed || 'unknown'} speed`);
    } catch (e) {
        log('The recording\'s header could not be read:', e.message);
        state.info = { players: [], factor: 1.7, speed: null, delayMin: 0 };
    } finally {
        state.infoFor = c;
        state.infoLoading = false;
    }
}

// When the game started, from the site's list of games in progress, for how far behind live the view is
async function askLive() {
    if (!USE_SITE || !state.info || Date.now() - state.liveAskedAt < LIVE_ASK_MS) return;
    const pid = (state.info.players.find(p => p.profileId) || {}).profileId;
    if (!pid) return;
    state.liveAskedAt = Date.now();
    try {
        const r = await fetch(`${SITE}/api/spectate/player/${pid}`, { signal: AbortSignal.timeout(5000) });
        const answer = await r.json();
        const g = answer && answer.game;
        if (answer.status === 'live' && g && g.startTime > 0) {
            state.live = { id: g.id, startTime: g.startTime, delayMin: Number.isFinite(g.observerDelay) ? g.observerDelay : state.info.delayMin };
        } else if (answer.status === 'ended') {
            state.live = { id: g && g.id, ended: true };
        }
    } catch (e) { }
}

// The newest moment a spectator can have, estimated from when the game started: game time runs at the game's speed,
// spectators are held back by the lobby's delay, and the loading screen comes first. Pauses and lag in the game make it
// high (2 minutes after 1:50 in an 8-player game on 3 Dec 2026), so once the view has caught up, that gap is taken off.
function liveEstimate() {
    const l = state.live, info = state.info;
    if (!l || l.ended || !info) return null;
    const off = state.liveOffset && state.liveOffset.file === state.file ? state.liveOffset.ms : 0;
    return Math.max(0, (Date.now() - l.startTime * 1000 - l.delayMin * 60000 - LOAD_MS) * info.factor - off);
}

function rate() {
    const s = state.samples;
    if (s.length < 2) return 0;
    const last = s[s.length - 1];
    let first = s[0];
    for (const x of s) { if (last.w - x.w <= RATE_WINDOW_MS) { first = x; break; } }
    return last.w > first.w ? (last.t - first.t) / (last.w - first.w) : 0;
}

// Why the remote won't press anything now, or '' when it may
function lockReason() {
    const c = state.clock;
    if (!c) return 'No recording found. Spectate a game in AoE2, with recording on.';
    if (c.watched === false) return 'This is a game you\'re playing: the remote only works while you spectate.';
    if (c.watched === null) return 'Waiting for the game to start...';
    if (Date.now() - c.writtenAt > STALE_MS) return 'No game is being spectated right now.';
    if (c.ended) return 'That game is over.';
    return '';
}

// ------------------------------------------------------------------ the hands (input.ps1)
let helper = null, nextId = 1;
const waiting = new Map();

function startHelper() {
    helper = spawn('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(__dirname, 'input.ps1'), '-Settings', SETTINGS],
        { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true });
    let buffered = '';
    helper.stdout.setEncoding('utf8');
    helper.stdout.on('data', chunk => {
        buffered += chunk;
        let nl;
        while ((nl = buffered.indexOf('\n')) >= 0) {
            const line = buffered.slice(0, nl).trim();
            buffered = buffered.slice(nl + 1);
            if (line) onHelperLine(line);
        }
    });
    helper.on('exit', code => { log('The bar closed', code === 0 ? '' : `(${code})`); process.exit(0); });
}

function toHelper(line) {
    if (!helper || !helper.stdin.writable) return;
    // Only ASCII crosses: the console's code page can't then garble a player's name
    helper.stdin.write(line.replace(/[^\x20-\x7e]/g, ch => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`) + '\n');
}

function ask(words) {
    if (DRY) { log('would', words.join(' ')); return Promise.resolve('ok'); }
    const id = nextId++;
    return new Promise(resolve => {
        waiting.set(id, resolve);
        toHelper(`${words[0]} ${id} ${words.slice(1).join(' ')}`);
        setTimeout(() => { if (waiting.delete(id)) resolve('timeout'); }, 5000);
    });
}

const PRESS_ERRORS = {
    'no-window': 'The game isn\'t running.',
    'no-focus': 'The game window couldn\'t be brought to the front.'
};

// Checked again right before every key and click: a game started since the last look has a newer recording, and that
// one decides (a game being played is refused)
function lockedNow() {
    state.scannedAt = 0;
    watchNewest();
    if (state.clock) state.clock.poll();
    const why = lockReason();
    if (why) note(why);
    return !!why;
}

async function press(name) {
    const c = COMMANDS[name];
    if (!c || !c.vk) { note(`"${name}" has no key in the game's hotkeys.`); return false; }
    if (lockedNow()) return false;
    const r = await ask(['key', c.vk, c.mods, KEY_HOLD_MS]);
    if (r !== 'ok') note(PRESS_ERRORS[r] || `The key didn't go through (${r}).`);
    return r === 'ok';
}

async function click(name) {
    if (lockedNow()) return false;
    const [x, y] = PANEL[name];
    const r = await ask(['click', x, y]);
    if (r !== 'ok') note(PRESS_ERRORS[r] || `The click didn't go through (${r}).`);
    return r === 'ok';
}

function onHelperLine(line) {
    const [kind, ...rest] = line.split(' ');
    if (kind === 'done') {
        const resolve = waiting.get(Number(rest[0]));
        if (resolve) { waiting.delete(Number(rest[0])); resolve(rest[1]); }
    } else if (kind === 'hotkey' || kind === 'ui') {
        act(rest[0], rest.slice(1).join(' ')).catch(e => note(`That didn't work: ${e.message}`));
    } else if (kind === 'ready') {
        log('Bar ready. Hotkeys: Ctrl+Alt+L live, Ctrl+Alt+J go to a time, Ctrl+Alt+] a minute on, Ctrl+Alt+S hide.');
    } else if (kind === 'log') {
        log(rest.join(' '));
    }
}

// ------------------------------------------------------------------ what the buttons do
async function act(action, arg) {
    if (/^watch$/.test(action)) return press(`watch${Number(arg) || 0}`);
    switch (action) {
        case 'pause': cancelTask(); return press('pause');
        case 'faster': cancelTask(); return press('faster');
        case 'slower': cancelTask(); return press('slower');
        case 'normal': cancelTask(); return press('speedNormal');
        case 'fog': return click('fog');
        case 'lock': return click('lock');
        case 'allvisible': return click('allVisible');
        case 'live': return goLive();
        case 'forward': return goTo(state.clock ? state.clock.time + 60000 : 0);
        case 'back': note(NO_BACK); return false;
        case 'seek': return goTo(Number(arg));
        case 'goto': {
            const t = parseClock(arg);
            if (t === null) { note(`"${arg}" isn't a time: try 12:30, 1:02:03 or 25.`); return false; }
            return goTo(t);
        }
        case 'cancel':
            if (state.task) { cancelTask(); await press('speedNormal'); note('Stopped.'); }
            return true;
        default:
            if (action.startsWith('watch ')) return press(`watch${Number(action.slice(6)) || 0}`);
            return false;
    }
}

// One trip at a time: a new one, or any speed button, replaces it. target: the game time it's going to, or 'live'
function startTask(label, target) {
    cancelTask();
    state.task = { label, target, cancelled: false };
    note(label);
    return state.task;
}

function cancelTask() {
    if (state.task) state.task.cancelled = true;
    state.task = null;
}

// Fastest replay speed: the fastest preset, then speed up past it
async function fullSpeed() {
    if (!await press('speedMax')) return false;
    for (let i = 0; i < FASTER_PRESSES; i++) if (!await press('faster')) return false;
    return true;
}

// Fast-forwards until done() says so. Also stops when the view catches up with the game: the game can't play what it
// hasn't received, so playback falls back to the game's own pace however fast it's set. Returns 'done', 'live',
// 'cancelled' or a reason it stopped.
async function fastForward(task, done) {
    if (!await fullSpeed()) return 'keys';
    const began = Date.now();
    let fastest = 0, slowSince = 0, lastTime = state.clock.time, movedAt = Date.now();
    const trail = [];   // the view's time at each tick once at speed, for its pace over LIVE_HOLD_MS
    for (;;) {
        await sleep(TICK_MS);
        if (task.cancelled) return 'cancelled';
        const c = state.clock;
        if (!c || lockReason()) return 'lock';
        const now = Date.now();
        if (c.time !== lastTime) { lastTime = c.time; movedAt = now; }
        if (now - movedAt > STALL_MS) return 'stalled';
        const r = rate();
        if (done(r)) return 'done';
        if (now - began < 3000) continue;
        trail.push({ w: now, t: c.time });
        while (trail.length > 1 && now - trail[1].w >= LIVE_HOLD_MS) trail.shift();
        fastest = Math.max(fastest, r);
        const pace = state.info ? state.info.factor : 1.7;
        const est = liveEstimate();
        const nearLive = est === null || c.time >= est - 90000;
        // Was faster than the game's pace, and isn't any more: caught up
        if (fastest > pace * 2 && r <= pace * 1.3 && nearLive) {
            if (!slowSince) slowSince = Date.now();
            if (Date.now() - slowSince > 2500) return 'live';
        } else {
            slowSince = 0;
        }
        // At the game's own pace for a while: caught up, even when the estimate is off by minutes
        const held = now - trail[0].w;
        if (held >= LIVE_HOLD_MS && (c.time - trail[0].t) / held <= pace * LIVE_PACE &&
            (est === null || est - c.time < FAR_BEHIND_MS)) return 'live';
        if (est !== null && c.time >= est) return 'live';
    }
}

async function finishTrip(task, how, arrived) {
    if (how === 'cancelled') return;
    if (state.task === task) state.task = null;
    if (how === 'keys' || how === 'lock') return;
    // Stalled: paused, or no longer spectating, so nothing more is pressed
    if (how === 'stalled') { note('The game stopped moving (paused?), so the remote stopped. Press Normal or GO LIVE to go on.'); return; }
    if (how === 'live') {
        // Where live really is: the estimate may be ahead by the game's pauses and lag
        const est = liveEstimate(), old = state.liveOffset && state.liveOffset.file === state.file ? state.liveOffset.ms : 0;
        if (est !== null) state.liveOffset = { file: state.file, ms: old + Math.max(0, est - state.clock.time) };
    }
    await press('speedNormal');
    if (how === 'live') note(`Live: caught up with the game at ${clock(state.clock.time)}.`);
    else note(arrived());
}

async function goLive() {
    const why = lockReason();
    if (why) { note(why); return false; }
    state.liveOffset = null;   // measured again on arrival
    const task = startTask('Going live...', 'live');
    const how = await fastForward(task, () => false);
    await finishTrip(task, how, () => 'Live.');
    return true;
}

async function goTo(target) {
    const why = lockReason();
    if (why) { note(why); return false; }
    if (!Number.isFinite(target) || target < 0) return false;
    const c = state.clock;
    const est = liveEstimate();
    if (est !== null && target > est + 30000) return goLive();
    if (target < c.time - 2000) { note(NO_BACK); return false; }
    if (target <= c.time + 1500) { note(`At ${clock(c.time)}.`); return true; }
    const task = startTask(`Going to ${clock(target)}...`, target);
    // Stops a little early: the keys take a moment, and the game moves fast meanwhile
    const how = await fastForward(task, r => state.clock.time >= target - r * 400);
    await finishTrip(task, how, () => `At ${clock(state.clock.time)} (asked for ${clock(target)}).`);
    return true;
}

// ------------------------------------------------------------------ the loop
function tick() {
    watchNewest();
    const c = state.clock;
    if (c) {
        if (c.poll()) state.movedAt = Date.now();
        const now = Date.now();
        state.samples.push({ w: now, t: c.time });
        while (state.samples.length && now - state.samples[0].w > RATE_WINDOW_MS + 3000) state.samples.shift();
        loadInfo();
        askLive();
    }
}

function statusLine() {
    const why = lockReason();
    if (why) return why;
    const c = state.clock, info = state.info;
    const parts = [`At ${clock(c.time)}`];
    const r = rate();
    if (Date.now() - state.movedAt > 1500) parts.push('paused');
    else if (info && r > 0) parts.push(`playing x${(r / info.factor).toFixed(1)}`);
    const est = liveEstimate();
    if (est !== null) {
        const behind = est - c.time;
        parts.push(behind > 15000 ? `live is about ${clock(est)} (${clock(behind)} behind)` : 'live');
    } else if (state.live && state.live.ended) {
        parts.push('the game has ended');
    }
    if (state.live && state.live.id) parts.push(`game ${state.live.id}`);
    const fresh = Date.now() - state.noteAt < 8000 || state.task;
    return parts.join(' · ') + (fresh && state.note ? `  —  ${state.note}${tripProgress(r)}` : '');
}

// How long a trip has left at the speed the game really manages: late in a big game the PC may not play it much
// faster than normal, whatever the speed is set to
function tripProgress(r) {
    const task = state.task, c = state.clock, info = state.info;
    if (!task || !c || !info || r <= 0) return '';
    let left;
    if (task.target === 'live') {
        const est = liveEstimate(), gaining = r - info.factor;
        if (est === null || r <= info.factor * LIVE_PACE) return ` (at x${(r / info.factor).toFixed(1)})`;
        left = (est - c.time) / gaining;
    } else {
        left = (task.target - c.time) / r;
    }
    return left > 0 ? ` (at x${(r / info.factor).toFixed(1)}, about ${clock(left)} to go)` : '';
}

function sendState() {
    const c = state.clock;
    const est = liveEstimate();
    const time = c ? c.time : -1;
    const s = {
        status: statusLine(),
        locked: lockReason() ? 1 : '',
        time,
        live: est === null ? -1 : est,
        scale: Math.max(time, est || 0) * 1.02 + 1000,
        busy: state.task ? state.task.label : '',
        players: state.info ? [{ n: 0, name: 'Gaia', color: '#9e9e9e' }, ...state.info.players.map(p => ({ n: p.n, name: p.name, color: p.color }))] : []
    };
    const line = JSON.stringify(s);
    if (line === state.sentState) return;
    state.sentState = line;
    toHelper(`state ${line}`);
}

function main() {
    const best = newestRecording();
    readHotkeys(best ? path.join(path.dirname(path.dirname(best.file)), 'profile') : path.join(GAME_DIR, 'profile'));
    setInterval(tick, TICK_MS);
    if (VERBOSE) {
        let last = '';
        setInterval(() => { const s = statusLine(); if (s !== last) { last = s; log(s); } }, 1000);
    }
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', d => {
        for (const line of d.split(/\r?\n/).map(l => l.trim()).filter(Boolean)) {
            const [a, ...r] = line.split(' ');
            act(a, r.join(' ')).catch(e => note(`That didn't work: ${e.message}`));
        }
    });
    if (DRY) {
        log('Dry run: nothing is pressed. Keys:', Object.entries(COMMANDS).map(([k, c]) => `${k}=${c.vk.toString(16)}/${c.mods}`).join(' '));
        return;
    }
    startHelper();
    setInterval(sendState, STATE_MS);
    process.on('SIGINT', () => { toHelper('quit'); setTimeout(() => process.exit(0), 300); });
}

if (require.main === module) main();
module.exports = { parseClock, readHotkeys, COMMANDS, PANEL, NO_BACK };
