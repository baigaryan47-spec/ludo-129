'use strict';
/*
 * Ludo — real-time 4-player board game server.
 * Accounts (username + password), persistent coins, one authoritative game
 * state per room over WebSocket.
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const QRCode = require('qrcode');
const nodemailer = require('nodemailer');

const PORT = process.env.PORT ? Number(process.env.PORT) : 4173;
const DATA_DIR = path.join(__dirname, 'data');
const USERS_FILE = path.join(DATA_DIR, 'users.json');

/* ------------------------------------------------------------------ */
/* Board geometry: 15x15 grid, row/col 0-indexed                       */
/* ------------------------------------------------------------------ */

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
if (RING.length !== 52) throw new Error('ring must be 52 cells');

const START = [0, 13, 26, 39];
const SAFE = new Set([0, 13, 26, 39, 8, 21, 34, 47]);
const HOME_COL = [
  [[7, 1], [7, 2], [7, 3], [7, 4], [7, 5]],
  [[1, 7], [2, 7], [3, 7], [4, 7], [5, 7]],
  [[7, 13], [7, 12], [7, 11], [7, 10], [7, 9]],
  [[13, 7], [12, 7], [11, 7], [10, 7], [9, 7]]
];
const COLORS = ['red', 'green', 'yellow', 'blue'];
const HOME_STEP = 56;
const TURN_MS = 25000;

const DAILY_REWARDS = [
  { coins: 400, diamonds: 0 },
  { coins: 500, diamonds: 0 },
  { coins: 900, diamonds: 50 },
  { coins: 700, diamonds: 0 },
  { coins: 800, diamonds: 0 },
  { coins: 1200, diamonds: 0 },
  { coins: 2400, diamonds: 100 }
];

const GIFT_CATALOG = [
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
const GIFT_BY_ID = Object.fromEntries(GIFT_CATALOG.map(g => [g.id, g]));

const FREE_COINS = 300;
const FREE_COINS_MS = 4 * 3600 * 1000;

const PACKAGES = [
  { id: 'p1', coins: 100, bonus: 0, price: 50 },
  { id: 'p2', coins: 200, bonus: 20, price: 100 },
  { id: 'p3', coins: 500, bonus: 75, price: 250 },
  { id: 'p4', coins: 1000, bonus: 200, price: 500 },
  { id: 'p5', coins: 2000, bonus: 500, price: 1000 }
];
const GIFT_EARN_PCT = Number(process.env.GIFT_EARN_PCT || 60);
const PAY_NUMBERS = (process.env.PAY_NUMBERS || '0344 6254 129 (JazzCash & Easypaisa)')
  .split(',').map(x => x.trim()).filter(Boolean);
const PAY_NUMBER = PAY_NUMBERS[0];

const COIN_WIN = 50;
const COIN_HOME = 10;
const COIN_CAPTURE = 5;

const ringIndex = (seat, s) => (START[seat] + s) % 52;
const cellKey = ([r, c]) => r + ':' + c;

/* ------------------------------------------------------------------ */
/* Accounts                                                            */
/* ------------------------------------------------------------------ */

fs.mkdirSync(DATA_DIR, { recursive: true });

let users = {};
try { users = JSON.parse(fs.readFileSync(USERS_FILE, 'utf8')); } catch { users = {}; }

const PLATFORM_FILE = path.join(DATA_DIR, 'platform.json');
let platform = { earnings: 0, paid: 0 };
try { platform = JSON.parse(fs.readFileSync(PLATFORM_FILE, 'utf8')); } catch {}
function savePlatform() {
  try { fs.writeFileSync(PLATFORM_FILE, JSON.stringify(platform)); } catch {}
}

const WITHDRAW_FILE = path.join(DATA_DIR, 'withdrawals.json');
let withdrawals = [];
try { withdrawals = JSON.parse(fs.readFileSync(WITHDRAW_FILE, 'utf8')); } catch { withdrawals = []; }
function saveWithdrawals() {
  try { fs.writeFileSync(WITHDRAW_FILE, JSON.stringify(withdrawals.slice(-500))); } catch (e) { console.error('wd save', e.message); }
}

const PROMOS_FILE = path.join(DATA_DIR, 'promos.json');
const TOPUPS_FILE = path.join(DATA_DIR, 'topups.json');
let topups = [];
try { topups = JSON.parse(fs.readFileSync(TOPUPS_FILE, 'utf8')); } catch { topups = []; }

let promos = [];
try { promos = JSON.parse(fs.readFileSync(PROMOS_FILE, 'utf8')); } catch { promos = []; }
const savePromos = () => { try { fs.writeFileSync(PROMOS_FILE, JSON.stringify(promos, null, 1)); } catch {} };
function saveTopups() {
  try { fs.writeFileSync(TOPUPS_FILE, JSON.stringify(topups.slice(-500))); } catch (e) { console.error('topups save', e.message); }
}

const GROUPS_FILE = path.join(DATA_DIR, 'groups.json');
let groups = {};
try { groups = JSON.parse(fs.readFileSync(GROUPS_FILE, 'utf8')); } catch { groups = {}; }
let groupSaveTimer = null;
function saveGroups() {
  clearTimeout(groupSaveTimer);
  groupSaveTimer = setTimeout(() => {
    try { fs.writeFileSync(GROUPS_FILE, JSON.stringify(groups)); } catch (e) { console.error('groups save', e.message); }
  }, 600);
}

function makeGroupCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do { code = Array.from({ length: 6 }, () => alphabet[crypto.randomInt(alphabet.length)]).join(''); }
  while (groups[code]);
  return code;
}

const groupSummary = (g, me) => ({
  code: g.code,
  name: g.name,
  count: g.members.length,
  owner: g.owner === me,
  last: g.messages.length ? g.messages[g.messages.length - 1].text.slice(0, 60) : ''
});

function groupDetail(g, me) {
  return {
    code: g.code,
    name: g.name,
    owner: g.owner === me,
    ownerName: (users[g.owner] && users[g.owner].name) || g.owner,
    members: g.members.map(k => ({ name: (users[k] && users[k].name) || k, online: [...sockets.values()].some(m => m.user === k && m.connected !== false) })),
    messages: g.messages.slice(-100).map(m => ({ name: m.name, text: m.text, at: m.at, mine: m.user === me }))
  };
}

function groupBroadcast(g, onlyOpen) {
  for (const [sock, m] of sockets) {
    if (!m.user || !g.members.includes(m.user) || sock.readyState !== 1) continue;
    if (onlyOpen && m.group !== g.code) continue;
    sock.send(JSON.stringify({ t: 'group', group: groupDetail(g, m.user) }));
  }
}

let tickets = [];
try { tickets = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'tickets.json'), 'utf8')); } catch { tickets = []; }

let saveTimer = null;
function saveUsers() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(() => {
    try { fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 1)); }
    catch (e) { console.error('could not save users', e.message); }
  }, 400);
}

const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');

/* one-time codes: email addresses are verified and passwords reset with them */
const SMTP_PORT = Number(process.env.SMTP_PORT || 465);
const OTP_DEV = process.env.OTP_DEV === '1';
const OTP_TTL = 5 * 60 * 1000;
const otps = new Map();          // key -> { hash, exp, tries, purpose }
const pendingEmail = new Map();  // username -> email awaiting verification

let mailer = null;
if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
  mailer = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: SMTP_PORT,
    secure: SMTP_PORT === 465,
    auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS }
  });
}

const emailOk = e => /^[^@\s]+@[^@\s]+\.[a-z]{2,}$/i.test(String(e || '').trim());
const maskEmail = e => String(e || '').replace(/^(.).*(@.*)$/, '$1•••$2');

