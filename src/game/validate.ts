import { ALL_CATEGORIES, DEFAULT_SETTINGS, MAX_TEAMS, TEAM_COLORS, type Action } from './reducer';
import type { CardResult, CategoryId, GameState, Phase, Settings, Team, TimerState, TurnEntry } from './types';

/**
 * One schema for everything that arrives from outside: a game saved in the browser, a snapshot a
 * screen sends to open a room, a state the room server broadcasts, and every action. Whatever
 * passes is rebuilt from known fields only, so nothing extra rides along and every screen can
 * render it. Used by the server and by both clients.
 */

export const MAX_NAME = 24; // the lobby's own limit on a team name
export const MAX_DECK = 1000;
export const MAX_TURN_ENTRIES = 500;
const MAX_CARD_NAME = 60;
const MAX_ID = 40;
const MAX_SCORE = 100_000;
const MAX_ROUNDS = 50;
const MIN_TURN_SECONDS = 5;
const MAX_TURN_SECONDS = 600;
const MAX_REMAINING_MS = MAX_TURN_SECONDS * 1000;

const PHASES: readonly Phase[] = ['lobby', 'ready', 'playing', 'turnEnd', 'gameOver'];

type Dict = Record<string, unknown>;
const isDict = (v: unknown): v is Dict => typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const isResult = (v: unknown): v is CardResult => v === 'got' || v === 'skip';
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const clamp = (n: number, min: number, max: number) => Math.min(max, Math.max(min, n));

/** A team name as the game keeps it: trimmed and no longer than the lobby allows. */
const cleanName = (v: unknown): string | null => {
  if (typeof v !== 'string') return null;
  const name = v.trim().slice(0, MAX_NAME).trim();
  return name || null;
};

const cardNames = (v: unknown, max: number): string[] | null => {
  if (!Array.isArray(v) || v.length > max) return null;
  for (const name of v) if (typeof name !== 'string' || !name || name.length > MAX_CARD_NAME) return null;
  return v as string[];
};

/**
 * Checks the settings fields that are present. An unknown field makes an action's patch invalid;
 * in a saved game (which an older build may have written) it is just left out.
 */
function settingsPatch(v: unknown, strict: boolean): Partial<Settings> | null {
  if (!isDict(v)) return null;
  const out: Partial<Settings> = {};
  for (const [key, value] of Object.entries(v)) {
    switch (key) {
      case 'rounds':
        if (!isInt(value, 1, MAX_ROUNDS)) return null;
        out.rounds = value;
        break;
      case 'turnSeconds':
        if (!isInt(value, MIN_TURN_SECONDS, MAX_TURN_SECONDS)) return null;
        out.turnSeconds = value;
        break;
      case 'skipPenalty':
      case 'sound':
        if (typeof value !== 'boolean') return null;
        out[key] = value;
        break;
      case 'categories': {
        if (!Array.isArray(value) || value.length > ALL_CATEGORIES.length) return null;
        if (!value.every((c) => ALL_CATEGORIES.includes(c as CategoryId))) return null;
        out.categories = [...new Set(value as CategoryId[])];
        break;
      }
      default:
        if (strict) return null;
    }
  }
  return out;
}

function team(v: unknown): Team | null {
  if (!isDict(v) || !isId(v.id)) return null;
  const name = cleanName(v.name);
  if (!name) return null;
  if (typeof v.color !== 'string' || !TEAM_COLORS.includes(v.color)) return null;
  if (typeof v.score !== 'number' || !Number.isInteger(v.score)) return null;
  return { id: v.id, name, color: v.color, score: clamp(v.score, -MAX_SCORE, MAX_SCORE) };
}

function turnEntry(v: unknown): TurnEntry | null {
  if (!isDict(v) || typeof v.card !== 'string' || !v.card || v.card.length > MAX_CARD_NAME) return null;
  if (!isResult(v.result) || !isInt(v.delta, -2, 2)) return null;
  if (v.golden !== undefined && typeof v.golden !== 'boolean') return null;
  return { card: v.card, result: v.result, delta: v.delta, ...(v.golden === true ? { golden: true } : {}) };
}

