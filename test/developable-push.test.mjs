import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DevelopablePushService } from '../src/services/developable-push-service.mjs';

function todayKey() {
  const date = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function makeService(t, { items = [], fetchImpl, config = {}, retryDelaysMs = [0, 0, 0] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-push-'));
  const statePath = path.join(dir, 'state.json');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const service = new DevelopablePushService({
    config: {
      marketing: {
        developablePushEnabled: true,
        developablePushUrl: 'http://receiver.example/api/public/developable-customers',
        developablePushHour: 21,
        developablePushMode: 'full',
        ...config,
      },
    },
    collect: () => ({ items }),
    statePath,
    fetchImpl: fetchImpl || (async () => ({ status: 200, text: async () => '{"ok":true,"received":1}' })),
    retryDelaysMs,
    logger: { warn: () => {} },
  });
  return { service, statePath };
}

test('dryRun：按对方契约构造 payload，不发请求、不写状态', async (t) => {
  let called = 0;
  const { service, statePath } = makeService(t, {
    items: [{ email: 'a@b.com', companyName: 'A', area: '南美洲' }],
    fetchImpl: async () => { called += 1; throw new Error('dryRun 不应发请求'); },
  });
  const result = await service.runOnce({ dryRun: true });
  assert.equal(called, 0);
  assert.equal(result.ok, true);
  assert.equal(result.total, 1);
  assert.equal(result.preview.mode, 'full');
  assert.equal(result.preview.total, 1);
  assert.equal(result.preview.sample[0].email, 'a@b.com');
  assert.match(result.preview.batchId, /^\d{8}T\d{6}-full-01$/);
  assert.equal(fs.existsSync(statePath), false); // 演练不落状态
});

test('成功推送：HTTP 200 + ok=true，落状态并合并计数', async (t) => {
  const { service, statePath } = makeService(t, {
    items: [{ email: 'a@b.com' }],
    fetchImpl: async () => ({
      status: 200,
      text: async () => JSON.stringify({
        ok: true, received: 1, created: 1, updated: 0, unchanged: 0, expired: 0,
        duplicate: false, stock: [{ region: '南美洲', available: 1 }],
      }),
    }),
  });
  const result = await service.runOnce();
  assert.equal(result.ok, true);
  assert.equal(result.received, 1);
  assert.equal(result.created, 1);
  assert.deepEqual(result.stock, [{ region: '南美洲', available: 1 }]);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.equal(state.lastMode, 'full');
  assert.equal(state.lastResult.received, 1);
  assert.equal(state.lastPushDate, todayKey());
  assert.equal(state.consecutiveFailures, 0);
});

test('失败重试：前两次连接异常、第三次成功', async (t) => {
  let calls = 0;
  const { service } = makeService(t, {
    items: [{ email: 'a@b.com' }],
    fetchImpl: async () => {
      calls += 1;
      if (calls < 3) throw new Error('ECONNRESET');
      return { status: 200, text: async () => '{"ok":true,"received":1}' };
    },
  });
  const result = await service.runOnce();
  assert.equal(result.ok, true);
  assert.equal(calls, 3);
  assert.equal(result.batchIds.length, 1);
});

test('400 参数错误不重试，直接失败并记 lastError', async (t) => {
  let calls = 0;
  const { service, statePath } = makeService(t, {
    items: [{ email: 'a@b.com' }],
    fetchImpl: async () => {
      calls += 1;
      return { status: 400, text: async () => '{"detail":"缺少 batchId"}' };
    },
  });
  const result = await service.runOnce();
  assert.equal(result.ok, false);
  assert.equal(calls, 1);
  const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  assert.match(state.lastError, /400/);
  assert.equal(state.consecutiveFailures, 1);
});

test('全量空快照拒绝推送（防对方池被整体标记过期）', async (t) => {
  const { service, statePath } = makeService(t, { items: [] });
  await assert.rejects(() => service.runOnce(), (error) => error.code === 'PUSH_EMPTY_SNAPSHOT');
  assert.equal(fs.existsSync(statePath), false);
});

test('全量条数骤降（不足上次一半）拒绝，force 可放行', async (t) => {
  const { service, statePath } = makeService(t, { items: [{ email: 'a@b.com' }] });
  fs.writeFileSync(statePath, JSON.stringify({ lastResult: { received: 1000 } }));
  await assert.rejects(() => service.runOnce(), (error) => error.code === 'PUSH_SNAPSHOT_DROP');
  const forced = await service.runOnce({ force: true });
  assert.equal(forced.ok, true);
});

test('定时闸门：当天已推过则不再执行', async (t) => {
  let calls = 0;
  const { service, statePath } = makeService(t, {
    items: [{ email: 'a@b.com' }],
    config: { developablePushHour: 0 },
    fetchImpl: async () => { calls += 1; return { status: 200, text: async () => '{"ok":true,"received":1}' }; },
  });
  fs.writeFileSync(statePath, JSON.stringify({ lastPushDate: todayKey() }));
  const result = await service.maybeRunScheduled();
  assert.equal(result, null);
  assert.equal(calls, 0);
});

test('未启用 / 未配置 URL 时不执行', async (t) => {
  const disabled = makeService(t, { items: [{ email: 'a@b.com' }], config: { developablePushEnabled: false } });
  await assert.rejects(() => disabled.service.runOnce(), (error) => error.code === 'PUSH_DISABLED');

  const noUrl = makeService(t, { items: [{ email: 'a@b.com' }], config: { developablePushUrl: '' } });
  await assert.rejects(() => noUrl.service.runOnce(), (error) => error.code === 'PUSH_UNCONFIGURED');
  assert.equal(await noUrl.service.maybeRunScheduled(), null);
});

test('超过单批上限自动拆批，batchId 加 -01/-02 后缀', async (t) => {
  const items = Array.from({ length: 2001 }, (_, index) => ({ email: `u${index}@b.com` }));
  const batchIds = [];
  const { service } = makeService(t, {
    items,
    fetchImpl: async (_url, options) => {
      const payload = JSON.parse(options.body);
      batchIds.push(payload.batchId);
      return { status: 200, text: async () => JSON.stringify({ ok: true, received: payload.customers.length }) };
    },
  });
  const result = await service.runOnce();
  assert.equal(result.batchCount, 2);
  assert.equal(batchIds.length, 2);
  assert.match(batchIds[0], /-full-01$/);
  assert.match(batchIds[1], /-full-02$/);
  assert.equal(result.received, 2001);
});