function makeOtp(key, purpose) {
  const code = String(crypto.randomInt(100000, 1000000));
  otps.set(key, { hash: hashPw(code, key), exp: Date.now() + OTP_TTL, tries: 0, purpose });
  return code;
}

async function deliverCode(to, code, purpose) {
  const subject = purpose === 'reset' ? 'Reset your Ludo password' : 'Verify your Ludo email';
  const body = `Your Ludo code is ${code}. It expires in 5 minutes. If you did not ask for it, ignore this email.`;
  if (mailer) {
    await mailer.sendMail({ from: process.env.SMTP_FROM || process.env.SMTP_USER, to, subject, text: body });
    return true;
  }
  if (OTP_DEV) {
    console.log('[OTP-DEV]', to, code);
    return true;
  }
  return false;
}

function checkCode(key, code) {
  const rec = otps.get(key);
  if (!rec) return 'expired';
  if (Date.now() > rec.exp) { otps.delete(key); return 'expired'; }
  if (rec.tries >= 5) { otps.delete(key); return 'too-many'; }
  rec.tries += 1;
  if (hashPw(String(code || '').trim(), key) !== rec.hash) return 'wrong';
  otps.delete(key);
  return 'ok';
}
const sessions = new Map();   // sessionId -> username key

// accounts that get the owner/VIP treatment (first login seeds 1,000,000 coins)
const OWNERS = ['rehan', 'mirza', 'mirzairehan', 'admin'];
const START_COINS = 500;
const START_DIAMONDS = 20;
const VIP_COINS = 1000000;
const VIP_DIAMONDS = 5000;

const today = () => new Date().toISOString().slice(0, 10);
const dayDiff = (a, b) => Math.round((new Date(b) - new Date(a)) / 86400000);

function createUser(displayName, key) {
  const isOwner = OWNERS.includes(key);
  return {
    name: displayName,
    salt: null,
    hash: null,
    coins: isOwner ? VIP_COINS : START_COINS,
    diamonds: isOwner ? VIP_DIAMONDS : START_DIAMONDS,
    vip: isOwner,
    vipLevel: isOwner ? 10 : 0,
    warnings: 0,
    blockedUntil: 0,
    gifts: {},
    giftsSent: 0,
    earnings: 0,
    withdrawn: 0,
    avatar: null,
    dice: 'classic',
    owned: ['classic'],
    friends: [],
    friendReqs: [],
    email: null,
    emailVerified: false,
    freeClaimAt: 0,
    streak: 0,
    lastClaim: null,
    wins: 0,
    games: 0,
    created: new Date().toISOString()
  };
}

const DICE_SKINS = [
  { id: 'classic', name: 'Classic white', price: 0 },
  { id: 'gold', name: 'Golden', price: 2000 },
  { id: 'neon', name: 'Neon green', price: 5000 },
  { id: 'royal', name: 'Royal red', price: 9000 },
  { id: 'ice', name: 'Ice blue', price: 15000 },
  { id: 'rainbow', name: 'Rainbow', price: 25000 }
];

const PRESET_AVATARS = ['star','crown','lion','tiger','rocket','fire','rose','panda','unicorn','diamond','dice','ghost'];

function onlineSet() {
  const set = new Set();
  for (const [, meta] of sockets) if (meta.user) set.add(meta.user);
  return set;
}

function friendPayload(key) {
  const u = users[key];
  if (!u) return { friends: [], requests: [] };
  const online = onlineSet();
  const friends = (u.friends || []).filter(k => users[k]).map(k => ({
    name: users[k].name,
    avatar: users[k].avatar || null,
    online: online.has(k),
    vip: !!users[k].vip,
    wins: users[k].wins || 0
  }));
  const requests = (u.friendReqs || []).filter(k => users[k]).map(k => ({
    name: users[k].name,
    avatar: users[k].avatar || null,
    online: online.has(k)
  }));
  return { friends, requests };
}

function pushFriendsTo(key) {
  const payload = { t: 'friends', friends: friendPayload(key) };
  for (const [ws, meta] of sockets) {
    if (meta.user === key && ws.readyState === 1) ws.send(JSON.stringify(payload));
  }
}

function publicUser(key) {
  const u0 = users[key];
  if (!u0) return null;
  const u = users[key];
  if (!u) return null;
  return {
    username: u.name,
    avatar: u.avatar || null,
    dice: u.dice || 'classic',
    owned: u.owned || ['classic'],
    admin: OWNERS.includes(key),
    coins: u.coins || 0,
    diamonds: u.diamonds || 0,
    vip: !!u.vip,
    vipLevel: u.vipLevel || 0,
    warnings: u.warnings || 0,
    blocked: Date.now() < (u.blockedUntil || 0),
    blockedUntil: u.blockedUntil || 0,
    streak: u.streak || 0,
    claimedToday: u.lastClaim === today(),
    gifts: u.gifts || {},
    giftsTotal: Object.values(u.gifts || {}).reduce((a, b) => a + b, 0),
    giftsSent: u.giftsSent || 0,
    earnings: u.earnings || 0,
    withdrawn: u.withdrawn || 0,
    email: u.email || null,
    emailVerified: !!u.emailVerified,
    freeReadyIn: Math.max(0, (u.freeClaimAt || 0) + FREE_COINS_MS - Date.now()),
    freeAmount: FREE_COINS,
    wins: u.wins || 0,
    games: u.games || 0
  };
}

function pushAll(room) {
  for (const p of joined(room)) pushProfile(p.user);
}

function pushProfile(key) {
  const payload = { t: 'profile', user: publicUser(key) };
  for (const [ws, meta] of sockets) {
    if (meta.user === key && ws.readyState === 1) ws.send(JSON.stringify(payload));
  }
}

const BAD_WORDS = [
  'fuck', 'fucking', 'shit', 'bitch', 'bastard', 'asshole', 'dick', 'pussy', 'whore',
  'chutiya', 'chutya', 'gandu', 'gaandu', 'madarchod', 'madarchood', 'bhenchod', 'behenchod',
  'bhenchood', 'harami', 'haramkhor', 'kamina', 'kamine', 'randi', 'rundi', 'lund', 'lauda',
  'bhosdi', 'bhosdike', 'kanjar', 'kuttay', 'kutta', 'saala', 'sala', 'chodu', 'chod'
];

function hasBadWords(text) {
  const t = ' ' + text.toLowerCase().replace(/[^a-z\u0600-\u06ff ]+/g, ' ') + ' ';
  return BAD_WORDS.some(w => t.includes(' ' + w + ' '));
}

function addCoins(key, n) {
  const u = users[key];
  if (!u) return;
  u.coins = Math.max(0, (u.coins || 0) + n);
  saveUsers();
  pushProfile(key);
}

/* ------------------------------------------------------------------ */
/* Rooms                                                               */
/* ------------------------------------------------------------------ */

const rooms = new Map();

function newRoom(code, stake) {
  return {
    code,
    stake: stake || 0,
    pot: 0,
    hostSeat: null,
    players: [null, null, null, null],
    started: false,
    phase: 'lobby',        // lobby | rolling | moving | finished
    turnSeat: null,
    dice: null,
    moves: [],
    winner: null,
    sixes: 0,
    log: [],
    chat: [],
    videoSeats: [],
    deadline: null,
    timer: null,
    idle: 0
  };
}

function makeCode() {
  const alphabet = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code;
  do {
    code = Array.from({ length: 5 }, () => alphabet[crypto.randomInt(alphabet.length)]).join('');
  } while (rooms.has(code));
  return code;
}

const joined = room => room.players.filter(Boolean);
const currentPlayer = room => (room.turnSeat == null ? null : room.players[room.turnSeat]);

