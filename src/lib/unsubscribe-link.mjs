import crypto from 'node:crypto';

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

/**
 * 公共邮箱域名：这些域名不代表"一家公司"，绝不能因为一个人退订
 * 就把同域名的其他联系人一起停掉（否则一个 gmail 退订会误杀所有 gmail 收件人）。
 */
const PUBLIC_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'yahoo.com', 'yahoo.co.uk', 'ymail.com',
  'hotmail.com', 'hotmail.co.uk', 'outlook.com', 'live.com', 'msn.com',
  'aol.com', 'icloud.com', 'me.com', 'mac.com',
  'protonmail.com', 'proton.me', 'gmx.com', 'gmx.de', 'web.de', 'mail.ru',
  'yandex.ru', 'zoho.com', 'qq.com', '163.com', '126.com', 'sina.com',
  'foxmail.com', 'yeah.net', 'aliyun.com',
]);

export function splitEmailDomain(value) {
  const normalized = clean(value).toLowerCase();
  const atIndex = normalized.lastIndexOf('@');
  if (atIndex < 0 || atIndex === normalized.length - 1) return '';
  return normalized.slice(atIndex + 1);
}

export function isPublicMailDomain(domain) {
  return PUBLIC_MAIL_DOMAINS.has(clean(domain).toLowerCase());
}

/**
 * 退订链接与 List-Unsubscribe 头（F1 / P02）。
 *
 * 设计要点：
 *  1. token 是「加密后的邮箱」(AES-256-GCM)，不是明文、也不是可枚举的自增 id。
 *     链接里不含邮箱地址，避免把客户邮箱暴露在 URL / 日志 / Referer 里。
 *  2. 未配置密钥或公网地址时 enabled=false，自动降级为纯 mailto 退订，
 *     绝不会发出一个点不开的 https 链接。
 *  3. GET 只展示确认页、不写库（企业安全网关会预取邮件内所有链接）；
 *     真正的退订动作只由 POST 触发 —— 这是本模块之外服务端路由的职责。
 */
export class UnsubscribeLink {
  constructor({ secret = '', publicBaseUrl = '', salesEmail = '', path = '/api/public/unsubscribe' } = {}) {
    this.publicBaseUrl = clean(publicBaseUrl).replace(/\/+$/, '');
    this.salesEmail = clean(salesEmail).toLowerCase();
    this.path = path;
    this.secret = clean(secret);
    this.key = this.secret ? crypto.createHash('sha256').update(this.secret).digest() : null;
  }

  get enabled() {
    return Boolean(this.key && this.publicBaseUrl);
  }

  /** 把邮箱加密成不可读、不可伪造的 token。无密钥时返回 ''。 */
  encode(emailAddress) {
    const normalized = clean(emailAddress).toLowerCase();
    if (!this.key || !normalized.includes('@')) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, iv);
    const ciphertext = Buffer.concat([cipher.update(normalized, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64url');
  }

  /** 还原 token；被篡改、被截断、密钥不对都返回 null（不抛异常）。 */
  decode(token) {
    const value = clean(token);
    if (!this.key || !value) return null;
    try {
      const raw = Buffer.from(value, 'base64url');
      if (raw.length <= 28) return null; // 12 iv + 16 tag + 至少 1 字节
      // 拒绝非规范编码：base64url 会静默忽略尾部多余字符，若不校验，
      // 攻击者往 token 后面追加字符仍能得到同一封邮件。
      if (raw.toString('base64url') !== value) return null;
      const iv = raw.subarray(0, 12);
      const tag = raw.subarray(12, 28);
      const ciphertext = raw.subarray(28);
      const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, iv);
      decipher.setAuthTag(tag);
      const email = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
      return email.includes('@') ? email.toLowerCase() : null;
    } catch {
      return null;
    }
  }

  /** 完整退订页地址；未启用时返回 ''（调用方应改渲染 mailto 文案）。 */
  urlFor(emailAddress) {
    if (!this.enabled) return '';
    const token = this.encode(emailAddress);
    if (!token) return '';
    return `${this.publicBaseUrl}${this.path}?t=${encodeURIComponent(token)}`;
  }

  mailto() {
    if (!this.salesEmail) return '';
    return `mailto:${this.salesEmail}?subject=unsubscribe`;
  }

  /**
   * Brevo 需要的退订头。
   * 启用一键退订时同时给 https 与 mailto 两个入口，并声明 One-Click；
   * 未启用时只给 mailto（老客户端仍能显示退订入口，但不会谎称支持一键）。
   */
  headersFor(emailAddress) {
    const mailto = this.mailto();
    const httpUrl = this.urlFor(emailAddress);
    const entries = [];
    if (httpUrl) entries.push(`<${httpUrl}>`);
    if (mailto) entries.push(`<${mailto}>`);
    if (!entries.length) return {};
    const headers = { 'List-Unsubscribe': entries.join(', ') };
    if (httpUrl) headers['List-Unsubscribe-Post'] = 'List-Unsubscribe=One-Click';
    return headers;
  }

  /** 判断某邮箱是否属于公共邮箱（决定"同域名连坐"是否适用）。 */
  isPublicAddress(emailAddress) {
    return isPublicMailDomain(splitEmailDomain(emailAddress));
  }
}
