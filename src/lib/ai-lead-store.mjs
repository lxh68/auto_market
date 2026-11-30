import crypto from 'node:crypto';
import { getDomain } from 'tldts';
import { AppError } from './errors.mjs';
import { CUSTOMER_SOURCES } from './customer-source.mjs';
import { cleanWebsiteUrl } from './website-url.mjs';
import { evaluateLeadName, normalizeCompanyName } from './company-name-guard.mjs';

// AI 获客线索接收库（2026-10-29 一期；2026-10-30 A 阶段扩展四功能）。
// 对外契约（《AI获客线索交接接口文档》）：
//   5 个必给字段 leadId/companyName/domain/contactName/contactEmail，其余可选；
//   幂等（同 leadId 同内容返回原回执）、域名去重（409）、错误码固定
//   INVALID_LEAD(400) / DOMAIN_CONFLICT(409) / LEAD_CHANGED(409) / FORBIDDEN_SOURCE(403，路由层)。
//   2026-10-30 契约变更对齐：对方取消 linkedin 改传 phone（逗号分隔多号码）；linkedin 列保留兼容旧推送。
//   2026-10-31 契约扩展：新增可选 extraEmails（备用邮箱，逗号分隔 string 或数组，仅展示/备用不发信，
//   发信只用 contactEmail 主邮箱）；无有效项时省略键保 payload_hash 幂等。
//   2026-10-30 契约新增可选 website 字段（《AI获客intake新增website字段-接口文档》）：
//   官网 URL 供 MiMo 联网背调二次补全；清洗规则见 website-url.mjs（不传/仅 linkedin 视同未传，回退 https://{domain}）。
//   2026-11-05 契约取消 productInterest（对方不再传）：本系统不落库、不展示、不进业务链路；
//   对方旧代码若仍传则静默忽略（对方文档明示"解析逻辑可保留，忽略即可"）。
//   ⚠️ validate() 返回对象**必须保留该键**：payload_hash = sha256(canonical(validate 全对象))，
//   且该键恒在（缺省值 ''）——删键会改所有存量哈希，对方同内容重推将误报 409 LEAD_CHANGED。
//   故该键仅作幂等指纹材料保留（无法迁移旧哈希：库里只存哈希不存原文，meta 入库前还经 nameGuard 变换）。
// customer.id = `ai:{leadId}` 防撞；来源标识 ai_acquisition 随记录走完全程。
// A 阶段新增（内部四功能，登录鉴权，不进对外契约）：
//   update() 编辑（**不重算 payload_hash**——对方重推原始内容仍幂等返回原回执）
//   remove() 删除（硬删，审计由调用方记 marketing_events）
//   createManual() 手工添加（leadId=`manual:{uuid}`，同校验同查重）
//   markHandoff() 转接状态机：received → pending（批量转接占位）→ handed_off（含结果/错误，可重试）
//   countHandoffsToday() 转接日上限计数（拍板 150/日，单条+批量合计按提交成功计）

const REQUIRED_FIELDS = ['leadId', 'companyName', 'domain', 'contactName', 'contactEmail'];
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HANDOFF_STATUSES = ['received', 'pending', 'handed_off'];

function clean(value, maxLength) {
  const text = value === undefined || value === null ? '' : String(value).trim();
  return maxLength ? text.slice(0, maxLength) : text;
}

function canonical(value) {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
  }
  return value;
}

// 名称体检结果写进 meta_json（2026-11-04 拍板升级为自动改名）：
//   suspect + 有建议名 → 公司名直接用建议名入库，level='renamed'，原名留档（转接不再被拦）；
//   suspect + 无建议名 → 保留原名并标记，转接前需人工确认；
//   ok → 不落任何标记（并清掉历史标记）。
function applyNameGuard(meta, guard, { renamedFrom = '' } = {}) {
  const base = meta && typeof meta === 'object' ? { ...meta } : {};
  delete base.nameGuard;
  if (guard?.level === 'suspect' && renamedFrom) {
    base.nameGuard = {
      level: 'renamed',
      originalCompanyName: renamedFrom,
      suggested: guard.suggested || '',
      reason: guard.reason || '',
      at: new Date().toISOString(),
    };
  } else if (guard?.level === 'suspect') {
    base.nameGuard = {
      level: 'suspect',
      suggested: guard.suggested || '',
      reason: guard.reason || '',
      at: new Date().toISOString(),
    };
  }
  return base;
}