function clearTimer(room) {
  if (room.timer) { clearTimeout(room.timer); room.timer = null; }
}

function pushLog(room, text) {
  room.log.push(text);
  if (room.log.length > 40) room.log.shift();
}

/* ------------------------------------------------------------------ */
/* Rules                                                               */
/* ------------------------------------------------------------------ */

function legalMoves(p, dice) {
  const out = [];
  for (let i = 0; i < 4; i++) {
    const s = p.s[i];
    if (s === HOME_STEP) continue;
    if (s === -1) {
      if (dice === 6) out.push({ i, from: -1, to: 0 });
      continue;
    }
    const to = s + dice;
    if (to <= HOME_STEP) out.push({ i, from: s, to });
  }
  return out;
}

function captureAt(room, seat, step) {
  if (step > 50) return [];
  const idx = ringIndex(seat, step);
  if (SAFE.has(idx)) return [];
  const key = cellKey(RING[idx]);
  const hits = [];
  for (const other of joined(room)) {
    if (other.seat === seat) continue;
    for (let i = 0; i < 4; i++) {
      const s = other.s[i];
      if (s < 0 || s > 50) continue;
      if (cellKey(RING[ringIndex(other.seat, s)]) === key) hits.push({ other, i });
    }
  }
  return hits;
}

const allHome = p => p.s.every(s => s === HOME_STEP);

function beginTurn(room, seat) {
  clearTimer(room);
  room.turnSeat = seat;
  room.dice = null;
  room.moves = [];
  room.sixes = 0;
  room.phase = 'rolling';
  room.deadline = Date.now() + TURN_MS;
  room.timer = setTimeout(() => doRoll(room), TURN_MS + 150);
  broadcast(room);
}

function nextTurn(room) {
  const alive = joined(room).map(p => p.seat).sort((a, b) => a - b);
  if (!alive.length) { clearTimer(room); return; }
  const i = alive.indexOf(room.turnSeat);
  beginTurn(room, alive[(i + 1) % alive.length]);
}

function doRoll(room) {
  if (room.phase !== 'rolling') return;
  clearTimer(room);
  const p = currentPlayer(room);
  if (!p) return;
  const d = crypto.randomInt(1, 7);
  room.dice = d;
  if (d === 6) room.sixes++; else room.sixes = 0;

  if (room.sixes >= 3) {
    pushLog(room, `${p.name} rolled three sixes — turn passes`);
    room.sixes = 0;
    nextTurn(room);
    return;
  }

  const moves = legalMoves(p, d);
  if (!moves.length) {
    pushLog(room, `${p.name} rolled ${d} — no move possible`);
    room.phase = 'moving';
    room.moves = [];
    room.deadline = null;
    broadcast(room);
    setTimeout(() => { if (room.phase === 'moving') nextTurn(room); }, 1100);
    return;
  }

  room.phase = 'moving';
  room.moves = moves;
  room.deadline = Date.now() + TURN_MS;
  broadcast(room);

  if (moves.length === 1) {
    room.timer = setTimeout(() => applyMove(room, p.seat, moves[0].i), 850);
  } else {
    room.timer = setTimeout(() => {
      if (room.phase === 'moving') applyMove(room, p.seat, room.moves[0].i);
    }, TURN_MS + 150);
  }
}

function applyMove(room, seat, tokenIndex) {
  if (room.phase !== 'moving') return;
  const p = room.players[seat];
  if (!p || room.turnSeat !== seat) return;
  const mv = (room.moves || []).find(m => m.i === tokenIndex);
  if (!mv) return;

  clearTimer(room);
  const dice = room.dice;
  p.s[tokenIndex] = mv.to;
  let extra = dice === 6;

  if (mv.to === HOME_STEP) {
    addCoins(p.user, COIN_HOME);
    extra = true;
    pushLog(room, `${p.name} brought a token home (+${COIN_HOME} coins)`);
  }

  const hits = captureAt(room, seat, mv.to);
  if (hits.length) {
    for (const h of hits) {
      h.other.s[h.i] = -1;
      addCoins(p.user, COIN_CAPTURE);
    }
    const names = [...new Set(hits.map(h => h.other.name))].join(', ');
    pushLog(room, `${p.name} knocked ${names} back home (+${COIN_CAPTURE} coins)`);
    extra = true;
  }

  if (allHome(p)) {
    room.phase = 'finished';
    room.winner = seat;
    room.deadline = null;
    clearTimer(room);
    addCoins(p.user, COIN_WIN);
    let potWon = 0;
    if (room.stake > 0 && room.pot > 0) {
      potWon = Math.floor(room.pot * 0.9);
      if (users[p.user]) users[p.user].coins = (users[p.user].coins || 0) + potWon;
      room.pot = 0;
      pushProfile(p.user);
    }
    if (users[p.user]) { users[p.user].wins = (users[p.user].wins || 0) + 1; saveUsers(); }
    for (const q of joined(room)) if (users[q.user]) users[q.user].games = (users[q.user].games || 0) + 1;
    saveUsers();
    pushLog(room, potWon ? `${p.name} wins the table and takes ${potWon} coins!` : `${p.name} wins! (+${COIN_WIN} coins)`);
    broadcast(room);
    return;
  }

  if (extra) {
    room.phase = 'rolling';
    room.dice = null;
    room.moves = [];
    room.deadline = Date.now() + TURN_MS;
    room.timer = setTimeout(() => doRoll(room), TURN_MS + 150);
    broadcast(room);
  } else {
    nextTurn(room);
  }
}

/* ------------------------------------------------------------------ */
/* Broadcasting                                                        */
/* ------------------------------------------------------------------ */

const sockets = new Map(); // ws -> { user, roomCode, seat }

function publicRoom(room, you) {
  return {
    code: room.code,
    stake: room.stake || 0,
    pot: room.pot || 0,
    hostSeat: room.hostSeat,
    started: room.started,
    phase: room.phase,
    turnSeat: room.turnSeat,
    dice: room.dice,
    winner: room.winner,
    deadline: room.deadline,
    you,
    players: room.players.map(p => p && {
      seat: p.seat,
      name: p.name,
      avatar: users[p.user] ? (users[p.user].avatar || null) : null,
      coins: users[p.user] ? users[p.user].coins : p.coins || 0,
      connected: p.connected,
      tokens: p.s.slice()
    }),
    log: room.log.slice(-6),
    chat: room.chat.slice(-60),
    videoSeats: room.videoSeats.slice(),
    moves: room.phase === 'moving' ? room.moves : []
  };
}

function send(ws, obj) {
  if (ws.readyState === 1) ws.send(JSON.stringify(obj));
}

function broadcast(room) {
  for (const [ws, meta] of sockets) {
    if (meta.roomCode !== room.code || ws.readyState !== 1) continue;
    ws.send(JSON.stringify({ t: 'state', room: publicRoom(room, meta.seat) }));
  }
}

/* ------------------------------------------------------------------ */
/* WebSocket protocol                                                  */
/* ------------------------------------------------------------------ */

const wss = new WebSocketServer({ noServer: true });

wss.on('connection', ws => {
  sockets.set(ws, { user: null, roomCode: null, seat: null });

  ws.on('message', raw => {
    let msg;
    try { msg = JSON.parse(raw.toString()); } catch { return; }
    if (!msg || typeof msg.t !== 'string') return;
    const meta = sockets.get(ws);
    Promise.resolve(handle(ws, meta, msg)).catch(err => {
      console.error('handler error', err);
      send(ws, { t: 'error', message: 'Something went wrong — try again' });
    });
  });

  ws.on('close', () => {
    const meta = sockets.get(ws);
    sockets.delete(ws);
    if (!meta || !meta.roomCode) return;
    const room = rooms.get(meta.roomCode);
    if (!room) return;
    const p = room.players[meta.seat];
    if (p) {
      p.connected = false;
      room.videoSeats = room.videoSeats.filter(x => x !== p.seat);
    }
    broadcast(room);
  });
});

