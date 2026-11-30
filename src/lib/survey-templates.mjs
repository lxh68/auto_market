// 客户满意度问卷邮件模板（2026-11-03 方案 V2/V3 落地）
//
// 设计口径（用户审读拍板）：
// - 署名统一 Mean Well Kulon Electronics Co.,Ltd.（与 kulon.com 发信主体一致，不用 Liverno）；
// - 风格"轻快真诚 + 一点点俏皮"，不做卡通卖萌（收件人是已成交 B2B 客户：采购/工程师/老板）；
// - 标题不放 emoji（易被垃圾邮件过滤器拦），T3 标题末位 1 个 ☕；正文至多 1 个 emoji；不用任何图片；
// - 按钮用品牌绿 #2f6b4f；
// - 匿名问卷：链接原样使用，不做预填参数，因此系统只记"已发送"，不记"谁填了"；
// - 不承诺题目数量/耗时下限（避免与表单实际长度不符）。
//
// 模板与问卷链接是两个独立维度：3 模板 × 3 链接 = 9 种组合，排期时随机定死并存库，
// 这样"查看邮件"对未发送客户也能展示它即将收到的确切内容。

const SIGNATURE = 'Mean Well Kulon Electronics Co.,Ltd.';
const BUTTON_COLOR = '#2f6b4f';
const TABLE_STYLE = "font-family:Arial,'Helvetica Neue',sans-serif;color:#333;line-height:1.7;font-size:14px;";

function button(href, label) {
  return `<p style="text-align:center;margin:28px 0;">
      <a href="${href}" target="_blank" style="display:inline-block;background-color:${BUTTON_COLOR};color:#ffffff;padding:14px 32px;text-decoration:none;border-radius:6px;font-size:16px;font-weight:bold;">${label}</a>
    </p>`;
}

function wrap(inner) {
  return `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="${TABLE_STYLE}">
  <tr><td style="padding:24px;">
${inner}
  </td></tr>
</table>`;
}

export const SURVEY_TEMPLATES = [
  {
    key: 'sincere',
    label: '真诚直白版',
    subject: 'A quick question from Mean Well Kulon — how are we doing?',
    html: wrap(`    <p>Hi {{CUSTOMER_NAME}},</p>
    <p>Thank you for being our customer — we honestly don't take that for granted.</p>
    <p>We'd like to know how we're really doing: our products, our team's professionalism, how quickly we respond, and what we could do better. The honest answers — especially the critical ones — are the ones that actually help us improve. ☕</p>
    ${button('{{SURVEY_URL}}', 'Share your thoughts (2 min)')}
    <p>Every reply is read by a real person here — not a robot, and not a sales script.</p>
    <p>If you'd rather not receive future surveys, just reply and tell us.</p>
    <p>Warm regards,<br>${SIGNATURE}<br>International Business Dept.</p>`),
    text: `Hi {{CUSTOMER_NAME}},

Thank you for being our customer — we honestly don't take that for granted.

We'd like to know how we're really doing: our products, our team's professionalism, how quickly we respond, and what we could do better. The honest answers — especially the critical ones — are the ones that actually help us improve.

Share your thoughts (2 min): {{SURVEY_URL}}

Every reply is read by a real person here — not a robot, and not a sales script.

If you'd rather not receive future surveys, just reply and tell us.

Warm regards,
${SIGNATURE}
International Business Dept.`,
  },
  {
    key: 'friendly',
    label: '老友口吻版',
    subject: 'Two minutes, one honest opinion?',
    html: wrap(`    <p>Hi {{CUSTOMER_NAME}},</p>
    <p>We've been working together for a while now, so we'd like to hear how it's been from your side — what works, what annoys you, and what you wish we did differently.</p>
    <p>No long forms, no login, no sales pitch. Just your honest opinion, in about two minutes.</p>
    ${button('{{SURVEY_URL}}', "Tell us how we're doing")}
    <p>We read every single reply ourselves, and we'll act on what you tell us.</p>
    <p>Prefer not to get these? Just reply and we'll stop.</p>
    <p>Thanks for helping us get better,<br>${SIGNATURE}<br>International Business Dept.</p>`),
    text: `Hi {{CUSTOMER_NAME}},

We've been working together for a while now, so we'd like to hear how it's been from your side — what works, what annoys you, and what you wish we did differently.

No long forms, no login, no sales pitch. Just your honest opinion, in about two minutes:

{{SURVEY_URL}}

We read every single reply ourselves, and we'll act on what you tell us.

Prefer not to get these? Just reply and we'll stop.

Thanks for helping us get better,
${SIGNATURE}
International Business Dept.`,
  },
  {
    key: 'playful',
    label: '极简俏皮版',
    subject: '2 minutes, one small favor ☕',
    html: wrap(`    <p>Hi {{CUSTOMER_NAME}},</p>
    <p>Quick favor: could you spare two minutes to tell us how we're doing?</p>
    <p>Good, bad, or "please fix this" — all of it helps us serve you better.</p>
    ${button('{{SURVEY_URL}}', 'Take the 2-minute survey')}
    <p>That's it. No follow-up sales pitch, promise.</p>
    <p>Thanks!<br>${SIGNATURE}</p>`),
    text: `Hi {{CUSTOMER_NAME}},

Quick favor: could you spare two minutes to tell us how we're doing?

Good, bad, or "please fix this" — all of it helps us serve you better:

{{SURVEY_URL}}

That's it. No follow-up sales pitch, promise.

Thanks!
${SIGNATURE}`,
  },
];

