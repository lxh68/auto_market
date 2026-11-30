import crypto from 'node:crypto';
import { businessDayKey, nextBusinessDay } from './business-day.mjs';

export const COMPLETION_REASONS = [
  'analysis_failed', 'qualification_uncertain', 'company_mismatch', 'contact_not_found',
  'research_failed', 'feishu_create_failed', 'feishu_update_failed', 'contact_quality_failed',
  'draft_generation_failed',
];
const json = (value) => { try { return JSON.parse(value || '{}'); } catch { return {}; } };
const map = (row) => row && ({
  customerId: row.customer_id, companyName: row.company_name, reasonCode: row.reason_code,
  reason: row.reason, status: row.status, rounds: row.rounds, paused: Boolean(row.paused), attemptedToday: Boolean(row.attempted_today),
  nextAttemptAt: row.next_attempt_at, updatedAt: row.updated_at, result: json(row.result_json),
});

export class CompletionStore {
  constructor({ db }) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS completion_queue (
        customer_id TEXT PRIMARY KEY, company_name TEXT NOT NULL, reason_code TEXT NOT NULL,
        reason TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'waiting',
        rounds INTEGER NOT NULL DEFAULT 0, paused INTEGER NOT NULL DEFAULT 0,
        next_attempt_at TEXT NOT NULL, updated_at TEXT NOT NULL, result_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE IF NOT EXISTS completion_attempts (
        id TEXT PRIMARY KEY, customer_id TEXT NOT NULL, day_key TEXT NOT NULL,
        round INTEGER NOT NULL, status TEXT NOT NULL DEFAULT 'processing',
        started_at TEXT NOT NULL, finished_at TEXT NOT NULL DEFAULT '',
        result_json TEXT NOT NULL DEFAULT '{}', UNIQUE(customer_id, day_key)
      );
      CREATE INDEX IF NOT EXISTS completion_attempts_day ON completion_attempts(day_key);
    `);
  }

  syncPending(now = new Date()) {
    const placeholders = COMPLETION_REASONS.map(() => '?').join(',');
    // Queue only the latest unresolved reason for a company, including older days.
    // AI 获客影子客户不进孚盟补全队列（取客侧已有同样防护，这里从源头挡住）。
    const rows = this.db.prepare(`SELECT * FROM marketing_exclusions e
      WHERE resolved_at = '' AND e.customer_id NOT LIKE 'ai:%' AND reason_code IN (${placeholders})
      AND NOT EXISTS (SELECT 1 FROM marketing_exclusions newer
        WHERE newer.customer_id=e.customer_id AND newer.resolved_at=''
          AND (newer.created_at>e.created_at OR (newer.created_at=e.created_at AND newer.rowid>e.rowid)))
      ORDER BY CASE reason_code WHEN 'analysis_failed' THEN 0 WHEN 'qualification_uncertain' THEN 1 ELSE 2 END, created_at
    `).all(...COMPLETION_REASONS);
    const insert = this.db.prepare(`INSERT INTO completion_queue
      (customer_id,company_name,reason_code,reason,next_attempt_at,updated_at)
      VALUES (?,?,?,?,?,?) ON CONFLICT(customer_id) DO UPDATE SET
      company_name=excluded.company_name,reason_code=excluded.reason_code,reason=excluded.reason
      WHERE completion_queue.status='waiting'`);
    for (const row of rows) insert.run(row.customer_id, row.company_name, row.reason_code,
      row.reason, now.toISOString(), now.toISOString());
    // A customer resolved elsewhere must not continue consuming retries.
    this.db.prepare(`UPDATE completion_queue SET status='completed', updated_at=?
      WHERE status='waiting' AND NOT EXISTS (SELECT 1 FROM marketing_exclusions e
        WHERE e.customer_id=completion_queue.customer_id AND e.resolved_at='')`).run(now.toISOString());
    return rows.length;
  }

  stats(now = new Date()) {
    const row = this.db.prepare(`SELECT COUNT(*) AS used,
      SUM(CASE WHEN status IN ('completed','queued','excluded') THEN 1 ELSE 0 END) AS completed,
      SUM(CASE WHEN status='processing' THEN 1 ELSE 0 END) AS processing
      FROM completion_attempts WHERE day_key=?`).get(businessDayKey(now));
    return { completionUsedToday: Number(row.used || 0), completionCompletedToday: Number(row.completed || 0),
      completionProcessing: Number(row.processing || 0),
      completionWaitingTotal: this.db.prepare("SELECT COUNT(*) AS n FROM completion_queue WHERE status='waiting' AND paused=0").get().n,
      completionQueueTotal: this.db.prepare("SELECT COUNT(*) AS n FROM completion_queue").get().n };
  }

  list({ limit = 200 } = {}) {
    return this.db.prepare(`SELECT q.*, EXISTS(SELECT 1 FROM completion_attempts a WHERE a.customer_id=q.customer_id AND a.day_key=?) AS attempted_today FROM completion_queue q ORDER BY
      CASE status WHEN 'processing' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, updated_at DESC, q.rowid DESC LIMIT ?`)
      .all(businessDayKey(), Math.min(Math.max(Number(limit) || 200, 1), 500)).map(map);
  }

  listAttempts({ scope = 'today', limit = 50, offset = 0, snapshot = null, now = new Date() } = {}) {
    const dayKey = businessDayKey(now);
    const snapshotId = snapshot ?? this.db.prepare('SELECT COALESCE(MAX(rowid),0) AS id FROM completion_attempts').get().id;
    const where = scope === 'all' ? 'WHERE a.rowid<=?' : 'WHERE a.rowid<=? AND a.day_key=?';
    const args = scope === 'all' ? [snapshotId] : [snapshotId, dayKey];
    const total = this.db.prepare(`SELECT COUNT(*) AS n FROM completion_attempts a ${where}`).get(...args).n;
    const rows = this.db.prepare(`SELECT a.id,a.customer_id,a.day_key,a.round,a.status,a.started_at,a.finished_at,a.result_json,
      COALESCE(q.company_name,a.customer_id) AS company_name
      FROM completion_attempts a LEFT JOIN completion_queue q ON q.customer_id=a.customer_id
      ${where} ORDER BY a.started_at DESC,a.rowid DESC LIMIT ? OFFSET ?`)
      .all(...args, limit, offset);
    return { scope, total, snapshot: snapshotId, hasMore: offset + rows.length < total, items: rows.map((row) => ({
      id: row.id, customerId: row.customer_id, companyName: row.company_name, dayKey: row.day_key,
      round: row.round, status: row.status, startedAt: row.started_at, finishedAt: row.finished_at,
      result: json(row.result_json),
    })) };
  }

  get(customerId) { return map(this.db.prepare('SELECT q.*, EXISTS(SELECT 1 FROM completion_attempts a WHERE a.customer_id=q.customer_id AND a.day_key=?) AS attempted_today FROM completion_queue q WHERE customer_id=?').get(businessDayKey(), String(customerId))); }

  setPaused(customerId, paused) {
    const result = this.db.prepare('UPDATE completion_queue SET paused=?,updated_at=? WHERE customer_id=?')
      .run(paused ? 1 : 0, new Date().toISOString(), String(customerId));
    return result.changes ? this.get(customerId) : null;
  }

  reserve({ dailyLimit, customerId = '', now = new Date(), reuseOnly = false }) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      if (this.stats(now).completionUsedToday >= dailyLimit) { this.db.exec('COMMIT'); return null; }
      // Serialize paid enrichment and never overlap another live attempt.
      if (this.db.prepare("SELECT 1 FROM completion_attempts WHERE status='processing' LIMIT 1").get()) {
        this.db.exec('COMMIT'); return null;
      }
      // AI 获客影子客户（ai:{leadId}）在孚盟零档案，补全重跑会拿 ai: 字符串查孚盟导致
      // "Cannot deserialize value of type long" 全部技术失败；AI 线索走自己的转接链路，
      // 不进孚盟补全队列。取客时直接排除，历史积压由运维一次性清理。
      const row = this.db.prepare(`SELECT q.* FROM completion_queue q WHERE q.status='waiting'
        AND q.paused=0 AND q.rounds<3 AND q.customer_id NOT LIKE 'ai:%'
        AND (?='' OR q.customer_id=?)
        AND (?<>'' OR q.next_attempt_at<=?)
        AND (?=0 OR (q.reason_code IN ('analysis_failed','qualification_uncertain','draft_generation_failed','contact_quality_failed','feishu_update_failed')
          AND (SELECT status FROM enrichment_runs WHERE customer_id=q.customer_id ORDER BY created_at DESC,rowid DESC LIMIT 1)<>'failed'))
        AND NOT EXISTS (SELECT 1 FROM completion_attempts a WHERE a.customer_id=q.customer_id AND a.day_key=?)
        ORDER BY CASE reason_code WHEN 'analysis_failed' THEN 0 WHEN 'qualification_uncertain' THEN 1 ELSE 2 END,
          q.next_attempt_at, q.customer_id LIMIT 1`)
        .get(String(customerId), String(customerId), String(customerId), now.toISOString(), reuseOnly ? 1 : 0, businessDayKey(now));
      if (!row) { this.db.exec('COMMIT'); return null; }
      const id = crypto.randomUUID();
      this.db.prepare(`INSERT INTO completion_attempts(id,customer_id,day_key,round,started_at) VALUES(?,?,?,?,?)`)
        .run(id, row.customer_id, businessDayKey(now), row.rounds + 1, now.toISOString());
      this.db.prepare("UPDATE completion_queue SET status='processing',rounds=rounds+1,updated_at=? WHERE customer_id=?")
        .run(now.toISOString(), row.customer_id);
      this.db.exec('COMMIT');
      return { ...map(row), attemptId: id, rounds: row.rounds + 1 };
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
  }

  finish(attempt, { status = 'waiting', reasonCode = attempt.reasonCode, reason = '', ...result }, now = new Date()) {
    const finalStatus = status === 'waiting' && attempt.rounds >= 3 ? 'not_found' : status;
    const payload = JSON.stringify({ ...result, reasonCode, reason });
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare('UPDATE completion_attempts SET status=?,finished_at=?,result_json=? WHERE id=?')
        .run(finalStatus, now.toISOString(), payload, attempt.attemptId);
      this.db.prepare(`UPDATE completion_queue SET status=?,reason_code=?,reason=?,next_attempt_at=?,
        updated_at=?,result_json=? WHERE customer_id=?`)
        .run(finalStatus, reasonCode, reason, nextBusinessDay(now), now.toISOString(), payload, attempt.customerId);
      this.db.exec('COMMIT');
    } catch (error) { this.db.exec('ROLLBACK'); throw error; }
    return this.get(attempt.customerId);
  }

  recoverInterrupted(now = new Date()) {
    const cutoff = new Date(now.getTime() - 2 * 60 * 60_000).toISOString();
    const rows = this.db.prepare("SELECT id,customer_id,round FROM completion_attempts WHERE status='processing' AND started_at<?").all(cutoff);
    for (const row of rows) this.finish({ attemptId: row.id, customerId: row.customer_id, rounds: row.round,
      reasonCode: 'research_failed' }, { reason: '上次补全中断，保留已用额度，下一天重试。', interrupted: true }, now);
    return rows.length;
  }

  latestPending(customerId) {
    return this.db.prepare("SELECT reason,reason_code FROM marketing_exclusions WHERE customer_id=? AND resolved_at='' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(String(customerId));
  }

  latestEnrichment(customerId) {
    const row = this.db.prepare('SELECT * FROM enrichment_runs WHERE customer_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(String(customerId));
    return row && { id: row.id, customerId: row.customer_id, status: row.status, confidence: row.confidence,
      contactEmail: row.contact_email, contactName: row.contact_name, apolloOrgId: row.apollo_org_id,
      apolloPersonId: row.apollo_person_id, details: json(row.details_json), changes: JSON.parse(row.changes_json || '[]'),
      feishuRecordId: row.feishu_record_id, error: row.error };
  }
}
