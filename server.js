'use strict';

const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const express = require('express');
const { WebSocketServer } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const MAX_CLIENTS_PER_ROOM = 16;
const ROOM_TTL_MS = 3 * 60 * 60 * 1000;

const app = express();
app.disable('x-powered-by');
app.use(express.static(path.join(__dirname, 'public')));

app.get('/api/config', (req, res) => {
  const iceServers = [
    {
      urls: [
        'stun:stun.cloudflare.com:3478',
        'stun:stun.sipnet.ru:3478',
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
      ],
    },
  ];
  if (process.env.TURN_URL) {
    iceServers.push({
      urls: process.env.TURN_URL.split(',').map((s) => s.trim()).filter(Boolean),
      username: process.env.TURN_USER || '',
      credential: process.env.TURN_PASS || '',
    });
  }
  res.json({ iceServers });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, maxPayload: 128 * 1024 });

const rooms = new Map();

function createRoom(id) {
  return {
    id,
    state: { video: null, playing: false, position: 0, updatedAt: Date.now() },
    clients: new Map(),
    emptySince: null,
    chat: [],
  };
}

function getRoom(id) {
  let room = rooms.get(id);
  if (!room) {
    room = createRoom(id);
    rooms.set(id, room);
  }
  return room;
}

app.get('/api/status', (req, res) => {
  const token = process.env.ADMIN_TOKEN;
  if (!token) {
    res.status(404).json({ error: 'Not found' });
    return;
  }
  if (req.query.token !== token) {
    res.status(403).json({ error: 'Forbidden' });
    return;
  }

  const roomList = [];
  let totalClients = 0;
  for (const room of rooms.values()) {
    if (room.clients.size === 0) continue;
    const clients = [...room.clients.values()].map((client) => ({
      name: client.name,
      mic: Boolean(client.mic),
      muted: Boolean(client.muted),
    }));
    totalClients += clients.length;
    roomList.push({
      id: room.id,
      clients,
      video: room.state.video,
      playing: room.state.playing,
    });
  }

  res.json({
    totalClients,
    rooms: roomList,
    uptimeSeconds: Math.round(process.uptime()),
    now: new Date().toISOString(),
  });
});

const metaCache = new Map();
let vkTokenCache = { token: null, expiresAt: 0 };

app.get('/api/meta', async (req, res) => {
  const provider = String(req.query.provider || '');
  const id = String(req.query.id || '');
  const oid = String(req.query.oid || '');
  const kind = String(req.query.kind || '');
  const videoHash = String(req.query.hash || '');
  const key = `${provider}:${kind}:${oid}:${id}:${videoHash}`;

  const cached = metaCache.get(key);
  if (cached && Date.now() - cached.at < 60 * 60 * 1000) {
    res.json({ title: cached.title });
    return;
  }

  let title = null;
  const signal = AbortSignal.timeout(6000);

  try {
    if (provider === 'rutube' && /^[0-9a-f]{32}$/i.test(id)) {
      const response = await fetch(`https://rutube.ru/api/video/${id}/`, {
        signal,
        headers: { 'User-Agent': 'Mozilla/5.0' },
      });
      if (response.ok) {
        const data = await response.json();
        title = data.title || null;
      }
    } else if (provider === 'twitch') {
      const query = kind === 'channel'
        ? `{ user(login:${JSON.stringify(id)}){ displayName stream { title } } }`
        : `{ video(id:${JSON.stringify(id)}){ title } }`;
      const response = await fetch('https://gql.twitch.tv/gql', {
        method: 'POST',
        signal,
        headers: {
          'Client-ID': 'kimne78kx3ncx6brgo4mv6wki5h1ko',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ query }),
      });
      if (response.ok) {
        const data = await response.json();
        title = kind === 'channel'
          ? data.data?.user?.stream?.title || data.data?.user?.displayName || null
          : data.data?.video?.title || null;
      }
    } else if (provider === 'vk' && oid && id) {
      if (!vkTokenCache.token || Date.now() > vkTokenCache.expiresAt - 60000) {
        const tokenResponse = await fetch(
          'https://api.vk.com/method/auth.getAnonymToken?v=5.291&client_id=6287487&client_secret=QbYic1K3lEV5kTGiqlq2',
          { signal, headers: { 'User-Agent': 'Mozilla/5.0' } },
        );
        if (tokenResponse.ok) {
          const tokenData = await tokenResponse.json();
          const token = tokenData?.response?.token;
          const expiresAt = Number(tokenData?.response?.expired_at) * 1000;
          if (token) {
            vkTokenCache = { token, expiresAt: expiresAt || Date.now() + 60 * 60 * 1000 };
          }
        }
      }

      if (vkTokenCache.token) {
        const body = new URLSearchParams({
          owner_id: oid,
          video_id: id,
          hash: videoHash,
          partner_name: '',
          ref_url: '',
          track_code: '',
          access_token: vkTokenCache.token,
        });
        const response = await fetch(
          'https://api.vk.ru/method/video.getEmbed?v=5.291&client_id=6287487&vk_platform=vkvideo',
          {
            method: 'POST',
            signal,
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded',
              Origin: 'https://vk.com',
              Referer: 'https://vk.com/',
              'User-Agent': 'Mozilla/5.0',
            },
            body,
          },
        );
        if (response.ok) {
          const data = await response.json();
          title = data?.response?.video?.title || null;
        }
      }
    } else if (provider === 'youtube' && /^[\w-]{11}$/.test(id)) {
      const videoUrl = `https://www.youtube.com/watch?v=${id}`;
      const response = await fetch(
        `https://www.youtube.com/oembed?url=${encodeURIComponent(videoUrl)}&format=json`,
        { signal, headers: { 'User-Agent': 'Mozilla/5.0' } },
      );
      if (response.ok) {
        const data = await response.json();
        title = data.title || null;
      }
    }
  } catch {
    /* провайдер недоступен — вернём null */
  }

  title = title ? String(title).trim().slice(0, 200) : null;
  metaCache.set(key, { title, at: Date.now() });
  if (metaCache.size > 500) {
    metaCache.delete(metaCache.keys().next().value);
  }
  res.json({ title });
});

