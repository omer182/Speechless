// The production server: serves the built site and runs phone-remote rooms over Socket.IO.
//   npm run dev:server   (port 3001; Vite proxies /socket.io to it)
//   node dist-server/index.mjs   (port 3000, what the Docker image runs)
import { existsSync } from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import sirv from 'sirv';
import { Server, type Socket } from 'socket.io';
import { CODE_PATTERN, type ClientToServer, type Role, type ServerToClient } from '../src/net/protocol';
import { allow, hasRoom, ipKey, sweepLimits } from './limits';
import { createRooms } from './rooms';

const PORT = Number(process.env.PORT ?? (process.env.NODE_ENV === 'production' ? 3000 : 3001));
const DIST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../dist');

interface SocketData {
  code?: string;
  role?: Role;
}
type Client = Socket<ClientToServer, ServerToClient, Record<string, never>, SocketData>;

// Ceilings no real game night comes near. They only stop one visitor from tying up the server.
const MAX_SOCKETS_PER_IP = 40;
const JOINS_PER_MINUTE = 60; // per connection; a phone waiting out a restart retries every 2 s
const FAILED_JOINS = 600; // per address per 5 minutes, then wrong codes aren't even looked up
const KNOWN_CODE_MS = 12 * 60 * 60 * 1000; // how long an address is remembered as having been in a room
const MAX_KNOWN = 5000;
const ROOMS_OPENED = 10; // per address per 10 minutes
const ACTIONS_PER_2S = 60; // per connection

// Fingerprinted build output never changes; everything else (index.html, sounds, icons) revalidates.
const site = existsSync(DIST)
  ? sirv(DIST, {
      single: true,
      etag: true,
      setHeaders: (res, pathname) =>
        res.setHeader('Cache-Control', pathname.startsWith('/assets/') ? 'public, max-age=31536000, immutable' : 'no-cache'),
    })
  : null;

const http = createServer((req, res) => {
  if (req.url === '/healthz') {
    res.writeHead(200, { 'Content-Type': 'text/plain' }).end('ok');
    return;
  }
  if (site) site(req, res, () => void res.writeHead(404).end());
  else res.writeHead(404).end('Run `npm run build` first, or use the Vite dev server.');
});

const io = new Server<ClientToServer, ServerToClient, Record<string, never>, SocketData>(http, {
  // Game states are a few KB; this is plenty and stops abuse.
  maxHttpBufferSize: 256 * 1024,
});
const rooms = createRooms();

const remotesIn = (code: string) => {
  let n = 0;
  for (const s of io.sockets.adapter.rooms.get(code) ?? []) if (io.sockets.sockets.get(s)?.data.role === 'remote') n++;
  return n;
};
const announcePresence = (code: string) => io.to(code).emit('presence', { remotes: remotesIn(code) });

/**
 * The visitor's address: Cloudflare's header in production, the socket's own address otherwise.
 * IPv6 is counted by /64.
 */
const ipOf = (socket: Client) => {
  const cf = socket.handshake.headers['cf-connecting-ip'];
  return ipKey(typeof cf === 'string' && /^[0-9a-fA-F:.]{3,45}$/.test(cf) ? cf : socket.handshake.address);
};

const socketsPerIp = new Map<string, number>();

// Rooms an address was really in. Asking for one of those again after it's gone (phones waiting
// for their TV to come back) isn't guessing, so it doesn't count as a wrong code.
const knownCodes = new Map<string, number>();
const remember = (ip: string, code: string) => {
  const key = `${ip} ${code}`;
  knownCodes.delete(key);
  if (knownCodes.size >= MAX_KNOWN) knownCodes.delete(knownCodes.keys().next().value!);
  knownCodes.set(key, Date.now() + KNOWN_CODE_MS);
};
const wasIn = (ip: string, code: string | undefined) => code !== undefined && (knownCodes.get(`${ip} ${code}`) ?? 0) > Date.now();

/** A room with nobody connected starts its grace period; anyone coming back cancels it. */
const noteOccupancy = (code: string) => rooms.occupied(code, (io.sockets.adapter.rooms.get(code)?.size ?? 0) > 0);

const leave = (socket: Client) => {
  const { code } = socket.data;
  if (!code) return;
  socket.leave(code);
  socket.data = {};
  noteOccupancy(code);
  announcePresence(code);
};

/** Socket.IO doesn't catch what a handler throws, and an uncaught error would stop the server. */
const safe = <A extends unknown[]>(name: string, fn: (...args: A) => void) => (...args: A) => {
  try {
    fn(...args);
  } catch (e) {
    console.error(`${name} handler failed:`, e);
  }
};

