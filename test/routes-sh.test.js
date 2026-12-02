// deploy/routes.sh (F12): the live Caddyfile is only replaced after Caddy accepted the new one,
// and the previous one is kept. Runs the real script with stand-ins for `caddy` and `systemctl`.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { tmpDir, ROOT } from './helpers/app.js';

const skip = process.platform === 'win32' ? 'needs bash' : false;
let top, bin, appDir, caddyfile;
const run = (caddyOk) => spawnSync('bash', [path.join(ROOT, 'deploy', 'routes.sh'), 'booth.example.test'], {
  encoding: 'utf8',
  env: { PATH: `${bin}:${process.env.PATH}`, APP_DIR: appDir, CADDYFILE: caddyfile, CADDY_OK: caddyOk ? '1' : '0', CALLS: path.join(top, 'calls.log') },
});

before(() => {
  top = tmpDir('scl-routes-');
  bin = path.join(top, 'bin');
  appDir = path.join(top, 'app');
  caddyfile = path.join(top, 'etc', 'Caddyfile');
  for (const d of [bin, appDir, path.dirname(caddyfile)]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(appDir, '.env'), 'BASE_PATH=/film\n');
  // stand-ins: record the call; `caddy validate` succeeds or fails as the test asks
  fs.writeFileSync(path.join(bin, 'caddy'), '#!/bin/bash\necho "caddy $*" >> "$CALLS"\n[ "$CADDY_OK" = 1 ]\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bin, 'systemctl'), '#!/bin/bash\necho "systemctl $*" >> "$CALLS"\n', { mode: 0o755 });
});
after(() => fs.rmSync(top, { recursive: true, force: true }));

test('F12: a rejected Caddyfile leaves the live one untouched', { skip }, () => {
  fs.writeFileSync(caddyfile, 'LIVE CONFIG\n');
  const r = run(false);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /left as it was/);
  assert.equal(fs.readFileSync(caddyfile, 'utf8'), 'LIVE CONFIG\n');
  assert.ok(!fs.readFileSync(path.join(top, 'calls.log'), 'utf8').includes('systemctl'), 'Caddy must not be reloaded');
});

test('F12: an accepted Caddyfile replaces the live one and the old one is kept as .bak', { skip }, () => {
  fs.writeFileSync(caddyfile, 'LIVE CONFIG\n');
  const r = run(true);
  assert.equal(r.status, 0, r.stderr);
  const now = fs.readFileSync(caddyfile, 'utf8');
  assert.match(now, /^booth\.example\.test \{/);
  assert.match(now, /@film path \/film \/film\/\*/);
  assert.match(now, /redir \* \/film\{uri\}/);
  assert.equal(fs.readFileSync(`${caddyfile}.bak`, 'utf8'), 'LIVE CONFIG\n');
  assert.ok(!fs.existsSync(`${caddyfile}.new`));
  assert.match(fs.readFileSync(path.join(top, 'calls.log'), 'utf8'), /systemctl reload caddy/);
});
