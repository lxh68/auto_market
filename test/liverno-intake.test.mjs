import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { LivernoIntakeStore } from '../src/lib/liverno-intake-store.mjs';

const sourceId = '11111111-1111-4111-8111-111111111111';
function lead(overrides = {}) {
  return {
    contractVersion: 1, source: 'liverno', sourceId,
    company: { name: 'Example Automation', domain: 'example.com', website: 'https://example.com/', country: 'DE' },
    qualification: { status: 'qualified', qualified: true, review_required: false, reason: 'Industrial fit' },
    score: 90, grade: 'A', profileId: 'profile-1', evidenceUrl: 'https://example.com/',
    websiteEvidence: { status: 'fetched', final_url: 'https://example.com/' },
    ...overrides,
  };
}

test('Liverno intake persists, deduplicates, and never schedules marketing', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-liverno-store-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { marketing.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const intake = new LivernoIntakeStore({ db: marketing.db });
  const first = intake.receive(lead());
  assert.equal(first.status, 'received');
  assert.equal(intake.receive(lead()).receiptId, first.receiptId);
  assert.equal(intake.get(sourceId).receiptId, first.receiptId);
  assert.equal(intake.list().length, 1);
  assert.equal(marketing.db.prepare('SELECT COUNT(*) AS n FROM marketing_jobs').get().n, 0);
  assert.throws(() => intake.receive(lead({ score: 91 })), { code: 'LIVERNO_HANDOFF_CHANGED' });
  assert.throws(() => intake.receive(lead({ sourceId: '22222222-2222-4222-8222-222222222222' })), { code: 'LIVERNO_DOMAIN_CONFLICT' });
  assert.throws(() => intake.receive(lead({ qualification: { status: 'not_qualified', qualified: false } })), { code: 'LIVERNO_NOT_QUALIFIED' });
  assert.throws(() => intake.receive(lead({ websiteEvidence: { status: 'fetched', final_url: 'https://other.com/' } })), { code: 'LIVERNO_NOT_QUALIFIED' });
});

test('isolated Liverno API requires its own token and returns stable receipts', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-liverno-api-'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  fs.writeFileSync(path.join(directory, '.env'), `HOST=127.0.0.1\nPORT=${port}\nLIVERNO_HANDOFF_TOKEN=isolated-secret\nMARKETING_AUTOMATION_ENABLED=false\nEMAIL_SENDING_ENABLED=false\n`, { mode: 0o600 });
  let stderr = '';
  const child = spawn(process.execPath, [path.resolve('src/server.mjs')], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: process.env.HOME,
      STARTUP_MARKETING_BATCH_ENABLED: 'false', RECOVER_IMAGE_READY_CANCELLED_JOBS: 'false' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const root = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(root + '/api/health')).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(stderr);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(ready, true, stderr);
  const post = (token, payload) => fetch(root + '/api/liverno/intake', {
    method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });
  assert.equal((await post('', lead())).status, 401);
  assert.equal((await post('isolated-secret', lead({ score: 60 }))).status, 422);
  const first = await post('isolated-secret', lead());
  assert.equal(first.status, 202);
  const receipt = await first.json();
  assert.equal((await (await post('isolated-secret', lead())).json()).receiptId, receipt.receiptId);
  const lookup = await fetch(root + `/api/liverno/intake/${sourceId}`, {
    headers: { authorization: 'Bearer isolated-secret' },
  });
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).receiptId, receipt.receiptId);
  assert.equal((await fetch(root + `/api/liverno/intake/${sourceId}`)).status, 401);
  const marketing = new MarketingStore({ databasePath: path.join(directory, '.data/marketing.sqlite') });
  assert.equal(marketing.db.prepare('SELECT COUNT(*) AS n FROM marketing_jobs').get().n, 0);
  marketing.close();
});
