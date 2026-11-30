// 客户满意度问卷服务（2026-11-03 方案 V2：内部定时调度，不接 n8n）
//
// 职责：
//  1) refreshCustomers —— 从孚盟拉"成交"客户（状态 ID=3），过滤海外 + 有邮箱 + 能定时区，幂等入库；
//  2) pickDaily        —— 每个业务日（上海时区）抽 N 个 pending 客户，各自按其当地 9:00–16:00 随机一个分钟点排期，
//                         同时把"模板 × 问卷链接"组合随机定死存库（所以未发送也能预览确切邮件）；
//  3) sendDue          —— 扫到期任务，SMTP（阿里企业邮箱）逐封发送，失败 5 分钟后重试，最多 3 次；
//  4) tick             —— 上面三件事的无状态触发器，进程重启后靠 survey_meta / survey_queue 自动续上。
//
// 停机顺延（V2 §3.3）：到期的任务若已过客户当地窗口、或超过 2 小时没发出去（停机），不补发，
// 重算到下一个工作日的随机窗口，避免"凌晨 3 点给客户发问卷"。

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { businessDayKey } from '../lib/business-day.mjs';
import { AppError } from '../lib/errors.mjs';
import { isInsideSendWindow, isValidTimeZone, resolveCountryCode, resolveTimeZone } from '../lib/scheduling.mjs';
import {
  formLabelAt,
  normalizeFormUrls,
  renderSurveyEmail,
  resolveGreetingName,
  SURVEY_TEMPLATES,
  DEFAULT_SURVEY_FORM_URLS,
  FINAL_SURVEY_SUBJECT,
  FINAL_SURVEY_IMAGES,
  finalGreetingName,
  renderFinalSurveyEmail,
} from '../lib/survey-templates.mjs';

const DAY_MS = 86_400_000;
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function zonedParts(date, timeZone) {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone, hour12: false, weekday: 'short',
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
  }).formatToParts(date);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return {
    year: Number(map.year),
    month: Number(map.month),
    day: Number(map.day),
    hour: Number(map.hour) % 24,
    minute: Number(map.minute),
    weekday: map.weekday,
  };
}

function offsetMinutesAt(date, timeZone) {
  const parts = zonedParts(date, timeZone);
  const asUtc = Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute);
  const base = Math.floor(date.getTime() / 60_000) * 60_000;
  return Math.round((asUtc - base) / 60_000);
}

// 把"客户当地时间"换算成 UTC 瞬时；跨夏令时再校正一次。
function localToUtc({ year, month, day, hour, minute }, timeZone) {
  const guess = Date.UTC(year, month - 1, day, hour, minute);
  const first = guess - offsetMinutesAt(new Date(guess), timeZone) * 60_000;
  const second = guess - offsetMinutesAt(new Date(first), timeZone) * 60_000;
  return new Date(second);
}

export class SurveyService {
  constructor(config, {
    fumeng,
    store,
    logger = console,
    now = () => new Date(),
    rng = Math.random,
    transportFactory = null,
  } = {}) {
    this.config = config;
    this.fumeng = fumeng;
    this.store = store;
    this.logger = logger;
    this.now = now;
    this.rng = rng;
    this.transportFactory = transportFactory;
    this.transport = null;
    this.running = false;
  }

  get settings() {
    return this.config.survey || {};
  }

  // 终版 HTML 模板（2026-11-11 拍板）：templateMode=final（默认）走定稿 HTML 模板；
  // legacy 走旧 3 套纯文本模板（原行为原样保留）。
  get finalMode() {
    return clean(this.settings.templateMode || 'final') !== 'legacy';
  }

  // 终版模板两张公司图（CID 内嵌）：默认 public/assets/survey（CWD 相对，随项目目录走）。
  // 图缺失时降级为无图（alt 文字），不阻断发信。
  finalImageFiles() {
    const dir = path.resolve(clean(this.settings.imageDir) || 'public/assets/survey');
    return FINAL_SURVEY_IMAGES.map((image) => {
      const filePath = path.join(dir, image.file);
      return { ...image, path: filePath, exists: fs.existsSync(filePath) };
    });
  }

