// Records the promo video's scenes from the live site with Chrome's screencast (one folder of frames per scene),
// then cuts them into one MP4 with short crossfades and original music (music.js): promo/aoe2lobby-promo.mp4
// (git-ignored), about a minute, 1920x1080, plus promo/aoe2lobby-promo-upload.mp4 under 10 MB. Captions and a pointer
// are drawn into the page, so they're in the frames. Nothing is typed into the chat or sent anywhere: the chat scene
// only opens the room list.
//   node tools/promo-video/record.js                 record every scene, then encode
//   node tools/promo-video/record.js replay,match    record only these scenes again (the others are reused)
//   node tools/promo-video/record.js --encode        only join the scenes again
// Each scene is kept as an MP4 in the temp folder (aoe2lobby-promo-frames) for that.
// Needs ffmpeg and ffprobe with libx264: FFMPEG_DIR, else the copy that comes with Stremio, else the PATH.
// It loads the live site about ten times, which counts as visits in the analytics.
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), { execFileSync } = require('child_process');
const puppeteer = require('puppeteer');
const { writeMusic } = require('./music');

const ROOT = __dirname;
const FRAMES = path.join(os.tmpdir(), 'aoe2lobby-promo-frames');
const OUT = path.join(ROOT, '..', '..', 'promo');
const EXE = process.platform === 'win32' ? '.exe' : '';
const ffDir = [process.env.FFMPEG_DIR, path.join(process.env.LOCALAPPDATA || '', 'Programs', 'Stremio')]
    .find(d => d && fs.existsSync(path.join(d, 'ffmpeg' + EXE)));
const FFMPEG = ffDir ? path.join(ffDir, 'ffmpeg' + EXE) : 'ffmpeg', FFPROBE = ffDir ? path.join(ffDir, 'ffprobe' + EXE) : 'ffprobe';
const BASE = 'https://aoe2lobby.online';
const CARDS = 'file:///' + path.join(ROOT, 'cards.html').replace(/\\/g, '/');
const W = 1440, H = 810, DPR = 4 / 3, FPS = 30, FADE = 0.5;
const ORDER = ['title', 'lobbies', 'players', 'spectate', 'match', 'replay', 'map', 'chat', 'outro'];
const arg = process.argv[2] || '';
const ENCODE_ONLY = arg === '--encode';
const ONLY = arg && !ENCODE_ONLY ? arg.split(',') : null;
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(FRAMES, { recursive: true });
fs.mkdirSync(OUT, { recursive: true });

