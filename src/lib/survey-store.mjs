// 客户满意度问卷队列（2026-11-03 方案 V2）
//
// 三张表都建在既有 marketing.sqlite：survey_queue（客户队列，customer_id 唯一 = "每客户只发一次"）、
// survey_meta（键值：上次同步/上次抽选/上次 tick/最近错误）、survey_events（顺延、失败、人工操作留痕）。
// 不混入 marketing_jobs / delivery：问卷不是营销邮件，不占每日 300 封额度、不进营销统计。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { businessDayStart } from './business-day.mjs';

const STATUSES = ['pending', 'scheduled', 'sent', 'failed', 'skipped'];

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function nowIso() {
  return new Date().toISOString();
}

function mapRecord(row) {
  if (!row) return null;
  return {
    id: row.id,
    customerId: row.customer_id,
    companyName: row.company_name,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    country: row.country,
    countryCode: row.country_code,
    timeZone: row.time_zone,
    customerStateId: row.customer_state_id,
    status: row.status,
    templateIndex: Number(row.template_index || 0),
    formIndex: Number(row.form_index || 0),
    scheduledAt: row.scheduled_at,
    sentAt: row.sent_at,
    messageId: row.message_id,
    attempts: Number(row.attempts || 0),
    lastError: row.last_error,
    syncedAt: row.synced_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export class SurveyStore {
  constructor({ databasePath = '.data/marketing.sqlite' } = {}) {
    const resolved = path.resolve(databasePath);
    fs.mkdirSync(path.dirname(resolved), { recursive: true });
    this.db = new DatabaseSync(resolved);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS survey_queue (
        id TEXT PRIMARY KEY,
        customer_id TEXT NOT NULL UNIQUE,
        company_name TEXT NOT NULL DEFAULT '',
        contact_name TEXT NOT NULL DEFAULT '',
        contact_email TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        country_code TEXT NOT NULL DEFAULT '',
        time_zone TEXT NOT NULL DEFAULT '',
        customer_state_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'pending',
        template_index INTEGER NOT NULL DEFAULT 0,
        form_index INTEGER NOT NULL DEFAULT 0,
        scheduled_at TEXT NOT NULL DEFAULT '',
        sent_at TEXT NOT NULL DEFAULT '',
        message_id TEXT NOT NULL DEFAULT '',
        attempts INTEGER NOT NULL DEFAULT 0,
        last_error TEXT NOT NULL DEFAULT '',
        synced_at TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE INDEX IF NOT EXISTS survey_queue_status_idx ON survey_queue(status, scheduled_at);
      CREATE TABLE IF NOT EXISTS survey_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL DEFAULT '',
        updated_at TEXT NOT NULL DEFAULT ''
      );
      CREATE TABLE IF NOT EXISTS survey_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        customer_id TEXT NOT NULL DEFAULT '',
        event TEXT NOT NULL DEFAULT '',
        detail TEXT NOT NULL DEFAULT '',
        created_at TEXT NOT NULL DEFAULT ''
      );
    `);
  }

  // 幂等入库：customer_id 唯一，已存在的客户一律不动（含已发送/已失败的），
  // 这样"每客户只发一次"由数据库约束兜底，不依赖应用层判断。
  upsertCustomers(records = []) {
    const statement = this.db.prepare(`
      INSERT INTO survey_queue (
        id, customer_id, company_name, contact_name, contact_email, country, country_code,
        time_zone, customer_state_id, status, synced_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
      ON CONFLICT(customer_id) DO NOTHING
    `);
    const stamp = nowIso();
    let added = 0;
    let existing = 0;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const record of records) {
        const customerId = clean(record.customerId);
        if (!customerId) continue;
        const result = statement.run(
          crypto.randomUUID(),
          customerId,
          clean(record.companyName),
          clean(record.contactName),
          clean(record.contactEmail).toLowerCase(),
          clean(record.country),
          clean(record.countryCode),
          clean(record.timeZone),
          clean(record.customerStateId),
          stamp, stamp, stamp,
        );
        if (Number(result.changes || 0) > 0) added += 1;
        else existing += 1;
      }
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    return { added, existing };
  }

  get(id) {
    return mapRecord(this.db.prepare('SELECT * FROM survey_queue WHERE id = ?').get(String(id)));
  }

  getByCustomerId(customerId) {
    return mapRecord(this.db.prepare('SELECT * FROM survey_queue WHERE customer_id = ?').get(String(customerId)));
  }

  list({ status = 'all', limit = 300, offset = 0 } = {}) {
    const size = Math.min(Math.max(Number(limit) || 300, 1), 2000);
    const start = Math.max(Number(offset) || 0, 0);
    if (status === 'sent' || status === 'failed' || status === 'pending' || status === 'scheduled' || status === 'skipped') {
      const rows = this.db.prepare(
        'SELECT * FROM survey_queue WHERE status = ? ORDER BY COALESCE(NULLIF(sent_at, \'\'), scheduled_at, created_at) DESC LIMIT ? OFFSET ?',
      ).all(status, size, start);
      return rows.map(mapRecord);
    }
    if (status === 'unsent') {
      const rows = this.db.prepare(
        "SELECT * FROM survey_queue WHERE status <> 'sent' ORDER BY CASE status WHEN 'scheduled' THEN 0 WHEN 'pending' THEN 1 ELSE 2 END, COALESCE(NULLIF(scheduled_at, ''), created_at) ASC LIMIT ? OFFSET ?",
      ).all(size, start);
      return rows.map(mapRecord);
    }
    const rows = this.db.prepare(
      "SELECT * FROM survey_queue ORDER BY COALESCE(NULLIF(sent_at, ''), scheduled_at, created_at) DESC LIMIT ? OFFSET ?",
    ).all(size, start);
    return rows.map(mapRecord);
  }

  summary() {
    const byStatus = {};
    for (const row of this.db.prepare('SELECT status, COUNT(*) AS total FROM survey_queue GROUP BY status').all()) {
      byStatus[row.status] = Number(row.total || 0);
    }
    const sentToday = this.db.prepare(
      'SELECT COUNT(*) AS total FROM survey_queue WHERE status = \'sent\' AND sent_at >= ?',
    ).get(businessDayStart());
    const upcoming = this.db.prepare(
      "SELECT COUNT(*) AS total FROM survey_queue WHERE status = 'scheduled' AND scheduled_at <= ?",
    ).get(nowIso());
    return {
      total: Object.values(byStatus).reduce((sum, value) => sum + value, 0),
      byStatus,
      pending: byStatus.pending || 0,
      scheduled: byStatus.scheduled || 0,
      sent: byStatus.sent || 0,
      failed: byStatus.failed || 0,
      skipped: byStatus.skipped || 0,
      sentToday: Number(sentToday?.total || 0),
      due: Number(upcoming?.total || 0),
      lastRefreshAt: this.meta('last_refresh_at'),
      lastRefreshSummary: this.meta('last_refresh_summary'),
      lastPickDay: this.meta('last_pick_day'),
      lastTickAt: this.meta('last_tick_at'),
      lastError: this.meta('last_error'),
    };
  }

  listPending({ limit = 4 } = {}) {
    const size = Math.min(Math.max(Number(limit) || 4, 1), 50);
    return this.db.prepare(
      "SELECT * FROM survey_queue WHERE status = 'pending' ORDER BY created_at ASC LIMIT ?",
    ).all(size).map(mapRecord);
  }

  listDue({ now = nowIso(), limit = 20 } = {}) {
    const size = Math.min(Math.max(Number(limit) || 20, 1), 100);
    return this.db.prepare(
      "SELECT * FROM survey_queue WHERE status = 'scheduled' AND scheduled_at <= ? ORDER BY scheduled_at ASC LIMIT ?",
    ).all(String(now), size).map(mapRecord);
  }

  countPending() {
    return Number(this.db.prepare("SELECT COUNT(*) AS total FROM survey_queue WHERE status = 'pending'").get()?.total || 0);
  }

  markScheduled(id, { scheduledAt, templateIndex = 0, formIndex = 0 } = {}) {
    const stamp = nowIso();
    const result = this.db.prepare(`
      UPDATE survey_queue
         SET status = 'scheduled', scheduled_at = ?, template_index = ?, form_index = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'scheduled')
    `).run(String(scheduledAt || ''), Number(templateIndex) || 0, Number(formIndex) || 0, stamp, String(id));
    return Number(result.changes || 0) > 0;
  }

  reschedule(id, { scheduledAt, reason = '' } = {}) {
    const stamp = nowIso();
    this.db.prepare(
      "UPDATE survey_queue SET scheduled_at = ?, updated_at = ? WHERE id = ? AND status = 'scheduled'",
    ).run(String(scheduledAt || ''), stamp, String(id));
    this.addEvent(this.get(id)?.customerId || '', 'rescheduled', `${reason}·新时刻 ${scheduledAt}`);
  }

  markSent(id, { sentAt = nowIso(), messageId = '' } = {}) {
    const result = this.db.prepare(`
      UPDATE survey_queue
         SET status = 'sent', sent_at = ?, message_id = ?, last_error = '', updated_at = ?
       WHERE id = ?
    `).run(String(sentAt), String(messageId || ''), nowIso(), String(id));
    return Number(result.changes || 0) > 0;
  }

  // 失败处理：未到上限 → 回到 scheduled 并放到 retryAt 重试；到上限 → failed（人工可见，不再自动发）。
  markAttemptFailed(id, { error = '', retryAt = '', maxAttempts = 3 } = {}) {
    const record = this.get(id);
    if (!record) return { status: 'missing', attempts: 0 };
    const attempts = record.attempts + 1;
    const finalFailure = attempts >= maxAttempts;
    this.db.prepare(`
      UPDATE survey_queue
         SET status = ?, attempts = ?, last_error = ?, scheduled_at = ?, updated_at = ?
       WHERE id = ?
    `).run(
      finalFailure ? 'failed' : 'scheduled',
      attempts,
      String(error || '').slice(0, 800),
      finalFailure ? record.scheduledAt : String(retryAt || record.scheduledAt),
      nowIso(),
      String(id),
    );
    this.addEvent(record.customerId, finalFailure ? 'send_failed' : 'send_retry', String(error || '').slice(0, 400));
    return { status: finalFailure ? 'failed' : 'scheduled', attempts };
  }

  markSkipped(id, reason = '') {
    this.db.prepare(
      "UPDATE survey_queue SET status = 'skipped', last_error = ?, updated_at = ? WHERE id = ?",
    ).run(String(reason).slice(0, 400), nowIso(), String(id));
  }

  meta(key) {
    const row = this.db.prepare('SELECT value FROM survey_meta WHERE key = ?').get(String(key));
    return row ? row.value : '';
  }

  setMeta(key, value) {
    this.db.prepare(`
      INSERT INTO survey_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key), clean(value), nowIso());
  }

  addEvent(customerId, event, detail = '') {
    this.db.prepare(
      'INSERT INTO survey_events (customer_id, event, detail, created_at) VALUES (?, ?, ?, ?)',
    ).run(String(customerId || ''), String(event || ''), String(detail || ''), nowIso());
  }

  close() {
    try { this.db.close(); } catch { /* 已关闭 */ }
  }
}

export { STATUSES as SURVEY_STATUSES };