  // forSend=true → cid: 内嵌地址 + nodemailer attachments（真实投递）；
  // forSend=false → data URI（浏览器/iframe 预览能直接显示图片，与投递渲染结果一致）。
  renderFinal({ contactName = '', companyName = '', name = '', forSend = false } = {}) {
    const images = this.finalImageFiles();
    const dataUriCache = new Map();
    const imageSrc = forSend
      ? (image) => `cid:${image.cid}`
      : (image) => {
        const file = images.find((item) => item.cid === image.cid);
        if (!file?.exists) return '';
        if (!dataUriCache.has(image.cid)) {
          dataUriCache.set(image.cid, `data:image/jpeg;base64,${fs.readFileSync(file.path).toString('base64')}`);
        }
        return dataUriCache.get(image.cid);
      };
    const email = renderFinalSurveyEmail({
      contactName,
      companyName,
      name,
      pageUrl: this.settings.pageUrl || 'http://114.55.113.138',
      imageSrc,
    });
    return {
      ...email,
      attachments: forSend
        ? images.filter((item) => item.exists).map((item) => ({
          filename: item.file, path: item.path, cid: item.cid,
        }))
        : [],
    };
  }

  formUrls() {
    const configured = normalizeFormUrls(this.settings.formUrls);
    return configured.length ? configured : DEFAULT_SURVEY_FORM_URLS;
  }

  // ---------- 1) 读孚盟成交客户 ----------

  // 孚盟列表接口不支持按状态过滤，但支持 orderBy=cust_state；成交客户整簇聚在头部，
  // 所以按状态倒序翻页 + "整页没有成交客户即停"就能只翻十几页拿到全部成交客户
  // （2026-11-03 实测：634 家 / 14 页 / 6.2 秒）。
  async refreshCustomers({ now = this.now() } = {}) {
    const stateIds = new Set((this.settings.dealWonStateIds || ['3']).map((value) => String(value).trim()));
    const pageSize = 50;
    const maxPages = Math.max(Number(this.settings.maxRefreshPages) || 40, 1);
    const stats = {
      pages: 0, scanned: 0, dealWon: 0, collected: 0,
      domestic: 0, countryUnknown: 0, noTimezone: 0, noEmail: 0, ownDomain: 0,
      added: 0, existing: 0,
    };
    const collected = [];
    let seenDealWon = 0;

    for (let page = 0; page < maxPages; page += 1) {
      const from = page * pageSize;
      const result = await this.fumeng.listCustomers({
        from, size: pageSize, scope: 'private', sortBy: 'state', sortDirection: 'desc',
      });
      stats.pages += 1;
      const items = result.items || [];
      if (!items.length) break;
      stats.scanned += items.length;
      const dealWon = items.filter((item) => stateIds.has(String(item.customerStateId || '')));
      stats.dealWon += dealWon.length;
      if (dealWon.length) seenDealWon += dealWon.length;
      // 已经翻过成交簇（这一页一个成交客户都没有）→ 后面的都是意向/线索，没必要继续翻。
      else if (seenDealWon > 0) break;

      for (const item of dealWon) {
        const country = clean(item.countryEnglish) || clean(item.country);
        const code = resolveCountryCode(country, item.countryCode);
        if (!code) { stats.countryUnknown += 1; continue; }
        if (code === 'CN') { stats.domestic += 1; continue; }
        const timeZone = resolveTimeZone(country, code);
        if (!timeZone || !isValidTimeZone(timeZone)) { stats.noTimezone += 1; continue; }
        const email = clean(item.mainContactEmail).toLowerCase();
        if (!email || !EMAIL_PATTERN.test(email)) { stats.noEmail += 1; continue; }
        if (email.endsWith('@kulon.com')) { stats.ownDomain += 1; continue; }
        collected.push({
          customerId: clean(item.id),
          companyName: clean(item.companyName),
          contactName: clean(item.mainContactName),
          contactEmail: email,
          country,
          countryCode: code,
          timeZone,
          customerStateId: clean(item.customerStateId),
        });
      }

      if (from + pageSize >= Number(result.total || 0)) break;
    }

    stats.collected = collected.length;
    const { added, existing } = this.store.upsertCustomers(collected);
    stats.added = added;
    stats.existing = existing;
    this.store.setMeta('last_refresh_at', now.toISOString());
    this.store.setMeta('last_refresh_summary', JSON.stringify(stats));
    this.store.addEvent('', 'refresh', `扫描 ${stats.scanned} 家 / 成交 ${stats.dealWon} 家 / 入库 ${added} 家（已存在 ${existing}）`);
    return stats;
  }

