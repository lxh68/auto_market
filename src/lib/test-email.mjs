import { AppError } from './errors.mjs';
import { buildFirstTouchEmailHtml, buildFirstTouchEmailText } from './email-composer.mjs';

// 测试邮箱模块（2026-10-31）：生成与真实客户首封邮件完全同款的测试邮件——
// 同一模板 buildFirstTouchEmailHtml（产品报价卡/CTA/签名/退订齐全），
// 产品卡由调用方用真实选品函数 selectEmailProducts 从报价库取，验证到达性才有代表性。

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// 测试选品推荐：覆盖报价库主力系列族（各族取一张卡），等价于真实邮件里 AI 推荐的角色
export const TEST_PRODUCT_RECOMMENDATIONS = ['RSP', 'LRS', 'HLG', 'ELG', 'IRM', 'HDR', 'DDR', 'XLG']
  .map((series) => ({ name: `${series} SERIES`, reason: 'test sample' }));

function clean(value, maxLength) {
  const text = String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
  return text.length > maxLength ? text.slice(0, maxLength) : text;
}

export function validateTestEmailInput({ email, name = '', phone = '' }) {
  const to = clean(email, 200).toLowerCase();
  if (!to || !EMAIL_PATTERN.test(to)) {
    throw new AppError('请填写正确的收件邮箱地址', { status: 400, code: 'VALIDATION_ERROR' });
  }
  return { to, name: clean(name, 100), phone: clean(phone, 50) };
}

export function buildTestEmail({
  email, name = '', phone = '', sales,
  pricedProducts = [], priceListDate = '', unsubscribeUrl = '', showPrices = false, region = '',
}) {
  const to = clean(email, 200).toLowerCase();
  const displayName = clean(name, 100);
  const contactPhone = clean(phone, 50);
  // 主题沿用真实首封风格（真实邮件由 AI 按客户公司生成，如
  // "Power supply options for PROFEN systems"）；测试无公司名，用同句式通用版。
  const subject = 'Power supply options for your company';
  const paragraphs = [
    'KULON has been a MEAN WELL authorized distributor for 15 years, supporting OEM and integrator projects across 60+ countries with stable stock and practical technical advice.',
    'We carry the most requested MEAN WELL series in stock and can quote against your target models, quantity and destination within one working day.',
  ];
  if (contactPhone) paragraphs.push(`You can also reach me by phone or WhatsApp at ${contactPhone}.`);
  const body = paragraphs.join('\n\n');
  const contact = { name: displayName };
  const shared = {
    body, sales, customer: {}, contact,
    pricedProducts, priceListDate, unsubscribeUrl, region, showPrices,
  };
  return {
    to,
    name: displayName,
    subject,
    html: buildFirstTouchEmailHtml(shared),
    text: buildFirstTouchEmailText(shared),
  };
}

function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// 预览文档：主题栏 + 与实际发送完全相同的邮件正文（同一次 buildTestEmail 的产物）
export function buildTestEmailDocument(message) {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(message.subject)}</title></head>
<body style="margin:0;background:#eef1f2;font-family:Calibri,Arial,sans-serif">
<div style="padding:14px 20px;background:#17384e;color:#fff;font-size:14px">主题：${escapeHtml(message.subject)} · 收件人：${escapeHtml(message.to)}</div>
${message.html}
</body></html>`;
}