function authed(ws, meta) {
  if (meta.user && users[meta.user]) return true;
  send(ws, { t: 'error', message: 'Please log in again', code: 'auth' });
  return false;
}

async function handle(ws, meta, msg) {
  /* ---- account ---- */
  if (msg.t === 'login' || msg.t === 'register') {
    let rawName = String(msg.username || '').trim();
    const emailIn = String(msg.email || '').trim().toLowerCase();
    const pw = String(msg.password || '');

    // sign in with an email address (or create an account with one)
    if (!rawName && emailIn) {
      if (!emailOk(emailIn)) return send(ws, { t: 'authfail', message: 'That does not look like an email address' });
      const found = Object.keys(users).find(k => (users[k].email || '') === emailIn);
      if (found) rawName = users[found].name || found;
      else if (msg.t === 'login') return send(ws, { t: 'authfail', message: 'No account uses this email — create one below' });
    }

    if (!/^[A-Za-z0-9_]{3,16}$/.test(rawName)) {
      return send(ws, { t: 'authfail', message: 'Username: 3–16 letters, numbers or _' });
    }
    if (pw.length < 4 || pw.length > 40) {
      return send(ws, { t: 'authfail', message: 'Password must be at least 4 characters' });
    }
    const key = rawName.toLowerCase();
    let user = users[key];

    if (!user) {
      const salt = crypto.randomBytes(16).toString('hex');
      users[key] = createUser(rawName, key);
      users[key].salt = salt;
      users[key].hash = hashPw(pw, salt);
      if (emailIn) users[key].email = emailIn;
      saveUsers();
      user = users[key];
    } else if (!user.hash) {
      user.salt = crypto.randomBytes(16).toString('hex');
      user.hash = hashPw(pw, user.salt);
      user.name = user.name || rawName;
      saveUsers();
    } else {
      const test = hashPw(pw, user.salt);
      if (test !== user.hash) return send(ws, { t: 'authfail', message: 'Wrong password for this username' });
    }

    meta.user = key;
    const sid = crypto.randomUUID();
    sessions.set(sid, key);
    send(ws, { t: 'auth', session: sid, user: publicUser(key) });
    return;
  }

  if (msg.t === 'resume') {
    const key = sessions.get(String(msg.session || ''));
    if (!key || !users[key]) return send(ws, { t: 'authfail', message: 'Session expired — log in again' });
    meta.user = key;
    send(ws, { t: 'auth', session: msg.session, user: publicUser(key) });
    if (msg.room) joinRoom(ws, meta, String(msg.room).toUpperCase().trim());
    return;
  }

  if (msg.t === 'logout') {
    meta.user = null;
    return;
  }

  if (msg.t === 'setemail') {
    if (!authed(ws, meta)) return;
    const email = String(msg.email || '').trim().toLowerCase();
    if (!emailOk(email)) return send(ws, { t: 'error', message: 'That does not look like an email address' });
    const code = makeOtp('email:' + meta.user, 'verify');
    const sent = await deliverCode(email, code, 'verify');
    if (!sent) return send(ws, { t: 'otpFail', message: 'Email sending is not set up on this server yet' });
    pendingEmail.set(meta.user, email);
    return send(ws, { t: 'otpSent', purpose: 'verify', hint: maskEmail(email) });
  }

  if (msg.t === 'verifyOtp') {
    if (!authed(ws, meta)) return;
    const state = checkCode('email:' + meta.user, msg.code);
    if (state !== 'ok') {
      const why = state === 'wrong' ? 'That code is not right' : state === 'too-many' ? 'Too many tries — ask for a new code' : 'The code expired — ask for a new one';
      return send(ws, { t: 'otpFail', message: why });
    }
    const email = pendingEmail.get(meta.user);
    if (!email) return send(ws, { t: 'otpFail', message: 'Ask for a code first' });
    users[meta.user].email = email;
    users[meta.user].emailVerified = true;
    pendingEmail.delete(meta.user);
    saveUsers();
    pushProfile(meta.user);
    return send(ws, { t: 'otpOk', purpose: 'verify' });
  }

  if (msg.t === 'forgot') {
    const key = String(msg.username || '').trim().toLowerCase();
    const u = users[key];
    if (!u || !u.emailVerified || !u.email) {
      return send(ws, { t: 'otpFail', message: 'This username has no verified email — ask support from Help line' });
    }
    const code = makeOtp('reset:' + key, 'reset');
    const sent = await deliverCode(u.email, code, 'reset');
    if (!sent) return send(ws, { t: 'otpFail', message: 'Email sending is not set up on this server yet' });
    return send(ws, { t: 'otpSent', purpose: 'reset', hint: maskEmail(u.email) });
  }

  if (msg.t === 'resetPassword') {
    const key = String(msg.username || '').trim().toLowerCase();
    const u = users[key];
    if (!u || !u.emailVerified) return send(ws, { t: 'otpFail', message: 'No verified email on that account' });
    const state = checkCode('reset:' + key, msg.code);
    if (state !== 'ok') {
      const why = state === 'wrong' ? 'That code is not right' : state === 'too-many' ? 'Too many tries — ask for a new code' : 'The code expired — ask for a new one';
      return send(ws, { t: 'otpFail', message: why });
    }
    const pw = String(msg.password || '');
    if (pw.length < 4 || pw.length > 40) return send(ws, { t: 'otpFail', message: 'Password must be at least 4 characters' });
    u.salt = crypto.randomBytes(16).toString('hex');
    u.hash = hashPw(pw, u.salt);
    saveUsers();
    return send(ws, { t: 'otpOk', purpose: 'reset' });
  }

  if (msg.t === 'me') {
    if (!meta.user) return;
    return send(ws, { t: 'profile', user: publicUser(meta.user) });
  }

  if (msg.t === 'daily') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    if (u.lastClaim === today()) return send(ws, { t: 'error', message: 'Already claimed today — come back tomorrow' });
    const yesterday = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
    u.streak = u.lastClaim === yesterday ? Math.min(7, (u.streak || 0) + 1) : 1;
    const reward = DAILY_REWARDS[u.streak - 1] || DAILY_REWARDS[0];
    u.coins = (u.coins || 0) + reward.coins;
    u.diamonds = (u.diamonds || 0) + (reward.diamonds || 0);
    if (u.streak === 7) u.diamonds += 200;
    u.lastClaim = today();
    saveUsers();
    send(ws, { t: 'dailyClaimed', day: u.streak, coins: reward.coins, diamonds: reward.diamonds + (u.streak === 7 ? 200 : 0) });
    pushProfile(meta.user);
    return;
  }

  if (msg.t === 'support') {
    if (!authed(ws, meta)) return;
    const text = String(msg.text || '').slice(0, 600).trim();
    if (!text) return;
    const ticket = {
      id: 'T' + Date.now().toString(36).toUpperCase(),
      user: users[meta.user] ? users[meta.user].name : 'unknown',
      text,
      at: new Date().toISOString()
    };
    tickets.push(ticket);
    if (tickets.length > 500) tickets.shift();
    try { fs.writeFileSync(path.join(DATA_DIR, 'tickets.json'), JSON.stringify(tickets, null, 1)); } catch {}
    send(ws, { t: 'supportSent', id: ticket.id });
    return;
  }

  if (msg.t === 'freecoins') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const left = (u.freeClaimAt || 0) + FREE_COINS_MS - Date.now();
    if (left > 0) return send(ws, { t: 'error', message: 'Free coins are still on cooldown' });
    u.freeClaimAt = Date.now();
    u.coins = (u.coins || 0) + FREE_COINS;
    saveUsers();
    send(ws, { t: 'freeCoins', coins: FREE_COINS });
    pushProfile(meta.user);
    return;
  }

  /* ---- profile picture + friends ---- */
  if (msg.t === 'avatar.set') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    let avatar = msg.avatar == null ? null : String(msg.avatar);
    if (avatar) {
      const isPhoto = /^data:image\/(png|jpeg|jpg|webp);base64,[A-Za-z0-9+/=]+$/.test(avatar);
      const isPreset = /^[a-z0-9_-]{1,24}$/.test(avatar);
      if (!isPhoto && !isPreset) return send(ws, { t: 'error', message: 'That picture could not be used' });
      if (isPhoto && avatar.length > 220000) return send(ws, { t: 'error', message: 'Picture is too big — try a smaller one' });
      if (isPreset && !PRESET_AVATARS.includes(avatar)) return send(ws, { t: 'error', message: 'Unknown avatar' });
    }
    u.avatar = avatar;
    saveUsers();
    pushProfile(meta.user);
    for (const room of rooms.values()) {
      const p = joined(room).find(x => x.user === meta.user);
      if (p) broadcast(room);
    }
    return;
  }

  if (msg.t === 'friends.list') {
    if (!authed(ws, meta)) return;
    return send(ws, { t: 'friends', friends: friendPayload(meta.user) });
  }

  if (msg.t === 'friends.add') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const key = String(msg.username || '').trim().toLowerCase();
    if (!key) return send(ws, { t: 'friendsError', message: 'Write a username first' });
    if (key === meta.user) return send(ws, { t: 'friendsError', message: 'That is your own name' });
    if (!users[key]) return send(ws, { t: 'friendsError', message: 'No player with that username' });
    u.friends = u.friends || [];
    u.friendReqs = u.friendReqs || [];
    if (u.friends.includes(key)) return send(ws, { t: 'friendsError', message: 'Already in your friends' });
    const other = users[key];
    other.friendReqs = other.friendReqs || [];
    if (u.friendReqs.includes(key)) {
      // they had already asked us — accept instead
      u.friendReqs = u.friendReqs.filter(x => x !== key);
      u.friends.push(key);
      other.friends = other.friends || [];
      if (!other.friends.includes(meta.user)) other.friends.push(meta.user);
      saveUsers();
      send(ws, { t: 'friends', friends: friendPayload(meta.user), note: other.name + ' is now your friend' });
      pushFriendsTo(key);
      return;
    }
    if (!other.friendReqs.includes(meta.user)) other.friendReqs.push(meta.user);
    saveUsers();
    send(ws, { t: 'friends', friends: friendPayload(meta.user), note: 'Request sent to ' + other.name });
    pushFriendsTo(key);
    return;
  }

  if (msg.t === 'friends.accept') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const key = String(msg.username || '').trim().toLowerCase();
    u.friendReqs = (u.friendReqs || []).filter(x => x !== key);
    if (users[key]) {
      u.friends = u.friends || [];
      if (!u.friends.includes(key)) u.friends.push(key);
      const other = users[key];
      other.friends = other.friends || [];
      if (!other.friends.includes(meta.user)) other.friends.push(meta.user);
      saveUsers();
      pushFriendsTo(key);
    }
    send(ws, { t: 'friends', friends: friendPayload(meta.user) });
    return;
  }

  if (msg.t === 'friends.remove') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const key = String(msg.username || '').trim().toLowerCase();
    u.friends = (u.friends || []).filter(x => x !== key);
    u.friendReqs = (u.friendReqs || []).filter(x => x !== key);
    if (users[key]) {
      users[key].friends = (users[key].friends || []).filter(x => x !== meta.user);
      pushFriendsTo(key);
    }
    saveUsers();
    send(ws, { t: 'friends', friends: friendPayload(meta.user) });
    return;
  }

  /* ---- dice shop ---- */
  if (msg.t === 'shop.list') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    return send(ws, { t: 'shop', skins: DICE_SKINS, owned: u.owned || ['classic'], dice: u.dice || 'classic' });
  }

  if (msg.t === 'shop.buy' || msg.t === 'shop.equip') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const skin = DICE_SKINS.find(x => x.id === String(msg.id));
    if (!skin) return send(ws, { t: 'shopError', message: 'Unknown dice' });
    u.owned = u.owned || ['classic'];
    const has = u.owned.includes(skin.id);
    if (msg.t === 'shop.buy' && !has) {
      if ((u.coins || 0) < skin.price) return send(ws, { t: 'shopError', message: 'Not enough coins for this dice' });
      u.coins -= skin.price;
      u.owned.push(skin.id);
    }
    if (msg.t === 'shop.equip' && !has) return send(ws, { t: 'shopError', message: 'Buy this dice first' });
    u.dice = skin.id;
    saveUsers();
    pushProfile(meta.user);
    return send(ws, { t: 'shop', skins: DICE_SKINS, owned: u.owned, dice: u.dice, note: skin.name + ' equipped' });
  }

  /* ---- promo codes ---- */
  if (msg.t === 'promo.redeem') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const code = String(msg.code || '').trim().toUpperCase();
    if (!code) return send(ws, { t: 'promoError', message: 'Write a promo code' });
    const p = promos.find(x => x.code === code);
    if (!p) return send(ws, { t: 'promoError', message: 'That code is not valid' });
    if (p.uses >= p.maxUses) return send(ws, { t: 'promoError', message: 'That code has been used up' });
    u.promos = u.promos || [];
    if (u.promos.includes(code)) return send(ws, { t: 'promoError', message: 'You already used this code' });
    u.promos.push(code);
    p.uses += 1;
    u.coins = (u.coins || 0) + p.coins;
    saveUsers();
    savePromos();
    pushProfile(meta.user);
    return send(ws, { t: 'promoOk', coins: p.coins, message: 'Code accepted — ' + p.coins + ' coins added' });
  }

  if (msg.t === 'adminPromoCreate') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const code = String(msg.code || '').trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const coins = Math.max(1, Math.min(1000000, parseInt(msg.coins, 10) || 0));
    const maxUses = Math.max(1, Math.min(100000, parseInt(msg.maxUses, 10) || 1));
    if (code.length < 3) return send(ws, { t: 'adminOfficeNote', message: 'Code needs at least 3 letters' });
    if (promos.some(p => p.code === code)) return send(ws, { t: 'adminOfficeNote', message: 'That code already exists' });
    promos.push({ code, coins, maxUses, uses: 0, by: meta.user, at: new Date().toISOString() });
    savePromos();
    return send(ws, { t: 'adminPromos', list: promos.slice(-30).reverse() });
  }

  if (msg.t === 'adminPromos') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    return send(ws, { t: 'adminPromos', list: promos.slice(-30).reverse() });
  }

  if (msg.t === 'adminMessage') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const key = String(msg.username || '').trim().toLowerCase();
    const text = String(msg.text || '').trim().slice(0, 300);
    if (!key || !text) return send(ws, { t: 'adminOfficeNote', message: 'Pick a player and write a message' });
    if (!users[key]) return send(ws, { t: 'adminOfficeNote', message: 'No player with that username' });
    let sent = 0;
    for (const [s2, m2] of sockets) {
      if (m2.user === key && s2.readyState === 1) { send(s2, { t: 'notice', message: text }); sent++; }
    }
    return send(ws, { t: 'adminOfficeNote', message: sent ? 'Message sent to ' + users[key].name : users[key].name + ' is offline — they will not see it now' });
  }

  /* ---- admin office ---- */
  if (msg.t === 'adminOffice') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const online = onlineSet();
    const all = Object.values(users);
    const roomList = [...rooms.values()].map(r => ({
      code: r.code,
      players: joined(r).map(p => p.name),
      online: joined(r).filter(p => p.connected).length,
      started: !!r.started,
      video: (r.videoSeats || []).length
    }));
    return send(ws, {
      t: 'adminOffice',
      data: {
        users: all.length,
        online: online.size,
        coins: all.reduce((a, u) => a + (u.coins || 0), 0),
        diamonds: all.reduce((a, u) => a + (u.diamonds || 0), 0),
        pendingTopups: topups.filter(t => t.status === 'pending').length,
        pendingWithdrawals: withdrawals.filter(w => w.status === 'pending').length,
        tickets: tickets.length,
        rooms: roomList,
        at: Date.now()
      }
    });
  }

  if (msg.t === 'adminCloseRoom') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const code = String(msg.code || '').toUpperCase();
    const room = rooms.get(code);
    if (!room) return;
    for (const [s, m] of sockets) {
      if (m.roomCode === code && s.readyState === 1) send(s, { t: 'roomClosed', message: 'The room was closed by the office' });
    }
    rooms.delete(code);
    return send(ws, { t: 'adminOfficeNote', message: 'Room ' + code + ' closed' });
  }

  /* ---- coin store ---- */
  if (msg.t === 'store') {
    if (!authed(ws, meta)) return;
    const mine = topups.filter(t => t.user === meta.user).slice(-10).reverse();
    return send(ws, {
      t: 'store', packages: PACKAGES, payNumber: PAY_NUMBER, payNumbers: PAY_NUMBERS, mine,
      earnings: (users[meta.user] && users[meta.user].earnings) || 0,
      earnPct: GIFT_EARN_PCT
    });
  }

  if (msg.t === 'topupRequest') {
    if (!authed(ws, meta)) return;
    const pack = PACKAGES.find(p => p.id === String(msg.pack));
    if (!pack) return send(ws, { t: 'error', message: 'Pick a package' });
    const txn = String(msg.txn || '').trim().slice(0, 40);
    if (txn.length < 3) return send(ws, { t: 'error', message: 'Write the transaction ID from your payment' });
    const pending = topups.filter(t => t.user === meta.user && t.status === 'pending');
    if (pending.length >= 3) return send(ws, { t: 'error', message: 'You already have 3 requests waiting for approval' });
    const req = {
      id: 'TP' + Date.now().toString(36).toUpperCase(),
      user: meta.user,
      name: (users[meta.user] && users[meta.user].name) || meta.user,
      pack: pack.id,
      coins: pack.coins + pack.bonus,
      price: pack.price,
      txn,
      status: 'pending',
      at: new Date().toISOString()
    };
    topups.push(req);
    saveTopups();
    send(ws, { t: 'topupSent', id: req.id });
    for (const [sock, m] of sockets) {
      if (m.user && OWNERS.includes(m.user) && sock.readyState === 1) {
        sock.send(JSON.stringify({ t: 'adminPing', text: `${req.name} ne ${req.coins} coins ke liye ${req.price} PKR bheje — approval ka intezar` }));
      }
    }
    return;
  }

  if (msg.t === 'withdraw') {
    if (!authed(ws, meta)) return;
    const u = users[meta.user];
    const amount = Math.floor(Number(msg.amount) || 0);
    const account = String(msg.account || '').trim().slice(0, 40);
    if (amount < 100) return send(ws, { t: 'error', message: 'Minimum withdrawal is 100 coins' });
    if (amount > (u.earnings || 0)) return send(ws, { t: 'error', message: 'You do not have that much earning yet' });
    if (account.length < 8) return send(ws, { t: 'error', message: 'Write your JazzCash / Easypaisa number' });
    const req = {
      id: 'WD' + Date.now().toString(36).toUpperCase(),
      user: meta.user,
      name: u.name,
      amount,
      account,
      status: 'pending',
      at: new Date().toISOString()
    };
    withdrawals.push(req);
    saveWithdrawals();
    send(ws, { t: 'withdrawSent', id: req.id });
    for (const [sock, m] of sockets) {
      if (m.user && OWNERS.includes(m.user) && sock.readyState === 1) {
        sock.send(JSON.stringify({ t: 'adminPing', text: `${req.name} ne ${amount} coins ki withdrawal maangi` }));
      }
    }
    return;
  }

  if (msg.t === 'adminWithdrawals') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    return send(ws, {
      t: 'adminWithdrawals',
      list: withdrawals.filter(w => w.status === 'pending').slice(-50).reverse(),
      platform
    });
  }

  if (msg.t === 'adminPay') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const req = withdrawals.find(w => w.id === String(msg.id));
    if (!req || req.status !== 'pending') return;
    const u = users[req.user];
    if (msg.approve) {
      if (u) {
        u.earnings = Math.max(0, (u.earnings || 0) - req.amount);
        u.withdrawn = (u.withdrawn || 0) + req.amount;
        pushProfile(req.user);
      }
      req.status = 'paid';
      platform.paid = (platform.paid || 0) + req.amount;
      savePlatform();
      for (const [sock, m] of sockets) {
        if (m.user === req.user && sock.readyState === 1) {
          sock.send(JSON.stringify({ t: 'withdrawPaid', amount: req.amount }));
        }
      }
    } else {
      req.status = 'rejected';
    }
    req.decidedAt = new Date().toISOString();
    saveWithdrawals();
    return send(ws, { t: 'adminWithdrawals', list: withdrawals.filter(w => w.status === 'pending').slice(-50).reverse(), platform });
  }

  if (msg.t === 'adminTopups') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    return send(ws, { t: 'adminTopups', list: topups.filter(t => t.status === 'pending').slice(-50).reverse() });
  }

  if (msg.t === 'adminDecide') {
    if (!authed(ws, meta) || !OWNERS.includes(meta.user)) return;
    const req = topups.find(t => t.id === String(msg.id));
    if (!req || req.status !== 'pending') return;
    if (msg.approve) {
      req.status = 'approved';
      addCoins(req.user, req.coins);
      req.decidedAt = new Date().toISOString();
      saveTopups();
      for (const [sock, m] of sockets) {
        if (m.user === req.user && sock.readyState === 1) {
          sock.send(JSON.stringify({ t: 'topupApproved', coins: req.coins }));
        }
      }
    } else {
      req.status = 'rejected';
      req.decidedAt = new Date().toISOString();
      saveTopups();
    }
    return send(ws, { t: 'adminTopups', list: topups.filter(t => t.status === 'pending').slice(-50).reverse() });
  }

  /* ---- groups ---- */
  if (msg.t === 'groups') {
    if (!authed(ws, meta)) return;
    const mine = Object.values(groups).filter(g => g.members.includes(meta.user));
    return send(ws, { t: 'groups', groups: mine.map(g => groupSummary(g, meta.user)) });
  }

  if (msg.t === 'groupCreate') {
    if (!authed(ws, meta)) return;
    const name = String(msg.name || '').trim().slice(0, 30);
    if (name.length < 2) return send(ws, { t: 'error', message: 'Give the group a name' });
    const code = makeGroupCode();
    groups[code] = { code, name, owner: meta.user, members: [meta.user], messages: [], created: new Date().toISOString() };
    saveGroups();
    const mine = Object.values(groups).filter(g => g.members.includes(meta.user));
    send(ws, { t: 'groups', groups: mine.map(g => groupSummary(g, meta.user)) });
    return send(ws, { t: 'groupCreated', code });
  }

  if (msg.t === 'groupJoin') {
    if (!authed(ws, meta)) return;
    const code = String(msg.code || '').trim().toUpperCase();
    const g = groups[code];
    if (!g) return send(ws, { t: 'error', message: 'No group with that code' });
    if (!g.members.includes(meta.user)) {
      if (g.members.length >= 200) return send(ws, { t: 'error', message: 'This group is full' });
      g.members.push(meta.user);
      g.messages.push({ user: 'system', name: 'Group', text: `${(users[meta.user] && users[meta.user].name) || meta.user} joined`, at: Date.now() });
      saveGroups();
    }
    meta.group = code;
    groupBroadcast(g, false);
    return send(ws, { t: 'group', group: groupDetail(g, meta.user) });
  }

  if (msg.t === 'groupOpen') {
    if (!authed(ws, meta)) return;
    const g = groups[String(msg.code || '').trim().toUpperCase()];
    if (!g || !g.members.includes(meta.user)) return send(ws, { t: 'error', message: 'No group with that code' });
    meta.group = g.code;
    return send(ws, { t: 'group', group: groupDetail(g, meta.user) });
  }

  if (msg.t === 'groupClose') {
    meta.group = null;
    return;
  }

  if (msg.t === 'groupMsg') {
    if (!authed(ws, meta)) return;
    const g = groups[String(msg.code || '').trim().toUpperCase()];
    if (!g || !g.members.includes(meta.user)) return;
    const text = String(msg.text || '').slice(0, 300).trim();
    if (!text) return;
    if (hasBadWords(text)) return send(ws, { t: 'error', message: 'Bad language is not allowed' });
    g.messages.push({ user: meta.user, name: (users[meta.user] && users[meta.user].name) || meta.user, text, at: Date.now() });
    if (g.messages.length > 200) g.messages.shift();
    saveGroups();
    groupBroadcast(g, true);
    return;
  }

  if (msg.t === 'groupLeave') {
    if (!authed(ws, meta)) return;
    const g = groups[String(msg.code || '').trim().toUpperCase()];
    if (!g) return;
    g.members = g.members.filter(k => k !== meta.user);
    g.messages.push({ user: 'system', name: 'Group', text: `${(users[meta.user] && users[meta.user].name) || meta.user} left`, at: Date.now() });
    if (!g.members.length) delete groups[g.code];
    saveGroups();
    meta.group = null;
    groupBroadcast(g, false);
    send(ws, { t: 'groupLeft' });
    const mine = Object.values(groups).filter(x => x.members.includes(meta.user));
    return send(ws, { t: 'groups', groups: mine.map(x => groupSummary(x, meta.user)) });
  }

  /* ---- rooms ---- */
  if (msg.t === 'create') {
    if (!authed(ws, meta)) return;
    const stake = [0, 100, 200, 500, 1000].includes(Number(msg.stake)) ? Number(msg.stake) : 0;
    const me0 = users[meta.user];
    if (stake > 0 && me0 && (me0.coins || 0) < stake) {
      return send(ws, { t: 'error', message: `You need ${stake} coins to open a ${stake}-coin room` });
    }
    const code = makeCode();
    const room = newRoom(code, stake);
    rooms.set(code, room);
    seatPlayer(ws, meta, room);
    return;
  }

  if (msg.t === 'join') {
    if (!authed(ws, meta)) return;
    joinRoom(ws, meta, String(msg.room || '').toUpperCase().trim());
    return;
  }

  const room = meta.roomCode ? rooms.get(meta.roomCode) : null;

  if (msg.t === 'leave') {
    if (!room || meta.seat == null) return;
    const p = room.players[meta.seat];
    if (p) {
      pushLog(room, `${p.name} left the room`);
      // free the seat if the game has not started, otherwise mark offline
      room.videoSeats = room.videoSeats.filter(x => x !== meta.seat);
      if (!room.started) room.players[meta.seat] = null;
      else p.connected = false;
    }
    meta.roomCode = null;
    meta.seat = null;
    broadcast(room);
    send(ws, { t: 'left' });
    return;
  }

  if (!room) return send(ws, { t: 'error', message: 'Not in a room' });

  if (msg.t === 'start') {
    if (meta.seat !== room.hostSeat || room.started) return;
    const list = joined(room);
    if (list.length < 2) return send(ws, { t: 'error', message: 'Need at least 2 players' });
    if (room.stake > 0) {
      const short = list.find(p => !users[p.user] || (users[p.user].coins || 0) < room.stake);
      if (short) {
        return send(ws, { t: 'error', message: `${short.name} does not have ${room.stake} coins for this table` });
      }
      for (const p of list) {
        users[p.user].coins -= room.stake;
        saveUsers();
        pushProfile(p.user);
      }
      room.pot = room.stake * list.length;
    }
    room.started = true;
    room.winner = null;
    room.log = [];
    pushLog(room, 'Game started');
    if (room.stake > 0) pushLog(room, `Entry ${room.stake} coins each — winner takes ${Math.floor(room.pot * 0.9)} coins`);
    beginTurn(room, list.map(p => p.seat).sort((a, b) => a - b)[0]);
    return;
  }

  if (msg.t === 'roll') {
    if (!room.started || room.phase !== 'rolling' || meta.seat !== room.turnSeat) return;
    doRoll(room);
    return;
  }

  if (msg.t === 'move') {
    if (!room.started || room.phase !== 'moving' || meta.seat !== room.turnSeat) return;
    applyMove(room, meta.seat, Number(msg.token));
    return;
  }

  if (msg.t === 'gift') {
    const from = room.players[meta.seat];
    if (!from) return;
    const gifts = room.gifts || [];
    const toSeat = Number(msg.to);
    const to = room.players[toSeat];
    const gift = GIFT_BY_ID[String(msg.gift)];
    if (!to || !gift) return send(ws, { t: 'error', message: 'Pick a player and a gift' });
    if (to.seat === from.seat) return send(ws, { t: 'error', message: 'You cannot gift yourself' });
    const su = users[from.user];
    if (!su) return;
    if ((su.coins || 0) < gift.price) return send(ws, { t: 'error', message: 'Not enough coins for this gift' });
    su.coins -= gift.price;
    su.giftsSent = (su.giftsSent || 0) + 1;
    const tu = users[to.user];
    let earned = 0;
    if (tu) {
      tu.gifts = tu.gifts || {};
      tu.gifts[gift.id] = (tu.gifts[gift.id] || 0) + 1;
      earned = Math.round(gift.price * GIFT_EARN_PCT / 100);
      tu.earnings = (tu.earnings || 0) + earned;
      if (platform) platform.earnings = (platform.earnings || 0) + (gift.price - earned);
    }
    saveUsers();
    room.chat.push({
      seat: null,
      name: 'Gift',
      text: `${from.name} sent ${to.name} a ${gift.name} ${gift.emoji}  (-${gift.price} coins)`,
      at: Date.now(),
      system: true,
      gift: true
    });
    if (room.chat.length > 100) room.chat.shift();
    for (const [sock, m] of sockets) {
      if (m.roomCode !== room.code || sock.readyState !== 1) continue;
      sock.send(JSON.stringify({
        t: 'giftEvent',
        from: from.name,
        to: to.name,
        gift: { name: gift.name, emoji: gift.emoji, tier: gift.tier, price: gift.price }
      }));
    }
    pushAll(room);
    broadcast(room);
    return;
  }

  if (msg.t === 'video') {
    if (!room.players[meta.seat]) return;
    const on = !!msg.on;
    const set = new Set(room.videoSeats);
    if (on) set.add(meta.seat); else set.delete(meta.seat);
    room.videoSeats = [...set].sort((a, b) => a - b);
    broadcast(room);
    return;
  }

  if (msg.t === 'rtc') {
    if (!room.players[meta.seat]) return;
    const target = room.players[Number(msg.to)];
    if (!target) return;
    for (const [sock, m] of sockets) {
      if (m.roomCode === room.code && m.seat === target.seat && sock.readyState === 1) {
        sock.send(JSON.stringify({ t: 'rtc', from: meta.seat, kind: msg.kind, data: msg.data }));
      }
    }
    return;
  }

  if (msg.t === 'chat') {
    const p = room.players[meta.seat];
    if (!p) return;
    const u = users[meta.user];
    if (u && Date.now() < (u.blockedUntil || 0)) {
      return send(ws, { t: 'error', message: 'Chat is blocked for you. Use Help to appeal.' });
    }
    const raw = String(msg.text || '').slice(0, 240).trim();
    if (!raw) return;

    if (u && hasBadWords(raw)) {
      u.warnings = (u.warnings || 0) + 1;
      if (u.warnings >= 3) {
        u.blockedUntil = Date.now() + 24 * 3600 * 1000;
        u.warnings = 0;
        room.chat.push({ seat: null, name: 'AI Moderation', text: `${p.name} has been blocked from chat for 24 hours (repeated bad language).`, at: Date.now(), system: true });
      } else {
        room.chat.push({ seat: null, name: 'AI Moderation', text: `Warning ${u.warnings}/3 for ${p.name} — bad language is not allowed. Next time: chat block.`, at: Date.now(), system: true });
      }
      saveUsers();
      pushProfile(meta.user);
      broadcast(room);
      return;
    }

    room.chat.push({ seat: p.seat, name: p.name, text: raw, at: Date.now() });
    if (room.chat.length > 100) room.chat.shift();
    broadcast(room);
    return;
  }

  if (msg.t === 'rematch') {
    if (meta.seat !== room.hostSeat || room.phase !== 'finished') return;
    clearTimer(room);
    room.phase = 'lobby';
    room.started = false;
    room.winner = null;
    room.turnSeat = null;
    room.dice = null;
    room.moves = [];
    room.deadline = null;
    room.sixes = 0;
    room.log = [];
    room.chat = [];
    for (const p of joined(room)) p.s = [-1, -1, -1, -1];
    broadcast(room);
    return;
  }
}

