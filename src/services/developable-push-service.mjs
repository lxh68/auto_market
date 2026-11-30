// 可开发客户对外推送服务（2026-11-24 拍板）
//
// 背景：对方「商机管理系统」（Windows 192.168.2.217:8000）无法反向访问 KULON（Mac 192.168.110.6），
// 数据只能由我方单向推送。对方按 email upsert、按 batchId 幂等、按 area 统计组长可领库存。
//
// 与对方《给n8n-可开发客户推送接口-20261124.md》对齐的规则：
//  - 每天一次 mode=full 全量快照（对方 §3 建议；full 会让本批未出现且未被领取的客户 expired）；
//  - 单批 ≤2000 条，超过自动按 -01/-02 后缀拆批；
//  - 失败重试 3 次（默认 30s/60s/120s），**始终复用同一 batchId**（对方据此去重）；
//  - 成功判据：HTTP 200 且 body.ok === true；
//  - 400 / 413 属参数错误，不重试。
//
// 安全阀（重要）：full 模式一旦把空数据或骤降的数据推过去，对方会把「本批未出现且未被领取」的客户
// 全部标记 expired —— 等于清空对方客户池。因此 runOnce 强制拦截：全量 0 条、或条数不足上次 50%
// （上次 ≥100 时）直接报错拒绝，必须显式 force 才放行。
//
// 状态落 .data/developable-push-state.json（活数据，不进冻结快照）。

import fs from 'node:fs';
import path from 'node:path';

const MAX_BATCH_SIZE = 2000;
const DEFAULT_RETRY_DELAYS_MS = [30_000, 60_000, 120_000];
const REQUEST_TIMEOUT_MS = 60_000;

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function localDateKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function batchStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`
    + `T${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
}

export class DevelopablePushService {
  /**
   * @param {object} params
   * @param {object} params.config                完整 config（读 config.marketing.developablePush*）
   * @param {Function} params.collect             () => { items: Array<object>, total?, threshold? }
   * @param {string} [params.statePath]           状态文件路径
   * @param {Function} [params.fetchImpl]         fetch 注入（测试用）
   * @param {number[]} [params.retryDelaysMs]     重试间隔注入（测试用）
   * @param {object} [params.logger]
   */
  constructor({ config, collect, statePath, fetchImpl = fetch, retryDelaysMs, logger = console } = {}) {
    this.config = config || {};
    this.collect = collect;
    this.statePath = statePath || path.resolve('.data/developable-push-state.json');
    this.fetchImpl = fetchImpl;
    this.retryDelaysMs = Array.isArray(retryDelaysMs) ? retryDelaysMs : DEFAULT_RETRY_DELAYS_MS;
    this.logger = logger;
    this.running = false;
  }

  settings() {
    const marketing = this.config.marketing || {};
    const hour = Number(marketing.developablePushHour);
    return {
      enabled: marketing.developablePushEnabled === true,
      url: clean(marketing.developablePushUrl),
      hour: Number.isFinite(hour) ? Math.min(Math.max(hour, 0), 23) : 21,
      mode: marketing.developablePushMode === 'incremental' ? 'incremental' : 'full',
    };
  }

