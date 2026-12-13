'use strict';

/* ---------------- board geometry (mirrors server.js) ---------------- */
const RING = [
  [6, 1], [6, 2], [6, 3], [6, 4], [6, 5],
  [5, 6], [4, 6], [3, 6], [2, 6], [1, 6], [0, 6],
  [0, 7],
  [0, 8], [1, 8], [2, 8], [3, 8], [4, 8], [5, 8],
  [6, 9], [6, 10], [6, 11], [6, 12], [6, 13], [6, 14],
  [7, 14],
  [8, 14], [8, 13], [8, 12], [8, 11], [8, 10], [8, 9],
  [9, 8], [10, 8], [11, 8], [12, 8], [13, 8], [14, 8],
  [14, 7],
  [14, 6], [13, 6], [12, 6], [11, 6], [10, 6], [9, 6],
  [8, 5], [8, 4], [8, 3], [8, 2], [8, 1], [8, 0],
  [7, 0],
  [6, 0]
];
const START = [0, 13, 26, 39];
const SAFE = new Set([0, 13, 26, 39, 8, 21, 34, 47]);
const HOME_COL = [
  [[7, 1], [7, 2], [7, 3], [7, 4], [7, 5]],
  [[1, 7], [2, 7], [3, 7], [4, 7], [5, 7]],
  [[7, 13], [7, 12], [7, 11], [7, 10], [7, 9]],
  [[13, 7], [12, 7], [11, 7], [10, 7], [9, 7]]
];
const COLORS = ['red', 'green', 'yellow', 'blue'];
const CORNER = [[0, 0], [0, 9], [9, 9], [9, 0]];

const RING_BY_CELL = new Map(RING.map(([r, c], i) => [`${r}:${c}`, i]));
const START_COLOR_BY_INDEX = new Map(START.map((idx, seat) => [idx, COLORS[seat]]));

/* ---------------- dom helpers ---------------- */
const $ = id => document.getElementById(id);
const el = (tag, cls, txt) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (txt != null) n.textContent = txt;
  return n;
};

/* ---------------- state ---------------- */
let ws = null;
let mySeat = null;
let room = null;
let roomCode = null;
let me = null;            // { username, coins }
let session = localStorage.getItem('ludo_session') || null;
let chatSeen = 0;
let otpContext = 'email';
let inGroups = false;
let PACKS = [];
let pickedPack = null;
let currentGroup = null;
let reconnectDelay = 800;
let pendingRoom = null;

/* ---------------- board build ---------------- */
function buildBoard() {
  const board = $('board');
  const layer = $('tokensLayer');
  for (let r = 0; r < 15; r++) {
    for (let c = 0; c < 15; c++) {
      const cell = el('div', 'cell');
      const key = `${r}:${c}`;
      let baseSeat = -1;
      for (let s = 0; s < 4; s++) {
        const [r0, c0] = CORNER[s];
        if (r >= r0 && r < r0 + 6 && c >= c0 && c < c0 + 6) baseSeat = s;
      }
      if (baseSeat >= 0) {
        cell.classList.add('base', 'base-' + COLORS[baseSeat]);
      } else if (RING_BY_CELL.has(key)) {
        const idx = RING_BY_CELL.get(key);
        cell.classList.add('track');
        if (START_COLOR_BY_INDEX.has(idx)) cell.classList.add('own-' + START_COLOR_BY_INDEX.get(idx));
        if (SAFE.has(idx)) cell.classList.add('safe');
      } else {
        let homeSeat = -1;
        for (let s = 0; s < 4; s++) if (HOME_COL[s].some(([hr, hc]) => hr === r && hc === c)) homeSeat = s;
        cell.classList.add(homeSeat >= 0 ? 'home-' + COLORS[homeSeat] : 'center');
      }
      board.appendChild(cell);
    }
  }

  for (let s = 0; s < 4; s++) {
    const [r0, c0] = CORNER[s];
    const yard = el('div', 'base-yard yard-' + COLORS[s]);
    setRect(yard, r0 + 0.15, c0 + 0.15, 6 - 0.3, 6 - 0.3);
    const inner = el('div', 'yard-inner');
    yard.appendChild(inner);
    [[25, 25], [25, 75], [75, 25], [75, 75]].forEach(([top, left]) => {
      const nest = el('div', 'yard-nest');
      nest.style.top = top + '%';
      nest.style.left = left + '%';
      yard.appendChild(nest);
    });
    board.appendChild(yard);
  }

  const art = el('div', 'center-art');
  setRect(art, 6, 6, 3, 3);
  art.style.background = '#0b1727';
  const tri = [
    ['polygon(0 0, 50% 50%, 0 100%)', 'red'],
    ['polygon(0 0, 100% 0, 50% 50%)', 'green'],
    ['polygon(100% 0, 100% 100%, 50% 50%)', 'yellow'],
    ['polygon(0 100%, 100% 100%, 50% 50%)', 'blue']
  ];
  for (const [clip, color] of tri) {
    const t = el('div');
    t.style.cssText = `position:absolute;inset:0;clip-path:${clip};background:var(--${color});opacity:.9`;
    art.appendChild(t);
  }
  board.appendChild(art);
  board.appendChild(layer);
}

function setRect(node, r, c, h, w) {
  node.style.position = 'absolute';
  node.style.top = `${(r / 15) * 100}%`;
  node.style.left = `${(c / 15) * 100}%`;
  node.style.height = `${(h / 15) * 100}%`;
  node.style.width = `${(w / 15) * 100}%`;
}

/* ---------------- tokens ---------------- */
function tokenCoords(seat, s, i) {
  if (s === -1) {
    const [r0, c0] = CORNER[seat];
    const slot = [[1.5, 1.5], [1.5, 4.5], [4.5, 1.5], [4.5, 4.5]][i];
    return [r0 + slot[0], c0 + slot[1]];
  }
  if (s <= 50) {
    const [r, c] = RING[(START[seat] + s) % 52];
    return [r + 0.5, c + 0.5];
  }
  if (s <= 55) {
    const [r, c] = HOME_COL[seat][s - 51];
    return [r + 0.5, c + 0.5];
  }
  const off = [-0.42, -0.14, 0.14, 0.42][i];
  if (seat === 0) return [7.5 + off, 6.5];
  if (seat === 1) return [6.5, 7.5 + off];
  if (seat === 2) return [7.5 + off, 8.5];
  return [8.5, 7.5 + off];
}

function renderTokens() {
  const layer = $('tokensLayer');
  if (!room) { layer.replaceChildren(); return; }
  const cells = [];
  room.players.forEach(p => {
    if (!p) return;
    p.tokens.forEach((s, i) => {
      const [r, c] = tokenCoords(p.seat, s, i);
      cells.push({ p, s, i, r, c });
    });
  });

  const groups = new Map();
  for (const t of cells) {
    const key = t.r.toFixed(2) + ':' + t.c.toFixed(2);
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(t);
  }

  const movable = new Set();
  if (room.phase === 'moving' && room.turnSeat === mySeat && Array.isArray(room.moves)) {
    room.moves.forEach(m => movable.add(m.i));
  }

  const frag = document.createDocumentFragment();
  for (const list of groups.values()) {
    const n = list.length;
    list.forEach((t, k) => {
      let { r, c } = t;
      if (n > 1) {
        const ang = (k / n) * Math.PI * 2;
        r += Math.sin(ang) * 0.17;
        c += Math.cos(ang) * 0.17;
      }
      const node = el('div', 'token t-' + COLORS[t.p.seat]);
      node.style.left = `${(c / 15) * 100}%`;
      node.style.top = `${(r / 15) * 100}%`;
      if (n > 1) node.style.transform = `translate(-50%,-50%) scale(${Math.max(0.72, 1 - n * 0.08)})`;
      if (t.p.seat === mySeat && movable.has(t.i)) {
        node.classList.add('movable');
        node.style.pointerEvents = 'auto';
        node.addEventListener('click', () => send({ t: 'move', token: t.i }));
      }
      frag.appendChild(node);
    });
  }
  layer.replaceChildren(frag);
}

/* ---------------- dice ---------------- */
const PIPS = { 1: [4], 2: [0, 8], 3: [0, 4, 8], 4: [0, 2, 6, 8], 5: [0, 2, 4, 6, 8], 6: [0, 2, 3, 5, 6, 8] };

function renderDice() {
  const face = room && room.dice ? room.dice : 0;
  const on = new Set(face ? PIPS[face] : PIPS[6]);
  const btn = $('diceBtn');
  btn.classList.toggle('ghost', !face);
  btn.classList.toggle('ready', !!(room && room.started && room.phase === 'rolling' && room.turnSeat === mySeat));
  $('pips').replaceChildren(...Array.from({ length: 9 }, (_, i) => el('i', on.has(i) ? 'on' : '')));
}

/* ---------------- layout ---------------- */
const navStack = [];
let navIndex = -1;

function show(id, fromNav) {
  document.querySelectorAll('.screen').forEach(s => s.classList.toggle('active', s.id === id));
  if (!fromNav) {
    if (navIndex < 0 || navStack[navIndex] !== id) {
      navStack.splice(navIndex + 1);
      navStack.push(id);
      if (navStack.length > 40) navStack.shift();
      navIndex = navStack.length - 1;
    }
  }
  paintNav(id);
  requestAnimationFrame(fitBoard);
}

function paintNav(id) {
  const bar = document.getElementById('navArrows');
  if (!bar) return;
  bar.hidden = (id === 'screen-login');
  const back = document.getElementById('navBack');
  const fwd = document.getElementById('navFwd');
  if (back) back.disabled = navIndex <= 0;
  if (fwd) fwd.disabled = navIndex >= navStack.length - 1;
}

