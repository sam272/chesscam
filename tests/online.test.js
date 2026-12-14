// Online games: two phones (two Games, each with its RoomLink) playing
// through the real room code (tools/relay/room.js), run here in the page with
// stand-ins for Cloudflare's storage and WebSockets.

import { test, assert, eq } from './harness.js';
import { Room } from '../tools/relay/room.js';
import { Game } from '../src/game.js';
import { RoomLink, createRoom, joinRoom, normalCode, showCode, joinLink, codeFromHash } from '../src/online.js';
import { SQUARES } from '../src/vision/geometry.js';
import { currentGame } from '../src/storage.js';

// ------------------------------------------------------------ stand-ins

/** A Durable Object's storage and sockets, in memory. */
function fakeCtx() {
  const data = new Map();
  const sockets = [];
  return {
    data,
    storage: {
      get: async (k) => structuredClone(data.get(k)),
      put: async (k, v) => void data.set(k, structuredClone(v)),
      setAlarm: async () => {},
      deleteAll: async () => data.clear(),
    },
    acceptWebSocket(ws, tags) {
      ws.tags = tags;
      sockets.push(ws);
    },
    getWebSockets: (tag) => sockets.filter((ws) => ws.readyState === 1 && (!tag || ws.tags.includes(tag))),
    setWebSocketAutoResponse() {},
  };
}

/** The relay's end of a connection. */
class ServerSocket {
  constructor(client) {
    this.client = client;
    this.readyState = 1;
    this.attachment = null;
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('closed');
    setTimeout(() => this.client.receive(data), 0);
  }
  close(code = 1000) {
    if (this.readyState !== 1) return;
    this.readyState = 3;
    setTimeout(() => this.client.closedByRelay(code), 0);
  }
  serializeAttachment(a) {
    this.attachment = structuredClone(a);
  }
  deserializeAttachment() {
    return this.attachment;
  }
}

/** The phone's end: behaves like a browser WebSocket. */
class ClientSocket {
  constructor(relay, path) {
    this.relay = relay;
    this.readyState = 0;
    setTimeout(() => relay.connect(this, path), 0);
  }
  send(data) {
    if (this.readyState !== 1) throw new Error('not open');
    if (data === 'ping') return setTimeout(() => this.receive('pong'), 0);
    const { room, server } = this;
    return this.relay.queue(room, () => room.webSocketMessage(server, data));
  }
  close(code = 1000) {
    if (this.readyState >= 2) return;
    this.readyState = 3;
    const { room, server } = this;
    if (server?.readyState === 1) {
      server.readyState = 3;
      this.relay.queue(room, () => room.webSocketClose(server, code, ''));
    }
    setTimeout(() => this.onclose?.({ code }), 0);
  }
  receive(data) {
    if (this.readyState === 1) this.onmessage?.({ data });
  }
  closedByRelay(code) {
    if (this.readyState === 3) return;
    this.readyState = 3;
    this.onclose?.({ code });
  }
  /** The network went: neither end is told straight away. */
  vanish() {
    this.readyState = 3;
    if (this.server) this.server.readyState = 3;
  }
}

/** The relay: rooms by code, reached through transport(). */
class FakeRelay {
  constructor() {
    this.rooms = new Map();
    this.chains = new Map();
    this.down = false;
    this.sockets = [];
  }
  room(code) {
    if (!this.rooms.has(code)) this.rooms.set(code, new Room(fakeCtx(), {}));
    return this.rooms.get(code);
  }
  /** One message at a time per room, as Cloudflare does. */
  queue(room, fn) {
    const next = (this.chains.get(room) || Promise.resolve()).then(fn, fn);
    this.chains.set(room, next.catch(() => {}));
    return next;
  }
  async connect(client, path) {
    const m = /^\/rooms\/([A-Z0-9]+)\/live\?seat=(.*)$/.exec(path);
    const room = m && !this.down && this.rooms.get(m[1]);
    const state = room && (await room.load());
    const color = state && room.colorOf(state, decodeURIComponent(m[2]));
    if (!color) {
      client.readyState = 3;
      client.onclose?.({ code: 1006 });
      return;
    }
    client.room = room;
    client.server = new ServerSocket(client);
    client.readyState = 1;
    this.sockets.push(client);
    client.onopen?.();
    await this.queue(room, () => room.welcome(state, client.server, color));
  }
  transport() {
    return {
      post: async (path, body) => {
        if (this.down) throw Object.assign(new Error('offline'), { status: 0 });
        let res;
        const join = /^\/rooms\/([A-Z0-9]+)\/join$/.exec(path);
        if (path === '/rooms') {
          const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
          const code = [...crypto.getRandomValues(new Uint8Array(6))].map((b) => letters[b % 32]).join('');
          res = await this.room(code).create({ code, ...body });
        } else if (join && this.rooms.has(join[1])) {
          const room = this.room(join[1]);
          res = await this.queue(room, () => room.join(body));
        } else {
          res = new Response(JSON.stringify({ error: 'no such game' }), { status: 404 });
        }
        const data = await res.json();
        if (!res.ok) throw Object.assign(new Error(data.error), { status: res.status });
        return data;
      },
      open: (path) => new ClientSocket(this, path),
    };
  }
}

