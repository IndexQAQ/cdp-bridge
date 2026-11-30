#!/usr/bin/env node
/**
 * cdp-bridge - drive a real Chrome that lives OUTSIDE your process sandbox.
 *
 * The problem this solves: many agent runtimes (and CI wrappers, and Windows
 * job objects) hand their child processes a token that Chromium refuses to
 * work under. Chromium dies before it can even print a useful message:
 *
 *   FATAL:mojo\public\cpp\platform\platform_channel.cc:112
 *   Check failed: . : Access is denied. (0x5)
 *
 * Copying chrome.exe somewhere else does not help - the blocker is the
 * process token, not the file location. The only thing that works is to run
 * the browser somewhere it is allowed to start, and talk to it over a socket.
 * That socket protocol is the Chrome DevTools Protocol (CDP), and it is just
 * HTTP + WebSocket, which a restricted process CAN do.
 *
 *   +-----------------+      CDP over 127.0.0.1     +----------+
 *   | restricted side | --------------------------> |  Chrome  |
 *   |  node cli.mjs   |    plain HTTP + WebSocket   | (healthy)|
 *   +-----------------+                             +----------+
 *
 * Commands:
 *   start                    launch the shared browser (detached)
 *   status                   is it up?
 *   stop                     shut it down
 *   fetch <url> [options]    open a tab, dump rendered content
 *
 * fetch options:
 *   --html              full outerHTML instead of innerText
 *   --shot=<path>       also write a PNG screenshot
 *   --max=N             truncate output (default 200000)
 *   --timeout=MS        navigation timeout (default 30000)
 *   --wait=MS           extra settle time after load (default 800)
 *   --json              emit a JSON envelope instead of raw text
 */

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// ---------------------------------------------------------------------------
// configuration
// ---------------------------------------------------------------------------

const IS_WIN = process.platform === 'win32';
const IS_MAC = process.platform === 'darwin';

const PORT = Number(process.env.CDP_PORT || 9222);
const BASE = `http://127.0.0.1:${PORT}`;

// Chromium allows only ONE process per user-data-dir. Two instances pointed at
// the same directory fight over the singleton lock: the second one silently
// hands off to the first and exits, so a different --remote-debugging-port
// never appears to come up. Keying the default profile by port keeps separate
// instances independent, which matters when you run more than one.
const PROFILE =
  process.env.CHROME_PROFILE ||
  path.join(os.homedir(), '.cdp-bridge', `profile-${PORT}`);

/** Common install locations, checked in order. */
const WIN_CANDIDATES = [
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
  path.join(
    process.env.LOCALAPPDATA || '',
    'Google\\Chrome\\Application\\chrome.exe'
  ),
  'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  path.join(
    process.env.LOCALAPPDATA || '',
    'Microsoft\\Edge\\Application\\msedge.exe'
  ),
];

const MAC_CANDIDATES = [
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  '/Applications/Brave Browser.app/Contents/MacOS/Brave Browser',
];

const NIX_CANDIDATES = [
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/snap/bin/chromium',
  '/usr/bin/microsoft-edge',
];