// 域名归一：去协议/路径/www./端口，小写。归一后必须是可注册根域名（acme.com.br），
// 子域名（mail.acme.com）与非域名串一律打回，保证去重键可靠。
function normalizeDomain(value) {
  return clean(value, 300).toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0].split('?')[0].split('#')[0].split(':')[0]
    .replace(/^www\./, '')
    .replace(/\.+$/, '');
}

function invalidLead(message) {
  throw new AppError(message, { status: 400, code: 'INVALID_LEAD' });
}

// 多邮箱（2026-10-31 拍板）：contactEmail=主邮箱（发信对象）不变，extraEmails=备用邮箱仅展示。
// 接收侧兼容"逗号/换行分隔 string"与 string[] 双形态；拍板：含非法邮箱**剔除坏项收下合法项**、
// 去重（含与主邮箱重复剔除）、超 5 个/总长超 500 **截断收下**。返回归一逗号串，无有效项返回 ''。
const EXTRA_EMAILS_MAX_COUNT = 5;
const EXTRA_EMAILS_MAX_LENGTH = 500;

function normalizeExtraEmails(value, primaryEmail = '') {
  if (value === undefined || value === null) return '';
  const parts = (Array.isArray(value) ? value : String(value).split(/[,;\r\n]+/))
    .map((item) => clean(item, 254).toLowerCase())
    .filter((item) => item && EMAIL_PATTERN.test(item));
  const seen = new Set();
  const primary = clean(primaryEmail, 254).toLowerCase();
  if (primary) seen.add(primary);
  const kept = [];
  for (const item of parts) {
    if (seen.has(item)) continue;
    const joined = kept.concat(item).join(',');
    if (kept.length >= EXTRA_EMAILS_MAX_COUNT || joined.length > EXTRA_EMAILS_MAX_LENGTH) break;
    seen.add(item);
    kept.push(item);
  }
  return kept.join(',');
}

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    invalidLead('请求体必须是 JSON 对象');
  }
  const missing = REQUIRED_FIELDS.filter((field) => !clean(input[field]));
  if (missing.length) invalidLead(`缺少必给字段：${missing.join(', ')}`);

  const leadId = clean(input.leadId, 120);
  const companyName = clean(input.companyName, 240);
  const contactName = clean(input.contactName, 200);
  const contactEmail = clean(input.contactEmail, 254).toLowerCase();
  const domain = normalizeDomain(input.domain);

  if (!EMAIL_PATTERN.test(contactEmail)) invalidLead('contactEmail 不是有效邮箱格式');
  if (!domain || getDomain(domain, { allowPrivateDomains: true }) !== domain) {
    invalidLead('domain 必须是小写根域名（如 acme.com.br），不要带 www.、路径或协议头');
  }
  const meta = input.meta === undefined || input.meta === null ? {} : input.meta;
  if (typeof meta !== 'object' || Array.isArray(meta)) invalidLead('meta 必须是 JSON 对象');
  const extraEmails = normalizeExtraEmails(input.extraEmails, contactEmail);

  return {
    leadId,
    companyName,
    domain,
    contactName,
    contactEmail,
    // 不传/无有效备用邮箱时**省略该键**：老 payload 重推的 payload_hash 不变，幂等协议零影响。
    ...(extraEmails ? { extraEmails } : {}),
    country: clean(input.country, 120),
    jobTitle: clean(input.jobTitle, 200),
    linkedin: clean(input.linkedin, 500),
    phone: clean(input.phone, 200),
    website: cleanWebsiteUrl(input.website),
    // 2026-11-05 字段下线：不落库不使用，仅作 payload_hash 幂等指纹材料保留（勿删键，理由见文件头）。
    productInterest: clean(input.productInterest, 2000),
    meta,
  };
}

function receipt(row) {
  if (!row) return null;
  return {
    ok: true,
    leadId: row.lead_id,
    receiptId: row.receipt_id,
    status: row.status,
    receivedAt: row.received_at,
    website: row.website || '',
  };
}

