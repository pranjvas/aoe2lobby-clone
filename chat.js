// The live chat panel (served by chat-server.js): an "All players" room and one room per map. The page follows one room
// over a stream (/api/chat/stream?room=) and sends with POST /api/chat. A map's page opens its map's room (data-room on
// this script tag), and the Maps view offers the room of the map it shows (app.js sets window.aoe2ChatMap and sends the
// aoe2:map event). On a wide screen the panel sits beside the page; on a narrower one it opens over it from a button.
// Kept in this browser only (aoe2Chat, local storage): the name picked, whether the panel is open and the room last picked.
// Moderators sign in by typing /mod in the chat and then the moderators' key (kept as aoe2ChatMod): Delete and Mute then
// show beside each message, and the shield button opens the mutes, Clear this room and Sign out (POST /api/chat/mod).
(function () {
    'use strict';
    const script = document.currentScript;
    const KEY = 'aoe2Chat';
    const GLOBAL = 'global';
    const GLOBAL_NAME = 'All players';
    const DOCK_MIN = 1280; // px: wide enough for the panel beside the page
    const MESSAGES_MAX = 1500; // as many as the server keeps per room (chat-server.js ROOM_KEEP)
    const NAME_MIN = 2, NAME_MAX = 20;
    const pageRoom = (script && script.dataset.room) || null;
    const pageRoomName = (script && script.dataset.roomName) || null;
    const MOD_STORE = 'aoe2ChatMod';
    let modKey = null;
    try { modKey = localStorage.getItem(MOD_STORE) || null; } catch (e) { }

    const str = v => (typeof v === 'string' ? v : '');
    let saved = {};
    try { saved = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { saved = {}; }
    if (typeof saved !== 'object' || Array.isArray(saved)) saved = {};
    const st = {
        name: str(saved.name).slice(0, NAME_MAX),
        // Open by itself only beside the page (unless closed there before); over the page it waits for the button
        open: window.innerWidth >= DOCK_MIN && saved.open !== false,
        room: pageRoom || str(saved.room) || GLOBAL,
        roomName: pageRoom ? str(pageRoomName) : str(saved.roomName),
        you: null, // this visitor's tag, as the server gives it
        messages: [],
        more: false,   // the server has messages of this room older than the ones here
        paged: false,  // earlier pages were loaded, so the top says when there are no more
        failed: false, // loading an earlier page failed: the top offers another try
        fresh: false,  // a message came while further up
        loaded: false, // the room's messages have arrived
        unread: 0,
        online: null,
        total: null,
        suggest: null // { room, name }: the map the Maps view shows
    };

    // picked: the visitor chose this room (a map page's own room isn't remembered). Whether the panel is open is
    // remembered beside the page only: opening it over a narrow page says nothing about a wide one.
    function persist(picked) {
        if (picked) { saved.room = st.room; saved.roomName = st.roomName; }
        saved.name = st.name;
        if (window.innerWidth >= DOCK_MIN) saved.open = st.open;
        try {
            localStorage.setItem(KEY, JSON.stringify({ name: saved.name, open: saved.open, room: saved.room, roomName: saved.roomName }));
        } catch (e) { }
    }

    // ------------------------------------------------------------------------------------------------------- the panel
    const launcher = document.createElement('button');
    launcher.type = 'button';
    launcher.className = 'chat-launcher';
    launcher.setAttribute('aria-controls', 'chatPanel');
    launcher.setAttribute('aria-expanded', 'false');
    launcher.innerHTML = '<span class="chat-launcher-icon" aria-hidden="true">&#x1F4AC;</span><span>Chat</span>' +
        '<span class="chat-launcher-online"></span><span class="chat-badge" hidden></span>';

    const panel = document.createElement('aside');
    panel.id = 'chatPanel';
    panel.className = 'chat-panel';
    panel.setAttribute('aria-label', 'Live chat');
    panel.innerHTML = `
        <div class="chat-head">
            <button type="button" class="chat-room-btn" aria-expanded="false" title="Change room">
                <span class="chat-room-name"></span><span class="chat-caret" aria-hidden="true">&#x25BE;</span>
            </button>
            <span class="chat-online" title="People in this room now"></span>
            <button type="button" class="chat-mod-btn" hidden aria-expanded="false" aria-controls="chatMod" aria-label="Moderator tools" title="Moderator tools">&#x1F6E1;&#xFE0F;</button>
            <button type="button" class="chat-close" aria-label="Close the chat" title="Close">&times;</button>
        </div>
        <div class="chat-rooms" hidden>
            <input type="search" class="chat-room-search" placeholder="Find a map's room" aria-label="Find a map's room" maxlength="60" autocomplete="off">
            <ul class="chat-room-list" aria-label="Rooms"></ul>
        </div>
        <div class="chat-mod" id="chatMod" hidden>
            <form class="chat-mod-login">
                <label class="chat-mod-label">Moderator key
                    <input type="password" class="chat-mod-key" maxlength="200" autocomplete="current-password" spellcheck="false"></label>
                <div class="chat-mod-row">
                    <button type="submit" class="chat-small-btn primary">Sign in</button>
                    <button type="button" class="chat-small-btn chat-mod-cancel">Cancel</button>
                </div>
            </form>
            <div class="chat-mod-tools">
                <p class="chat-mod-note">You're a moderator. <strong>Delete</strong> and <strong>Mute</strong> are beside each message.</p>
                <h3 class="chat-mod-sub">Muted now</h3>
                <ul class="chat-mute-list" aria-label="Muted people"></ul>
                <div class="chat-mod-row">
                    <button type="button" class="chat-small-btn danger chat-clear">Clear this room</button>
                    <button type="button" class="chat-small-btn chat-mod-out">Sign out</button>
                </div>
            </div>
        </div>
        <button type="button" class="chat-suggest" hidden></button>
        <ol class="chat-messages" role="log" aria-live="polite" aria-label="Messages"></ol>
        <button type="button" class="chat-jump" hidden>New messages &darr;</button>
        <form class="chat-form" autocomplete="off">
            <div class="chat-as">Chatting as <button type="button" class="chat-name-btn" title="Change your name"></button></div>
            <label class="chat-name-row" hidden><span>Your name</span>
                <input class="chat-name-input" maxlength="${NAME_MAX}" placeholder="Pick a name" autocomplete="nickname"></label>
            <div class="chat-send-row">
                <input class="chat-input" maxlength="300" aria-label="Message" enterkeyhint="send">
                <button type="submit" class="chat-send">Send</button>
            </div>
            <p class="chat-status" role="status"></p>
        </form>
        <p class="chat-rules">Messages are public, and each room keeps its last 1,500. Be kind, and no spam.</p>`;

    const $ = sel => panel.querySelector(sel);
    const roomBtn = $('.chat-room-btn'), roomNameEl = $('.chat-room-name'), onlineEl = $('.chat-online');
    const roomsBox = $('.chat-rooms'), roomSearch = $('.chat-room-search'), roomList = $('.chat-room-list');
    const suggestBtn = $('.chat-suggest'), list = $('.chat-messages'), jumpBtn = $('.chat-jump');
    const form = $('.chat-form'), asRow = $('.chat-as'), nameBtn = $('.chat-name-btn'), nameRow = $('.chat-name-row');
    const nameInput = $('.chat-name-input'), input = $('.chat-input'), sendBtn = $('.chat-send'), statusEl = $('.chat-status');
    const launcherOnline = launcher.querySelector('.chat-launcher-online'), badge = launcher.querySelector('.chat-badge');
    const modBtn = $('.chat-mod-btn'), modBox = $('.chat-mod'), modLogin = $('.chat-mod-login'), modKeyInput = $('.chat-mod-key');
    const modTools = $('.chat-mod-tools'), muteList = $('.chat-mute-list'), clearBtn = $('.chat-clear');

    document.body.append(launcher, panel);

    function layout() {
        const docked = st.open && window.innerWidth >= DOCK_MIN;
        panel.hidden = !st.open;
        launcher.hidden = st.open;
        launcher.setAttribute('aria-expanded', String(st.open));
        document.body.classList.toggle('chat-docked', docked);
        document.body.classList.toggle('chat-overlay', st.open && !docked);
        document.body.classList.toggle('chat-closed', !st.open);
    }

    function setOpen(open, focus) {
        st.open = open;
        if (open) { st.unread = 0; showBadge(); }
        persist(false);
        layout();
        if (open) {
            scrollToEnd();
            if (focus) (st.name ? input : nameInput).focus();
        } else {
            closeRooms();
            if (focus) launcher.focus();
        }
    }

    function showBadge() {
        badge.hidden = !st.unread;
        badge.textContent = st.unread > 99 ? '99+' : String(st.unread);
    }

    function showOnline() {
        onlineEl.textContent = st.online === null ? '' : `${st.online} here`;
        onlineEl.title = st.online === null ? '' : `${st.online} ${st.online === 1 ? 'person is' : 'people are'} in this room now` +
            (st.total !== null ? `, ${st.total} in the chat` : '');
        launcherOnline.textContent = st.total ? `${st.total} online` : '';
    }

    function showRoom() {
        const name = st.room === GLOBAL ? GLOBAL_NAME : (st.roomName || st.room);
        roomNameEl.textContent = name;
        input.placeholder = st.room === GLOBAL ? 'Message everyone' : `Message the ${name} room`;
        showSuggest();
    }

    function showName() {
        const naming = !st.name || !nameRow.hidden;
        asRow.hidden = naming;
        nameRow.hidden = !naming;
        nameBtn.textContent = st.name;
        if (!st.name) nameInput.value = '';
    }

    // kind 'ok': done (green, and it goes after a while); otherwise a problem
    let statusTimer = null;
    function setStatus(text, kind) {
        clearTimeout(statusTimer);
        statusEl.textContent = text || '';
        statusEl.classList.toggle('ok', kind === 'ok');
        if (kind === 'ok' && text) statusTimer = setTimeout(() => { if (statusEl.textContent === text) setStatus(''); }, 8000);
    }

    function showSuggest() {
        const s = st.suggest;
        suggestBtn.hidden = !s || s.room === st.room;
        if (s) suggestBtn.textContent = `\u{1F4AC} Chat about ${s.name}`;
    }

    // ---------------------------------------------------------------------------------------------------- messages
    const pad = n => String(n).padStart(2, '0');
    function timeText(at) {
        const d = new Date(at), now = new Date();
        const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        if (d.toDateString() === now.toDateString()) return hm;
        // A weekday names one day only within the last week
        if (now - d < 6 * 24 * 3600 * 1000) return d.toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + hm;
        const year = d.getFullYear() === now.getFullYear() ? {} : { year: 'numeric' };
        return d.toLocaleDateString(undefined, { day: 'numeric', month: 'short', ...year }) + ' ' + hm;
    }

    // A steady colour per name and tag, light enough to read on the dark panel
    function colorOf(key) {
        let h = 0;
        for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
        return `hsl(${h % 360}, 70%, 72%)`;
    }

    function validMessage(m) {
        return m && Number.isSafeInteger(m.id) && Number.isFinite(m.at) && typeof m.name === 'string' &&
            typeof m.tag === 'string' && typeof m.text === 'string';
    }

    function smallButton(cls, text, title) {
        const b = document.createElement('button');
        b.type = 'button';
        b.className = cls;
        b.textContent = text;
        if (title) b.title = title;
        return b;
    }

    function span(cls, text) {
        const s = document.createElement('span');
        s.className = cls;
        s.textContent = text;
        return s;
    }

    function messageEl(m) {
        const li = document.createElement('li');
        li.className = 'chat-msg' + (st.you && m.tag === st.you && m.name === st.name ? ' own' : '');
        li.dataset.id = String(m.id);
        const time = span('chat-time', timeText(m.at));
        time.title = new Date(m.at).toLocaleString();
        const name = span('chat-name', m.name);
        name.style.color = colorOf(m.name + '#' + m.tag);
        const tag = span('chat-tag', '#' + m.tag);
        tag.title = "This person's tag: two people with the same name have different tags";
        li.append(time, name, tag, span('chat-text', m.text));
        if (modKey) {
            const acts = document.createElement('span');
            acts.className = 'chat-mod-acts';
            acts.append(smallButton('chat-del', 'Delete', 'Delete this message'), smallButton('chat-mute', 'Mute', `Mute ${m.name} #${m.tag}`));
            li.append(acts);
        }
        return li;
    }

    const nearEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    let atEnd = true; // as of the last scroll: the list keeps to the newest message when its size changes
    function scrollToEnd() {
        list.scrollTop = list.scrollHeight;
        atEnd = true;
        st.fresh = false;
        showJump();
    }
    function showJump() {
        if (nearEnd()) st.fresh = false;
        const far = list.scrollHeight - list.scrollTop - list.clientHeight > list.clientHeight;
        jumpBtn.hidden = !st.fresh && !far;
        jumpBtn.innerHTML = st.fresh ? 'New messages &darr;' : 'Latest &darr;';
    }

    function renderAll() {
        list.textContent = '';
        if (!st.loaded) {
            list.append(Object.assign(document.createElement('li'), { className: 'chat-empty', textContent: 'Connecting…' }));
            return;
        }
        if (!st.messages.length && !st.more) {
            const name = st.room === GLOBAL ? 'this room' : `the ${st.roomName || st.room} room`;
            list.append(Object.assign(document.createElement('li'), { className: 'chat-empty', textContent: `No messages in ${name} yet. Say hello!` }));
            return;
        }
        const frag = document.createDocumentFragment();
        for (const m of st.messages) frag.append(messageEl(m));
        list.append(frag);
        showOlderRow();
        scrollToEnd();
        fillUp();
    }

    // The room as one long list, newest at the bottom: a page starts with the newest messages, and each earlier page, up
    // to what the server keeps, loads while the reader is still OLDER_AHEAD px from the top, so scrolling up doesn't
    // stop. A short list that leaves room above loads until it's full. The top line says it's loading, that there is
    // nothing earlier, or offers another try after a failure.
    const OLDER_AHEAD = 500;
    let olderBusy = false;
    function fillUp() {
        if (st.more && !st.failed && !olderBusy && list.clientHeight > 0 && list.scrollTop < OLDER_AHEAD) loadOlder();
    }
    function showOlderRow() {
        const text = !st.loaded ? '' : st.more ? (st.failed ? null : 'Loading earlier messages…') : (st.paged && st.messages.length ? 'No earlier messages' : '');
        let row = list.querySelector('.chat-older');
        if (text === '') { if (row) row.remove(); return; }
        if (!row) {
            row = document.createElement('li');
            row.className = 'chat-older';
            list.prepend(row);
        }
        if (text === null) row.replaceChildren("Couldn't load earlier messages. ", smallButton('chat-older-btn', 'Try again', ''));
        else row.textContent = text;
    }
    async function loadOlder() {
        if (olderBusy || !st.more || !st.loaded) return;
        olderBusy = true;
        st.failed = false;
        showOlderRow();
        const room = st.room, first = st.messages[0], before = first ? first.id : Number.MAX_SAFE_INTEGER;
        let d = null;
        try {
            const r = await fetch(`/api/chat/older?room=${encodeURIComponent(room)}&before=${before}`, { cache: 'no-store' });
            if (r.ok) d = await r.json();
        } catch (e) { }
        olderBusy = false;
        // Meanwhile another room was opened, or the stream reconnected with the newest messages: these don't belong
        if (room !== st.room || (st.messages[0] ? st.messages[0] !== first : !!first)) { showOlderRow(); fillUp(); return; }
        if (d && Array.isArray(d.messages)) {
            const have = new Set(st.messages.map(m => m.id));
            const add = d.messages.filter(m => validMessage(m) && m.id < before && !have.has(m.id));
            st.more = d.more === true && d.messages.length > 0 && st.messages.length + add.length < MESSAGES_MAX;
            st.messages = add.concat(st.messages);
            st.paged = true;
            // What's on screen stays where it is: the list grows above it
            const height = list.scrollHeight, top = list.scrollTop;
            const row = list.querySelector('.chat-older'), frag = document.createDocumentFragment();
            for (const m of add) frag.append(messageEl(m));
            if (row) row.after(frag); else list.prepend(frag);
            showOlderRow();
            list.scrollTop = top + list.scrollHeight - height;
            showJump();
            fillUp();
        } else {
            st.failed = true;
            showOlderRow();
        }
    }
    list.addEventListener('click', e => { if (e.target.closest('.chat-older-btn')) loadOlder(); });
    list.addEventListener('scroll', () => { atEnd = nearEnd(); showJump(); fillUp(); }, { passive: true });
    // The keyboard on a phone, the rooms box or the window: the newest message stays in view at the bottom
    if (typeof ResizeObserver === 'function') {
        new ResizeObserver(() => { if (atEnd) scrollToEnd(); else showJump(); fillUp(); }).observe(list);
    }

    function addMessage(m) {
        if (st.messages.some(x => x.id === m.id)) return;
        const end = nearEnd();
        if (!st.messages.length) list.querySelector('.chat-empty')?.remove(); // the "No messages yet" line
        st.messages.push(m);
        list.append(messageEl(m));
        while (st.messages.length > MESSAGES_MAX) {
            const old = st.messages.shift();
            const el = list.querySelector(`li[data-id="${old.id}"]`);
            if (el) {
                // Reading further up: the text stays where it is
                const height = list.scrollHeight;
                el.remove();
                if (!end) list.scrollTop -= height - list.scrollHeight;
            }
        }
        const mine = st.you && m.tag === st.you && m.name === st.name;
        if (end || mine) scrollToEnd();
        else { st.fresh = true; showJump(); }
        if (!st.open && !mine) { st.unread++; showBadge(); }
    }

    function removeMessages(ids) {
        const gone = new Set(ids);
        st.messages = st.messages.filter(m => !gone.has(m.id));
        for (const li of [...list.children]) if (gone.has(Number(li.dataset.id))) li.remove();
        if (!st.messages.length) renderAll();
        else { showOlderRow(); showJump(); fillUp(); }
    }

    // ------------------------------------------------------------------------------------------------------ the stream
    let source = null, retryTimer = null;
    function connect() {
        clearTimeout(retryTimer);
        if (source) source.close();
        const room = st.room;
        const es = new EventSource('/api/chat/stream?room=' + encodeURIComponent(room));
        source = es;
        es.onmessage = e => {
            if (source !== es) return;
            let d;
            try { d = JSON.parse(e.data); } catch (x) { return; }
            if (!d || typeof d !== 'object') return;
            if (d.t === 'hist' && d.room === room) {
                st.you = typeof d.you === 'string' ? d.you : null;
                if (typeof d.name === 'string') st.roomName = d.name;
                const hist = (Array.isArray(d.messages) ? d.messages : []).filter(validMessage).slice(-MESSAGES_MAX);
                // The stream came back while someone reads further up (a deploy restarts the server): when the newest
                // messages carry on from the ones here, the earlier ones and the place stay
                const at = st.loaded && !nearEnd() && hist.length && st.messages.length && st.messages.at(-1).id >= hist[0].id
                    ? st.messages.findIndex(m => m.id >= hist[0].id) : -1;
                st.loaded = true;
                st.online = Number.isSafeInteger(d.online) ? d.online : null;
                st.total = Number.isSafeInteger(d.total) ? d.total : null;
                showRoom();
                showOnline();
                if (at > 0) {
                    const top = list.scrollTop, last = st.messages.at(-1).id;
                    for (const li of [...list.children]) if (Number(li.dataset.id) >= hist[0].id) li.remove();
                    st.messages = st.messages.slice(0, at).concat(hist);
                    const frag = document.createDocumentFragment();
                    for (const m of hist) frag.append(messageEl(m));
                    list.append(frag);
                    list.scrollTop = top;
                    if (hist.at(-1).id > last) st.fresh = true;
                    showJump();
                    st.failed = false;
                    fillUp();
                } else {
                    st.messages = hist;
                    st.more = d.more === true;
                    st.paged = st.failed = st.fresh = false;
                    renderAll();
                }
                if (statusEl.dataset.offline) { setStatus(''); delete statusEl.dataset.offline; }
            } else if (d.t === 'msg' && validMessage(d.m)) {
                addMessage(d.m);
            } else if (d.t === 'del' && Array.isArray(d.ids)) {
                // all: the room was cleared; tag: someone's messages went (a page can show more than the server keeps)
                if (d.all) { st.more = false; removeMessages(st.messages.map(m => m.id)); }
                else removeMessages(d.ids.concat(typeof d.tag === 'string' ? st.messages.filter(m => m.tag === d.tag).map(m => m.id) : []));
            } else if (d.t === 'online') {
                if (Number.isSafeInteger(d.online)) st.online = d.online;
                if (Number.isSafeInteger(d.total)) st.total = d.total;
                showOnline();
            }
        };
        es.onerror = () => {
            if (source !== es) return;
            if (es.readyState !== EventSource.CLOSED) return; // the browser reconnects by itself
            // Refused: a room the server doesn't have opens All players instead; otherwise (too busy) try again later
            if (!st.loaded && room !== GLOBAL) { switchRoom(GLOBAL, GLOBAL_NAME, false); return; }
            statusEl.dataset.offline = '1';
            setStatus('The chat is unavailable. Trying again…');
            retryTimer = setTimeout(connect, 15000);
        };
    }

    function switchRoom(room, name, picked) {
        if (room === st.room && st.loaded) { closeRooms(); return; }
        st.room = room;
        st.roomName = room === GLOBAL ? GLOBAL_NAME : name;
        st.messages = [];
        st.more = st.paged = st.failed = st.fresh = false;
        st.loaded = false;
        st.online = null;
        st.unread = 0;
        showBadge();
        showRoom();
        showOnline();
        renderAll();
        closeRooms();
        persist(picked);
        connect();
    }

    // ------------------------------------------------------------------------------------------------------- the rooms
    let roomsRequest = 0, roomsTimer = null;
    function openRooms() {
        closeMod();
        roomsBox.hidden = false;
        roomBtn.setAttribute('aria-expanded', 'true');
        roomSearch.value = '';
        loadRooms('');
        roomSearch.focus();
    }
    function closeRooms() {
        if (roomsBox.hidden) return;
        roomsBox.hidden = true;
        roomBtn.setAttribute('aria-expanded', 'false');
    }

    async function loadRooms(q) {
        const request = ++roomsRequest;
        if (!roomList.children.length) roomList.innerHTML = '<li class="chat-room-note">Loading rooms…</li>';
        try {
            const r = await fetch('/api/chat/rooms' + (q ? '?q=' + encodeURIComponent(q) : ''));
            if (!r.ok) throw new Error('HTTP ' + r.status);
            const d = await r.json();
            if (request !== roomsRequest) return;
            showRooms(Array.isArray(d.rooms) ? d.rooms : [], q);
        } catch (e) {
            if (request === roomsRequest) roomList.innerHTML = '<li class="chat-room-note">Couldn\'t load the rooms.</li>';
        }
    }

    function ago(at) {
        const mins = Math.max(0, Math.round((Date.now() - at) / 60000));
        if (mins < 1) return 'just now';
        if (mins < 60) return `${mins} min ago`;
        if (mins < 1440) return `${Math.round(mins / 60)} h ago`;
        return `${Math.round(mins / 1440)} d ago`;
    }

    function showRooms(rooms, q) {
        roomList.textContent = '';
        const valid = rooms.filter(r => r && typeof r.room === 'string' && typeof r.name === 'string');
        if (!valid.length) {
            roomList.innerHTML = '<li class="chat-room-note"></li>';
            roomList.firstChild.textContent = q ? `No map named like "${q}".` : 'No rooms.';
            return;
        }
        for (const r of valid) {
            const li = document.createElement('li');
            const b = document.createElement('button');
            b.type = 'button';
            b.className = 'chat-room-item' + (r.room === st.room ? ' current' : '');
            if (r.room === st.room) b.setAttribute('aria-current', 'true');
            b.append(span('chat-room-item-name', r.room === GLOBAL ? `\u{1F310} ${r.name}` : r.name));
            const meta = [];
            if (r.online) meta.push(`${r.online} here`);
            if (r.lobbies) meta.push(`${r.lobbies} open ${r.lobbies === 1 ? 'lobby' : 'lobbies'}`);
            if (Number.isFinite(r.last)) meta.push(`last message ${ago(r.last)}`);
            if (meta.length) b.append(span('chat-room-item-meta', meta.join(' · ')));
            b.addEventListener('click', () => switchRoom(r.room, r.name, true));
            li.append(b);
            roomList.append(li);
        }
    }

    // ---------------------------------------------------------------------------------------------------- moderating
    // key: a key being tried (signing in); otherwise the one signed in with, and a 401 means it was changed on the server
    async function modCall(body, key) {
        const r = await fetch('/api/chat/mod', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(Object.assign({}, body, { key: key || modKey }))
        });
        let d = {};
        try { d = await r.json(); } catch (x) { }
        if (!d || typeof d !== 'object') d = {};
        if (r.status === 401 && !key && modKey) signOut("You're signed out of moderating: the moderator key was changed.");
        return { ok: r.ok, status: r.status, d };
    }

    const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;
    const errorText = (r, what) => (typeof r.d.error === 'string' ? r.d.error : `Couldn't ${what} (error ${r.status}).`);

    function setMod(key) {
        modKey = key;
        try { if (key) localStorage.setItem(MOD_STORE, key); else localStorage.removeItem(MOD_STORE); } catch (e) { }
        modBtn.hidden = !key;
        renderAll();
    }

    function openMod() {
        closeRooms();
        modBox.hidden = false;
        modBtn.setAttribute('aria-expanded', 'true');
        modLogin.hidden = !!modKey;
        modTools.hidden = !modKey;
        if (modKey) loadMutes();
        else { modKeyInput.value = ''; modKeyInput.focus(); }
    }
    function closeMod() {
        if (modBox.hidden) return;
        modBox.hidden = true;
        modBtn.setAttribute('aria-expanded', 'false');
        modKeyInput.value = '';
    }

    async function signIn(key) {
        key = key.trim();
        if (!key) { modKeyInput.focus(); return; }
        setStatus('Checking the key…', 'ok');
        try {
            const r = await modCall({ op: 'check' }, key);
            if (!r.ok) { setStatus(errorText(r, 'sign in')); return; }
            setMod(key);
            openMod();
            showMutes(r.d.mutes);
            setStatus("You're signed in as a moderator.", 'ok');
        } catch (e) {
            setStatus("Couldn't sign in: check your connection.");
        }
    }

    function signOut(why) {
        closeMod();
        setMod(null);
        if (why) setStatus(why); else setStatus("You're signed out of moderating.", 'ok');
    }

    function untilText(at) {
        const d = new Date(at);
        const hm = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
        if (d.toDateString() === new Date().toDateString()) return hm;
        return d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' }) + ' ' + hm;
    }

    async function loadMutes() {
        muteList.innerHTML = '<li class="chat-room-note">Loading…</li>';
        try {
            const r = await modCall({ op: 'mutes' });
            if (r.ok) showMutes(r.d.mutes);
            else if (modKey) muteList.innerHTML = '<li class="chat-room-note">Couldn\'t load the mutes.</li>';
        } catch (e) {
            muteList.innerHTML = '<li class="chat-room-note">Couldn\'t load the mutes.</li>';
        }
    }

    function showMutes(mutes) {
        muteList.textContent = '';
        const valid = Array.isArray(mutes) ? mutes.filter(m => m && typeof m.tag === 'string' && Number.isFinite(m.until)) : [];
        if (!valid.length) {
            muteList.innerHTML = '<li class="chat-room-note">Nobody is muted.</li>';
            return;
        }
        for (const m of valid) {
            const li = document.createElement('li');
            li.className = 'chat-mute-item';
            const who = `${typeof m.name === 'string' && m.name ? m.name : 'Someone'} #${m.tag}`;
            li.append(span('chat-mute-who', who), span('chat-mute-until', 'until ' + untilText(m.until)));
            const b = smallButton('chat-small-btn', 'Unmute', 'Unmute ' + who);
            b.addEventListener('click', async () => {
                b.disabled = true;
                try {
                    const r = await modCall({ op: 'unmute', tag: m.tag });
                    if (r.ok) { showMutes(r.d.mutes); setStatus(`Unmuted ${who}.`, 'ok'); } else { setStatus(errorText(r, 'unmute')); b.disabled = false; }
                } catch (e) {
                    setStatus("Couldn't unmute: check your connection.");
                    b.disabled = false;
                }
            });
            li.append(b);
            muteList.append(li);
        }
    }

    // The first click asks; a second one within 4 s does it
    function confirmed(b, ask) {
        const reset = () => { clearTimeout(Number(b.dataset.armed)); delete b.dataset.armed; b.textContent = b.dataset.label; b.classList.remove('armed'); };
        if (b.dataset.armed) { reset(); return true; }
        b.dataset.label = b.textContent;
        b.textContent = ask;
        b.classList.add('armed');
        b.dataset.armed = String(setTimeout(reset, 4000));
        return false;
    }

    async function deleteMessage(m, b) {
        if (!confirmed(b, 'Delete?')) return;
        b.disabled = true;
        try {
            const r = await modCall({ op: 'delete', id: m.id });
            if (r.ok || r.status === 404) removeMessages([m.id]); // the stream says so too
            else { setStatus(errorText(r, 'delete it')); b.disabled = false; }
        } catch (e) {
            setStatus("Couldn't delete it: check your connection.");
            b.disabled = false;
        }
    }

    function openMute(m, li) {
        for (const f of list.querySelectorAll('.chat-mute-form')) f.remove();
        const f = document.createElement('div');
        f.className = 'chat-mute-form';
        f.innerHTML = `<span class="chat-mute-q"></span>
            <select class="chat-mute-for" aria-label="How long">
                <option value="60">for 1 hour</option><option value="1440" selected>for 1 day</option>
                <option value="10080">for 1 week</option><option value="43200">for 30 days</option>
            </select>
            <label class="chat-mute-purge"><input type="checkbox" checked> Remove their messages</label>
            <span class="chat-mod-row"><button type="button" class="chat-small-btn danger chat-mute-go">Mute</button><button type="button" class="chat-small-btn chat-mute-cancel">Cancel</button></span>`;
        f.querySelector('.chat-mute-q').textContent = `Mute ${m.name} #${m.tag}`;
        li.append(f);
        f.scrollIntoView({ block: 'nearest' });
        f.querySelector('select').focus();
    }

    async function mute(m, li) {
        const f = li.querySelector('.chat-mute-form');
        if (!f) return;
        const select = f.querySelector('select'), purge = f.querySelector('input').checked;
        const controls = f.querySelectorAll('button, select, input');
        for (const c of controls) c.disabled = true;
        try {
            const r = await modCall({ op: 'mute', tag: m.tag, name: m.name, minutes: Number(select.value), purge });
            if (r.ok) {
                f.remove();
                const removed = Number.isSafeInteger(r.d.removed) && r.d.removed ? `, and removed ${plural(r.d.removed, 'message', 'messages')}` : '';
                setStatus(`Muted ${m.name} #${m.tag} ${select.selectedOptions[0].textContent}${removed}.`, 'ok');
                if (!modBox.hidden) showMutes(r.d.mutes);
            } else {
                setStatus(errorText(r, 'mute them'));
                for (const c of controls) c.disabled = false;
            }
        } catch (e) {
            setStatus("Couldn't mute them: check your connection.");
            for (const c of controls) c.disabled = false;
        }
    }

    list.addEventListener('click', e => {
        const b = e.target.closest('button');
        if (!b || !modKey) return;
        const li = b.closest('.chat-msg');
        const m = li && st.messages.find(x => x.id === Number(li.dataset.id));
        if (!m) return;
        if (b.classList.contains('chat-del')) deleteMessage(m, b);
        else if (b.classList.contains('chat-mute')) openMute(m, li);
        else if (b.classList.contains('chat-mute-go')) mute(m, li);
        else if (b.classList.contains('chat-mute-cancel')) li.querySelector('.chat-mute-form')?.remove();
    });
    modBtn.addEventListener('click', () => (modBox.hidden ? openMod() : closeMod()));
    modLogin.addEventListener('submit', e => { e.preventDefault(); signIn(modKeyInput.value); });
    $('.chat-mod-cancel').addEventListener('click', () => { closeMod(); input.focus(); });
    $('.chat-mod-out').addEventListener('click', () => { signOut(); input.focus(); });
    clearBtn.addEventListener('click', async () => {
        const n = st.messages.length;
        if (!n && !st.more && !clearBtn.dataset.armed) { setStatus('This room has no messages to clear.'); return; }
        if (!confirmed(clearBtn, st.more ? 'Sure? Clear every message' : `Sure? Clear ${plural(n, 'message', 'messages')}`)) return;
        clearBtn.disabled = true;
        try {
            const r = await modCall({ op: 'clear', room: st.room });
            if (r.ok) setStatus(`Cleared ${plural(r.d.removed || 0, 'message', 'messages')} from this room.`, 'ok');
            else setStatus(errorText(r, 'clear the room'));
        } catch (e) {
            setStatus("Couldn't clear the room: check your connection.");
        } finally {
            clearBtn.disabled = false;
        }
    });

    // ------------------------------------------------------------------------------------------------------- sending
    let sending = false;
    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (sending) return;
        // /mod signs in (or opens the moderator tools); it is never sent, with or without the key after it
        const typed = input.value.trim();
        if (/^\/mod(?:\s|$)/i.test(typed)) {
            input.value = '';
            const key = typed.slice(4).trim();
            if (key) signIn(key); else openMod();
            return;
        }
        if (!nameRow.hidden) {
            const name = nameInput.value.trim();
            if (Array.from(name).length < NAME_MIN) {
                setStatus(`Pick a name first (${NAME_MIN} to ${NAME_MAX} characters).`);
                nameInput.focus();
                return;
            }
            st.name = name;
            persist(false);
            nameRow.hidden = true;
            showName();
        }
        const text = input.value.trim();
        if (!text) { input.focus(); return; }
        sending = true;
        sendBtn.disabled = true;
        try {
            const r = await fetch('/api/chat', {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ room: st.room, name: st.name, text })
            });
            let d = {};
            try { d = await r.json(); } catch (x) { }
            if (r.ok) {
                if (input.value.trim() === text) input.value = ''; // not what was typed while it was sending
                setStatus('');
            } else {
                setStatus(typeof d.error === 'string' ? d.error : `Couldn't send (error ${r.status}).`);
                if (d.field === 'name') {
                    nameInput.value = st.name;
                    nameRow.hidden = false;
                    showName();
                    nameInput.focus();
                }
            }
        } catch (x) {
            setStatus("Couldn't send: check your connection.");
        } finally {
            sending = false;
            sendBtn.disabled = false;
            if (nameRow.hidden) input.focus();
        }
    });

    nameBtn.addEventListener('click', () => {
        nameInput.value = st.name;
        nameRow.hidden = false;
        showName();
        nameInput.focus();
        nameInput.select();
    });
    nameInput.addEventListener('keydown', e => {
        if (e.key === 'Enter' && !input.value.trim()) {
            // Only a name to save
            e.preventDefault();
            const name = nameInput.value.trim();
            if (Array.from(name).length < NAME_MIN) { setStatus(`Pick a name of ${NAME_MIN} to ${NAME_MAX} characters.`); return; }
            st.name = name;
            persist(false);
            nameRow.hidden = true;
            showName();
            setStatus('');
            input.focus();
        }
    });

    // --------------------------------------------------------------------------------------------------------- events
    launcher.addEventListener('click', () => setOpen(true, true));
    $('.chat-close').addEventListener('click', () => setOpen(false, true));
    roomBtn.addEventListener('click', () => (roomsBox.hidden ? openRooms() : closeRooms()));
    roomSearch.addEventListener('input', () => {
        clearTimeout(roomsTimer);
        roomsTimer = setTimeout(() => loadRooms(roomSearch.value.trim()), 250);
    });
    suggestBtn.addEventListener('click', () => st.suggest && switchRoom(st.suggest.room, st.suggest.name, true));
    jumpBtn.addEventListener('click', scrollToEnd);
    panel.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (!roomsBox.hidden) { closeRooms(); roomBtn.focus(); } else if (!modBox.hidden) { closeMod(); (modKey ? modBtn : input).focus(); } else if (document.body.classList.contains('chat-overlay')) setOpen(false, true);
    });
    window.addEventListener('resize', layout);
    function onMap(detail) {
        st.suggest = detail && typeof detail.room === 'string' && typeof detail.name === 'string' ? { room: detail.room, name: detail.name } : null;
        showSuggest();
    }
    document.addEventListener('aoe2:map', e => onMap(e.detail));

    showName();
    showRoom();
    showOnline();
    modBtn.hidden = !modKey;
    renderAll();
    layout();
    onMap(window.aoe2ChatMap);
    connect();
    // A key kept from before: still the moderators' key? (A 401 signs out; no answer keeps it.)
    if (modKey) modCall({ op: 'check' }).catch(() => { });
})();