function joinRoom(ws, meta, code) {
  if (!code) return send(ws, { t: 'error', message: 'Enter a room code' });
  const room = rooms.get(code);
  if (!room) return send(ws, { t: 'error', message: 'Room not found — check the code' });
  seatPlayer(ws, meta, room);
}

function seatPlayer(ws, meta, room) {
  const user = meta.user;
  if (!user || !users[user]) return send(ws, { t: 'authfail', message: 'Log in first' });

  // already seated (reconnect)
  const mine = joined(room).find(p => p.user === user);
  if (mine) {
    mine.connected = true;
    meta.roomCode = room.code;
    meta.seat = mine.seat;
    send(ws, { t: 'seated', code: room.code, seat: mine.seat });
    broadcast(room);
    return;
  }

  if (room.started) return send(ws, { t: 'error', message: 'This game has already started' });

  const free = room.players.findIndex(p => !p);
  if (free === -1) return send(ws, { t: 'error', message: 'Room is full (4 players)' });

  room.players[free] = {
    seat: free,
    user,
    name: users[user].name,
    color: COLORS[free],
    coins: users[user].coins,
    s: [-1, -1, -1, -1],
    connected: true
  };
  if (room.hostSeat == null) room.hostSeat = free;
  meta.roomCode = room.code;
  meta.seat = free;
  pushLog(room, `${users[user].name} joined`);
  send(ws, { t: 'seated', code: room.code, seat: free });
  broadcast(room);
}

