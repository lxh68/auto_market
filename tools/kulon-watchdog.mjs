#!/usr/bin/env node
/**
 * KULON 常驻看护（watchdog）
 *
 * 背景：2026-12-08 排查发现 8787 于 12-01 因 IMAP 未捕获异常崩溃后，**没有任何守护**，
 * 停摆 6 天 18 小时。launchd 方案已写好（~/Library/LaunchAgents/com.kulon.marketing-8787.plist），
 * 但当前 shell 上下文被 launchd 拒绝（bootstrap 返回 IO error 5），故用本常驻进程立即兜底：
 *   - 每 60 秒检查 8787 /api/health
 *   - 不健康且距上次拉起超过 90 秒 → 用正式启动器（白名单 + manifest 校验）重新拉起
 *   - 每 5 分钟调用 kulon-guardian.mjs 做余额门禁（模型没钱自动暂停、有钱自动恢复）
 *   - 一旦检测到 launchd 已接管（com.kulon.marketing-8787 在运行），自动退出，避免双拉起
 *
 * 启动方式（脱离终端）：tools/start-watchdog.sh 或见留痕文档
 */

import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, appendFileSync, openSync, closeSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const PROJECT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DATA = resolve(PROJECT, '.data');
const LOG = resolve(DATA, 'watchdog.log');
const PID_FILE = resolve(DATA, 'watchdog.pid');
const LAUNCHER = resolve(process.env.HOME || '', '.config/kulon/run-8787-formal.py');
const GUARDIAN = resolve(PROJECT, 'tools/kulon-guardian.mjs');
const NODE = '/usr/local/bin/node';

const HEALTH_TIMEOUT = 10_000;
const TICK_MS = 60_000;
const RELAUNCH_COOLDOWN_MS = 90_000;
const GUARDIAN_EVERY_MS = 5 * 60_000;

let lastLaunchAt = 0;
let lastGuardianAt = 0;
let consecutiveFailures = 0;

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}\n`;
  try { appendFileSync(LOG, line); } catch { /* 忽略 */ }
}

function launchdOwned() {
  try {
    const out = execFileSync('/bin/launchctl', ['print', `gui/${process.getuid()}/com.kulon.marketing-8787`], {
      timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    });
    return /state\s*=\s*running/.test(out);
  } catch {
    return false;
  }
}

async function healthy() {
  try {
    const res = await fetch('http://127.0.0.1:8787/api/health', { signal: AbortSignal.timeout(HEALTH_TIMEOUT) });
    if (res.status !== 200) return false;
    const body = await res.json();
    return body?.ok === true;
  } catch {
    return false;
  }
}

function launch() {
  try {
    const fd = openSync(resolve(process.env.HOME, '.config/kulon/formal-8787.log'), 'a');
    const child = spawn('/usr/bin/python3', [LAUNCHER], {
      cwd: PROJECT,
      detached: true,
      stdio: ['ignore', fd, fd],
      env: { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: process.env.HOME, LANG: 'en_US.UTF-8' },
    });
    child.unref();
    closeSync(fd);
    lastLaunchAt = Date.now();
    log(`已重新拉起 8787（子进程 pid ${child.pid}）`);
    return true;
  } catch (error) {
    log(`拉起失败：${error?.message || error}`);
    return false;
  }
}

function runGuardian() {
  try {
    execFileSync(NODE, [GUARDIAN], { cwd: PROJECT, timeout: 120_000, stdio: 'ignore' });
    lastGuardianAt = Date.now();
  } catch (error) {
    log(`余额门禁执行失败：${error?.message || error}`);
  }
}

function singleton() {
  if (existsSync(PID_FILE)) {
    const old = Number(readFileSync(PID_FILE, 'utf8').trim());
    if (Number.isInteger(old) && old > 0 && old !== process.pid) {
      try { process.kill(old, 0); log(`已有看护进程 ${old} 在运行，本进程退出`); process.exit(0); } catch { /* 已死 */ }
    }
  }
  writeFileSync(PID_FILE, String(process.pid));
}

async function tick() {
  if (launchdOwned()) {
    log('检测到 launchd 已接管 com.kulon.marketing-8787，看护进程退出');
    process.exit(0);
  }
  const ok = await healthy();
  if (ok) {
    if (consecutiveFailures > 0) log(`服务恢复健康（此前连续失败 ${consecutiveFailures} 次）`);
    consecutiveFailures = 0;
  } else {
    consecutiveFailures += 1;
    log(`健康检查失败（连续 ${consecutiveFailures} 次）`);
    if (Date.now() - lastLaunchAt > RELAUNCH_COOLDOWN_MS) launch();
  }
  if (Date.now() - lastGuardianAt >= GUARDIAN_EVERY_MS) runGuardian();
}

async function main() {
  singleton();
  log(`看护启动 pid ${process.pid}，每 ${TICK_MS / 1000}s 巡检`);
  // 启动立即跑一次余额门禁，之后按周期
  runGuardian();
  for (;;) {
    try { await tick(); } catch (error) { log(`tick 异常：${error?.message || error}`); }
    await new Promise((r) => setTimeout(r, TICK_MS));
  }
}

process.on('uncaughtException', (error) => log(`未捕获异常（看护继续运行）：${error?.message || error}`));
process.on('unhandledRejection', (error) => log(`未处理 Promise 拒绝：${error?.message || error}`));
process.on('SIGTERM', () => { log('收到 SIGTERM，看护退出'); process.exit(0); });
process.on('SIGINT', () => { log('收到 SIGINT，看护退出'); process.exit(0); });

main();