  // ---------- 2) 每日随机抽选与排期 ----------

  // 在客户当地"工作日 9:00–16:00"里随机取一个分钟点；与已排任务保持 minGapMinutes 间隔。
  // 当天窗口已过（或剩余不足 lead 时间）→ 顺延到下一个工作日，最多看 8 天。
  pickSchedule(record, { from = this.now(), blockedMs = [], attempts = 24 } = {}) {
    const timeZone = clean(record.timeZone);
    if (!timeZone || !isValidTimeZone(timeZone)) return '';
    const startHour = Number(this.settings.sendHourStart ?? 9);
    const endHour = Number(this.settings.sendHourEnd ?? 16);
    const gapMs = Math.max(Number(this.settings.minGapMinutes ?? 5), 0) * 60_000;
    const leadMs = Math.max(Number(this.settings.minLeadMinutes ?? 10), 0) * 60_000;

    for (let dayOffset = 0; dayOffset <= 8; dayOffset += 1) {
      const probe = new Date(from.getTime() + dayOffset * DAY_MS);
      const parts = zonedParts(probe, timeZone);
      if (parts.weekday === 'Sat' || parts.weekday === 'Sun') continue;
      const windowStart = localToUtc({ ...parts, hour: startHour, minute: 0 }, timeZone).getTime();
      const windowEnd = localToUtc({ ...parts, hour: endHour, minute: 0 }, timeZone).getTime();
      const earliest = Math.max(windowStart, from.getTime() + leadMs);
      if (earliest >= windowEnd) continue;
      const spanMinutes = Math.floor((windowEnd - earliest) / 60_000);
      for (let attempt = 0; attempt < attempts; attempt += 1) {
        const minute = Math.floor(this.rng() * (spanMinutes + 1));
        const candidate = earliest + minute * 60_000;
        if (blockedMs.every((blocked) => Math.abs(blocked - candidate) >= gapMs)) {
          return new Date(candidate).toISOString();
        }
      }
      // 窗口太窄挤不下间隔要求：宁可贴近窗口起点也不空一天。
      return new Date(earliest).toISOString();
    }
    return '';
  }

  async pickDaily({ now = this.now() } = {}) {
    const dayKey = businessDayKey(now);
    if (this.store.meta('last_pick_day') === dayKey) {
      return { picked: 0, reason: 'already_picked_today', day: dayKey };
    }
    const limit = Math.max(Number(this.settings.dailySendLimit) || 4, 1);
    const pool = this.store.list({ status: 'pending', limit: 2000 });
    if (!pool.length) {
      this.store.setMeta('last_pick_day', dayKey);
      return { picked: 0, reason: 'pool_empty', day: dayKey };
    }

    // Fisher-Yates：随机抽选，不按入库顺序抽，避免总是同一批国家。
    const shuffled = [...pool];
    for (let index = shuffled.length - 1; index > 0; index -= 1) {
      const swap = Math.floor(this.rng() * (index + 1));
      [shuffled[index], shuffled[swap]] = [shuffled[swap], shuffled[index]];
    }

    const forms = this.formUrls();
    const blocked = this.store
      .list({ status: 'scheduled', limit: 2000 })
      .map((item) => Date.parse(item.scheduledAt))
      .filter((value) => Number.isFinite(value));
    const picked = [];
    const skipped = [];
    for (const record of shuffled) {
      if (picked.length >= limit) break;
      const scheduledAt = this.pickSchedule(record, { from: now, blockedMs: blocked });
      if (!scheduledAt) {
        this.store.markSkipped(record.id, 'timezone_missing');
        skipped.push(record.customerId);
        continue;
      }
      const templateIndex = Math.floor(this.rng() * SURVEY_TEMPLATES.length);
      const formIndex = Math.floor(this.rng() * forms.length);
      if (!this.store.markScheduled(record.id, { scheduledAt, templateIndex, formIndex })) continue;
      blocked.push(Date.parse(scheduledAt));
      picked.push({ customerId: record.customerId, companyName: record.companyName, scheduledAt, templateIndex, formIndex });
    }

    this.store.setMeta('last_pick_day', dayKey);
    this.store.addEvent('', 'pick', `抽选 ${picked.length} 家` + (skipped.length ? `（${skipped.length} 家缺时区已跳过）` : ''));
    return { picked: picked.length, day: dayKey, items: picked, skipped };
  }

