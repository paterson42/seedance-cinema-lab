import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// DATA_DIR (real environment variable only, not .env) moves the database and media elsewhere,
// e.g. a temp folder for `npm test`.
export const DATA_DIR = process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR) : path.join(ROOT, 'data');
export const MEDIA_DIR = path.join(DATA_DIR, 'media');
export const PUBLIC_DIR = path.join(ROOT, 'public');
export const CONTENT_FILE = path.join(ROOT, 'config', 'content.json');

fs.mkdirSync(MEDIA_DIR, { recursive: true });

// Minimal .env loader (no dependency). Real environment variables win.
const envFile = path.join(ROOT, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (!m || line.trim().startsWith('#')) continue;
    let v = m[2];
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    if (process.env[m[1]] === undefined) process.env[m[1]] = v;
  }
}

const env = (k, d = '') => (process.env[k] ?? '').trim() || d;
const num = (k, d) => {
  const v = Number(env(k, ''));
  return Number.isFinite(v) && env(k, '') !== '' ? v : d;
};
const bool = (k, d) => {
  const v = env(k, '');
  return v === '' ? d : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase());
};

function persistentSecret(file, bytes) {
  const p = path.join(DATA_DIR, file);
  if (fs.existsSync(p)) return fs.readFileSync(p, 'utf8').trim();
  const s = crypto.randomBytes(bytes).toString('base64url');
  fs.writeFileSync(p, s, { mode: 0o600 });
  return s;
}

const port = num('PORT', 3000);
const arkKey = env('ARK_API_KEY');

export const config = {
  port,
  // Address to listen on. Empty = every interface (local rehearsal from a phone on the same Wi-Fi).
  // Behind Caddy on the same machine, 127.0.0.1 keeps the port unreachable from outside.
  host: env('HOST'),
  // Path prefix when several demos share one domain, e.g. /cinema. Empty = the domain root.
  basePath: (() => { const b = env('BASE_PATH', '').trim().replace(/^\/*|\/*$/g, ''); return b ? `/${b}` : ''; })(),
  publicBaseUrl: env('PUBLIC_BASE_URL', `http://localhost:${port}`).replace(/\/$/, ''),
  publicBaseUrlSet: !!env('PUBLIC_BASE_URL'),
  appSecret: env('APP_SECRET') || persistentSecret('.secret', 32),
  adminToken: env('ADMIN_TOKEN') || persistentSecret('.admin-token', 12),
  mock: !arkKey || bool('MOCK', false),
  ark: {
    apiKey: arkKey,
    baseUrl: env('ARK_BASE_URL', 'https://ark.ap-southeast.bytepluses.com/api/v3').replace(/\/$/, ''),
    llmModel: env('SEED_LLM_MODEL', 'seed-1-6-250615'),
    llmEnabled: bool('SEED_LLM_ENABLED', true),
    // After this the story falls back to the built-in template.
    llmTimeoutSec: num('SEED_LLM_TIMEOUT_SEC', 45),
    imageModel: env('SEEDREAM_MODEL', 'seedream-4-0-250828'),
    // The booth screens are portrait 9:16 panels. The trailer follows the poster's aspect
    // (Seedance rejects --ratio for first-frame video), so this size locks both to 9:16.
    imageSize: env('SEEDREAM_SIZE', '1080x1920'),
    imageSendSeed: bool('SEEDREAM_SEND_SEED', true),
    videoModel: env('SEEDANCE_MODEL', 'seedance-1-0-pro-250528'),
    videoResolution: env('SEEDANCE_RESOLUTION', '720p'),
    videoDuration: num('SEEDANCE_DURATION', 10),
    videoSendSeed: bool('SEEDANCE_SEND_SEED', true),
    // Seedance 2.x adds an AI soundtrack by default; it can trip the copyright filter and the
    // booth screens play muted anyway, so it is off unless asked for.
    videoAudio: bool('SEEDANCE_AUDIO', false),
  },
  queue: {
    posterConcurrency: num('POSTER_CONCURRENCY', 6),
    videoMaxInflight: num('VIDEO_MAX_INFLIGHT', 10),
    videoPollSec: num('VIDEO_POLL_SEC', 8),
    // A submitted Seedance task that is still not finished after this long is given up (its slot is freed).
    videoTaskTimeoutSec: num('VIDEO_TASK_TIMEOUT_SEC', 900),
    // Starting estimates for the countdowns; replaced by the median of real runs once a few finish.
    posterEtaSec: num('POSTER_ETA_SEC', 60),
    videoEtaSec: num('VIDEO_ETA_SEC', 90),
    posterMaxPerSession: num('POSTER_MAX_PER_SESSION', 3),
    videoMaxPerSession: num('VIDEO_MAX_PER_SESSION', 2),
  },
  // Per phone number per day (Seoul time), across all of that number's sessions. Failures do not count.
  limits: {
    phoneDailyVideos: num('PHONE_DAILY_VIDEOS', 3),
    phoneDailyPosters: num('PHONE_DAILY_POSTERS', 10),
    phoneDailyStories: num('PHONE_DAILY_STORIES', 30),
    // Experiences per person (a session that made a poster). 0 = unlimited. Staff can grant +1 in /admin.
    phoneMaxFlows: num('PHONE_MAX_FLOWS', 2),
    // Staff test numbers (comma separated): no list / experience / per-session limits, and their own
    // looser daily cap. No default: a number written in this public repository is not a secret.
    testPhones: env('TEST_PHONES').split(',').map((p) => p.replace(/\D/g, '')).filter(Boolean),
    // Per test number per day, for each of story / poster / trailer.
    testPhoneDaily: num('TEST_PHONE_DAILY', 50),
    // Fuse for the whole site: trailers started per day (Seoul time) over all numbers. 0 = no cap.
    siteDailyVideos: num('SITE_DAILY_VIDEOS', 1000),
  },
  kakao: {
    provider: env('KAKAO_PROVIDER', 'off'),
    webhookUrl: env('KAKAO_WEBHOOK_URL'),
    webhookToken: env('KAKAO_WEBHOOK_TOKEN'),
    templateCode: env('KAKAO_TEMPLATE_CODE', 'SCL_TRAILER_READY'),
    jsKey: env('KAKAO_JS_KEY'),
  },
  screen: {
    autoApprove: bool('SCREEN_AUTO_APPROVE', true),
    key: env('SCREEN_KEY'),
  },
  resultTtlDays: num('RESULT_TTL_DAYS', 14),
  retentionDays: num('RETENTION_DAYS', 30),
  mockPosterDelaySec: num('MOCK_POSTER_DELAY_SEC', 4),
  mockVideoDelaySec: num('MOCK_VIDEO_DELAY_SEC', 25),
};