function findBrowser() {
  if (process.env.CHROME_PATH) {
    return fs.existsSync(process.env.CHROME_PATH) ? process.env.CHROME_PATH : null;
  }
  const list = IS_WIN ? WIN_CANDIDATES : IS_MAC ? MAC_CANDIDATES : NIX_CANDIDATES;
  for (const p of list) {
    if (p && fs.existsSync(p)) return p;
  }
  // Last resort: trust PATH.
  for (const name of ['google-chrome', 'chromium', 'chrome', 'msedge']) {
    const dirs = (process.env.PATH || '').split(path.delimiter);
    for (const d of dirs) {
      const cand = path.join(d, IS_WIN ? name + '.exe' : name);
      if (fs.existsSync(cand)) return cand;
    }
  }
  return null;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A cancellable sleep.
 *
 * Why this exists: `Promise.race([loadEvent, sleep(ms)])` returns as soon as
 * the load event fires, but race() does not CANCEL the loser. The timer stays
 * pending, and Node keeps the event loop alive until every timer has fired --
 * so a process that finished its work in 0.9s can sit there for the full
 * timeout before exiting.
 *
 * This file happens to call process.exit() at the end of every path, which
 * masks the symptom. A sibling tool without that forced exit measured 30.2s
 * for a page that loaded in 0.9s, purely from the orphaned timer. Clearing it
 * makes correctness independent of how the process happens to terminate, so
 * a future refactor cannot silently reintroduce the stall.
 */
function sleepCancellable(ms) {
  let timer;
  const p = new Promise((resolve) => {
    timer = setTimeout(resolve, ms);
  });
  p.cancel = () => clearTimeout(timer);
  return p;
}

// ---------------------------------------------------------------------------
// browser lifecycle
// ---------------------------------------------------------------------------

async function versionInfo(timeoutMs = 1500) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch(`${BASE}/json/version`, { signal: ac.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Launch a detached browser process.
 *
 * Detaching matters: a child started as a normal background job is killed
 * along with its parent's process group, which would take the browser down
 * the moment the command that started it exits. Each platform needs its own
 * incantation to fully escape the group.
 */
async function launchDetached(exe) {
  const args = [
    '--headless=new',
    '--disable-gpu',
    `--remote-debugging-port=${PORT}`,
    // Bind the debugging socket to loopback only. Without this, the CDP
    // endpoint is reachable from the network, and anyone who can reach it
    // controls the browser (and therefore the user's cookies).
    '--remote-debugging-address=127.0.0.1',
    `--user-data-dir=${PROFILE}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--hide-crash-restore-bubble',
    '--disable-crash-reporter',
    'about:blank',
  ];

  if (IS_WIN) {
    // Start-Process is what actually detaches on Windows: it creates the
    // browser in its own process group, so the browser survives this script
    // exiting (and survives the parent job object being torn down).
    //
    // Do NOT add {detached:true} to this spawn. Start-Process already does
    // the detaching, and marking the wrapper as detached lets Node tear the
    // wrapper down immediately - PowerShell never gets to run Start-Process
    // and the browser silently never appears. Waiting for the wrapper to
    // exit is correct and costs ~0.5s.
    const quoted = args.map((a) => `'${a.replace(/'/g, "''")}'`).join(',');
    const child = spawn(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `Start-Process -FilePath '${exe.replace(/'/g, "''")}' ` +
          `-ArgumentList ${quoted} -WindowStyle Hidden`,
      ],
      { stdio: 'ignore' }
    );
    await new Promise((resolve) => {
      child.on('exit', resolve);
      child.on('error', resolve);
    });
    return;
  }

  // POSIX: setsid() via detached + a fresh session, stdio redirected so the
  // process is not tied to our terminal.
  const out = fs.openSync(path.join(os.tmpdir(), 'cdp-bridge.log'), 'a');
  const child = spawn(exe, args, {
    detached: true,
    stdio: ['ignore', out, out],
  });
  child.unref();
}

async function cmdStart() {
  const running = await versionInfo();
  if (running) {
    console.log(`already running on port ${PORT} (${running.Browser})`);
    return 0;
  }

  const exe = findBrowser();
  if (!exe) {
    console.error(
      'No Chrome/Chromium/Edge found.\n' +
        'Set CHROME_PATH to the executable and try again.'
    );
    return 1;
  }

  fs.mkdirSync(PROFILE, { recursive: true });
  await launchDetached(exe);

  for (let i = 0; i < 50; i++) {
    await sleep(400);
    const info = await versionInfo();
    if (info) {
      console.log(`started: ${info.Browser}`);
      console.log(`exe:     ${exe}`);
      console.log(`port:    ${PORT}`);
      console.log(`profile: ${PROFILE}`);
      return 0;
    }
  }

  console.error(
    `Browser did not come up on port ${PORT}.\n` +
      'If you are inside a restricted sandbox, note that start must run where\n' +
      'the process token allows Chromium to initialise. See README.' 
  );
  return 1;
}

async function cmdStatus() {
  const info = await versionInfo();
  if (!info) {
    console.log(`DOWN (port ${PORT})`);
    return 1;
  }
  console.log(`UP   ${info.Browser}`);
  console.log(`ws   ${info.webSocketDebuggerUrl}`);
  console.log(`port ${PORT}`);
  if (info['User-Agent']) console.log(`ua   ${info['User-Agent']}`);
  return 0;
}

async function cmdStop() {
  const info = await versionInfo();
  if (!info) {
    console.log('not running');
    return 0;
  }
  const ws = new WebSocket(info.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = () => reject(new Error('cannot connect to browser'));
  });
  ws.send(JSON.stringify({ id: 1, method: 'Browser.close' }));

  // Browser.close is asynchronous: the socket drops first and the process
  // exits a moment later. Poll until the port is actually free, otherwise the
  // next `start` races a dying browser for the profile lock.
  for (let i = 0; i < 30; i++) {
    await sleep(300);
    if (!(await versionInfo(400))) {
      console.log('stopped');
      return 0;
    }
  }
  console.log('stop requested, but the browser is still responding');
  return 1;
}

// ---------------------------------------------------------------------------
// minimal CDP client
// ---------------------------------------------------------------------------

class CDP {
  #ws;
  #id = 0;
  #pending = new Map();
  #handlers = new Map();

  constructor(url) {
    this.#ws = new WebSocket(url);
    this.#ws.onmessage = (ev) => {
      let msg;
      try {
        msg = JSON.parse(ev.data);
      } catch {
        return;
      }
      if (msg.id && this.#pending.has(msg.id)) {
        const { resolve, reject } = this.#pending.get(msg.id);
        this.#pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        const fn = this.#handlers.get(msg.method);
        if (fn) fn(msg.params);
      }
    };
  }

  open() {
    return new Promise((resolve, reject) => {
      this.#ws.onopen = resolve;
      this.#ws.onerror = () => reject(new Error('ws connect failed'));
    });
  }

  on(method, fn) {
    this.#handlers.set(method, fn);
  }

  send(method, params = {}) {
    const id = ++this.#id;
    return new Promise((resolve, reject) => {
      this.#pending.set(id, { resolve, reject });
      this.#ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    try {
      this.#ws.close();
    } catch {
      /* already gone */
    }
  }
}