// 三个 Google Forms（开发文档 Q1/Q2/Q3，可用 .env 的 SURVEY_FORM_URLS 覆盖，逗号分隔，最多 3 个）。
// 2026-11-03 实测：三条链接无痕访问均 HTTP 200、渲染真实表单、未关闭、无登录跳转；
// 文档里的 `?usp=publish-editor` 只是"从编辑器打开"的标记，去掉后同样可访问，故此处用干净的 viewform 链接。
export const DEFAULT_SURVEY_FORM_URLS = [
  'https://docs.google.com/forms/d/e/1FAIpQLSeFscEp-RxG3dKDAkiW7CvE731xQS_nBfM8e1VTRzCsHCApZw/viewform',
  'https://docs.google.com/forms/d/e/1FAIpQLSc6n0PJnxjVEc29lJ32CLqGzQFRPv-8GcufVb2NqZkn425Jtw/viewform',
  'https://docs.google.com/forms/d/e/1FAIpQLSdGeAI4Sa4Ydc1eq2BHZcWvPwZKW1PH6Xh4mwAt34_r1dElZg/viewform',
];

// 问卷链接的对外名称（2026-11-06 用户定名，按 index 与 DEFAULT_SURVEY_FORM_URLS 对应；
// .env 覆盖 URL 时名称仍按位置对应，超出 3 个的回落"问卷 N"）。
export const DEFAULT_SURVEY_FORM_LABELS = [
  'Kulon Customer Survey',
  'Kulon Partnership & Support Feedback Survey',
  'Kulon Customer Experience & Recommendation Survey',
];

export function formLabelAt(index, count = DEFAULT_SURVEY_FORM_LABELS.length) {
  const total = Math.max(Number(count) || DEFAULT_SURVEY_FORM_LABELS.length, 1);
  const i = ((Number(index) % total) + total) % total;
  return DEFAULT_SURVEY_FORM_LABELS[i] || `问卷 ${i + 1}`;
}