function timer(v: unknown): TimerState | null {
  if (!isDict(v)) return null;
  const { endsAt, remainingMs } = v;
  if (endsAt !== null && (typeof endsAt !== 'number' || !Number.isFinite(endsAt))) return null;
  if (typeof remainingMs !== 'number' || !Number.isFinite(remainingMs) || remainingMs < 0) return null;
  return { endsAt: endsAt as number | null, remainingMs: Math.min(remainingMs, MAX_REMAINING_MS) };
}

/** A game state that is safe to store, send and render; null when it isn't one. */
export function sanitizeState(raw: unknown): GameState | null {
  if (!isDict(raw) || raw.version !== 2) return null;
  if (!PHASES.includes(raw.phase as Phase)) return null;
  const phase = raw.phase as Phase;

  if (!Array.isArray(raw.teams) || raw.teams.length > MAX_TEAMS) return null;
  const teams: Team[] = [];
  for (const t of raw.teams) {
    const ok = team(t);
    if (!ok || teams.some((x) => x.id === ok.id)) return null;
    teams.push(ok);
  }
  // Past the lobby every screen shows "the team whose turn it is".
  if (phase !== 'lobby' && teams.length === 0) return null;

  // Settings saved by an older build may miss a field; the defaults fill it in.
  const patch = settingsPatch(raw.settings ?? {}, false);
  if (!patch) return null;
  const settings: Settings = { ...DEFAULT_SETTINGS, ...patch };

  const deck = cardNames(raw.deck, MAX_DECK);
  const golden = cardNames(raw.golden ?? [], MAX_DECK);
  if (!deck || !golden) return null;

  if (!isInt(raw.cursor, 0, Number.MAX_SAFE_INTEGER) || !isInt(raw.round, 1, MAX_ROUNDS + 1)) return null;
  if (!isInt(raw.teamIndex, 0, Math.max(0, teams.length - 1))) return null;

  if (!Array.isArray(raw.turn) || raw.turn.length > MAX_TURN_ENTRIES) return null;
  const turn: TurnEntry[] = [];
  for (const e of raw.turn) {
    const ok = turnEntry(e);
    if (!ok) return null;
    turn.push(ok);
  }

  const clock = timer(raw.timer);
  if (!clock) return null;

  return { version: 2, phase, teams, settings, deck, golden, cursor: raw.cursor, round: raw.round, teamIndex: raw.teamIndex, turn, timer: clock };
}

/** An action exactly as the reducer expects it; null for anything else. */
export function sanitizeAction(raw: unknown): Action | null {
  if (!isDict(raw) || typeof raw.type !== 'string') return null;
  switch (raw.type) {
    case 'addTeam': {
      const name = cleanName(raw.name);
      return name ? { type: 'addTeam', name } : null;
    }
    case 'renameTeam': {
      const name = cleanName(raw.name);
      return name && isId(raw.id) ? { type: 'renameTeam', id: raw.id, name } : null;
    }
    case 'removeTeam':
    case 'cycleColor':
      return isId(raw.id) ? { type: raw.type, id: raw.id } : null;
    case 'adjustScore':
      return isId(raw.id) && isInt(raw.delta, -100, 100) ? { type: 'adjustScore', id: raw.id, delta: raw.delta } : null;
    case 'updateSettings': {
      const patch = settingsPatch(raw.patch, true);
      return patch ? { type: 'updateSettings', patch } : null;
    }
    case 'startGame': {
      const deck = cardNames(raw.deck, MAX_DECK);
      const golden = raw.golden === undefined ? [] : cardNames(raw.golden, MAX_DECK);
      return deck && golden ? { type: 'startGame', deck, golden } : null;
    }
    case 'beginTurn':
    case 'pause':
    case 'resume':
      return typeof raw.now === 'number' && Number.isFinite(raw.now) ? { type: raw.type, now: raw.now } : null;
    case 'mark':
      return isResult(raw.result) ? { type: 'mark', result: raw.result } : null;
    case 'toggleEntry':
      return isInt(raw.index, 0, MAX_TURN_ENTRIES) ? { type: 'toggleEntry', index: raw.index } : null;
    case 'undo':
    case 'timeUp':
    case 'nextTurn':
    case 'endGame':
    case 'playAgain':
    case 'reset':
      return { type: raw.type };
    default:
      return null;
  }
}