const settle = async (n = 12) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

const seen = (...squares) => {
  const change = {};
  for (const s of SQUARES) change[s] = squares.includes(s) ? 1 : 0;
  return { change, maxChange: squares.length ? 1 : 0, changedCount: squares.length };
};

const CFG = { retrySeconds: [0.01], pingSeconds: 1000, staleSeconds: 2000 };

/** A phone: a Game and its link, with what it said out loud. */
function phone(relay, joined) {
  const said = [];
  const engine = { newGame: async () => {}, bestMove: async () => null };
  const game = new Game({ engine, speaker: { say: (t) => said.push(t) } });
  const link = new RoomLink(relay.transport(), joined, CFG);
  const phone = { game, link, said, statuses: [] };
  game.addEventListener('status', (e) => phone.statuses.push(e.detail.text));
  return phone;
}

/** Host plays `color`; the guest joins; both phones start and connect. */
async function twoPhones(color = 'w', relay = new FakeRelay()) {
  const t = relay.transport();
  const made = await createRoom(t, { color, name: 'Alex' });
  const joined = await joinRoom(t, made.code, { name: 'Sam' });
  const host = phone(relay, made);
  const guest = phone(relay, joined);
  for (const [p, j] of [[host, made], [guest, joined]]) {
    p.game.start({ opponent: 'online', playerColor: j.color, announceOwnMoves: false, online: j });
    p.game.attachRoom(p.link);
    p.link.connect();
  }
  await settle();
  return { relay, host, guest, code: made.code };
}

function endBoth(...phones) {
  for (const p of phones) p.link.close();
}

// ---------------------------------------------------------------- tests

test('online: game codes are read however they are typed, and links carry them', () => {
  eq(normalCode('qx7-k2m'), 'QX7K2M');
  eq(normalCode(' QX7 K2M '), 'QX7K2M');
  eq(normalCode('QX7K2'), null, 'too short');
  eq(normalCode('QX7K2O'), null, 'O is never used (looks like 0)');
  eq(showCode('QX7K2M'), 'QX7-K2M');
  const link = joinLink('QX7K2M', 'https://example.test/chesscam/?simulator#x');
  eq(link, 'https://example.test/chesscam/#join=QX7K2M');
  eq(codeFromHash('#join=QX7K2M'), 'QX7K2M');
  eq(codeFromHash('#other'), null);
});

test('online: a move made on one board is announced on the other, and the reply comes back', async () => {
  const { host, guest } = await twoPhones('w');
  eq(host.game.phase, 'human');
  eq(guest.game.phase, 'waiting');
  eq(guest.game.chess.getHeaders().White, 'Alex');
  eq(host.game.chess.getHeaders().Black, 'Sam', 'names from both phones');

  eq((await host.game.onBoardSettled(seen('e2', 'e4'))).status, 'accepted');
  eq(host.game.phase, 'waiting');
  await settle();
  eq(guest.game.phase, 'execute');
  eq(guest.game.pending.san, 'e4');
  assert(guest.said.some((t) => t.startsWith("Your opponent's move.")), guest.said.join(' | '));
  assert(guest.statuses.at(-1).startsWith('Your opponent played e4'), guest.statuses.at(-1));
  // The guest makes it on their board, then plays their own.
  eq((await guest.game.onBoardSettled(seen('e2', 'e4'))).status, 'accepted');
  eq(guest.game.phase, 'human');
  eq((await guest.game.onBoardSettled(seen('c7', 'c5'))).status, 'accepted');
  await settle();
  eq(host.game.phase, 'execute');
  eq(host.game.pending.san, 'c5');
  eq((await host.game.onBoardSettled(seen('c7', 'c5'))).status, 'accepted');
  eq(host.game.chess.history(), ['e4', 'c5']);
  eq(guest.game.chess.history(), ['e4', 'c5']);
  endBoth(host, guest);
});

test("online: the wrong move made for the opponent is refused, in the opponent's words", async () => {
  const { host, guest } = await twoPhones('w');
  await host.game.onBoardSettled(seen('e2', 'e4'));
  await settle();
  eq((await guest.game.onBoardSettled(seen('d2', 'd4'))).status, 'mismatch');
  assert(guest.statuses.at(-1).startsWith("That's not your opponent's move"), guest.statuses.at(-1));
  assert(!guest.said.some((t) => /computer|I asked/.test(t)), guest.said.join(' | '));
  endBoth(host, guest);
});