function clean(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

// 公司名后缀词：命中即认为"这不是人名"，不能写进 "Hi ___,"。
const COMPANY_SUFFIXES = /\b(s\.?a\.?|s\.?r\.?l\.?|s\.?a\.?s\.?|ltd|limited|llc|inc|gmbh|b\.?v\.?|n\.?v\.?|co\.|corp|corporation|company|group|holding|holdings|industries|industry|trading|enterprise|enterprises|import|imports|export|exports|electric|electrical|electronics|technology|technologies|solutions|services|systems|supply|power)\b/i;

// 收件人称呼：只认"像人名"的联系人；孚盟里大量客户的联系人字段直接填的是公司名
// （实测样本 3/3），落进 "Hi Dental Makers SRL," 很怪，所以一律回落 there。
export function resolveGreetingName(contactName, companyName) {
  const name = clean(contactName);
  const company = clean(companyName);
  if (name && name !== company && !COMPANY_SUFFIXES.test(name) && !/\d/.test(name) && name.split(/\s+/).length <= 4) {
    return name;
  }
  return '';
}

export function resolveGreeting(record = {}) {
  return resolveGreetingName(record.contactName, record.companyName) || 'there';
}

export function normalizeFormUrls(input) {
  const list = Array.isArray(input)
    ? input
    : String(input || '').split(',');
  return list.map((value) => clean(value)).filter(Boolean).slice(0, 3);
}

export function renderSurveyEmail({
  templateIndex = 0,
  formIndex = 0,
  contactName = '',
  companyName = '',
  formUrls = DEFAULT_SURVEY_FORM_URLS,
} = {}) {
  const templates = SURVEY_TEMPLATES;
  const template = templates[((Number(templateIndex) % templates.length) + templates.length) % templates.length];
  const urls = normalizeFormUrls(formUrls).length ? normalizeFormUrls(formUrls) : DEFAULT_SURVEY_FORM_URLS;
  const url = urls[((Number(formIndex) % urls.length) + urls.length) % urls.length];
  const greeting = resolveGreeting({ contactName, companyName });
  const fill = (input) => String(input)
    .replaceAll('{{CUSTOMER_NAME}}', greeting)
    .replaceAll('{{SURVEY_URL}}', url);
  return {
    templateIndex: templates.indexOf(template),
    templateKey: template.key,
    templateLabel: template.label,
    formIndex: (Number(formIndex) % urls.length + urls.length) % urls.length,
    formLabel: formLabelAt(formIndex, urls.length),
    surveyUrl: url,
    subject: fill(template.subject),
    html: fill(template.html),
    text: fill(template.text),
  };
}

// ===== 终版 HTML 模板（2026-11-10 拍板版，问卷邮件模板-终版-20261110.html 原样发出）=====
// 口径（2026-11-11 拍板）：
// - 主题固定 Customer Service Review — Mean Well Kulon；
// - Dear 后=称呼：联系人名优先（像人名才用），否则客户名称，都没有落 there（lxh=测试样例称呼）；
// - 两张公司图 CID 内嵌（kulon-banner.jpg 顶栏 / kulon-footer.jpg 结尾，发信走 nodemailer attachments）；
// - Send review 按钮跳网页问卷（SURVEY_PAGE_URL），带 ?name=称呼；
// - 旧 3 套纯文本模板保留在 SURVEY_TEMPLATE_MODE=legacy 分支，不删。
export const FINAL_SURVEY_SUBJECT = 'Customer Service Review — Mean Well Kulon';

export const FINAL_SURVEY_IMAGES = [
  { cid: 'kulon-banner', file: 'kulon-banner.jpg', alt: 'KULON Electronics — Your Reliance Power Partner' },
  { cid: 'kulon-footer', file: 'kulon-footer.jpg', alt: 'KULON Electronics — After-sales Service Department' },
];

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#39;');
}