const ROULETTE_TYPES = {
  movie: 'movie',
  series: 'tv-series',
  anime: 'anime',
  cartoon: 'cartoon',
};

async function fetchRoulette(filters = {}) {
  const token = process.env.POISKKINO_TOKEN;
  if (!token) {
    const error = new Error('Токен Kinopoisk не настроен на сервере.');
    error.status = 500;
    throw error;
  }

  const type = ROULETTE_TYPES[String(filters.type || 'movie')] || 'movie';
  const genre = String(filters.genre || '').trim().slice(0, 50);
  const yearFrom = Number(filters.yearFrom);
  const yearTo = Number(filters.yearTo);
  const rating = Number(filters.rating);

  const params = new URLSearchParams();
  params.set('type', type);
  params.set('notNullFields', 'poster.url');

  if (genre) params.set('genres.name', genre);

  if (Number.isFinite(yearFrom) || Number.isFinite(yearTo)) {
    const from = Number.isFinite(yearFrom) ? Math.max(1900, Math.min(2030, yearFrom)) : 1900;
    const to = Number.isFinite(yearTo) ? Math.max(1900, Math.min(2030, yearTo)) : 2030;
    params.set('year', `${Math.min(from, to)}-${Math.max(from, to)}`);
  }

  if (Number.isFinite(rating) && rating > 0) {
    params.set('rating.kp', `${Math.min(10, rating)}-10`);
  }

  let response;
  try {
    response = await fetch(`https://api.poiskkino.dev/v1.4/movie/random?${params.toString()}`, {
      headers: { 'X-API-KEY': token },
      signal: AbortSignal.timeout(12000),
    });
  } catch {
    const error = new Error('Kinopoisk API не отвечает.');
    error.status = 502;
    throw error;
  }

  if (!response.ok) {
    let message = 'Kinopoisk API ответил ошибкой.';
    let status = 502;
    if (response.status === 401 || response.status === 403) {
      message = 'Kinopoisk не принял токен.';
    } else if (response.status === 404) {
      message = 'По этим фильтрам ничего не нашлось. Ослабьте условия.';
      status = 404;
    }
    const error = new Error(message);
    error.status = status;
    throw error;
  }

  const movie = await response.json();
  const poster = movie.poster?.url || movie.poster?.previewUrl || '';
  const description = String(movie.shortDescription || movie.description || '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);

  return {
    id: movie.id || null,
    title: movie.name || movie.alternativeName || 'Без названия',
    original: movie.alternativeName || movie.enName || '',
    year: movie.year || null,
    rating: Number.isFinite(Number(movie.rating?.kp)) ? Number(movie.rating.kp) : null,
    genres: Array.isArray(movie.genres)
      ? movie.genres.map((genreItem) => genreItem.name).filter(Boolean).slice(0, 5)
      : [],
    description,
    poster,
    isSeries: Boolean(movie.isSeries),
    ageRating: movie.ageRating || null,
  };
}

async function handleRoulette(ws, room, msg) {
  const now = Date.now();
  if (ws.lastRouletteAt && now - ws.lastRouletteAt < 1500) {
    send(ws, { type: 'roulette-error', message: 'Слишком часто. Подождите секунду.' });
    return;
  }
  ws.lastRouletteAt = now;

  const filters = msg.filters && typeof msg.filters === 'object' ? msg.filters : {};
  try {
    const result = await fetchRoulette(filters);
    broadcast(room, { type: 'roulette', result, by: ws.name });
  } catch (error) {
    send(ws, { type: 'roulette-error', message: error.message || 'Не получилось подобрать.' });
  }
}

app.get('/api/roulette', async (req, res) => {
  try {
    const result = await fetchRoulette({
      type: req.query.type,
      genre: req.query.genre,
      yearFrom: req.query.yearFrom,
      yearTo: req.query.yearTo,
      rating: req.query.rating,
    });
    res.json(result);
  } catch (error) {
    res.status(error.status || 502).json({ error: error.message || 'Не получилось подобрать.' });
  }
});

function snapshot(state) {
  const position = state.playing
    ? state.position + (Date.now() - state.updatedAt) / 1000
    : state.position;
  return { video: state.video, playing: state.playing, position: Math.max(0, position) };
}

function publicPeer(client) {
  return { id: client.id, name: client.name, mic: !!client.mic, muted: !!client.muted };
}

function send(ws, message) {
  if (ws.readyState === 1) ws.send(JSON.stringify(message));
}

function broadcast(room, message, exceptId) {
  const data = JSON.stringify(message);
  for (const client of room.clients.values()) {
    if (client.id === exceptId) continue;
    if (client.readyState === 1) client.send(data);
  }
}

function cleanRoomId(raw) {
  if (typeof raw !== 'string') return '';
  return raw.trim().toLowerCase().slice(0, 32);
}

function cleanName(raw) {
  if (typeof raw !== 'string') return 'Гость';
  const name = raw.replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, 24);
  return name || 'Гость';
}