  readState() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.statePath, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  writeState(state) {
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true });
      fs.writeFileSync(this.statePath, `${JSON.stringify(state, null, 2)}\n`);
    } catch (error) {
      this.logger?.warn?.(`[developable-push] 状态写入失败：${error.message}`);
    }
  }

  status() {
    const { enabled, url, hour, mode } = this.settings();
    const state = this.readState();
    return {
      enabled,
      url,
      hour,
      mode,
      running: this.running,
      lastPushDate: state.lastPushDate || '',
      lastPushAt: state.lastPushAt || '',
      lastMode: state.lastMode || '',
      lastBatchId: state.lastBatchId || '',
      lastResult: state.lastResult || null,
      lastError: state.lastError || '',
      consecutiveFailures: Number(state.consecutiveFailures) || 0,
    };
  }

  buildPayload({ items = [], mode = 'full', batchId, now = new Date() } = {}) {
    return {
      batchId,
      pushedAt: now.toISOString().replace(/\.\d{3}Z$/, 'Z'),
      mode,
      total: items.length,
      customers: items,
    };
  }

  async postOnce(url, payload) {
    const response = await this.fetchImpl(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    const text = await response.text();
    let body = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return {
      ok: response.status === 200 && body?.ok === true,
      status: response.status,
      body,
      preview: clean(text).slice(0, 300),
    };
  }

  async postWithRetry(url, payload) {
    let last = { ok: false, status: 0, body: null, preview: '' };
    for (let attempt = 0; attempt <= this.retryDelaysMs.length; attempt += 1) {
      try {
        last = await this.postOnce(url, payload);
        last.attempts = attempt + 1;
        if (last.ok) return last;
        // 参数类错误重试无意义
        if (last.status === 400 || last.status === 413) return last;
      } catch (error) {
        last = { ok: false, status: 0, body: null, preview: '', error: error.message, attempts: attempt + 1 };
      }
      if (attempt < this.retryDelaysMs.length) {
        await new Promise((resolve) => setTimeout(resolve, Math.max(0, Number(this.retryDelaysMs[attempt]) || 0)));
      }
    }
    return last;
  }

  /** 全量快照安全阀：空数据 / 条数骤降直接拒绝，避免误清对方池。 */
  assertSafeFullSnapshot(items, state, force) {
    if (force) return;
    const total = items.length;
    if (total === 0) {
      const error = new Error('全量快照为空（0 条），已拒绝推送：会把对方池内未领取客户全部标记过期');
      error.code = 'PUSH_EMPTY_SNAPSHOT';
      throw error;
    }
    const previous = Number(state?.lastResult?.received) || 0;
    if (previous >= 100 && total < previous * 0.5) {
      const error = new Error(`全量条数骤降（上次 ${previous} → 本次 ${total}），已拒绝推送；确认无误可传 force=true 强制`);
      error.code = 'PUSH_SNAPSHOT_DROP';
      throw error;
    }
  }

  /**
   * 执行一次推送。
   * @param {{ mode?: 'full'|'incremental', dryRun?: boolean, force?: boolean, trigger?: string }} options
   */
  async runOnce({ mode, dryRun = false, force = false, trigger = 'manual' } = {}) {
    const settings = this.settings();
    const runMode = mode === 'incremental' ? 'incremental' : (mode === 'full' ? 'full' : settings.mode);

    if (!settings.url) {
      const error = new Error('未配置 DEVELOPABLE_PUSH_URL（对方接收地址）');
      error.code = 'PUSH_UNCONFIGURED';
      throw error;
    }
    if (!dryRun && !settings.enabled) {
      const error = new Error('推送未启用（DEVELOPABLE_PUSH_ENABLED=false）');
      error.code = 'PUSH_DISABLED';
      throw error;
    }
    if (this.running) {
      const error = new Error('上一次推送尚未结束，请稍后');
      error.code = 'PUSH_RUNNING';
      throw error;
    }

    this.running = true;
    const now = new Date();
    const state = this.readState();
    try {
      const collected = this.collect ? this.collect() : { items: [] };
      const items = Array.isArray(collected?.items) ? collected.items : [];

      if (runMode === 'full' && !dryRun) this.assertSafeFullSnapshot(items, state, force);

      const batches = [];
      for (let index = 0; index < items.length; index += MAX_BATCH_SIZE) {
        batches.push(items.slice(index, index + MAX_BATCH_SIZE));
      }
      if (!batches.length) batches.push([]); // 空批次心跳（incremental 场景）

      const base = batchStamp(now);
      const startedAt = new Date().toISOString();
      const summary = {
        trigger, mode: runMode, total: items.length, batchCount: batches.length,
        batchIds: [], received: 0, created: 0, updated: 0, unchanged: 0, expired: 0,
        stock: null, ok: false, error: '', startedAt,
      };

      for (let index = 0; index < batches.length; index += 1) {
        const chunk = batches[index];
        const suffix = String(index + 1).padStart(2, '0');
        const batchId = `${base}-${runMode === 'full' ? 'full' : 'inc'}-${suffix}`;
        summary.batchIds.push(batchId);
        const payload = this.buildPayload({ items: chunk, mode: runMode, batchId, now });
        if (dryRun) {
          // 演练只回摘要，避免把整批（1500+ 条 / 700KB+）塞进 HTTP 响应
          if (index === 0) {
            summary.preview = { mode: runMode, total: chunk.length, batchId, sample: chunk.slice(0, 2) };
          }
          summary.ok = true;
          continue;
        }
        const result = await this.postWithRetry(settings.url, payload);
        if (!result.ok) {
          summary.ok = false;
          summary.error = result.error || `HTTP ${result.status}${result.preview ? `：${result.preview}` : ''}`;
          break; // 一批失败即停，避免半推送
        }
        const body = result.body || {};
        summary.received += Number(body.received) || 0;
        summary.created += Number(body.created) || 0;
        summary.updated += Number(body.updated) || 0;
        summary.unchanged += Number(body.unchanged) || 0;
        summary.expired += Number(body.expired) || 0;
        if (Array.isArray(body.stock)) summary.stock = body.stock;
        summary.ok = true;
      }

      summary.finishedAt = new Date().toISOString();
      if (dryRun) return summary; // 演练不写状态，避免占用"今天已推"导致定时器当天不跑
      const nextState = {
        ...state,
        lastPushDate: localDateKey(now), // 无论成败都占位，避免 60s 定时器反复重试打爆对方
        lastPushAt: summary.finishedAt,
        lastMode: runMode,
        lastBatchId: summary.batchIds[0] || '',
        lastResult: summary,
        lastError: summary.ok ? '' : summary.error,
        consecutiveFailures: summary.ok ? 0 : (Number(state.consecutiveFailures) || 0) + 1,
      };
      this.writeState(nextState);
      return summary;
    } finally {
      this.running = false;
    }
  }

  /** 定时触发：到点（本地 hour 之后）且当天未推过才跑。 */
  async maybeRunScheduled() {
    const settings = this.settings();
    if (!settings.enabled || !settings.url) return null;
    if (this.running) return null;
    const now = new Date();
    if (now.getHours() < settings.hour) return null;
    const state = this.readState();
    if (state.lastPushDate === localDateKey(now)) return null;
    try {
      return await this.runOnce({ mode: settings.mode, trigger: 'scheduled' });
    } catch (error) {
      // 配置/安全阀类异常也要占位，避免每 60 秒重复触发
      this.writeState({
        ...this.readState(),
        lastPushDate: localDateKey(now),
        lastPushAt: new Date().toISOString(),
        lastError: error.message,
        consecutiveFailures: (Number(this.readState().consecutiveFailures) || 0) + 1,
      });
      this.logger?.warn?.(`[developable-push] 定时推送未完成：${error.message}`);
      return null;
    }
  }
}
