'use strict';

/* ------------------------------------------------------------------ */
/*  Утилиты                                                            */
/* ------------------------------------------------------------------ */

const $ = (sel, root = document) => root.querySelector(sel);

const now = () => performance.now();
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

function fmtTime(seconds) {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const mm = h ? String(m).padStart(2, '0') : String(m);
  return `${h ? `${h}:` : ''}${mm}:${String(s).padStart(2, '0')}`;
}

function toast(message, ms = 2800) {
  const box = document.createElement('div');
  box.className = 'toast';
  box.textContent = message;
  $('#toasts').append(box);
  requestAnimationFrame(() => box.classList.add('show'));
  setTimeout(() => {
    box.classList.remove('show');
    setTimeout(() => box.remove(), 300);
  }, ms);
}

function nameHash(name) {
  let hash = 0;
  for (const char of String(name)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return hash;
}

function randomRoom() {
  return Math.random().toString(36).slice(2, 8);
}

/* ------------------------------------------------------------------ */
/*  Состояние                                                          */
/* ------------------------------------------------------------------ */

const state = {
  ws: null,
  manualClose: false,
  reconnectTimer: null,
  connectTimer: null,
  wakeNotified: false,
  id: null,
  room: '',
  name: '',
  peers: new Map(),
  video: null,
  playing: false,
  anchorPos: 0,
  anchorAt: now(),
  suppressUntil: 0,
  pendingSync: false,
  pendingSince: 0,
  player: null,
  duration: 0,
  dragging: false,
  volume: clamp(Number(localStorage.getItem('synchro-volume') ?? '1'), 0, 1),
  videoMuted: false,
  mic: { stream: null, on: false },
  deafened: false,
  audioBlockedNotified: false,
  voiceVolumes: new Map(),
  history: [],
  titleRequests: new Set(),
  roulettePending: false,
  rouletteTimer: null,
  pcs: new Map(),
  iceServers: [{ urls: 'stun:stun.l.google.com:19302' }],
  audioUnlocked: false,
};

let noteTimer = null;
let lastProgressSample = null;
let lastDriftSeekAt = 0;

/* ------------------------------------------------------------------ */
/*  Разбор ссылок                                                      */
/* ------------------------------------------------------------------ */

const YT_ID = /^[\w-]{11}$/;
const RUTUBE_ID = /^[0-9a-f]{32}$/i;

function parseVideoUrl(raw) {
  let value = String(raw || '').trim();
  if (!value) return null;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) value = `https://${value}`;

  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }

  const host = url.hostname.toLowerCase().replace(/^www\./, '');

  if (host === 'youtu.be') {
    const id = url.pathname.split('/').filter(Boolean)[0];
    return id && YT_ID.test(id) ? { provider: 'youtube', id } : null;
  }

  if (host.endsWith('youtube.com') || host === 'youtube-nocookie.com') {
    let id = url.searchParams.get('v');
    if (!id) {
      const match = url.pathname.match(/\/(?:shorts|live|embed)\/([\w-]{11})/);
      if (match) id = match[1];
    }
    return id && YT_ID.test(id) ? { provider: 'youtube', id } : null;
  }

  if (host === 'twitch.tv' || host.endsWith('.twitch.tv')) {
    if (host === 'clips.twitch.tv') return null;

    if (host === 'player.twitch.tv') {
      const channel = url.searchParams.get('channel');
      const video = url.searchParams.get('video');
      if (channel && /^[a-z0-9_]{1,25}$/i.test(channel)) {
        return { provider: 'twitch', kind: 'channel', id: channel.toLowerCase() };
      }
      if (video && /^\d{1,20}$/.test(video)) {
        return { provider: 'twitch', kind: 'video', id: video };
      }
      return null;
    }

    const parts = url.pathname.split('/').filter(Boolean);
    const videoIndex = parts.findIndex((part) => part === 'videos' || part === 'video');
    if (videoIndex !== -1) {
      const videoId = parts.slice(videoIndex + 1).find((part) => /^\d{1,20}$/.test(part));
      if (videoId) return { provider: 'twitch', kind: 'video', id: videoId };
    }

    const reserved = new Set([
      'directory', 'settings', 'downloads', 'subscriptions', 'wallet', 'drops',
      'friends', 'inventory', 'search', 'turbo', 'jobs', 'store', 'p',
    ]);
    if (parts[0] && /^[a-z0-9_]{1,25}$/i.test(parts[0]) && !reserved.has(parts[0].toLowerCase())) {
      return { provider: 'twitch', kind: 'channel', id: parts[0].toLowerCase() };
    }
    return null;
  }

  if (host === 'vk.com' || host === 'vk.ru' || host === 'vkvideo.ru' || host.endsWith('.vk.com') || host.endsWith('.vkvideo.ru')) {
    if (url.pathname === '/video_ext.php') {
      const oid = url.searchParams.get('oid');
      const id = url.searchParams.get('id');
      const hash = url.searchParams.get('hash');
      if (oid && /^-?\d+$/.test(oid) && id && /^\d+$/.test(id)) {
        const video = { provider: 'vk', oid, id };
        if (hash) video.hash = hash;
        return video;
      }
      return null;
    }
    const match = url.pathname.match(/\/video(-?\d+)_(\d+)/);
    if (match) {
      const video = { provider: 'vk', oid: match[1], id: match[2] };
      const hash = url.searchParams.get('hash');
      if (hash) video.hash = hash;
      return video;
    }
    return null;
  }

  if (host === 'rutube.ru' || host.endsWith('.rutube.ru')) {
    const match = url.pathname.match(/\/(?:video|play\/embed|shorts)\/([0-9a-f]{32})/i);
    return match ? { provider: 'rutube', id: match[1].toLowerCase() } : null;
  }

  return null;
}

function videoKey(video) {
  if (!video) return '';
  return `${video.provider}:${video.kind ?? ''}:${video.oid ?? ''}:${video.id ?? ''}:${video.listType ?? ''}:${video.list ?? ''}`;
}

const PROVIDER_LABELS = {
  youtube: 'YouTube',
  vk: 'VK',
  rutube: 'Rutube',
  twitch: 'Twitch',
};

function historyLabel(video) {
  if (!video) return '';
  if (video.provider === 'youtube') {
    if (video.id) return video.id;
    if (video.list) return `Поиск: ${video.list}`;
    return 'YouTube';
  }
  if (video.provider === 'vk') return `${video.oid}_${video.id}`;
  if (video.provider === 'rutube') return `${String(video.id).slice(0, 10)}…`;
  if (video.provider === 'twitch') return video.kind === 'channel' ? video.id : `VOD ${video.id}`;
  return String(video.id || '');
}

function loadHistory() {
  try {
    const saved = JSON.parse(localStorage.getItem('synchro-history') || '[]');
    if (Array.isArray(saved)) {
      state.history = saved
        .filter((item) => item && item.video && item.video.provider && item.video.id)
        .slice(0, 20);
      for (const item of state.history) {
        if (!item.title) resolveHistoryTitle(item.video);
      }
    }
  } catch {
    state.history = [];
  }
}

function saveHistory() {
  try {
    localStorage.setItem('synchro-history', JSON.stringify(state.history.slice(0, 20)));
  } catch {
    /* ignore */
  }
}

function recordHistory(video, by) {
  if (!video) return;
  const key = videoKey(video);
  state.history = state.history.filter((item) => videoKey(item.video) !== key);
  state.history.unshift({ video, by: by || '', at: Date.now() });
  state.history = state.history.slice(0, 20);
  saveHistory();
  renderHistory();
  resolveHistoryTitle(video);
}

const PROVIDER_ICONS = {
  youtube: '<svg viewBox="0 0 24 24"><rect x="1.5" y="4.5" width="21" height="15" rx="4" fill="#FF0000"/><path d="M10 8.7v6.6l5.8-3.3z" fill="#fff"/></svg>',
  twitch: '<svg viewBox="0 0 24 24"><path fill="#9146FF" d="M4 0 1 3v18h6v3h3l3-3h5l5-5V0H4zm17 15-3 3h-6l-3 3v-3H4V2h17v13z"/><path fill="#9146FF" d="M11 6h2v6h-2zm5 0h2v6h-2z"/></svg>',
  vk: '<svg viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0077FF"/><text x="12" y="15.5" text-anchor="middle" font-family="Arial, sans-serif" font-size="8" font-weight="700" fill="#fff">VK</text></svg>',
  rutube: '<svg viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#0B0B0B"/><circle cx="12" cy="12" r="8" fill="#3DDC97"/><path d="M10 8.6v6.8l5.8-3.4z" fill="#0B0B0B"/></svg>',
  default: '<svg viewBox="0 0 24 24"><rect width="24" height="24" rx="6" fill="#2a3147"/><path d="M10 8.5v7l6-3.5z" fill="#cfd6e6"/></svg>',
};

function providerIcon(provider) {
  const span = document.createElement('span');
  span.className = 'history-icon';
  span.setAttribute('aria-hidden', 'true');
  span.innerHTML = PROVIDER_ICONS[provider] || PROVIDER_ICONS.default;
  return span;
}

function historyMetaUrl(video) {
  const params = new URLSearchParams({
    provider: video.provider,
    id: String(video.id || ''),
  });
  if (video.oid) params.set('oid', String(video.oid));
  if (video.kind) params.set('kind', video.kind);
  if (video.hash) params.set('hash', video.hash);
  return `/api/meta?${params.toString()}`;
}