async function openTab() {
  // /json/new needs PUT on modern Chrome; older builds accept GET.
  let res = await fetch(`${BASE}/json/new?about:blank`, { method: 'PUT' });
  if (!res.ok) res = await fetch(`${BASE}/json/new?about:blank`);
  if (!res.ok) throw new Error(`cannot open tab (HTTP ${res.status})`);
  return await res.json();
}

async function fetchPage(url, opts) {
  const timeout = opts.timeout ?? 30000;
  const settle = opts.wait ?? 800;
  const max = opts.max ?? 200000;

  const tab = await openTab();
  const cdp = new CDP(tab.webSocketDebuggerUrl);
  await cdp.open();

  let resolveLoad;
  const loadP = new Promise((r) => (resolveLoad = r));
  cdp.on('Page.loadEventFired', () => resolveLoad());

  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  const nav = await cdp.send('Page.navigate', { url });
  if (nav.errorText) {
    cdp.close();
    throw new Error(`navigate failed: ${nav.errorText}`);
  }

  // Whoever wins, cancel the timeout so the process can exit immediately.
  const bail = sleepCancellable(timeout);
  await Promise.race([loadP, bail]);
  bail.cancel();

  await sleep(settle);

  const expr = opts.html
    ? 'document.documentElement.outerHTML'
    : '(document.body ? document.body.innerText : document.documentElement.innerText)';

  const evaluated = await cdp.send('Runtime.evaluate', {
    expression: expr,
    returnByValue: true,
  });

  const titleRes = await cdp.send('Runtime.evaluate', {
    expression: 'document.title',
    returnByValue: true,
  });

  let text = evaluated?.result?.value ?? '';
  const total = text.length;
  if (text.length > max) text = text.slice(0, max) + '\n...[truncated]';

  if (opts.shot) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    fs.writeFileSync(opts.shot, Buffer.from(shot.data, 'base64'));
  }

  cdp.close();
  await fetch(`${BASE}/json/close/${tab.id}`).catch(() => {});

  return { title: titleRes?.result?.value ?? '', text, total };
}

// ---------------------------------------------------------------------------
// cli
// ---------------------------------------------------------------------------

function parseArgs(argv) {
  const o = { positional: [] };
  for (const a of argv) {
    if (a === '--html') o.html = true;
    else if (a === '--json') o.json = true;
    else if (a.startsWith('--shot=')) o.shot = a.slice(7);
    else if (a.startsWith('--max=')) o.max = Number(a.slice(6));
    else if (a.startsWith('--timeout=')) o.timeout = Number(a.slice(10));
    else if (a.startsWith('--wait=')) o.wait = Number(a.slice(7));
    else o.positional.push(a);
  }
  return o;
}

const HELP = `cdp-bridge - drive a real browser that lives outside your sandbox

  node cli.mjs start                 launch the shared browser (detached)
  node cli.mjs status                is it up?
  node cli.mjs stop                  shut it down
  node cli.mjs fetch <url> [opts]    render a page and print its text

fetch options
  --html            print outerHTML instead of innerText
  --shot=<path>     also save a PNG screenshot
  --max=N           truncate output (default 200000)
  --timeout=MS      navigation timeout (default 30000)
  --wait=MS         settle time after load (default 800)
  --json            wrap the result in a JSON envelope

env
  CHROME_PATH       explicit browser executable
  CDP_PORT          debugging port (default 9222)
  CHROME_PROFILE    profile directory`;

async function main() {
  const [, , cmd, ...rest] = process.argv;

  if (!cmd || cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log(HELP);
    return 0;
  }
  if (cmd === 'start') return await cmdStart();
  if (cmd === 'status') return await cmdStatus();
  if (cmd === 'stop') return await cmdStop();

  if (cmd === 'fetch') {
    const o = parseArgs(rest);
    const url = o.positional[0];
    if (!url) {
      console.error('fetch needs a URL');
      return 2;
    }
    if (!(await versionInfo())) {
      console.error(`browser is not running on port ${PORT}; run: node cli.mjs start`);
      return 3;
    }
    try {
      const r = await fetchPage(url, o);
      if (o.json) {
        process.stdout.write(
          JSON.stringify({ url, title: r.title, length: r.total, text: r.text }, null, 2)
        );
        return 0;
      }
      console.error(`# ${r.title} (${r.total} chars)`);
      process.stdout.write(r.text);
      return 0;
    } catch (err) {
      console.error(`ERR ${err.message}`);
      return 4;
    }
  }

  console.error(`unknown command: ${cmd}`);
  console.error(HELP);
  return 2;
}

process.exit(await main());