function sanitizeVideo(video) {
  if (!video || typeof video !== 'object') return null;
  if (video.provider === 'youtube') {
    if (/^[\w-]{11}$/.test(String(video.id))) {
      return { provider: 'youtube', id: String(video.id) };
    }
    const list = typeof video.list === 'string'
      ? video.list.trim().replace(/\s+/g, ' ').slice(0, 120)
      : '';
    if (video.listType === 'search' && list) {
      return { provider: 'youtube', listType: 'search', list };
    }
    return null;
  }
  if (video.provider === 'vk') {
    const oid = String(video.oid ?? '');
    const id = String(video.id ?? '');
    if (!/^-?\d{1,20}$/.test(oid) || !/^\d{1,20}$/.test(id)) return null;
    const result = { provider: 'vk', oid, id };
    if (typeof video.hash === 'string' && /^[\w-]{1,80}$/.test(video.hash)) result.hash = video.hash;
    return result;
  }
  if (video.provider === 'rutube' && /^[0-9a-f]{32}$/i.test(String(video.id))) {
    return { provider: 'rutube', id: String(video.id).toLowerCase() };
  }
  if (video.provider === 'twitch') {
    const id = String(video.id || '');
    if (video.kind === 'channel' && /^[a-z0-9_]{1,25}$/i.test(id)) {
      return { provider: 'twitch', kind: 'channel', id: id.toLowerCase() };
    }
    if (video.kind === 'video' && /^\d{1,20}$/.test(id)) {
      return { provider: 'twitch', kind: 'video', id };
    }
    return null;
  }
  return null;
}

