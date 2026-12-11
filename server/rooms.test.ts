import { describe, expect, it } from 'vitest';
import { initialState, reducer, type Action } from '../src/game/reducer';
import { createRooms, EMPTY_GRACE_MS, ROOM_TTL_MS } from './rooms';

const game = () =>
  ([
    { type: 'addTeam', name: 'אריות' },
    { type: 'addTeam', name: 'ינשופים' },
    { type: 'startGame', deck: ['a', 'b', 'c'] },
  ] as Action[]).reduce(reducer, initialState());

describe('rooms', () => {
  it('opens a room from a screen snapshot with a four-letter code', () => {
    const room = createRooms().open(game())!;
    expect(room.code).toMatch(/^[A-Z]{4}$/);
    expect(room.state.phase).toBe('ready');
  });

  it('rejects snapshots that are not a game', () => {
    expect(createRooms().open({ hello: 1 })).toBeNull();
  });

  it('rebuilds a room under its old code after a restart', () => {
    expect(createRooms().open(game(), 'KXPD')!.code).toBe('KXPD');
  });

  it('stamps turn timing with the server clock', () => {
    const rooms = createRooms({ now: () => 1_000_000 });
    const room = rooms.open(game())!;
    const res = rooms.apply(room, 'x1', { type: 'beginTurn', now: 5 }, 'screen');
    expect(res.ok && res.state.timer.endsAt).toBe(1_000_000 + 60_000);
  });

  it('applies an action once even if it is resent', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    rooms.apply(room, 'b', { type: 'beginTurn', now: 0 }, 'screen');
    rooms.apply(room, 'm1', { type: 'mark', result: 'got' }, 'remote');
    const again = rooms.apply(room, 'm1', { type: 'mark', result: 'got' }, 'remote');
    expect(again.ok && again.duplicate).toBe(true);
    expect(room.state.cursor).toBe(1);
  });

  it('lets a remote run a turn but not set up the game', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    expect(rooms.apply(room, '1', { type: 'addTeam', name: 'x' }, 'remote').ok).toBe(false);
    expect(rooms.apply(room, '2', { type: 'reset' }, 'remote').ok).toBe(false);
    expect(rooms.apply(room, '3', { type: 'nope' }, 'screen').ok).toBe(false);
    expect(room.state.teams).toHaveLength(2);
  });

  it('refuses a snapshot that would crash the server or a screen', () => {
    const rooms = createRooms();
    const good = game();
    for (const bad of [
      { version: 2, phase: 'playing' }, // no timer: used to throw inside the join handler
      { ...good, teams: null },
      { ...good, teams: [{ ...good.teams[0], color: 'url(https://example.com/x)' }] },
      { ...good, teams: [{ ...good.teams[0], score: 'lots' }] },
      { ...good, phase: 'nope' },
      { ...good, deck: [1, 2] },
      { ...good, deck: Array.from({ length: 5000 }, (_, i) => `c${i}`) },
      { ...good, teamIndex: 7 },
      { ...good, turn: [{ card: 'a', result: 'x'.repeat(1000), delta: 1 }] },
      { ...good, timer: { endsAt: 'soon', remainingMs: 1 } },
    ]) {
      expect(rooms.open(bad)).toBeNull();
    }
    expect(rooms.size()).toBe(0);
  });

  it('keeps only known fields of a snapshot', () => {
    const room = createRooms().open({ ...game(), junk: 'x'.repeat(10_000), settings: { ...game().settings, extra: 'y'.repeat(10_000) } })!;
    expect(JSON.stringify(room.state).length).toBeLessThan(1000);
  });

  it('refuses malformed actions and leaves the game as it was', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    rooms.apply(room, 'b', { type: 'beginTurn', now: 0 }, 'screen');
    const before = JSON.stringify(room.state);
    const bad: unknown[] = [
      { type: 'mark', result: 'x'.repeat(100_000) },
      { type: 'updateSettings', patch: { junk: 'x'.repeat(100_000) } },
      { type: 'updateSettings', patch: { rounds: 1e9 } },
      { type: 'adjustScore', id: room.state.teams[0].id, delta: 'many' },
      { type: 'renameTeam', id: room.state.teams[0].id, name: 5 },
      { type: 'startGame', deck: 'abc' },
      { type: 'toggleEntry', index: -1 },
      null,
      'reset',
    ];
    bad.forEach((action, i) => expect(rooms.apply(room, `bad${i}`, action, 'screen').ok).toBe(false));
    expect(rooms.apply(room, 'x'.repeat(500), { type: 'undo' }, 'screen').ok).toBe(false);
    expect(JSON.stringify(room.state)).toBe(before);
    // A long name is cut to what the lobby allows rather than refused.
    rooms.apply(room, 'rn', { type: 'renameTeam', id: room.state.teams[0].id, name: 'א'.repeat(300) }, 'screen');
    expect(room.state.teams[0].name).toHaveLength(24);
  });

  it('a turn cannot grow without end', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    rooms.apply(room, 'b', { type: 'beginTurn', now: 0 }, 'screen');
    for (let i = 0; i < 700; i++) rooms.apply(room, `m${i}`, { type: 'mark', result: 'got' }, 'remote');
    expect(room.state.turn).toHaveLength(500);
  });

  it('only the screen that opened a room holds its token', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    expect(room.token).toMatch(/^[\w-]{16,64}$/);
    expect(rooms.owns(room, room.token)).toBe(true);
    expect(rooms.owns(room, undefined)).toBe(false);
    expect(rooms.owns(room, 'a'.repeat(room.token.length))).toBe(false);
    // Rebuilding after a restart keeps the screen's code and token.
    const fresh = createRooms();
    const rebuilt = fresh.open(game(), room.code, room.token)!;
    expect([rebuilt.code, rebuilt.token]).toEqual([room.code, room.token]);
    // The code is taken now: another screen asking for it gets its own room and secret.
    const other = fresh.open(game(), room.code, room.token)!;
    expect(other.code).not.toBe(room.code);
    expect(other.token).not.toBe(room.token);
  });

  it('a protected room admits only its token, with or without the token-keeping flag', () => {
    const rooms = createRooms();
    const room = rooms.open(game())!;
    const token = room.token;
    expect(room.legacy).toBe(false);
    expect(rooms.admit(room, undefined, false)).toBe(false); // a page from before tokens
    expect(rooms.admit(room, undefined, true)).toBe(false);
    expect(rooms.admit(room, 'b'.repeat(24), true)).toBe(false);
    expect(rooms.admit(room, token, true)).toBe(true);
    expect(room.token).toBe(token); // nothing above changed it
  });

  it('a legacy room is re-joined by code alone until a token-keeping screen takes it over', () => {
    const rooms = createRooms();
    const room = rooms.open(game(), 'KXPD', undefined, true)!;
    expect(room.legacy).toBe(true);
    // The old page comes back after a network drop: no token, no flag, same room.
    expect(rooms.admit(room, undefined, false)).toBe(true);
    expect(room.legacy).toBe(true);
    expect(rooms.owns(room, room.token)).toBe(false); // a legacy room's token proves nothing
    // The TV is refreshed onto the new page: it is let in and the room becomes protected.
    const before = room.token;
    expect(rooms.admit(room, undefined, true)).toBe(true);
    expect(room.legacy).toBe(false);
    expect(room.token).not.toBe(before);
    // From here on the code alone is not enough, for old pages and new ones alike.
    expect(rooms.admit(room, undefined, false)).toBe(false);
    expect(rooms.admit(room, undefined, true)).toBe(false);
    expect(rooms.admit(room, room.token, true)).toBe(true);
  });

  it('stops opening rooms at the cap instead of hanging', () => {
    const rooms = createRooms({ maxRooms: 3 });
    for (let i = 0; i < 3; i++) expect(rooms.open(game())).not.toBeNull();
    expect(rooms.open(game())).toBeNull();
    expect(rooms.full()).toBe(true);
    // Every code taken: gives up rather than looping forever.
    const stuck = createRooms({ random: () => 0 });
    expect(stuck.open(game())!.code).toBe('AAAA');
    expect(stuck.open(game())).toBeNull();
  });

  it('drops a room left empty past the grace period, but not one somebody came back to', () => {
    let t = 0;
    const rooms = createRooms({ now: () => t });
    const gone = rooms.open(game())!;
    const back = rooms.open(game())!;
    rooms.occupied(gone.code, false);
    rooms.occupied(back.code, false);
    t = EMPTY_GRACE_MS - 1;
    expect(rooms.sweep()).toBe(0);
    rooms.occupied(back.code, true);
    t = EMPTY_GRACE_MS + 1;
    expect(rooms.sweep()).toBe(1);
    expect(rooms.get(back.code)).toBeDefined();
    expect(rooms.get(gone.code)).toBeUndefined();
  });

  it('drops rooms nobody touched for the TTL', () => {
    let t = 0;
    const rooms = createRooms({ now: () => t });
    rooms.open(game());
    t = ROOM_TTL_MS + 1;
    expect(rooms.sweep()).toBe(1);
    expect(rooms.size()).toBe(0);
  });
});