// 模板 head 里的邮件版式 CSS 原样保留（Outlook 桌面端会降级圆角/渐变，内容仍可读）。
const FINAL_STYLE = `  .mail { max-width: 660px; margin: 0 auto; background: #f6f1e7; border: 1px solid #c9c2b1; border-radius: 10px; overflow: hidden; }
  .banner-img { display: block; width: 100%; height: auto; border: 0; }
  .banner-strip { background: #16324f; text-align: center; padding: 11px 16px; border-bottom: 3px solid #b07d2b; }
  .banner-strip span { color: #e9d9b8; font-size: 11px; letter-spacing: .3em; text-indent: .3em; text-transform: uppercase; }
  .greet { padding: 30px 34px 8px; }
  .greet .dear { font-family: Arial, "Helvetica Neue", sans-serif; font-size: 15px; font-weight: bold; color: #2c3a47; margin: 0 0 14px; text-align: left; }
  .greet p { font-family: Arial, "Helvetica Neue", sans-serif; font-size: 14px; line-height: 1.95; color: #2c3a47; margin: 0 0 12px; text-align: justify; }
  .q-card { background: #fdfaf3; border: 1px solid #ddd2bd; border-radius: 10px; margin: 14px 18px 16px; padding: 24px 26px 20px; }
  .q-title { font-family: Georgia, serif; font-size: 18px; color: #16324f; font-weight: 600; line-height: 1.5; margin: 0 0 18px; }
  .q-num { color: #b07d2b; font-size: 21px; font-weight: 700; margin-right: 8px; }
  .scale { width: 100%; border-collapse: separate; border-spacing: 4px 0; }
  .scale td { width: 10%; text-align: center; }
  .dot { display: inline-block; width: 26px; height: 26px; line-height: 26px; border: 2px solid #c8bd9f; border-radius: 50%; background: #ffffff; color: #8a8168; font-size: 11px; font-weight: bold; }
  .scale-tips { width: 100%; margin-top: 8px; }
  .scale-tips td { font-size: 11px; color: #b3a988; letter-spacing: .04em; padding: 0 2px; }
  .scale-tips td.r { text-align: right; }
  .scale-tips td.l { text-align: left; }
  .letter { background: #fdfaf3; border: 1px solid #ddd2bd; border-radius: 10px; margin: 0 18px 16px; padding: 24px 26px 20px; }
  .letter-label { display: inline-block; background: #16324f; color: #e9d9b8; font-size: 11px; letter-spacing: .22em; padding: 4px 14px; border-radius: 3px; text-transform: uppercase; margin-bottom: 12px; }
  .letter p { margin: 0 0 6px; font-size: 13px; color: #2c3a47; line-height: 1.9; }
  .write-box { margin-top: 12px; border: 1px solid #cfc3a4; border-radius: 6px; background:
      repeating-linear-gradient(transparent, transparent 33px, #eee4cd 34px), #fffdf7;
    height: 118px; }
  .submit-card { background: #fdfaf3; border: 1px solid #ddd2bd; border-radius: 10px; margin: 0 18px 16px; padding: 28px 24px 24px; text-align: center; }
  .btn-send { display: inline-block; background: #16324f; color: #ffffff; font-size: 14px; font-weight: bold; letter-spacing: .16em; text-indent: .16em; text-transform: uppercase; padding: 17px 52px; border-radius: 8px; text-decoration: none; }
  .btn-hint { margin: 13px 0 0; font-size: 12.5px; color: #8a8168; line-height: 1.8; }
  footer { padding: 0; }
  footer .footer-img { display: block; width: 100%; height: auto; border-radius: 0 0 10px 10px; }`;