function setHistoryTitle(video, title) {
  if (!video || !title) return;
  const key = videoKey(video);
  const item = state.history.find((entry) => videoKey(entry.video) === key);
  if (!item) return;

  const clean = String(title).trim().slice(0, 200);
  if (!clean || item.title === clean) return;
  item.title = clean;
  saveHistory();
  renderHistory();
}

function resolveHistoryTitle(video) {
  if (!video) return;
  const key = videoKey(video);
  if (state.titleRequests.has(key)) return;

  const item = state.history.find((entry) => videoKey(entry.video) === key);
  if (item?.title) return;

  state.titleRequests.add(key);
  fetch(historyMetaUrl(video), { signal: AbortSignal.timeout(8000) })
    .then((response) => response.json())
    .then((data) => {
      if (data.title) setHistoryTitle(video, data.title);
    })
    .catch(() => {
      /* без названия */
    })
    .finally(() => state.titleRequests.delete(key));
}

function renderHistory() {
  const box = $('#video-history');
  const list = $('#history-list');
  if (!box || !list) return;

  list.innerHTML = '';
  if (!state.history.length) {
    box.classList.add('hidden');
    return;
  }

  box.classList.remove('hidden');
  for (const item of state.history) {
    const li = document.createElement('li');
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'history-item';
    button.dataset.key = videoKey(item.video);
    button.title = item.title || PROVIDER_LABELS[item.video.provider] || 'Видео';

    const icon = providerIcon(item.video.provider);

    const label = document.createElement('span');
    label.className = 'history-label';
    label.textContent = item.title || historyLabel(item.video);

    const time = document.createElement('span');
    time.className = 'history-time';
    time.textContent = new Date(item.at || Date.now()).toLocaleTimeString('ru-RU', {
      hour: '2-digit',
      minute: '2-digit',
    });

    button.append(icon, label, time);
    li.append(button);
    list.append(li);
  }
}

/* ------------------------------------------------------------------ */
/*  WebSocket                                                          */
/* ------------------------------------------------------------------ */

function send(message) {
  const ws = state.ws;
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
}

