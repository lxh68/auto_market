import { buildEmailHtml } from '../lib/email-composer.mjs';
import { AppError } from '../lib/errors.mjs';
import { nextSendTime, resolveTimeZone } from '../lib/scheduling.mjs';
import { scorePerson } from './enrichment-service.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function validEmail(value) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(clean(value).toLowerCase());
}

function draftQuality({ enrichment, draft, autoApproveScore }) {
  const issues = [];
  const subject = clean(draft.emailSubject);
  const body = clean(draft.emailBody);
  const wordCount = body.split(/\s+/).filter(Boolean).length;
  if (!draft.qualified) issues.push('客户被 AI 判定为不适合营销');
  if (!draft.compliance?.approved) issues.push(...(draft.compliance?.issues || ['AI 合规检查未通过']));
  if (draft.reviewRequired) issues.push('AI 标记为需要核对');
  if (!subject || subject.length > 100) issues.push('邮件主题为空或过长');
  if (wordCount < 70 || wordCount > 230) issues.push('邮件正文长度不在 70-230 词范围');
  if (/\{\{|\[\s*(name|company|email)\s*\]|<\s*(name|company|email)\s*>/i.test(`${subject}\n${body}`)) {
    issues.push('邮件仍包含未替换占位符');
  }
  if (!validEmail(enrichment.contact?.email)) issues.push('收件邮箱格式无效');
  if (!enrichment.emailVerified) issues.push('收件邮箱未验证');
  if (enrichment.changes?.length && !enrichment.writebackApplied) issues.push('Apollo 新信息尚未回填孚盟');

  let score = Math.round(enrichment.confidence * 0.6);
  if (enrichment.emailVerified) score += 20;
  score += Math.min(scorePerson({
    title: enrichment.contact?.jobRole,
    linkedinUrl: enrichment.contact?.linkedin,
  }), 10);
  if (draft.qualified && draft.compliance?.approved) score += 10;
  score = Math.min(Math.max(score - Math.max(issues.length - 1, 0) * 5, 0), 100);
  return { approved: issues.length === 0 && score >= autoApproveScore, score, issues, wordCount };
}

export class MarketingService {
  constructor({ fumeng, enrichment, drafts, marketing, brevo, config }) {
    this.fumeng = fumeng;
    this.enrichment = enrichment;
    this.drafts = drafts;
    this.marketing = marketing;
    this.brevo = brevo;
    this.config = config;
  }

  async listCandidates({ limit = 10 } = {}) {
    const safeLimit = Math.min(Math.max(Number(limit) || 10, 1), 50);
    const items = [];
    let from = 0;
    let total = Number.POSITIVE_INFINITY;
    let scanned = 0;
    while (items.length < safeLimit && from < total) {
      const result = await this.fumeng.listCustomers({
        from, size: 50, scope: 'public', sortBy: 'lastTrack', sortDirection: 'asc',
      });
      total = Number(result.total || 0);
      scanned += result.items.length;
      for (const customer of result.items) {
        if (!['1', '2'].includes(String(customer.customerStateId || ''))) continue;
        if (this.marketing.hasRecentCustomerActivity(
          customer.id,
          this.config.marketing.companyCooldownDays,
        )) continue;
        items.push(customer);
        if (items.length >= safeLimit) break;
      }
      from += result.items.length;
      if (!result.items.length) break;
    }
    return { total: items.length, scanned, sourceTotal: Number.isFinite(total) ? total : 0, items };
  }

  async prepareCustomer({ customerId, researchWebsite = false } = {}) {
    if (!clean(customerId)) {
      throw new AppError('customerId 不能为空', { status: 400, code: 'VALIDATION_ERROR' });
    }
    const [customer, contacts] = await Promise.all([
      this.fumeng.getCustomer(customerId),
      this.fumeng.listContacts(customerId),
    ]);
    const enrichment = await this.enrichment.enrich(customer, contacts);
    if (enrichment.status !== 'enriched' || !enrichment.contact?.email) {
      return { queued: false, reason: enrichment.status, enrichment };
    }
    if (!this.marketing.canContact({
      customerId: customer.id,
      recipient: enrichment.contact.email,
      cooldownDays: this.config.marketing.companyCooldownDays,
    })) {
      return { queued: false, reason: 'suppressed_or_cooldown', enrichment };
    }

    const bundle = await this.drafts.generateFromData({
      customer: enrichment.customer,
      contact: enrichment.contact,
      researchWebsite,
    });
    const quality = draftQuality({
      enrichment,
      draft: bundle.draft,
      autoApproveScore: this.config.marketing.autoApproveScore,
    });
    const timeZone = resolveTimeZone(enrichment.customer.country, enrichment.organization?.countryCode);
    const jitterMinutes = [...String(customer.id)].reduce((sum, character) => sum + character.charCodeAt(0), 0) % 45;
    const scheduledAt = nextSendTime({
      timeZone,
      startHour: this.config.marketing.sendWindowStartHour,
      endHour: this.config.marketing.sendWindowEndHour,
      jitterMinutes,
    });
    const htmlContent = buildEmailHtml({ body: bundle.draft.emailBody, sales: this.config.sales });
    const textContent = `${bundle.draft.emailBody}\n\n${this.config.sales.teamName}\nEmail: ${this.config.sales.email}\nWebsite: ${this.config.sales.website}`;
    const result = this.marketing.enqueue({
      customerId: customer.id,
      contactId: enrichment.contact.id,
      companyName: customer.companyName,
      contactName: enrichment.contact.name,
      email: enrichment.contact.email,
      country: enrichment.customer.country,
      timeZone,
      subject: bundle.draft.emailSubject,
      htmlContent,
      textContent,
      status: quality.approved ? 'queued' : 'needs_attention',
      score: quality.score,
      scheduledAt,
      apollo: {
        organizationId: enrichment.organization?.id,
        personId: enrichment.person?.id,
        confidence: enrichment.confidence,
        emailVerified: enrichment.emailVerified,
      },
      draft: bundle.draft,
      writeback: { applied: enrichment.writebackApplied, changes: enrichment.changes },
    });
    return { queued: quality.approved, quality, enrichment, ...result };
  }

  async sendDue({ limit = 10 } = {}) {
    if (!this.config.brevo.sendingEnabled) {
      return { reserved: 0, sent: 0, failed: 0, cancelled: 0, skipped: 'sending_disabled', results: [] };
    }
    const jobs = this.marketing.reserveDue({
      limit,
      dailyLimit: this.config.marketing.dailySendLimit,
      now: new Date(),
    });
    const results = [];
    for (const job of jobs) {
      try {
        if (this.marketing.isSuppressed(job.email)) {
          results.push({ id: job.id, status: 'cancelled', reason: 'suppressed' });
          this.marketing.markCancelled(job.id, 'Recipient is suppressed');
          continue;
        }
        const [customer, contacts] = await Promise.all([
          this.fumeng.getCustomer(job.customerId),
          this.fumeng.listContacts(job.customerId),
        ]);
        if (!['1', '2'].includes(String(customer.customerStateId || ''))) {
          this.marketing.markCancelled(job.id, `Customer state changed to ${customer.customerState || customer.customerStateId}`);
          results.push({ id: job.id, status: 'cancelled', reason: 'customer_not_eligible' });
          continue;
        }
        const contact = contacts.find((item) => item.id === job.contactId) ||
          contacts.find((item) => clean(item.email).toLowerCase() === job.email);
        if (!contact) {
          this.marketing.markCancelled(job.id, 'Recipient no longer exists in Fumeng');
          results.push({ id: job.id, status: 'cancelled', reason: 'contact_missing' });
          continue;
        }
        const sent = await this.brevo.send({
          to: job.email,
          toName: job.contactName,
          subject: job.subject,
          htmlContent: job.htmlContent,
          textContent: job.textContent,
          customerId: job.customerId,
          jobId: job.id,
        });
        this.marketing.markSent(job.id, sent.messageId);
        if (this.config.fumeng.writebackEnabled) {
          try {
            await this.fumeng.addEmailFollowup({
              customer, contact, subject: job.subject, sentAt: new Date(), messageId: sent.messageId,
            });
            this.marketing.addEvent(job.id, 'fumeng_followup_created');
          } catch (error) {
            this.marketing.addEvent(job.id, 'fumeng_followup_failed', error.message);
          }
        }
        results.push({ id: job.id, status: 'sent', messageId: sent.messageId });
      } catch (error) {
        const updated = this.marketing.markFailed(job.id, error);
        results.push({ id: job.id, status: updated?.status || 'failed', error: error.message });
      }
    }
    return {
      reserved: jobs.length,
      sent: results.filter((item) => item.status === 'sent').length,
      failed: results.filter((item) => ['failed', 'retry'].includes(item.status)).length,
      cancelled: results.filter((item) => item.status === 'cancelled').length,
      results,
    };
  }
}

export { draftQuality };
