// Who may generate how much: the pre-registered list, experiences per person, staff test numbers
// (F2), the whole-site trailer fuse (F2), the daily story cap under parallel requests (F5) and the
// rule that a session keeps its number once it has started (F6).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startApp, Visitor, admin, ROOT } from './helpers/app.js';
import { startFakeArk } from './helpers/fake-ark.js';

const TEST_NUMBER = '01000000001'; // only exists in this test's settings
const LISTED = Array.from({ length: 12 }, (_, i) => `0105555${String(i).padStart(4, '0')}`);

let fake, app, A;
before(async () => {
  fake = await startFakeArk();
  app = await startApp({ ARK_BASE_URL: fake.url, TEST_PHONES: TEST_NUMBER, TEST_PHONE_DAILY: '4', SITE_DAILY_VIDEOS: '3' });
  A = admin(app);
  await A.post('/api/admin/allowlist', { action: 'upload', text: LISTED.join('\n'), mode: 'replace' });
  assert.equal((await A.post('/api/admin/allowlist', { action: 'toggle', enabled: true })).enabled, true);
});
after(async () => { await app?.stop(); await fake?.close(); });

test('F2: no test number exists unless TEST_PHONES is set (the old public default is refused)', async (t) => {
  const envFile = path.join(ROOT, '.env');
  if (fs.existsSync(envFile) && /^\s*TEST_PHONES\s*=\s*\S/m.test(fs.readFileSync(envFile, 'utf8'))) return t.skip('this checkout has its own TEST_PHONES in .env');
  const plain = await startApp({ ARK_BASE_URL: fake.url, TEST_PHONES: undefined });
  try {
    const r = await new Visitor(plain).start('000-0000-0000');
    assert.deepEqual([r.status, r.data.code], [400, 'BAD_PHONE']);
  } finally { await plain.stop(); }
});

test('pre-registered list and experiences per person (2, +1 when staff grant it)', async () => {
  const stranger = await new Visitor(app).start('01077770000');
  assert.deepEqual([stranger.status, stranger.data.code], [403, 'NOT_ALLOWED']);

  const phone = LISTED[0];
  for (let i = 0; i < 2; i++) await new Visitor(app).ready(phone);
  const third = new Visitor(app);
  const refused = await third.start(phone);
  assert.deepEqual([refused.status, refused.data.code], [429, 'FLOW_LIMIT']);

  const st = await A.post('/api/admin/allowlist', { action: 'grant', phone });
  assert.deepEqual([st.listed, st.flowsUsed, st.flowsMax, st.test], [true, 2, 3, false]);
  assert.equal((await third.start(phone)).status, 200);
  // a failed poster does not use up the experience
  await third.story();
  fake.mode.imageFail.push(400);
  assert.equal((await third.poster()).poster.status, 'failed');
  assert.equal((await A.post('/api/admin/allowlist', { action: 'check', phone })).flowsUsed, 2);
});

test('F2: a configured test number skips the list and per-session limits but has its own daily cap', async () => {
  assert.equal((await A.post('/api/admin/allowlist', { action: 'check', phone: TEST_NUMBER })).listed, false);
  const v = new Visitor(app);
  assert.equal((await v.start(TEST_NUMBER)).status, 200, 'not on the list, still let in');
  await v.story();
  // 4 posters in one session: more than POSTER_MAX_PER_SESSION (3), exactly TEST_PHONE_DAILY (4)
  for (let i = 1; i <= 4; i++) assert.equal((await v.poster()).poster?.status, 'done', `poster ${i}`);
  assert.equal((await v.session()).poster.remaining, 0);
  const fifth = await v.post('/api/poster');
  assert.deepEqual([fifth.status, fifth.data.code], [429, 'DAILY_LIMIT']);
  // and the cap is per number, not per session
  const again = new Visitor(app);
  await again.start(TEST_NUMBER);
  await again.story();
  assert.equal((await again.post('/api/poster')).data.code, 'DAILY_LIMIT');
});

test('F2: whole-site daily trailer fuse (SITE_DAILY_VIDEOS)', async () => {
  const before = fake.stats.videoSubmit;
  for (const phone of [LISTED[1], LISTED[2], LISTED[3]]) {
    const v = await new Visitor(app).ready(phone);
    assert.equal((await v.post('/api/video')).status, 200);
  }
  const fourth = await new Visitor(app).ready(LISTED[4]);
  const r = await fourth.post('/api/video');
  assert.deepEqual([r.status, r.data.code], [429, 'SITE_LIMIT']);
  assert.deepEqual((await A.get('/api/admin/stats')).videosToday, { used: 3, max: 3 });
  assert.ok(fake.stats.videoSubmit - before <= 3);
});

test('F5: parallel story requests from many sessions of one number cannot pass the daily cap', async () => {
  const phone = LISTED[5];
  const sessions = [];
  for (let i = 0; i < 5; i++) {
    const v = new Visitor(app);
    await v.start(phone);
    await v.post('/api/session/genre', { genre: 'action' });
    sessions.push(v);
  }
  const good = { keywords: { who: 0, when: 0, where: 0, what: 0, how: 0, why: 0 }, director: 'racer' };
  // a request that never reaches the LLM (bad keywords) is not counted
  for (let i = 0; i < 3; i++) assert.equal((await sessions[0].post('/api/story', { keywords: { who: 999 }, director: 'racer' })).status, 400);

  fake.mode.chatDelayMs = 400;
  const before = fake.stats.chat;
  const res = await Promise.all(sessions.flatMap((v) => Array.from({ length: 30 }, () => v.post('/api/story', good))));
  fake.mode.chatDelayMs = 0;
  const count = (st) => res.filter((r) => r.status === st).length;
  assert.equal(fake.stats.chat - before, 30, 'LLM calls made upstream (PHONE_DAILY_STORIES = 30)');
  assert.deepEqual([count(200), count(429)], [30, 120]);
  const later = new Visitor(app); // a fresh session, so the per-session rate limit is not what answers
  await later.start(phone);
  const one = await later.story();
  assert.deepEqual([one.status, one.data.code], [429, 'DAILY_LIMIT']);
});

test('F6: a session that has started keeps its number', async () => {
  const [a, b, c] = [LISTED[6], LISTED[7], LISTED[8]];
  const used = async (phone) => (await A.post('/api/admin/allowlist', { action: 'check', phone })).flowsUsed;
  const v = new Visitor(app);
  // before anything was made, correcting the number is fine
  assert.equal((await v.start(c)).status, 200);
  assert.equal((await v.post('/api/session/phone', { phone: a, consentPrivacy: true })).status, 200);
  await v.story();
  assert.equal((await v.poster()).poster.status, 'done');
  assert.deepEqual([await used(a), await used(b)], [1, 0]);

  const swap = await v.post('/api/session/phone', { phone: b, consentPrivacy: true });
  assert.deepEqual([swap.status, swap.data.code], [409, 'PHONE_LOCKED']);
  assert.deepEqual([await used(a), await used(b)], [1, 0], 'usage stays with the number that made it');
  assert.equal((await v.post('/api/session/phone', { phone: a, consentPrivacy: true })).status, 200, 'the same number again is fine');

  // another number = a new session, as the site does
  const next = new Visitor(app);
  next.cookie = v.cookie;
  assert.equal((await next.start(b)).status, 200);
  assert.deepEqual([await used(a), await used(b)], [1, 0]);
});