function navGo(step) {
  const nextIndex = navIndex + step;
  if (nextIndex < 0 || nextIndex >= navStack.length) return;
  navIndex = nextIndex;
  show(navStack[navIndex], true);
}

(function setupNav() {
  const back = document.getElementById('navBack');
  const fwd = document.getElementById('navFwd');
  if (back) back.addEventListener('click', () => navGo(-1));
  if (fwd) fwd.addEventListener('click', () => navGo(1));
})();

let resizeQueued = false;
window.addEventListener('resize', () => {
  if (resizeQueued) return;
  resizeQueued = true;
  requestAnimationFrame(() => { resizeQueued = false; fitBoard(); });
});

function fitBoard() {
  const outer = document.querySelector('.board-outer');
  const board = $('board');
  if (!outer || !board || !document.querySelector('.screen.active#screen-game')) return;
  const size = Math.max(180, Math.floor(Math.min(outer.clientWidth, outer.clientHeight)));
  board.style.width = size + 'px';
  board.style.height = size + 'px';
}

/* ---------------- rendering ---------------- */
function render() {
  if (!me) { show('screen-login'); return; }
  renderHeader();

  if (!room) { if (!inGroups) show('screen-home'); return; }

  const inGame = room.started;
  if (inGroups) return;
  show(inGame ? 'screen-game' : 'screen-lobby');

  if (inGame) {
    renderPlayers();
    renderTokens();
    renderDice();
    renderTurn();
    renderLog();
    renderChat();
    renderGameOver();
    fitBoard();
  } else {
    renderLobby();
  }
}

