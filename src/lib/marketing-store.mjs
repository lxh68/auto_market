import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { businessDayStart } from './business-day.mjs';
import { isPublicMailDomain, splitEmailDomain } from './unsubscribe-link.mjs';
import { customerSourceOf } from './customer-source.mjs';

const ACTIVE_STATUSES = ['queued', 'retry', 'processing', 'needs_attention', 'sent'];
const EMAIL_STATUSES = ['queued', 'retry', 'processing', 'sent'];
const EXPLICIT_EXCLUSION_CODE = 'not_precise';
const ACCEPTED_PRODUCT_IMAGE_SOURCES = new Set([
  'exact_model_asset',
  'exact_model_manifest',
  'base_model_asset',
]);
// 背调来源白名单。domain_fallback* 为 P13 域名兜底命中的低置信数据，
// 单独成值以便事后统计与按需关停这一路。未知值一律归为 'new'。
const ENRICHMENT_SOURCES = new Set([
  'new',
  'completion',
  'domain_fallback',
  'domain_fallback_email',
  // 2026-10-27 免费兜底链路（Apollo 断供/预算用尽时）：
  // fallback=兜底总标记；website_fallback=官网搜索补全；web_search_fallback=网页搜索补全。
  'fallback',
  'website_fallback',
  'web_search_fallback',
]);

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function email(value) {
  return clean(value).replace(/^mailto:/i, '').toLowerCase();
}

function approvalHash(job) {
  return crypto.createHash('sha256').update(JSON.stringify([
    job.id, job.campaign, job.customerId, job.contactId, job.email,
    job.subject, job.htmlContent, job.textContent, job.scheduledAt, job.feishuRecordId,
  ])).digest('hex');
}

function parseJson(value, fallback) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

// 可开发客户联系方式抽取：电话优先取背调明细里任意非空 phone 字段
// （Apollo 组织原始资料 raw.phone、补全人员等），深搜有限层，best-effort。
function firstPhone(node, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 6) return '';
  if (typeof node.phone === 'string' && node.phone.trim()) return node.phone.trim();
  for (const value of Object.values(node)) {
    const found = firstPhone(value, depth + 1);
    if (found) return found;
  }
  return '';
}

function contactDirectoryFromDetails(details = {}) {
  const enrichment = details.enrichment || {};
  const contact = enrichment.contact || {};
  const person = enrichment.person || {};
  const organization = enrichment.organization || {};
  // 2026-11-24：背调写 details 有两条路径——主路径写「顶层 organization + enrichment 双层」，
  // 而 fallback 路径（enrichment-service :1386/:1433）与轻量路径（:1275）只写顶层 organization。
  // 原来只读 enrichment.organization.website，导致只写顶层的客户官网恒为空
  // （实测：孚盟 468 行、ai获客 128 行；抽样 612355788058693632 的 details 里明写
  //  http://www.newtechindustries.com 却显示空）。加顶层兜底，嵌套层仍优先。
  const topOrganization = details.organization || {};
  return {
    website: clean(organization.website || topOrganization.website || enrichment.customer?.website || ''),
    phone: clean(contact.phone || person.phone || firstPhone(details)),
    whatsapp: clean(contact.whatsapp || ''),
    linkedin: clean(contact.linkedin || person.linkedinUrl || ''),
  };
}

function mapJob(row) {
  return {
    id: row.id,
    campaign: row.campaign,
    customerId: row.customer_id,
    contactId: row.contact_id,
    companyName: row.company_name,
    contactName: row.contact_name,
    email: row.email,
    country: row.country,
    timeZone: row.time_zone,
    subject: row.subject,
    htmlContent: row.html_content,
    textContent: row.text_content,
    status: row.status,
    score: Number(row.score),
    scheduledAt: row.scheduled_at,
    attempts: Number(row.attempts),
    maxAttempts: Number(row.max_attempts),
    messageId: row.message_id,
    accountId: row.account_id || 'legacy',
    failureReason: row.failure_reason,
    apollo: parseJson(row.apollo_json, {}),
    draft: parseJson(row.draft_json, {}),
    writeback: parseJson(row.writeback_json, {}),
    feishuRecordId: row.feishu_record_id || '',
    subjectVariant: row.subject_variant || '',
    // A2/A4 第 1 层：行业与类型的归并结果，用于按行业分组统计效果。
    // 只做记录，不参与任何邮件内容的生成。
    industryKey: row.industry_key || '',
    customerType: row.customer_type || '',
    // AI 获客一期：来源徽标字段（孚盟 / ai获客），由 customer.id 前缀推导，供四处界面标注。
    customerSource: customerSourceOf(row.customer_id),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    sentAt: row.sent_at,
  };
}

function mapPublicJob(row) {
  const job = mapJob(row);
  return {
    id: job.id,
    campaign: job.campaign,
    customerId: job.customerId,
    contactId: job.contactId,
    companyName: job.companyName,
    contactName: job.contactName,
    email: job.email,
    country: job.country,
    timeZone: job.timeZone,
    subject: job.subject,
    status: job.status,
    score: job.score,
    scheduledAt: job.scheduledAt,
    attempts: job.attempts,
    messageId: job.messageId,
    accountId: job.accountId,
    failureReason: job.failureReason,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    sentAt: job.sentAt,
    feishuRecordId: job.feishuRecordId,
    customerSource: job.customerSource,
  };
}

// 待人工审核列表的"拦截原因"展示（2026-10-28 方案 C）：纯只读推断，不改写入链路。
// 推断邮箱未验证 → 疑似推断邮箱；前置分不足 → 疑似前置评分低；其余 → 触发人工审核规则。
function reviewReasonFor(row) {
  if (clean(row.failure_reason)) return row.failure_reason;
  const apollo = parseJson(row.apollo_json, {});
  if (apollo.emailVerified === false || apollo.emailVerified === 'false') {
    return '疑似推断邮箱（未经验证），请核实收件人';
  }
  const score = Number(row.score);
  if (Number.isFinite(score) && score > 0 && score < 40) {
    return '疑似前置评分不足 40，需人工判断';
  }
  return '自动规则拦截，请人工复核';
}

function mapScreeningRecord(row) {
  return {
    customerId: row.customer_id,
    companyName: row.company_name,
    country: row.country,
    contactEmail: row.contact_email,
    reasonCode: row.reason_code,
    reason: row.reason,
    details: parseJson(row.details_json, {}),
    createdAt: row.created_at,
  };
}

function mapScreeningBatch(row) {
  return {
    id: row.id,
    source: row.source,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    researched: Number(row.researched),
    scanned: Number(row.scanned),
    qualified: Number(row.qualified),
    excluded: Number(row.excluded),
    pending: Number(row.pending),
    enriched: Number(row.enriched),
    companyMismatch: Number(row.company_mismatch),
    contactNotFound: Number(row.contact_not_found),
    failed: Number(row.failed),
    queuedCompanies: Number(row.queued_companies),
    queuedEmails: Number(row.queued_emails),
    contactsFound: Number(row.contacts_found),
    contactsCreated: Number(row.contacts_created),
  };
}

