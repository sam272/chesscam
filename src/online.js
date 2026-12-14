// Online games: two players, each at their own board with their own phone,
// playing one game. The relay (tools/relay/room.js) keeps the game's moves
// and passes them between the phones. Each phone plays it like a game
// against the computer, with the other player in the computer's place:
// their moves are announced to be made on this board (game.js).
//
// One player starts a game and gets a code (QX7-K2M) to send the other, as a
// link (…#join=QX7K2M). Each phone keeps a seat token for its side; it is the
// only key to that side of the game, so a game can be picked up again after
// the phone locks or the page reloads.

import { ONLINE } from './config.js';

const CODE = /^[A-HJ-NP-Z2-9]{6}$/;

/** A typed or pasted game code as the relay knows it (QX7K2M), or null. */
export function normalCode(text) {
  const code = String(text || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  return CODE.test(code) ? code : null;
}

/** QX7K2M -> QX7-K2M, easier to read out. */
export const showCode = (code) => `${code.slice(0, 3)}-${code.slice(3)}`;

/** The link that opens the app on this game's join screen. */
export function joinLink(code, page = globalThis.location?.href) {
  const url = new URL(page);
  const relay = url.searchParams.get('relay'); // (a local relay, in development)
  url.search = '';
  if (relay) url.searchParams.set('relay', relay);
  url.hash = `join=${code}`;
  return url.href;
}

/** The game code in a join link's #join=…, or null. */
export function codeFromHash(hash = globalThis.location?.hash || '') {
  const m = /join=([A-Za-z0-9-]+)/.exec(hash);
  return m ? normalCode(m[1]) : null;
}

/**
 * How the phone reaches the relay: post(path, body) for the JSON requests and
 * open(path) for the game's WebSocket. (The tests swap in a stand-in.)
 */
export function relayTransport(base = ONLINE.relayUrl) {
  return {
    async post(path, body) {
      let res;
      try {
        res = await fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      } catch {
        throw Object.assign(new Error("Couldn't reach the game server. Check the phone is online and try again."), { status: 0 });
      }
      let data = {};
      try {
        data = await res.json();
      } catch {
        // no JSON: the status says enough
      }
      if (!res.ok) throw Object.assign(new Error(data.error || `The game server said ${res.status}.`), { status: res.status });
      return data;
    },
    open: (path) => new WebSocket(base.replace(/^http/, 'ws') + path),
  };
}

/** Start a game: { code, seat, color, ...state }. */
export const createRoom = (transport, { color, name }) => transport.post('/rooms', { color, name });

/** Take the other seat in a game (or this phone's again, with its seat). */
export const joinRoom = (transport, code, { name, seat } = {}) => transport.post(`/rooms/${code}/join`, { name, seat });

/**
 * This phone's connection to one game. Keeps itself connected (reconnecting
 * after a drop, when the page comes back into view, or when the network
 * returns) and fires:
 *   'state'      detail: the game as the relay has it (room.js state())
 *   'connection' detail: { connected }
 *   'gone'       detail: { message }: the game no longer exists, or this
 *                phone's seat isn't in it; it stops trying.
 */
export class RoomLink extends EventTarget {
  constructor(transport, { code, seat, color }, cfg = ONLINE) {
    super();
    this.transport = transport;
    this.code = code;
    this.seat = seat;
    this.color = color;
    this.cfg = cfg;
    this.ws = null;
    this.state = null;
    this.connected = false;
    this.closed = false;
    this.failures = 0;
    this.retryTimer = null;
    this.pingTimer = null;
    this.heard = 0;
    this.wake = () => {
      if (globalThis.document?.visibilityState === 'hidden') return;
      if (!this.ws) this.connect();
      else this.checkAlive();
    };
    globalThis.addEventListener?.('online', this.wake);
    globalThis.document?.addEventListener('visibilitychange', this.wake);
  }

  connect() {
    if (this.closed || this.ws) return;
    clearTimeout(this.retryTimer);
    let ws;
    try {
      ws = this.transport.open(`/rooms/${this.code}/live?seat=${encodeURIComponent(this.seat)}`);
    } catch {
      this.dropped(null);
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      if (this.ws !== ws) return;
      this.failures = 0;
      this.heard = Date.now();
      this.setConnected(true);
      clearInterval(this.pingTimer);
      this.pingTimer = setInterval(() => this.ping(), this.cfg.pingSeconds * 1000);
    };
    ws.onmessage = (e) => {
      if (this.ws !== ws) return;
      this.heard = Date.now();
      let msg;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return; // 'pong'
      }
      if (msg?.type !== 'state') return;
      this.state = msg;
      this.dispatchEvent(new CustomEvent('state', { detail: msg }));
    };
    ws.onerror = () => {}; // onclose follows
    ws.onclose = (e) => {
      if (this.ws !== ws) return;
      this.dropped(e?.code);
    };
  }

  dropped(code) {
    this.ws = null;
    clearInterval(this.pingTimer);
    this.setConnected(false);
    if (this.closed) return;
    if (code === 4004) return this.lost("This online game has ended on the server (games are kept for a day after the last move).");
    this.failures += 1;
    // Repeated failures to connect: is the game (or this seat) still there?
    if (this.failures === 3) this.checkSeat();
    const waits = this.cfg.retrySeconds;
    const wait = waits[Math.min(this.failures - 1, waits.length - 1)];
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), wait * 1000);
    return undefined;
  }

  async checkSeat() {
    try {
      await joinRoom(this.transport, this.code, { seat: this.seat });
    } catch (err) {
      if (err.status === 404) this.lost("This online game isn't on the server any more (games are kept for a day after the last move).");
      else if (err.status === 409) this.lost('This phone is no longer a player in this game.');
    }
  }

  lost(message) {
    this.close();
    this.dispatchEvent(new CustomEvent('gone', { detail: { message } }));
  }

  ping() {
    if (!this.ws) return;
    if (Date.now() - this.heard > this.cfg.staleSeconds * 1000) {
      this.reconnectNow();
      return;
    }
    try {
      this.ws.send('ping');
    } catch {
      this.reconnectNow();
    }
  }

  /** Back in view: a connection that went quiet while hidden is replaced. */
  checkAlive() {
    if (this.ws && this.connected && Date.now() - this.heard > this.cfg.pingSeconds * 1000 + 5000) this.ping();
  }

  reconnectNow() {
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close();
    } catch {
      // already closed
    }
    this.setConnected(false);
    this.failures = 0;
    this.connect();
  }

  setConnected(connected) {
    if (this.connected === connected) return;
    this.connected = connected;
    this.dispatchEvent(new CustomEvent('connection', { detail: { connected } }));
  }

  /** Send a message to the game; false if not connected right now. */
  send(msg) {
    if (!this.ws || !this.connected) return false;
    try {
      this.ws.send(JSON.stringify(msg));
      return true;
    } catch {
      return false;
    }
  }

  /** Stop: this phone has left the game (it can be picked up again later). */
  close() {
    this.closed = true;
    clearTimeout(this.retryTimer);
    clearInterval(this.pingTimer);
    globalThis.removeEventListener?.('online', this.wake);
    globalThis.document?.removeEventListener('visibilitychange', this.wake);
    const ws = this.ws;
    this.ws = null;
    try {
      ws?.close(1000, 'left');
    } catch {
      // already closed
    }
    this.setConnected(false);
  }
}
