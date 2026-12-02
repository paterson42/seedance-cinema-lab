// The generation queue against a fake upstream: a billed request is never sent twice when its
// outcome is unknown (F3), a restart does not submit a trailer again (F3), and a trailer task that
// is lost or never finishes gives its slot back (F4).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startApp, Visitor, admin, until, sleep } from './helpers/app.js';
import { startFakeArk } from './helpers/fake-ark.js';

// No per-person limits here (they are covered in limits.test.js); fast polling.
const ENV = { PHONE_MAX_FLOWS: '0', PHONE_DAILY_VIDEOS: '3', VIDEO_POLL_SEC: '0.2' };
// ark() waits 1.5-2 s before a second attempt: after this long a wrongly repeated request has arrived.
const RETRY_WINDOW_MS = 2600;
let n = 0;
const phone = () => `0106666${String(++n).padStart(4, '0')}`;

let fake, app, A;
before(async () => {
  fake = await startFakeArk();
  app = await startApp({ ...ENV, ARK_BASE_URL: fake.url, VIDEO_MAX_INFLIGHT: '2', VIDEO_TASK_TIMEOUT_SEC: '2' });
  A = admin(app);
});
after(async () => { await app?.stop(); await fake?.close(); });
const idle = () => until(async () => (await A.get('/api/admin/stats')).queue.videoRunning === 0, 8000, 'the trailer slots to be free');

test('F3: a trailer submit whose reply is lost is not sent again; the visitor can retry and it is not counted', async () => {
  const v = await new Visitor(app).ready(phone());
  const before = fake.stats.videoSubmit;
  fake.mode.submitDrop = 2;
  assert.equal((await v.post('/api/video')).status, 200);
  await until(async () => (await v.videoStatus()) === 'failed', 5000, 'the trailer to fail');
  await sleep(RETRY_WINDOW_MS);
  assert.equal(fake.stats.videoSubmit - before, 1, 'tasks the upstream received for this one request');
  fake.mode.submitDrop = 0;
  const s = await v.session();
  assert.equal(s.video.dailyLeft, 3, 'a failed trailer does not use up the daily allowance');
  assert.ok(s.video.error);
  assert.equal((await v.post('/api/video')).status, 200);
  await until(async () => (await v.videoStatus()) === 'running', 5000, 'the retried trailer to be accepted');
  assert.equal(fake.stats.videoSubmit - before, 2);
  await idle(); // the fake task never finishes: VIDEO_TASK_TIMEOUT_SEC (2 s) clears it
});

test('F3: a poster request whose reply is lost is not sent again', async () => {
  const v = new Visitor(app);
  await v.start(phone());
  await v.story();
  const before = fake.stats.image;
  fake.mode.imageDrop = 2;
  assert.equal((await v.poster()).poster.status, 'failed');
  await sleep(RETRY_WINDOW_MS);
  assert.equal(fake.stats.image - before, 1, 'image requests the upstream received for this one poster');
  fake.mode.imageDrop = 0;
  assert.equal((await v.poster()).poster.status, 'done', 'asking again works');
});

test('F3: a clear refusal (503) is still retried', async () => {
  const v = await new Visitor(app).ready(phone());
  const before = fake.stats.videoSubmit;
  fake.mode.submitFail.push(503);
  await v.post('/api/video');
  await until(async () => (await v.videoStatus()) === 'running', 6000, 'the trailer to be accepted on the second attempt');
  assert.equal(fake.stats.videoSubmit - before, 2);
  // 502 / 504 come from a gateway that may have passed the request on: not retried
  await idle();
  const w = await new Visitor(app).ready(phone());
  const before2 = fake.stats.videoSubmit;
  fake.mode.submitFail.push(504);
  await w.post('/api/video');
  await until(async () => (await w.videoStatus()) === 'failed', 5000, 'the trailer to fail');
  await sleep(RETRY_WINDOW_MS);
  assert.equal(fake.stats.videoSubmit - before2, 1);
});