io.on('connection', (socket: Client) => {
  const ip = ipOf(socket);
  // Counted here, with the matching decrement registered in the same breath, so it can't drift.
  const open = socketsPerIp.get(ip) ?? 0;
  if (open >= MAX_SOCKETS_PER_IP) {
    socket.disconnect(true);
    return;
  }
  socketsPerIp.set(ip, open + 1);
  socket.on('disconnect', () => {
    const left = (socketsPerIp.get(ip) ?? 1) - 1;
    if (left > 0) socketsPerIp.set(ip, left);
    else socketsPerIp.delete(ip);
  });

  socket.on('join', safe('join', (req, ack) => {
    if (typeof ack !== 'function') return;
    if (!allow(`join:${socket.id}`, JOINS_PER_MINUTE, 60_000)) return ack({ ok: false, error: 'busy' });
    if (!req || typeof req !== 'object' || (req.role !== 'screen' && req.role !== 'remote')) return ack({ ok: false, error: 'bad-request' });
    leave(socket);

    const code = typeof req.code === 'string' ? req.code.toUpperCase() : undefined;
    if (code !== undefined && !CODE_PATTERN.test(code)) return ack({ ok: false, error: 'not-found' });
    let room = code ? rooms.get(code) : undefined;
    let replaced = false;

    if (req.role === 'remote') {
      // Guessing codes gets slow fast: after enough misses an address isn't told anything.
      const returning = wasIn(ip, code);
      if (!returning && !hasRoom(`miss:${ip}`, FAILED_JOINS)) return ack({ ok: false, error: 'not-found' });
      if (!room) {
        if (!returning) allow(`miss:${ip}`, FAILED_JOINS, 5 * 60_000);
        return ack({ ok: false, error: 'not-found' });
      }
    } else if (room && rooms.admit(room, req.token, req.tokens === true)) {
      // The screen that opened this room, back after a reload or a network drop. (Or, for a room
      // opened by a page from before tokens, any screen with its code, as it always was.)
      if (req.force) {
        if (!rooms.replace(room, req.snapshot)) return ack({ ok: false, error: 'bad-request' });
        replaced = true;
      }
    } else {
      // A new room; one this server forgot (restart or long break), rebuilt from the screen's game
      // under its old code; or a code now held by another screen, in which case this one gets a
      // fresh code instead of the other screen's room.
      if (!allow(`open:${ip}`, ROOMS_OPENED, 10 * 60_000)) return ack({ ok: false, error: 'busy' });
      // A page from before tokens can't keep one, so its room is marked legacy.
      const legacy = req.tokens !== true;
      const opened = room
        ? rooms.open(req.snapshot, undefined, undefined, legacy)
        : rooms.open(req.snapshot, code, typeof req.token === 'string' ? req.token : undefined, legacy);
      if (!opened) return ack({ ok: false, error: rooms.full() ? 'busy' : 'bad-request' });
      room = opened;
    }

    socket.data = { code: room.code, role: req.role };
    socket.join(room.code);
    remember(ip, room.code);
    noteOccupancy(room.code);
    ack({
      ok: true,
      code: room.code,
      state: room.state,
      serverNow: Date.now(),
      remotes: remotesIn(room.code),
      ...(req.role === 'screen' && { token: room.token }),
    });
    announcePresence(room.code);
    // A forced screen state is news to anyone else already in the room.
    if (replaced) socket.to(room.code).emit('state', { state: room.state, serverNow: Date.now() });
  }));

  socket.on('action', safe('action', (msg) => {
    const { code, role } = socket.data;
    const room = code ? rooms.get(code) : undefined;
    if (!room || !role || !msg || typeof msg !== 'object' || typeof msg.id !== 'string') return;
    // An action that isn't applied is still answered, so its sender stops holding it as
    // "not confirmed yet" (a screen with unconfirmed taps overwrites the room when it reconnects).
    const settle = () => socket.emit('state', { state: room.state, serverNow: Date.now(), ...(msg.id.length <= 64 && { applied: msg.id }) });
    if (!allow(`act:${socket.id}`, ACTIONS_PER_2S, 2000)) return settle();
    const res = rooms.apply(room, msg.id, msg.action, role);
    if (!res.ok) return settle();
    if (res.duplicate) socket.emit('state', { state: room.state, serverNow: Date.now(), applied: msg.id });
    else io.to(room.code).emit('state', { state: room.state, serverNow: Date.now(), applied: msg.id });
  }));

  socket.on('cue', safe('cue', (cue) => {
    const { code } = socket.data;
    if (!code || !cue || cue.type !== 'go') return;
    if (!allow(`act:${socket.id}`, ACTIONS_PER_2S, 2000)) return;
    socket.to(code).emit('cue', { type: 'go' });
  }));

  socket.on('leave', safe('leave', () => leave(socket)));
  socket.on('disconnect', safe('disconnect', () => {
    const { code } = socket.data;
    if (!code) return;
    noteOccupancy(code);
    announcePresence(code);
  }));
});

setInterval(() => {
  rooms.sweep();
  sweepLimits();
  for (const [key, until] of knownCodes) if (until <= Date.now()) knownCodes.delete(key);
}, 60 * 1000).unref();

// Last line of defence: log it and keep the games that are running alive.
process.on('uncaughtException', (e) => console.error('uncaught exception:', e));
process.on('unhandledRejection', (e) => console.error('unhandled rejection:', e));

http.listen(PORT, () => console.log(`speechless listening on :${PORT}${site ? '' : ' (no build found; API only)'}`));