  // ---------- 3) 发送 ----------

  async ensureTransport() {
    if (this.transport) return this.transport;
    if (this.transportFactory) {
      this.transport = this.transportFactory();
      return this.transport;
    }
    const smtp = this.settings.smtp || {};
    const user = clean(smtp.user) || clean(this.config.mailbox?.username);
    // 授权码默认复用阿里企业邮箱的 IMAP 授权码（同一账号同一客户端密码）。
    const pass = clean(smtp.pass) || clean(this.config.mailbox?.password);
    if (!user || !pass) return null;
    const { default: nodemailer } = await import('nodemailer');
    this.transport = nodemailer.createTransport({
      host: clean(smtp.host) || 'smtp.qiye.aliyun.com',
      port: Number(smtp.port || 465),
      secure: smtp.secure !== false,
      auth: { user, pass },
    });
    return this.transport;
  }

  render(record) {
    // 终版模板：内容固定（称呼随客户），排期与否只影响 isSample 标注。
    if (this.finalMode) {
      const isSample = record.status === 'pending' || !['scheduled', 'sent', 'failed'].includes(record.status);
      return { ...this.renderFinal({ contactName: record.contactName, companyName: record.companyName }), isSample };
    }
    // pending 状态还没排期 → 用 customerId 哈希给一个"稳定示例组合"，界面上标注示例，
    // 这样"查看邮件"对未发送客户也有内容看，且不会每天变来变去。
    let templateIndex = record.templateIndex;
    let formIndex = record.formIndex;
    let isSample = false;
    if (record.status === 'pending' || !['scheduled', 'sent', 'failed'].includes(record.status)) {
      const digest = crypto.createHash('sha1').update(String(record.customerId || record.id)).digest();
      templateIndex = digest[0] % SURVEY_TEMPLATES.length;
      formIndex = digest[1] % this.formUrls().length;
      isSample = true;
    }
    const email = renderSurveyEmail({
      templateIndex,
      formIndex,
      contactName: record.contactName,
      companyName: record.companyName,
      formUrls: this.formUrls(),
    });
    return { ...email, isSample };
  }

  async sendRecord(record) {
    const transport = await this.ensureTransport();
    if (!transport) throw new Error('SMTP 未配置：缺少发件账号或授权码');
    // 终版模板真实投递走 CID 内嵌（Gmail 等客户端拦截 data URI 图片），预览才用 data URI。
    const email = this.finalMode
      ? this.renderFinal({ contactName: record.contactName, companyName: record.companyName, forSend: true })
      : this.render({ ...record, status: 'scheduled' });
    const smtp = this.settings.smtp || {};
    const senderEmail = clean(smtp.senderEmail) || clean(this.config.mailbox?.username) || 'service@kulon.com';
    const senderName = clean(smtp.senderName) || 'Mean Well Kulon';
    const info = await transport.sendMail({
      from: `"${senderName}" <${senderEmail}>`,
      to: record.contactEmail,
      replyTo: clean(smtp.replyTo) || senderEmail,
      subject: email.subject,
      html: email.html,
      text: email.text,
      attachments: email.attachments || [],
      headers: { 'X-Kulon-Campaign': 'customer-satisfaction-survey' },
    });
    return { messageId: clean(info?.messageId), subject: email.subject, surveyUrl: email.surveyUrl };
  }

  evaluateDue(record, now) {
    const scheduledMs = Date.parse(record.scheduledAt);
    if (!Number.isFinite(scheduledMs)) return 'defer';
    const catchUpMs = Math.max(Number(this.settings.catchUpWindowMinutes ?? 120), 0) * 60_000;
    if (now.getTime() - scheduledMs > catchUpMs) return 'defer';
    if (!isInsideSendWindow(now, record.timeZone, {
      startHour: Number(this.settings.sendHourStart ?? 9),
      endHour: Number(this.settings.sendHourEnd ?? 16),
    })) return 'defer';
    return 'send';
  }

