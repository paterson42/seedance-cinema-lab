// Small pieces tested in-process: phone number handling (the list must match what visitors type),
// and the rule that decides whether a failed upstream request may be sent again (F3).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import { tmpDir } from './helpers/app.js';

// Settings must be in place before the app modules are loaded (they read them on import).
const dir = tmpDir('scl-unit-');
Object.assign(process.env, { DATA_DIR: dir, APP_SECRET: 'unit-test-secret', ADMIN_TOKEN: 'x', ARK_API_KEY: '', TEST_PHONES: '010-0000-0001' });
const privacy = await import('../server/privacy.js');
const limits = await import('../server/limits.js');
const { neverSent } = await import('../server/providers/ark.js');
const { db } = await import('../server/db.js');

after(() => { db.close(); fs.rmSync(dir, { recursive: true, force: true }); });

test('normalizePhone: the ways people write a Korean mobile number', () => {
  const same = ['010-1234-5678', '01012345678', '010 1234 5678', '+82 10-1234-5678', '+82-010-1234-5678', '8210 1234 5678', '010.1234.5678'];
  for (const p of same) assert.equal(privacy.normalizePhone(p), '01012345678', p);
  assert.equal(privacy.normalizePhone('011-234-5678'), '0112345678', 'old 10-digit numbers');
  for (const bad of ['', null, '1234', '010-1234-567', '010-1234-56789', '02-123-4567', '00000000000', 'abc']) assert.equal(privacy.normalizePhone(bad), null, String(bad));
  assert.equal(privacy.normalizePhone('010-0000-0001'), '01000000001');
  assert.equal(privacy.isTestPhone('01000000001'), true);
  assert.equal(privacy.isTestPhone('01012345678'), false);
});

test('phone storage: encrypt/decrypt round trip, stable keyed hash, masked form', () => {
  const p = '01012345678';
  const enc = privacy.encrypt(p);
  assert.notEqual(enc, privacy.encrypt(p), 'a fresh IV every time');
  assert.ok(!enc.includes(p));
  assert.equal(privacy.decrypt(enc), p);
  assert.equal(privacy.hashPhone(p), privacy.hashPhone(privacy.normalizePhone('+82 10 1234 5678')));
  assert.notEqual(privacy.hashPhone(p), privacy.hashPhone('01012345679'));
  assert.match(privacy.hashPhone(p), /^[0-9a-f]{64}$/);
  assert.equal(privacy.maskPhone(p), '010-****-5678');
});

test('parseNumbers: pasted lists and spreadsheet exports', () => {
  const text = ['이름,전화', '홍길동, 010 2222 3333', '1044445555', '+82 10-6666-7777', '010-2222-3333', 'order 123456789', '', '010-8888-9999 / 010-1111-2222'].join('\r\n');
  const { numbers, invalid } = limits.parseNumbers(text);
  assert.deepEqual(numbers, ['01022223333', '01044445555', '01066667777', '01088889999', '01011112222']);
  assert.deepEqual(invalid, ['order 123456789']);
});

test('F3 neverSent: only a connection that was never made counts as "not sent"', async (t) => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; if (req.url === '/hang') return; req.socket.destroy(); });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();
  t.after(() => { server.closeAllConnections(); server.close(); });
  const failure = (url, ms = 5000) => fetch(url, { method: 'POST', body: '{}', signal: AbortSignal.timeout(ms) }).then(() => assert.fail('expected the request to fail'), (e) => e);

  const reset = await failure(`http://127.0.0.1:${port}/drop`);
  assert.equal(neverSent(reset), false, 'connection cut after the request was received');
  const timeout = await failure(`http://127.0.0.1:${port}/hang`, 200);
  assert.equal(timeout.name, 'TimeoutError');
  assert.equal(neverSent(timeout), false, 'timed out waiting for the reply');
  assert.equal(hits, 2, 'both requests did reach the server');

  const closed = http.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const dead = closed.address().port;
  await new Promise((r) => closed.close(r));
  assert.equal(neverSent(await failure(`http://127.0.0.1:${dead}/`)), true, 'nothing listening: refused before anything was sent');
});
