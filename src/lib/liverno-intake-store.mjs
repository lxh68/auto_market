import crypto from 'node:crypto';
import { getDomain } from 'tldts';
import { AppError } from './errors.mjs';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

function root(value) {
  return getDomain(String(value || '').toLowerCase(), { allowPrivateDomains: true }) || '';
}

function websiteRoot(value) {
  try {
    const url = new URL(String(value || ''));
    return url.protocol === 'https:' ? root(url.hostname) : '';
  } catch {
    return '';
  }
}

function validate(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      payload.contractVersion !== 1 || payload.source !== 'liverno' ||
      !UUID.test(String(payload.sourceId || ''))) {
    throw new AppError('Liverno 交接标识无效', { status: 400, code: 'INVALID_LIVERNO_HANDOFF' });
  }
  const company = payload.company;
  const domain = String(company?.domain || '').toLowerCase().trim();
  const name = String(company?.name || '').trim();
  if (!domain || domain !== root(domain) || !name || name.length > 240 ||
      payload.qualification?.status !== 'qualified' ||
      payload.qualification?.qualified !== true ||
      payload.qualification?.review_required === true ||
      !Number.isInteger(payload.score) || payload.score < 65 || payload.score > 100 ||
      !['A', 'B'].includes(payload.grade) ||
      payload.websiteEvidence?.status !== 'fetched' ||
      websiteRoot(payload.websiteEvidence.final_url) !== domain) {
    throw new AppError('Liverno 客户尚未满足交接条件', {
      status: 422, code: 'LIVERNO_NOT_QUALIFIED',
    });
  }
  return { ...payload, sourceId: payload.sourceId.toLowerCase(),
    company: { ...company, name, domain } };
}

function summary(row) {
  if (!row) return null;
  return {
    source: 'liverno', sourceId: row.source_id, receiptId: row.receipt_id,
    status: 'received', receivedAt: row.received_at,
  };
}

export class LivernoIntakeStore {
  constructor({ db }) {
    this.db = db;
    db.exec(`
      CREATE TABLE IF NOT EXISTS liverno_leads (
        source_id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL UNIQUE,
        domain TEXT NOT NULL UNIQUE,
        company_name TEXT NOT NULL,
        payload_hash TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS liverno_leads_received
        ON liverno_leads(received_at DESC);
    `);
  }

  receive(input) {
    const payload = validate(input);
    const payloadJson = JSON.stringify(canonical(payload));
    const hash = crypto.createHash('sha256').update(payloadJson).digest('hex');
    const existing = this.db.prepare('SELECT * FROM liverno_leads WHERE source_id=?').get(payload.sourceId);
    if (existing) {
      if (existing.payload_hash !== hash) {
        throw new AppError('同一 Liverno 企业的交接资料已发生变化', {
          status: 409, code: 'LIVERNO_HANDOFF_CHANGED',
        });
      }
      return summary(existing);
    }
    const existingDomain = this.db.prepare('SELECT source_id FROM liverno_leads WHERE domain=?')
      .get(payload.company.domain);
    if (existingDomain) {
      throw new AppError('该企业域名已由另一 Liverno 记录移交', {
        status: 409, code: 'LIVERNO_DOMAIN_CONFLICT',
      });
    }
    try {
      this.db.prepare(`INSERT INTO liverno_leads
        (source_id,receipt_id,domain,company_name,payload_hash,payload_json,received_at)
        VALUES (?,?,?,?,?,?,?)`).run(
        payload.sourceId, crypto.randomUUID(), payload.company.domain,
        payload.company.name, hash, payloadJson, new Date().toISOString(),
      );
    } catch (error) {
      if (String(error.message).includes('UNIQUE constraint failed: liverno_leads.domain')) {
        throw new AppError('该企业域名已由另一 Liverno 记录移交', {
          status: 409, code: 'LIVERNO_DOMAIN_CONFLICT',
        });
      }
      throw error;
    }
    return summary(this.db.prepare('SELECT * FROM liverno_leads WHERE source_id=?').get(payload.sourceId));
  }

  get(sourceId) {
    return summary(this.db.prepare('SELECT * FROM liverno_leads WHERE source_id=?')
      .get(String(sourceId || '').toLowerCase()));
  }

  list({ limit = 100 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 500);
    return this.db.prepare('SELECT * FROM liverno_leads ORDER BY received_at DESC LIMIT ?')
      .all(safeLimit).map((row) => ({
        ...summary(row), companyName: row.company_name, domain: row.domain,
        score: JSON.parse(row.payload_json).score,
        grade: JSON.parse(row.payload_json).grade,
      }));
  }
}