// 邮件正文块（问卷邮件模板-终版-20261110.html "邮件正文开始/结束"注释之间原样保留），
// 只做四处替换：Dear lxh→{{GREETING}}、两张图 src→{{BANNER_SRC}}/{{FOOTER_SRC}}、按钮 href→{{SURVEY_URL}}。
const FINAL_BODY = `  <div class="mail">

    <img class="banner-img" src="{{BANNER_SRC}}" alt="KULON Electronics — Your Reliance Power Partner">
    <div class="banner-strip"><span>Customer Service Review</span></div>

    <div class="greet">
      <p class="dear">Dear {{GREETING}},</p>
      <p>
        Thank you for the trust and support you have placed in us. To serve you better,
        we would genuinely like to hear your thoughts &mdash; five quick ratings, about 2 minutes.
      </p>
      <p>
        Please click the button below to open our review page, select your scores and submit.
        Thank you very much for your time.
      </p>
    </div>

    <div class="q-card">
      <p class="q-title"><span class="q-num">1.</span>How would you rate our account manager&rsquo;s responsiveness?</p>
      <table class="scale" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><span class="dot">1</span></td><td><span class="dot">2</span></td><td><span class="dot">3</span></td><td><span class="dot">4</span></td><td><span class="dot">5</span></td><td><span class="dot">6</span></td><td><span class="dot">7</span></td><td><span class="dot">8</span></td><td><span class="dot">9</span></td><td><span class="dot">10</span></td>
      </tr></table>
      <table class="scale-tips" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="l">1 = Very dissatisfied</td><td class="r">10 = Very satisfied</td>
      </tr></table>
    </div>

    <div class="q-card">
      <p class="q-title"><span class="q-num">2.</span>How would you rate our account manager&rsquo;s product expertise?</p>
      <table class="scale" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><span class="dot">1</span></td><td><span class="dot">2</span></td><td><span class="dot">3</span></td><td><span class="dot">4</span></td><td><span class="dot">5</span></td><td><span class="dot">6</span></td><td><span class="dot">7</span></td><td><span class="dot">8</span></td><td><span class="dot">9</span></td><td><span class="dot">10</span></td>
      </tr></table>
      <table class="scale-tips" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="l">1 = Very dissatisfied</td><td class="r">10 = Very satisfied</td>
      </tr></table>
    </div>

    <div class="q-card">
      <p class="q-title"><span class="q-num">3.</span>How would you rate our account manager&rsquo;s communication and friendliness?</p>
      <table class="scale" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><span class="dot">1</span></td><td><span class="dot">2</span></td><td><span class="dot">3</span></td><td><span class="dot">4</span></td><td><span class="dot">5</span></td><td><span class="dot">6</span></td><td><span class="dot">7</span></td><td><span class="dot">8</span></td><td><span class="dot">9</span></td><td><span class="dot">10</span></td>
      </tr></table>
      <table class="scale-tips" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="l">1 = Very dissatisfied</td><td class="r">10 = Very satisfied</td>
      </tr></table>
    </div>

    <div class="q-card">
      <p class="q-title"><span class="q-num">4.</span>How would you rate our delivery speed and logistics service?</p>
      <table class="scale" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><span class="dot">1</span></td><td><span class="dot">2</span></td><td><span class="dot">3</span></td><td><span class="dot">4</span></td><td><span class="dot">5</span></td><td><span class="dot">6</span></td><td><span class="dot">7</span></td><td><span class="dot">8</span></td><td><span class="dot">9</span></td><td><span class="dot">10</span></td>
      </tr></table>
      <table class="scale-tips" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="l">1 = Very dissatisfied</td><td class="r">10 = Very satisfied</td>
      </tr></table>
    </div>

    <div class="q-card">
      <p class="q-title"><span class="q-num">5.</span>How would you rate our product quality and technical support?</p>
      <table class="scale" cellpadding="0" cellspacing="0" border="0"><tr>
        <td><span class="dot">1</span></td><td><span class="dot">2</span></td><td><span class="dot">3</span></td><td><span class="dot">4</span></td><td><span class="dot">5</span></td><td><span class="dot">6</span></td><td><span class="dot">7</span></td><td><span class="dot">8</span></td><td><span class="dot">9</span></td><td><span class="dot">10</span></td>
      </tr></table>
      <table class="scale-tips" cellpadding="0" cellspacing="0" border="0"><tr>
        <td class="l">1 = Very dissatisfied</td><td class="r">10 = Very satisfied</td>
      </tr></table>
    </div>

    <div class="letter">
      <span class="letter-label">Suggestions &amp; Comments</span>
      <p>To help us improve our service and support your work better, please share any suggestions or comments &mdash; we read every word:</p>
      <div class="write-box"></div>
    </div>

    <div class="submit-card">
      <a class="btn-send" href="{{SURVEY_URL}}">Send review</a>
      <p class="btn-hint">Click to open the review page &mdash; it takes about 2 minutes.</p>
    </div>

    <footer>
      <img class="footer-img" src="{{FOOTER_SRC}}" alt="KULON Electronics — After-sales Service Department">
    </footer>

  </div>`;