function fmt(n) {
  n = Number(n) || 0;
  if (n >= 10000000) return (n / 10000000).toFixed(1).replace(/\.0$/, '') + 'Cr';
  if (n >= 100000) return (n / 100000).toFixed(1).replace(/\.0$/, '') + 'L';
  if (n >= 1000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'K';
  return String(n);
}

function renderHeader() {
  if (!me) return;
  paintAvatarInto($('avatar'), me.avatar, me.username);
  applyDiceSkin();
  $('coinBal').textContent = fmt(me.coins);
  $('gemBal').textContent = fmt(me.diamonds);
  $('giftBal').textContent = fmt(me.giftsTotal || 0);
  renderFree();
  const vip = $('vipCard');
  vip.hidden = !me.vip;
  if (me.vip) {
    $('vipTitle').textContent = `VIP ${me.vipLevel || 1} member`;
    $('vipSub').textContent = `${fmt(me.coins)} coins · ${me.wins || 0} wins`;
  }
  $('dailyDot').hidden = !!(me.claimedToday);
  if (me.admin) $('adminBtn').hidden = false;
  if (me.admin) { const ob = $('officeBtn'); if (ob) ob.hidden = false; }
  if (me.blocked) $('chatInput') && ($('chatInput').placeholder = 'Chat blocked — use Help line');
}

function renderFree() {
  if (!me) return;
  const left = me.freeReadyAt ? me.freeReadyAt - Date.now() : 0;
  const ready = left <= 0;
  const btn = $('freeBtn');
  const label = $('freeLabel');
  if (!btn) return;
  btn.disabled = !ready;
  const sub = $('freeSub');
  if (ready) {
    label.textContent = 'Free coins';
    sub.textContent = `+${fmt(me.freeAmount || 300)}`;
    $('freeDot').hidden = false;
  } else {
    label.textContent = 'Free coins';
    sub.textContent = countdown(left);
    $('freeDot').hidden = true;
  }
}

function countdown(ms) {
  const s = Math.max(0, Math.ceil(ms / 1000));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  return h > 0 ? `${h}h ${m}m` : `${m}m`;
}

function renderLobby() {
  $('roomCode').textContent = room.code;
  const count = room.players.filter(Boolean).length;
  $('seatCount').textContent = `${count}/4`;
  const list = $('seatList');
  list.replaceChildren();
  for (let s = 0; s < 4; s++) {
    const p = room.players[s];
    const li = el('li', p ? '' : 'empty');
    const dot = el('span', 'seat-dot');
    dot.style.background = p ? `var(--${COLORS[p.seat]})` : '#24384f';
    li.appendChild(dot);
    if (p) li.appendChild(avatarNode(p.avatar, p.name, 'av-sm'));
    li.appendChild(el('span', '', p ? p.name : 'Empty seat'));
    if (p && p.seat === mySeat) li.appendChild(el('span', 'seat-you', 'YOU'));
    if (p && !p.connected) li.appendChild(el('span', 'seat-you', 'offline'));
    list.appendChild(li);
  }
  const host = room.hostSeat != null ? room.hostSeat : 0;
  const isHost = mySeat === host;
  const startBtn = $('startBtn');
  startBtn.disabled = !isHost || count < 2;
  startBtn.textContent = isHost ? 'Start game' : 'Waiting for host';
  if (room.stake) {
    const pot = Math.floor(room.stake * 4 * 0.9);
    $('lobbyHint').textContent = `Entry ${fmt(room.stake)} coins each · winner takes up to ${fmt(pot)}` +
      (count < 2 ? ' · at least 2 players needed' : '');
  } else {
    $('lobbyHint').textContent = count < 2
      ? 'At least 2 players needed. Send the invite link to your friends.'
      : 'Everyone in? Start the game. Unfilled seats simply sit out.';
  }
}

function renderPlayers() {
  const strip = $('playersStrip');
  const frag = document.createDocumentFragment();
  for (let s = 0; s < 4; s++) {
    const p = room.players[s];
    const card = el('div', 'pcard');
    if (!p) { card.style.visibility = 'hidden'; frag.appendChild(card); continue; }
    card.classList.toggle('active', room.turnSeat === s);
    card.classList.toggle('offline', !p.connected);
    const sw = el('div', 'swatch');
    sw.style.background = `var(--${COLORS[s]})`;
    card.appendChild(sw);
    card.appendChild(el('div', 'pname', p.name + (s === mySeat ? ' (you)' : '')));
    const home = p.tokens.filter(t => t === 56).length;
    card.appendChild(el('div', 'pmeta', `${home}/4 home · 🪙 ${fmt(p.coins)}`));
    const bar = el('div', 'bar');
    const fill = el('i');
    fill.style.width = `${(home / 4) * 100}%`;
    fill.style.background = `var(--${COLORS[s]})`;
    bar.appendChild(fill);
    card.appendChild(bar);
    frag.appendChild(card);
  }
  strip.replaceChildren(frag);
}

function timeLeft() {
  if (!room || !room.deadline) return 0;
  return Math.max(0, Math.ceil((room.deadline - Date.now()) / 1000));
}

function renderTurn() {
  const p = room.players[room.turnSeat];
  const isMine = room.turnSeat === mySeat;
  const canRoll = room.started && room.phase === 'rolling' && isMine;
  $('diceBtn').disabled = !canRoll;

  if (room.phase === 'finished') {
    const w = room.players[room.winner];
    $('turnName').textContent = w ? `🏆 ${w.name}` : 'Game over';
    $('turnHint').textContent = 'Game finished';
    return;
  }

  $('turnName').textContent = p ? (isMine ? 'Your turn' : `${p.name}'s turn`) : '—';

  let hint = '';
  if (isMine) hint = room.phase === 'rolling' ? 'Tap the dice to roll' : 'Tap a glowing token to move';
  else hint = p ? 'Waiting for their move…' : 'Waiting…';

  const left = timeLeft();
  if (room.deadline && left > 0) hint += ` · ${left}s`;
  $('turnHint').textContent = hint;
  $('turnHint').classList.toggle('urgent', !!room.deadline && left > 0 && left <= 7);
}

function renderLog() {
  $('roomTag').textContent = room.code || '';
  $('logLine').textContent = room.log && room.log.length ? room.log[room.log.length - 1] : '';
}

function renderChat() {
  const body = $('chatBody');
  const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
  const frag = document.createDocumentFragment();
  (room.chat || []).forEach(m => {
    if (m.system) {
      const node = el('div', 'chat-msg system' + (m.gift ? ' gift' : ''), m.text);
      frag.appendChild(node);
      return;
    }
    const node = el('div', 'chat-msg' + (m.seat === mySeat ? ' mine' : ''));
    node.appendChild(el('span', 'who', m.name));
    node.appendChild(document.createTextNode(m.text));
    frag.appendChild(node);
  });
  body.replaceChildren(frag);
  if (atBottom) body.scrollTop = body.scrollHeight;

  const open = $('chatPanel').classList.contains('open');
  const total = (room.chat || []).length;
  if (open) {
    chatSeen = total;
    $('chatBadge').hidden = true;
  } else if (total > chatSeen) {
    const others = (room.chat || []).slice(chatSeen).filter(m => m.seat !== mySeat).length;
    if (others > 0) { const b = $('chatBadge'); b.hidden = false; b.textContent = others > 9 ? '9+' : String(others); }
  }
}

function renderGameOver() {
  const finished = room.phase === 'finished' && room.winner != null;
  $('gameover').hidden = !finished;
  if (!finished) return;
  const w = room.players[room.winner];
  const host = room.hostSeat != null ? room.hostSeat : 0;
  $('winnerName').textContent = w ? w.name : '—';
  $('winnerCoins').textContent = w ? `${w.coins} 🪙 total coins` : '';
  const isHost = mySeat === host;
  $('rematchBtn').style.display = isHost ? '' : 'none';
  $('rematchHint').style.display = isHost ? 'none' : '';
}

/* ---------------- websocket ---------------- */
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}`);

  ws.onopen = () => {
    reconnectDelay = 800;
    if (session) send({ t: 'resume', session, room: roomCode });
    flushOutbox();
  };

  ws.onmessage = ev => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    switch (msg.t) {
      case 'auth':
        me = msg.user;
        me.freeReadyAt = msg.user.freeReadyIn > 0 ? Date.now() + msg.user.freeReadyIn : 0;
        session = msg.session;
        localStorage.setItem('ludo_session', session);
        localStorage.setItem('ludo_name', msg.user.username);
        $('authError').hidden = true;
        render();
        if (roomCode && !room) send({ t: 'join', room: roomCode });
        break;
      case 'authfail':
        session = null;
        localStorage.removeItem('ludo_session');
        me = null;
        room = null;
        show('screen-login');
        $('authError').textContent = msg.message;
        $('authError').hidden = false;
        break;
      case 'seated':
        mySeat = msg.seat;
        roomCode = msg.code;
        const url = new URL(location.href);
        url.searchParams.set('room', roomCode);
        history.replaceState(null, '', url);
        break;
      case 'state': {
        const prev = room;
        room = msg.room;
        if (mySeat == null) mySeat = msg.room.you;
        if (me && room.players[mySeat]) me.coins = room.players[mySeat].coins;
        render();
        if (vid.on) syncVideo();
        if (prev && prev.turnSeat !== room.turnSeat && room.started && room.turnSeat === mySeat) {
          buzz();
          toast('Your turn!');
        }
        break;
      }
      case 'store':
        PACKS = msg.packages || [];
        renderStore(msg);
        break;
      case 'topupSent':
        $('storeStatus').textContent = `Request ${msg.id} sent — coins come after approval.`;
        $('txnInput').value = '';
        toast('Request sent for approval');
        break;
      case 'topupApproved':
        toast(`+${msg.coins} coins approved`);
        break;
      case 'adminPing':
        toast(msg.text);
        if (!$('adminModal').hidden) send({ t: 'adminTopups' });
        break;
      case 'adminTopups':
        renderAdmin(msg.list || []);
        break;
      case 'withdrawSent':
        $('cashStatus').textContent = `Request ${msg.id} sent — payment comes after approval.`;
        $('cashAmount').value = '';
        toast('Withdrawal requested');
        break;
      case 'withdrawPaid':
        toast(`Withdrawal paid: ${fmt(msg.amount)} coins`);
        break;
      case 'adminWithdrawals':
        renderAdminWithdrawals(msg.list || [], msg.platform || {});
        break;
      case 'groups':
        renderGroupList(msg.groups || []);
        if (inGroups) show('screen-groups');
        break;
      case 'group':
        currentGroup = msg.group;
        renderGroup();
        break;
      case 'groupCreated':
        $('groupNameInput').value = '';
        $('groupCreateRow').hidden = true;
        toast('Group created');
        break;
      case 'groupLeft':
        currentGroup = null;
        send({ t: 'groups' });
        show('screen-groups');
        break;
      case 'otpSent':
        if (otpContext === 'email') {
          $('emailStep2').hidden = false;
          $('emailStatus').textContent = `Code sent to ${msg.hint}. It works for 5 minutes.`;
        } else {
          $('resetStep2').hidden = false;
          $('resetStatus').textContent = `Code sent to ${msg.hint}. It works for 5 minutes.`;
        }
        break;
      case 'otpOk':
        if (msg.purpose === 'verify') {
          toast('Email verified ✓');
          $('emailModal').hidden = true;
          $('emailCode').value = '';
        } else {
          toast('Password changed — sign in with the new one');
          $('resetModal').hidden = true;
          $('resetCode').value = '';
          $('resetPass').value = '';
          $('passInput').value = '';
        }
        break;
      case 'otpFail':
        if (otpContext === 'email') $('emailStatus').textContent = msg.message;
        else $('resetStatus').textContent = msg.message;
        break;
      case 'profile':
        me = msg.user;
        me.freeReadyAt = msg.user.freeReadyIn > 0 ? Date.now() + msg.user.freeReadyIn : 0;
        renderHeader();
        renderDaily();
        if (!$('giftModal').hidden) renderGiftSheet();
        break;
      case 'freeCoins':
        toast(`+${msg.coins} free coins`);
        break;
      case 'friends':
        renderFriends(msg.friends, msg.note);
        break;
      case 'shop':
        renderShop(msg);
        if (msg.dice && me) { me.dice = msg.dice; me.owned = msg.owned || me.owned; applyDiceSkin(); }
        break;
      case 'shopError': {
        const n = document.getElementById('shopNote');
        if (n) n.textContent = msg.message;
        break;
      }
      case 'promoOk':
        toast(msg.message);
        { const st = document.getElementById('promoStatus'); if (st) st.textContent = msg.message; }
        break;
      case 'promoError':
        { const st = document.getElementById('promoStatus'); if (st) st.textContent = msg.message; }
        break;
      case 'adminPromos':
        renderPromoAdmin(msg.list);
        break;
      case 'notice':
        toast('📩 ' + msg.message);
        break;
      case 'adminOffice':
        renderOffice(msg.data);
        send({ t: 'adminPromos' });
        break;
      case 'adminOfficeNote': {
        const n = document.getElementById('officeNote');
        if (n) n.textContent = msg.message;
        break;
      }
      case 'roomClosed':
        toast(msg.message || 'Room closed');
        room = null;
        show('screen-home');
        break;
      case 'friendsError':
        const fe = $('friendsError');
        if (fe) { fe.textContent = msg.message; fe.hidden = false; }
        break;
      case 'dailyClaimed':
        toast(`Day ${msg.day}: +${msg.coins} coins${msg.diamonds ? ` +${msg.diamonds} diamonds` : ''}`);
        break;
      case 'supportSent':
        $('supportStatus').textContent = `Ticket ${msg.id} sent — support will reply soon.`;
        $('supportText').value = '';
        toast('Support ticket sent');
        break;
      case 'giftEvent':
        showGift(msg.from, msg.to, msg.gift);
        break;
      case 'rtc':
        handleRtc(msg).catch(() => {});
        break;
      case 'left':
        room = null; mySeat = null; roomCode = null;
        history.replaceState(null, '', location.pathname);
        render();
        break;
      case 'error':
        toast(msg.message);
        if (msg.code === 'auth') { me = null; show('screen-login'); }
        break;
    }
  };

  ws.onclose = () => {
    if (me) toast('Connection lost — reconnecting…');
    setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(6000, reconnectDelay * 1.7);
  };
}

const outbox = [];
function send(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  else outbox.push(obj);
}
function flushOutbox() {
  while (outbox.length && ws && ws.readyState === 1) ws.send(JSON.stringify(outbox.shift()));
}

/* ---------------- ui events ---------------- */
$('loginForm').addEventListener('submit', e => {
  e.preventDefault();
  const password = $('passInput').value;
  const err = (m) => { $('authError').textContent = m; $('authError').hidden = false; };
  $('authError').hidden = true;

  if (typeof authMode !== 'undefined' && authMode === 'signup') {
    const username = ($('signupUser') && $('signupUser').value.trim()) || $('userInput').value.trim();
    const email = ($('signupEmail') && $('signupEmail').value.trim()) || '';
    if (!username) return err('Choose a username');
    if (!email || !email.includes('@')) return err('Enter your email address');
    if (!password) return err('Choose a password');
    $('playBtn').disabled = true;
    send({ t: 'register', username, email, password });
    setTimeout(() => { $('playBtn').disabled = false; }, 1200);
    return;
  }

  const id = $('userInput').value.trim();
  if (!id || !password) return err('Enter your email or username and password');
  $('playBtn').disabled = true;
  const looksEmail = id.includes('@');
  send(looksEmail
    ? { t: 'login', email: id, password }
    : { t: 'login', username: id, password });
  setTimeout(() => { $('playBtn').disabled = false; }, 1200);
});

$('avatar').addEventListener('click', () => {
  if (!me) return;
  const rows = [
    ['Username', me.username],
    ['Coins', fmt(me.coins)],
    ['Diamonds', fmt(me.diamonds)],
    ['Gifts received', fmt(me.giftsTotal || 0)],
    ['Earnings (withdrawable)', fmt(me.earnings || 0) + ' coins'],
    ['Games won', fmt(me.wins || 0) + ' / ' + fmt(me.games || 0)],
    ['Email', me.email ? me.email + (me.emailVerified ? ' ✓' : ' (not verified)') : 'not added'],
    ['Status', me.vip ? 'VIP ' + (me.vipLevel || 1) : 'Player']
  ];
  const body = $('acctBody');
  body.replaceChildren(el('div', 'acct-name', me.username));
  rows.forEach(([k, v]) => {
    const row = el('div', 'acct-row');
    row.appendChild(el('span', '', k));
    row.appendChild(el('b', '', String(v)));
    body.appendChild(row);
  });
  renderAvatarPick();
  $('accountModal').hidden = false;
});

$('verifyEmailBtn').addEventListener('click', () => {
  $('accountModal').hidden = true;
  $('emailInput').value = (me && me.email) || '';
  $('emailStep2').hidden = true;
  $('emailStatus').textContent = 'We send a 6-digit code to this address.';
  $('emailModal').hidden = false;
});

$('emailSend').addEventListener('click', () => {
  const email = $('emailInput').value.trim();
  if (!email) { $('emailStatus').textContent = 'Write your email first.'; return; }
  otpContext = 'email';
  $('emailStatus').textContent = 'Sending…';
  send({ t: 'setemail', email });
});

$('emailVerify').addEventListener('click', () => {
  const code = $('emailCode').value.trim();
  if (!code) { $('emailStatus').textContent = 'Write the code from the email.'; return; }
  otpContext = 'email';
  send({ t: 'verifyOtp', code });
});

$('forgotBtn').addEventListener('click', () => {
  $('resetStep2').hidden = true;
  $('resetStatus').textContent = 'We send a code to the email saved on your account.';
  $('resetModal').hidden = false;
});

$('resetSend').addEventListener('click', () => {
  const username = $('resetUser').value.trim();
  if (!username) { $('resetStatus').textContent = 'Write your username.'; return; }
  otpContext = 'reset';
  $('resetStatus').textContent = 'Sending…';
  send({ t: 'forgot', username });
});

$('resetDo').addEventListener('click', () => {
  otpContext = 'reset';
  send({
    t: 'resetPassword',
    username: $('resetUser').value.trim(),
    code: $('resetCode').value.trim(),
    password: $('resetPass').value
  });
});

$('cashBtn').addEventListener('click', () => {
  $('accountModal').hidden = true;
  $('cashHave').textContent = `You can withdraw ${fmt(me.earnings || 0)} coins. Minimum 100.`;
  $('cashStatus').textContent = '';
  $('cashModal').hidden = false;
});

$('cashSend').addEventListener('click', () => {
  const amount = Number(String($('cashAmount').value).replace(/[^0-9]/g, '')) || 0;
  const account = $('cashAccount').value.trim();
  if (amount < 100) { $('cashStatus').textContent = 'Minimum 100 coins.'; return; }
  if (!account) { $('cashStatus').textContent = 'Write your number.'; return; }
  send({ t: 'withdraw', amount, account });
});

$('switchAccount').addEventListener('click', () => {
  $('accountModal').hidden = true;
  send({ t: 'logout' });
  session = null;
  me = null;
  room = null;
  mySeat = null;
  localStorage.removeItem('ludo_session');
  $('passInput').value = '';
  show('screen-login');
});

$('logoutBtn').addEventListener('click', () => {
  send({ t: 'logout' });
  session = null;
  me = null;
  room = null;
  mySeat = null;
  localStorage.removeItem('ludo_session');
  $('passInput').value = '';
  show('screen-login');
});

const STAKES = [0, 100, 200, 500, 1000];
function openStakeSheet() {
  const box = document.getElementById('stakeChoices');
  const m = document.getElementById('stakeModal');
  if (!box || !m) return;
  box.replaceChildren();
  STAKES.forEach(v => {
    const b = el('button', 'stake-opt');
    b.type = 'button';
    b.appendChild(el('b', '', v ? v + ' coins' : 'Free'));
    b.appendChild(el('span', '', v ? 'winner takes ' + Math.floor(v * 4 * 0.9) + ' with 4 players' : 'no coins, just fun'));
    b.addEventListener('click', () => {
      m.hidden = true;
      send({ t: 'create', stake: v });
    });
    if (v > 0 && me && (me.coins || 0) < v) b.disabled = true;
    box.appendChild(b);
  });
  m.hidden = false;
}
$('createBtn').addEventListener('click', openStakeSheet);
$('ludoTile').addEventListener('click', openStakeSheet);

function joinByCode() {
  const code = $('codeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) { toast('Enter the room code'); return; }
  roomCode = code;
  send({ t: 'join', room: code });
}
$('joinBtn').addEventListener('click', joinByCode);
$('codeInput').addEventListener('keydown', e => { if (e.key === 'Enter') joinByCode(); });

$('diceBtn').addEventListener('click', () => {
  if (!room || room.phase !== 'rolling' || room.turnSeat !== mySeat) return;
  const btn = $('diceBtn');
  btn.classList.add('rolling');
  setTimeout(() => btn.classList.remove('rolling'), 480);
  send({ t: 'roll' });
});

$('startBtn').addEventListener('click', () => send({ t: 'start' }));
$('rematchBtn').addEventListener('click', () => send({ t: 'rematch' }));

function leaveRoom() {
  stopVideo();
  send({ t: 'leave' });
  room = null; mySeat = null; roomCode = null;
  history.replaceState(null, '', location.pathname);
  $('chatPanel').classList.remove('open');
  render();
}
$('leaveBtn') && $('leaveBtn').addEventListener('click', leaveRoom);
$('leaveBtnGame').addEventListener('click', leaveRoom);
$('backHomeBtn').addEventListener('click', leaveRoom);

$('shareBtn').addEventListener('click', async () => {
  const url = `${location.origin}/?room=${room.code}`;
  const text = `Play AR 129 Ludo Time with me — room ${room.code}`;
  if (navigator.share) {
    try { await navigator.share({ title: 'Ludo', text, url }); return; } catch {}
  }
  try {
    await navigator.clipboard.writeText(url);
    toast('Invite link copied');
  } catch {
    toast(url);
  }
});

$('chatFab').addEventListener('click', () => {
  $('chatPanel').classList.add('open');
  chatSeen = room && room.chat ? room.chat.length : 0;
  $('chatBadge').hidden = true;
  setTimeout(() => {
    const b = $('chatBody');
    b.scrollTop = b.scrollHeight;
    $('chatInput').focus();
  }, 60);
});
$('chatClose').addEventListener('click', () => $('chatPanel').classList.remove('open'));

$('chatForm').addEventListener('submit', e => {
  e.preventDefault();
  const input = $('chatInput');
  const text = input.value.trim();
  if (!text) return;
  send({ t: 'chat', text });
  input.value = '';
});

let toastTimer = null;
function toast(text) {
  const t = $('toast');
  t.textContent = text;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2600);
}

function buzz() {
  if (navigator.vibrate) { try { navigator.vibrate(35); } catch {} }
}

/* ---------------- daily check-in ---------------- */
const DAILY_REWARDS = [
  { coins: 400, emoji: '🪙' },
  { coins: 500, emoji: '💰' },
  { coins: 900, emoji: '💎' },
  { coins: 700, emoji: '🪙' },
  { coins: 800, emoji: '💰' },
  { coins: 1200, emoji: '💰' },
  { coins: 2400, emoji: '💎' }
];

function renderDaily() {
  if (!me) return;
  const todayIdx = me.claimedToday ? me.streak : Math.min(7, (me.streak || 0) + 1);
  const grid = $('dailyGrid');
  const frag = document.createDocumentFragment();
  DAILY_REWARDS.forEach((r, i) => {
    const day = i + 1;
    const node = el('div', 'day');
    if (day === 7) node.classList.add('d7');
    if (day < todayIdx || (day === todayIdx && me.claimedToday)) node.classList.add('claimed');
    if (day === todayIdx) node.classList.add('today');
    node.appendChild(el('div', 'd-label', 'DAY ' + day));
    node.appendChild(el('div', 'd-emoji', r.emoji));
    node.appendChild(el('div', 'd-val', fmt(r.coins)));
    if (day === 7) node.appendChild(el('div', 'd-val', '+ 200 💎'));
    frag.appendChild(node);
  });
  grid.replaceChildren(frag);
  $('dailyStatus').textContent = me.claimedToday
    ? `Claimed today. Streak: ${me.streak}/7.`
    : `Streak: ${me.streak || 0}/7 — claim to keep it going.`;
  const btn = $('claimBtn');
  btn.disabled = !!me.claimedToday;
  btn.textContent = me.claimedToday ? 'Come back tomorrow' : "Claim today's bonus";
}

$('dailyBtn').addEventListener('click', () => {
  renderDaily();
  $('dailyModal').hidden = false;
});
$('claimBtn').addEventListener('click', () => send({ t: 'daily' }));

$('freeBtn').addEventListener('click', () => send({ t: 'freecoins' }));

/* ---------------- gifts ---------------- */
const GIFTS = [
  { id: 'candy', name: 'Candy', emoji: '🍬', price: 1, tier: 'normal' },
  { id: 'rose', name: 'Rose', emoji: '🌹', price: 5, tier: 'normal' },
  { id: 'coffee', name: 'Coffee', emoji: '☕', price: 10, tier: 'normal' },
  { id: 'heart', name: 'Heart', emoji: '💖', price: 25, tier: 'normal' },
  { id: 'teddy', name: 'Teddy', emoji: '🧸', price: 50, tier: 'normal' },
  { id: 'cheetah', name: 'Cheetah', emoji: '🐆', price: 500, tier: 'premium' },
  { id: 'lion', name: 'Lion', emoji: '🦁', price: 1000, tier: 'premium' },
  { id: 'car', name: 'Sports car', emoji: '🏎️', price: 2000, tier: 'premium' },
  { id: 'ring', name: 'Ring', emoji: '💍', price: 5000, tier: 'premium' },
  { id: 'couple', name: 'Couple ring', emoji: '💑', price: 10000, tier: 'premium' },
  { id: 'castle', name: 'Castle', emoji: '🏰', price: 20000, tier: 'premium' },
  { id: 'fireworks', name: 'Fireworks', emoji: '🎆', price: 50000, tier: 'premium' }
];
let giftTier = 'normal';
let giftTo = null;

function renderGiftSheet() {
  if (!room || !me) return;
  $('giftError').hidden = true;
  const others = room.players.filter(p => p && p.seat !== mySeat);
  if (!others.length) {
    $('giftPlayers').replaceChildren(el('span', 'hint', 'No other player in the room yet.'));
  } else {
    if (giftTo == null || !room.players[giftTo] || giftTo === mySeat) giftTo = others[0].seat;
    const frag = document.createDocumentFragment();
    others.forEach(p => {
      const chip = el('button', 'chip' + (p.seat === giftTo ? ' on' : ''), p.name);
      chip.addEventListener('click', () => { giftTo = p.seat; renderGiftSheet(); });
      frag.appendChild(chip);
    });
    $('giftPlayers').replaceChildren(frag);
  }

  const tabs = $('giftTabs');
  if (tabs) {
    tabs.replaceChildren(...['normal', 'premium'].map(tier => {
      const b = el('button', 'chip' + (giftTier === tier ? ' on' : ''), tier === 'normal' ? 'Normal (1–50)' : 'Premium 3D');
      b.addEventListener('click', () => { giftTier = tier; renderGiftSheet(); });
      return b;
    }));
  }

  const grid = document.createDocumentFragment();
  GIFTS.filter(g => g.tier === giftTier).forEach(g => {
    const node = el('button', 'gift' + (me.coins < g.price ? ' poor' : ''));
    node.appendChild(el('span', 'g-emoji', g.emoji));
    node.appendChild(el('span', 'g-name', g.name));
    node.appendChild(el('span', 'g-price', '🪙 ' + fmt(g.price)));
    node.addEventListener('click', () => {
      if (me.coins < g.price) {
        $('giftError').textContent = 'Not enough coins for this gift — try Free coins.';
        $('giftError').hidden = false;
        return;
      }
      if (giftTo == null) {
        $('giftError').textContent = 'Pick who to send it to.';
        $('giftError').hidden = false;
        return;
      }
      send({ t: 'gift', to: giftTo, gift: g.id });
      const target = room.players[giftTo];
      toast(`${g.emoji} sent to ${target ? target.name : 'player'}`);
      $('giftModal').hidden = true;
    });
    grid.appendChild(node);
  });
  $('giftGrid').replaceChildren(grid);
  $('giftBalance').textContent = `Your balance: ${fmt(me.coins)} coins`;
}

$('giftBtn').addEventListener('click', () => {
  if (!room || !room.started) { toast('Join a game to send gifts'); return; }
  renderGiftSheet();
  $('giftModal').hidden = false;
});

/* ---------------- help ---------------- */
$('helpBtn').addEventListener('click', () => {
  $('qrImg').src = `/qr.svg?text=${encodeURIComponent(location.origin)}`;
  $('supportStatus').textContent = '';
  $('helpModal').hidden = false;
});
$('supportSend').addEventListener('click', () => {
  const text = $('supportText').value.trim();
  if (!text) { $('supportStatus').textContent = 'Write your problem first.'; return; }
  send({ t: 'support', text });
});

document.querySelectorAll('[data-close]').forEach(btn => {
  btn.addEventListener('click', () => { $(btn.dataset.close).hidden = true; });
});


/* ---------------- live video (WebRTC mesh) ---------------- */
let ICE = [{ urls: 'stun:stun.l.google.com:19302' }];
fetch('/rtc.json').then(r => r.json()).then(cfg => {
  if (cfg && Array.isArray(cfg.iceServers) && cfg.iceServers.length) ICE = cfg.iceServers;
}).catch(() => {});

const vid = { on: false, stream: null, peers: new Map(), mic: true, cam: true };
const tiles = new Map();

const videoSeats = () => (room && Array.isArray(room.videoSeats) ? room.videoSeats : []);

function tileFor(seat) {
  let t = tiles.get(seat);
  if (t) return t;
  t = document.createElement('div');
  t.className = 'vtile' + (seat === mySeat ? ' self mirror' : '');
  const v = document.createElement('video');
  v.autoplay = true;
  v.playsInline = true;
  v.setAttribute('playsinline', '');
  v.muted = seat === mySeat;
  const ph = document.createElement('div');
  ph.className = 'vph';
  const who = room && room.players[seat];
  ph.textContent = (who ? who.name : '?').slice(0, 1).toUpperCase();
  const nm = document.createElement('div');
  nm.className = 'vname';
  nm.textContent = (who ? who.name : 'Player') + (seat === mySeat ? ' (you)' : '');
  t.append(v, ph, nm);
  tiles.set(seat, t);
  $('videoGrid').appendChild(t);
  if (seat === mySeat && vid.stream) {
    v.srcObject = vid.stream;
    v.play().catch(() => {});
    ph.style.display = 'none';
  }
  return t;
}

function layoutTiles() {
  const seats = [...new Set([mySeat, ...videoSeats()])].filter(s => s != null && room && room.players[s]);
  const grid = $('videoGrid');
  grid.style.gridTemplateColumns = seats.length <= 1 ? '1fr' : '1fr 1fr';
  grid.style.gridTemplateRows = seats.length <= 2 ? '1fr' : '1fr 1fr';
  for (const seat of seats) tileFor(seat);
  for (const [seat, t] of [...tiles]) {
    if (!seats.includes(seat)) { t.remove(); tiles.delete(seat); }
  }
}

function pcFor(seat) {
  let p = vid.peers.get(seat);
  if (p) return p;
  const pc = new RTCPeerConnection({ iceServers: ICE });
  p = { pc, remote: new MediaStream(), pending: [] };
  vid.peers.set(seat, p);

  pc.ontrack = ev => {
    const tracks = ev.streams && ev.streams[0] ? ev.streams[0].getTracks() : [ev.track];
    tracks.forEach(tr => { if (!p.remote.getTracks().includes(tr)) p.remote.addTrack(tr); });
    const t = tileFor(seat);
    const v = t.querySelector('video');
    if (v.srcObject !== p.remote) { v.srcObject = p.remote; v.play().catch(() => {}); }
    const ph = t.querySelector('.vph');
    if (ph) ph.style.display = 'none';
  };
  pc.onicecandidate = ev => {
    if (ev.candidate) send({ t: 'rtc', to: seat, kind: 'ice', data: ev.candidate });
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState === 'failed') {
      const t = tiles.get(seat);
      if (t) t.classList.add('waiting');
    }
  };
  if (vid.stream) vid.stream.getTracks().forEach(tr => pc.addTrack(tr, vid.stream));
  return p;
}

async function makeOffer(seat) {
  const p = pcFor(seat);
  const offer = await p.pc.createOffer();
  await p.pc.setLocalDescription(offer);
  send({ t: 'rtc', to: seat, kind: 'offer', data: offer });
}

function syncVideo() {
  if (!vid.on || !room) return;
  layoutTiles();
  const seats = videoSeats().filter(s => s !== mySeat);
  for (const seat of seats) {
    if (!room.players[seat]) continue;
    if (mySeat < seat && !vid.peers.has(seat)) makeOffer(seat).catch(() => {});
  }
  for (const [seat, p] of [...vid.peers]) {
    if (!seats.includes(seat)) {
      try { p.pc.close(); } catch {}
      vid.peers.delete(seat);
      const t = tiles.get(seat);
      if (t) t.classList.add('waiting');
    }
  }
}

async function handleRtc(msg) {
  const seat = Number(msg.from ?? msg.from);
  if (msg.kind === 'offer') {
    const p = pcFor(seat);
    await p.pc.setRemoteDescription(new RTCSessionDescription(msg.data));
    p.pending.forEach(c => { p.pc.addIceCandidate(c).catch(() => {}); });
    p.pending = [];
    const ans = await p.pc.createAnswer();
    await p.pc.setLocalDescription(ans);
    send({ t: 'rtc', to: seat, kind: 'answer', data: ans });
  } else if (msg.kind === 'answer') {
    const p = vid.peers.get(seat);
    if (!p) return;
    await p.pc.setRemoteDescription(new RTCSessionDescription(msg.data));
    p.pending.forEach(c => { p.pc.addIceCandidate(c).catch(() => {}); });
    p.pending = [];
  } else if (msg.kind === 'ice') {
    const p = pcFor(seat);
    if (p.pc.remoteDescription && p.pc.remoteDescription.type) {
      try { await p.pc.addIceCandidate(msg.data); } catch {}
    } else {
      p.pending.push(msg.data);
    }
  }
}

async function startVideo() {
  if (vid.on) { $('videoPanel').hidden = false; layoutTiles(); return; }
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('This browser cannot open the camera');
    return;
  }
  $('videoPanel').hidden = false;
  $('videoStatus').textContent = 'Starting camera…';
  try {
    vid.stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 320 }, height: { ideal: 240 }, frameRate: { ideal: 15, max: 20 } },
      audio: true
    });
    vid.cam = true;
  } catch (e) {
    try {
      vid.stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      vid.cam = false;
      toast('Camera blocked — audio only');
    } catch (e2) {
      $('videoPanel').hidden = true;
      toast(e2 && e2.name === 'NotFoundError'
        ? 'No camera or microphone on this device'
        : 'Camera and microphone permission is needed');
      return;
    }
  }
  if (vid.cam) startFilterPipeline(vid.stream);
  vid.on = true;
  vid.mic = true;
  $('camBtn').classList.toggle('off', !vid.cam);
  $('micBtn').classList.remove('off');
  $('videoStatus').textContent = 'Live video';
  layoutTiles();
  send({ t: 'video', on: true });
  syncVideo();
}

function stopVideo() {
  if (vid.on) send({ t: 'video', on: false });
  stopFilterPipeline();
  for (const p of vid.peers.values()) { try { p.pc.close(); } catch {} }
  vid.peers.clear();
  if (vid.stream) vid.stream.getTracks().forEach(tr => tr.stop());
  vid.stream = null;
  vid.on = false;
  tiles.clear();
  $('videoGrid').replaceChildren();
  $('videoPanel').hidden = true;
}

$('videoBtn').addEventListener('click', () => {
  if (!room || !room.started) { toast('Join a game to start video'); return; }
  startVideo();
});
$('videoClose').addEventListener('click', stopVideo);

$('micBtn').addEventListener('click', () => {
  if (!vid.stream) return;
  vid.mic = !vid.mic;
  vid.stream.getAudioTracks().forEach(t => { t.enabled = vid.mic; });
  $('micBtn').classList.toggle('off', !vid.mic);
});

$('camBtn').addEventListener('click', () => {
  if (!vid.stream) return;
  const tracks = vid.stream.getVideoTracks();
  if (!tracks.length) { toast('No camera on this device'); return; }
  vid.cam = !vid.cam;
  tracks.forEach(t => { t.enabled = vid.cam; });
  $('camBtn').classList.toggle('off', !vid.cam);
});


/* ---------------- coin store ---------------- */
function renderStore(msg) {
  $('payNum').textContent = msg.payNumber || '';
  const alt = $('payAlt');
  if (alt) {
    alt.replaceChildren();
    (msg.payNumbers || []).forEach(n => {
      const d = el('div');
      const m = n.match(/^(.*?)\((.+)\)$/);
      if (m) { d.appendChild(el('b', '', m[2].trim() + ': ')); d.appendChild(document.createTextNode(m[1].trim())); }
      else d.textContent = n;
      alt.appendChild(d);
    });
  }
  $('payQr').src = `/qr.svg?text=${encodeURIComponent('JazzCash/Easypaisa ' + (msg.payNumber || ''))}`;
  if (!pickedPack && PACKS.length) pickedPack = PACKS[0].id;
  const grid = $('packGrid');
  const frag = document.createDocumentFragment();
  PACKS.forEach(p => {
    const b = el('button', 'pack' + (p.id === pickedPack ? ' on' : ''));
    b.appendChild(el('div', 'pk-coins', fmt(p.coins)));
    if (p.bonus) b.appendChild(el('div', 'pk-bonus', '+' + fmt(p.bonus) + ' bonus'));
    b.appendChild(el('div', 'pk-price', 'Rs ' + fmt(p.price)));
    b.addEventListener('click', () => { pickedPack = p.id; renderStore({ payNumber: msg.payNumber }); });
    frag.appendChild(b);
  });
  grid.replaceChildren(frag);
  const mine = msg.mine || [];
  const last = mine[0];
  if (last && last.status === 'pending') {
    $('storeStatus').textContent = `Last request ${last.id}: ${last.coins} coins, waiting for approval.`;
  }
}

function renderAdminWithdrawals(list, platform) {
  $('adminIncome').textContent = `Platform income: ${fmt(platform.earnings || 0)} coins · paid out: ${fmt(platform.paid || 0)}`;
  const box = $('adminWList');
  if (!list.length) { box.replaceChildren(el('p', 'hint', 'No withdrawals waiting.')); }
  else {
    const frag = document.createDocumentFragment();
    list.forEach(r => {
      const d = el('div', 'areq');
      d.appendChild(el('div', '', `${r.name} · ${r.amount} coins → ${r.account}`));
      const row = el('div', 'row2');
      const yes = el('button', 'btn btn-primary btn-sm', 'Paid');
      yes.addEventListener('click', () => send({ t: 'adminPay', id: r.id, approve: true }));
      const no = el('button', 'btn btn-ghost btn-sm', 'Reject');
      no.addEventListener('click', () => send({ t: 'adminPay', id: r.id, approve: false }));
      row.append(yes, no);
      d.appendChild(row);
      frag.appendChild(d);
    });
    box.replaceChildren(frag);
  }
}

function renderAdmin(list) {
  const box = $('adminList');
  if (!list.length) {
    box.replaceChildren(el('p', 'hint', 'No requests waiting.'));
  } else {
    const frag = document.createDocumentFragment();
    list.forEach(r => {
      const d = el('div', 'areq');
      d.appendChild(el('div', '', `${r.name} · ${r.coins} coins · Rs ${r.price}`));
      d.appendChild(el('div', '', `TID: ${r.txn}`));
      const row = el('div', 'row2');
      const yes = el('button', 'btn btn-primary btn-sm', 'Approve');
      yes.addEventListener('click', () => send({ t: 'adminDecide', id: r.id, approve: true }));
      const no = el('button', 'btn btn-ghost btn-sm', 'Reject');
      no.addEventListener('click', () => send({ t: 'adminDecide', id: r.id, approve: false }));
      row.append(yes, no);
      d.appendChild(row);
      frag.appendChild(d);
    });
    box.replaceChildren(frag);
  }
  $('adminModal').hidden = false;
}

$('storeBtn').addEventListener('click', () => {
  $('storeStatus').textContent = '';
  send({ t: 'store' });
  $('storeModal').hidden = false;
});
$('topupBtn').addEventListener('click', () => {
  const txn = $('txnInput').value.trim();
  if (!pickedPack) { $('storeStatus').textContent = 'Pick a package first.'; return; }
  if (txn.length < 3) { $('storeStatus').textContent = 'Write the transaction ID.'; return; }
  $('storeStatus').textContent = 'Sending…';
  send({ t: 'topupRequest', pack: pickedPack, txn });
});
$('adminBtn').addEventListener('click', () => {
  send({ t: 'adminTopups' });
  send({ t: 'adminWithdrawals' });
});

/* ---------------- groups ---------------- */
function openGroups() {
  inGroups = true;
  send({ t: 'groups' });
  show('screen-groups');
}

function renderGroupList(list) {
  const ul = $('groupList');
  if (!list.length) {
    ul.replaceChildren(el('li', 'empty', 'No groups yet — create one below.'));
    return;
  }
  const frag = document.createDocumentFragment();
  list.forEach(g => {
    const li = el('li', 'gitem');
    const av = el('span', 'g-av', g.name.slice(0, 1).toUpperCase());
    const txt = el('span', 'g-txt');
    txt.appendChild(el('div', 'g-name', g.name));
    txt.appendChild(el('div', 'g-last', g.last || 'no messages yet'));
    const cnt = el('span', 'g-count', g.count + ' 👤');
    li.append(av, txt, cnt);
    li.addEventListener('click', () => send({ t: 'groupOpen', code: g.code }));
    frag.appendChild(li);
  });
  ul.replaceChildren(frag);
}

function renderGroup() {
  if (!currentGroup) return;
  $('groupTitle').textContent = currentGroup.name;
  $('groupMeta').textContent = `${currentGroup.members.length} members · code ${currentGroup.code}` + (currentGroup.owner ? ' · you are the admin' : '');
  const body = $('groupBody');
  const atBottom = body.scrollTop + body.clientHeight >= body.scrollHeight - 40;
  const frag = document.createDocumentFragment();
  currentGroup.messages.forEach(m => {
    if (m.user === 'system') { frag.appendChild(el('div', 'chat-msg system', m.text)); return; }
    const node = el('div', 'chat-msg' + (m.mine ? ' mine' : ''));
    node.appendChild(el('span', 'who', m.name));
    node.appendChild(document.createTextNode(m.text));
    frag.appendChild(node);
  });
  body.replaceChildren(frag);
  if (atBottom) body.scrollTop = body.scrollHeight;
  show('screen-group');
}

$('groupsBtn').addEventListener('click', openGroups);
$('groupsBack').addEventListener('click', () => { inGroups = false; render(); });
$('groupsNew').addEventListener('click', () => { $('groupCreateRow').hidden = !$('groupCreateRow').hidden; });
$('groupCreateBtn').addEventListener('click', () => {
  const name = $('groupNameInput').value.trim();
  if (name.length < 2) { toast('Give the group a name'); return; }
  send({ t: 'groupCreate', name });
});
$('groupJoinBtn').addEventListener('click', () => {
  const code = $('groupCodeInput').value.toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (code.length < 4) { toast('Enter the group code'); return; }
  send({ t: 'groupJoin', code });
});
$('groupBack').addEventListener('click', () => { send({ t: 'groupClose' }); currentGroup = null; show('screen-groups'); send({ t: 'groups' }); });
$('groupLeave').addEventListener('click', () => {
  if (!currentGroup) return;
  send({ t: 'groupLeave', code: currentGroup.code });
});
$('groupForm').addEventListener('submit', e => {
  e.preventDefault();
  const input = $('groupInput');
  const text = input.value.trim();
  if (!text || !currentGroup) return;
  send({ t: 'groupMsg', code: currentGroup.code, text });
  input.value = '';
});

/* ---------------- gift showcase ---------------- */
let giftTimer = null;
function showGift(from, to, gift) {
  const box = $('giftShow');
  $('gsEmoji').textContent = gift.emoji;
  $('gsFrom').textContent = from;
  $('gsTo').textContent = to;
  $('gsPrice').textContent = '🪙 ' + fmt(gift.price);
  box.hidden = false;
  box.style.animation = 'none';
  void box.offsetWidth;
  box.style.animation = '';
  clearTimeout(giftTimer);
  giftTimer = setTimeout(() => { box.hidden = true; }, gift.tier === 'premium' ? 3200 : 1800);
}

/* ---------------- social links ---------------- */
fetch('/links.json').then(r => r.json()).then(links => {
  const fb = $('fbLink'), wa = $('waLink');
  if (links.facebook) fb.href = links.facebook; else fb.style.display = 'none';
  const waUrl = links.whatsapp || links.support;
  if (waUrl) wa.href = waUrl; else wa.style.display = 'none';
  if (links.facebook || waUrl) $('socialRow').hidden = false;

  if (links.ownerName && links.ownerPhone) {
    const href = 'https://wa.me/' + (links.ownerPhoneRaw || '').replace(/[^0-9]/g, '');
    const line = $('contactLine');
    line.href = href;
    line.replaceChildren(el('b', '', links.ownerName), document.createTextNode(' · ' + links.ownerPhone));
    line.hidden = false;
    const hc = $('helpContact');
    hc.href = href;
    hc.replaceChildren(
      document.createTextNode(links.ownerName),
      el('span', '', links.ownerPhone + ' — tap to message on WhatsApp')
    );
    hc.hidden = false;
  }
}).catch(() => {});

/* ---------------- boot ---------------- */
function boot() {
  buildBoard();

  const params = new URLSearchParams(location.search);
  const roomParam = (params.get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  if (roomParam) {
    roomCode = roomParam;
    $('codeInput').value = roomParam;
  }

  const lastName = localStorage.getItem('ludo_name');
  if (lastName) $('userInput').value = lastName;

  show('screen-login');
  connect();
  setInterval(() => { if (room && room.started) renderTurn(); }, 500);
  setInterval(() => {
    if (document.getElementById('screen-home').classList.contains('active')) renderFree();
  }, 1000);
}

boot();

/* ---------------- installable app (PWA) ---------------- */
(function setupPWA() {
  const btns = [document.getElementById('installBtn'), document.getElementById('installBtnLogin')].filter(Boolean);
  const hints = [document.getElementById('installHint'), document.getElementById('installHintLogin')].filter(Boolean);
  let deferred = null;
  const standalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;

  const show = (on) => {
    btns.forEach((b) => { b.hidden = !on; });
    if (!on) hints.forEach((h) => { h.hidden = true; });
  };

  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker.register('/sw.js').catch(() => {});
    });
  }

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferred = e;
    if (!standalone) show(true);
  });

  btns.forEach((btn) => {
    btn.addEventListener('click', async () => {
      if (deferred) {
        deferred.prompt();
        try { await deferred.userChoice; } catch {}
        deferred = null;
        show(false);
        return;
      }
      hints.forEach((h) => { h.hidden = false; });
    });
  });

  window.addEventListener('appinstalled', () => { deferred = null; show(false); });

  // No prompt offered (already installed or Chrome withheld it): show the menu-path hint.
  if (!standalone) {
    const isAndroid = /Android/i.test(navigator.userAgent);
    setTimeout(() => { if (!deferred && isAndroid) show(true); }, 2500);
  }
})();

/* ---------------- ad slots (activate with data/ads.json) ---------------- */
(function setupAds() {
  fetch('/ads.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : null))
    .then((cfg) => {
      const a = cfg && cfg.adsense;
      if (!a || !a.client) return;                     // no publisher id yet: nothing is shown
      const s = document.createElement('script');
      s.async = true;
      s.src = 'https://pagead2.googlesyndication.com/pagead/js/adsbygoogle.js?client=' + encodeURIComponent(a.client);
      s.crossOrigin = 'anonymous';
      document.head.appendChild(s);

      const mount = (hostId, slot) => {
        const host = document.getElementById(hostId);
        if (!host || !slot) return;
        host.hidden = false;
        const ins = document.createElement('ins');
        ins.className = 'adsbygoogle';
        ins.style.display = 'block';
        ins.setAttribute('data-ad-client', a.client);
        ins.setAttribute('data-ad-slot', slot);
        ins.setAttribute('data-ad-format', 'auto');
        ins.setAttribute('data-full-width-responsive', 'true');
        host.appendChild(ins);
        (window.adsbygoogle = window.adsbygoogle || []).push({});
      };
      mount('adHome', a.slotHome);
      mount('adRoom', a.slotRoom);
    })
    .catch(() => {});
})();

/* ---------------- profile picture + friends ---------------- */
const AVATAR_PRESETS = [
  ['star', '⭐'], ['crown', '👑'], ['lion', '🦁'], ['tiger', '🐯'],
  ['rocket', '🚀'], ['fire', '🔥'], ['rose', '🌹'], ['panda', '🐼'],
  ['unicorn', '🦄'], ['diamond', '💎'], ['dice', '🎲'], ['ghost', '👻']
];

function avatarNode(value, name, cls) {
  const n = el('span', 'av ' + (cls || ''));
  const label = (name || '?').slice(0, 1).toUpperCase();
  if (value && value.startsWith('data:image/')) {
    n.classList.add('av-img');
    n.style.backgroundImage = `url("${value}")`;
    return n;
  }
  const hit = AVATAR_PRESETS.find(p => p[0] === value);
  n.classList.add(value ? 'av-emoji' : 'av-letter');
  n.textContent = hit ? hit[1] : label;
  return n;
}

function paintAvatarInto(host, value, name) {
  if (!host) return;
  const node = avatarNode(value, name);
  host.replaceChildren(node);
}

function resizeToDataUrl(file, size = 160, quality = 0.78) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      const c = document.createElement('canvas');
      c.width = c.height = size;
      const ctx = c.getContext('2d');
      const s = Math.min(img.width, img.height);
      ctx.drawImage(img, (img.width - s) / 2, (img.height - s) / 2, s, s, 0, 0, size, size);
      URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('bad image')); };
    img.src = url;
  });
}

/* avatar picker */
(function setupAvatarPicker() {
  const big = document.getElementById('avatarBig');
  const wrap = document.getElementById('avatarPresets');
  const file = document.getElementById('avatarFile');
  const clear = document.getElementById('avatarClear');
  if (!wrap) return;

  AVATAR_PRESETS.forEach(([key, emoji]) => {
    const b = el('button', 'av-opt', emoji);
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', () => send({ t: 'avatar.set', avatar: key }));
    wrap.appendChild(b);
  });

  if (file) {
    file.addEventListener('change', async () => {
      const f = file.files && file.files[0];
      if (!f) return;
      try {
        const dataUrl = await resizeToDataUrl(f);
        send({ t: 'avatar.set', avatar: dataUrl });
      } catch {
        toast('That picture could not be used');
      }
      file.value = '';
    });
  }
  if (clear) clear.addEventListener('click', () => send({ t: 'avatar.set', avatar: null }));
})();

function renderAvatarPick() {
  const big = document.getElementById('avatarBig');
  if (!big || !me) return;
  paintAvatarInto(big, me.avatar, me.username);
}

/* friends */
function openFriends() {
  const m = document.getElementById('friendsModal');
  if (!m) return;
  m.hidden = false;
  const err = document.getElementById('friendsError');
  if (err) err.hidden = true;
  send({ t: 'friends.list' });
}

(function setupFriendsUi() {
  const btn = document.getElementById('friendsBtn');
  const add = document.getElementById('friendAddBtn');
  const input = document.getElementById('friendInput');
  if (btn) btn.addEventListener('click', openFriends);
  if (add && input) {
    add.addEventListener('click', () => {
      const v = input.value.trim();
      if (!v) return;
      send({ t: 'friends.add', username: v });
      input.value = '';
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') add.click(); });
  }
})();

function renderFriends(data, note) {
  const list = document.getElementById('friendList');
  const reqsUl = document.getElementById('friendReqs');
  const reqsWrap = document.getElementById('friendReqsWrap');
  const empty = document.getElementById('friendsEmpty');
  if (!list) return;

  const friends = (data && data.friends) || [];
  const requests = (data && data.requests) || [];

  list.replaceChildren();
  friends.forEach(f => {
    const li = el('li', 'friend-row');
    li.appendChild(avatarNode(f.avatar, f.name, 'av-sm'));
    const box = el('div', 'friend-main');
    box.appendChild(el('b', '', f.name));
    box.appendChild(el('span', 'friend-sub', f.online ? 'online' : 'offline'));
    li.appendChild(box);
    const rm = el('button', 'linkbtn friend-rm', 'Remove');
    rm.type = 'button';
    rm.addEventListener('click', () => send({ t: 'friends.remove', username: f.name }));
    li.appendChild(rm);
    list.appendChild(li);
  });
  if (empty) empty.hidden = friends.length > 0;

  if (reqsUl && reqsWrap) {
    reqsUl.replaceChildren();
    requests.forEach(r => {
      const li = el('li', 'friend-row');
      li.appendChild(avatarNode(r.avatar, r.name, 'av-sm'));
      const box = el('div', 'friend-main');
      box.appendChild(el('b', '', r.name));
      box.appendChild(el('span', 'friend-sub', 'wants to be friends'));
      li.appendChild(box);
      const ok = el('button', 'btn btn-primary btn-sm', 'Accept');
      ok.type = 'button';
      ok.addEventListener('click', () => send({ t: 'friends.accept', username: r.name }));
      li.appendChild(ok);
      reqsUl.appendChild(li);
    });
    reqsWrap.hidden = requests.length === 0;
  }

  if (note) toast(note);
}

/* ---------------- camera filters ---------------- */
const CAM_FILTERS = [
  ['none', 'Normal', 'none'],
  ['soft', 'Soft', 'saturate(1.15) brightness(1.08) contrast(0.97) blur(0.4px)'],
  ['warm', 'Warm', 'saturate(1.3) sepia(0.18) brightness(1.06)'],
  ['cool', 'Cool', 'saturate(1.12) hue-rotate(-8deg) brightness(1.03)'],
  ['bw', 'B&W', 'grayscale(1) contrast(1.12)'],
  ['fun', 'Fun', 'saturate(1.6) contrast(1.18) hue-rotate(14deg)']
];
let camFilter = 'none';
let filterPipe = null;

function camFilterCss() {
  const hit = CAM_FILTERS.find(f => f[0] === camFilter) || CAM_FILTERS[0];
  return hit[2];
}

function startFilterPipeline(stream) {
  const cam = stream.getVideoTracks()[0];
  if (!cam || !HTMLCanvasElement.prototype.captureStream) return;
  try {
    const src = document.createElement('video');
    src.muted = true;
    src.playsInline = true;
    src.srcObject = stream;
    src.play().catch(() => {});
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 240;
    const ctx = canvas.getContext('2d');
    filterPipe = { src, canvas, ctx, raf: 0, stream: null };
    const draw = () => {
      if (!filterPipe) return;
      if (src.videoWidth && (canvas.width !== src.videoWidth || canvas.height !== src.videoHeight)) {
        canvas.width = src.videoWidth;
        canvas.height = src.videoHeight;
      }
      try {
        ctx.filter = camFilterCss();
        ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
      } catch {}
      filterPipe.raf = requestAnimationFrame(draw);
    };
    draw();
    const out = canvas.captureStream(18);
    filterPipe.stream = out;
    stream.removeTrack(cam);
    cam.stop();
    stream.addTrack(out.getVideoTracks()[0]);
  } catch {
    filterPipe = null;
  }
}

function stopFilterPipeline() {
  if (!filterPipe) return;
  cancelAnimationFrame(filterPipe.raf);
  try { filterPipe.stream && filterPipe.stream.getTracks().forEach(t => t.stop()); } catch {}
  try { filterPipe.src.srcObject = null; } catch {}
  filterPipe = null;
}

(function setupFilterBar() {
  const bar = document.getElementById('filterBar');
  const btn = document.getElementById('filterBtn');
  if (!bar || !btn) return;
  CAM_FILTERS.forEach(([key, label]) => {
    const b = el('button', 'filter-chip' + (key === camFilter ? ' on' : ''), label);
    b.type = 'button';
    b.dataset.key = key;
    b.addEventListener('click', () => {
      camFilter = key;
      [...bar.children].forEach(c => c.classList.toggle('on', c.dataset.key === key));
    });
    bar.appendChild(b);
  });
  btn.addEventListener('click', () => { bar.hidden = !bar.hidden; });
})();

/* ---------------- admin office ---------------- */
function openOffice() {
  const m = document.getElementById('officeModal');
  if (!m) return;
  m.hidden = false;
  send({ t: 'adminOffice' });
}

(function setupOffice() {
  const btn = document.getElementById('officeBtn');
  if (btn) btn.addEventListener('click', openOffice);
  const rf = document.getElementById('officeRefresh');
  if (rf) rf.addEventListener('click', () => send({ t: 'adminOffice' }));
})();

function renderOffice(d) {
  const grid = document.getElementById('officeStats');
  const roomsBox = document.getElementById('officeRooms');
  const note = document.getElementById('officeNote');
  if (!grid || !d) return;
  if (note) note.textContent = 'Updated ' + new Date(d.at || Date.now()).toLocaleTimeString();

  const stats = [
    ['Players', fmt(d.users)],
    ['Online now', fmt(d.online)],
    ['Live rooms', fmt((d.rooms || []).length)],
    ['Coins in play', fmt(d.coins)],
    ['Diamonds', fmt(d.diamonds)],
    ['Top-ups waiting', fmt(d.pendingTopups)],
    ['Withdrawals waiting', fmt(d.pendingWithdrawals)],
    ['Support tickets', fmt(d.tickets)]
  ];
  grid.replaceChildren();
  stats.forEach(([k, v]) => {
    const c = el('div', 'office-stat');
    c.appendChild(el('b', '', v));
    c.appendChild(el('span', '', k));
    grid.appendChild(c);
  });

  if (!roomsBox) return;
  roomsBox.replaceChildren();
  const rooms = d.rooms || [];
  if (!rooms.length) {
    roomsBox.appendChild(el('p', 'hint', 'No rooms open right now.'));
    return;
  }
  rooms.forEach(r => {
    const row = el('div', 'office-room');
    const info = el('div', 'office-room-main');
    info.appendChild(el('b', '', r.code));
    info.appendChild(el('span', 'friend-sub', `${r.players.join(', ') || 'empty'} · ${r.started ? 'playing' : 'lobby'} · online ${r.online}${r.video ? ' · 🎥 ' + r.video : ''}`));
    row.appendChild(info);
    const close = el('button', 'linkbtn friend-rm', 'Close');
    close.type = 'button';
    close.addEventListener('click', () => send({ t: 'adminCloseRoom', code: r.code }));
    row.appendChild(close);
    roomsBox.appendChild(row);
  });
}

/* ---------------- promo codes + owner messages ---------------- */
(function setupPromo() {
  const openBtn = document.getElementById('promoBtn');
  const redeem = document.getElementById('promoRedeem');
  const input = document.getElementById('promoInput');
  const status = document.getElementById('promoStatus');
  if (openBtn) openBtn.addEventListener('click', () => {
    const m = document.getElementById('promoModal');
    if (!m) return;
    m.hidden = false;
    if (status) status.textContent = '';
  });
  if (redeem && input) {
    redeem.addEventListener('click', () => {
      const code = input.value.trim();
      if (!code) return;
      send({ t: 'promo.redeem', code });
    });
    input.addEventListener('keydown', (e) => { if (e.key === 'Enter') redeem.click(); });
  }
})();

function renderPromoAdmin(list) {
  const box = document.getElementById('promoAdminList');
  if (!box) return;
  box.replaceChildren();
  (list || []).forEach(p => {
    const row = el('div', 'office-room');
    const info = el('div', 'office-room-main');
    info.appendChild(el('b', '', p.code));
    info.appendChild(el('span', 'friend-sub', `${fmt(p.coins)} coins · used ${p.uses}/${p.maxUses}`));
    row.appendChild(info);
    box.appendChild(row);
  });
  if (!(list || []).length) box.appendChild(el('p', 'hint', 'No promo codes yet.'));
}

(function setupOwnerTools() {
  const add = document.getElementById('promoAdminAdd');
  if (add) add.addEventListener('click', () => {
    send({
      t: 'adminPromoCreate',
      code: document.getElementById('promoAdminCode').value.trim(),
      coins: document.getElementById('promoAdminCoins').value,
      maxUses: document.getElementById('promoAdminUses').value
    });
    document.getElementById('promoAdminCoins').value = '';
    document.getElementById('promoAdminUses').value = '';
    document.getElementById('promoAdminCode').value = '';
  });
  const msg = document.getElementById('msgSend');
  if (msg) msg.addEventListener('click', () => {
    const u = document.getElementById('msgUser').value.trim();
    const t = document.getElementById('msgText').value.trim();
    if (!u || !t) return;
    send({ t: 'adminMessage', username: u, text: t });
    document.getElementById('msgText').value = '';
  });
})();

/* ---------------- dice shop ---------------- */
function openShop() {
  const m = document.getElementById('shopModal');
  if (!m) return;
  m.hidden = false;
  send({ t: 'shop.list' });
}

(function setupShop() {
  const b = document.getElementById('shopBtn');
  if (b) b.addEventListener('click', openShop);
})();

function renderShop(msg) {
  const grid = document.getElementById('shopGrid');
  const note = document.getElementById('shopNote');
  if (!grid) return;
  const owned = msg.owned || ['classic'];
  const current = msg.dice || 'classic';
  grid.replaceChildren();
  (msg.skins || []).forEach(s => {
    const card = el('button', 'shop-card' + (s.id === current ? ' on' : ''));
    card.type = 'button';
    const dice = el('div', 'shop-dice ' + s.id);
    card.appendChild(dice);
    card.appendChild(el('b', '', s.name));
    card.appendChild(el('span', 'price', owned.includes(s.id)
      ? (s.id === current ? 'in use' : 'owned — tap to use')
      : fmt(s.price) + ' coins'));
    card.addEventListener('click', () => {
      send({ t: owned.includes(s.id) ? 'shop.equip' : 'shop.buy', id: s.id });
    });
    grid.appendChild(card);
  });
  if (note) note.textContent = msg.note || '';
}

function applyDiceSkin() {
  const btn = document.getElementById('diceBtn');
  if (btn && me) btn.dataset.skin = me.dice || 'classic';
}

/* ---------------- sign in / create account ---------------- */
let authMode = 'signin';
(function setupAuthTabs() {
  const t1 = document.getElementById('tabSignin');
  const t2 = document.getElementById('tabSignup');
  const hint = document.getElementById('loginHint');
  const play = document.getElementById('playBtn');
  const idLabel = document.getElementById('idLabel');
  const firstInput = document.getElementById('userInput');
  if (!t1 || !t2) return;

  const paint = () => {
    const signup = authMode === 'signup';
    t1.classList.toggle('on', !signup);
    t2.classList.toggle('on', signup);
    document.querySelectorAll('.signup-only').forEach(n => { n.hidden = !signup; });
    if (idLabel) idLabel.textContent = signup ? 'Your name (login name)' : 'Email or username';
    if (play) play.textContent = signup ? 'Create account' : 'Play';
    if (hint) hint.textContent = signup
      ? 'Email is kept on your account; coins, gifts and friends stay yours.'
      : 'Sign in with your email or username.';
    if (firstInput) firstInput.placeholder = signup ? 'e.g. rehan' : 'you@gmail.com or your name';
  };
  t1.addEventListener('click', () => { authMode = 'signin'; paint(); });
  t2.addEventListener('click', () => { authMode = 'signup'; paint(); });
  paint();
})();
