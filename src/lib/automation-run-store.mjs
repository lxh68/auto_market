import crypto from 'node:crypto';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function parseJson(value, fallback = {}) {
  try { return value ? JSON.parse(value) : fallback; } catch { return fallback; }
}

function mapRun(row) {
  if (!row) return null;
  return {
    id: row.id,
    workflow: row.workflow,
    trigger: row.trigger,
    status: row.status,
    targetCount: Number(row.target_count || 0),
    processedCount: Number(row.processed_count || 0),
    successCount: Number(row.success_count || 0),
    waitingCount: Number(row.waiting_count || 0),
    excludedCount: Number(row.excluded_count || 0),
    failedCount: Number(row.failed_count || 0),
    queuedEmails: Number(row.queued_emails || 0),
    currentCustomerId: row.current_customer_id,
    currentCompanyName: row.current_company_name,
    currentRound: Number(row.current_round || 0),
    currentStage: row.current_stage,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    heartbeatAt: row.heartbeat_at,
    error: row.error,
    metadata: parseJson(row.metadata_json),
  };
}

function mapEvent(row) {
  if (!row) return null;
  return {
    id: Number(row.id),
    runId: row.run_id,
    workflow: row.workflow,
    customerId: row.customer_id,
    companyName: row.company_name,
    round: Number(row.round || 0),
    stage: row.stage,
    status: row.status,
    message: row.message,
    details: parseJson(row.details_json),
    createdAt: row.created_at,
  };
}

