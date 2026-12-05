// The live chat panel (served by chat-server.js): an "All players" room and one room per map. The page follows one room
// over a stream (/api/chat/stream?room=) and sends with POST /api/chat. A map's page opens its map's room (data-room on
// this script tag), and the Maps view offers the room of the map it shows (app.js sets window.aoe2ChatMap and sends the
// aoe2:map event). On a wide screen the panel sits beside the page; on a narrower one it opens over it from a button.
// Kept in this browser only (aoe2Chat, local storage): the name picked, whether the panel is open and the room last picked.
(function () {
    'use strict';
    const script = document.currentScript;
    const KEY = 'aoe2Chat';
    const GLOBAL = 'global';
    const GLOBAL_NAME = 'All players';
    const DOCK_MIN = 1280; // px: wide enough for the panel beside the page
    const MESSAGES_MAX = 200;
    const NAME_MIN = 2, NAME_MAX = 20;
    const pageRoom = (script && script.dataset.room) || null;
    const pageRoomName = (script && script.dataset.roomName) || null;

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
            <button type="button" class="chat-close" aria-label="Close the chat" title="Close">&times;</button>
        </div>
        <div class="chat-rooms" hidden>
            <input type="search" class="chat-room-search" placeholder="Find a map's room" aria-label="Find a map's room" maxlength="60" autocomplete="off">
            <ul class="chat-room-list" aria-label="Rooms"></ul>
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
        <p class="chat-rules">Messages are public and kept for up to 7 days. Be kind, and no spam.</p>`;

    const $ = sel => panel.querySelector(sel);
    const roomBtn = $('.chat-room-btn'), roomNameEl = $('.chat-room-name'), onlineEl = $('.chat-online');
    const roomsBox = $('.chat-rooms'), roomSearch = $('.chat-room-search'), roomList = $('.chat-room-list');
    const suggestBtn = $('.chat-suggest'), list = $('.chat-messages'), jumpBtn = $('.chat-jump');
    const form = $('.chat-form'), asRow = $('.chat-as'), nameBtn = $('.chat-name-btn'), nameRow = $('.chat-name-row');
    const nameInput = $('.chat-name-input'), input = $('.chat-input'), sendBtn = $('.chat-send'), statusEl = $('.chat-status');
    const launcherOnline = launcher.querySelector('.chat-launcher-online'), badge = launcher.querySelector('.chat-badge');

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

    function setStatus(text) {
        statusEl.textContent = text || '';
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
        return d.toLocaleDateString(undefined, { weekday: 'short' }) + ' ' + hm;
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
        return li;
    }

    const nearEnd = () => list.scrollHeight - list.scrollTop - list.clientHeight < 48;
    function scrollToEnd() {
        list.scrollTop = list.scrollHeight;
        jumpBtn.hidden = true;
    }

    function renderAll() {
        list.textContent = '';
        if (!st.loaded) {
            list.append(Object.assign(document.createElement('li'), { className: 'chat-empty', textContent: 'Connecting…' }));
            return;
        }
        if (!st.messages.length) {
            const name = st.room === GLOBAL ? 'this room' : `the ${st.roomName || st.room} room`;
            list.append(Object.assign(document.createElement('li'), { className: 'chat-empty', textContent: `No messages in ${name} yet. Say hello!` }));
            return;
        }
        const frag = document.createDocumentFragment();
        for (const m of st.messages) frag.append(messageEl(m));
        list.append(frag);
        scrollToEnd();
    }

    function addMessage(m) {
        if (st.messages.some(x => x.id === m.id)) return;
        const end = nearEnd();
        if (!st.messages.length) list.textContent = ''; // the "No messages yet" line
        st.messages.push(m);
        list.append(messageEl(m));
        while (st.messages.length > MESSAGES_MAX) {
            st.messages.shift();
            list.firstElementChild?.remove();
        }
        const mine = st.you && m.tag === st.you && m.name === st.name;
        if (end || mine) scrollToEnd();
        else jumpBtn.hidden = false;
        if (!st.open && !mine) { st.unread++; showBadge(); }
    }

    function removeMessages(ids) {
        const gone = new Set(ids);
        st.messages = st.messages.filter(m => !gone.has(m.id));
        for (const li of [...list.children]) if (gone.has(Number(li.dataset.id))) li.remove();
        if (!st.messages.length) renderAll();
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
                st.messages = (Array.isArray(d.messages) ? d.messages : []).filter(validMessage).slice(-MESSAGES_MAX);
                st.loaded = true;
                st.online = Number.isSafeInteger(d.online) ? d.online : null;
                st.total = Number.isSafeInteger(d.total) ? d.total : null;
                showRoom();
                showOnline();
                renderAll();
                if (statusEl.dataset.offline) { setStatus(''); delete statusEl.dataset.offline; }
            } else if (d.t === 'msg' && validMessage(d.m)) {
                addMessage(d.m);
            } else if (d.t === 'del' && Array.isArray(d.ids)) {
                removeMessages(d.ids);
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

    // ------------------------------------------------------------------------------------------------------- sending
    let sending = false;
    form.addEventListener('submit', async e => {
        e.preventDefault();
        if (sending) return;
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
    list.addEventListener('scroll', () => { if (nearEnd()) jumpBtn.hidden = true; });
    panel.addEventListener('keydown', e => {
        if (e.key !== 'Escape') return;
        if (!roomsBox.hidden) { closeRooms(); roomBtn.focus(); } else if (document.body.classList.contains('chat-overlay')) setOpen(false, true);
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
    renderAll();
    layout();
    onMap(window.aoe2ChatMap);
    connect();
})();