  async sendDue({ now = this.now() } = {}) {
    const due = this.store.listDue({ now: now.toISOString(), limit: 20 });
    const sent = [];
    const failed = [];
    const deferred = [];
    for (const record of due) {
      if (this.evaluateDue(record, now) === 'defer') {
        const nextAt = this.pickSchedule(record, { from: now });
        if (nextAt) this.store.reschedule(record.id, { scheduledAt: nextAt, reason: '错过当地发送窗口，顺延' });
        deferred.push(record.customerId);
        continue;
      }
      try {
        const result = await this.sendRecord(record);
        this.store.markSent(record.id, { sentAt: now.toISOString(), messageId: result.messageId });
        this.store.addEvent(record.customerId, 'sent', `${record.contactEmail} · ${result.messageId}`);
        sent.push({ customerId: record.customerId, email: record.contactEmail, messageId: result.messageId });
      } catch (error) {
        const retryAt = new Date(now.getTime() + Math.max(Number(this.settings.retryDelayMinutes ?? 5), 1) * 60_000).toISOString();
        const verdict = this.store.markAttemptFailed(record.id, {
          error: `${error.code ? `${error.code}: ` : ''}${error.message || error}`,
          retryAt,
          maxAttempts: Math.max(Number(this.settings.maxAttempts) || 3, 1),
        });
        failed.push({ customerId: record.customerId, error: error.message || String(error), status: verdict.status });
        this.logger.warn?.(`[survey] 发送失败 ${record.contactEmail}：${error.message || error}`);
      }
    }
    return { sent, failed, deferred };
  }

  // ---------- 4) tick ----------

  async tick({ now = this.now() } = {}) {
    if (this.settings.enabled !== true) return { skipped: 'disabled' };
    if (this.running) return { skipped: 'already_running' };
    this.running = true;
    const result = { refresh: null, pick: null, send: null, errors: [] };
    try {
      const lastRefresh = this.store.meta('last_refresh_at');
      const intervalMs = Math.max(Number(this.settings.readIntervalDays) || 30, 1) * DAY_MS;
      const stale = !lastRefresh || !Number.isFinite(Date.parse(lastRefresh))
        || now.getTime() - Date.parse(lastRefresh) >= intervalMs;
      if (stale) {
        try {
          result.refresh = await this.refreshCustomers({ now });
        } catch (error) {
          result.errors.push(`refresh: ${error.message}`);
          this.logger.warn?.(`[survey] 同步成交客户失败：${error.message}`);
        }
      }
      try {
        result.pick = await this.pickDaily({ now });
      } catch (error) {
        result.errors.push(`pick: ${error.message}`);
        this.logger.warn?.(`[survey] 抽选排期失败：${error.message}`);
      }
      try {
        result.send = await this.sendDue({ now });
      } catch (error) {
        result.errors.push(`send: ${error.message}`);
        this.logger.warn?.(`[survey] 发送失败：${error.message}`);
      }
      this.store.setMeta('last_tick_at', now.toISOString());
      this.store.setMeta('last_error', result.errors.join(' | '));
      return result;
    } finally {
      this.running = false;
    }
  }

  // 测试邮箱-问卷模式（2026-11-06）：模板 × 问卷链接组合清单（含双方名称），供控制台列出供选择。
  // 终版模式下只有 1 个组合（终版 HTML 模板 + 网页问卷），API 形状保持不变。
  testOptions() {
    const urls = this.formUrls();
    if (this.finalMode) {
      const pageUrl = clean(this.settings.pageUrl) || 'http://114.55.113.138';
      return {
        templates: [{ templateIndex: 0, key: 'final', label: '终版 HTML 模板（2026-11-10）', subject: FINAL_SURVEY_SUBJECT }],
        forms: [{ formIndex: 0, label: '网页问卷', url: pageUrl }],
        combos: [{
          templateIndex: 0, formIndex: 0,
          templateLabel: '终版 HTML 模板（2026-11-10）', formLabel: '网页问卷', surveyUrl: pageUrl,
        }],
      };
    }
    const combos = [];
    for (let templateIndex = 0; templateIndex < SURVEY_TEMPLATES.length; templateIndex += 1) {
      for (let formIndex = 0; formIndex < urls.length; formIndex += 1) {
        combos.push({
          templateIndex,
          formIndex,
          templateLabel: SURVEY_TEMPLATES[templateIndex].label,
          formLabel: formLabelAt(formIndex, urls.length),
          surveyUrl: urls[formIndex],
        });
      }
    }
    return {
      templates: SURVEY_TEMPLATES.map((template, index) => ({
        templateIndex: index, key: template.key, label: template.label, subject: template.subject,
      })),
      forms: urls.map((url, index) => ({ formIndex: index, label: formLabelAt(index, urls.length), url })),
      combos,
    };
  }