function toRecord(row) {
  if (!row) return null;
  return {
    leadId: row.lead_id,
    customerId: row.customer_id,
    receiptId: row.receipt_id,
    source: row.source,
    sourceLabel: 'ai获客',
    companyName: row.company_name,
    domain: row.domain,
    contactName: row.contact_name,
    contactEmail: row.contact_email,
    extraEmails: row.extra_emails || '',
    country: row.country,
    jobTitle: row.job_title,
    linkedin: row.linkedin,
    phone: row.phone || '',
    website: row.website || '',
    meta: JSON.parse(row.meta_json || '{}'),
    status: row.status,
    handoffAt: row.handoff_at || '',
    handoffError: row.handoff_error || '',
    handoffResult: row.handoff_result ? JSON.parse(row.handoff_result) : null,
    receivedAt: row.received_at,
  };
}

// 转接失败原因（人类可读）：接出 marketing_exclusions 里该客户未解除的最新排除理由
// （AI 公司判断原文，如"判非精准"的完整依据），供界面在"转接失败"旁直接展示。
function attachExcludeReason(db, record) {
  if (!record) return record;
  try {
    const row = db.prepare(`SELECT reason FROM marketing_exclusions
      WHERE customer_id = ? AND resolved_at = '' ORDER BY created_at DESC LIMIT 1`).get(record.customerId);
    return row?.reason ? { ...record, excludeReason: row.reason } : record;
  } catch {
    return record;
  }
}

export class AiLeadStore {
  constructor({ db, nameGuardEnabled = true }) {
    this.db = db;
    // 公司名守卫开关（2026-11-04）：关闭后入口不拒收、不标记，行为回到改造前。
    this.nameGuardEnabled = nameGuardEnabled !== false;
    db.exec(`
      CREATE TABLE IF NOT EXISTS ai_leads (
        lead_id TEXT PRIMARY KEY,
        receipt_id TEXT NOT NULL UNIQUE,
        customer_id TEXT NOT NULL,
        domain TEXT NOT NULL UNIQUE,
        company_name TEXT NOT NULL,
        contact_name TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        country TEXT NOT NULL DEFAULT '',
        job_title TEXT NOT NULL DEFAULT '',
        linkedin TEXT NOT NULL DEFAULT '',
        product_interest TEXT NOT NULL DEFAULT '',
        meta_json TEXT NOT NULL DEFAULT '{}',
        source TEXT NOT NULL DEFAULT 'ai_acquisition',
        status TEXT NOT NULL DEFAULT 'received',
        payload_hash TEXT NOT NULL,
        received_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_leads_received ON ai_leads(received_at DESC);
      CREATE TABLE IF NOT EXISTS ai_lead_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT, lead_id TEXT NOT NULL, event TEXT NOT NULL,
        detail TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS ai_lead_events_lead_idx ON ai_lead_events(lead_id, created_at);
    `);
    // 幂等迁移（2026-10-30 A 阶段）：phone 契约对齐 + 转接状态机字段。
    const columns = new Set(this.db.prepare('PRAGMA table_info(ai_leads)').all().map((item) => item.name));
    for (const [name, ddl] of [
      ['phone', "ALTER TABLE ai_leads ADD COLUMN phone TEXT NOT NULL DEFAULT ''"],
      ['handoff_at', "ALTER TABLE ai_leads ADD COLUMN handoff_at TEXT NOT NULL DEFAULT ''"],
      ['handoff_error', "ALTER TABLE ai_leads ADD COLUMN handoff_error TEXT NOT NULL DEFAULT ''"],
      ['handoff_result', "ALTER TABLE ai_leads ADD COLUMN handoff_result TEXT NOT NULL DEFAULT ''"],
      ['website', "ALTER TABLE ai_leads ADD COLUMN website TEXT NOT NULL DEFAULT ''"],
      ['extra_emails', "ALTER TABLE ai_leads ADD COLUMN extra_emails TEXT NOT NULL DEFAULT ''"],
    ]) {
      if (!columns.has(name)) this.db.exec(ddl);
    }
  }

