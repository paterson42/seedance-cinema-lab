// Phone number retention (F7): the 30-day clean-up inside the running app, and
// deploy/purge-phones.mjs, which clears numbers without the service (dry run unless --yes).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { startApp, Visitor, admin, tmpDir, ROOT } from './helpers/app.js';

const DAY = 86400000;
const OLD = '01033330001', RECENT = '01033330002';
let top, appDir, dataDir, backups, dbFile, secrets;

const open = () => new DatabaseSync(dbFile);
function rows() {
  const db = open();
  const r = {
    sessions: db.prepare('SELECT phone_enc, phone_hash, phone_masked, created_at FROM sessions ORDER BY created_at').all(),
    listed: db.prepare('SELECT COUNT(*) AS n FROM allowlist').get().n,
    listOn: db.prepare("SELECT value FROM settings WHERE key = 'allowlist_enabled'").get()?.value,
    events: db.prepare('SELECT COUNT(*) AS n FROM events').get().n,
  };
  db.close();
  return r;
}
const purge = (...args) => spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(ROOT, 'deploy', 'purge-phones.mjs'), `film=${appDir}`, ...args], { encoding: 'utf8' });

before(async () => {
  // laid out like a deployed app: <app dir>/data/app.db
  top = tmpDir('scl-purge-');
  appDir = path.join(top, 'app');
  dataDir = path.join(appDir, 'data');
  backups = path.join(top, 'backups');
  dbFile = path.join(dataDir, 'app.db');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(backups);
  for (const f of ['film-20261126-120000.db', 'film-20261127-090000.db', 'ad-20261126-120000.db', 'notes.txt']) fs.writeFileSync(path.join(backups, f), 'copy');

  const app = await startApp({ ARK_API_KEY: '', MOCK: '1' }, { dataDir });
  await new Visitor(app).start(OLD);
  await new Visitor(app).start(RECENT);
  const A = admin(app);
  await A.post('/api/admin/allowlist', { action: 'upload', text: `${OLD}\n${RECENT}\n01033330003`, mode: 'replace' });
  await A.post('/api/admin/allowlist', { action: 'toggle', enabled: true });
  await app.stop();

  // the first session started 40 days ago
  const db = open();
  db.exec('PRAGMA busy_timeout = 3000');
  const first = db.prepare('SELECT id FROM sessions ORDER BY created_at LIMIT 1').get().id;
  db.prepare('UPDATE sessions SET created_at = ? WHERE id = ?').run(Date.now() - 40 * DAY, first);
  secrets = db.prepare('SELECT phone_enc, phone_hash FROM sessions').all().flatMap((r) => [r.phone_enc, r.phone_hash]);
  db.close();
  assert.equal(secrets.filter(Boolean).length, 4);
});
after(() => fs.rmSync(top, { recursive: true, force: true }));

test('purge-phones: a dry run changes nothing', () => {
  const r = purge('--allowlist', '--backups', backups);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /would clear the number of 2 sessions/);
  assert.match(r.stdout, /would delete 2 copies/);
  const now = rows();
  assert.equal(now.sessions.filter((s) => s.phone_enc && s.phone_hash && s.phone_masked).length, 2);
  assert.deepEqual([now.listed, now.listOn], [3, '1']);
  assert.equal(fs.readdirSync(backups).length, 4);
});

test('purge-phones --days 30 --yes: only sessions older than 30 days, list and backups untouched', () => {
  const r = purge('--days', '30', '--yes');
  assert.equal(r.status, 0, r.stderr);
  const now = rows();
  assert.deepEqual(now.sessions.map((s) => [s.phone_enc, s.phone_hash, s.phone_masked].filter(Boolean).length), [0, 3]);
  assert.deepEqual([now.listed, now.listOn], [3, '1']);
  assert.equal(fs.readdirSync(backups).length, 4);
});

test('the running app clears numbers after RETENTION_DAYS on its own (start-up and every 6 h)', async () => {
  // put the recent session 31 days back: the app's own clean-up takes its encrypted number and hash
  let db = open();
  db.prepare('UPDATE sessions SET created_at = ? WHERE phone_enc IS NOT NULL').run(Date.now() - 31 * DAY);
  db.close();
  const app = await startApp({ ARK_API_KEY: '', MOCK: '1' }, { dataDir });
  await app.stop();
  assert.match(app.log(), /\[retention\] cleared phone numbers of 1 sessions/);
  const s = rows().sessions[1];
  assert.deepEqual([s.phone_enc, s.phone_hash], [null, null]);
  assert.ok(s.phone_masked, 'the masked form is what the app keeps; purge-phones.mjs removes it too');
});

test('purge-phones --yes --allowlist --backups: nothing that leads back to a number is left', () => {
  const events = rows().events;
  const r = purge('--yes', '--allowlist', '--backups', backups);
  assert.equal(r.status, 0, r.stderr);
  const now = rows();
  for (const s of now.sessions) assert.deepEqual([s.phone_enc, s.phone_hash, s.phone_masked], [null, null, null]);
  assert.deepEqual([now.listed, now.listOn], [0, '0']);
  assert.equal(now.events, events, 'the event log stays');
  assert.deepEqual(fs.readdirSync(backups).sort(), ['ad-20261126-120000.db', 'notes.txt'], "only this app's copies are deleted");
  // not in the file's free pages or the write-ahead log either
  for (const f of fs.readdirSync(dataDir).filter((x) => x.startsWith('app.db'))) {
    const bytes = fs.readFileSync(path.join(dataDir, f)).toString('latin1');
    for (const secret of secrets) assert.ok(!bytes.includes(secret), `${f} still contains an old encrypted number or hash`);
  }
});

test('purge-phones: wrong folder or arguments fail without touching anything', () => {
  assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'deploy', 'purge-phones.mjs')], { encoding: 'utf8' }).status, 1);
  const r = spawnSync(process.execPath, ['--no-warnings=ExperimentalWarning', path.join(ROOT, 'deploy', 'purge-phones.mjs'), `film=${top}/nowhere`, '--yes'], { encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /PURGE FAILED/);
});
