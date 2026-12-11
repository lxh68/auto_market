#!/usr/bin/env node
/**
 * KULON 守护与余额门禁（L3）
 *
 * 由 launchd 每 5 分钟调用一次（~/Library/LaunchAgents/com.kulon.model-guardian.plist，StartInterval=300）。
 *
 * 职责（只做这一件事，进程拉起交给 com.kulon.marketing-8787 的 KeepAlive）：
 *   1) 健康巡检：8787 /api/health 不通 → 记录 + 本地通知（不重复拉起，避免与 KeepAlive 抢端口）
 *   2) 余额门禁：DeepSeek 起草 key 余额 < 阈值 → 自动关闭营销总开关（停止烧钱）；
 *                余额恢复到阈值以上 → 自动重新打开（含 research/sending），即"有钱自动恢复"
 *   3) 只读探测 DeepSeek 背调 key 与 Serper 额度，低于警戒线只告警不动作（它们是兜底通道）
 *
 * 设计约束：
 *   - 只在状态发生翻转时调用设置接口，避免每 5 分钟重复触发 starting 逻辑
 *   - 所有密钥从项目 .env 读取，不落任何明文到日志
 *   - 状态与日志写在 .data/，不进冻结快照（快照只校验 src/）
 *
 * 2026-12-08 建：起因是 12-01 服务因 IMAP 未捕获异常崩溃后无人拉起，停摆 6 天 18 小时。
 */