test('F4: a task the upstream no longer knows is given up after 3 refusals and frees its slot', async () => {
  await idle();
  const v = await new Visitor(app).ready(phone());
  await v.post('/api/video');
  await until(async () => (await v.videoStatus()) === 'running', 5000, 'the trailer to be running');
  fake.mode.task = 'gone';
  const polls = fake.stats.videoGet;
  try {
    await until(async () => (await v.videoStatus()) === 'failed', 1800, 'the lost trailer to be given up (before the 2 s task timeout)');
  } finally { fake.mode.task = 'running'; }
  assert.ok(fake.stats.videoGet - polls <= 4, 'given up after 3 refused lookups');
  const stats = await A.get('/api/admin/stats');
  assert.equal(stats.queue.videoRunning, 0);
  assert.equal(JSON.parse(stats.failures[0].meta).stage, 'lost');
  assert.equal((await v.post('/api/poster')).status, 200, 'the visitor is no longer BUSY');
});

test('F4: a task that never finishes is given up after VIDEO_TASK_TIMEOUT_SEC; waiting trailers then get the slots', async () => {
  await idle();
  const before = fake.stats.videoSubmit;
  const vs = [];
  for (let i = 0; i < 4; i++) vs.push(await new Visitor(app).ready(phone()));
  for (const v of vs) assert.equal((await v.post('/api/video')).status, 200);
  await until(async () => (await A.get('/api/admin/stats')).queue.videoRunning === 2, 5000, 'two trailers in flight');
  await sleep(600);
  const q = (await A.get('/api/admin/stats')).queue;
  assert.deepEqual([q.videoRunning, q.videoQueued, fake.stats.videoSubmit - before], [2, 2, 2], 'never more than VIDEO_MAX_INFLIGHT (2) at the upstream');
  assert.deepEqual([await vs[2].videoStatus(), await vs[3].videoStatus()], ['queued', 'queued']);
  // the fake tasks stay "running" for ever: after 2 s the first two are given up, the other two start
  await until(() => fake.stats.videoSubmit - before === 4, 6000, 'the waiting trailers to be submitted');
  assert.deepEqual([await vs[0].videoStatus(), await vs[1].videoStatus()], ['failed', 'failed']);
  const stats = await A.get('/api/admin/stats');
  assert.equal(JSON.parse(stats.failures[0].meta).stage, 'timeout');
  await idle();
});

test('restart: a running trailer is picked up again by its task id and finishes (no second submit)', async () => {
  const first = await startApp({ ...ENV, ARK_BASE_URL: fake.url });
  let second;
  try {
    const v = await new Visitor(first).ready(phone());
    const before = fake.stats.videoSubmit;
    await v.post('/api/video');
    await until(async () => (await v.videoStatus()) === 'running', 5000, 'the trailer to be running');
    await first.crash();
    fake.mode.task = 'succeeded';
    second = await startApp({ ...ENV, ARK_BASE_URL: fake.url }, { dataDir: first.dir });
    v.app = second;
    const s = await until(async () => { const x = await v.session(); return x.video.status === 'done' && x; }, 6000, 'the trailer to finish after the restart');
    assert.ok(s.video.url);
    assert.equal(fake.stats.videoSubmit - before, 1);
  } finally {
    fake.mode.task = 'running';
    await second?.stop();
    fs.rmSync(first.dir, { recursive: true, force: true });
  }
});

test('F3: restart while a trailer was being submitted: it fails instead of being submitted a second time', async () => {
  const first = await startApp({ ...ENV, ARK_BASE_URL: fake.url });
  let second;
  try {
    const v = await new Visitor(first).ready(phone());
    const before = fake.stats.videoSubmit;
    fake.mode.submitDelayMs = 4000; // the upstream has the request, its reply is still on the way
    await v.post('/api/video');
    await until(() => fake.stats.videoSubmit - before === 1, 5000, 'the submit to reach the upstream');
    assert.equal(await v.videoStatus(), 'submitting');
    await first.crash();
    fake.mode.submitDelayMs = 0;
    second = await startApp({ ...ENV, ARK_BASE_URL: fake.url }, { dataDir: first.dir });
    v.app = second;
    const s = await v.session();
    assert.equal(s.video.status, 'failed');
    assert.ok(s.video.error);
    assert.equal(s.video.dailyLeft, 3, 'not counted against the visitor');
    await sleep(2000); // the queue ticks every second: a re-queued trailer would have been submitted by now
    assert.equal(fake.stats.videoSubmit - before, 1, 'tasks the upstream received for this one request');
    assert.equal((await v.post('/api/video')).status, 200, 'the visitor can ask again');
  } finally {
    fake.mode.submitDelayMs = 0;
    await second?.stop();
    fs.rmSync(first.dir, { recursive: true, force: true });
  }
});