test('online: a move made while the connection was down is sent when it comes back', async () => {
  const { relay, host, guest } = await twoPhones('w');
  relay.down = true;
  for (const s of relay.sockets) if (s.server && s.room && s === host.link.ws) s.close(1006);
  await settle();
  assert(!host.link.connected, 'dropped');
  eq((await host.game.onBoardSettled(seen('g1', 'f3'))).status, 'accepted', 'still read off the board');
  await settle();
  eq(guest.game.phase, 'waiting', 'nothing arrived');
  relay.down = false;
  await new Promise((r) => setTimeout(r, 40)); // the link retries
  await settle();
  assert(host.link.connected, 'back');
  eq(guest.game.phase, 'execute');
  eq(guest.game.pending.san, 'Nf3');
  endBoth(host, guest);
});

test('online: a takeback asked for and allowed is taken back on both boards', async () => {
  const { host, guest } = await twoPhones('w');
  await host.game.onBoardSettled(seen('e2', 'e4'));
  await settle();
  await guest.game.onBoardSettled(seen('e2', 'e4'));
  await guest.game.onBoardSettled(seen('e7', 'e5'));
  await settle();
  await host.game.onBoardSettled(seen('e7', 'e5'));
  await host.game.onBoardSettled(seen('g1', 'f3')); // a misread, say
  await settle();
  eq(guest.game.pending?.san, 'Nf3');

  assert(host.game.undo(), 'asked');
  await settle();
  eq(guest.game.roomState.offer.kind, 'takeback');
  assert(guest.said.includes('Your opponent asks to take back their last move.'), guest.said.join(' | '));
  eq(host.game.chess.history().length, 3, 'nothing taken back until allowed');

  guest.game.answerOffer(true);
  await settle();
  eq(host.game.chess.history(), ['e4', 'e5']);
  eq(host.game.phase, 'sync', 'the knight goes back on the board');
  assert(host.statuses.at(-1).startsWith('Your opponent agreed: Nf3 taken back.'), host.statuses.at(-1));
  eq(guest.game.pending, null, "the guest hadn't made it yet");
  eq(guest.game.phase, 'waiting');
  // The host puts the knight back and plays something else.
  host.game.finishSync();
  eq(host.game.phase, 'human');
  await host.game.onBoardSettled(seen('b1', 'c3'));
  await settle();
  eq(guest.game.pending?.san, 'Nc3');
  endBoth(host, guest);
});

test('online: a takeback after the reply takes both moves back, and can be refused', async () => {
  const { host, guest } = await twoPhones('b');
  // The host is Black here: the guest (White) moves first.
  await guest.game.onBoardSettled(seen('d2', 'd4'));
  await settle();
  await host.game.onBoardSettled(seen('d2', 'd4'));
  await host.game.onBoardSettled(seen('g8', 'f6'));
  await settle();
  await guest.game.onBoardSettled(seen('g8', 'f6'));
  // White asks to take back d4 after Black's reply: both moves go.
  guest.game.requestTakeback();
  await settle();
  host.game.answerOffer(false);
  await settle();
  assert(guest.statuses.at(-1).startsWith('Your opponent said no to the takeback.'), guest.statuses.at(-1));
  eq(guest.game.chess.history(), ['d4', 'Nf6']);
  guest.game.requestTakeback();
  await settle();
  host.game.answerOffer(true);
  await settle();
  eq(guest.game.chess.history(), []);
  eq(host.game.chess.history(), []);
  eq([guest.game.phase, host.game.phase], ['sync', 'sync']);
  guest.game.finishSync();
  host.game.finishSync();
  eq([guest.game.phase, host.game.phase], ['human', 'waiting']);
  endBoth(host, guest);
});

test('online: resigning, and a draw offer, end the game on both phones', async () => {
  let { host, guest } = await twoPhones('w');
  await host.game.onBoardSettled(seen('e2', 'e4'));
  await settle();
  await guest.game.onBoardSettled(seen('e2', 'e4'));
  await guest.game.onBoardSettled(seen('e7', 'e5'));
  await settle();
  eq(host.game.phase, 'execute', "Black's reply not made on the host's board yet");
  host.game.resign();
  eq(host.game.phase, 'execute', 'over once the relay has it');
  await settle();
  eq([host.game.result, guest.game.result], ['0-1', '0-1']);
  eq(host.game.phase, 'over');
  assert(guest.statuses.includes('Your opponent resigned. You win!'), guest.statuses.join(' | '));
  eq(host.game.chess.history(), ['e4', 'e5'], 'the record has every move played');
  endBoth(host, guest);

  ({ host, guest } = await twoPhones('w'));
  guest.game.offerDraw();
  await settle();
  assert(host.said.includes('Your opponent offers a draw.'), host.said.join(' | '));
  host.game.answerOffer(true);
  await settle();
  eq([host.game.result, guest.game.result], ['1/2-1/2', '1/2-1/2']);
  assert(guest.statuses.includes('Draw agreed.'), guest.statuses.join(' | '));
  endBoth(host, guest);
});