function connect() {
  if (state.ws && (state.ws.readyState === WebSocket.CONNECTING || state.ws.readyState === WebSocket.OPEN)) return;

  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}`);
  state.ws = ws;
  setConn('connecting');

  clearTimeout(state.connectTimer);
  state.connectTimer = setTimeout(() => {
    if (ws.readyState !== WebSocket.CONNECTING) return;
    try {
      ws.close();
    } catch {
      /* ignore */
    }
    if (!state.wakeNotified) {
      state.wakeNotified = true;
      toast('Сервер просыпается. Первый запуск может занять до минуты.', 6000);
    }
    warmUpAndRetry();
  }, 10000);

  ws.addEventListener('open', () => {
    clearTimeout(state.connectTimer);
    state.wakeNotified = false;
    setConn(true);
    if (state.room) send({ type: 'hello', room: state.room, name: state.name });
  });

  ws.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    handleMessage(message);
  });

  ws.addEventListener('close', () => {
    clearTimeout(state.connectTimer);
    setConn(false);
    if (state.manualClose || !state.room) return;
    warmUpAndRetry();
  });

  ws.addEventListener('error', () => {
    clearTimeout(state.connectTimer);
    setConn(false);
    try {
      ws.close();
    } catch {
      /* ignore */
    }
  });
}

function warmUpAndRetry() {
  if (state.manualClose || !state.room) return;

  // Свёрнутая вкладка не должна будить Render бесконечными переподключениями.
  if (document.hidden) {
    clearTimeout(state.reconnectTimer);
    return;
  }

  clearTimeout(state.reconnectTimer);
  state.reconnectTimer = setTimeout(async () => {
    try {
      // У спящего Render WebSocket висит в CONNECTING, а обычный
      // HTTP-запрос его будит. Даём сервису время на холодный старт.
      await fetch('/api/config', { cache: 'no-store', signal: AbortSignal.timeout(30000) });
    } catch {
      /* не проснулся — попробуем на следующем круге */
    }
    connect();
  }, 1200);
}

function setConn(status) {
  const el = $('#conn-status');
  const online = status === true;
  const connecting = status === 'connecting';
  el.classList.toggle('online', online);
  el.classList.toggle('offline', !online && !connecting);
  el.classList.toggle('connecting', connecting);
  el.title = online
    ? 'Связь с сервером есть'
    : connecting
      ? 'Подключаюсь к серверу…'
      : 'Связи с сервером нет';
}

function handleMessage(message) {
  switch (message.type) {
    case 'welcome': {
      const isNewSession = Boolean(state.id) && state.id !== message.id;
      state.id = message.id;
      state.name = message.name || state.name;
      state.room = message.room;
      state.peers.clear();
      for (const peer of message.peers || []) state.peers.set(peer.id, peer);
      if (isNewSession) resetVoice();

      showApp();
      renderPeers();

      const chatList = $('#chat-messages');
      chatList.innerHTML = '';
      for (const entry of message.chat || []) renderChatMessage(entry, false);
      chatList.scrollTop = chatList.scrollHeight;

      if (message.video) {
        applySync({
          type: 'sync',
          video: message.video,
          playing: message.playing,
          position: message.position,
          action: 'init',
        });
      } else {
        state.video = null;
        state.playing = false;
        clearStage();
        updatePlayUi();
      }

      // Прогреваем соединения заранее, чтобы звук пошёл сразу после
      // включения микрофона, а не через несколько секунд на ICE/TURN.
      for (const peer of state.peers.values()) primePeer(ensurePeer(peer.id), peer.id);
      if (state.mic.stream) {
        send({ type: 'presence', mic: state.mic.on, muted: state.deafened });
      }
      break;
    }

    case 'sync':
      applySync(message);
      break;

    case 'peer-joined': {
      const peer = message.peer;
      if (!peer || peer.id === state.id) break;
      state.peers.set(peer.id, peer);
      renderPeers();
      primePeer(ensurePeer(peer.id), peer.id);
      break;
    }

    case 'peer-left': {
      state.peers.delete(message.id);
      closePeer(message.id);
      renderPeers();
      break;
    }

    case 'peer-state': {
      const peer = state.peers.get(message.id);
      if (peer) {
        peer.mic = Boolean(message.mic);
        peer.muted = Boolean(message.muted);
        renderPeers();
      }
      break;
    }

    case 'roulette':
      if (message.result) {
        const error = document.querySelector('#roulette-error');
        if (error) error.textContent = '';
        renderRoulette(message.result);
        if (message.by && message.by !== state.name) {
          setSyncNote(`${message.by} крутит рулетку`);
        }
      }
      resetRouletteSpin();
      break;

    case 'roulette-error': {
      const error = document.querySelector('#roulette-error');
      if (error) error.textContent = message.message || 'Не получилось подобрать.';
      document.querySelector('#roulette-result')?.classList.add('hidden');
      resetRouletteSpin();
      break;
    }

    case 'chat':
      renderChatMessage(message.message, true);
      break;

    case 'voice':
      onVoiceSignal(message.from, message.data);
      break;

    case 'error':
      toast(message.message || 'Сервер что-то не понял.');
      break;
  }
}

/* ------------------------------------------------------------------ */
/*  Синхронизация плеера                                               */
/* ------------------------------------------------------------------ */

function applySync(message) {
  const incoming = message.video || null;
  const changed = videoKey(incoming) !== videoKey(state.video);

  state.video = incoming;
  if (changed && incoming) recordHistory(incoming, message.by);
  state.playing = Boolean(message.playing);
  state.anchorPos = Number(message.position) || 0;
  state.anchorAt = now();
  state.suppressUntil = now() + 1500;
  state.pendingSync = true;
  state.pendingSince = now();
  clearTimeout(pauseTimer);
  pauseTimer = null;

  if (!incoming) {
    clearStage();
    updatePlayUi();
    return;
  }

  if (changed) mountVideo(incoming);

  syncPlayerToState();
  updatePlayUi();
  updateTimeUi(state.anchorPos, state.duration);

  if (message.action && message.action !== 'init' && message.by && message.by !== state.name) {
    const verbs = {
      play: 'включил(а) воспроизведение',
      pause: 'поставил(а) на паузу',
      seek: 'перемотал(а)',
      load: 'включил(а) новое видео',
    };
    const verb = verbs[message.action];
    if (verb) setSyncNote(`${message.by} ${verb}`);
  }
}

function isLiveVideo() {
  return state.video?.provider === 'twitch' && state.video.kind === 'channel';
}

function syncPlayerToState() {
  const player = state.player;
  if (!player) return;
  const live = isLiveVideo();

  const seekThreshold = player.provider === 'twitch' ? 2.5 : 0.8;

  if (state.playing) {
    if (!live && Math.abs(player.getTime() - state.anchorPos) > seekThreshold) player.seek(state.anchorPos);
    player.play();
  } else {
    player.pause();
    if (!live && Math.abs(player.getTime() - state.anchorPos) > seekThreshold) player.seek(state.anchorPos);
  }
}

function sendControl(action, position) {
  if (!state.video) return;
  const pos = Number(position);
  state.suppressUntil = now() + 1200;

  if (action === 'play') {
    state.playing = true;
    if (Number.isFinite(pos)) state.anchorPos = pos;
    state.anchorAt = now();
  } else if (action === 'pause') {
    state.playing = false;
    if (Number.isFinite(pos)) state.anchorPos = pos;
    state.anchorAt = now();
  } else if (action === 'seek') {
    if (Number.isFinite(pos)) state.anchorPos = pos;
    state.anchorAt = now();
  }

  updatePlayUi();
  send({ type: 'control', action, position });
}

let pauseTimer = null;

function playerEvent(kind, time) {
  if (!state.video || !state.player) return;
  if (state.pendingSync) return;
  if (now() < state.suppressUntil) return;

  const position = Number.isFinite(Number(time)) ? Number(time) : state.player.getTime();

  if (kind === 'playing') {
    clearTimeout(pauseTimer);
    pauseTimer = null;
    if (state.playing) return;
    sendControl('play', position);
  } else if (kind === 'paused') {
    if (!state.playing) return;
    // Пауза может быть кусочком рекламной вставки — даём ей шанс
    // закончиться, прежде чем ставить на паузу всю комнату.
    clearTimeout(pauseTimer);
    pauseTimer = setTimeout(() => {
      pauseTimer = null;
      const player = state.player;
      if (!player || !state.playing) return;
      if (player.isPlaying?.()) return;
      if (player.isAd?.()) return;
      sendControl('pause', player.getTime());
    }, 900);
  } else if (kind === 'ended') {
    clearTimeout(pauseTimer);
    pauseTimer = null;
    if (!state.playing) return;
    sendControl('pause', position);
  } else if (kind === 'seeked') {
    if (isLiveVideo()) return;
    sendControl('seek', position);
  }
}

function spinRoulette() {
  const button = document.querySelector('#roulette-spin');
  const again = document.querySelector('#roulette-again');
  const error = document.querySelector('#roulette-error');
  if (!button || state.roulettePending) return;

  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    error.textContent = 'Связь с сервером потеряна, попробуйте ещё раз.';
    return;
  }

  error.textContent = '';
  state.roulettePending = true;
  button.disabled = true;
  again.disabled = true;
  button.textContent = 'Кручу…';

  const filters = {
    type: document.querySelector('#roulette-type').value,
    genre: document.querySelector('#roulette-genre').value,
    yearFrom: document.querySelector('#roulette-year-from').value,
    yearTo: document.querySelector('#roulette-year-to').value,
    rating: document.querySelector('#roulette-rating').value,
  };

  send({ type: 'roulette', filters });

  clearTimeout(state.rouletteTimer);
  state.rouletteTimer = setTimeout(() => {
    if (!state.roulettePending) return;
    error.textContent = 'Сервер не ответил, попробуйте ещё раз.';
    resetRouletteSpin();
  }, 15000);
}

function resetRouletteSpin() {
  clearTimeout(state.rouletteTimer);
  state.roulettePending = false;

  const button = document.querySelector('#roulette-spin');
  const again = document.querySelector('#roulette-again');
  if (button) {
    button.disabled = false;
    button.textContent = '🎲 Крутить';
  }
  if (again) again.disabled = false;
}

function renderRoulette(data) {
  const result = document.querySelector('#roulette-result');
  if (!result) return;
  result.classList.remove('hidden');

  const poster = document.querySelector('#roulette-poster');
  if (data.poster) {
    poster.src = data.poster;
    poster.classList.remove('hidden');
  } else {
    poster.removeAttribute('src');
    poster.classList.add('hidden');
  }

  document.querySelector('#roulette-title').textContent = data.title || 'Без названия';

  const meta = [];
  if (data.year) meta.push(String(data.year));
  if (Number(data.rating) > 0) meta.push(`КП ${Number(data.rating).toFixed(1)}`);
  if (Array.isArray(data.genres) && data.genres.length) meta.push(data.genres.join(', '));
  if (data.ageRating) meta.push(`${data.ageRating}+`);
  document.querySelector('#roulette-meta').textContent = meta.join(' · ');

  const description = data.description || '';
  const desc = document.querySelector('#roulette-desc');
  desc.textContent = description;
  desc.classList.toggle('hidden', !description);

  const trailer = document.querySelector('#roulette-trailer');
  const query = [data.title, data.year, 'трейлер'].filter(Boolean).join(' ');
  trailer.dataset.query = query;
}

function playRouletteTrailer() {
  const trailer = document.querySelector('#roulette-trailer');
  const query = trailer?.dataset.query;
  if (!query) return;

  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    toast('Связь с сервером потеряна, попробуйте ещё раз.');
    return;
  }

  send({
    type: 'load',
    video: { provider: 'youtube', listType: 'search', list: query },
  });
  document.querySelector('#stage')?.scrollIntoView({ behavior: 'smooth', block: 'start' });
}

function chatNearBottom() {
  const list = $('#chat-messages');
  if (!list) return true;
  return list.scrollHeight - list.scrollTop - list.clientHeight < 40;
}

function renderChatMessage(message, incoming = false) {
  const list = $('#chat-messages');
  if (!list || !message) return;

  const wasNearBottom = chatNearBottom();
  const item = document.createElement('li');
  item.className = 'chat-msg';

  const name = document.createElement('span');
  name.className = 'chat-name';
  name.textContent = message.name || 'Гость';

  const text = document.createElement('span');
  text.className = 'chat-text';
  text.textContent = message.text || '';

  const time = document.createElement('span');
  time.className = 'chat-time';
  time.textContent = new Date(message.at || Date.now()).toLocaleTimeString('ru-RU', {
    hour: '2-digit',
    minute: '2-digit',
  });

  item.append(name, text, time);
  list.append(item);

  if (incoming || wasNearBottom) list.scrollTop = list.scrollHeight;
}

function setSyncNote(text) {
  const el = $('#sync-note');
  el.textContent = text;
  el.classList.remove('fade');
  clearTimeout(noteTimer);
  noteTimer = setTimeout(() => el.classList.add('fade'), 3200);
}

/* ------------------------------------------------------------------ */
/*  UI: сцена, контролы                                                */
/* ------------------------------------------------------------------ */

function showApp() {
  $('#login-screen')?.classList.add('hidden');
  $('#app').classList.remove('hidden');
}

function clearStage() {
  destroyPlayer();
  state.duration = 0;
  $('#stage-empty').classList.remove('hidden');
  $('#resume-hint').classList.add('hidden');
  $('#play-btn').disabled = true;
  $('#seek').disabled = true;
  updateTimeUi(0, 0);
  updatePlayUi();
}

function destroyPlayer() {
  if (state.player) {
    try {
      state.player.destroy();
    } catch {
      /* ignore */
    }
  }
  state.player = null;
  $('#player-host').innerHTML = '';
}

function mountVideo(video) {
  destroyPlayer();
  lastProgressSample = null;
  lastDriftSeekAt = 0;

  state.video = video;
  state.duration = 0;
  $('#stage-empty').classList.add('hidden');
  $('#resume-hint').classList.add('hidden');
  $('#seek').disabled = true;
  $('#play-btn').disabled = true;
  updateTimeUi(0, 0);
  updatePlayUi();

  const hooks = {
    onReady: () => {
      $('#play-btn').disabled = false;
    },
    onTime: (time, duration) => {
      if (Number.isFinite(duration) && duration > 0 && Math.abs(duration - state.duration) > 0.5) {
        state.duration = duration;
        updateDurationUi();
      }
      updateTimeUi(time, state.duration);
    },
    onEvent: (kind, time) => playerEvent(kind, time),
    onError: (text) => toast(text, 5000),
    onTitle: (title) => setHistoryTitle(video, title),
  };

  try {
    const impl = createPlayer(video, $('#player-host'), hooks);
    state.player = impl;
    impl.setVolume(state.volume);
    impl.setMuted(state.videoMuted);

    if (video.provider === 'twitch' && video.kind === 'video') {
      toast('Если Twitch просит подтвердить возраст — нажмите «Начать просмотр» внутри плеера.', 8000);
    }
    impl.readyPromise.then(() => {
      if (state.player === impl) $('#play-btn').disabled = false;
    });
  } catch (error) {
    console.error(error);
    toast('Плеер этого сервиса не загрузился.', 5000);
  }
}

function updatePlayUi() {
  const button = $('#play-btn');
  const playing = state.player && state.player.isReady?.() ? state.player.isPlaying() : state.playing;
  button.textContent = playing ? '⏸' : '▶';
  button.disabled = !state.video || !state.player || !state.player.isReady?.();
}

function resumeLocalPlayback() {
  const player = state.player;
  if (!player) return;
  const expected = state.anchorPos + (now() - state.anchorAt) / 1000;
  player.seek(expected);
  player.play();
  state.suppressUntil = now() + 1200;
  $('#resume-hint').classList.add('hidden');
  unlockAudio();
}

function updateDurationUi() {
  if (isLiveVideo()) {
    $('#seek').disabled = true;
    $('#time-dur').textContent = 'LIVE';
    return;
  }

  const duration = state.duration || 0;
  const seek = $('#seek');
  if (duration > 0) {
    seek.disabled = false;
    seek.max = String(duration);
  } else {
    seek.disabled = true;
  }
  $('#time-dur').textContent = fmtTime(duration);
}

function updateTimeUi(time, duration) {
  if (isLiveVideo()) {
    $('#seek').disabled = true;
    $('#time-cur').textContent = 'LIVE';
    $('#time-dur').textContent = '';
    return;
  }

  if (!Number.isFinite(time)) time = 0;
  const total = Number.isFinite(duration) && duration > 0 ? duration : state.duration;

  if (!state.dragging) {
    const seek = $('#seek');
    if (total > 0) {
      seek.disabled = false;
      if (Math.abs(Number(seek.max) - total) > 0.5) seek.max = String(total);
      seek.value = String(clamp(time, 0, total));
    }
    $('#time-cur').textContent = fmtTime(time);
    $('#time-dur').textContent = fmtTime(total || 0);
  }
}

function updateVolUi() {
  $('#volume').value = String(state.volume);
  $('#vol-btn').textContent = state.videoMuted || state.volume === 0 ? '🔇' : '🔊';
}

function bindControls() {
  $('#play-btn').addEventListener('click', () => {
    const player = state.player;
    if (!player) return;

    // Комната играет, а у нас локально стоит пауза — догоняем,
    // никого больше не трогая.
    if (state.playing && !player.isPlaying()) {
      resumeLocalPlayback();
      return;
    }

    const time = player.getTime();
    if (player.isPlaying()) {
      player.pause();
      sendControl('pause', time);
    } else {
      player.play();
      sendControl('play', time);
    }
  });

  $('#seek').addEventListener('input', () => {
    state.dragging = true;
    $('#time-cur').textContent = fmtTime(Number($('#seek').value));
  });

  $('#seek').addEventListener('change', () => {
    state.dragging = false;
    if (!state.player || isLiveVideo()) return;
    const time = Number($('#seek').value);
    state.player.seek(time);
    sendControl('seek', time);
  });

  $('#volume').addEventListener('input', () => {
    state.volume = Number($('#volume').value);
    localStorage.setItem('synchro-volume', String(state.volume));
    state.player?.setVolume(state.volume);
    state.player?.setMuted(state.videoMuted || state.volume === 0);
    updateVolUi();
  });

  $('#vol-btn').addEventListener('click', () => {
    state.videoMuted = !state.videoMuted;
    state.player?.setMuted(state.videoMuted);
    updateVolUi();
  });

  $('#fs-btn').addEventListener('click', () => {
    const stage = $('#stage');
    if (document.fullscreenElement) {
      document.exitFullscreen();
    } else if (stage.requestFullscreen) {
      stage.requestFullscreen();
    }
  });

  $('#resume-hint').querySelector('button').addEventListener('click', resumeLocalPlayback);

  document.addEventListener('visibilitychange', () => {
    if (document.hidden || !state.room) return;
    unlockAudio();
    if (!state.ws || state.ws.readyState === WebSocket.CLOSED) connect();
  });

  window.addEventListener('focus', unlockAudio);

  // Периодически дожимаем звук: если браузер разблокировал автоплей
  // после действия пользователя, аудио поднимется без перезагрузки.
  setInterval(() => {
    if (state.deafened) return;
    for (const entry of state.pcs.values()) {
      if (entry.audio.srcObject && entry.audio.paused) {
        entry.audio.play().catch(() => {});
      }
    }
    updateVoiceStatus();
  }, 2500);

  $('#history-clear').addEventListener('click', () => {
    state.history = [];
    saveHistory();
    renderHistory();
  });

  $('#roulette-spin').addEventListener('click', spinRoulette);
  $('#roulette-again').addEventListener('click', spinRoulette);
  $('#roulette-trailer').addEventListener('click', playRouletteTrailer);
  for (const id of ['roulette-year-from', 'roulette-year-to']) {
    document.getElementById(id).addEventListener('keydown', (event) => {
      if (event.key === 'Enter') spinRoulette();
    });
  }

  $('#history-list').addEventListener('click', (event) => {
    const button = event.target.closest('.history-item');
    if (!button) return;

    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      toast('Связь с сервером потеряна, попробуйте ещё раз.');
      return;
    }

    const item = state.history.find((entry) => videoKey(entry.video) === button.dataset.key);
    if (item) send({ type: 'load', video: item.video });
  });

  $('#chat-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const input = $('#chat-input');
    const text = input.value.trim();
    if (!text) return;

    if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
      toast('Связь с сервером потеряна, сообщение не ушло.');
      return;
    }

    send({ type: 'chat', text });
    input.value = '';
    input.focus();
  });

  $('#load-form').addEventListener('submit', (event) => {
    event.preventDefault();
    const parsed = parseVideoUrl($('#video-url').value);
    const error = $('#load-error');
    if (!parsed) {
      error.textContent = 'Не узнаю ссылку. Нужен YouTube, VK Video, Rutube или Twitch.';
      return;
    }
    error.textContent = '';
    $('#video-url').value = '';
    send({ type: 'load', video: parsed });
  });

  $('#mic-btn').addEventListener('click', toggleMic);
  $('#deafen-btn').addEventListener('click', toggleDeafen);

  // Не once: если звук заблокировали, следующий же клик его разблокирует.
  document.addEventListener('pointerdown', unlockAudio, { capture: true });
}

/* ------------------------------------------------------------------ */
/*  Плееры                                                             */
/* ------------------------------------------------------------------ */

function createPlayer(video, host, hooks) {
  if (video.provider === 'youtube') return createYouTubePlayer(video, host, hooks);
  if (video.provider === 'vk') return createVkPlayer(video, host, hooks);
  if (video.provider === 'rutube') return createRutubePlayer(video, host, hooks);
  if (video.provider === 'twitch') return createTwitchPlayer(video, host, hooks);
  throw new Error(`Unknown provider: ${video.provider}`);
}

function ytErrorText(code) {
  if (code === 2) return 'YouTube: неверная ссылка на видео.';
  if (code === 5) return 'YouTube: этот ролик нельзя встроить.';
  if (code === 100) return 'YouTube: видео не найдено или оно приватное.';
  if (code === 101 || code === 150) return 'YouTube: автор запретил встраивание этого видео.';
  return `YouTube: ошибка плеера (${code}).`;
}

/* ---------- YouTube ---------- */

let ytApiPromise = null;

function loadYouTubeApi() {
  if (window.YT && window.YT.Player) return Promise.resolve();
  if (!ytApiPromise) {
    ytApiPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('YouTube API timeout')), 9000);
      const previous = window.onYouTubeIframeAPIReady;
      window.onYouTubeIframeAPIReady = () => {
        clearTimeout(timer);
        if (typeof previous === 'function') previous();
        resolve();
      };
      const tag = document.createElement('script');
      tag.src = 'https://www.youtube.com/iframe_api';
      tag.onerror = () => {
        clearTimeout(timer);
        reject(new Error('YouTube API failed'));
      };
      document.head.append(tag);
    });
  }
  return ytApiPromise;
}

function createYouTubePlayer(video, host, hooks) {
  let destroyed = false;
  let player = null;
  let ready = false;
  let volume = state.volume;
  let muted = state.videoMuted;

  let resolveReady;
  const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

  loadYouTubeApi()
    .then(() => {
      if (destroyed) return;
      host.innerHTML = '';
      const mount = document.createElement('div');
      host.append(mount);

      const playerOptions = {
        playerVars: {
          // Родная панель YouTube: качество, субтитры, скорость.
          // Перемотку из неё ловим отдельно и синхронизируем.
          controls: 1,
          disablekb: 0,
          modestbranding: 1,
          rel: 0,
          playsinline: 1,
          iv_load_policy: 3,
          origin: location.origin,
        },
        events: {
          onReady: () => {
            if (destroyed) return;
            ready = true;
            try {
              player.setVolume(Math.round(volume * 100));
            } catch {
              /* ignore */
            }
            applyMute();
            resolveReady();
            hooks.onReady?.();
            try {
              const data = player.getVideoData?.();
              if (data?.title) hooks.onTitle?.(data.title);
            } catch {
              /* ignore */
            }
          },
          onStateChange: (event) => {
            if (!ready || destroyed) return;
            if (event.data === window.YT.PlayerState.PLAYING) {
              try {
                const data = player.getVideoData?.();
                if (data?.title) hooks.onTitle?.(data.title);
              } catch {
                /* ignore */
              }
              hooks.onEvent?.('playing', player.getCurrentTime());
            } else if (event.data === window.YT.PlayerState.PAUSED) {
              hooks.onEvent?.('paused', player.getCurrentTime());
            } else if (event.data === window.YT.PlayerState.ENDED) {
              hooks.onEvent?.('ended', player.getDuration());
            }
          },
          onError: (event) => {
            if (!destroyed) hooks.onError?.(ytErrorText(event.data));
          },
        },
      };

      if (video.listType === 'search' && video.list) {
        playerOptions.playerVars.listType = 'search';
        playerOptions.playerVars.list = video.list;
      } else {
        playerOptions.videoId = video.id;
      }

      player = new window.YT.Player(mount, playerOptions);
    })
    .catch(() => hooks.onError?.('YouTube не загрузился. Похоже, провайдер его замедляет — попробуйте VK или Rutube.'));

  function applyMute() {
    if (!player || !ready) return;
    try {
      if (muted) player.mute();
      else player.unMute();
    } catch {
      /* ignore */
    }
  }

  return {
    provider: 'youtube',
    readyPromise,
    isReady: () => ready && !destroyed,
    play: () => readyPromise.then(() => { if (!destroyed) player.playVideo(); }),
    pause: () => readyPromise.then(() => { if (!destroyed) player.pauseVideo(); }),
    seek: (time) => readyPromise.then(() => { if (!destroyed) player.seekTo(Math.max(0, time), true); }),
    getTime: () => (ready && !destroyed && player.getCurrentTime ? player.getCurrentTime() : 0),
    getDuration: () => (ready && !destroyed && player.getDuration ? player.getDuration() : 0),
    isPlaying: () => ready && !destroyed && player.getPlayerState() === window.YT.PlayerState.PLAYING,
    setVolume: (value) => {
      volume = clamp(value, 0, 1);
      if (ready && !destroyed) {
        try {
          player.setVolume(Math.round(volume * 100));
        } catch {
          /* ignore */
        }
      }
    },
    setMuted: (value) => {
      muted = Boolean(value);
      applyMute();
    },
    destroy: () => {
      destroyed = true;
      try {
        player?.destroy();
      } catch {
        /* ignore */
      }
      player = null;
      host.innerHTML = '';
    },
  };
}

/* ---------- VK Video ---------- */

let vkApiPromise = null;

function loadVkApi() {
  if (window.VK && window.VK.VideoPlayer) return Promise.resolve();
  if (!vkApiPromise) {
    vkApiPromise = new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.src = 'https://vk.com/js/api/videoplayer.js';
      tag.onload = () => resolve();
      tag.onerror = () => reject(new Error('VK API не загрузился'));
      document.head.append(tag);
    });
  }
  return vkApiPromise;
}

function createVkPlayer(video, host, hooks) {
  let destroyed = false;
  let player = null;
  let ready = false;
  let localPlaying = false;
  let adActive = false;
  let duration = 0;
  let volume = state.volume;
  let muted = state.videoMuted;
  let lastTime = 0;
  let lastWall = now();
  let suppressUntil = 0;
  let statePoll = null;

  let resolveReady;
  const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

  host.innerHTML = '';
  const iframe = document.createElement('iframe');
  iframe.src = `https://vk.com/video_ext.php?oid=${encodeURIComponent(video.oid)}&id=${encodeURIComponent(video.id)}&hd=3&js_api=1${video.hash ? `&hash=${encodeURIComponent(video.hash)}` : ''}`;
  iframe.allow = 'autoplay; encrypted-media; fullscreen; picture-in-picture; clipboard-write';
  iframe.allowFullscreen = true;
  iframe.referrerPolicy = 'strict-origin-when-cross-origin';

  const loaded = new Promise((resolve) => {
    iframe.addEventListener('load', resolve, { once: true });
  });

  host.append(iframe);

  const failTimer = setTimeout(() => {
    if (!ready && !destroyed) {
      hooks.onError?.('VK не запустился. Возможно, видео приватное или запрещено встраивание.');
    }
  }, 15000);

  function safeTime() {
    try {
      return player && typeof player.getCurrentTime === 'function' ? Number(player.getCurrentTime()) || 0 : lastTime;
    } catch {
      return lastTime;
    }
  }

  function applyMute() {
    if (!player || !ready) return;
    try {
      if (muted) player.mute();
      else player.unmute();
    } catch {
      /* ignore */
    }
  }

  loadVkApi()
    .then(async () => {
      if (destroyed) return;
      await Promise.race([loaded, new Promise((resolve) => setTimeout(resolve, 4000))]);
      if (destroyed) return;

      try {
        player = window.VK.VideoPlayer(iframe);
      } catch (error) {
        hooks.onError?.('VK-плеер не создался. Обновите страницу.');
        return;
      }

      const markReady = () => {
        if (ready || destroyed) return;
        ready = true;
        clearTimeout(failTimer);
        clearInterval(statePoll);
        try {
          player.setVolume(clamp(volume, 0, 1));
          duration = Number(player.getDuration()) || 0;
        } catch {
          /* ignore */
        }
        applyMute();
        resolveReady();
        hooks.onReady?.();
        try {
          command('frame:checkOptions');
        } catch {
          /* ignore */
        }
      };

      player.on('inited', markReady);
      player.on('timeupdate', (payload) => {
        if (!ready || destroyed) return;
        const data = payload && typeof payload === 'object' ? payload : {};
        const time = Number(data.time);
        const wall = now();
        if (Number.isFinite(data.duration) && data.duration > 0) duration = Number(data.duration);
        if (!Number.isFinite(time)) return;

        if (!adActive && wall > suppressUntil && lastTime > 0) {
          const expected = lastTime + (localPlaying ? (wall - lastWall) / 1000 : 0);
          if (Math.abs(time - expected) > 2.5) hooks.onEvent?.('seeked', time);
        }

        lastTime = time;
        lastWall = wall;
        hooks.onTime?.(time, duration);
      });
      player.on('started', () => {
        if (destroyed) return;
        localPlaying = true;
        markReady();
        hooks.onEvent?.('playing', safeTime());
      });
      player.on('resumed', () => {
        if (destroyed) return;
        localPlaying = true;
        hooks.onEvent?.('playing', safeTime());
      });
      player.on('paused', () => {
        if (destroyed) return;
        const wasPlaying = localPlaying;
        localPlaying = false;
        if (wasPlaying) hooks.onEvent?.('paused', safeTime());
      });
      player.on('ended', () => {
        if (destroyed) return;
        localPlaying = false;
        hooks.onEvent?.('ended', duration || safeTime());
      });
      player.on('adStarted', () => {
        adActive = true;
      });
      player.on('adCompleted', () => {
        adActive = false;
        lastWall = now();
      });
      player.on('error', () => {
        if (!destroyed) hooks.onError?.('VK сообщил об ошибке воспроизведения.');
      });

      statePoll = setInterval(() => {
        if (destroyed || ready) {
          clearInterval(statePoll);
          return;
        }
        try {
          const current = player.getState?.();
          if (current && current !== 'uninited') markReady();
        } catch {
          /* ignore */
        }
      }, 1000);
    })
    .catch(() => {
      if (!destroyed) hooks.onError?.('Не загрузился VK API. Проверьте интернет или блокировщик.');
    });

  return {
    provider: 'vk',
    readyPromise,
    isReady: () => ready && !destroyed,
    play: () => readyPromise.then(() => {
      if (!destroyed) {
        try {
          player.play();
        } catch {
          /* ignore */
        }
      }
    }),
    pause: () => readyPromise.then(() => {
      if (!destroyed) {
        try {
          player.pause();
        } catch {
          /* ignore */
        }
      }
    }),
    seek: (time) => {
      suppressUntil = now() + 2500;
      lastTime = time;
      lastWall = now();
      readyPromise.then(() => {
        if (destroyed) return;
        try {
          player.seek(Math.max(0, time));
        } catch {
          /* ignore */
        }
      });
    },
    getTime: () => (ready ? safeTime() : 0),
    getDuration: () => (ready ? duration || Number(player?.getDuration?.()) || 0 : 0),
    isPlaying: () => ready && !destroyed && localPlaying && !adActive,
    isAd: () => ready && !destroyed && adActive,
    setVolume: (value) => {
      volume = clamp(value, 0, 1);
      if (ready && !destroyed) {
        try {
          player.setVolume(volume);
        } catch {
          /* ignore */
        }
      }
    },
    setMuted: (value) => {
      muted = Boolean(value);
      applyMute();
    },
    destroy: () => {
      destroyed = true;
      clearTimeout(failTimer);
      clearInterval(statePoll);
      try {
        player?.destroy?.();
      } catch {
        /* ignore */
      }
      player = null;
      host.innerHTML = '';
    },
  };
}