import { readFileSync, writeFileSync, existsSync, appendFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(PROJECT, '.data');
const STATE_FILE = resolve(DATA, 'guardian-state.json');
const LOG_FILE = resolve(DATA, 'guardian.log');
const LOCAL = 'http://127.0.0.1:8787';
const HASH_FILE = resolve(process.env.HOME || '', '.config/kulon/web-login-password.hash');

function loadEnv() {
  const env = {};
  const file = resolve(PROJECT, '.env');
  if (!existsSync(file)) return env;
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^([A-Z0-9_]+)=(.*)$/.exec(line.trim());
    if (!m) continue;
    env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
  return env;
}

function log(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try { appendFileSync(LOG_FILE, line); } catch { /* 日志失败不影响主流程 */ }
  process.stdout.write(line);
}

function notify(title, message) {
  try {
    execFileSync('/usr/bin/osascript', ['-e',
      `display notification ${JSON.stringify(message)} with title ${JSON.stringify(title)}`],
      { timeout: 5000, stdio: 'ignore' });
  } catch { /* 无桌面会话时忽略 */ }
}

function readState() {
  try { return JSON.parse(readFileSync(STATE_FILE, 'utf8')); } catch { return {}; }
}

function writeState(state) {
  try { writeFileSync(STATE_FILE, JSON.stringify(state, null, 2) + '\n'); } catch { /* 忽略 */ }
}

async function checkHealth() {
  try {
    const res = await fetch(`${LOCAL}/api/health`, { signal: AbortSignal.timeout(10000) });
    if (res.status !== 200) return { ok: false, reason: `HTTP ${res.status}` };
    const body = await res.json();
    return { ok: body?.ok === true, reason: body?.ok === true ? '' : 'ok=false', body };
  } catch (error) {
    return { ok: false, reason: error?.message || 'unreachable' };
  }
}

async function deepseekBalance(key) {
  if (!key) return { configured: false };
  try {
    const res = await fetch('https://api.deepseek.com/user/balance', {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { configured: true, error: `HTTP ${res.status}` };
    const body = await res.json();
    const cny = (body?.balance_infos || []).find((b) => b.currency === 'CNY') || (body?.balance_infos || [])[0];
    return { configured: true, available: body?.is_available === true, balance: Number(cny?.total_balance ?? NaN) };
  } catch (error) {
    return { configured: true, error: error?.message || 'request failed' };
  }
}

async function serperCredits(key) {
  if (!key) return { configured: false };
  try {
    const res = await fetch('https://google.serper.dev/account', {
      headers: { 'X-API-KEY': key },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return { configured: true, error: `HTTP ${res.status}` };
    const body = await res.json();
    return { configured: true, credits: Number(body?.credits ?? body?.balance ?? NaN) };
  } catch (error) {
    return { configured: true, error: error?.message || 'request failed' };
  }
}

/** 用本机登录密码哈希签一个会话 Cookie，走「有效会话即可」的设置接口鉴权 */
function sessionCookie() {
  try {
    if (!existsSync(HASH_FILE)) return '';
  } catch { return ''; }
  try {
    const hash = readFileSync(HASH_FILE, 'utf8').trim();
    if (!hash) return '';
    // web-auth 是 ESM，这里用子进程求值，避免 guardian 自身承担会话实现细节
    const script = `
      import { issueWebSession, serializeWebSessionCookie } from ${JSON.stringify(resolve(PROJECT, 'src/lib/web-auth.mjs'))};
      const token = issueWebSession(${JSON.stringify(hash)});
      process.stdout.write(serializeWebSessionCookie(token));
    `;
    return execFileSync(process.execPath, ['--input-type=module', '-e', script], {
      timeout: 10000, encoding: 'utf8',
    }).trim().split(';')[0];
  } catch (error) {
    log(`签会话失败：${error?.message || error}`);
    return '';
  }
}

async function setMarketing(enabled, cookie) {
  const headers = { 'Content-Type': 'application/json' };
  if (cookie) headers.Cookie = cookie;
  const res = await fetch(`${LOCAL}/api/settings/marketing`, {
    method: 'PUT',
    headers,
    body: JSON.stringify({ enabled, researchEnabled: enabled, sendingEnabled: enabled }),
    signal: AbortSignal.timeout(20000),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`HTTP ${res.status} ${text.slice(0, 160)}`);
  return text;
}

async function main() {
  const env = loadEnv();
  const state = readState();
  const draftMin = Number(env.GUARDIAN_DRAFT_MIN_BALANCE || 10);

  // 1) 健康巡检
  const health = await checkHealth();
  state.lastHealthCheckAt = new Date().toISOString();
  if (!health.ok) {
    state.healthFailures = Number(state.healthFailures || 0) + 1;
    log(`健康检查失败（连续 ${state.healthFailures} 次）：${health.reason}`);
    if (state.healthFailures === 3) {
      notify('KULON 服务异常', `8787 连续 3 次健康检查失败（${health.reason}），请查看 ~/.config/kulon/formal-8787.log`);
    }
    writeState(state);
    return;
  }
  if (state.healthFailures > 0) log(`健康检查恢复（此前连续失败 ${state.healthFailures} 次）`);
  state.healthFailures = 0;

  // 2) 余额探测
  const draft = await deepseekBalance(env.MIMO_API_KEY);
  const research = await deepseekBalance(env.DEEPSEEK_API_KEY);
  const serper = await serperCredits(env.SERPER_API_KEY);
  state.draftBalance = Number.isFinite(draft.balance) ? draft.balance : null;
  state.researchBalance = Number.isFinite(research.balance) ? research.balance : null;
  state.serperCredits = Number.isFinite(serper.credits) ? serper.credits : null;
  state.lastBalanceCheckAt = new Date().toISOString();

  if (draft.configured && draft.error) log(`起草 key 余额查询失败：${draft.error}`);
  if (research.configured && Number.isFinite(research.balance) && research.balance < 5) {
    log(`背调 key 余额偏低：${research.balance} 元（仅兜底通道，不自动停业务）`);
  }
  if (serper.configured && Number.isFinite(serper.credits) && serper.credits < 200) {
    log(`Serper 额度偏低：${serper.credits}（仅兜底通道，不自动停业务）`);
  }

  // 3) 余额门禁：只在状态翻转时动作
  const blocked = state.blocked === true;
  const exhausted = draft.configured && !draft.error && (!draft.available || (Number.isFinite(draft.balance) && draft.balance < draftMin));

  if (exhausted && !blocked) {
    try {
      const cookie = sessionCookie();
      await setMarketing(false, cookie);
      state.blocked = true;
      state.blockedAt = new Date().toISOString();
      state.blockedReason = draft.available ? `余额 ${draft.balance} 元 < 阈值 ${draftMin}` : 'is_available=false';
      log(`【门禁生效】${state.blockedReason}，已关闭营销总开关（停止烧钱）`);
      notify('KULON 已暂停发信', `${state.blockedReason}，系统已自动暂停；充值后会自动恢复`);
    } catch (error) {
      log(`门禁关闭失败：${error?.message || error}`);
    }
  } else if (!exhausted && blocked) {
    try {
      const cookie = sessionCookie();
      await setMarketing(true, cookie);
      state.blocked = false;
      state.resumedAt = new Date().toISOString();
      log(`【门禁解除】起草 key 余额 ${draft.balance} 元，已自动恢复营销与发信`);
      notify('KULON 已自动恢复', `模型余额已恢复（${draft.balance} 元），系统已重新开启`);
    } catch (error) {
      log(`门禁恢复失败：${error?.message || error}`);
    }
  } else if (exhausted && blocked) {
    log(`仍处于余额门禁中（${draft.balance} 元 / 阈值 ${draftMin}），等待充值`);
  }

  writeState(state);
}

main().catch((error) => {
  log(`guardian 异常退出：${error?.stack || error?.message || error}`);
  process.exitCode = 1;
});