test('online: checkmate ends it on the board, on both phones', async () => {
  const { host, guest } = await twoPhones('w');
  // Fool's mate: Black mates.
  const plies = [['f2', 'f3'], ['e7', 'e5'], ['g2', 'g4'], ['d8', 'h4']];
  for (const [i, [from, to]] of plies.entries()) {
    const [mover, other] = i % 2 === 0 ? [host, guest] : [guest, host];
    eq((await mover.game.onBoardSettled(seen(from, to))).status, 'accepted', `${from}${to}`);
    await settle();
    eq((await other.game.onBoardSettled(seen(from, to))).status, 'accepted', `${from}${to} made on the other board`);
  }
  eq([host.game.result, guest.game.result], ['0-1', '0-1']);
  assert(host.statuses.includes('Checkmate. Your opponent wins.'), host.statuses.join(' | '));
  assert(guest.statuses.includes('Checkmate. You win!'), guest.statuses.join(' | '));
  endBoth(host, guest);
});

test("online: a third phone can't join, a wrong code is explained, and the second seat is kept for its phone", async () => {
  const relay = new FakeRelay();
  const t = relay.transport();
  const made = await createRoom(t, { color: 'w' });
  const joined = await joinRoom(t, made.code, {});
  eq(joined.color, 'b');
  let err = null;
  try {
    await joinRoom(t, made.code, {});
  } catch (e) {
    err = e;
  }
  eq(err?.status, 409);
  eq(err.message, 'That game already has two players.');
  const again = await joinRoom(t, made.code, { seat: joined.seat });
  eq([again.color, again.seat], ['b', joined.seat], 'the same phone gets its seat back');
  err = null;
  try {
    await joinRoom(t, 'ZZZZZZ', {});
  } catch (e) {
    err = e;
  }
  eq(err?.status, 404);
});

test("online: the relay keeps to whose turn it is, and doesn't mind a move sent twice", async () => {
  const { host, guest } = await twoPhones('w');
  host.link.send({ type: 'move', ply: 0, uci: 'e2e4' });
  host.link.send({ type: 'move', ply: 0, uci: 'e2e4' });
  host.link.send({ type: 'move', ply: 1, uci: 'e7e5' }); // Black's move, from White
  guest.link.send({ type: 'move', ply: 0, uci: 'd2d4' }); // White's, from Black
  await settle();
  eq(host.link.state.moves, ['e2e4']);
  eq(guest.link.state.moves, ['e2e4']);
  endBoth(host, guest);
});

test('online: a phone that reloads picks the game up where it was', async () => {
  const { relay, host, guest } = await twoPhones('w');
  await host.game.onBoardSettled(seen('e2', 'e4'));
  await settle();
  // The guest's page reloads before they've made e4 on their board.
  const saved = currentGame.load();
  eq(saved.online.seat, guest.game.online.seat);
  guest.link.close();
  const again = phone(relay, { code: saved.online.code, seat: saved.online.seat, color: saved.playerColor });
  assert(again.game.resume(saved, { announceOwnMoves: false }));
  again.game.attachRoom(again.link);
  again.link.connect();
  await settle();
  eq(again.game.phase, 'execute');
  eq(again.game.pending.san, 'e4');
  eq((await again.game.onBoardSettled(seen('e2', 'e4'))).status, 'accepted');
  await again.game.onBoardSettled(seen('e7', 'e6'));
  await settle();
  eq(host.game.pending?.san, 'e6');
  endBoth(host, again);
});

test("online: while waiting, the status says whether the opponent is there", async () => {
  const relay = new FakeRelay();
  const t = relay.transport();
  const made = await createRoom(t, { color: 'b' });
  const host = phone(relay, made);
  host.game.start({ opponent: 'online', playerColor: 'b', announceOwnMoves: false, online: made });
  host.game.attachRoom(host.link);
  host.link.connect();
  await settle();
  eq(host.statuses.at(-1), 'Waiting for your opponent to join…');
  const joined = await joinRoom(t, made.code, { name: 'Sam' });
  await settle();
  assert(host.said.includes('Your opponent has joined.'), host.said.join(' | '));
  eq(host.statuses.at(-1), 'Waiting for your opponent’s move (they’re not connected right now)…');
  const guest = phone(relay, joined);
  guest.game.start({ opponent: 'online', playerColor: 'w', announceOwnMoves: false, online: joined });
  guest.game.attachRoom(guest.link);
  guest.link.connect();
  await settle();
  eq(host.statuses.at(-1), 'Waiting for your opponent’s move…');
  endBoth(host, guest);
});
