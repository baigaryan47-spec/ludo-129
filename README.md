# Ludo — online 4-player game (v1)

A real, playable Ludo board game for phones. Each player opens the link on their own
phone, joins a room with a code, and every screen shows the same board.

## What is in v1

- **Accounts** — username + password (first login creates the account). Passwords are
  stored as scrypt hashes with a per-user salt. Coins and wins belong to the account.
- **Rooms** — create a room, share the code or invite link, up to 4 players.
  Start with 2, 3 or 4 players; empty seats just sit out.
- **The real board** — 15×15 Ludo board, 4 colours, 4 tokens each, 52-cell track,
  coloured home columns, safe (star) squares.
- **Rules** — a 6 brings a token out and gives another roll; three sixes in a row lose
  the turn; landing on an opponent's token knocks it back to base (not on safe squares);
  each token needs an exact roll to reach home; first player with all 4 tokens home wins.
- **Turns** — server-side turn order with a 25-second timer: if you do not roll, the
  server rolls for you, so one idle phone cannot freeze the table.
- **Chat** — short room chat with AI-style moderation: bad language gets a warning
  (1/3, 2/3), the third one blocks chat for 24 hours.
- **Coins** — simple counting for now: +10 for a token home, +5 for a knock-out,
  +50 for the win, persisted on the account.
- **Daily check-in** — 7-day ladder (400 → 2,400 coins, diamonds on days 3 and 7).
- **Help line** — QR code to open the game on another phone, and a support form that
  saves a ticket.
- **VIP** — the owner account is flagged VIP and starts with 1,000,000 coins.

## Run it

```bash
npm install
node server.js          # http://localhost:4173
```

Environment: `PORT` (default 4173).

## How it is built

- `server.js` — HTTP static server + WebSocket (`ws`) game server. One authoritative
  `room` object per room: seats, tokens, turn, dice, timer, chat, log.
- `public/` — the client: `index.html`, `style.css`, `app.js`. The board is drawn from
  the same geometry table the server uses, so both always agree.
- `data/users.json`, `data/tickets.json` — accounts and support tickets (created at runtime).

## Not in this version (next stages)

Gifting, free daily coin ads, paid coin packs with JazzCash/Easypaisa, voice/camera rooms,
Google sign-in, the other game tiles, a permanent domain and hosting.

## Tests

```bash
node test/play.js       # 4 headless players play a whole game; checks the winner invariant
```