// ---------------------------------------------------------------- Drawn into every page
function overlayKit() {
    const CSS = `
#__cur{position:fixed;left:0;top:0;width:26px;height:26px;z-index:2147483647;pointer-events:none;
  transform:translate(-80px,-80px);transition:transform .75s cubic-bezier(.45,0,.2,1);filter:drop-shadow(0 2px 4px rgba(0,0,0,.65))}
#__ring{position:fixed;left:0;top:0;width:46px;height:46px;margin:-23px 0 0 -23px;border-radius:50%;
  border:3px solid #f2c94c;z-index:2147483646;pointer-events:none;opacity:0}
#__ring.go{animation:__ring .55s ease-out}
@keyframes __ring{0%{opacity:.95;transform:scale(.25)}100%{opacity:0;transform:scale(1.35)}}
#__cap{position:fixed;left:50%;bottom:30px;transform:translate(-50%,14px);opacity:0;z-index:2147483645;pointer-events:none;
  transition:opacity .4s ease, transform .4s ease;background:rgba(9,12,17,.9);border:1px solid rgba(212,175,55,.6);
  border-radius:14px;padding:13px 28px 14px;box-shadow:0 12px 40px rgba(0,0,0,.6);text-align:center;width:max-content;max-width:900px}
#__cap.on{opacity:1;transform:translate(-50%,0)}
#__cap b{display:block;font:700 28px/1.2 'Cinzel',Georgia,serif;color:#f1d57a;letter-spacing:.02em}
#__cap span{display:block;margin-top:5px;font:500 18px/1.35 'Outfit',system-ui,sans-serif;color:#e6edf3}
#__cap span[hidden]{display:none}
#civPopover{display:none!important}`; // a civ's bonuses open when the pointer rests on its name, over the ratings
    const ensure = () => {
        if (document.getElementById('__cap')) return;
        const st = document.createElement('style');
        st.textContent = CSS;
        const cur = document.createElement('div');
        cur.id = '__cur';
        cur.innerHTML = '<svg viewBox="0 0 26 26" width="26" height="26"><path d="M1 1v20.5l5.6-5.2 3.8 8.6 3.5-1.5-3.7-8.5h7.6z" fill="#fff" stroke="#0b0f15" stroke-width="1.6" stroke-linejoin="round"/></svg>';
        const ring = document.createElement('div');
        ring.id = '__ring';
        const cap = document.createElement('div');
        cap.id = '__cap';
        cap.innerHTML = '<b></b><span></span>';
        document.documentElement.append(st, cur, ring, cap);
    };
    window.__v = {
        place(x, y) {
            ensure();
            const c = document.getElementById('__cur');
            c.style.transition = 'none';
            c.style.transform = `translate(${x}px,${y}px)`;
            void c.offsetWidth;
            c.style.transition = '';
        },
        move(x, y, ms) {
            ensure();
            const c = document.getElementById('__cur');
            c.style.transitionDuration = ms + 'ms';
            c.style.transform = `translate(${x}px,${y}px)`;
        },
        ring(x, y) {
            ensure();
            const r = document.getElementById('__ring');
            r.style.left = x + 'px';
            r.style.top = y + 'px';
            r.classList.remove('go');
            void r.offsetWidth;
            r.classList.add('go');
        },
        caption(t, s, top) {
            ensure();
            const c = document.getElementById('__cap');
            c.style.top = top ? '24px' : '';
            c.style.bottom = top ? 'auto' : '';
            // Centred on the page beside the chat, when the chat is docked on the right
            const p = document.querySelector('.chat-panel');
            const r = p && p.getBoundingClientRect();
            const right = r && r.width > 0 && r.left > innerWidth / 2 && getComputedStyle(p).display !== 'none' ? r.left : innerWidth;
            c.style.left = right / 2 + 'px';
            c.querySelector('b').textContent = t;
            const sub = c.querySelector('span');
            sub.textContent = s || '';
            sub.hidden = !s;
            c.classList.add('on');
        },
        hide() {
            const c = document.getElementById('__cap');
            if (c) c.classList.remove('on');
        },
        on() { return !!document.querySelector('#__cap.on'); }
    };
}

// ---------------------------------------------------------------- Page helpers
let page, client, cursorAt = { x: W * 0.52, y: H * 0.58 };

async function go(url, waitMs = 0) {
    await page.goto(url, { waitUntil: 'networkidle2', timeout: 90000 }).catch(e => console.log('  goto:', e.message));
    if (waitMs) await sleep(waitMs);
    // No pointer on the title and end cards
    if (!url.startsWith(CARDS)) await page.evaluate((x, y) => window.__v && __v.place(x, y), cursorAt.x, cursorAt.y);
}
async function pointOf(sel, fx = 0.5, fy = 0.5) {
    const el = typeof sel === 'string' ? await page.$(sel) : sel;
    if (!el) throw new Error('No element ' + sel);
    const r = await el.boundingBox();
    if (!r) throw new Error('Not visible: ' + sel);
    return { x: Math.round(r.x + r.width * fx), y: Math.round(r.y + r.height * fy) };
}
async function moveTo(p, ms = 750) {
    await page.evaluate((x, y, ms) => __v.move(x, y, ms), p.x, p.y, ms);
    await page.mouse.move(p.x, p.y, { steps: 8 });
    await sleep(ms + 60);
    cursorAt = p;
}
async function clickAt(p, ms = 750) {
    await moveTo(p, ms);
    await page.evaluate((x, y) => __v.ring(x, y), p.x, p.y);
    await page.mouse.click(p.x, p.y);
}
async function caption(t, s, top = false) {
    if (await page.evaluate(() => __v.on())) {
        await page.evaluate(() => __v.hide());
        await sleep(380);
    }
    await page.evaluate((t, s, top) => __v.caption(t, s, top), t, s, top);
}
async function scrollBy(dy, ms) {
    await page.evaluate((dy, ms) => new Promise(res => {
        const from = window.scrollY, t0 = performance.now();
        const ease = t => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);
        const step = now => {
            const t = Math.min(1, (now - t0) / ms);
            window.scrollTo(0, from + dy * ease(t));
            if (t < 1) requestAnimationFrame(step); else res();
        };
        requestAnimationFrame(step);
    }), dy, ms);
}
async function clearSearch() {
    await page.evaluate(() => {
        const s = document.getElementById('searchInput');
        if (s && s.value) { s.value = ''; s.dispatchEvent(new Event('input', { bubbles: true })); }
    });
}