function leaveRoom(ws) {
  const room = ws.room;
  if (!room) return;
  room.clients.delete(ws.id);
  ws.room = null;
  if (room.clients.size === 0) room.emptySince = Date.now();
  broadcast(room, { type: 'peer-left', id: ws.id });
}

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  ws.id = crypto.randomBytes(4).toString('hex');
  ws.room = null;
  ws.name = 'Гость';
  ws.mic = false;
  ws.muted = false;
  ws.lastRouletteAt = 0;

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(String(raw));
    } catch {
      return;
    }
    if (!msg || typeof msg.type !== 'string') return;

    if (msg.type === 'hello') {
      const roomId = cleanRoomId(msg.room) || 'lobby';
      const room = getRoom(roomId);
      if (room.clients.size >= MAX_CLIENTS_PER_ROOM) {
        send(ws, { type: 'error', message: 'В комнате уже максимум 16 человек.' });
        return;
      }
      leaveRoom(ws);
      ws.name = cleanName(msg.name);
      ws.room = room;
      room.emptySince = null;
      room.clients.set(ws.id, ws);

      const state = snapshot(room.state);
      const peers = [...room.clients.values()]
        .filter((client) => client.id !== ws.id)
        .map(publicPeer);

      send(ws, {
        type: 'welcome',
        id: ws.id,
        room: roomId,
        name: ws.name,
        peers,
        chat: room.chat.slice(-50),
        ...state,
      });
      broadcast(room, { type: 'peer-joined', peer: publicPeer(ws) }, ws.id);
      return;
    }

    const room = ws.room;
    if (!room) return;

    if (msg.type === 'load') {
      const video = sanitizeVideo(msg.video);
      if (!video) {
        send(ws, { type: 'error', message: 'Не понял ссылку на видео.' });
        return;
      }
      room.state = { video, playing: false, position: 0, updatedAt: Date.now() };
      broadcast(room, { type: 'sync', ...snapshot(room.state), action: 'load', by: ws.name });
      return;
    }

    if (msg.type === 'control') {
      const state = room.state;
      if (!state.video) return;
      const action = msg.action;
      if (!['play', 'pause', 'seek'].includes(action)) return;

      const requested = Number(msg.position);
      const projected = state.playing
        ? Math.max(0, state.position + (Date.now() - state.updatedAt) / 1000)
        : state.position;
      const position = Number.isFinite(requested)
        ? Math.max(0, Math.min(requested, 60 * 60 * 24))
        : projected;

      if (action === 'play') {
        state.position = position;
        state.playing = true;
        state.updatedAt = Date.now();
      } else if (action === 'pause') {
        state.position = position;
        state.playing = false;
        state.updatedAt = Date.now();
      } else {
        state.position = position;
        state.updatedAt = Date.now();
      }

      broadcast(room, {
        type: 'sync',
        ...snapshot(state),
        action,
        by: ws.name,
      });
      return;
    }

    if (msg.type === 'presence') {
      ws.mic = !!msg.mic;
      ws.muted = !!msg.muted;
      broadcast(room, { type: 'peer-state', id: ws.id, mic: ws.mic, muted: ws.muted });
      return;
    }

    if (msg.type === 'roulette') {
      handleRoulette(ws, room, msg);
      return;
    }

    if (msg.type === 'chat') {
      const raw = typeof msg.text === 'string' ? msg.text : '';
      const text = raw.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 500);
      if (!text) return;

      const now = Date.now();
      if (ws.lastChatAt && now - ws.lastChatAt < 400) return;
      ws.lastChatAt = now;

      const entry = {
        id: crypto.randomBytes(4).toString('hex'),
        name: ws.name,
        text,
        at: now,
      };
      room.chat.push(entry);
      if (room.chat.length > 50) room.chat.splice(0, room.chat.length - 50);
      broadcast(room, { type: 'chat', message: entry });
      return;
    }

    if (msg.type === 'voice') {
      const target = room.clients.get(String(msg.target || ''));
      if (!target || target === ws) return;
      const data = msg.data;
      if (!data || typeof data !== 'object') return;
      send(target, { type: 'voice', from: ws.id, data });
    }
  });

  ws.on('close', () => leaveRoom(ws));
  ws.on('error', () => leaveRoom(ws));
});

const keepAlive = setInterval(() => {
  for (const ws of wss.clients) {
    if (ws.isAlive === false) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    try {
      ws.ping();
    } catch {
      /* ignore */
    }
  }
}, 25_000);
wss.on('close', () => clearInterval(keepAlive));

const cleanup = setInterval(() => {
  const cutoff = Date.now() - ROOM_TTL_MS;
  for (const [id, room] of rooms) {
    if (room.clients.size === 0 && room.emptySince && room.emptySince < cutoff) {
      rooms.delete(id);
    }
  }
}, 10 * 60 * 1000);
cleanup.unref();

server.listen(PORT, '0.0.0.0', () => {
  console.log(`Синхрон запущен: http://localhost:${PORT}`);
  console.log('Друзьям за пределами домашней сети нужен туннель — см. README.md');
});