/* ---------- Rutube ---------- */

function createRutubePlayer(video, host, hooks) {
  let destroyed = false;
  let ready = false;
  let localPlaying = false;
  let adActive = false;
  let duration = 0;
  let current = 0;
  let lastWall = now();
  let suppressUntil = 0;
  let muted = state.videoMuted;
  let resolveReady;
  const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

  host.innerHTML = '';
  const iframe = document.createElement('iframe');
  iframe.src = `https://rutube.ru/play/embed/${video.id}/`;
  iframe.allow = 'clipboard-write; autoplay; encrypted-media; fullscreen; picture-in-picture';
  iframe.allowFullscreen = true;

  const markReady = () => {
    if (ready || destroyed) return;
    ready = true;
    clearTimeout(fallback);
    resolveReady();
    hooks.onReady?.();
  };

  const fallback = setTimeout(markReady, 5000);

  const onMessage = (event) => {
    if (destroyed || event.source !== iframe.contentWindow) return;
    let message = event.data;
    if (typeof message === 'string') {
      try {
        message = JSON.parse(message);
      } catch {
        return;
      }
    }
    if (!message || typeof message.type !== 'string') return;
    const data = message.data && typeof message.data === 'object' ? message.data : {};

    switch (message.type) {
      case 'player:ready':
      case 'player:init':
        markReady();
        break;

      case 'player:changeState': {
        const value = String(data.state ?? data ?? '').toLowerCase();
        if (value === 'advert') {
          adActive = true;
        } else if (value === 'playing') {
          adActive = false;
          localPlaying = true;
          lastWall = now();
          markReady();
          hooks.onEvent?.('playing', current);
        } else if (value === 'pause' || value === 'paused') {
          if (adActive) break;
          const wasPlaying = localPlaying;
          localPlaying = false;
          if (wasPlaying) hooks.onEvent?.('paused', current);
        } else if (value === 'completed') {
          if (adActive) break;
          localPlaying = false;
          hooks.onEvent?.('ended', duration || current);
        } else if (typeof data.isPlaying === 'boolean' && !adActive) {
          localPlaying = data.isPlaying;
        }
        break;
      }

      case 'player:adStart':
        adActive = true;
        break;

      case 'player:adEnd':
        adActive = false;
        lastWall = now();
        break;

      case 'player:playStart':
        adActive = false;
        localPlaying = true;
        lastWall = now();
        markReady();
        break;

      case 'player:currentTime': {
        const time = Number(data.time ?? data.currentTime);
        if (!Number.isFinite(time)) break;
        const wall = now();
        if (ready && !adActive && wall > suppressUntil && current > 0) {
          const expected = current + (localPlaying ? (wall - lastWall) / 1000 : 0);
          if (Math.abs(time - expected) > 2.5) hooks.onEvent?.('seeked', time);
        }
        current = time;
        lastWall = wall;
        hooks.onTime?.(time, duration);
        break;
      }

      case 'player:durationChange': {
        const value = Number(data.duration);
        if (Number.isFinite(value) && value > 0) {
          duration = value;
          hooks.onTime?.(current, duration);
        }
        break;
      }

      case 'player:playOptionsLoaded': {
        const playOptions = data.playOptions && typeof data.playOptions === 'object'
          ? data.playOptions
          : data;
        const title = playOptions.title || data.title;
        if (title) hooks.onTitle?.(title);
        break;
      }

      case 'player:playComplete':
        localPlaying = false;
        hooks.onEvent?.('ended', duration || current);
        break;
    }
  };

  window.addEventListener('message', onMessage);
  host.append(iframe);

  function command(type, data = {}) {
    if (destroyed) return;
    try {
      iframe.contentWindow?.postMessage(JSON.stringify({ type, data }), '*');
    } catch {
      /* ignore */
    }
  }

  const afterReady = (type, data) => {
    readyPromise.then(() => {
      if (!destroyed) command(type, data);
    });
  };

  return {
    provider: 'rutube',
    readyPromise,
    isReady: () => ready && !destroyed,
    play: () => afterReady('player:play'),
    pause: () => afterReady('player:pause'),
    seek: (time) => {
      suppressUntil = now() + 2500;
      current = Math.max(0, time);
      lastWall = now();
      afterReady('player:setCurrentTime', { time: Math.max(0, time) });
    },
    getTime: () => current + (localPlaying && !adActive ? (now() - lastWall) / 1000 : 0),
    getDuration: () => duration,
    isPlaying: () => ready && !destroyed && localPlaying && !adActive,
    isAd: () => ready && !destroyed && adActive,
    setVolume: (value) => afterReady('player:setVolume', { volume: clamp(value, 0, 1) }),
    setMuted: (value) => {
      muted = Boolean(value);
      afterReady(muted ? 'player:mute' : 'player:unMute');
    },
    destroy: () => {
      destroyed = true;
      clearTimeout(fallback);
      window.removeEventListener('message', onMessage);
      host.innerHTML = '';
    },
  };
}

