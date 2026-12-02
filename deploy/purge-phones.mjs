#!/usr/bin/env node
// Clears visitors' phone numbers from the apps' databases. The 30-day clean-up inside the app
// (server/jobs.js) only runs while the service is running; this script does not need the service,
// so it also works after the demo has been stopped, by hand or from cron. Works for the film app
// and the ads app (same tables).
//
//   node deploy/purge-phones.mjs film=/opt/seedance-cinema-lab ad=/opt/seedance-commerce-lab
//                                         dry run: only prints what would be cleared
//   ... --yes                             really clear it (cannot be undone)
//   ... --days 30                         only sessions started more than 30 days ago (default 0 = all)
//   ... --allowlist                       also empty the pre-registered list and switch the restriction off
//   ... --backups /var/backups/seedance   also delete these apps' copies made by backup-db.mjs
//
// Cleared in `sessions`: the encrypted number, its lookup hash and the masked form (the masked form
// also in `kakao_outbox`). Stories, posters, director names and the event log stay, but can no longer
// be tied to a number: export the reward report (phone-report.mjs) first.
// Freed pages are overwritten (secure_delete + VACUUM), so old values do not linger in the file.
// Run it while the service is stopped or idle: VACUUM needs the database to itself for a moment.
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const args = process.argv.slice(2);
const VALUE_OPTS = ['--days', '--backups'];
const opt = (name, d) => (args.includes(name) ? args[args.indexOf(name) + 1] : d);
const yes = args.includes('--yes');
const withList = args.includes('--allowlist');
const days = Number(opt('--days', 0));
const backups = opt('--backups', null);
const apps = args.filter((a, i) => !a.startsWith('--') && !VALUE_OPTS.includes(args[i - 1])).map((a) => a.split('='));
if (!apps.length || apps.some((a) => a.length !== 2) || !(days >= 0) || (args.includes('--backups') && !backups)) {
  console.error('usage: purge-phones.mjs name=/app/dir [name=/app/dir ...] [--days n] [--allowlist] [--backups dir] [--yes]');
  process.exit(1);
}

const cutoff = Date.now() - days * 86400000;
const HAS_NUMBER = '(phone_enc IS NOT NULL OR phone_hash IS NOT NULL OR phone_masked IS NOT NULL)';
const did = yes ? 'cleared' : 'would clear';
let failed = 0;
for (const [name, dir] of apps) {
  try {
    const file = path.join(dir, 'data', 'app.db');
    if (!fs.existsSync(file)) throw new Error(`no database in ${dir}`);
    const db = new DatabaseSync(file, { readOnly: !yes });
    db.exec('PRAGMA busy_timeout = 10000');
    const n = (sql, ...p) => db.prepare(sql).get(...p).n;
    const sessions = n(`SELECT COUNT(*) AS n FROM sessions WHERE created_at < ? AND ${HAS_NUMBER}`, cutoff);
    const outbox = n('SELECT COUNT(*) AS n FROM kakao_outbox WHERE ts < ? AND phone_masked IS NOT NULL', cutoff);
    const listed = withList ? n('SELECT COUNT(*) AS n FROM allowlist') : 0;
    if (yes) {
      db.exec('PRAGMA secure_delete = ON');
      db.exec('BEGIN IMMEDIATE');
      try {
        db.prepare(`UPDATE sessions SET phone_enc = NULL, phone_hash = NULL, phone_masked = NULL WHERE created_at < ? AND ${HAS_NUMBER}`).run(cutoff);
        db.prepare('UPDATE kakao_outbox SET phone_masked = NULL WHERE ts < ? AND phone_masked IS NOT NULL').run(cutoff);
        if (withList) {
          db.exec('DELETE FROM allowlist');
          db.exec("INSERT INTO settings (key, value) VALUES ('allowlist_enabled', '0') ON CONFLICT(key) DO UPDATE SET value = excluded.value");
        }
        db.exec('COMMIT');
      } catch (e) { db.exec('ROLLBACK'); throw e; }
      db.exec('VACUUM');
      db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    }
    const left = n(`SELECT COUNT(*) AS n FROM sessions WHERE ${HAS_NUMBER}`);
    db.close();
    console.log(`${name}: ${did} the number of ${sessions} sessions` + (outbox ? ` and ${outbox} KakaoTalk records` : '')
      + (withList ? ` · ${did} ${listed} listed numbers` : '') + ` · sessions that still have a number: ${yes ? left : `${left} (nothing changed, add --yes)`}`);
  } catch (e) {
    failed++;
    console.error(`${name}: PURGE FAILED — ${e.message}`);
  }
}

// database copies of the apps named above (they hold the numbers as they were when the copy was made)
if (backups) {
  const dir = path.resolve(backups);
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => apps.some(([name]) => new RegExp(`^${name}-\\d{8}-\\d{6}\\.db$`).test(f))) : [];
  if (yes) for (const f of files) fs.rmSync(path.join(dir, f), { force: true });
  console.log(`backups: ${yes ? 'deleted' : 'would delete'} ${files.length} copies in ${dir}`);
}
process.exit(failed ? 1 : 0);