// ---------------------------------------------------------------- Recording
let seg = null;
async function scene(name, prepare, act) {
    if (ONLY && !ONLY.includes(name)) return;
    console.log('Scene', name);
    await prepare();
    const dir = path.join(FRAMES, name);
    fs.rmSync(dir, { recursive: true, force: true });
    fs.mkdirSync(dir, { recursive: true });
    seg = { dir, frames: [] };
    await client.send('Page.startScreencast', { format: 'jpeg', quality: 93, maxWidth: 1920, maxHeight: 1080, everyNthFrame: 1 });
    const t0 = Date.now();
    await act();
    const wall = (Date.now() - t0) / 1000;
    const s = seg;
    seg = null;
    await client.send('Page.stopScreencast').catch(() => { });
    const frames = s.frames;
    if (!frames.length) throw new Error('No frames for ' + name);
    const lines = ['ffconcat version 1.0'];
    frames.forEach((f, i) => {
        const d = i < frames.length - 1 ? frames[i + 1].ts - f.ts : Math.max(1 / FPS, wall - (f.ts - frames[0].ts));
        lines.push(`file '${path.basename(f.file)}'`, `duration ${Math.max(0.001, d).toFixed(4)}`);
    });
    lines.push(`file '${path.basename(frames[frames.length - 1].file)}'`);
    fs.writeFileSync(path.join(dir, 'list.txt'), lines.join('\n') + '\n');
    console.log(`  ${frames.length} frames, ${wall.toFixed(1)} s`);
}