/* ---------- Twitch ---------- */

let twitchApiPromise = null;

function loadTwitchApi() {
  if (window.Twitch && window.Twitch.Player) return Promise.resolve();
  if (!twitchApiPromise) {
    twitchApiPromise = new Promise((resolve, reject) => {
      const tag = document.createElement('script');
      tag.src = 'https://player.twitch.tv/js/embed/v1.js';
      tag.onload = () => resolve();
      tag.onerror = () => reject(new Error('Twitch API failed'));
      document.head.append(tag);
    });
  }
  return twitchApiPromise;
}

function createTwitchPlayer(video, host, hooks) {
  let destroyed = false;
  let player = null;
  let ready = false;
  let localPlaying = false;
  let duration = 0;
  let volume = state.volume;
  let muted = state.videoMuted;
  let failTimer = null;
  let readyPoll = null;
  let seekSuppressUntil = 0;

  let resolveReady;
  const readyPromise = new Promise((resolve) => { resolveReady = resolve; });

  function safeTime() {
    try {
      return Number(player?.getCurrentTime()) || 0;
    } catch {
      return 0;
    }
  }

  function playerDuration() {
    if (video.kind === 'channel') return 0;
    try {
      return Number(player?.getDuration()) || duration || 0;
    } catch {
      return duration || 0;
    }
  }

  loadTwitchApi()
    .then(() => {
      if (destroyed) return;
      host.innerHTML = '';

      const mount = document.createElement('div');
      mount.id = `twitch-player-${Date.now()}`;
      mount.style.width = '100%';
      mount.style.height = '100%';
      host.append(mount);

      const options = {
        width: '100%',
        height: '100%',
        parent: [location.hostname],
        autoplay: false,
        controls: true,
        muted: false,
      };
      if (video.kind === 'channel') options.channel = video.id;
      else options.video = video.id;

      try {
        player = new window.Twitch.Player(mount.id, options);
      } catch {
        hooks.onError?.('Twitch-плеер не создался. Проверьте ссылку.');
        return;
      }

      const markReady = () => {
        if (ready || destroyed) return;
        ready = true;
        clearTimeout(failTimer);
        clearInterval(readyPoll);
        try {
          player.setVolume(clamp(volume, 0, 1));
          player.setMuted(muted);
          duration = Number(player.getDuration()) || 0;
        } catch {
          /* ignore */
        }
        resolveReady();
        hooks.onReady?.();
      };

      const on = (event, handler) => {
        if (!event) return;
        try {
          player.addEventListener(event, handler);
        } catch {
          /* ignore */
        }
      };

      on(window.Twitch.Player.READY, markReady);
      on(window.Twitch.Player.PLAY, () => {
        if (destroyed) return;
        localPlaying = true;
        markReady();
        hooks.onEvent?.('playing', safeTime());
      });
      on(window.Twitch.Player.PAUSE, () => {
        if (destroyed) return;
        markReady();
        localPlaying = false;
        hooks.onEvent?.('paused', safeTime());
      });
      on(window.Twitch.Player.ENDED, () => {
        if (destroyed) return;
        localPlaying = false;
        hooks.onEvent?.('ended', playerDuration() || safeTime());
      });
      on(window.Twitch.Player.SEEK, () => {
        if (destroyed) return;
        markReady();
        // SEEK от нашей же программной перемотки приходит с задержкой.
        // Не транслируем его обратно в комнату, иначе получается петля.
        if (performance.now() < seekSuppressUntil) return;
        hooks.onEvent?.('seeked', safeTime());
      });
      on(window.Twitch.Player.ERROR, () => {
        if (!destroyed) hooks.onError?.('Twitch не смог запустить это видео.');
      });
      on(window.Twitch.Player.PLAYBACK_BLOCKED, () => {
        if (!destroyed) hooks.onError?.('Браузер заблокировал автозапуск Twitch. Нажмите play.');
      });

      // READY иногда прилетает раньше, чем мы успеваем подписаться.
      // Опрашиваем API, пока он не начнёт отдавать статистику.
      readyPoll = setInterval(() => {
        if (ready || destroyed) {
          clearInterval(readyPoll);
          return;
        }
        try {
          const stats = player.getPlaybackStats?.();
          if (stats && typeof stats === 'object') markReady();
        } catch {
          /* ещё не готов */
        }
      }, 800);

      failTimer = setTimeout(() => {
        if (!ready && !destroyed) {
          hooks.onError?.('Twitch не ответил. Возможно, канал офлайн или запрещено встраивание.');
        }
      }, 15000);
    })
    .catch(() => {
      if (!destroyed) hooks.onError?.('Не загрузился Twitch API. Проверьте блокировщики.');
    });

  return {
    provider: 'twitch',
    readyPromise,
    isReady: () => ready && !destroyed,
    play: () => readyPromise.then(() => {
      if (!destroyed) {
        try {
          player.play();
        } catch {
          /* ignore */
        }
      }
    }),
    pause: () => readyPromise.then(() => {
      if (!destroyed) {
        try {
          player.pause();
        } catch {
          /* ignore */
        }
      }
    }),
    seek: (time) => {
      seekSuppressUntil = performance.now() + 4000;
      return readyPromise.then(() => {
        if (destroyed || video.kind === 'channel') return;
        try {
          player.seek(Math.max(0, time));
        } catch {
          /* ignore */
        }
      });
    },
    getTime: () => (ready ? safeTime() : 0),
    getDuration: () => (ready ? playerDuration() : 0),
    isPlaying: () => ready && !destroyed && localPlaying,
    isAd: () => false,
    setVolume: (value) => {
      volume = clamp(value, 0, 1);
      if (ready && !destroyed) {
        try {
          player.setVolume(volume);
        } catch {
          /* ignore */
        }
      }
    },
    setMuted: (value) => {
      muted = Boolean(value);
      if (ready && !destroyed) {
        try {
          player.setMuted(muted);
        } catch {
          /* ignore */
        }
      }
    },
    destroy: () => {
      destroyed = true;
      clearTimeout(failTimer);
      clearInterval(readyPoll);
      try {
        player?.destroy?.();
      } catch {
        /* ignore */
      }
      player = null;
      host.innerHTML = '';
    },
  };
}