/* ------------------------------------------------------------------ */
/* HTTP                                                                */
/* ------------------------------------------------------------------ */

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.ico': 'image/x-icon'
};

const PUBLIC = path.join(__dirname, 'public');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');

  if (url.pathname === '/links.json') {
    let links = {};
    try { links = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'links.json'), 'utf8')); } catch {}
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
    return res.end(JSON.stringify(links));
  }

  if (url.pathname === '/ads.txt') {
    let cfgClient = process.env.ADSENSE_CLIENT || '';
    if (!cfgClient) {
      try { cfgClient = (JSON.parse(fs.readFileSync(path.join(__dirname, 'ads.config.json'), 'utf8')).adsense || {}).client || ''; } catch {}
    }
    if (!cfgClient) {
      try { cfgClient = (JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ads.json'), 'utf8')).adsense || {}).client || ''; } catch {}
    }
    const client = cfgClient.replace(/^ca-/, '');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-cache' });
    return res.end(client ? 'google.com, ' + client.replace('pub-', 'pub-') + ', DIRECT, f08c47fec0942fa0\n' : '# ads.txt: added when the AdSense publisher id is set\n');
  }

  if (url.pathname === '/ads.json') {
    let ads = {};
    try { ads = JSON.parse(fs.readFileSync(path.join(DATA_DIR, 'ads.json'), 'utf8')); } catch {}
    if (!ads.adsense || !ads.adsense.client) {
      try {
        const repo = JSON.parse(fs.readFileSync(path.join(__dirname, 'ads.config.json'), 'utf8'));
        if (repo && repo.adsense) ads.adsense = Object.assign({}, ads.adsense || {}, repo.adsense);
      } catch {}
    }
    ads.adsense = Object.assign({ client: '', slotHome: '', slotRoom: '' }, ads.adsense || {});
    if (process.env.ADSENSE_CLIENT) ads.adsense.client = process.env.ADSENSE_CLIENT;
    if (process.env.ADSENSE_SLOT_HOME) ads.adsense.slotHome = process.env.ADSENSE_SLOT_HOME;
    if (process.env.ADSENSE_SLOT_ROOM) ads.adsense.slotRoom = process.env.ADSENSE_SLOT_ROOM;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
    return res.end(JSON.stringify({ adsense: ads.adsense }));
  }

  if (url.pathname === '/rtc.json') {
    const ice = [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:global.stun.twilio.com:3478' }];
    if (process.env.TURN_URL) {
      ice.push({ urls: process.env.TURN_URL, username: process.env.TURN_USER || '', credential: process.env.TURN_PASS || '' });
    }
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-cache' });
    return res.end(JSON.stringify({ iceServers: ice }));
  }

  if (url.pathname === '/qr.svg') {
    const text = (url.searchParams.get('text') || 'https://genspark.ai').slice(0, 300);
    return QRCode.toString(text, { type: 'svg', margin: 1, width: 240, color: { dark: '#0a1524', light: '#ffffff' } })
      .then(svg => {
        res.writeHead(200, { 'content-type': 'image/svg+xml', 'cache-control': 'no-cache' });
        res.end(svg);
      })
      .catch(() => { res.writeHead(500); res.end('qr error'); });
  }

  if (url.pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, users: Object.keys(users).length }));
  }

  const rel = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
  const full = path.join(PUBLIC, path.normalize(rel));
  if (!full.startsWith(PUBLIC)) { res.writeHead(403); return res.end('forbidden'); }

  fs.readFile(full, (err, data) => {
    if (err) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      return res.end('not found');
    }
    res.writeHead(200, {
      'content-type': MIME[path.extname(full)] || 'application/octet-stream',
      'cache-control': 'no-cache'
    });
    res.end(data);
  });
});

setInterval(() => {
  for (const [code, room] of rooms) {
    if (!joined(room).some(p => p.connected)) {
      room.idle += 1;
      if (room.idle > 120) { clearTimer(room); rooms.delete(code); }
    } else {
      room.idle = 0;
    }
  }
}, 30000);

server.on('upgrade', (req, socket, head) => {
  wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('Ludo server on http://0.0.0.0:' + PORT);
});
