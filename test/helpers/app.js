// Starts the real server (server/index.js) as a child process for a test, with its own temp
// DATA_DIR and a free high port, plus a small cookie-aware client. Nothing is written to the
// repository's data/ folder and no real ModelArk API is called (see fake-ark.js).
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { FAKE_KEY } from './fake-ark.js';

// APP_ROOT points the tests at another checkout of the app (e.g. an export of an older commit).
export const ROOT = process.env.APP_ROOT ? path.resolve(process.env.APP_ROOT) : path.resolve(import.meta.dirname, '..', '..');
export const ADMIN_TOKEN = 'test-admin-token-0123456789';
export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
export const tmpDir = (name = 'scl-test-') => fs.mkdtempSync(path.join(os.tmpdir(), name));

/** Waits until fn() returns something truthy (it may be async); throws after `ms`. */
export async function until(fn, ms = 8000, what = 'condition') {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error(`timed out after ${ms} ms waiting for ${what}`);
    await sleep(50);
  }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.on('error', reject);
    s.listen(0, '127.0.0.1', () => { const { port } = s.address(); s.close(() => resolve(port)); });
  });
}

// Every setting is given explicitly, so a .env file in the checkout cannot change a test, and the
// upstream address defaults to a closed local port: a test that forgets its fake upstream fails
// instead of reaching the real API.
const BASE_ENV = {
  HOST: '127.0.0.1', BASE_PATH: '', PUBLIC_BASE_URL: '', APP_SECRET: 'test-app-secret', ADMIN_TOKEN,
  ARK_API_KEY: FAKE_KEY, ARK_BASE_URL: 'http://127.0.0.1:9', MOCK: '0',
  SEED_LLM_MODEL: 'fake-seed', SEED_LLM_ENABLED: '1', SEED_LLM_TIMEOUT_SEC: '20',
  SEEDREAM_MODEL: 'fake-seedream', SEEDREAM_SIZE: '1080x1920', SEEDREAM_SEND_SEED: '1',
  SEEDANCE_MODEL: 'fake-seedance', SEEDANCE_RESOLUTION: '720p', SEEDANCE_DURATION: '10', SEEDANCE_SEND_SEED: '1', SEEDANCE_AUDIO: '0',
  POSTER_CONCURRENCY: '6', VIDEO_MAX_INFLIGHT: '10', VIDEO_POLL_SEC: '0.2', VIDEO_TASK_TIMEOUT_SEC: '900',
  POSTER_ETA_SEC: '60', VIDEO_ETA_SEC: '90', POSTER_MAX_PER_SESSION: '3', VIDEO_MAX_PER_SESSION: '2',
  PHONE_DAILY_VIDEOS: '3', PHONE_DAILY_POSTERS: '10', PHONE_DAILY_STORIES: '30', PHONE_MAX_FLOWS: '2',
  TEST_PHONES: '', TEST_PHONE_DAILY: '50', SITE_DAILY_VIDEOS: '1000',
  KAKAO_PROVIDER: 'off', KAKAO_WEBHOOK_URL: '', KAKAO_WEBHOOK_TOKEN: '', KAKAO_TEMPLATE_CODE: '', KAKAO_JS_KEY: '',
  RESULT_TTL_DAYS: '14', RETENTION_DAYS: '30', MOCK_POSTER_DELAY_SEC: '0', MOCK_VIDEO_DELAY_SEC: '0',
  SCREEN_AUTO_APPROVE: '1', SCREEN_KEY: '',
};

/**
 * env: settings for this app (a value of undefined leaves the variable unset, i.e. the default).
 * dataDir: reuse a data folder (restart tests); otherwise a new temp folder, removed by stop().
 */
export async function startApp(env = {}, { dataDir } = {}) {
  const dir = dataDir || tmpDir();
  const port = await freePort();
  const all = { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, ...BASE_ENV, ...env, PORT: String(port), DATA_DIR: dir };
  for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
  const child = spawn(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(ROOT, 'server', 'index.js')], { env: all, stdio: ['ignore', 'pipe', 'pipe'] });
  let log = '';
  child.stdout.on('data', (d) => { log += d; });
  child.stderr.on('data', (d) => { log += d; });
  const exited = new Promise((r) => child.on('exit', r));
  const alive = () => child.exitCode === null && child.signalCode === null;
  const base = `http://127.0.0.1:${port}${all.BASE_PATH || ''}`;
  await until(async () => {
    if (!alive()) throw new Error(`the app stopped while starting:\n${log}`);
    return fetch(`${base}/api/bootstrap`).then((r) => r.ok, () => false);
  }, 15000, 'the app to start');
  return {
    port, base, dir, alive, log: () => log,
    /** kill -9, as a crash or power loss would; the data folder is kept for a restart. */
    async crash() { child.kill('SIGKILL'); await exited; },
    async stop() { if (alive()) child.kill('SIGTERM'); await exited; if (!dataDir) fs.rmSync(dir, { recursive: true, force: true }); },
  };
}

/** One visitor's browser: keeps the session cookie between calls. */
export class Visitor {
  constructor(app, headers = {}) { this.app = app; this.headers = headers; this.cookie = ''; }
  async call(method, p, body) {
    const headers = { ...this.headers };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (this.cookie) headers.Cookie = this.cookie;
    const res = await fetch(this.app.base + p, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined, redirect: 'manual' });
    for (const c of res.headers.getSetCookie()) { const v = c.split(';')[0]; if (v.startsWith('scl_sid=') && v.length > 8) this.cookie = v; }
    return { status: res.status, data: await res.json().catch(() => ({})) };
  }
  post(p, body = {}) { return this.call('POST', p, body); }
  get(p) { return this.call('GET', p); }
  async session() { return (await this.get('/api/session')).data.session; }
  /** New session + phone number. */
  async start(phone) {
    await this.post('/api/session', {});
    return this.post('/api/session/phone', { phone, consentPrivacy: true });
  }
  async story(director = 'tester') {
    await this.post('/api/session/genre', { genre: 'action' });
    return this.post('/api/story', { keywords: { who: 0, when: 0, where: 0, what: 0, how: 0, why: 0 }, director });
  }
  /** Asks for a poster and waits until it is done or failed. Returns { status (HTTP), code, poster }. */
  async poster() {
    const r = await this.post('/api/poster');
    if (r.status !== 200) return { status: r.status, code: r.data.code };
    const s = await until(async () => { const x = await this.session(); return ['done', 'failed'].includes(x.poster.status) && x; }, 10000, 'the poster');
    return { status: 200, poster: s.poster };
  }
  /** Phone, story and a finished poster: ready to ask for a trailer. */
  async ready(phone) {
    const p = await this.start(phone);
    if (p.status !== 200) throw new Error(`phone step answered ${p.status} ${p.data.code}`);
    const st = await this.story();
    if (st.status !== 200) throw new Error(`story step answered ${st.status} ${st.data.code}`);
    const po = await this.poster();
    if (po.poster?.status !== 'done') throw new Error(`poster step ended as ${JSON.stringify(po)}`);
    return this;
  }
  async videoStatus() { return (await this.session()).video.status; }
}

export const admin = (app, token = ADMIN_TOKEN) => ({
  post: (p, body) => fetch(app.base + p, { method: 'POST', headers: { 'x-admin-token': token, 'Content-Type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json()),
  get: (p) => fetch(app.base + p, { headers: { 'x-admin-token': token } }).then((r) => r.json()),
});