  // 试发内容合成（2026-11-06 测试邮箱模块-问卷模式）：返回与 testSend 实际投递完全一致的邮件
  // （同一 render 路径、含 [TEST] 主题前缀），预览与发送共用，保证预览即所发。
  // 终版模式（2026-11-11）：name=Dear 称呼与 ?name= 参数（默认 lxh=测试样例称呼）；
  // html 为 data URI 预览版（浏览器可显示图片），sendHtml + attachments 为 CID 投递版，两者渲染结果一致。
  composeTest({ to, templateIndex = 0, formIndex = 0, name = '' } = {}) {
    const email = clean(to).toLowerCase();
    if (!EMAIL_PATTERN.test(email)) {
      throw new AppError('请填写正确的收件邮箱地址', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const record = {
      customerId: `test:${email}`,
      id: `test:${email}`,
      companyName: 'KULON Test',
      contactName: 'there',
      status: 'scheduled',
      templateIndex: Number(templateIndex) || 0,
      formIndex: Number(formIndex) || 0,
    };
    const emailBody = this.finalMode
      ? this.renderFinal({ name: clean(name) || 'lxh' })
      : this.render(record);
    const sendBody = this.finalMode
      ? this.renderFinal({ name: clean(name) || 'lxh', forSend: true })
      : emailBody;
    return {
      to: email,
      subject: `[TEST] ${emailBody.subject}`,
      templateSubject: emailBody.subject,
      html: emailBody.html,
      sendHtml: sendBody.html,
      attachments: sendBody.attachments || [],
      text: emailBody.text,
      templateIndex: emailBody.templateIndex,
      templateLabel: emailBody.templateLabel,
      formIndex: emailBody.formIndex,
      formLabel: emailBody.formLabel,
      surveyUrl: emailBody.surveyUrl,
    };
  }

  // 试发：发给指定邮箱，走同一套模板与 SMTP，但不进队列、不影响真实客户。
  async testSend({ to, templateIndex = 0, formIndex = 0, name = '' } = {}) {
    const message = this.composeTest({ to, templateIndex, formIndex, name });
    const transport = await this.ensureTransport();
    if (!transport) {
      throw new AppError('SMTP 未配置：缺少发件账号或授权码', {
        status: 409,
        code: 'SURVEY_SMTP_NOT_CONFIGURED',
      });
    }
    const smtp = this.settings.smtp || {};
    const senderEmail = clean(smtp.senderEmail) || clean(this.config.mailbox?.username) || 'service@kulon.com';
    const senderName = clean(smtp.senderName) || 'Mean Well Kulon';
    const info = await transport.sendMail({
      from: `"${senderName}" <${senderEmail}>`,
      to: message.to,
      replyTo: clean(smtp.replyTo) || senderEmail,
      subject: message.subject,
      html: message.sendHtml || message.html,
      text: message.text,
      attachments: message.attachments || [],
      headers: { 'X-Kulon-Campaign': 'customer-satisfaction-survey-test' },
    });
    return {
      to: message.to,
      subject: message.subject,
      templateSubject: message.templateSubject,
      templateLabel: message.templateLabel,
      formLabel: message.formLabel,
      surveyUrl: message.surveyUrl,
      messageId: clean(info?.messageId),
      sentAt: this.now().toISOString(),
      transport: `${clean(smtp.host) || 'smtp.qiye.aliyun.com'}:${Number(smtp.port || 465)}`,
    };
  }
}

export { SURVEY_TEMPLATES, resolveGreetingName };