/* ------------------------------------------------------------------ */
/*  Голосовой чат (WebRTC mesh)                                        */
/* ------------------------------------------------------------------ */

function sendVoice(target, data) {
  send({ type: 'voice', target, data });
}

function peerName(id) {
  return state.peers.get(id)?.name || 'собеседником';
}

function ensurePeer(peerId) {
  let entry = state.pcs.get(peerId);
  if (entry) return entry;

  const pc = new RTCPeerConnection({ iceServers: state.iceServers });
  const audio = document.createElement('audio');
  audio.autoplay = true;
  audio.playsInline = true;
  audio.muted = state.deafened;
  audio.volume = getVoiceVolume(state.peers.get(peerId)?.name || '');
  audio.dataset.peer = peerId;
  $('#audios').append(audio);

  entry = {
    pc,
    audio,
    polite: String(state.id) > String(peerId),
    makingOffer: false,
    ignoreOffer: false,
    restartAttempts: 0,
    restartTimer: null,
  };
  state.pcs.set(peerId, entry);

  pc.onnegotiationneeded = async () => {
    if (pc.signalingState === 'closed') return;
    try {
      entry.makingOffer = true;
      await pc.setLocalDescription();
      sendVoice(peerId, { description: pc.localDescription });
    } catch (error) {
      console.warn('[voice] negotiation failed', error);
    } finally {
      entry.makingOffer = false;
    }
  };

  pc.onicecandidate = ({ candidate }) => {
    if (candidate) sendVoice(peerId, { candidate });
  };

  pc.ontrack = (event) => {
    // В некоторых браузерах (Яндекс, Safari) трек приходит без streams[0].
    // Тогда собираем поток вручную, иначе аудиоэлемент останется пустым.
    audio.srcObject = event.streams[0] || new MediaStream([event.track]);
    audio.muted = state.deafened;
    audio.play()
      .then(() => {
        state.audioBlockedNotified = false;
      })
      .catch(() => {
        if (!state.audioBlockedNotified) {
          state.audioBlockedNotified = true;
          toast('Браузер заблокировал звук. Кликните по странице, чтобы включить.', 5000);
        }
      });
    updateVoiceStatus();
  };

  pc.onconnectionstatechange = () => {
    if (state.pcs.get(peerId) !== entry) return;

    if (pc.connectionState === 'connected') {
      clearTimeout(entry.restartTimer);
      entry.restartAttempts = 0;
      updateVoiceStatus();
      return;
    }

    if (pc.connectionState === 'failed') {
      updateVoiceStatus();
      attemptIceRestart(peerId);
      return;
    }

    if (pc.connectionState === 'disconnected') {
      updateVoiceStatus();
      clearTimeout(entry.restartTimer);
      entry.restartTimer = setTimeout(() => {
        if (state.pcs.get(peerId) === entry && pc.connectionState !== 'connected') {
          attemptIceRestart(peerId);
        }
      }, 5000);
    }
  };

  return entry;
}