async function recordAll() {
    const browser = await puppeteer.launch({ headless: true, args: ['--hide-scrollbars', '--autoplay-policy=no-user-gesture-required'] });
    page = await browser.newPage();
    await page.setViewport({ width: W, height: H, deviceScaleFactor: DPR });
    await page.evaluateOnNewDocument(overlayKit);
    client = await page.createCDPSession();
    client.on('Page.screencastFrame', e => {
        client.send('Page.screencastFrameAck', { sessionId: e.sessionId }).catch(() => { });
        if (!seg) return;
        const file = path.join(seg.dir, String(seg.frames.length).padStart(5, '0') + '.jpg');
        fs.writeFileSync(file, Buffer.from(e.data, 'base64'));
        seg.frames.push({ file, ts: e.metadata.timestamp });
    });

    // Title card
    await scene('title', async () => {
        await go(CARDS + '?scene=title');
        await page.evaluate(() => document.fonts.ready);
        await sleep(300);
    }, async () => {
        await sleep(250);
        await page.evaluate(() => document.body.classList.add('go'));
        await sleep(3600);
    });

    // Lobbies: search for the map of the busiest lobby, open a lobby to see who's in it
    let mapWord = 'arabia';
    await scene('lobbies', async () => {
        await go(BASE + '/', 6000);
        await page.evaluate(() => window.scrollTo(0, 0));
        const busiest = await page.$$eval('#lobbyGrid .lobby-card', cards => {
            let pick = null;
            for (const card of cards) {
                const rows = card.querySelectorAll('.detail-row');
                const span = rows[1] && rows[1].querySelector('span:last-child');
                const map = span ? span.textContent.trim() : '';
                const m = /(\d+)\s*\/\s*(\d+)/.exec((card.querySelector('.players-count-text') || {}).textContent || '');
                const n = m ? Number(m[1]) : 0;
                // A plain map name, not a custom .rms or scenario
                if (/^[A-Za-z][A-Za-z ]{2,18}$/.test(map) && (!pick || n > pick.n)) pick = { map, n };
            }
            return pick;
        });
        if (busiest && busiest.n >= 3) mapWord = busiest.map.toLowerCase();
        console.log('  search', mapWord, busiest);
    }, async () => {
        await caption('All the open lobbies, live', 'They appear, fill up and start as it happens');
        await sleep(2400);
        await clickAt(await pointOf('#searchInput', 0.12, 0.5));
        await caption('Filter by map, rating, mods, treaty or server', 'Or search for a host, a player or a map');
        await page.keyboard.type(mapWord, { delay: 140 });
        await sleep(1500);
        // The lobby with the most players in it, brought into view if it's further down
        const cards = await page.$$('#lobbyGrid .lobby-card');
        let best = null, most = -1, bestTop = 0;
        for (const c of cards) {
            const info = await c.evaluate(el => {
                const r = el.getBoundingClientRect();
                const m = /(\d+)\s*\/\s*(\d+)/.exec((el.querySelector('.players-count-text') || {}).textContent || '');
                return { shown: !!el.offsetParent, top: r.top, n: m ? Number(m[1]) : 0 };
            });
            if (info.shown && info.n > most) { best = c; most = info.n; bestTop = info.top; }
        }
        if (best && bestTop > H - 300) {
            await scrollBy(Math.round(bestTop - 220), 1200);
            await sleep(300);
        }
        if (best) {
            await clickAt(await pointOf(best, 0.62, 0.3));
            await caption("See who's in each lobby", 'Their rating, games played and win rate');
            await sleep(700);
            // Bring the players up the screen, clear of the caption
            const list = await best.$('.player-list');
            const box = list && await list.boundingBox();
            await scrollBy(box ? Math.max(120, Math.round(box.y - 150)) : 300, 1400);
            const row = list && await list.$('.civ-chip');
            if (row) await moveTo(await pointOf(row, 0.5, 0.5), 700);
            await sleep(1700);
        }
    });

    // Players tab
    await scene('players', async () => {
        await clearSearch();
        await page.evaluate(() => { document.querySelectorAll('.lobby-card.expanded').forEach(c => c.classList.remove('expanded')); window.scrollTo(0, 0); });
        // Load it once off camera, so it opens full
        await page.click('#viewPlayersBtn');
        await sleep(5000);
        await page.click('#viewLobbiesBtn');
        await sleep(1500);
        await page.evaluate(() => window.scrollTo(0, 0));
    }, async () => {
        await sleep(300);
        await clickAt(await pointOf('#viewPlayersBtn'));
        await caption("Who's in a lobby right now", 'Sorted by rating, with games played and win rate');
        await sleep(1900);
        await scrollBy(300, 1700);
        await sleep(1700);
    });

    // Spectate tab
    let matchHref = null;
    await scene('spectate', async () => {
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.click('#viewSpectateBtn');
        await sleep(1500);
        // The best games first, each with its own ladder's ratings (new games' players can take a moment to show)
        await page.select('#spectateSort', 'rating');
        await page.select('#spectateEloType', 'auto');
        await sleep(6000);
        await scrollBy(900, 800);
        await sleep(2500);
        await page.evaluate(() => window.scrollTo(0, 0));
        // A random map team game with its players shown, for the match scene
        matchHref = await page.$$eval('#spectateGrid .spectate-card', cards => {
            let best = null, most = 0;
            for (const c of cards) {
                const a = c.querySelector('a[href^="/spectate/"]');
                const n = c.querySelectorAll('.civ-chip').length;
                if (a && n > most && n <= 8 && /Random Map/.test(c.textContent)) { best = a.getAttribute('href'); most = n; }
            }
            return best;
        });
        console.log('  match', matchHref);
        await page.click('#viewPlayersBtn');
        await sleep(1500);
        await page.evaluate(() => window.scrollTo(0, 0));
    }, async () => {
        await sleep(300);
        await clickAt(await pointOf('#viewSpectateBtn'));
        await caption('Spectate games in progress', 'Ranked, Quick Play and open lobbies, with every player and civ');
        await sleep(1800);
        await scrollBy(430, 1900);
        await sleep(2200);
    });

    // A game in progress: ratings on every ladder
    await scene('match', async () => {
        await go(BASE + (matchHref || '/'), 6000);
        await page.evaluate(() => window.scrollTo(0, 0));
    }, async () => {
        const watch = (await page.$$('a, button')).length ? await page.evaluateHandle(() =>
            [...document.querySelectorAll('a, button')].find(b => /Watch in game/i.test(b.textContent))) : null;
        await caption('Watch it in the game with one click', 'Or copy the link and send it to a friend');
        if (watch && watch.asElement()) await moveTo(await pointOf(watch.asElement()), 900);
        await sleep(1900);
        await scrollBy(330, 1500);
        await caption('Every player, on every ladder', 'Rating, games, win rate, streak and best');
        const chips = await page.$$('.civ-chip');
        for (const c of chips.slice(0, 3)) {
            const p = await pointOf(c, 1.6, 2.1).catch(() => null);
            if (p && p.y < H - 140) { await moveTo(p, 700); await sleep(500); }
        }
        await sleep(1600);
    });

    // Replay viewer
    await scene('replay', async () => {
        await go(BASE + '/replay?player=TheViper', 0);
        await page.waitForSelector('#rvGames li', { timeout: 60000 });
        const href = await page.$$eval('#rvGames li', lis => {
            const won = lis.find(li => /Won/.test(li.textContent) && /\b(2\d|3\d|4\d):\d\d\b/.test(li.textContent) && /Arena|Arabia|Hideout|Fortress|Black Forest/.test(li.textContent));
            const any = won || lis.find(li => /Won/.test(li.textContent)) || lis[0];
            return any.querySelector('a').getAttribute('href');
        });
        console.log('  replay', href);
        await go(BASE + href, 0);
        await page.waitForSelector('.rv-play', { timeout: 90000 });
        await sleep(2500);
        await page.select('.rv-speed', '32');
        await page.evaluate(() => { if (document.activeElement) document.activeElement.blur(); window.scrollTo(0, 0); });
    }, async () => {
        // At the top here: the timeline is at the bottom
        await caption('Watch any recent game in your browser', 'No file, no game installed: the map, buildings, units, ages and techs', true);
        await sleep(1200);
        await clickAt(await pointOf('.rv-scrub', 0.42, 0.5), 900);
        await sleep(500);
        await clickAt(await pointOf('.rv-play'), 700);
        await moveTo({ x: Math.round(W * 0.36), y: Math.round(H * 0.45) }, 900);
        await sleep(5200);
    });

    // A map's page
    await scene('map', async () => {
        await go(BASE + '/maps/arabia', 3500);
        await page.evaluate(() => window.scrollTo(0, 0));
    }, async () => {
        await caption('A page for every map', 'Its open lobbies and the players who play it most');
        await sleep(2300);
        await scrollBy(560, 2200);
        await sleep(2300);
    });

    // Live chat: the rooms (nothing is typed into the message box or sent)
    await scene('chat', async () => {
        await go(BASE + '/', 4000);
        // The home page opens the last view used: back to the lobbies
        await page.click('#viewLobbiesBtn');
        await sleep(1500);
        await page.evaluate(() => window.scrollTo(0, 0));
    }, async () => {
        await caption('Live chat on every page', 'A room for everyone, and one for each map');
        await sleep(1300);
        await clickAt(await pointOf('.chat-room-btn'), 900);
        await sleep(700);
        await clickAt(await pointOf('.chat-room-search', 0.3, 0.5), 600);
        await page.keyboard.type(mapWord.slice(0, 3), { delay: 170 });
        await sleep(2400);
    });

    // End card
    await scene('outro', async () => {
        await go(CARDS + '?scene=outro');
        await page.evaluate(() => document.fonts.ready);
        await sleep(300);
    }, async () => {
        await sleep(250);
        await page.evaluate(() => document.body.classList.add('go'));
        await sleep(4600);
    });

    await browser.close();
}

