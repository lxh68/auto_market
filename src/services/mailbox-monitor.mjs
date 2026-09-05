import { ImapFlow } from 'imapflow';
import { simpleParser } from 'mailparser';
import { AppError } from '../lib/errors.mjs';
import { prepareInboundEmailHtml } from '../lib/inbound-email-html.mjs';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

function normalizeEmail(value) {
  return clean(value).replace(/^mailto:/i, '').toLowerCase();
}

function messageIds(parsed) {
  const values = [parsed.inReplyTo, ...(Array.isArray(parsed.references) ? parsed.references : [parsed.references])];
  return [...new Set(values.flatMap((value) => clean(value).split(/\s+/)).filter(Boolean))];
}

function header(parsed, name) {
  return clean(parsed.headers?.get(name));
}

function isoDate(value, fallback = new Date()) {
  const date = value ? new Date(value) : fallback;
  return Number.isNaN(date.getTime()) ? fallback.toISOString() : date.toISOString();
}

function classifyMessage(parsed, fromEmail, matched) {
  const subject = clean(parsed.subject).toLowerCase();
  const body = clean(parsed.text).toLowerCase();
  const localPart = normalizeEmail(fromEmail).split('@')[0];
  const autoSubmitted = header(parsed, 'auto-submitted').toLowerCase();
  const precedence = header(parsed, 'precedence').toLowerCase();
  const bounce = ['mailer-daemon', 'postmaster'].includes(localPart)
    || /delivery[ -]status notification|undeliver(?:ed|able)|mail delivery failed|returned mail/.test(subject);
  if (bounce) return 'bounce';
  const autoReply = (autoSubmitted && autoSubmitted !== 'no')
    || ['bulk', 'junk', 'list', 'auto_reply'].includes(precedence)
    || /out of office|automatic reply|auto(?:matic)?[ -]?reply|autoreply|away from (?:the )?office|vacation reply/.test(subject);
  if (autoReply) return 'auto_reply';
  const optOut = /\b(unsubscribe|remove me|stop emailing|do not contact|not interested)\b/.test(`${subject}\n${body}`);
  if (optOut && matched) return 'opt_out';
  return matched ? 'inquiry' : 'unmatched';
}

function connectionOptions(mailbox) {
  return {
    host: mailbox.host,
    port: mailbox.port,
    secure: mailbox.secure !== false,
    auth: { user: mailbox.username, pass: mailbox.password },
    logger: false,
    disableAutoIdle: true,
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    tls: { minVersion: 'TLSv1.2', servername: mailbox.host },
  };
}

export class MailboxMonitor {
  constructor({ config, inbox, marketing, feishu, imapFactory, parseMessage } = {}) {
    this.config = config;
    this.inbox = inbox;
    this.marketing = marketing;
    this.feishu = feishu;
    this.imapFactory = imapFactory || ((options) => new ImapFlow(options));
    this.parseMessage = parseMessage || simpleParser;
    this.pollPromise = null;
  }

  assertConfigured({ requireEnabled = true } = {}) {
    const mailbox = this.config.mailbox || {};
    if (requireEnabled && mailbox.enabled !== true) {
      throw new AppError('阿里邮箱收件监控尚未开启', { status: 409, code: 'MAILBOX_MONITORING_DISABLED' });
    }
    if (!mailbox.host || !mailbox.port || !mailbox.username || !mailbox.password) {
      throw new AppError('阿里邮箱 IMAP 尚未配置完整', { status: 503, code: 'MAILBOX_CONFIG_INCOMPLETE' });
    }
    return mailbox;
  }

  async testConnection() {
    const mailbox = this.assertConfigured({ requireEnabled: false });
    const client = this.imapFactory(connectionOptions(mailbox));
    try {
      await client.connect();
      const opened = await client.mailboxOpen(mailbox.folder || 'INBOX', { readOnly: true });
      return {
        ok: true,
        mailbox: mailbox.username,
        folder: mailbox.folder || 'INBOX',
        messages: Number(opened?.exists || client.mailbox?.exists || 0),
      };
    } catch (error) {
      throw new AppError(`阿里邮箱 IMAP 连接失败：${error.message}`, {
        status: 502, code: 'MAILBOX_CONNECTION_FAILED',
      });
    } finally {
      try { await client.logout(); } catch { try { client.close(); } catch {} }
    }
  }

  async poll() {
    if (this.pollPromise) return this.pollPromise;
    this.pollPromise = this.runPoll().finally(() => { this.pollPromise = null; });
    return this.pollPromise;
  }

