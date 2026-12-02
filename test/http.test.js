// HTTP front door: malformed addresses and bodies must be answered, never stop the process (F1);
// the admin token stays out of the log and out of addresses (F9); rate limits cannot be dodged with
// a made-up X-Forwarded-For (F10); links handed out carry BASE_PATH (F13); the session id, which is
// the cookie value, is not echoed in API answers (F14).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import os from 'node:os';
import { startApp, Visitor, admin, ADMIN_TOKEN, sleep } from './helpers/app.js';
import { startFakeArk } from './helpers/fake-ark.js';

// Sends the path exactly as written (fetch would normalise or refuse some of these).
function raw(app, path, { method = 'GET', host = '127.0.0.1', headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host, port: app.port, path, method, headers }, (res) => {
      let text = '';
      res.on('data', (d) => { text += d; });
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text }));
    });
    req.on('error', reject);
    req.end(body);
  });
}
async function assertStillServing(app) {
  await sleep(150); // an unhandled rejection stops the process a moment after the request
  assert.ok(app.alive(), `the process stopped:\n${app.log().slice(-600)}`);
  assert.equal((await raw(app, `${app.base.replace(/^http:\/\/[^/]+/, '')}/api/bootstrap`)).status, 200);
}

let fake, root, film;
before(async () => {
  fake = await startFakeArk();
  // HOST unset: listens on every interface, as the app does by default (the X-Forwarded-For test needs a non-loopback address)
  root = await startApp({ ARK_API_KEY: '', MOCK: '1', HOST: undefined });
  film = await startApp({ BASE_PATH: '/film', ARK_BASE_URL: fake.url });
});
after(async () => { await root?.stop(); await film?.stop(); await fake?.close(); });

test('F1: malformed addresses get 400 and the process keeps serving', async () => {
  for (const p of ['/%FF', '/%', '/api/%E0%A4%A', '//', '/media/%FF', '/r/%C0']) {
    const r = await raw(root, p).catch((e) => ({ status: `no answer (${e.code})` }));
    assert.equal(r.status, 400, `GET ${p}`);
  }
  await assertStillServing(root);
});

test('F1: with BASE_PATH, bad addresses inside and outside the prefix do not stop the process', async () => {
  assert.equal((await raw(film, '/film/%FF')).status, 400);
  assert.equal((await raw(film, '/%FF')).status, 400);
  // outside the prefix: redirected into it; the Location header must be a valid (encoded) header value
  const ko = await raw(film, '/%ED%95%9C?x=%20y');
  assert.equal(ko.status, 302);
  assert.equal(ko.headers.location, '/film/%ED%95%9C?x=%20y');
  const crlf = await raw(film, '/a%0D%0ASet-Cookie:%20x=1');
  assert.equal(crlf.status, 302);
  assert.equal(crlf.headers['set-cookie'], undefined);
  assert.equal((await raw(film, '/')).headers.location, '/film/');
  assert.equal((await raw(film, '/film?booth=1')).headers.location, '/film/?booth=1');
  await assertStillServing(film);
});

test('F1: a JSON body that is not an object is a 400, not a 500', async () => {
  for (const body of ['null', '[1,2]', '"text"', '42', '{broken']) {
    for (const p of ['/api/session', '/api/lookup', '/api/event', '/api/screen/submit']) {
      const r = await raw(root, p, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
      assert.equal(r.status, 400, `POST ${p} ${body}`);
    }
  }
  assert.equal((await raw(root, '/api/session', { method: 'POST' })).status, 200, 'an empty body is still fine');
  await assertStillServing(root);
});

test('F9: the admin token is not printed at start-up and is only accepted in the header', async () => {
  for (const app of [root, film]) {
    assert.ok(!app.log().includes(ADMIN_TOKEN), 'token found in the start-up output');
    assert.match(app.log(), /admin: http:\/\/localhost:\d+(\/film)?\/admin\s/);
  }
  const stats = (q, headers) => fetch(`${root.base}/api/admin/stats${q}`, { headers }).then((r) => r.status);
  assert.equal(await stats(`?token=${ADMIN_TOKEN}`), 401, 'token in the address must not work');
  assert.equal(await stats('', { 'x-admin-token': 'wrong' }), 401);
  assert.equal(await stats('', { 'x-admin-token': ADMIN_TOKEN }), 200);
  // the /admin page itself still opens with ?token=... (it reads the token in the browser and sends it as a header)
  assert.equal((await fetch(`${root.base}/admin?token=${ADMIN_TOKEN}`)).status, 200);
});

test('F10: X-Forwarded-For is only believed from the proxy on this machine', async (t) => {
  const lookup = (host, xff) => raw(root, '/api/lookup', {
    method: 'POST', host, headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': xff }, body: JSON.stringify({ phone: '01012345678', director: 'x' }),
  }).then((r) => r.status);
  // through the local proxy: each forwarded address has its own allowance (60 lookups / 10 min)
  const a = [];
  for (let i = 0; i < 61; i++) a.push(await lookup('127.0.0.1', '203.0.113.9'));
  assert.deepEqual([a[59], a[60]], [404, 429]);
  assert.equal(await lookup('127.0.0.1', '203.0.113.10'), 404, 'another visitor behind the proxy is not limited');

  const lan = Object.values(os.networkInterfaces()).flat().find((i) => i.family === 'IPv4' && !i.internal)?.address;
  if (!lan) return t.skip('this machine has no non-loopback IPv4 address to connect from');
  // straight to the port from another address: a different made-up header every time must not help
  const b = [];
  for (let i = 0; i < 61; i++) b.push(await lookup(lan, `198.51.100.${i}`));
  assert.deepEqual([b[59], b[60]], [404, 429]);
});

test('F13 + F14: result links carry BASE_PATH; API answers do not contain the session id', async () => {
  const v = await new Visitor(film).ready('01055550001');
  const s = await v.session();
  const sid = decodeURIComponent(v.cookie.split('=')[1]);
  assert.equal(s.id, undefined);
  assert.ok(!JSON.stringify(s).includes(sid), 'the cookie value appears in the session answer');
  assert.match(s.resultUrl, /^\/film\/r\//);

  const found = await v.post('/api/lookup', { phone: '01055550001', director: 'tester' });
  assert.equal(found.status, 200);
  assert.equal(found.data.results[0].url, s.resultUrl);
  const stats = await admin(film).get('/api/admin/stats');
  assert.equal(stats.recent[0].result, s.resultUrl);
  assert.ok(!film.log().includes(sid), 'the full session id appears in the log');
});
