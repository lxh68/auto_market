import dnsPromises from 'node:dns/promises';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

export function splitEmailDomain(email) {
  const normalized = clean(email).toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex < 0 || atIndex === normalized.length - 1) return '';
  return normalized.slice(atIndex + 1);
}

const MX_FAILURE_CODES = new Set(['ENOTFOUND', 'ENODATA']);

/**
 * 邮箱可投递性门槛（F1 / P01）。
 * 目标：在排队前拦截大概率硬退的邮箱，压低硬退率、保护 kulon.com 域名信誉。
 *
 * 判定顺序：
 *  1. Apollo 标记 emailVerified=true → 直接放行（历史数据：verified 邮箱硬退为 0）。
 *  2. 域名 MX 记录查询（结果缓存）→ 查不到任何交换记录 → 拒绝 `mx_missing`。
 *  3. 域名投递历史（delivery 库）：
 *     - 硬退 ≥ minDomainHardBounces 且成功为 0 → 拒绝 `domain_bounce_history`；
 *     - 样本 ≥ domainMinSample 且硬退占比 ≥ domainBounceRatio → 拒绝 `domain_bounce_rate`。
 */
export class EmailDeliverabilityGate {
  constructor({ delivery, config = {}, resolveMx } = {}) {
    this.delivery = delivery;
    this.config = {
      enabled: config.enabled !== false,
      minDomainHardBounces: clampInt(config.minDomainHardBounces, 1, 100, 2),
      domainMinSample: clampInt(config.domainMinSample, 1, 1000, 5),
      domainBounceRatio: clampNumber(config.domainBounceRatio, 0, 1, 0.5),
      mxCacheTtlMs: clampInt(config.mxCacheTtlMs, 0, 86_400_000, 6 * 60 * 60 * 1000),
      mxTimeoutMs: clampInt(config.mxTimeoutMs, 1_000, 60_000, 8_000),
    };
    const baseResolveMx = resolveMx || ((domain) => dnsPromises.resolveMx(domain));
    // DNS 挂起不能卡死入队主循环：统一加超时，超时按"无法判定"处理（不拒绝）。
    this.resolveMx = async (domain) => {
      let timer;
      try {
        return await Promise.race([
          baseResolveMx(domain),
          new Promise((_, reject) => {
            timer = setTimeout(() => {
              const error = new Error(`MX lookup timed out after ${this.config.mxTimeoutMs}ms`);
              error.code = 'ETIMEDOUT';
              reject(error);
            }, this.config.mxTimeoutMs);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    this.mxCache = new Map();
    this.stats = { checked: 0, allowed: 0, rejected: 0, mxQueries: 0, mxCacheHits: 0 };
  }

  async resolveMxCached(domain) {
    const cached = this.mxCache.get(domain);
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      this.stats.mxCacheHits += 1;
      return cached.value;
    }
    this.stats.mxQueries += 1;
    let value;
    try {
      const exchanges = await this.resolveMx(domain);
      value = { ok: Array.isArray(exchanges) && exchanges.length > 0, exchanges: exchanges || [] };
    } catch (error) {
      // ENOTFOUND / ENODATA = 域名不存在或没有 MX；其他错误（超时等）不作为拒绝依据。
      const code = error?.code || '';
      value = { ok: !MX_FAILURE_CODES.has(code), exchanges: [], error: clean(error?.message), code };
    }
    if (this.config.mxCacheTtlMs > 0) {
      this.mxCache.set(domain, { value, expiresAt: now + this.config.mxCacheTtlMs });
    }
    return value;
  }

  getDomainHistory(domain) {
    if (!this.delivery?.getDomainDeliveryStats) {
      return { hardBounces: 0, successes: 0, available: false };
    }
    const stats = this.delivery.getDomainDeliveryStats(domain);
    return {
      hardBounces: Number(stats?.hardBounces || 0),
      successes: Number(stats?.successes || 0),
      available: true,
    };
  }

  /**
   * @returns {{ allowed: boolean, email: string, domain: string, reasons: string[],
   *              checks: { apolloVerified: boolean, mx: object|null, domainHistory: object|null } }}
   */
  async assess(email, { emailVerified = false } = {}) {
    const normalized = clean(email).toLowerCase();
    const checks = { apolloVerified: emailVerified === true, mx: null, domainHistory: null };
    const reasons = [];
    if (!normalized || !normalized.includes('@')) {
      return { allowed: false, email: normalized, domain: '', reasons: ['invalid_email'], checks };
    }
    this.stats.checked += 1;

    if (checks.apolloVerified) {
      this.stats.allowed += 1;
      return { allowed: true, email: normalized, domain: splitEmailDomain(normalized), reasons, checks };
    }

    const domain = splitEmailDomain(normalized);
    if (!domain) {
      return { allowed: false, email: normalized, domain: '', reasons: ['invalid_email'], checks };
    }

    const mx = await this.resolveMxCached(domain);
    checks.mx = { ok: mx.ok, exchangeCount: mx.exchanges.length, ...(mx.error ? { error: mx.error } : {}) };
    if (!mx.ok) reasons.push('mx_missing');

    const history = this.getDomainHistory(domain);
    checks.domainHistory = { ...history };
    if (history.available) {
      if (history.hardBounces >= this.config.minDomainHardBounces && history.successes === 0) {
        reasons.push('domain_bounce_history');
      } else {
        const sample = history.hardBounces + history.successes;
        if (
          sample >= this.config.domainMinSample &&
          history.hardBounces / sample >= this.config.domainBounceRatio
        ) {
          reasons.push('domain_bounce_rate');
        }
      }
    }

    const allowed = reasons.length === 0;
    if (allowed) this.stats.allowed += 1;
    else this.stats.rejected += 1;
    return { allowed, email: normalized, domain, reasons, checks };
  }
}

function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.trunc(parsed), min), max);
}

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(parsed, min), max);
}