// ---------------------------------------------------------------- Encoding
function probe(file) {
    return Number(execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', file]).toString().trim());
}
function encode() {
    const parts = [];
    for (const name of ORDER) {
        const dir = path.join(FRAMES, name), list = path.join(dir, 'list.txt'), out = path.join(FRAMES, name + '.mp4');
        if (fs.existsSync(list)) {
            execFileSync(FFMPEG, ['-y', '-v', 'error', '-f', 'concat', '-safe', '0', '-i', list,
                '-vf', `fps=${FPS},scale=1920:1080:flags=lanczos,format=yuv420p`, '-c:v', 'libx264', '-preset', 'medium', '-crf', '12', out]);
            // A scene's JPEGs take about 100 MB; its MP4 is kept, so one scene can be recorded again on its own
            fs.rmSync(dir, { recursive: true, force: true });
        } else if (!fs.existsSync(out)) {
            console.log('Missing scene', name);
            continue;
        }
        parts.push({ name, out, dur: probe(out) });
        console.log(`${name}: ${parts[parts.length - 1].dur.toFixed(2)} s`);
    }
    const args = ['-y', '-v', 'error'];
    for (const p of parts) args.push('-i', p.out);
    const f = [];
    parts.forEach((p, i) => f.push(`[${i}:v]settb=AVTB,fps=${FPS},format=yuv420p[s${i}]`));
    let last = 's0', offset = parts[0].dur;
    const cuts = [];   // the middle of each crossfade, for the music
    for (let i = 1; i < parts.length; i++) {
        offset -= FADE;
        cuts.push(offset + FADE / 2);
        f.push(`[${last}][s${i}]xfade=transition=fade:duration=${FADE}:offset=${offset.toFixed(3)}[x${i}]`);
        last = `x${i}`;
        offset += parts[i].dur;
    }
    const total = offset;
    f.push(`[${last}]fade=t=in:st=0:d=0.35,fade=t=out:st=${(total - 0.6).toFixed(3)}:d=0.6[v]`);
    const silent = path.join(FRAMES, 'silent.mp4');
    args.push('-filter_complex', f.join(';'), '-map', '[v]', '-c:v', 'libx264', '-preset', 'slow', '-crf', '18',
        '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-r', String(FPS), silent);
    execFileSync(FFMPEG, args);

    // The music, written for these cuts (music.js), then the video with it
    const wav = path.join(FRAMES, 'music.wav');
    const m = writeMusic(wav, { total: probe(silent), cuts });
    console.log(`Music: ${m.bars} bars at ${m.bpm.toFixed(1)} bpm, peak ${m.peak.toFixed(2)}`);
    const final = path.join(OUT, 'aoe2lobby-promo.mp4');
    execFileSync(FFMPEG, ['-y', '-v', 'error', '-i', silent, '-i', wav, '-map', '0:v', '-map', '1:a', '-c:v', 'copy',
        '-c:a', 'aac', '-b:a', '192k', '-shortest', '-movflags', '+faststart', final]);
    console.log('Video', final, probe(final).toFixed(2), 's', (fs.statSync(final).size / 1e6).toFixed(1), 'MB');

    // A copy under 10 MB, for uploads that cap the file size: two passes at the bitrate that fits
    const upload = path.join(OUT, 'aoe2lobby-promo-upload.mp4'), log = path.join(FRAMES, 'x264pass');
    const kbps = Math.floor((9.3 * 8e3) / total - 128);
    const v = ['-c:v', 'libx264', '-preset', 'slow', '-b:v', `${kbps}k`, '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-passlogfile', log];
    execFileSync(FFMPEG, ['-y', '-v', 'error', '-i', final, ...v, '-pass', '1', '-an', '-f', 'null', process.platform === 'win32' ? 'NUL' : '/dev/null']);
    execFileSync(FFMPEG, ['-y', '-v', 'error', '-i', final, ...v, '-pass', '2', '-c:a', 'aac', '-b:a', '128k', '-movflags', '+faststart', upload]);
    console.log('Upload copy', upload, (fs.statSync(upload).size / 1e6).toFixed(1), 'MB at', kbps, 'kb/s');
}

(async () => {
    if (!ENCODE_ONLY) await recordAll();
    encode();
})().catch(e => { console.error(e); process.exit(1); });