export class MarketingStore {
  constructor({ databasePath }) {
    fs.mkdirSync(path.dirname(databasePath), { recursive: true });
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS marketing_jobs (
        id TEXT PRIMARY KEY, campaign TEXT NOT NULL, dedupe_key TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL, contact_id TEXT NOT NULL DEFAULT '', company_name TEXT NOT NULL,
        contact_name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL, country TEXT NOT NULL DEFAULT '',
        time_zone TEXT NOT NULL DEFAULT 'UTC', subject TEXT NOT NULL, html_content TEXT NOT NULL,
        text_content TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, score INTEGER NOT NULL DEFAULT 0,
        scheduled_at TEXT NOT NULL, attempts INTEGER NOT NULL DEFAULT 0, max_attempts INTEGER NOT NULL DEFAULT 3,
        message_id TEXT NOT NULL DEFAULT '', account_id TEXT NOT NULL DEFAULT 'legacy',
        failure_reason TEXT NOT NULL DEFAULT '',
        apollo_json TEXT NOT NULL DEFAULT '{}', draft_json TEXT NOT NULL DEFAULT '{}',
        writeback_json TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        sent_at TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS marketing_jobs_due_idx ON marketing_jobs(status, scheduled_at);
      CREATE INDEX IF NOT EXISTS marketing_jobs_customer_idx ON marketing_jobs(customer_id, created_at);
      CREATE INDEX IF NOT EXISTS marketing_jobs_email_idx ON marketing_jobs(email, created_at);
      CREATE INDEX IF NOT EXISTS marketing_jobs_message_idx ON marketing_jobs(message_id);
      CREATE TABLE IF NOT EXISTS marketing_suppressions (
        email TEXT PRIMARY KEY, reason TEXT NOT NULL, source TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS marketing_job_approvals (
        job_id TEXT PRIMARY KEY, content_hash TEXT NOT NULL, approved_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES marketing_jobs(id)
      );
      CREATE TABLE IF NOT EXISTS send_circuit_state (
        id TEXT PRIMARY KEY, state TEXT NOT NULL DEFAULT 'closed', reason TEXT NOT NULL DEFAULT '',
        detail_json TEXT NOT NULL DEFAULT '{}', opened_at TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS enrichment_runs (
        id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, company_name TEXT NOT NULL,
        status TEXT NOT NULL, confidence INTEGER NOT NULL DEFAULT 0, contact_email TEXT NOT NULL DEFAULT '',
        contact_name TEXT NOT NULL DEFAULT '', apollo_org_id TEXT NOT NULL DEFAULT '',
        apollo_person_id TEXT NOT NULL DEFAULT '', changes_json TEXT NOT NULL DEFAULT '[]',
        details_json TEXT NOT NULL DEFAULT '{}', error TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
        feishu_record_id TEXT NOT NULL DEFAULT '', feishu_sync_status TEXT NOT NULL DEFAULT '',
        feishu_sync_error TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS enrichment_customer_idx ON enrichment_runs(customer_id, created_at);
      CREATE TABLE IF NOT EXISTS reveal_budget_ledger (
        day TEXT PRIMARY KEY,
        reveals INTEGER NOT NULL DEFAULT 0
      );
      CREATE TABLE IF NOT EXISTS marketing_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, job_id TEXT NOT NULL, event TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL,
        FOREIGN KEY(job_id) REFERENCES marketing_jobs(id)
      );
      CREATE TABLE IF NOT EXISTS marketing_exclusions (
        id TEXT PRIMARY KEY, dedupe_key TEXT NOT NULL UNIQUE, customer_id TEXT NOT NULL,
        company_name TEXT NOT NULL, country TEXT NOT NULL DEFAULT '', contact_email TEXT NOT NULL DEFAULT '',
        reason_code TEXT NOT NULL, reason TEXT NOT NULL, details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL, resolved_at TEXT NOT NULL DEFAULT '', resolution TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS marketing_exclusions_created_idx ON marketing_exclusions(created_at);
      CREATE TABLE IF NOT EXISTS screening_batches (
        id TEXT PRIMARY KEY, source TEXT NOT NULL DEFAULT 'automatic',
        started_at TEXT NOT NULL, completed_at TEXT NOT NULL,
        researched INTEGER NOT NULL DEFAULT 0, scanned INTEGER NOT NULL DEFAULT 0,
        qualified INTEGER NOT NULL DEFAULT 0, excluded INTEGER NOT NULL DEFAULT 0,
        pending INTEGER NOT NULL DEFAULT 0, enriched INTEGER NOT NULL DEFAULT 0,
        company_mismatch INTEGER NOT NULL DEFAULT 0, contact_not_found INTEGER NOT NULL DEFAULT 0,
        failed INTEGER NOT NULL DEFAULT 0, queued_companies INTEGER NOT NULL DEFAULT 0,
        queued_emails INTEGER NOT NULL DEFAULT 0, contacts_found INTEGER NOT NULL DEFAULT 0,
        contacts_created INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS screening_batches_completed_idx ON screening_batches(completed_at);
    `);
    try {
      this.db.exec("ALTER TABLE marketing_jobs ADD COLUMN feishu_record_id TEXT NOT NULL DEFAULT ''");
    } catch (error) {
      if (!String(error.message).toLowerCase().includes('duplicate column')) throw error;
    }
    const migrations = [
      "ALTER TABLE enrichment_runs ADD COLUMN research_source TEXT NOT NULL DEFAULT 'new'",
      "ALTER TABLE marketing_jobs ADD COLUMN research_source TEXT NOT NULL DEFAULT 'new'",
      "ALTER TABLE enrichment_runs ADD COLUMN feishu_record_id TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE enrichment_runs ADD COLUMN feishu_sync_status TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE enrichment_runs ADD COLUMN feishu_sync_error TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE marketing_exclusions ADD COLUMN resolved_at TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE marketing_exclusions ADD COLUMN resolution TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE marketing_jobs ADD COLUMN account_id TEXT NOT NULL DEFAULT 'legacy'",
      // B4 主题 A/B：记录每封邮件所属的标题变体，用于分组统计打开率。
      "ALTER TABLE marketing_jobs ADD COLUMN subject_variant TEXT NOT NULL DEFAULT ''",
      // A2/A4 第 1 层：行业与类型的归并结果（纯记账，不参与邮件生成）。
      "ALTER TABLE marketing_jobs ADD COLUMN industry_key TEXT NOT NULL DEFAULT ''",
      "ALTER TABLE marketing_jobs ADD COLUMN customer_type TEXT NOT NULL DEFAULT ''",
    ];
    for (const statement of migrations) {
      try { this.db.exec(statement); }
      catch (error) {
        if (!String(error.message).toLowerCase().includes('duplicate column')) throw error;
      }
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS marketing_jobs_account_message_idx ON marketing_jobs(account_id, message_id)');
    this.backfillTodayScreeningBatch();
  }

  backfillTodayScreeningBatch(now = new Date()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const startAt = start.toISOString();
    const existing = this.db.prepare(
      'SELECT 1 FROM screening_batches WHERE completed_at >= ? LIMIT 1',
    ).get(startAt);
    if (existing) return null;

    const runs = this.db.prepare(
      'SELECT * FROM enrichment_runs WHERE created_at >= ? ORDER BY created_at ASC',
    ).all(startAt);
    if (!runs.length) return null;

    const latestByCustomer = new Map();
    for (const run of runs) latestByCustomer.set(run.customer_id, run);
    const latestRuns = [...latestByCustomer.values()];
    const queuedRows = this.db.prepare(`
      SELECT customer_id, COUNT(*) AS emails FROM marketing_jobs
      WHERE created_at >= ? AND status IN ('queued', 'retry', 'processing', 'sent')
      GROUP BY customer_id
    `).all(startAt);
    const queuedCustomers = new Set(queuedRows.map((row) => row.customer_id));
    const precisePending = new Set(this.db.prepare(`
      SELECT DISTINCT customer_id FROM marketing_exclusions
      WHERE created_at >= ? AND reason LIKE '未排除：客户业务精准%'
    `).all(startAt).map((row) => row.customer_id));
    const excludedCustomers = new Set(this.db.prepare(`
      SELECT DISTINCT customer_id FROM marketing_exclusions
      WHERE created_at >= ? AND reason_code = ?
    `).all(startAt, EXPLICIT_EXCLUSION_CODE).map((row) => row.customer_id));
    const qualifiedCustomers = new Set([...queuedCustomers, ...precisePending]);
    let contactsFound = 0;
    let contactsCreated = 0;
    for (const run of latestRuns) {
      const details = parseJson(run.details_json, {});
      const changes = parseJson(run.changes_json, []);
      contactsFound += Number(details.contactCount || 0);
      contactsCreated += changes.filter((change) => (
        change?.entity === 'contact' && change?.field === 'create'
      )).length;
    }
    const pending = latestRuns.filter((run) => (
      !qualifiedCustomers.has(run.customer_id) && !excludedCustomers.has(run.customer_id)
    )).length;
    return this.recordScreeningBatch({
      source: 'today_backfill',
      startedAt: runs[0].created_at,
      completedAt: runs.at(-1).created_at,
      researched: latestRuns.length,
      scanned: latestRuns.length,
      qualified: [...qualifiedCustomers].filter((id) => latestByCustomer.has(id)).length,
      excluded: [...excludedCustomers].filter((id) => latestByCustomer.has(id)).length,
      pending,
      enriched: latestRuns.filter((run) => run.status === 'enriched').length,
      companyMismatch: latestRuns.filter((run) => run.status === 'company_mismatch').length,
      contactNotFound: latestRuns.filter((run) => run.status === 'contact_not_found').length,
      failed: latestRuns.filter((run) => run.status === 'failed').length,
      queuedCompanies: queuedCustomers.size,
      queuedEmails: queuedRows.reduce((sum, row) => sum + Number(row.emails || 0), 0),
      contactsFound,
      contactsCreated,
    });
  }

  recordScreeningBatch(input = {}) {
    if (Number(input.researched || 0) < 1) return null;
    const id = crypto.randomUUID();
    const completedAt = clean(input.completedAt) || new Date().toISOString();
    const startedAt = clean(input.startedAt) || completedAt;
    this.db.prepare(`
      INSERT INTO screening_batches (
        id, source, started_at, completed_at, researched, scanned, qualified, excluded,
        pending, enriched, company_mismatch, contact_not_found, failed, queued_companies,
        queued_emails, contacts_found, contacts_created
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, clean(input.source) || 'automatic', startedAt, completedAt,
      Number(input.researched) || 0, Number(input.scanned) || 0,
      Number(input.qualified) || 0, Number(input.excluded) || 0,
      Number(input.pending) || 0, Number(input.enriched) || 0,
      Number(input.companyMismatch) || 0, Number(input.contactNotFound) || 0,
      Number(input.failed) || 0, Number(input.queuedCompanies) || 0,
      Number(input.queuedEmails) || 0, Number(input.contactsFound) || 0,
      Number(input.contactsCreated) || 0,
    );
    return mapScreeningBatch(this.db.prepare('SELECT * FROM screening_batches WHERE id = ?').get(id));
  }

  getScreeningDashboard({ limit = 20, now = new Date() } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const batches = this.db.prepare(
      'SELECT * FROM screening_batches ORDER BY completed_at DESC LIMIT ?',
    ).all(safeLimit).map(mapScreeningBatch);
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const todayRows = this.db.prepare(
      'SELECT * FROM screening_batches WHERE completed_at >= ? ORDER BY completed_at ASC',
    ).all(start.toISOString()).map(mapScreeningBatch);
    const fields = [
      'researched', 'scanned', 'qualified', 'excluded', 'pending', 'enriched',
      'companyMismatch', 'contactNotFound', 'failed', 'queuedCompanies',
      'queuedEmails', 'contactsFound', 'contactsCreated',
    ];
    const today = Object.fromEntries(fields.map((field) => [
      field,
      todayRows.reduce((sum, batch) => sum + Number(batch[field] || 0), 0),
    ]));
    return { today: { id: 'today', source: 'today', ...today }, batches };
  }

  suppress(recipient, reason, source = 'system') {
    const normalized = email(recipient);
    if (!normalized) return;
    this.db.prepare(`
      INSERT INTO marketing_suppressions(email, reason, source, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(email) DO NOTHING
    `).run(normalized, clean(reason) || 'stopped', clean(source), new Date().toISOString());
    this.db.prepare(`
      UPDATE marketing_jobs SET status = 'cancelled', failure_reason = ?, updated_at = ?
      WHERE email = ? AND status IN ('queued', 'retry')
    `).run(`Suppressed: ${clean(reason) || 'stopped'}`, new Date().toISOString(), normalized);
  }

  isSuppressed(recipient) {
    return Boolean(this.db.prepare('SELECT 1 FROM marketing_suppressions WHERE email = ?').get(email(recipient)));
  }

  /**
   * P02：同一公司域名下的其他联系人一并停止。
   * 公共邮箱域名（gmail/yahoo/...）不参与，否则一个 gmail 退订会误杀所有 gmail 收件人。
   */
  suppressDomainPeers(recipient, reason, source = 'system') {
    const normalized = email(recipient);
    const domain = normalized.includes('@') ? normalized.slice(normalized.lastIndexOf('@') + 1) : '';
    if (!normalized || !domain || isPublicMailDomain(domain)) return { suppressed: 0, emails: [] };
    const rows = this.db.prepare(`
      SELECT DISTINCT LOWER(email) AS email FROM marketing_jobs
      WHERE LOWER(email) LIKE ? AND LOWER(email) <> ?
    `).all(`%@${domain}`, normalized);
    const emails = rows.map((row) => clean(row.email)).filter(Boolean);
    for (const peer of emails) this.suppress(peer, reason, source);
    return { suppressed: emails.length, emails };
  }

  /**
   * P02：撤销退订（仅限"误点了"的 72 小时自助恢复）。
   * 已取消的历史任务不会复活，只解除后续营销的禁令。
   */
  unsuppress(recipient, { reason = '', maxAgeMs = 0 } = {}) {
    const normalized = email(recipient);
    if (!normalized) return false;
    const row = this.db.prepare('SELECT reason, created_at FROM marketing_suppressions WHERE email = ?').get(normalized);
    if (!row) return false;
    if (reason && row.reason !== reason) return false;
    if (maxAgeMs > 0 && Date.now() - Date.parse(row.created_at) > maxAgeMs) return false;
    this.db.prepare('DELETE FROM marketing_suppressions WHERE email = ?').run(normalized);
    return true;
  }

  canContact({ customerId, recipient, cooldownDays = 7, companyEmailLimit = 5 }) {
    const normalized = email(recipient);
    if (!normalized || this.isSuppressed(normalized)) return false;
    const cutoff = new Date(Date.now() - Number(cooldownDays) * 86_400_000).toISOString();
    const placeholders = ACTIVE_STATUSES.map(() => '?').join(',');
    const recentEmail = this.db.prepare(`
      SELECT 1 FROM marketing_jobs
      WHERE email = ? AND status IN (${placeholders}) AND created_at >= ? LIMIT 1
    `).get(normalized, ...ACTIVE_STATUSES, cutoff);
    if (recentEmail) return false;
    const safeCompanyEmailLimit = Math.min(Math.max(Number(companyEmailLimit) || 5, 1), 5);
    const emailPlaceholders = EMAIL_STATUSES.map(() => '?').join(',');
    const companyEmails = this.db.prepare(`
      SELECT COUNT(*) AS count FROM marketing_jobs
      WHERE customer_id = ? AND status IN (${emailPlaceholders})
    `).get(clean(customerId), ...EMAIL_STATUSES);
    return Number(companyEmails.count || 0) < safeCompanyEmailLimit;
  }

  hasRecentCustomerJob(customerId, cooldownDays = 7) {
    const cutoff = new Date(Date.now() - Number(cooldownDays) * 86_400_000).toISOString();
    const placeholders = ACTIVE_STATUSES.map(() => '?').join(',');
    return Boolean(this.db.prepare(`
      SELECT 1 FROM marketing_jobs WHERE customer_id = ? AND status IN (${placeholders})
      AND created_at >= ? LIMIT 1
    `).get(clean(customerId), ...ACTIVE_STATUSES, cutoff));
  }

  hasRecentCustomerActivity(customerId, cooldownDays = 7) {
    const normalizedCustomerId = clean(customerId);
    if (!normalizedCustomerId) return false;
    const cutoff = new Date(Date.now() - Number(cooldownDays) * 86_400_000).toISOString();
    const hasCompletionQueue = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='completion_queue'").get();
    if (hasCompletionQueue && this.db.prepare("SELECT 1 FROM completion_queue WHERE customer_id=? AND status IN ('waiting','processing','not_found')").get(normalizedCustomerId)) return true;
    const job = this.db.prepare(`
      SELECT 1 FROM marketing_jobs
      WHERE customer_id = ? AND created_at >= ? LIMIT 1
    `).get(normalizedCustomerId, cutoff);
    if (job) return true;
    return Boolean(this.db.prepare(`
      SELECT 1 FROM enrichment_runs
      WHERE customer_id = ? AND created_at >= ? LIMIT 1
    `).get(normalizedCustomerId, cutoff));
  }

  getDailyMarketingStats(now = new Date()) {
    const start = new Date(businessDayStart(now));
    // AI 获客影子客户（ai:{leadId}）不占孚盟候选/公司日额（2026-10-30 拍板：独立配额 150/日在转接入口计）；
    // 发信总额（emailsAllocated/emailsSent）是全局安全上限，AI 线索照样计入，不动。
    const researched = this.db.prepare(`
      SELECT COUNT(*) AS count FROM (
        SELECT customer_id FROM enrichment_runs WHERE created_at >= ? AND research_source <> 'completion' AND customer_id NOT LIKE 'ai:%'
        UNION
        SELECT customer_id FROM marketing_jobs WHERE created_at >= ? AND research_source <> 'completion' AND campaign <> 'pilot_internal_test' AND customer_id NOT LIKE 'ai:%'
      )
    `).get(start.toISOString(), start.toISOString());
    const researchedTotal = this.db.prepare(
      "SELECT COUNT(DISTINCT customer_id) AS count FROM enrichment_runs WHERE status <> 'failed'",
    ).get();
    const marketedTotal = this.db.prepare(
      "SELECT COUNT(DISTINCT customer_id) AS count FROM marketing_jobs WHERE status = 'sent' AND campaign <> 'pilot_internal_test'",
    ).get();
    const apolloAudit = this.db.prepare(`
      SELECT COUNT(*) AS total,
        SUM(CASE
          WHEN feishu_sync_status = 'synced' AND feishu_record_id <> '' THEN 1
          ELSE 0
        END) AS synced
      FROM enrichment_runs WHERE created_at >= ?
    `).get(start.toISOString());
    const marketed = this.db.prepare(`
      SELECT COUNT(*) AS count FROM (
        SELECT customer_id FROM marketing_jobs
        WHERE created_at >= ? AND status IN ('queued', 'retry', 'processing', 'sent')
          AND campaign <> 'pilot_internal_test' AND customer_id NOT LIKE 'ai:%'
        GROUP BY customer_id
      )
    `).get(start.toISOString());
    const emailsAllocated = this.db.prepare(`
      SELECT COUNT(*) AS count FROM marketing_jobs
      WHERE created_at >= ? AND status IN ('queued', 'retry', 'processing', 'sent')
        AND campaign <> 'pilot_internal_test'
    `).get(start.toISOString());
    const emailsSent = this.db.prepare(`
      SELECT COUNT(*) AS count FROM marketing_jobs
      WHERE sent_at >= ? AND status = 'sent' AND campaign <> 'pilot_internal_test'
    `).get(start.toISOString());
    const excluded = this.db.prepare(`
      SELECT COUNT(DISTINCT customer_id) AS companies, COUNT(*) AS records
      FROM marketing_exclusions
      WHERE created_at >= ? AND resolved_at = '' AND reason_code = ?
    `).get(start.toISOString(), EXPLICIT_EXCLUSION_CODE);
    const pending = this.db.prepare(`
      SELECT COUNT(DISTINCT customer_id) AS companies, COUNT(*) AS records
      FROM marketing_exclusions
      WHERE created_at >= ? AND resolved_at = '' AND reason_code <> ?
    `).get(start.toISOString(), EXPLICIT_EXCLUSION_CODE);
    return {
      companiesPreparedToday: Number(researched.count || 0),
      companiesResearchedTotal: Number(researchedTotal.count || 0),
      companiesMarketedTotal: Number(marketedTotal.count || 0),
      apolloResearchToday: Number(apolloAudit.total || 0),
      feishuResearchRecordedToday: Number(apolloAudit.synced || 0),
      companiesMarketedToday: Number(marketed.count || 0),
      emailsAllocatedToday: Number(emailsAllocated.count || 0),
      emailsSentToday: Number(emailsSent.count || 0),
      excludedCompaniesToday: Number(excluded.companies || 0),
      excludedToday: Number(excluded.records || 0),
      pendingCompaniesToday: Number(pending.companies || 0),
      pendingToday: Number(pending.records || 0),
    };
  }

  getSentSummary({ from = '', to = '', campaign = '' } = {}) {
    const filters = ["status = 'sent'", "sent_at <> ''"];
    const values = [];
    const selectedCampaign = clean(campaign);
    if (selectedCampaign && selectedCampaign !== 'all') {
      filters.push('campaign = ?');
      values.push(selectedCampaign);
    }
    if (clean(from)) {
      filters.push('sent_at >= ?');
      values.push(clean(from));
    }
    if (clean(to)) {
      filters.push('sent_at < ?');
      values.push(clean(to));
    }
    const row = this.db.prepare(`
      SELECT COUNT(*) AS emails, COUNT(DISTINCT customer_id) AS companies,
        MIN(sent_at) AS first_sent_at, MAX(sent_at) AS last_sent_at
      FROM marketing_jobs WHERE ${filters.join(' AND ')}
    `).get(...values);
    return {
      emails: Number(row.emails || 0),
      companies: Number(row.companies || 0),
      firstSentAt: row.first_sent_at || '',
      lastSentAt: row.last_sent_at || '',
    };
  }

  recordExclusion({
    customerId,
    companyName,
    country = '',
    contactEmail = '',
    reasonCode,
    reason,
    details = {},
    createdAt = new Date().toISOString(),
  }) {
    const normalizedCreatedAt = new Date(createdAt).toISOString();
    const date = normalizedCreatedAt.slice(0, 10);
    const dedupeKey = crypto.createHash('sha256')
      .update([date, clean(customerId), clean(contactEmail).toLowerCase(), clean(reasonCode)].join('|'))
      .digest('hex');
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO marketing_exclusions (
        id, dedupe_key, customer_id, company_name, country, contact_email,
        reason_code, reason, details_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(dedupe_key) DO UPDATE SET
        company_name = excluded.company_name,
        country = excluded.country,
        reason = excluded.reason,
        details_json = excluded.details_json,
        resolved_at = '',
        resolution = ''
    `).run(
      id, dedupeKey, clean(customerId), clean(companyName), clean(country), email(contactEmail),
      clean(reasonCode), clean(reason), JSON.stringify(details || {}), normalizedCreatedAt,
    );
    return { id, createdAt: normalizedCreatedAt, dedupeKey };
  }

  getCustomerJobSummary(customerId) {
    const row = this.db.prepare(`
      SELECT
        COUNT(*) AS total,
        SUM(CASE WHEN status IN ('queued', 'retry', 'processing', 'sent') THEN 1 ELSE 0 END) AS active,
        SUM(CASE WHEN status = 'sent' THEN 1 ELSE 0 END) AS sent
      FROM marketing_jobs WHERE customer_id = ?
    `).get(clean(customerId));
    return {
      total: Number(row.total || 0),
      active: Number(row.active || 0),
      sent: Number(row.sent || 0),
    };
  }

  resolveCompanyExclusions(customerId, resolution = '公司重新核验为精准客户') {
    const resolvedAt = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE marketing_exclusions SET resolved_at = ?, resolution = ?
      WHERE customer_id = ? AND resolved_at = ''
    `).run(resolvedAt, clean(resolution), clean(customerId));
    return { resolved: Number(result.changes || 0), resolvedAt };
  }

  enqueue(input) {
    const now = new Date().toISOString();
    const campaign = clean(input.campaign) || 'initial_outreach_v1';
    const normalizedEmail = email(input.email);
    const dedupeKey = crypto.createHash('sha256')
      .update([campaign, clean(input.customerId), normalizedEmail].join('|')).digest('hex');
    const existing = this.db.prepare('SELECT * FROM marketing_jobs WHERE dedupe_key = ?').get(dedupeKey);
    if (existing) return { created: false, job: mapJob(existing) };
    const id = crypto.randomUUID();
    this.db.prepare(`
      INSERT INTO marketing_jobs (
        id, campaign, dedupe_key, customer_id, contact_id, company_name, contact_name, email,
        country, time_zone, subject, html_content, text_content, status, score, scheduled_at,
        max_attempts, apollo_json, draft_json, writeback_json, feishu_record_id, created_at, updated_at,
        research_source, subject_variant, industry_key, customer_type
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, campaign, dedupeKey, clean(input.customerId), clean(input.contactId), clean(input.companyName),
      clean(input.contactName), normalizedEmail, clean(input.country), clean(input.timeZone) || 'UTC',
      clean(input.subject), clean(input.htmlContent), clean(input.textContent), clean(input.status) || 'queued',
      Number(input.score) || 0, clean(input.scheduledAt) || now, Number(input.maxAttempts) || 3,
      JSON.stringify(input.apollo || {}), JSON.stringify(input.draft || {}),
      JSON.stringify(input.writeback || {}), clean(input.feishuRecordId), now, now,
      input.researchSource === 'completion' ? 'completion' : 'new', clean(input.subjectVariant),
      clean(input.industryKey), clean(input.customerType),
    );
    this.addEvent(id, 'queued', `Scheduled for ${clean(input.scheduledAt) || now}`);
    return { created: true, job: this.getJob(id) };
  }

  getJob(id) {
    const row = this.db.prepare('SELECT * FROM marketing_jobs WHERE id = ?').get(clean(id));
    return row ? mapJob(row) : null;
  }

  approveControlledJob(id, { startAt, allowedRecipients = [], now = new Date() } = {}) {
    const job = this.getJob(id);
    if (!job || job.status !== 'queued' || job.attempts !== 0 ||
      job.campaign !== 'initial_outreach_v1' ||
      !job.customerId || !job.contactId || !job.email || !job.subject || !job.htmlContent ||
      !Number.isFinite(Date.parse(startAt)) || Date.parse(job.createdAt) < Date.parse(startAt) ||
      this.isSuppressed(job.email) || !allowedRecipients.includes(job.email)) return null;
    const approvedAt = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE marketing_jobs SET max_attempts = 1 WHERE id = ? AND status = ?').run(job.id, 'queued');
      this.db.prepare(`
        INSERT INTO marketing_job_approvals (job_id, content_hash, approved_at)
        VALUES (?, ?, ?) ON CONFLICT(job_id) DO UPDATE SET
          content_hash = excluded.content_hash, approved_at = excluded.approved_at
      `).run(job.id, approvalHash(job), approvedAt);
      this.addEvent(job.id, 'controlled_approved', 'Approved in Marketing console');
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { job: this.getJob(job.id), approvedAt };
  }

  isControlledApproved(job, startAt) {
    if (!job || job.status !== 'queued' || job.attempts !== 0 || job.maxAttempts !== 1 ||
      job.campaign !== 'initial_outreach_v1' ||
      !Number.isFinite(Date.parse(startAt)) || Date.parse(job.createdAt) < Date.parse(startAt)) return false;
    const approval = this.db.prepare(
      'SELECT content_hash FROM marketing_job_approvals WHERE job_id = ?',
    ).get(job.id);
    return Boolean(approval && approval.content_hash === approvalHash(job));
  }

  findJobByMessageId(messageId, accountId = 'legacy') {
    const normalizedMessageId = clean(messageId);
    if (!normalizedMessageId) return null;
    const row = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE message_id = ? AND account_id = ?
      ORDER BY sent_at DESC LIMIT 1
    `).get(normalizedMessageId, clean(accountId));
    return row ? mapJob(row) : null;
  }

  findSentJobForInbound({ messageIds = [], senderEmail = '' } = {}) {
    const references = [...new Set(messageIds.map(clean).filter(Boolean))];
    const normalizedEmail = email(senderEmail);
    if (references.length) {
      const placeholders = references.map(() => '?').join(',');
      const rows = this.db.prepare(`
        SELECT * FROM marketing_jobs
        WHERE message_id IN (${placeholders}) AND status = 'sent'
        ORDER BY sent_at DESC
      `).all(...references);
      if (rows.length === 1) return { job: mapJob(rows[0]), method: 'reply_header' };
      const matchingSender = rows.filter((row) => row.email === normalizedEmail);
      if (matchingSender.length === 1) return { job: mapJob(matchingSender[0]), method: 'reply_header' };
      if (rows.length > 1) return null;
    }
    if (!normalizedEmail) return null;
    const row = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE email = ? AND status = 'sent'
      ORDER BY sent_at DESC LIMIT 1
    `).get(normalizedEmail);
    return row ? { job: mapJob(row), method: 'sender_email' } : null;
  }

  findLatestJob({ customerId, recipient }) {
    const normalizedEmail = email(recipient);
    const row = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE customer_id = ? AND email = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(clean(customerId), normalizedEmail);
    return row ? mapJob(row) : null;
  }

  findCampaignJob({ campaign, customerId, recipient }) {
    const normalizedEmail = email(recipient);
    const row = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE campaign = ? AND customer_id = ? AND email = ?
      ORDER BY created_at DESC LIMIT 1
    `).get(clean(campaign), clean(customerId), normalizedEmail);
    return row ? mapJob(row) : null;
  }

  /** 按活动列出某状态的任务（第三轮跟进从二轮已发名单派生）。 */
  listCampaignJobs(campaign, { status = 'sent', limit = 2000 } = {}) {
    const rows = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE campaign = ? AND status = ?
      ORDER BY COALESCE(sent_at, scheduled_at, created_at) ASC LIMIT ?
    `).all(clean(campaign), clean(status), Math.min(Math.max(Number(limit) || 2000, 1), 5000));
    return rows.map(mapJob);
  }

  getCampaignSummary(campaign) {
    const byStatus = Object.fromEntries(this.db.prepare(`
      SELECT status, COUNT(*) AS count FROM marketing_jobs
      WHERE campaign = ? GROUP BY status
    `).all(clean(campaign)).map((row) => [row.status, Number(row.count)]));
    return {
      total: Object.values(byStatus).reduce((sum, count) => sum + count, 0),
      queued: (byStatus.queued || 0) + (byStatus.retry || 0) + (byStatus.processing || 0),
      sent: byStatus.sent || 0,
      failed: (byStatus.failed || 0) + (byStatus.cancelled || 0) + (byStatus.needs_attention || 0),
      byStatus,
    };
  }

  attachFeishuRecord(id, { recordId, subject, htmlContent, textContent, scheduledAt, status = 'queued' } = {}) {
    const now = new Date().toISOString();
    this.db.prepare(`
      UPDATE marketing_jobs SET feishu_record_id = ?, subject = ?, html_content = ?, text_content = ?,
        status = ?, scheduled_at = ?, failure_reason = '', updated_at = ?
      WHERE id = ?
    `).run(
      clean(recordId), clean(subject), clean(htmlContent), clean(textContent), clean(status) || 'queued',
      clean(scheduledAt) || now, now, clean(id),
    );
    this.addEvent(id, 'feishu_record_attached', clean(recordId));
    return this.getJob(id);
  }

  updateQueuedContent(id, { subject, htmlContent, textContent, draft } = {}) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE marketing_jobs SET subject = ?, html_content = ?, text_content = ?, draft_json = ?, updated_at = ?
      WHERE id = ? AND status IN ('queued', 'retry')
    `).run(
      clean(subject), clean(htmlContent), clean(textContent), JSON.stringify(draft || {}), now, clean(id),
    );
    if (Number(result.changes) > 0) this.addEvent(id, 'content_refreshed', 'Queued email rebuilt from current pricing');
    return Number(result.changes) > 0 ? this.getJob(id) : null;
  }

  relinkCompanyFeishuRecord(customerId, recordId) {
    const id = clean(customerId);
    const target = clean(recordId);
    if (!id || !target) return { jobs: 0, enrichments: 0 };
    const jobs = this.db.prepare(`
      UPDATE marketing_jobs SET feishu_record_id = ?, updated_at = ? WHERE customer_id = ?
    `).run(target, new Date().toISOString(), id);
    const enrichments = this.db.prepare(`
      UPDATE enrichment_runs SET feishu_record_id = ?, feishu_sync_status = 'synced', feishu_sync_error = ''
      WHERE customer_id = ?
    `).run(target, id);
    return { jobs: Number(jobs.changes || 0), enrichments: Number(enrichments.changes || 0) };
  }

  // 措施四：每日 reveal 预算台账（people/match 1 人 = 1 分）。到量当天切免费兜底，业务日切换自动恢复。
  getRevealSpendToday(now = new Date()) {
    const day = new Date(businessDayStart(now)).toISOString();
    const row = this.db.prepare('SELECT reveals FROM reveal_budget_ledger WHERE day = ?').get(day);
    return Number(row?.reveals || 0);
  }

  addRevealSpend(count = 1, now = new Date()) {
    const safe = Math.max(Number(count) || 0, 0);
    if (!safe) return this.getRevealSpendToday(now);
    const day = new Date(businessDayStart(now)).toISOString();
    this.db.prepare(`
      INSERT INTO reveal_budget_ledger(day, reveals) VALUES (?, ?)
      ON CONFLICT(day) DO UPDATE SET reveals = reveals + excluded.reveals
    `).run(day, safe);
    return this.getRevealSpendToday(now);
  }

  // 批量审核（2026-10-27 拍板 A 方案）：只操作 needs_attention 状态任务。
  // release → queued（进排期，其后仍有日限额/出箱守卫把关）；discard → cancelled（数据保留可查）。
  batchReviewJobs(ids, action, { note = '' } = {}) {
    const safeIds = [...new Set((ids || []).map(clean).filter(Boolean))];
    if (!safeIds.length) return { updated: 0 };
    const placeholders = safeIds.map(() => '?').join(', ');
    const now = new Date().toISOString();
    if (action === 'discard') {
      const result = this.db.prepare(`
        UPDATE marketing_jobs SET status = 'cancelled', failure_reason = ?, updated_at = ?
        WHERE id IN (${placeholders}) AND status = 'needs_attention'
      `).run(clean(note) || '人工批量放弃', now, ...safeIds);
      for (const id of safeIds) this.addEvent(id, 'review_discarded', clean(note) || '人工批量放弃');
      return { updated: Number(result.changes || 0) };
    }
    if (action === 'release') {
      const result = this.db.prepare(`
        UPDATE marketing_jobs SET status = 'queued', failure_reason = '', updated_at = ?
        WHERE id IN (${placeholders}) AND status = 'needs_attention'
      `).run(now, ...safeIds);
      for (const id of safeIds) this.addEvent(id, 'review_released', clean(note) || '人工批量放行');
      return { updated: Number(result.changes || 0) };
    }
    return { updated: 0, error: 'invalid_action' };
  }

  /**
   * 人工重发（2026-11-03）：只把"发送失败"的任务重置为待发送，attempts 归零立即可进入下一批。
   * 供发送队列 failed 状态的"重发"操作使用，不影响其他状态。
   */
  requeueFailedJobs(ids = []) {
    const safeIds = [...new Set((ids || []).map(clean).filter(Boolean))];
    if (!safeIds.length) return { updated: 0 };
    const placeholders = safeIds.map(() => '?').join(', ');
    const now = new Date().toISOString();
    // 先取真正处于 failed 的任务，避免给不存在的 id 写事件（marketing_events.job_id 有外键）。
    const targets = this.db.prepare(`
      SELECT id FROM marketing_jobs WHERE id IN (${placeholders}) AND status = 'failed'
    `).all(...safeIds);
    const result = this.db.prepare(`
      UPDATE marketing_jobs SET status = 'queued', failure_reason = '', attempts = 0,
        scheduled_at = ?, updated_at = ?
      WHERE id IN (${placeholders}) AND status = 'failed'
    `).run(now, now, ...safeIds);
    for (const row of targets) this.addEvent(row.id, 'manual_resend', '人工重发');
    return { updated: Number(result.changes || 0) };
  }

  // 飞书审计补写队列（2026-11-03 方案 B）：建档/回写失败、运行记录标 archive_pending 的背调运行。
  listPendingFeishuArchives({ limit = 20 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 200);
    return this.db.prepare(`
      SELECT * FROM enrichment_runs
      WHERE feishu_sync_status = 'archive_pending'
      ORDER BY created_at ASC LIMIT ?
    `).all(safeLimit).map((row) => ({
      id: row.id,
      customerId: row.customer_id,
      companyName: row.company_name,
      status: row.status,
      confidence: Number(row.confidence),
      contactEmail: row.contact_email,
      contactName: row.contact_name,
      apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id,
      changes: parseJson(row.changes_json, []),
      details: parseJson(row.details_json, {}),
      error: row.error,
      createdAt: row.created_at,
      feishuRecordId: row.feishu_record_id || '',
      feishuSyncStatus: row.feishu_sync_status || '',
      feishuSyncError: row.feishu_sync_error || '',
    }));
  }

  // 待人工审核列表（2026-10-28 方案 C）：只读列出 needs_attention 任务，供控制台"人工审核"独立页展示。
  // 拦截原因只做展示层推断（疑似…），不改写入链路；failure_reason 有人工备注时优先展示备注。
  listReviewJobs({ limit = 500 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
    const total = Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM marketing_jobs WHERE status = 'needs_attention'",
    ).get().count || 0);
    const rows = this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE status = 'needs_attention'
      ORDER BY created_at DESC, rowid DESC
      LIMIT ?
    `).all(safeLimit);
    return {
      total,
      items: rows.map((row) => ({ ...mapPublicJob(row), reviewReason: reviewReasonFor(row) })),
    };
  }

  // 人工改邮箱（单条）：换地址 + 重建退订链接 HTML（改邮箱必须重建退订 token，否则退订失效）。
  // 保持 needs_attention 不动，人工改完再批量放行。
  updateJobEmailForReview(id, newEmail, { htmlContent, textContent } = {}) {
    const now = new Date().toISOString();
    const result = this.db.prepare(`
      UPDATE marketing_jobs SET email = ?, html_content = ?, text_content = ?, updated_at = ?
      WHERE id = ? AND status = 'needs_attention'
    `).run(email(newEmail), clean(htmlContent), clean(textContent), now, clean(id));
    if (Number(result.changes) > 0) this.addEvent(id, 'review_email_updated', `邮箱人工修正为 ${email(newEmail)}，退订链接已重建`);
    return Number(result.changes) > 0 ? this.getJob(id) : null;
  }

  addEvent(jobId, event, detail = '') {
    this.db.prepare('INSERT INTO marketing_events(job_id, event, detail, created_at) VALUES (?, ?, ?, ?)')
      .run(clean(jobId), clean(event), clean(detail), new Date().toISOString());
  }

  reserveDue({ limit = 10, dailyLimit = 10, now = new Date(), isEligible = () => true,
    controlledStartAt = '', formalStartAt = '', domainCooldownMs = 0, sourceLimits = null } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const dispatchesToday = this.getDispatchCountToday(now);
      const available = Math.max(Math.min(safeLimit, Number(dailyLimit) - dispatchesToday), 0);
      if (!available) {
        this.db.exec('COMMIT');
        return [];
      }
      const candidates = this.db.prepare(`
        SELECT j.* FROM marketing_jobs j
        LEFT JOIN marketing_suppressions s ON s.email = j.email
        WHERE j.status IN ('queued', 'retry') AND j.scheduled_at <= ? AND s.email IS NULL
        ORDER BY
          CASE WHEN j.campaign = 'second_touch_v1' THEN 0 ELSE 1 END ASC,
          j.scheduled_at ASC,
          j.created_at ASC
        LIMIT 10000
      `).all(now.toISOString());
      // P03：同一域名在冷却窗口内只放行一封。这是发送侧的硬闸门，
      // 比排期更可靠 —— 排期算得再好，也可能被人工改、被 defer 后重新聚到一起。
      const cooldown = Number(domainCooldownMs) || 0;
      const domainGateEnabled = cooldown > 0;
      const blockedDomains = domainGateEnabled
        ? this.recentSentDomains(new Date(now.getTime() - cooldown).toISOString())
        : new Set();
      // 发送配额按源分账（2026-11-14 拍板 50:250）：customer_id 前缀 ai: 为 AI 获客，其余为孚盟。
      // sourceLimits = { fumeng, aiLead }，<=0 或缺省表示该源不限额；试点/受控发送传 null 不套配额。
      const limits = sourceLimits && typeof sourceLimits === 'object' ? sourceLimits : null;
      const sourceUsed = limits ? this.getDispatchCountBySourceToday(now) : null;
      const rows = [];
      for (const row of candidates) {
        if (rows.length >= available) break;
        const job = mapJob(row);
        const domain = splitEmailDomain(job.email);
        if (domainGateEnabled && domain && blockedDomains.has(domain)) continue;
        const passes = (!controlledStartAt || this.isControlledApproved(job, controlledStartAt)) &&
          (!formalStartAt || (Number.isFinite(Date.parse(job.createdAt)) &&
            Date.parse(job.createdAt) >= Date.parse(formalStartAt))) && isEligible(job);
        if (!passes) continue;
        if (limits) {
          const sourceKey = String(row.customer_id || '').startsWith('ai:') ? 'aiLead' : 'fumeng';
          const cap = Number(limits[sourceKey]) || 0;
          if (cap > 0 && Number(sourceUsed[sourceKey]) >= cap) continue;
          sourceUsed[sourceKey] = Number(sourceUsed[sourceKey]) + 1;
        }
        // 域名额度只记真正占位的行：被配额跳过的行不占域名冷却名额。
        if (domainGateEnabled && domain) blockedDomains.add(domain);
        rows.push(row);
      }
      const update = this.db.prepare(
        "UPDATE marketing_jobs SET status = 'processing', attempts = attempts + 1, updated_at = ? WHERE id = ?",
      );
      for (const row of rows) update.run(new Date().toISOString(), row.id);
      this.db.exec('COMMIT');
      return rows.map((row) => mapJob({ ...row, status: 'processing', attempts: Number(row.attempts) + 1 }));
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** P05：发信预热用 —— 最早一封成功发出的时间（用作爬坡起点）。 */
  firstSentAt() {
    const row = this.db.prepare(
      "SELECT MIN(sent_at) AS first_sent FROM marketing_jobs WHERE status = 'sent' AND sent_at <> ''",
    ).get();
    return clean(row?.first_sent);
  }

  getCircuitState() {
    const row = this.db.prepare('SELECT * FROM send_circuit_state WHERE id = ?').get('primary');
    if (!row) return null;
    let rates = {};
    try { rates = JSON.parse(row.detail_json || '{}'); } catch { rates = {}; }
    return {
      state: row.state,
      reason: row.reason,
      openedAt: row.opened_at,
      updatedAt: row.updated_at,
      ...rates,
    };
  }

  setCircuitState({ state = 'open', reason = '', hardBounceRate = 0, sample = 0, openedAt = '' } = {}) {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO send_circuit_state(id, state, reason, detail_json, opened_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        state = excluded.state, reason = excluded.reason, detail_json = excluded.detail_json,
        opened_at = CASE WHEN send_circuit_state.state = 'open' THEN send_circuit_state.opened_at ELSE excluded.opened_at END,
        updated_at = excluded.updated_at
    `).run(
      'primary', clean(state), clean(reason),
      JSON.stringify({ hardBounceRate, sample }), clean(openedAt) || now, now,
    );
    return this.getCircuitState();
  }

  clearCircuitState() {
    this.db.prepare("UPDATE send_circuit_state SET state = 'closed', reason = '', opened_at = '', updated_at = ? WHERE id = ?")
      .run(new Date().toISOString(), 'primary');
    return null;
  }

  /** P03：同公司串行排期用 —— 该公司当前还有几封在队列里等着发。 */
  countQueuedForCustomer(customerId) {
    const id = clean(customerId);
    if (!id) return 0;
    return Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM marketing_jobs WHERE customer_id = ? AND status IN ('queued', 'retry')",
    ).get(id).count || 0);
  }

  /** P03：最近发过邮件的域名集合（含 sent_at 之后的最近窗口）。 */
  recentSentDomains(sinceIso) {
    const rows = this.db.prepare(
      "SELECT DISTINCT LOWER(email) AS email FROM marketing_jobs WHERE status = 'sent' AND sent_at >= ?",
    ).all(clean(sinceIso));
    const domains = new Set();
    for (const row of rows) {
      const domain = splitEmailDomain(row.email);
      if (domain) domains.add(domain);
    }
    return domains;
  }

  getSentCountToday(now = new Date()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return Number(this.db.prepare(
      "SELECT COUNT(*) AS count FROM marketing_jobs WHERE status = 'sent' AND sent_at >= ?",
    ).get(start.toISOString()).count);
  }

  getDispatchCountToday(now = new Date()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    return Number(this.db.prepare(`
      SELECT COUNT(*) AS count FROM marketing_jobs
      WHERE (status = 'sent' AND sent_at >= ?)
         OR (status IN ('processing', 'failed', 'needs_attention') AND attempts > 0 AND updated_at >= ?)
    `).get(start.toISOString(), start.toISOString()).count);
  }

  /**
   * 发送配额按源分账（2026-11-14 拍板 50:250）：customer_id 前缀 ai: 为 AI 获客（影子客户），
   * 其余为孚盟。口径与 getDispatchCountToday 完全一致（含 processing/failed/已尝试的 needs_attention），
   * 只是按源拆开计数。
   */
  getDispatchCountBySourceToday(now = new Date()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const row = this.db.prepare(`
      SELECT
        SUM(CASE WHEN customer_id LIKE 'ai:%' THEN 1 ELSE 0 END) AS ai_lead,
        SUM(CASE WHEN customer_id NOT LIKE 'ai:%' THEN 1 ELSE 0 END) AS fumeng
      FROM marketing_jobs
      WHERE (status = 'sent' AND sent_at >= ?)
         OR (status IN ('processing', 'failed', 'needs_attention') AND attempts > 0 AND updated_at >= ?)
    `).get(start.toISOString(), start.toISOString());
    return { aiLead: Number(row?.ai_lead) || 0, fumeng: Number(row?.fumeng) || 0 };
  }

  /**
   * 可开发客户模块（2026-11-14 拍板）：按邮箱查公司/联系人档案 + 背调联系方式
   * （官网/电话/WhatsApp/LinkedIn）。公司信息取该邮箱最近一条任务，联系方式取该客户
   * 最近一条背调记录的 details_json（best-effort，缺就留空）。
   */
  describeRecipientDirectory(emails = []) {
    const keys = [...new Set((Array.isArray(emails) ? emails : []).map((value) => clean(value).toLowerCase()).filter(Boolean))];
    const directory = new Map();
    for (let start = 0; start < keys.length; start += 200) {
      const chunk = keys.slice(start, start + 200);
      const placeholders = chunk.map(() => '?').join(',');
      // industry_key 与公司名同口径：取该邮箱最近一条任务的行业归类结果（17 类英文 key）。
      const rows = this.db.prepare(`
        SELECT email, company_name, contact_name, country, customer_id, draft_json, industry_key, created_at
        FROM marketing_jobs
        WHERE LOWER(email) IN (${placeholders})
        ORDER BY created_at DESC
      `).all(...chunk);
      for (const row of rows) {
        const key = clean(row.email).toLowerCase();
        if (!key || directory.has(key)) continue;
        // draft.region 是 AI 获客线索的大区口径（Europe/Asia/...），供可开发客户回填大区列。
        let draftRegion = '';
        try {
          const draft = JSON.parse(row.draft_json || '{}');
          draftRegion = clean(draft.region || draft.draft?.region || '');
        } catch { /* 草稿不是合法 JSON 时留空 */ }
        directory.set(key, {
          email: row.email,
          companyName: clean(row.company_name),
          contactName: clean(row.contact_name),
          country: clean(row.country),
          customerId: clean(row.customer_id),
          industryKey: clean(row.industry_key),
          draftRegion,
          website: '', phone: '', whatsapp: '', linkedin: '',
          enriched: false,
        });
      }
    }
    const customerIds = [...new Set([...directory.values()].map((entry) => entry.customerId).filter(Boolean))];
    for (let start = 0; start < customerIds.length; start += 200) {
      const chunk = customerIds.slice(start, start + 200);
      const placeholders = chunk.map(() => '?').join(',');
      const runs = this.db.prepare(`
        SELECT customer_id, details_json FROM enrichment_runs
        WHERE customer_id IN (${placeholders})
        ORDER BY created_at DESC
      `).all(...chunk);
      for (const run of runs) {
        for (const entry of directory.values()) {
          if (entry.enriched || entry.customerId !== run.customer_id) continue;
          let details = {};
          try { details = JSON.parse(run.details_json || '{}'); } catch { details = {}; }
          Object.assign(entry, contactDirectoryFromDetails(details), { enriched: true });
        }
      }
    }
    // 第三段（2026-11-24）：AI 获客线索兜底。ai 线索走轻量背调（RESEARCH_AI_LEADS_ENABLED 默认 false），
    // 官网只写在 details 顶层 organization 下、电话未落库，而第二段只认 enrichment.* 嵌套层，
    // 导致可开发客户里 ai 获客官网/电话恒为空（实测 128 家 100% 空，但 ai_leads 里官网 128/128、电话 117/128）。
    // 回原始线索表按 customer_id 补齐，只填空值、不覆盖背调结果；孚盟客户不进入本段，一个字段都不受影响。
    // 注意：ai_leads 由 AiLeadStore 建表；若当前库还没有该表（例如仅 MarketingStore 初始化的场景），整段跳过。
    const aiLeadsReady = this.db.prepare(`
      SELECT 1 AS ok FROM sqlite_master WHERE type = 'table' AND name = 'ai_leads'
    `).get();
    const aiEntries = aiLeadsReady
      ? [...directory.values()].filter((entry) => String(entry.customerId || '').startsWith('ai:'))
      : [];
    for (let start = 0; start < aiEntries.length; start += 200) {
      const chunk = aiEntries.slice(start, start + 200);
      const placeholders = chunk.map(() => '?').join(',');
      const leads = this.db.prepare(`
        SELECT customer_id, website, domain, phone, linkedin FROM ai_leads
        WHERE customer_id IN (${placeholders})
      `).all(...chunk.map((entry) => entry.customerId));
      const byCustomerId = new Map(chunk.map((entry) => [String(entry.customerId), entry]));
      for (const lead of leads) {
        const entry = byCustomerId.get(String(lead.customer_id));
        if (!entry) continue;
        if (!entry.website) {
          const website = clean(lead.website);
          const domain = clean(lead.domain);
          entry.website = website || (domain ? `https://${domain}` : '');
        }
        if (!entry.phone) entry.phone = clean(lead.phone);
        if (!entry.linkedin) entry.linkedin = clean(lead.linkedin);
      }
    }
    return directory;
  }

  /**
   * B4：取出参与主题 A/B 统计的已发邮件。只取带变体标签且拿到 Brevo message_id 的，
   * message_id 是与 delivery_messages 关联的键。
   */
  getSentJobsForVariantReport({ since = '' } = {}) {
    const rows = this.db.prepare(`
      SELECT message_id, subject_variant, email, subject
      FROM marketing_jobs
      WHERE status = 'sent' AND subject_variant <> '' AND message_id <> ''
        ${since ? 'AND sent_at >= ?' : ''}
    `).all(...(since ? [since] : []));
    return rows.map((row) => ({
      messageId: row.message_id,
      subjectVariant: row.subject_variant,
      email: row.email,
      subject: row.subject,
    }));
  }

  getSentJobsForIndustryReport({ since = '' } = {}) {
    const rows = this.db.prepare(`
      SELECT message_id, industry_key, customer_type, email, company_name, subject
      FROM marketing_jobs
      WHERE status = 'sent' AND message_id <> ''
        ${since ? 'AND sent_at >= ?' : ''}
    `).all(...(since ? [since] : []));
    return rows.map((row) => ({
      messageId: row.message_id,
      industryKey: row.industry_key || '',
      customerType: row.customer_type || '',
      email: row.email,
      companyName: row.company_name,
      subject: row.subject,
    }));
  }

  /**
   * 回填历史数据的行业/类型标签。
   * 只补 industry_key 为空且有草稿的行，跑过一次后自然不再命中，故幂等可重复调用。
   */
  backfillIndustryKeys({ limit = 2000, classify } = {}) {
    if (typeof classify !== 'function') return { updated: 0, skipped: true };
    const rows = this.db.prepare(`
      SELECT id, draft_json FROM marketing_jobs
      WHERE industry_key = '' AND draft_json IS NOT NULL AND draft_json <> '' AND draft_json <> '{}'
      LIMIT ?
    `).all(Number(limit) || 2000);
    const statement = this.db.prepare('UPDATE marketing_jobs SET industry_key = ?, customer_type = ? WHERE id = ?');
    let updated = 0;
    for (const row of rows) {
      let draft = {};
      try { draft = JSON.parse(row.draft_json); } catch { draft = {}; }
      const result = classify(draft);
      if (!result?.key) continue;
      statement.run(result.key, clean(draft.customerType), row.id);
      updated += 1;
    }
    return { updated, skipped: false };
  }

  markSent(id, messageId, sentAt = new Date().toISOString(), accountId = 'legacy') {
    this.db.prepare(`
      UPDATE marketing_jobs SET status = 'sent', message_id = ?, account_id = ?, sent_at = ?, failure_reason = '', updated_at = ?
      WHERE id = ?
    `).run(clean(messageId), clean(accountId), sentAt, sentAt, clean(id));
    this.addEvent(id, 'sent', messageId);
    return this.getJob(id);
  }

  deferJob(
    id,
    reason,
    scheduledAt = new Date(Date.now() + 15 * 60_000).toISOString(),
    { restoreAttempt = false } = {},
  ) {
    this.db.prepare(`
      UPDATE marketing_jobs SET status = 'queued', failure_reason = ?, scheduled_at = ?,
        attempts = CASE WHEN ? = 1 AND attempts > 0 THEN attempts - 1 ELSE attempts END,
        updated_at = ?
      WHERE id = ?
    `).run(clean(reason), scheduledAt, restoreAttempt ? 1 : 0, new Date().toISOString(), clean(id));
    this.addEvent(id, 'deferred', clean(reason));
    return this.getJob(id);
  }

  recoverBrevoAuthFailures(now = new Date()) {
    const scheduledAt = now.toISOString();
    const rows = this.db.prepare(`
      SELECT id FROM marketing_jobs
      WHERE status IN ('failed', 'retry')
        AND (failure_reason LIKE '%Brevo%HTTP 401%' OR failure_reason LIKE '%Brevo%HTTP 403%')
    `).all();
    if (!rows.length) return 0;
    const update = this.db.prepare(`
      UPDATE marketing_jobs SET status = 'queued', attempts = 0, failure_reason = '',
        scheduled_at = ?, updated_at = ? WHERE id = ?
    `);
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const row of rows) update.run(scheduledAt, scheduledAt, row.id);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    for (const row of rows) this.addEvent(row.id, 'provider_access_recovered', 'Brevo authorization restored');
    return rows.length;
  }

  markFailed(id, error, { retryDelayMinutes = 30, allowRetry = true } = {}) {
    const job = this.getJob(id);
    if (!job) return null;
    const retry = allowRetry && job.attempts < job.maxAttempts;
    const scheduledAt = retry
      ? new Date(Date.now() + Number(retryDelayMinutes) * 60_000).toISOString()
      : job.scheduledAt;
    this.db.prepare(`
      UPDATE marketing_jobs SET status = ?, failure_reason = ?, scheduled_at = ?, updated_at = ? WHERE id = ?
    `).run(retry ? 'retry' : 'failed', clean(error?.message || error), scheduledAt, new Date().toISOString(), clean(id));
    this.addEvent(id, retry ? 'retry' : 'failed', clean(error?.message || error));
    return this.getJob(id);
  }

  markCancelled(id, reason) {
    this.db.prepare(`
      UPDATE marketing_jobs SET status = 'cancelled', failure_reason = ?, updated_at = ? WHERE id = ?
    `).run(clean(reason), new Date().toISOString(), clean(id));
    this.addEvent(id, 'cancelled', clean(reason));
    return this.getJob(id);
  }

  cancelJobsMissingExactProductImages(reason = '邮件任务缺少具体型号产品图，已取消。') {
    const rows = this.db.prepare(
      "SELECT id, draft_json FROM marketing_jobs WHERE status IN ('queued', 'retry')",
    ).all();
    const invalidIds = rows.filter((row) => {
      const draft = parseJson(row.draft_json, {});
      const products = draft?.pricing?.products;
      return !Array.isArray(products) || !products.length || products.some((product) => (
        !product.imageAvailable || !ACCEPTED_PRODUCT_IMAGE_SOURCES.has(product.imageSource)
      ));
    }).map((row) => row.id);
    const now = new Date().toISOString();
    for (const id of invalidIds) {
      this.db.prepare(
        "UPDATE marketing_jobs SET status = 'cancelled', failure_reason = ?, updated_at = ? WHERE id = ? AND status IN ('queued', 'retry')",
      ).run(clean(reason), now, id);
      this.addEvent(id, 'cancelled', clean(reason));
    }
    return invalidIds.length;
  }

  recoverImageReadyCancelledJobs(reason = '邮件任务缺少具体型号产品图，已取消。') {
    const rows = this.db.prepare(`
      SELECT id, draft_json FROM marketing_jobs
      WHERE status = 'cancelled' AND failure_reason = ?
    `).all(clean(reason));
    const validIds = rows.filter((row) => {
      const products = parseJson(row.draft_json, {})?.pricing?.products;
      return Array.isArray(products) && products.length && products.every((product) => (
        product.imageAvailable && ACCEPTED_PRODUCT_IMAGE_SOURCES.has(product.imageSource)
      ));
    }).map((row) => row.id);
    const now = new Date().toISOString();
    for (const id of validIds) {
      this.db.prepare(`
        UPDATE marketing_jobs SET status = 'queued', failure_reason = '', updated_at = ?
        WHERE id = ? AND status = 'cancelled'
      `).run(now, id);
      this.addEvent(id, 'restored', '产品图片来源已通过新版校验，恢复排队');
    }
    return validIds.length;
  }

  recordEnrichment(input) {
    const id = crypto.randomUUID();
    const createdAt = new Date().toISOString();
    this.db.prepare(`
      INSERT INTO enrichment_runs (
        id, customer_id, company_name, status, confidence, contact_email, contact_name,
        apollo_org_id, apollo_person_id, changes_json, details_json, error, created_at, research_source
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id, clean(input.customerId), clean(input.companyName), clean(input.status), Number(input.confidence) || 0,
      email(input.contactEmail), clean(input.contactName), clean(input.apolloOrgId), clean(input.apolloPersonId),
      JSON.stringify(input.changes || []), JSON.stringify(input.details || {}), clean(input.error), createdAt,
      ENRICHMENT_SOURCES.has(input.researchSource) ? input.researchSource : 'new',
    );
    return { id, createdAt };
  }

  attachEnrichmentFeishuRecord(runId, { recordId = '', status = 'synced', error = '' } = {}) {
    this.db.prepare(`
      UPDATE enrichment_runs
      SET feishu_record_id = ?, feishu_sync_status = ?, feishu_sync_error = ?
      WHERE id = ?
    `).run(clean(recordId), clean(status), clean(error), clean(runId));
  }

  listEnrichmentRunsSince(since) {
    return this.db.prepare(`
      SELECT * FROM enrichment_runs WHERE created_at >= ? ORDER BY created_at DESC
    `).all(clean(since)).map((row) => ({
      id: row.id,
      customerId: row.customer_id,
      companyName: row.company_name,
      status: row.status,
      confidence: Number(row.confidence),
      contactEmail: row.contact_email,
      contactName: row.contact_name,
      apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id,
      changes: parseJson(row.changes_json, []),
      details: parseJson(row.details_json, {}),
      error: row.error,
      createdAt: row.created_at,
      feishuRecordId: row.feishu_record_id || '',
      feishuSyncStatus: row.feishu_sync_status || '',
      feishuSyncError: row.feishu_sync_error || '',
    }));
  }

  // 补全客户预览（2026-10-30，只读）：apollo = Apollo 链路（new + completion）；fallback = 兜底链路。
  static enrichmentPreviewWhere(source) {
    return source === 'fallback'
      ? "research_source = 'fallback'"
      : "research_source IN ('new', 'completion')";
  }

  static mapEnrichmentPreviewRow(row) {
    const details = parseJson(row.details_json, {});
    const enrichment = details.enrichment || {};
    const fallback = details.fallback || enrichment.fallback || {};
    return {
      id: row.id,
      customerId: row.customer_id,
      companyName: row.company_name,
      status: row.status,
      confidence: Number(row.confidence),
      contactEmail: row.contact_email,
      contactName: row.contact_name,
      apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id,
      researchSource: row.research_source,
      createdAt: row.created_at,
      error: row.error || '',
      contactCount: Number(details.contactCount) || 0,
      sources: Array.isArray(details.sources) ? details.sources : [],
      emailVerified: Boolean(details.emailVerified ?? enrichment.emailVerified),
      organizationName: (enrichment.organization || details.organization || {}).name || '',
      fallbackReason: fallback.reason || '',
      websiteFetched: Boolean(fallback.websiteFetched),
      webPeopleCount: Number(fallback.webPeopleCount) || 0,
      inferredCount: Number(fallback.inferredCount) || 0,
    };
  }

  listEnrichmentPreview({ source = 'apollo', limit = 50, offset = 0 } = {}) {
    const where = MarketingStore.enrichmentPreviewWhere(source);
    const total = Number(this.db.prepare(`SELECT COUNT(*) AS n FROM enrichment_runs WHERE ${where}`).get().n);
    const size = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const from = Math.max(Number(offset) || 0, 0);
    const rows = this.db.prepare(`
      SELECT * FROM enrichment_runs WHERE ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?
    `).all(size, from);
    return { total, items: rows.map((row) => MarketingStore.mapEnrichmentPreviewRow(row)) };
  }

  getEnrichmentPreview(id) {
    const row = this.db.prepare('SELECT * FROM enrichment_runs WHERE id = ?').get(clean(id));
    if (!row) return null;
    return {
      ...MarketingStore.mapEnrichmentPreviewRow(row),
      changes: parseJson(row.changes_json, []),
      details: parseJson(row.details_json, {}),
    };
  }

  listEnrichmentPreviewExport(source) {
    const where = MarketingStore.enrichmentPreviewWhere(source);
    return this.db.prepare(`
      SELECT * FROM enrichment_runs WHERE ${where} ORDER BY created_at DESC, rowid DESC
    `).all().map((row) => ({
      ...MarketingStore.mapEnrichmentPreviewRow(row),
      changes_json: parseJson(row.changes_json, []),
      details_json: parseJson(row.details_json, {}),
    }));
  }

  // 方案 A（2026-10-28 拍板）：背调复用查询——N 天内（RESEARCH_REUSE_MAX_AGE_DAYS，默认 45）
  // 最近一次非 failed 的背调记录直接复用，堵"冷却结束重返重复扣 Apollo 积分"的口子。
  // 失败记录不复用；maxAgeDays<=0 = 关闭复用。返回形状与 completion-store.latestEnrichment 一致。
  latestReusableEnrichment(customerId, { maxAgeDays = 45, now = new Date() } = {}) {
    const days = Number(maxAgeDays);
    const id = clean(customerId);
    if (!id || !Number.isFinite(days) || days <= 0) return null;
    const cutoff = new Date(now.getTime() - days * 86_400_000).toISOString();
    const row = this.db.prepare(`
      SELECT * FROM enrichment_runs
      WHERE customer_id = ? AND status <> 'failed' AND created_at >= ?
      ORDER BY created_at DESC, rowid DESC LIMIT 1
    `).get(id, cutoff);
    if (!row) return null;
    return {
      id: row.id,
      customerId: row.customer_id,
      companyName: row.company_name,
      status: row.status,
      confidence: Number(row.confidence),
      contactEmail: row.contact_email,
      contactName: row.contact_name,
      apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id,
      changes: parseJson(row.changes_json, []),
      details: parseJson(row.details_json, {}),
      error: row.error,
      createdAt: row.created_at,
      feishuRecordId: row.feishu_record_id || '',
      feishuSyncStatus: row.feishu_sync_status || '',
      feishuSyncError: row.feishu_sync_error || '',
    };
  }

  listIncompleteEnrichmentAudits({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return this.db.prepare(`
      SELECT * FROM enrichment_runs
      WHERE feishu_record_id <> '' AND feishu_sync_status <> 'synced'
      ORDER BY created_at ASC LIMIT ?
    `).all(safeLimit).map((row) => ({
      id: row.id,
      customerId: row.customer_id,
      companyName: row.company_name,
      status: row.status,
      confidence: Number(row.confidence),
      contactEmail: row.contact_email,
      contactName: row.contact_name,
      apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id,
      changes: parseJson(row.changes_json, []),
      details: parseJson(row.details_json, {}),
      error: row.error,
      createdAt: row.created_at,
      feishuRecordId: row.feishu_record_id || '',
      feishuSyncStatus: row.feishu_sync_status || '',
      feishuSyncError: row.feishu_sync_error || '',
    }));
  }

  getDashboard({ limit = 100, status = '' } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    const rows = status
      ? this.db.prepare(`SELECT j.*, a.approved_at FROM marketing_jobs j LEFT JOIN marketing_job_approvals a ON a.job_id = j.id
          WHERE j.status = ? ORDER BY j.updated_at DESC LIMIT ?`).all(clean(status), safeLimit)
      : this.db.prepare(`SELECT j.*, a.approved_at FROM marketing_jobs j LEFT JOIN marketing_job_approvals a ON a.job_id = j.id
          ORDER BY j.updated_at DESC LIMIT ?`).all(safeLimit);
    const byStatus = Object.fromEntries(this.db.prepare(
      'SELECT status, COUNT(*) AS count FROM marketing_jobs GROUP BY status',
    ).all().map((row) => [row.status, Number(row.count)]));
    const enrichments = this.db.prepare(
      'SELECT * FROM enrichment_runs ORDER BY created_at DESC LIMIT ?',
    ).all(Math.min(safeLimit, 100)).map((row) => ({
      id: row.id, customerId: row.customer_id, companyName: row.company_name, status: row.status,
      confidence: Number(row.confidence), contactEmail: row.contact_email, contactName: row.contact_name,
      changes: parseJson(row.changes_json, []), error: row.error, createdAt: row.created_at,
    }));
    const start = new Date();
    start.setHours(0, 0, 0, 0);
    const exclusions = this.db.prepare(`
      SELECT customer_id, company_name, country, contact_email, reason_code, reason, details_json, created_at
      FROM marketing_exclusions
      WHERE created_at >= ? AND resolved_at = '' AND reason_code = ?
      ORDER BY created_at DESC LIMIT ?
    `).all(start.toISOString(), EXPLICIT_EXCLUSION_CODE, Math.min(safeLimit, 200)).map(mapScreeningRecord);
    const pending = this.db.prepare(`
      SELECT customer_id, company_name, country, contact_email, reason_code, reason, details_json, created_at
      FROM marketing_exclusions
      WHERE created_at >= ? AND resolved_at = '' AND reason_code <> ?
      ORDER BY created_at DESC LIMIT ?
    `).all(start.toISOString(), EXPLICIT_EXCLUSION_CODE, Math.min(safeLimit, 200)).map(mapScreeningRecord);
    const excludedToday = this.db.prepare(
      "SELECT COUNT(DISTINCT customer_id) AS count FROM marketing_exclusions WHERE created_at >= ? AND resolved_at = '' AND reason_code = ?",
    ).get(start.toISOString(), EXPLICIT_EXCLUSION_CODE);
    const pendingToday = this.db.prepare(
      "SELECT COUNT(DISTINCT customer_id) AS count FROM marketing_exclusions WHERE created_at >= ? AND resolved_at = '' AND reason_code <> ?",
    ).get(start.toISOString(), EXPLICIT_EXCLUSION_CODE);
    return {
      summary: {
        total: Number(this.db.prepare('SELECT COUNT(*) AS count FROM marketing_jobs').get().count),
        queued: (byStatus.queued || 0) + (byStatus.retry || 0),
        sent: byStatus.sent || 0,
        failed: byStatus.failed || 0,
        suppressed: Number(this.db.prepare('SELECT COUNT(*) AS count FROM marketing_suppressions').get().count),
        enriched: Number(this.db.prepare("SELECT COUNT(*) AS count FROM enrichment_runs WHERE status = 'enriched'").get().count),
        excludedToday: Number(excludedToday.count || 0),
        pendingToday: Number(pendingToday.count || 0),
        byStatus,
      },
      items: rows.map((row) => ({ ...mapPublicJob(row), approvedAt: row.approved_at || '' })),
      enrichments,
      exclusions,
      pending,
    };
  }

  listSentJobs({ limit = 50_000 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50_000, 1), 50_000);
    return this.db.prepare(`
      SELECT * FROM marketing_jobs
      WHERE status = 'sent' AND message_id <> '' AND sent_at <> ''
      ORDER BY sent_at DESC LIMIT ?
    `).all(safeLimit).map(mapPublicJob);
  }

  close() { this.db.close(); }
}
