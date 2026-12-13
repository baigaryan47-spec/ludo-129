// headless 4-player smoke test: plays a whole game to a win
const WebSocket = require('ws');
const URL = process.env.URL || 'ws://127.0.0.1:4173';

const names = ['Ali', 'Bilal', 'Sana', 'Hina'];
const clients = [];
let code = null;
let finished = 0;
const stats = { rolls: 0, captures: 0, homes: 0 };

function connect(i) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(URL);
    const c = { ws, i, seat: null, room: null };
    clients.push(c);
    ws.on('open', () => resolve(c));
    ws.on('error', reject);
    ws.on('message', raw => {
      const msg = JSON.parse(raw.toString());
      if (msg.t === 'seated') {
        c.seat = msg.seat;
        code = msg.code;
      }
      if (msg.t === 'auth') {
        c.authed = true;
        if (c.i === 0) c.ws.send(JSON.stringify({ t: 'create' }));
      }
      if (msg.t === 'error') console.log('[err]', names[i], msg.message);
      if (msg.t === 'state') {
        c.room = msg.room;
        if (i === 0 && !c.room.started && c.room.players.filter(Boolean).length === 4) {
          c.ws.send(JSON.stringify({ t: 'start' }));
        }
        if (c.room.phase === 'rolling' && c.room.turnSeat === c.seat) {
          stats.rolls++;
          c.ws.send(JSON.stringify({ t: 'roll' }));
        }
        if (c.room.phase === 'moving' && c.room.turnSeat === c.seat) {
          const mv = c.room.moves || [];
          if (mv.length) {
            const pick = mv[Math.floor(Math.random() * mv.length)];
            c.ws.send(JSON.stringify({ t: 'move', token: pick.i }));
          }
        }
        if (c.room.phase === 'finished' && !finished) {
          finished = 1;
          setTimeout(() => {
            const view = clients[0].room;
            const w = view.players[view.winner];
            console.log('WINNER:', w && w.name, '| rolls:', stats.rolls);
            let bad = 0;
            for (const p of view.players.filter(Boolean)) {
              const home = p.tokens.filter(t => t === 56).length;
              if (home === 4 && p.seat !== view.winner) bad++;
              if (home < 4 && p.seat === view.winner) bad++;
              if (home > 4) bad++;
              console.log('  ', p.name, 'home', home, 'coins', p.coins, 'tokens', JSON.stringify(p.tokens));
            }
            console.log(bad ? 'INVARIANT FAIL' : 'INVARIANT OK (winner has exactly 4 home, others fewer)');
            process.exit(bad ? 1 : 0);
          }, 500);
        }
      }
    });
  });
}

(async () => {
  await Promise.all(names.map((_, i) => connect(i)));
  for (const c of clients) {
    c.ws.send(JSON.stringify({ t: 'login', username: names[c.i].toLowerCase(), password: 'pass1234' }));
  }
  // followers join as soon as the host has a room code
  const iv = setInterval(() => {
    if (!code) return;
    for (const c of clients) {
      if (c.i > 0 && !c.joined) { c.joined = true; c.ws.send(JSON.stringify({ t: 'join', room: code })); }
    }
  }, 120);
  setTimeout(() => { console.log('TIMEOUT — phase:', clients[0].room && clients[0].room.phase, 'turn', clients[0].room && clients[0].room.turnSeat); process.exit(1); }, 90000);
})();
