import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { AutomationRunStore } from '../src/lib/automation-run-store.mjs';

test('automation runs persist live stages, counters, events and restart recovery', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-automation-runs-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  const runs = new AutomationRunStore({ db: marketing.db });
  t.after(() => { marketing.close(); fs.rmSync(directory, { recursive: true, force: true }); });

  const run = runs.start({ workflow: '04', targetCount: 10, metadata: { backlogStart: 80 } });
  runs.event(run.id, { customerId: 'customer-1', companyName: 'Example Power', round: 2,
    stage: 'apollo_enrichment', message: '正在执行 Apollo 补全' });
  runs.completeItem(run.id, { customerId: 'customer-1', companyName: 'Example Power', round: 2,
    outcome: 'queued', queuedEmails: 3, message: '已排期 3 封邮件' });
  const current = runs.get(run.id);
  assert.equal(current.status, 'running');
  assert.equal(current.processedCount, 1);
  assert.equal(current.successCount, 1);
  assert.equal(current.queuedEmails, 3);
  assert.equal(current.currentCompanyName, 'Example Power');
  assert.equal(current.currentRound, 2);

  const snapshot = runs.getConsoleSnapshot({ eventLimit: 2 });
  assert.equal(snapshot.runs['04'].id, run.id);
  assert.equal(snapshot.runs['01'], null);
  assert.equal(snapshot.events.length, 2);
  assert.equal(snapshot.events[0].companyName, 'Example Power');
  assert.equal(snapshot.events[0].status, 'queued');
  assert.equal(snapshot.events[0].details.constructor, Object);

  assert.equal(runs.recoverRunning(), 1);
  assert.equal(runs.get(run.id).status, 'interrupted');
  assert.match(runs.get(run.id).error, /服务重启/);
});
