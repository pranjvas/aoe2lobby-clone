// Screenshots of the live site for a post: promo/screenshots/*.png (git-ignored), 2880x1800 (a 1440x900 window at
// 2x) and one phone shot. No captions or pointer. Nothing is typed into the chat or sent anywhere.
//   node tools/promo-video/screenshots.js
'use strict';
const fs = require('fs'), path = require('path');
const puppeteer = require('puppeteer');

const OUT = path.join(__dirname, '..', '..', 'promo', 'screenshots');
const BASE = 'https://aoe2lobby.online';
const W = 1440, H = 900;
const sleep = ms => new Promise(r => setTimeout(r, ms));
fs.mkdirSync(OUT, { recursive: true });

(async () => {
    const browser = await puppeteer.launch({ headless: true, args: ['--hide-scrollbars'] });
    const page = await browser.newPage();
    await page.setViewport({ width: W, height: H, deviceScaleFactor: 2 });
    const go = async (url, ms) => {
        await page.goto(BASE + url, { waitUntil: 'networkidle2', timeout: 90000 }).catch(e => console.log('goto', e.message));
        await sleep(ms);
    };
    const shot = async name => {
        await page.evaluate(() => document.activeElement && document.activeElement.blur());
        await page.screenshot({ path: path.join(OUT, name + '.png') });
        console.log('shot', name);
    };
    const scrollTo = y => page.evaluate(y => window.scrollTo(0, y), y);
    const topOf = async el => { const b = await el.boundingBox(); return b ? b.y + await page.evaluate(() => window.scrollY) : 0; };

    // The lobby list
    await go('/', 6000);
    await page.click('#viewLobbiesBtn');
    await sleep(1500);
    await scrollTo(0);
    await shot('01-lobbies');

    // The lobby with the most players in it, opened to show them
    const card = await page.evaluateHandle(() => {
        let best = null, most = -1;
        for (const c of document.querySelectorAll('#lobbyGrid .lobby-card')) {
            const m = /(\d+)\s*\/\s*(\d+)/.exec((c.querySelector('.players-count-text') || {}).textContent || '');
            const n = m ? Number(m[1]) : 0;
            if (c.offsetParent && n > most) { best = c; most = n; }
        }
        return best;
    });
    if (card.asElement()) {
        await card.asElement().evaluate(c => c.classList.add('expanded'));
        await sleep(800);
        await scrollTo(Math.max(0, await topOf(card.asElement()) - 120));
        await sleep(500);
        await shot('02-lobby-players');
    }
    await page.evaluate(() => document.querySelectorAll('.lobby-card.expanded').forEach(c => c.classList.remove('expanded')));

    // Games in progress, best first
    await scrollTo(0);
    await page.click('#viewSpectateBtn');
    await sleep(1500);
    await page.select('#spectateSort', 'rating');
    await page.select('#spectateEloType', 'auto');
    await sleep(6000);
    await scrollTo(900);
    await sleep(2500);
    await scrollTo(0);
    await sleep(800);
    await shot('03-spectate');
    const match = await page.$$eval('#spectateGrid .spectate-card', cards => {
        let best = null, most = 0;
        for (const c of cards) {
            const a = c.querySelector('a[href^="/spectate/"]');
            const n = c.querySelectorAll('.civ-chip').length;
            if (a && n > most && n <= 8 && /Random Map/.test(c.textContent)) { best = a.getAttribute('href'); most = n; }
        }
        return best;
    });

    // One game: every player's ratings on every ladder
    if (match) {
        await go(match, 6000);
        await shot('04-game');
        const chip = await page.$('.civ-chip');
        if (chip) {
            await scrollTo(Math.max(0, await topOf(chip) - 150));
            await sleep(600);
            await shot('05-game-players');
        }
    }

    // A replay, partway through
    await go('/replay?player=TheViper', 0);
    await page.waitForSelector('#rvGames li', { timeout: 60000 });
    const replay = await page.$$eval('#rvGames li', lis => {
        const won = lis.find(li => /Won/.test(li.textContent) && /\b(2\d|3\d|4\d):\d\d\b/.test(li.textContent) && /Arena|Arabia|Hideout|Fortress|Black Forest/.test(li.textContent));
        return (won || lis[0]).querySelector('a').getAttribute('href');
    });
    await go(replay, 0);
    await page.waitForSelector('.rv-now', { timeout: 90000 });
    await sleep(2500);
    await page.click('.rv-now');
    await page.keyboard.type('19:30');
    await page.keyboard.press('Enter');
    await sleep(2500);
    await scrollTo(0);
    await shot('06-replay');

    // A map's page
    await go('/maps/arabia', 3500);
    await shot('07-map-arabia');

    // The phone layout
    await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    await go('/', 6000);
    await page.click('#viewLobbiesBtn').catch(() => { });
    await sleep(1500);
    // Past the filters, to the first lobbies
    const first = await page.$('#lobbyGrid .lobby-card');
    await scrollTo(first ? Math.max(0, await topOf(first) - 24) : 0);
    await sleep(600);
    await shot('08-phone');

    await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
