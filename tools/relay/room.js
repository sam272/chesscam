// One online game between two phones (src/online.js): a Cloudflare Durable
// Object per game code. It holds the game's moves and passes them between the
// two players over WebSockets. It knows the rules only as far as whose turn
// it is; each phone checks the moves themselves.
//
// The worker (worker.js) creates rooms and seats players:
//   POST /create { code, color, name }  -> { code, seat, color, ...state }
//   POST /join   { name, seat? }        -> { code, seat, color, ...state }
//   GET  /live?seat=…                   -> WebSocket
// A seat is a random token, kept on that player's phone: it is the only key
// to that side of the game. The second seat goes to whoever joins first.
//
// Over the WebSocket, a phone sends:
//   { type: 'move', ply, uci }     its move, ply counted from 0
//   { type: 'takeback' }           ask to take back its last move
//   { type: 'draw' }               offer a draw
//   { type: 'answer', accept }     to the other player's offer
//   { type: 'cancel' }             withdraw its own offer
//   { type: 'resign' }
//   { type: 'state' }              send the state again
// and after every change both phones get the whole state (state() below)
// with `event` saying what happened. 'ping' is answered 'pong' without waking
// the room.
//
// A room is deleted a day after the last thing happened in it. Nothing about
// the players is kept beyond the names they typed.

const TTL = 24 * 3600_000;
const UCI = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const MAX_MOVES = 1000;
const MAX_NAME = 40;

const other = (color) => (color === 'w' ? 'b' : 'w');
const mover = (ply) => (ply % 2 === 0 ? 'w' : 'b');
const cleanName = (name) => (typeof name === 'string' ? name.replace(/[\u0000-\u001f]/g, '').trim().slice(0, MAX_NAME) : '');

function token() {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });

export class Room {
  constructor(ctx, env) {
    this.ctx = ctx;
    this.env = env;
    // Keep-alive pings are answered without waking the room up.
    if (typeof WebSocketRequestResponsePair === 'function') {
      ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    }
  }

  async load() {
    return (await this.ctx.storage.get('room')) || null;
  }

  async store(room) {
    room.updated = Date.now();
    await this.ctx.storage.put('room', room);
    await this.ctx.storage.setAlarm(room.updated + TTL);
  }

  /** The seat's colour, or null. */
  colorOf(room, seat) {
    if (!room || typeof seat !== 'string' || !seat) return null;
    return room.seats.w === seat ? 'w' : room.seats.b === seat ? 'b' : null;
  }

  /** Is each side connected right now? (`except`: a socket that is closing.) */
  present(except = null) {
    const open = (color) => this.ctx.getWebSockets(color).some((ws) => ws !== except && (ws.readyState ?? 1) === 1);
    return { w: open('w'), b: open('b') };
  }

  /** What one player is told. */
  state(room, you, except = null) {
    return {
      type: 'state',
      code: room.code,
      you,
      names: room.names,
      joined: { w: !!room.seats.w, b: !!room.seats.b },
      present: this.present(except),
      moves: room.moves,
      epoch: room.epoch,
      result: room.result,
      offer: room.offer,
    };
  }

  /** Tell both phones. `skip`: one already told; `closing`: one going away. */
  broadcast(room, event, { skip = null, closing = null } = {}) {
    for (const ws of this.ctx.getWebSockets()) {
      if (ws === skip || ws === closing) continue;
      const { color } = ws.deserializeAttachment() || {};
      if (!color) continue;
      try {
        ws.send(JSON.stringify({ ...this.state(room, color, closing), event }));
      } catch {
        // closed meanwhile: it gets the state when it reconnects
      }
    }
  }