function attemptIceRestart(peerId) {
  const entry = state.pcs.get(peerId);
  if (!entry) return;

  const { pc } = entry;
  if (pc.connectionState === 'connected') return;

  entry.restartAttempts = (entry.restartAttempts || 0) + 1;

  if (entry.restartAttempts > 3) {
    // Последняя попытка — собрать соединение заново.
    closePeer(peerId);
    const fresh = ensurePeer(peerId);
    primePeer(fresh, peerId);
    updateVoiceStatus();
    return;
  }

  if (entry.restartAttempts === 1) {
    toast(`Голос с ${peerName(peerId)} сорвался. Переподключаю…`, 3000);
  }

  try {
    pc.restartIce();
  } catch {
    /* ignore */
  }

  clearTimeout(entry.restartTimer);
  entry.restartTimer = setTimeout(() => {
    if (state.pcs.get(peerId) === entry && pc.connectionState !== 'connected') {
      attemptIceRestart(peerId);
    }
  }, 4000);
}

function reconnectVoice() {
  if (!state.room) return;

  if (!state.ws || state.ws.readyState !== WebSocket.OPEN) {
    toast('Связь с сервером потеряна, переподключаюсь…');
    connect();
    return;
  }

  if (!state.peers.size) {
    toast('В комнате пока никого нет.');
    return;
  }

  let touched = 0;
  for (const peerId of state.peers.keys()) {
    let entry = state.pcs.get(peerId);
    if (!entry) {
      entry = ensurePeer(peerId);
      primePeer(entry, peerId);
      touched++;
      continue;
    }

    entry.restartAttempts = 0;
    clearTimeout(entry.restartTimer);
    try {
      entry.pc.restartIce();
      touched++;
    } catch {
      /* ignore */
    }
  }

  if (touched) {
    toast('Переподключаю голос…', 2500);
  } else {
    toast('Микрофон выключен — включите его, чтобы говорить.');
  }
  updateVoiceStatus();
}

function updateVoiceStatus() {
  const el = document.querySelector('#voice-status');
  if (!el) return;

  if (!state.pcs.size) {
    el.textContent = state.mic.on ? 'Голос: микрофон включён, жду собеседника.' : '';
    return;
  }

  const entries = [...state.pcs.values()];
  const states = entries.map((entry) => entry.pc.connectionState);
  const audioBlocked = entries.some((entry) => entry.audio.srcObject && entry.audio.paused && !state.deafened);

  if (states.includes('failed')) {
    el.textContent = 'Голос: связь не пробилась, переподключаю…';
  } else if (states.every((value) => value === 'connected')) {
    el.textContent = audioBlocked
      ? 'Голос: связь есть, но звук заблокирован — кликните по странице.'
      : 'Голос: соединение установлено.';
  } else {
    el.textContent = 'Голос: подключаюсь…';
  }
}

function addLocalTracks(entry) {
  if (!entry || !state.mic.stream) return;
  for (const track of state.mic.stream.getAudioTracks()) {
    const exists = entry.pc.getSenders().some((sender) => sender.track === track);
    if (!exists) entry.pc.addTrack(track, state.mic.stream);
  }
}

function primePeer(entry, peerId) {
  if (!entry) return;
  if (state.mic.on) {
    addLocalTracks(entry);
    return;
  }
  // Прогрев делает только «неполит»-сторона, иначе оба шлют offer
  // одновременно, и при включении микрофонов звук может пойти в одну сторону.
  if (!entry.pc.getTransceivers().length && String(state.id) < String(peerId)) {
    try {
      entry.pc.addTransceiver('audio', { direction: 'recvonly' });
    } catch {
      /* ignore */
    }
  }
}

async function onVoiceSignal(from, data) {
  if (!from || !data) return;
  const entry = ensurePeer(from);
  const { pc } = entry;

  try {
    if (data.description) {
      const description = data.description;
      const collision = description.type === 'offer'
        && (entry.makingOffer || pc.signalingState !== 'stable');
      entry.ignoreOffer = !entry.polite && collision;
      if (entry.ignoreOffer) return;

      await pc.setRemoteDescription(description);
      if (description.type === 'offer') {
        await pc.setLocalDescription();
        sendVoice(from, { description: pc.localDescription });
      }
    } else if (data.candidate) {
      try {
        await pc.addIceCandidate(data.candidate);
      } catch (error) {
        if (!entry.ignoreOffer) throw error;
      }
    }
  } catch (error) {
    console.warn('[voice] signal error', error);
  }
}

function closePeer(peerId) {
  const entry = state.pcs.get(peerId);
  if (!entry) return;
  clearTimeout(entry.restartTimer);
  state.pcs.delete(peerId);
  try {
    entry.pc.close();
  } catch {
    /* ignore */
  }
  entry.audio.remove();
  updateVoiceStatus();
}

function resetVoice() {
  for (const [peerId, entry] of state.pcs) {
    clearTimeout(entry.restartTimer);
    try {
      entry.pc.close();
    } catch {
      /* ignore */
    }
    entry.audio.remove();
    state.pcs.delete(peerId);
  }
  updateVoiceStatus();
}

async function toggleMic() {
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast('Микрофон тут недоступен: нужен https или localhost.', 5000);
    return;
  }

  if (!state.mic.stream) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
        },
      });
      state.mic.stream = stream;
      state.mic.on = true;
      unlockAudio();
      for (const peerId of state.peers.keys()) {
        addLocalTracks(ensurePeer(peerId));
      }
    } catch (error) {
      const reason = error.name === 'NotAllowedError'
        ? 'Браузер не дал доступ к микрофону.'
        : `Микрофон не включился: ${error.message}`;
      toast(reason, 5000);
      return;
    }
  } else {
    state.mic.on = !state.mic.on;
  }

  for (const track of state.mic.stream.getAudioTracks()) track.enabled = state.mic.on;

  updateMicUi();
  renderPeers();
  updateVoiceStatus();
  send({ type: 'presence', mic: state.mic.on, muted: state.deafened });
}

function toggleDeafen() {
  state.deafened = !state.deafened;
  for (const entry of state.pcs.values()) entry.audio.muted = state.deafened;
  updateMicUi();
  renderPeers();
  send({ type: 'presence', mic: state.mic.on, muted: state.deafened });
}

function unlockAudio() {
  state.audioUnlocked = true;
  for (const entry of state.pcs.values()) {
    entry.audio.muted = state.deafened;
    if (entry.audio.srcObject && !state.deafened) {
      entry.audio.play().catch(() => {
        /* браузер всё ещё блокирует — попробуем на следующем клике */
      });
    }
  }
  updateVoiceStatus();
}