// 纯文本兜底（图片被客户端拦截时的可读版本）；页脚联系方式与 kulon-footer.jpg 图内文字一致。
const FINAL_TEXT_FOOTER = `KULON Electronics — After-sales Service Department
Complaint Hotline: +86 13567100060
Complaint Email: allen@kulon.com
Website: https://meanwell-smps.com
Add: 3rd Floor, Building 1, Future Research & Innovation Park, No.138, Wuchang Avenue, Hangzhou City, Zhejiang Province, China.

Let us establish a more robust collaborative relationship.`;

// 称呼口径（2026-11-11 拍板）：联系人名优先（像人名才用），否则客户名称，都没有落 there。
export function finalGreetingName(contactName, companyName) {
  return resolveGreetingName(contactName, companyName) || clean(companyName) || 'there';
}

// imageSrc：图片地址解析器（cid: 内嵌发信 / data URI 浏览器预览），由调用方注入。
export function renderFinalSurveyEmail({
  contactName = '',
  companyName = '',
  name = '',
  pageUrl = '',
  imageSrc = null,
} = {}) {
  const greeting = clean(name) || finalGreetingName(contactName, companyName);
  const base = clean(pageUrl).replace(/\/$/, '');
  // ?name= 与 Dear 同一口径（模板注解"可带 ?name=客户名称"=Dear 后那个称呼）；落 there 时不预填。
  const displayName = greeting === 'there' ? '' : greeting;
  const surveyUrl = base ? `${base}/?name=${encodeURIComponent(displayName)}` : '';
  const resolveSrc = typeof imageSrc === 'function'
    ? imageSrc
    : (image) => `cid:${image.cid}`;
  const fill = (input) => String(input)
    .replaceAll('{{GREETING}}', escapeHtml(greeting))
    .replaceAll('{{BANNER_SRC}}', resolveSrc(FINAL_SURVEY_IMAGES[0]))
    .replaceAll('{{FOOTER_SRC}}', resolveSrc(FINAL_SURVEY_IMAGES[1]))
    .replaceAll('{{SURVEY_URL}}', escapeHtml(surveyUrl));
  const html = `<html>
<head>
<meta charset="UTF-8">
<style>
  body { margin: 0; padding: 28px 12px 48px; background: #d6d1c5; font-family: Arial, "Helvetica Neue", sans-serif; }
${FINAL_STYLE}
</style>
</head>
<body>
${fill(FINAL_BODY)}
</body>
</html>`;
  const text = `Dear ${greeting},

Thank you for the trust and support you have placed in us. To serve you better, we would genuinely like to hear your thoughts - five quick ratings, about 2 minutes.

Please click the link below to open our review page, select your scores and submit. Thank you very much for your time.

${surveyUrl}

1. How would you rate our account manager's responsiveness? (1 = Very dissatisfied, 10 = Very satisfied)
2. How would you rate our account manager's product expertise? (1 = Very dissatisfied, 10 = Very satisfied)
3. How would you rate our account manager's communication and friendliness? (1 = Very dissatisfied, 10 = Very satisfied)
4. How would you rate our delivery speed and logistics service? (1 = Very dissatisfied, 10 = Very satisfied)
5. How would you rate our product quality and technical support? (1 = Very dissatisfied, 10 = Very satisfied)

Suggestions & comments: to help us improve our service and support your work better, please share any suggestions or comments - we read every word.

${FINAL_TEXT_FOOTER}`;
  return {
    templateIndex: 0,
    templateKey: 'final',
    templateLabel: '终版 HTML 模板（2026-11-10）',
    formIndex: 0,
    formLabel: '网页问卷',
    surveyUrl,
    subject: FINAL_SURVEY_SUBJECT,
    html,
    text,
  };
}