export class AutomationRunStore {
  constructor({ db }) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS automation_runs (
        id TEXT PRIMARY KEY,
        workflow TEXT NOT NULL,
        trigger TEXT NOT NULL DEFAULT 'n8n',
        status TEXT NOT NULL DEFAULT 'running',
        target_count INTEGER NOT NULL DEFAULT 0,
        processed_count INTEGER NOT NULL DEFAULT 0,
        success_count INTEGER NOT NULL DEFAULT 0,
        waiting_count INTEGER NOT NULL DEFAULT 0,
        excluded_count INTEGER NOT NULL DEFAULT 0,
        failed_count INTEGER NOT NULL DEFAULT 0,
        queued_emails INTEGER NOT NULL DEFAULT 0,
        current_customer_id TEXT NOT NULL DEFAULT '',
        current_company_name TEXT NOT NULL DEFAULT '',
        current_round INTEGER NOT NULL DEFAULT 0,
        current_stage TEXT NOT NULL DEFAULT 'starting',
        started_at TEXT NOT NULL,
        finished_at TEXT NOT NULL DEFAULT '',
        heartbeat_at TEXT NOT NULL,
        error TEXT NOT NULL DEFAULT '',
        metadata_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE INDEX IF NOT EXISTS automation_runs_workflow_started
        ON automation_runs(workflow, started_at DESC);
      CREATE TABLE IF NOT EXISTS automation_run_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        run_id TEXT NOT NULL,
        workflow TEXT NOT NULL,
        customer_id TEXT NOT NULL DEFAULT '',
        company_name TEXT NOT NULL DEFAULT '',
        round INTEGER NOT NULL DEFAULT 0,
        stage TEXT NOT NULL,
        status TEXT NOT NULL,
        message TEXT NOT NULL DEFAULT '',
        details_json TEXT NOT NULL DEFAULT '{}',
        created_at TEXT NOT NULL,
        FOREIGN KEY(run_id) REFERENCES automation_runs(id)
      );
      CREATE INDEX IF NOT EXISTS automation_events_run_created
        ON automation_run_events(run_id, created_at DESC);
      CREATE INDEX IF NOT EXISTS automation_events_created
        ON automation_run_events(created_at DESC);
    `);
    const runColumns = new Set(db.prepare('PRAGMA table_info(automation_runs)').all().map((column) => column.name));
    if (!runColumns.has('current_round')) {
      db.exec('ALTER TABLE automation_runs ADD COLUMN current_round INTEGER NOT NULL DEFAULT 0');
    }
  }

  recoverRunning(now = new Date()) {
    const timestamp = now.toISOString();
    return this.db.prepare(`UPDATE automation_runs
      SET status='interrupted',finished_at=?,heartbeat_at=?,error=CASE WHEN error='' THEN '服务重启，运行中断' ELSE error END
      WHERE status='running'`).run(timestamp, timestamp).changes;
  }

  start({ workflow, trigger = 'n8n', targetCount = 0, metadata = {}, now = new Date() }) {
    const id = crypto.randomUUID();
    const timestamp = now.toISOString();
    this.db.prepare(`INSERT INTO automation_runs
      (id,workflow,trigger,status,target_count,started_at,heartbeat_at,metadata_json)
      VALUES(?,?,?,'running',?,?,?,?)`)
      .run(id, clean(workflow), clean(trigger) || 'n8n', Math.max(Number(targetCount) || 0, 0),
        timestamp, timestamp, JSON.stringify(metadata || {}));
    this.event(id, { stage: 'starting', status: 'running', message: '任务已启动' }, now);
    return this.get(id);
  }

  get(id) {
    return mapRun(this.db.prepare('SELECT * FROM automation_runs WHERE id=?').get(clean(id)));
  }

  latest(workflow) {
    return mapRun(this.db.prepare(`SELECT * FROM automation_runs
      WHERE workflow=? ORDER BY started_at DESC,rowid DESC LIMIT 1`).get(clean(workflow)));
  }

  listEvents({ limit = 80, workflow = '' } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 80, 1), 200);
    const rows = workflow
      ? this.db.prepare(`SELECT * FROM automation_run_events
          WHERE workflow=? ORDER BY id DESC LIMIT ?`).all(clean(workflow), safeLimit)
      : this.db.prepare('SELECT * FROM automation_run_events ORDER BY id DESC LIMIT ?').all(safeLimit);
    return rows.map(mapEvent);
  }

  getConsoleSnapshot({ eventLimit = 80 } = {}) {
    return {
      runs: { '01': this.latest('01'), '04': this.latest('04') },
      events: this.listEvents({ limit: eventLimit }),
      updatedAt: new Date().toISOString(),
    };
  }

  event(runId, {
    customerId = '', companyName = '', round = 0, stage = 'processing', status = 'running',
    message = '', details = {},
  } = {}, now = new Date()) {
    const run = this.get(runId);
    if (!run || run.status !== 'running') return null;
    const timestamp = now.toISOString();
    this.db.prepare(`INSERT INTO automation_run_events
      (run_id,workflow,customer_id,company_name,round,stage,status,message,details_json,created_at)
      VALUES(?,?,?,?,?,?,?,?,?,?)`)
      .run(run.id, run.workflow, clean(customerId), clean(companyName), Math.max(Number(round) || 0, 0),
        clean(stage) || 'processing', clean(status) || 'running', clean(message), JSON.stringify(details || {}), timestamp);
    this.db.prepare(`UPDATE automation_runs SET current_customer_id=?,current_company_name=?,current_round=?,
      current_stage=?,heartbeat_at=? WHERE id=?`)
      .run(clean(customerId) || run.currentCustomerId, clean(companyName) || run.currentCompanyName,
        Math.max(Number(round) || run.currentRound || 0, 0), clean(stage) || run.currentStage, timestamp, run.id);
    return this.get(run.id);
  }

  completeItem(runId, {
    customerId = '', companyName = '', round = 0, outcome = 'waiting', message = '',
    queuedEmails = 0, details = {},
  } = {}, now = new Date()) {
    const column = {
      success: 'success_count', queued: 'success_count', completed: 'success_count',
      waiting: 'waiting_count', excluded: 'excluded_count', failed: 'failed_count',
    }[outcome] || 'waiting_count';
    const timestamp = now.toISOString();
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const run = this.db.prepare('SELECT * FROM automation_runs WHERE id=?').get(clean(runId));
      if (!run || run.status !== 'running') { this.db.exec('COMMIT'); return null; }
      this.db.prepare(`INSERT INTO automation_run_events
        (run_id,workflow,customer_id,company_name,round,stage,status,message,details_json,created_at)
        VALUES(?,?,?,?,?,'result',?,?,?,?)`)
        .run(run.id, run.workflow, clean(customerId), clean(companyName), Math.max(Number(round) || 0, 0),
          clean(outcome), clean(message), JSON.stringify(details || {}), timestamp);
      this.db.prepare(`UPDATE automation_runs SET processed_count=processed_count+1,
        ${column}=${column}+1,queued_emails=queued_emails+?,current_customer_id=?,current_company_name=?,
        current_round=?,current_stage='result',heartbeat_at=? WHERE id=?`)
        .run(Math.max(Number(queuedEmails) || 0, 0), clean(customerId), clean(companyName),
          Math.max(Number(round) || 0, 0), timestamp, run.id);
      this.db.exec('COMMIT');
      return this.get(run.id);
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  finish(runId, { status = 'completed', error = '', metadata = null } = {}, now = new Date()) {
    const run = this.get(runId);
    if (!run || run.status !== 'running') return run;
    const timestamp = now.toISOString();
    const nextMetadata = metadata ? { ...run.metadata, ...metadata } : run.metadata;
    this.db.prepare(`UPDATE automation_runs SET status=?,finished_at=?,heartbeat_at=?,
      current_stage=?,error=?,metadata_json=? WHERE id=?`)
      .run(clean(status) || 'completed', timestamp, timestamp, clean(status) || 'completed',
        clean(error), JSON.stringify(nextMetadata), run.id);
    this.db.prepare(`INSERT INTO automation_run_events
      (run_id,workflow,stage,status,message,details_json,created_at)
      VALUES(?,?,'finished',?,?,?,?)`)
      .run(run.id, run.workflow, clean(status) || 'completed', clean(error), JSON.stringify(nextMetadata), timestamp);
    return this.get(run.id);
  }
}