function updateMicUi() {
  const micButton = $('#mic-btn');
  micButton.textContent = '🎙';
  micButton.classList.toggle('live', state.mic.on);
  micButton.title = state.mic.on ? 'Микрофон включён' : 'Включить микрофон';
  micButton.setAttribute('aria-label', micButton.title);

  const deafenButton = $('#deafen-btn');
  deafenButton.textContent = state.deafened ? '🔇' : '🔊';
  deafenButton.classList.toggle('active', state.deafened);
  deafenButton.title = state.deafened ? 'Включить звук голосового чата' : 'Заглушить голосовой чат';
  deafenButton.setAttribute('aria-label', deafenButton.title);
}

function loadVoiceVolumes() {
  try {
    const saved = JSON.parse(localStorage.getItem('synchro-voice-volumes') || '{}');
    for (const [name, value] of Object.entries(saved)) {
      const volume = Number(value);
      if (Number.isFinite(volume)) state.voiceVolumes.set(name, clamp(volume, 0, 1));
    }
  } catch {
    /* ignore */
  }
}

function getVoiceVolume(name) {
  if (!name) return 1;
  return state.voiceVolumes.has(name) ? state.voiceVolumes.get(name) : 1;
}

function setVoiceVolume(name, value) {
  if (!name) return;
  const volume = clamp(value, 0, 1);
  state.voiceVolumes.set(name, volume);
  try {
    localStorage.setItem('synchro-voice-volumes', JSON.stringify(Object.fromEntries(state.voiceVolumes)));
  } catch {
    /* ignore */
  }
}

function renderPeers() {
  const list = $('#peers');
  list.innerHTML = '';

  const everyone = [
    { id: state.id, name: state.name, mic: state.mic.on, muted: state.deafened, me: true },
    ...state.peers.values(),
  ];

  for (const peer of everyone) {
    const item = document.createElement('li');
    item.className = 'peer';

    const avatar = document.createElement('span');
    avatar.className = 'avatar';
    avatar.dataset.color = String(nameHash(peer.name) % 6);
    avatar.textContent = String(peer.name || '?').trim().charAt(0).toUpperCase();

    const name = document.createElement('span');
    name.className = 'peer-name';
    name.textContent = peer.name;
    if (peer.me) {
      const tag = document.createElement('span');
      tag.className = 'you';
      tag.textContent = 'вы';
      name.append(' ', tag);
    }

    const status = document.createElement('span');
    status.className = `peer-mic${peer.mic && !peer.muted ? ' live' : ''}`;
    status.textContent = peer.muted ? '🔇' : peer.mic ? '🎙' : '💤';
    status.title = peer.muted ? 'звук выключен' : peer.mic ? 'в голосе' : 'не в голосе';

    if (!peer.me) {
      const volume = getVoiceVolume(peer.name);
      const volumeWrap = document.createElement('div');
      volumeWrap.className = 'peer-volume';

      const volumeIcon = document.createElement('span');
      volumeIcon.className = 'peer-vol-icon';
      volumeIcon.textContent = volume === 0 ? '🔇' : '🔊';

      const volumeRange = document.createElement('input');
      volumeRange.type = 'range';
      volumeRange.className = 'range peer-vol';
      volumeRange.min = '0';
      volumeRange.max = '1';
      volumeRange.step = '0.01';
      volumeRange.value = String(volume);
      volumeRange.setAttribute('aria-label', `Громкость ${peer.name}`);

      const existing = state.pcs.get(peer.id);
      if (existing) existing.audio.volume = volume;

      volumeRange.addEventListener('input', () => {
        const value = Number(volumeRange.value);
        setVoiceVolume(peer.name, value);
        const entry = state.pcs.get(peer.id);
        if (entry) entry.audio.volume = value;
        volumeIcon.textContent = value === 0 ? '🔇' : '🔊';
      });

      volumeWrap.append(volumeIcon, volumeRange);
      item.append(avatar, name, status, volumeWrap);
    } else {
      item.append(avatar, name, status);
    }

    list.append(item);
  }

  $('#peer-count').textContent = String(everyone.length);
  updateVoiceStatus();
}

/* ------------------------------------------------------------------ */
/*  Общий тик: дрейф и подсказки                                       */
/* ------------------------------------------------------------------ */

setInterval(() => {
  const player = state.player;
  if (!player) return;

  const ready = player.isReady();

  if (ready) {
    const duration = player.getDuration();
    if (Number.isFinite(duration) && duration > 0 && Math.abs(duration - state.duration) > 0.5) {
      state.duration = duration;
      updateDurationUi();
    }
  }

  if (ready && player.provider === 'youtube') {
    const actual = player.getTime();
    const wall = now();

    if (lastProgressSample && wall > state.suppressUntil) {
      const dt = (wall - lastProgressSample.wall) / 1000;
      const expectedDelta = player.isPlaying() ? dt : 0;
      const delta = actual - lastProgressSample.time;
      const expectedPosition = state.anchorPos + (wall - state.anchorAt) / 1000;
      const adLike = Boolean(player.isAd?.())
        || (actual < 45 && state.playing && expectedPosition > actual + 45);

      // Пользователь дёрнул родную таймлинию YouTube — разносим перемотку
      // по комнате, вместо того чтобы через секунду откатить её дрейфом.
      if (!adLike && Math.abs(delta - expectedDelta) > 2.5) {
        lastProgressSample = { time: actual, wall };
        sendControl('seek', actual);
        return;
      }
    }

    lastProgressSample = { time: actual, wall };
  }

  if (state.pendingSync && ready) {
    const live = isLiveVideo();
    const expected = state.anchorPos + (now() - state.anchorAt) / 1000;
    const tolerance = player.provider === 'rutube' ? 2.5 : player.provider === 'vk' ? 2.2 : 1.6;
    const matched = live
      ? (state.playing ? player.isPlaying() : !player.isPlaying())
      : state.playing
        ? player.isPlaying() && Math.abs(player.getTime() - expected) <= tolerance + 0.8
        : !player.isPlaying() && Math.abs(player.getTime() - state.anchorPos) <= 1.2;
    const timedOut = !player.isAd?.() && now() - state.pendingSince > 8000;
    if (matched || timedOut) state.pendingSync = false;
  }

  if (state.playing && ready) {
    const expected = state.anchorPos + (now() - state.anchorAt) / 1000;
    const actual = player.getTime();
    const tolerance = player.provider === 'twitch'
      ? 4.5
      : player.provider === 'rutube'
        ? 2.5
        : player.provider === 'vk'
          ? 2.2
          : 1.6;
    const inAd = Boolean(player.isAd?.()) || (player.provider === 'youtube' && actual < 45 && expected > actual + 45);
    const beyondEnd = state.duration > 0 && expected > state.duration - 0.4;
    const seekCooldown = player.provider === 'twitch' ? 6000 : 0;

    if (
      player.isPlaying()
      && !inAd
      && !beyondEnd
      && !isLiveVideo()
      && Math.abs(actual - expected) > tolerance
      && now() - lastDriftSeekAt > seekCooldown
    ) {
      lastDriftSeekAt = now();
      player.seek(expected);
    }

    if (
      player.provider !== 'twitch'
      && !player.isPlaying()
      && !player.isAd?.()
      && now() - state.anchorAt > 4000
      && !beyondEnd
    ) {
      $('#resume-hint').classList.remove('hidden');
    } else if (player.isPlaying() || player.isAd?.() || player.provider === 'twitch') {
      $('#resume-hint').classList.add('hidden');
    }
  }

  if (!state.dragging) updateTimeUi(player.getTime(), state.duration);
  updatePlayUi();
}, 800);

/* ------------------------------------------------------------------ */
/*  Лобби и запуск                                                     */
/* ------------------------------------------------------------------ */

(function init() {
  const input = $('#login-name');
  const savedName = (localStorage.getItem('synchro-name') || '').trim();
  input.value = savedName;

  loadVoiceVolumes();
  loadHistory();
  renderHistory();
  updateVolUi();
  updateMicUi();
  bindControls();

  async function startSession() {
    if (state.room) return;

    const name = input.value.trim().slice(0, 24) || `Гость-${Math.random().toString(36).slice(2, 6)}`;
    state.name = name;
    state.room = 'main';
    localStorage.setItem('synchro-name', name);

    $('#login-screen').classList.add('hidden');
    showApp();

    // Важно: TURN-конфиг должен быть получен до подключения к комнате,
    // иначе прогретый PeerConnection соберётся только со STUN.
    try {
      const response = await fetch('/api/config', {
        cache: 'no-store',
        signal: AbortSignal.timeout(8000),
      });
      const config = await response.json();
      if (Array.isArray(config.iceServers) && config.iceServers.length) {
        state.iceServers = config.iceServers;
      }
    } catch {
      /* остаёмся на STUN по умолчанию */
    }

    connect();
  }

  $('#login-btn').addEventListener('click', startSession);
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') startSession();
  });

  if (savedName) {
    // Уже заходили — возвращаемся в комнату без повторного ввода имени.
    startSession();
  } else {
    $('#login-screen').classList.remove('hidden');
    setTimeout(() => input.focus(), 100);
  }
})();
