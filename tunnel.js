'use strict';

/**
 * Держит туннель localtunnel живым и на одном адресе.
 * Если localtunnel вместо нужного имени выдаёт случайное — клиент
 * перезапускается, пока имя не освободится. Ссылка в консоли не меняется.
 */

const { spawn } = require('node:child_process');

const PORT = Number(process.env.PORT) || 3000;
const SUBDOMAIN = process.env.SUBDOMAIN || 'synchro2people7f3k';
const EXPECTED_URL = `https://${SUBDOMAIN}.loca.lt`;
const EXPECTED_HOST = `${SUBDOMAIN}.loca.lt`;

let child = null;
let bound = false;
let failures = 0;
let attempts = 0;
let stopping = false;
let restartTimer = null;

function log(...args) {
  console.log(`[${new Date().toLocaleTimeString('ru-RU')}]`, ...args);
}

function startTunnel() {
  if (stopping) return;
  attempts += 1;
  log(`Запускаю localtunnel (попытка ${attempts})...`);

  child = spawn(
    'cmd.exe',
    ['/c', 'npx', '--yes', 'localtunnel', '--port', String(PORT), '--subdomain', SUBDOMAIN],
    { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
  );

  let buffer = '';
  child.stdout.on('data', (chunk) => {
    const text = chunk.toString();
    buffer += text;
    const match = buffer.match(/your url is:\s*(\S+)/i);
    if (!match) return;
    buffer = '';

    const url = match[1].trim().replace(/\/+$/, '');
    let host = '';
    try {
      host = new URL(url).hostname;
    } catch {
      /* ignore */
    }

    if (host !== EXPECTED_HOST) {
      log(`localtunnel выдал ${host || url} вместо ${EXPECTED_HOST}. Освобождаю имя и пробую снова.`);
      killTunnel();
      return;
    }

    bound = true;
    failures = 0;
    log(`Публичная ссылка: ${EXPECTED_URL}`);
  });

  child.stderr.on('data', (chunk) => process.stderr.write(chunk));

  child.on('exit', (code) => {
    child = null;
    bound = false;
    failures = 0;
    if (stopping) return;
    log(`Клиент туннеля завершился (код ${code}). Перезапуск через 4 секунды...`);
    scheduleRestart(4000);
  });
}

function scheduleRestart(delay) {
  clearTimeout(restartTimer);
  restartTimer = setTimeout(startTunnel, delay);
}

function killTunnel() {
  bound = false;
  failures = 0;
  if (!child) return;
  const pid = child.pid;
  log('Останавливаю клиент туннеля...');
  try {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  } catch {
    try {
      child.kill();
    } catch {
      /* ignore */
    }
  }
}

async function check() {
  if (stopping || !bound) return;

  try {
    const local = await fetch(`http://127.0.0.1:${PORT}/api/config`, {
      signal: AbortSignal.timeout(5000),
    });
    if (!local.ok) return; // локальный сервер лежит — туннель тут ни при чём
  } catch {
    return;
  }

  try {
    const response = await fetch(`${EXPECTED_URL}/api/config`, {
      headers: { 'bypass-tunnel-reminder': '1', 'user-agent': 'synchro-healthcheck' },
      signal: AbortSignal.timeout(15000),
    });
    if (response.ok) {
      failures = 0;
      return;
    }
    failures += 1;
    log(`Публичная ссылка ответила ${response.status}. Проверок подряд: ${failures}`);
  } catch (error) {
    failures += 1;
    log(`Публичная ссылка не отвечает: ${error.message}. Проверок подряд: ${failures}`);
  }

  if (failures >= 3) {
    log('Три проверки подряд неудачные — перезапускаю туннель.');
    killTunnel();
  }
}

process.on('SIGINT', () => {
  stopping = true;
  killTunnel();
  setTimeout(() => process.exit(0), 700);
});
process.on('SIGTERM', () => {
  stopping = true;
  killTunnel();
  setTimeout(() => process.exit(0), 700);
});

log(`Локальный сервер: http://localhost:${PORT}`);
log(`Ссылка для друзей: ${EXPECTED_URL}`);
log('Закрыть туннель: Ctrl+C');
console.log('');

startTunnel();
setTimeout(check, 20000);
setInterval(check, 30000);
