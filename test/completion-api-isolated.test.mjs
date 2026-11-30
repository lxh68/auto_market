import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { hashWebPassword } from '../src/lib/web-auth.mjs';

test('isolated UI/API saves independent limits, protects actions, persists restart, and pauses one customer', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-completion-api-'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  const password = 'isolated-completion-test';
  const hash = await hashWebPassword(password);
  fs.writeFileSync(path.join(directory, '.env'), `PORT=${port}\nHOST=127.0.0.1\nWEB_LOGIN_PASSWORD_HASH=${hash}\nDAILY_CANDIDATE_LIMIT=75\nDAILY_COMPANY_LIMIT=100\nMARKETING_AUTOMATION_ENABLED=false\nEMAIL_SENDING_ENABLED=false\nAUTO_COMPLETION_ENABLED=false\nDAILY_COMPLETION_LIMIT=15\nAUTOMATION_TOKEN=isolated-automation\n`, { mode: 0o600 });
  const databasePath = path.join(directory, '.data/marketing.sqlite');
  const marketing = new MarketingStore({ databasePath });
  for (let i = 0; i < 75; i++) marketing.recordEnrichment({ customerId: `new-${i}`, status: 'enriched' });
  marketing.recordExclusion({ customerId: 'retry', companyName: 'Retry Company', reasonCode: 'analysis_failed', reason: 'AI failed' });
  marketing.close();
  let child; let stderr = '';
  const start = async () => {
    child = spawn(process.execPath, [path.resolve('src/server.mjs')], { cwd: directory,
      env: { PATH: process.env.PATH, HOME: process.env.HOME, STARTUP_MARKETING_BATCH_ENABLED: 'false', RECOVER_IMAGE_READY_CANCELLED_JOBS: 'false' },
      stdio: ['ignore', 'ignore', 'pipe'] });
    child.stderr.on('data', (b) => { stderr += b; });
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) return; } catch {}
      if (child.exitCode !== null) throw new Error(stderr);
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('Isolated server did not start: ' + stderr);
  };
  const stop = async () => { if (child && child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); } };
  t.after(async () => { await stop(); fs.rmSync(directory, { recursive: true, force: true }); });
  await start();
  const root = `http://127.0.0.1:${port}`;
  const login = await fetch(root + '/api/auth/login', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ password }) });
  assert.equal(login.status, 200);
  const cookie = login.headers.get('set-cookie').split(';')[0];
  const call = (route, options = {}) => fetch(root + route, { ...options, headers: { cookie, 'content-type': 'application/json', ...options.headers } });
  assert.equal((await fetch(root + '/api/completion')).status, 401);
  assert.equal((await fetch(root + '/api/completion/results')).status, 401);
  const rootResponse = await call('/', { redirect: 'manual' });
  assert.equal(rootResponse.status, 302);
  assert.equal(rootResponse.headers.get('location'), '/console-v2/');
  const shell = await (await call('/console-v2/')).text();
  assert.match(shell, /console-v2\/assets\//);
  const bundlePath = (shell.match(/src="(\/console-v2\/assets\/[^"]+\.js)"/) || [])[1];
  assert.ok(bundlePath, 'console-v2 bundle reference');
  const bundle = await (await call(bundlePath)).text();
  assert.match(bundle, /每日补全上限/); assert.match(bundle, /completion-control/);
  let response = await call('/api/settings/marketing', { method: 'PUT', body: JSON.stringify({ completionEnabled: true, dailyCompletionLimit: 15 }) });
  assert.equal(response.status, 200);
  const settings = await response.json();
  assert.equal(settings.dailyCandidateLimit, 75); assert.equal(settings.companiesPreparedToday, 75);
  assert.equal(settings.completionRemainingToday, 15);
  const dashboard = await (await call('/api/completion')).json();
  assert.equal(dashboard.items[0].status, 'waiting');
  const results = await (await call('/api/completion/results?scope=today&limit=50&offset=0')).json();
  assert.equal(results.total, 0);
  assert.deepEqual(results.items, []);
  assert.equal((await call('/api/completion/results?scope=wrong')).status, 400);
  response = await call('/api/completion/retry/pause', { method: 'PUT', body: JSON.stringify({ paused: true }) });
  assert.equal(response.status, 200); assert.equal((await response.json()).paused, true);
  assert.equal((await call('/api/completion/run', { method: 'POST', body: '{}' })).status, 409);
  assert.equal((await call('/api/settings/marketing', { method: 'PUT', body: JSON.stringify({ dailyCompletionLimit: 301 }) })).status, 400);
  await stop(); await start();
  const after = await (await call('/api/settings/marketing')).json();
  assert.equal(after.completionEnabled, true); assert.equal(after.dailyCompletionLimit, 15);
  assert.equal(after.companiesPreparedToday, 75); assert.equal(after.completionUsedToday, 0);
  assert.equal((await (await call('/api/completion')).json()).items[0].paused, true);
});