  async fetch(request) {
    const url = new URL(request.url);
    const op = url.pathname.replace(/^\//, '');
    if (op === 'live') return this.live(request, url);
    let body;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: 'not JSON' });
    }
    if (op === 'create') return this.create(body);
    if (op === 'join') return this.join(body);
    return json(404, { error: 'no such thing' });
  }

  async create({ code, color, name }) {
    if (await this.load()) return json(409, { error: 'code in use' });
    color = color === 'b' ? 'b' : 'w';
    const room = {
      code,
      created: Date.now(),
      seats: { w: null, b: null },
      names: { w: '', b: '' },
      moves: [],
      epoch: 0, // goes up each time moves are taken back
      result: null,
      offer: null,
    };
    const seat = token();
    room.seats[color] = seat;
    room.names[color] = cleanName(name);
    await this.store(room);
    return json(200, { seat, color, ...this.state(room, color) });
  }

  async join({ name, seat }) {
    const room = await this.load();
    if (!room) return json(404, { error: "There's no game with that code. Check it, or ask for a new one." });
    let color = this.colorOf(room, seat);
    if (!color) {
      color = !room.seats.w ? 'w' : !room.seats.b ? 'b' : null;
      if (!color) return json(409, { error: 'That game already has two players.' });
      seat = token();
      room.seats[color] = seat;
    }
    if (cleanName(name)) room.names[color] = cleanName(name);
    await this.store(room);
    this.broadcast(room, { kind: 'joined', by: color });
    return json(200, { seat, color, ...this.state(room, color) });
  }

  async live(request, url) {
    if (request.headers.get('Upgrade') !== 'websocket') return json(426, { error: 'expected a WebSocket' });
    const room = await this.load();
    if (!room) return json(404, { error: 'no such game' });
    const color = this.colorOf(room, url.searchParams.get('seat'));
    if (!color) return json(403, { error: 'not a player in this game' });
    const [client, server] = Object.values(new WebSocketPair());
    this.welcome(room, server, color);
    return new Response(null, { status: 101, webSocket: client });
  }

  /** A player's phone connected: one connection per side, the newest. */
  welcome(room, ws, color) {
    this.ctx.acceptWebSocket(ws, [color]);
    ws.serializeAttachment({ color });
    for (const old of this.ctx.getWebSockets(color)) {
      if (old === ws) continue;
      try {
        old.close(4001, 'replaced');
      } catch {
        // already gone
      }
    }
    ws.send(JSON.stringify({ ...this.state(room, color), event: { kind: 'hello' } }));
    this.broadcast(room, { kind: 'presence', by: color }, { skip: ws });
  }

  async webSocketMessage(ws, data) {
    if (typeof data !== 'string' || data.length > 2000) return;
    let msg;
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    const { color: me } = ws.deserializeAttachment() || {};
    if (!me || !msg || typeof msg !== 'object') return;
    const room = await this.load();
    if (!room) {
      ws.close(4004, 'game over and gone');
      return;
    }
    // Only this phone needs telling (its move came too late, or it asked).
    const resync = (kind = 'resync') => ws.send(JSON.stringify({ ...this.state(room, me), event: { kind } }));
    const change = async (event) => {
      await this.store(room);
      this.broadcast(room, { ...event, by: me });
    };

    switch (msg.type) {
      case 'move': {
        const { ply, uci } = msg;
        if (!Number.isInteger(ply) || typeof uci !== 'string' || !UCI.test(uci)) return resync();
        // Sent twice (the phone didn't hear back the first time): fine.
        if (ply < room.moves.length && room.moves[ply] === uci) return undefined;
        if (room.result || ply !== room.moves.length || mover(ply) !== me || ply >= MAX_MOVES) return resync();
        room.moves.push(uci);
        room.offer = null; // a move answers any offer
        return change({ kind: 'move', ply });
      }
      case 'takeback': {
        if (room.result) return resync();
        // Back to before this player's last move (and the reply, if made).
        const last = room.moves.length - 1;
        const to = last >= 0 && mover(last) === me ? last : last - 1;
        if (to < 0) return resync();
        room.offer = { kind: 'takeback', by: me, to, ply: room.moves.length };
        return change({ kind: 'offer' });
      }
      case 'draw': {
        if (room.result) return resync();
        room.offer = { kind: 'draw', by: me, ply: room.moves.length };
        return change({ kind: 'offer' });
      }
      case 'answer': {
        const offer = room.offer;
        if (!offer || offer.by === me || room.result) return resync();
        room.offer = null;
        const accept = msg.accept === true;
        if (accept && offer.kind === 'takeback') {
          room.moves = room.moves.slice(0, offer.to);
          room.epoch += 1;
        } else if (accept) {
          room.result = { result: '1/2-1/2', how: 'agreed' };
        }
        return change({ kind: accept ? 'accepted' : 'declined', offer });
      }
      case 'cancel': {
        const offer = room.offer;
        if (!offer || offer.by !== me) return resync();
        room.offer = null;
        return change({ kind: 'cancelled', offer });
      }
      case 'resign': {
        if (room.result) return resync();
        room.result = { result: me === 'w' ? '0-1' : '1-0', how: 'resigned', by: me };
        room.offer = null;
        return change({ kind: 'resigned' });
      }
      case 'state':
        return resync('state');
      default:
        return undefined;
    }
  }

  async webSocketClose(ws, code, reason) {
    try {
      ws.close(code === 1005 || code === 1006 ? 1000 : code, reason);
    } catch {
      // already closed
    }
    const room = await this.load();
    if (room) this.broadcast(room, { kind: 'presence' }, { closing: ws });
  }

  async webSocketError(ws) {
    const room = await this.load();
    if (room) this.broadcast(room, { kind: 'presence' }, { closing: ws });
  }

  /** A day after the last move: delete the game. */
  async alarm() {
    const room = await this.load();
    if (room && Date.now() < room.updated + TTL - 60_000) {
      await this.ctx.storage.setAlarm(room.updated + TTL);
      return;
    }
    for (const ws of this.ctx.getWebSockets()) {
      try {
        ws.close(4004, 'game over and gone');
      } catch {
        // already gone
      }
    }
    await this.ctx.storage.deleteAll();
  }
}
