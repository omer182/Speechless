import { randomBytes, timingSafeEqual } from 'node:crypto';
import { hydrate, reducer } from '../src/game/reducer';
import type { GameState } from '../src/game/types';
import { sanitizeAction } from '../src/game/validate';
import { CODE_ALPHABET, CODE_PATTERN, REMOTE_ACTIONS, TOKEN_PATTERN, type Role } from '../src/net/protocol';

export interface Room {
  code: string;
  /** Secret handed to the screen that opened the room; only its holder may join as the screen. */
  token: string;
  state: GameState;
  /** Ids of recently applied actions, so a client resending after a reconnect doesn't double up. */
  recent: string[];
  touchedAt: number;
  /** When the last device left; null while anyone is connected. */
  emptySince: number | null;
  /**
   * Opened by a screen whose page predates tokens (it can't keep one). Such a room is re-joined
   * by its code alone, as rooms always were, until a token-keeping screen takes it over.
   */
  legacy: boolean;
}

const RECENT_LIMIT = 200;
const MAX_ACTION_ID = 64;
/** Rooms nobody touched for this long are dropped. */
export const ROOM_TTL_MS = 8 * 60 * 60 * 1000;
/**
 * A room with no device connected is kept this long: plenty for a TV refresh, a phone waking up
 * or a network drop. After that the screen's own copy of the game rebuilds it on reconnect.
 */
export const EMPTY_GRACE_MS = 30 * 60 * 1000;
/** Far more than this server will ever host at once; a ceiling so rooms can't fill its memory. */
export const MAX_ROOMS = 500;
const CODE_TRIES = 200;

const FROM_REMOTE = new Set<string>(REMOTE_ACTIONS);

export type ApplyResult = { ok: true; state: GameState; duplicate: boolean } | { ok: false; reason: string };

/** In-memory rooms. Pure apart from the injected clock, dice and token maker, so it's easy to test. */
export function createRooms({
  now = Date.now,
  random = Math.random,
  makeToken = () => randomBytes(18).toString('base64url'),
  maxRooms = MAX_ROOMS,
} = {}) {
  const rooms = new Map<string, Room>();

  const newCode = () => {
    for (let i = 0; i < CODE_TRIES; i++) {
      const code = Array.from({ length: 4 }, () => CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)]).join('');
      if (!rooms.has(code)) return code;
    }
    return null;
  };

  const restore = (snapshot: unknown) => hydrate(snapshot, now());

  return {
    get: (code: string) => rooms.get(code),
    size: () => rooms.size,
    full: () => rooms.size >= maxRooms,

    /**
     * Opens a room from a screen's game. When rebuilding one after a restart the screen passes its
     * old code and token, and gets them back if the code is still free.
     */
    open(snapshot: unknown, code?: string, token?: string, legacy = false): Room | null {
      if (rooms.size >= maxRooms) return null;
      const state = restore(snapshot);
      if (!state) return null;
      const reuse = code !== undefined && CODE_PATTERN.test(code) && !rooms.has(code);
      const roomCode = reuse ? code : newCode();
      if (!roomCode) return null;
      const room: Room = {
        code: roomCode,
        token: reuse && token !== undefined && TOKEN_PATTERN.test(token) ? token : makeToken(),
        state,
        recent: [],
        touchedAt: now(),
        emptySince: null,
        legacy,
      };
      rooms.set(room.code, room);
      return room;
    },

    /**
     * May this join act as the room's screen? A protected room needs its token. A legacy room is
     * open to its code, as before tokens; the first screen that keeps tokens (`keepsTokens`) turns
     * it into a protected room with a new secret.
     */
    admit(room: Room, token: unknown, keepsTokens: boolean): boolean {
      if (room.legacy) {
        if (keepsTokens) {
          room.legacy = false;
          room.token = makeToken();
        }
        return true;
      }
      return this.owns(room, token);
    },

    /** Is this the screen that opened the (protected) room? */
    owns(room: Room, token: unknown): boolean {
      if (room.legacy || typeof token !== 'string' || !TOKEN_PATTERN.test(token)) return false;
      const a = Buffer.from(room.token);
      const b = Buffer.from(token);
      return a.length === b.length && timingSafeEqual(a, b);
    },

    /** A screen that played on while offline: its game wins. */
    replace(room: Room, snapshot: unknown): boolean {
      const state = restore(snapshot);
      if (!state) return false;
      room.state = state;
      room.touchedAt = now();
      return true;
    },

    apply(room: Room, id: string, raw: unknown, role: Role): ApplyResult {
      if (typeof id !== 'string' || !id || id.length > MAX_ACTION_ID) return { ok: false, reason: 'bad id' };
      const action = sanitizeAction(raw);
      if (!action) return { ok: false, reason: 'unknown or malformed action' };
      if (role === 'remote' && !FROM_REMOTE.has(action.type)) return { ok: false, reason: 'not allowed from a remote' };
      room.touchedAt = now();
      if (room.recent.includes(id)) return { ok: true, state: room.state, duplicate: true };
      // Timestamps come from the server clock, so every device agrees when the turn ends.
      const stamped = 'now' in action ? { ...action, now: now() } : action;
      try {
        room.state = reducer(room.state, stamped);
      } catch {
        return { ok: false, reason: 'malformed action' };
      }
      room.recent.push(id);
      if (room.recent.length > RECENT_LIMIT) room.recent.splice(0, room.recent.length - RECENT_LIMIT);
      return { ok: true, state: room.state, duplicate: false };
    },

    /** Tells the room whether any device is still connected to it. */
    occupied(code: string, anyone: boolean) {
      const room = rooms.get(code);
      if (!room) return;
      room.emptySince = anyone ? null : (room.emptySince ?? now());
    },

    /** Drops rooms idle past the TTL, or left empty past the grace period; returns how many went. */
    sweep(): number {
      let dropped = 0;
      for (const [code, room] of rooms) {
        const idle = now() - room.touchedAt > ROOM_TTL_MS;
        const abandoned = room.emptySince !== null && now() - room.emptySince > EMPTY_GRACE_MS;
        if (idle || abandoned) {
          rooms.delete(code);
          dropped++;
        }
      }
      return dropped;
    },
  };
}

export type Rooms = ReturnType<typeof createRooms>;