  async runPoll() {
    const mailbox = this.assertConfigured();
    const client = this.imapFactory(connectionOptions(mailbox));
    const mailboxKey = normalizeEmail(mailbox.username);
    let state = this.inbox.getState(mailboxKey);
    let lastUid = Number(state?.lastUid || 0);
    let uidValidity = clean(state?.uidValidity);
    const result = { checked: 0, created: 0, inquiries: 0, autoReplies: 0, bounces: 0, unmatched: 0, synced: 0, failed: 0 };
    try {
      for (const pending of this.inbox.listPendingFeishu({ limit: 100 })) {
        if (await this.syncReplyToFeishu(pending)) result.synced += 1;
        else result.failed += 1;
      }
      await client.connect();
      const opened = await client.mailboxOpen(mailbox.folder || 'INBOX', { readOnly: true });
      const currentUidValidity = clean(opened?.uidValidity || client.mailbox?.uidValidity);
      const highestUid = Math.max(Number(opened?.uidNext || client.mailbox?.uidNext || 1) - 1, 0);
      if (uidValidity && currentUidValidity && uidValidity !== currentUidValidity) lastUid = 0;
      uidValidity = currentUidValidity;
      let uids = [];
      if (lastUid > 0) {
        if (lastUid < highestUid) uids = await client.search({ uid: `${lastUid + 1}:${highestUid}` }, { uid: true });
      } else {
        const since = new Date(Date.now() - Number(mailbox.initialLookbackDays || 30) * 86_400_000);
        uids = await client.search({ since }, { uid: true });
      }
      const maxMessages = Number(mailbox.maxMessagesPerPoll || 200);
      const newUids = [...new Set((uids || []).map(Number).filter((uid) => uid > lastUid))]
        .sort((left, right) => left - right);
      const missingHtml = this.inbox.listMissingHtml({ mailbox: mailboxKey, uidValidity, limit: maxMessages });
      uids = [...new Set([...newUids, ...missingHtml.map((item) => item.uid)])].slice(0, maxMessages);
      if (!uids.length) {
        this.inbox.updateState(mailboxKey, { uidValidity, lastUid: Math.max(lastUid, highestUid), success: true });
        return result;
      }

      for await (const message of client.fetch(uids.join(','), {
        uid: true, envelope: true, source: { start: 0, maxLength: 5_000_000 },
      }, { uid: true })) {
        const uid = Number(message.uid);
        try {
          const parsed = await this.parseMessage(message.source, {
            skipHtmlToText: false, skipTextToHtml: true, skipImageLinks: true,
          });
          const from = parsed.from?.value?.[0] || {};
          const fromEmail = normalizeEmail(from.address);
          const references = messageIds(parsed);
          const match = this.marketing.findSentJobForInbound({ messageIds: references, senderEmail: fromEmail });
          const classification = classifyMessage(parsed, fromEmail, Boolean(match));
          const textBody = clean(parsed.text).slice(0, 20_000);
          const htmlBody = prepareInboundEmailHtml(parsed);
          const preview = textBody.replace(/\s+/g, ' ').slice(0, 600);
          const receivedAt = isoDate(parsed.date || message.envelope?.date);
          const stored = this.inbox.ingest({
            mailbox: mailboxKey, uidValidity, uid, messageId: parsed.messageId,
            inReplyTo: parsed.inReplyTo, references, fromEmail, fromName: from.name,
            subject: parsed.subject, receivedAt, textBody, htmlBody, htmlChecked: true, preview, classification,
            matchMethod: match?.method, marketingJobId: match?.job.id,
            customerId: match?.job.customerId, companyName: match?.job.companyName,
            contactName: match?.job.contactName, feishuRecordId: match?.job.feishuRecordId,
            feishuSyncStatus: ['inquiry', 'opt_out'].includes(classification) && match?.job.feishuRecordId ? 'pending' : '',
          });
          if (['inquiry', 'opt_out'].includes(classification) && match?.job) {
            this.marketing.suppress(fromEmail, classification === 'opt_out' ? 'recipient_opt_out' : 'recipient_replied', 'mailbox_monitor');
            if (stored.created) this.marketing.addEvent(match.job.id, 'inbound_reply_received', clean(parsed.subject));
            if (stored.item.feishuRecordId && stored.item.feishuSyncStatus !== 'synced') {
              if (await this.syncReplyToFeishu(stored.item)) result.synced += 1;
              else result.failed += 1;
            }
          }
          if (stored.created) {
            result.created += 1;
            if (classification === 'inquiry' || classification === 'opt_out') result.inquiries += 1;
            else if (classification === 'auto_reply') result.autoReplies += 1;
            else if (classification === 'bounce') result.bounces += 1;
            else result.unmatched += 1;
          }
          result.checked += 1;
          lastUid = Math.max(lastUid, uid);
          this.inbox.updateState(mailboxKey, { uidValidity, lastUid, success: true });
        } catch (error) {
          result.failed += 1;
          lastUid = Math.max(lastUid, uid);
          this.inbox.updateState(mailboxKey, { uidValidity, lastUid, success: false, error: error.message });
          continue;
        }
      }
      return result;
    } catch (error) {
      this.inbox.updateState(mailboxKey, { uidValidity, lastUid, success: false, error: error.message });
      if (error instanceof AppError) throw error;
      throw new AppError(`阿里邮箱收件失败：${error.message}`, { status: 502, code: 'MAILBOX_POLL_FAILED' });
    } finally {
      try { await client.logout(); } catch { try { client.close(); } catch {} }
    }
  }

  async syncReplyToFeishu(item) {
    if (!item.feishuRecordId || !this.feishu?.updateInboundReply) return true;
    try {
      await this.feishu.updateInboundReply(item.feishuRecordId, {
        status: item.classification === 'opt_out' ? '明确拒绝或要求退订' : '已回复·待人工查看',
        receivedAt: item.receivedAt, subject: item.subject, preview: item.preview,
        nextAction: item.classification === 'opt_out' ? '停止营销并人工确认' : '人工查看客户回复',
      });
      this.inbox.markFeishuSync(item.id, { status: 'synced' });
      return true;
    } catch (error) {
      this.inbox.markFeishuSync(item.id, { status: 'failed', error: error.message });
      return false;
    }
  }
}