  receive(input) {
    const payload = validate(input);
    const payloadJson = JSON.stringify(canonical(payload));
    const hash = crypto.createHash('sha256').update(payloadJson).digest('hex');
    const existing = this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get(payload.leadId);
    if (existing) {
      if (existing.payload_hash !== hash) {
        throw new AppError('同一 leadId 重复推送但内容变了，请确认以哪份资料为准', {
          status: 409, code: 'LEAD_CHANGED',
        });
      }
      return receipt(existing);
    }
    const domainRow = this.db.prepare('SELECT lead_id FROM ai_leads WHERE domain = ?').get(payload.domain);
    if (domainRow) {
      throw new AppError(`该域名已由另一条记录移交（leadId=${domainRow.lead_id}），跳过即可`, {
        status: 409, code: 'DOMAIN_CONFLICT',
      });
    }
    // 公司名体检（2026-11-04 拍板）：A 级政府/公共机构入口拒收；B 级可疑名称入库但标记。
    const nameCheck = this.nameGuardEnabled
      ? evaluateLeadName({
          companyName: payload.companyName,
          domain: payload.domain,
          contactEmail: payload.contactEmail,
          contactName: payload.contactName,
          jobTitle: payload.jobTitle,
        })
      : { level: 'ok', reason: '', suggested: '' };
    if (nameCheck.level === 'public_institution') {
      throw new AppError(`拒收入池：${nameCheck.reason}`, { status: 409, code: 'NOT_A_BUSINESS' });
    }
    // 自动改名（2026-11-04 拍板）：可疑名称有建议名时直接采用（归一后与原名相同则不改），
    // 原名留档 meta.nameGuard.originalCompanyName，转接不再被拦。
    let storedCompanyName = payload.companyName;
    let renamedFrom = '';
    if (nameCheck.level === 'suspect' && nameCheck.suggested
      && normalizeCompanyName(nameCheck.suggested) !== normalizeCompanyName(payload.companyName)) {
      renamedFrom = payload.companyName;
      storedCompanyName = nameCheck.suggested;
    }
    try {
      this.db.prepare(`INSERT INTO ai_leads
        (lead_id, receipt_id, customer_id, domain, company_name, contact_name, contact_email, extra_emails,
         country, job_title, linkedin, phone, website, product_interest, meta_json, source, status, payload_hash, received_at)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
        payload.leadId,
        crypto.randomUUID(),
        `ai:${payload.leadId}`,
        payload.domain,
        storedCompanyName,
        payload.contactName,
        payload.contactEmail,
        payload.extraEmails || '',
        payload.country,
        payload.jobTitle,
        payload.linkedin,
        payload.phone,
        payload.website,
        '', // product_interest：2026-11-05 字段下线不落库（列保留兼容存量数据）
        JSON.stringify(canonical(applyNameGuard(payload.meta, nameCheck, { renamedFrom }))),
        CUSTOMER_SOURCES.aiAcquisition,
        'received',
        hash,
        new Date().toISOString(),
      );
    } catch (error) {
      if (String(error.message).includes('UNIQUE constraint failed: ai_leads.domain')) {
        throw new AppError('该域名已由另一条记录移交，跳过即可', {
          status: 409, code: 'DOMAIN_CONFLICT',
        });
      }
      throw error;
    }
    return receipt(this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get(payload.leadId));
  }

  get(leadId) {
    return receipt(this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?')
      .get(clean(leadId, 120)));
  }

  // 控制台"ai获客池"模块列表（A 阶段含转接状态与下游进度）。
  list({ limit = 200 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 200, 1), 500);
    return this.db.prepare('SELECT * FROM ai_leads ORDER BY received_at DESC, rowid DESC LIMIT ?')
      .all(safeLimit)
      .map((row) => attachExcludeReason(this.db, toRecord(row)));
  }

  getRecord(leadId) {
    return attachExcludeReason(this.db, toRecord(this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?')
      .get(clean(leadId, 120))));
  }

  // 自动转接候选（2026-11-14）：只取 received（尚未转接过）按接收时间最旧优先；
  // 转接失败的 handed_off 线索不自动重试（尊重人工判断），由人工在界面重试。
  listReceived({ limit = 50 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
    return this.db.prepare("SELECT * FROM ai_leads WHERE status = 'received' ORDER BY received_at ASC, rowid ASC LIMIT ?")
      .all(safeLimit)
      .map((row) => toRecord(row));
  }

  // 编辑（A 阶段四功能之一）：只改业务字段，**不重算 payload_hash**——
  // 对方按 leadId 重推原始内容仍幂等返回原回执，对方幂等协议零影响。
  update(leadId, fields = {}) {
    const id = clean(leadId, 120);
    const row = this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get(id);
    if (!row) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
    const next = {
      company_name: fields.companyName === undefined ? row.company_name : clean(fields.companyName, 240),
      contact_name: fields.contactName === undefined ? row.contact_name : clean(fields.contactName, 200),
      contact_email: fields.contactEmail === undefined ? row.contact_email : clean(fields.contactEmail, 254).toLowerCase(),
      job_title: fields.jobTitle === undefined ? row.job_title : clean(fields.jobTitle, 200),
      phone: fields.phone === undefined ? row.phone : clean(fields.phone, 200),
      website: fields.website === undefined ? (row.website || '') : cleanWebsiteUrl(fields.website),
      country: fields.country === undefined ? row.country : clean(fields.country, 120),
    };
    if (!next.company_name) invalidLead('companyName 不能为空');
    if (!next.contact_name) invalidLead('contactName 不能为空');
    if (!EMAIL_PATTERN.test(next.contact_email)) invalidLead('contactEmail 不是有效邮箱格式');
    // 多邮箱拍板：编辑同口径（剔除非法/去重/截断）；字段未传保持原值，清空=移除全部备用邮箱。
    next.extra_emails = fields.extraEmails === undefined
      ? (row.extra_emails || '')
      : normalizeExtraEmails(fields.extraEmails, next.contact_email);
    let domain = row.domain;
    if (fields.domain !== undefined) {
      domain = normalizeDomain(fields.domain);
      if (!domain || getDomain(domain, { allowPrivateDomains: true }) !== domain) {
        invalidLead('domain 必须是小写根域名（如 acme.com.br），不要带 www.、路径或协议头');
      }
      const clash = this.db.prepare('SELECT lead_id FROM ai_leads WHERE domain = ? AND lead_id <> ?').get(domain, id);
      if (clash) {
        throw new AppError(`该域名已由另一条记录移交（leadId=${clash.lead_id}）`, {
          status: 409, code: 'DOMAIN_CONFLICT',
        });
      }
    }
    this.db.prepare(`UPDATE ai_leads SET company_name=?, contact_name=?, contact_email=?, extra_emails=?,
      job_title=?, phone=?, website=?, country=?, domain=? WHERE lead_id=?`).run(
      next.company_name, next.contact_name, next.contact_email, next.extra_emails,
      next.job_title, next.phone, next.website, next.country, domain, id,
    );
    // 人工确认改名后清除"名称可疑"标记（2026-11-04）：标记只为提醒人工核对，不是惩罚。
    if (next.company_name !== row.company_name) {
      const meta = JSON.parse(row.meta_json || '{}');
      if (meta.nameGuard) {
        delete meta.nameGuard;
        this.db.prepare('UPDATE ai_leads SET meta_json=? WHERE lead_id=?').run(JSON.stringify(meta), id);
      }
    }
    return this.getRecord(id);
  }

  // 删除（A 阶段折中拍板）：无下游邮件直接删；有邮件由调用方做二次确认（confirm）后删。
  // 硬删 + 审计由调用方记 ai_lead_events（ai_lead_deleted 快照），不通知对方。
  // 审计流水（2026-10-30 修复）：marketing_events.job_id 有指向 marketing_jobs 的强外键且
  // PRAGMA foreign_keys=ON，leadId 写入必炸（实测 FOREIGN KEY constraint failed，曾致删除成功后 500），
  // 故 ai 线索审计走本表，detail 存快照 JSON（如删除前的 record+jobs）。
  addEvent(leadId, event, detail = '') {
    this.db.prepare('INSERT INTO ai_lead_events(lead_id, event, detail, created_at) VALUES (?,?,?,?)')
      .run(clean(leadId, 120), clean(event, 80), clean(detail), new Date().toISOString());
  }

  remove(leadId) {
    const id = clean(leadId, 120);
    const row = this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get(id);
    if (!row) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
    if (row.status === 'pending') {
      throw new AppError('该线索正在批量转接处理中，稍后再试', { status: 409, code: 'HANDOFF_IN_PROGRESS' });
    }
    this.db.prepare('DELETE FROM ai_leads WHERE lead_id = ?').run(id);
    return toRecord(row);
  }

  // 手工添加（线下渠道线索，同校验同查重）：leadId 内部生成 `manual:{uuid}`。
  createManual(input = {}) {
    const payload = validate({ ...input, leadId: `manual:${crypto.randomUUID()}` });
    const domainRow = this.db.prepare('SELECT lead_id FROM ai_leads WHERE domain = ?').get(payload.domain);
    if (domainRow) {
      throw new AppError(`该域名已由另一条记录移交（leadId=${domainRow.lead_id}）`, {
        status: 409, code: 'DOMAIN_CONFLICT',
      });
    }
    // 手工添加同口径体检（2026-11-04）：政府/公共机构直接拒，可疑名称照常入库并标记。
    const nameCheck = this.nameGuardEnabled
      ? evaluateLeadName({
          companyName: payload.companyName,
          domain: payload.domain,
          contactEmail: payload.contactEmail,
          contactName: payload.contactName,
          jobTitle: payload.jobTitle,
        })
      : { level: 'ok', reason: '', suggested: '' };
    if (nameCheck.level === 'public_institution') {
      throw new AppError(`拒收入池：${nameCheck.reason}`, { status: 409, code: 'NOT_A_BUSINESS' });
    }
    // 手工添加同口径自动改名（2026-11-04）：与 intake 一致，原名留档。
    let storedCompanyName = payload.companyName;
    let renamedFrom = '';
    if (nameCheck.level === 'suspect' && nameCheck.suggested
      && normalizeCompanyName(nameCheck.suggested) !== normalizeCompanyName(payload.companyName)) {
      renamedFrom = payload.companyName;
      storedCompanyName = nameCheck.suggested;
    }
    this.db.prepare(`INSERT INTO ai_leads
      (lead_id, receipt_id, customer_id, domain, company_name, contact_name, contact_email, extra_emails,
       country, job_title, linkedin, phone, website, product_interest, meta_json, source, status, payload_hash, received_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
      payload.leadId,
      crypto.randomUUID(),
      `ai:${payload.leadId}`,
      payload.domain,
      storedCompanyName,
      payload.contactName,
      payload.contactEmail,
      payload.extraEmails || '',
      payload.country,
      payload.jobTitle,
      payload.linkedin,
      payload.phone,
      payload.website,
      '', // product_interest：2026-11-05 字段下线不落库（列保留兼容存量数据）
      JSON.stringify(canonical(applyNameGuard(payload.meta, nameCheck, { renamedFrom }))),
      CUSTOMER_SOURCES.aiAcquisition,
      'received',
      crypto.createHash('sha256').update(JSON.stringify(canonical({ ...payload, leadId: 'manual' }))).digest('hex'),
      new Date().toISOString(),
    );
    return this.getRecord(payload.leadId);
  }

  // 转接状态机（A 阶段）：received/pending → handed_off（成功或带错误，均可再点转接重试）。
  markHandoff(leadId, { status = 'handed_off', error = '', result = null, now = new Date() } = {}) {
    const id = clean(leadId, 120);
    if (!HANDOFF_STATUSES.includes(status)) invalidLead(`status 必须是 ${HANDOFF_STATUSES.join('/')}`);
    const row = this.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get(id);
    if (!row) throw new AppError('线索不存在', { status: 404, code: 'NOT_FOUND' });
    this.db.prepare('UPDATE ai_leads SET status=?, handoff_at=?, handoff_error=?, handoff_result=? WHERE lead_id=?')
      .run(status, now.toISOString(), clean(error, 2000),
        result ? JSON.stringify(result) : '', id);
    return this.getRecord(id);
  }

  // 转接日上限（拍板 150/日）：按当日已提交转接（handoff_at 落在今天）的条数计。
  countHandoffsToday(now = new Date()) {
    const start = new Date(now);
    start.setHours(0, 0, 0, 0);
    const row = this.db.prepare('SELECT COUNT(*) AS count FROM ai_leads WHERE handoff_at >= ?')
      .get(start.toISOString());
    return Number(row.count || 0);
  }

  // 崩溃安全：批量转接中途进程重启会留下 pending 死行，超过 staleMs 未完成的落为
  // handed_off + 中断提示（可重新转接），不会永久锁死。
  recoverStalePending({ staleMs = 30 * 60 * 1000, now = new Date() } = {}) {
    const cutoff = new Date(now.getTime() - staleMs).toISOString();
    const rows = this.db.prepare("SELECT lead_id FROM ai_leads WHERE status = 'pending' AND handoff_at < ?")
      .all(cutoff);
    for (const row of rows) {
      this.markHandoff(row.lead_id, {
        status: 'handed_off', error: '批量转接被中断（进程重启），可重新转接',
      });
    }
    return rows.length;
  }
}
