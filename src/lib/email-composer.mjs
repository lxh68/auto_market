function escapeHtml(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function normalizeWebsite(value) {
  const candidate = String(value || '').trim();
  if (!candidate) return '';
  try {
    const url = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`);
    if (!['http:', 'https:'].includes(url.protocol)) return '';
    return url.toString();
  } catch {
    return '';
  }
}

function websiteLabel(value) {
  const website = normalizeWebsite(value);
  if (!website) return '';
  const url = new URL(website);
  return `${url.hostname}${url.pathname === '/' ? '' : url.pathname}`.replace(/\/$/, '');
}

export function getPublicSignature(sales) {
  return {
    teamName: sales.teamName,
    email: sales.email,
    companyName: sales.companyName,
    website: normalizeWebsite(sales.website),
    websiteLabel: websiteLabel(sales.website),
    backgroundUrl: normalizeWebsite(sales.signatureBackgroundUrl),
  };
}

export function buildEmailSignatureHtml(sales) {
  const signature = getPublicSignature(sales);
  const teamName = escapeHtml(signature.teamName);
  const email = escapeHtml(signature.email);
  const website = escapeHtml(signature.website);
  const websiteText = escapeHtml(signature.websiteLabel);
  const background = escapeHtml(signature.backgroundUrl);

  return `
<table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;border-collapse:collapse;font-family:Calibri,Arial,sans-serif">
  <tr>
    <td width="600" height="280" background="${background}" style="width:600px;height:280px;padding:0;vertical-align:top;background-color:#fff;background-image:url('${background}');background-position:center;background-repeat:no-repeat;background-size:600px 280px">
      <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="600" style="width:600px;height:280px;border-collapse:collapse">
        <tr>
          <td height="42" colspan="2" style="height:42px;font-size:0;line-height:0">&nbsp;</td>
        </tr>
        <tr>
          <td width="46" style="width:46px;font-size:0;line-height:0">&nbsp;</td>
          <td style="padding:0;vertical-align:top">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse">
              <tr>
                <td width="4" height="24" style="width:4px;height:24px;background-color:#36a656;font-size:0;line-height:0">&nbsp;</td>
                <td style="padding:0 0 0 12px;color:#111;font-size:19px;line-height:24px;font-weight:700;white-space:nowrap">${teamName}</td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td height="26" colspan="2" style="height:26px;font-size:0;line-height:0">&nbsp;</td>
        </tr>
        <tr>
          <td width="62" style="width:62px;font-size:0;line-height:0">&nbsp;</td>
          <td style="padding:0;vertical-align:top">
            <table role="presentation" cellpadding="0" cellspacing="0" border="0" style="border-collapse:collapse;color:#4d565c;font-size:13px;line-height:20px">
              <tr>
                <td width="58" style="width:58px;padding:0;color:#4d565c;font-weight:700">Email</td>
                <td style="padding:0"><a href="mailto:${email}" style="color:#288f49;font-weight:600;text-decoration:none">${email}</a></td>
              </tr>
              <tr>
                <td width="58" style="width:58px;padding:0;color:#4d565c;font-weight:700">Website</td>
                <td style="padding:0"><a href="${website}" target="_blank" style="color:#288f49;font-weight:600;text-decoration:none">${websiteText}</a></td>
              </tr>
            </table>
          </td>
        </tr>
        <tr>
          <td height="148" colspan="2" style="height:148px;font-size:0;line-height:0">&nbsp;</td>
        </tr>
      </table>
    </td>
  </tr>
</table>`.trim();
}

export function buildEmailHtml({ body, sales }) {
  const message = escapeHtml(body).replaceAll('\n', '<br>');
  return `<!doctype html><html><body style="margin:0;padding:0;background:#fff"><div style="padding:20px;color:#252b2f;font-family:Calibri,Arial,sans-serif;font-size:15px;line-height:1.6"><div style="max-width:680px">${message}</div><div style="height:16px;line-height:16px">&nbsp;</div>${buildEmailSignatureHtml(sales)}</div></body></html>`;
}

function stripGeneratedGreeting(body) {
  return String(body || '')
    .trim()
    .replace(/^dear\s+[^,\n]{1,120},?\s*/i, '')
    .trim();
}

function renderMessageParagraphs(body) {
  return stripGeneratedGreeting(body)
    .split(/\n\s*\n|\r?\n/)
    .map((paragraph) => paragraph.trim())
    .filter(Boolean)
    .map((paragraph) => `<p style="margin:0 0 14px">${escapeHtml(paragraph)}</p>`)
    .join('');
}

function templateGreeting({ customer, contact }) {
  const name = String(contact?.name || '').trim();
  const company = String(customer?.companyName || '').trim();
  return name || company ? `Dear ${name || `${company} Team`},` : 'Dear Team,';
}

/**
 * Production first-touch layout. The AI supplies only the personalized copy;
 * the surrounding structure stays consistent with the approved template preview.
 */
export function buildFirstTouchEmailHtml({ body, sales, customer = {}, contact = {} }) {
  const signature = buildEmailSignatureHtml(sales);
  const greeting = escapeHtml(templateGreeting({ customer, contact }));
  const companyName = escapeHtml(customer.companyName || 'your company');
  const country = escapeHtml(customer.country || 'your market');
  const logoUrl = escapeHtml(normalizeWebsite(sales.logoUrl));
  const message = renderMessageParagraphs(body);

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f3f6f4;color:#252b2f;font-family:Calibri,Arial,sans-serif">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;background:#f3f6f4">
      <tr><td align="center" style="padding:20px 10px">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="640" style="width:640px;max-width:100%;border-collapse:collapse;background:#fff">
          <tr>
            <td style="padding:17px 34px;background:#fff;border-bottom:1px solid #dbe6e1">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse">
                <tr>
                  <td style="vertical-align:middle">${logoUrl ? `<img src="${logoUrl}" width="190" alt="KULON Electronics" style="display:block;width:190px;max-width:100%;height:auto;border:0">` : '<strong style="font-size:28px;line-height:32px;color:#082f4c">KULON</strong>'}</td>
                  <td align="right" style="vertical-align:middle;font-size:11px;line-height:16px;color:#557169">MEAN WELL POWER SUPPLY SOLUTIONS</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr>
            <td style="padding:27px 34px 30px;background:#113d35;color:#fff">
              <p style="margin:0 0 10px;font-size:12px;line-height:18px;color:#a9e1bd">MEAN WELL KULON TEAM</p>
              <p style="margin:0;font-size:27px;line-height:32px;font-weight:700;color:#fff">Power supply sourcing<br><span style="color:#a9e1bd">with a practical local team</span></p>
              <p style="margin:14px 0 0;font-size:14px;line-height:22px;color:#e0f0e7">We help distributors, integrators and project buyers find suitable MEAN WELL solutions and move enquiries forward.</p>
            </td>
          </tr>
          <tr><td style="height:5px;background:#45a66f;font-size:0;line-height:0">&nbsp;</td></tr>
          <tr>
            <td style="padding:30px 34px 10px;font-size:15px;line-height:1.6">
              <p style="margin:0 0 18px;font-size:17px;font-weight:700;color:#113d35">${greeting}</p>
              <p style="margin:0 0 18px;color:#586267">A practical starting point for ${companyName} in ${country}.</p>
              ${message}
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;margin:24px 0 20px;background:#f0f7f2">
                <tr>
                  <td width="33%" style="width:33%;padding:16px 10px;border-right:1px solid #d5e7dc"><strong style="display:block;color:#113d35;font-size:16px;line-height:20px">MEAN WELL</strong><span style="display:block;color:#66736d;font-size:11px;line-height:17px">product-focused support</span></td>
                  <td width="33%" style="width:33%;padding:16px 10px;border-right:1px solid #d5e7dc"><strong style="display:block;color:#113d35;font-size:20px;line-height:20px">3000+</strong><span style="display:block;color:#66736d;font-size:11px;line-height:17px">partners worldwide</span></td>
                  <td width="34%" style="width:34%;padding:16px 10px"><strong style="display:block;color:#113d35;font-size:16px;line-height:20px">1 team</strong><span style="display:block;color:#66736d;font-size:11px;line-height:17px">from enquiry to shipment</span></td>
                </tr>
              </table>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;margin:0 0 22px;background:#fff;border-left:4px solid #45a66f">
                <tr><td style="padding:13px 16px 4px;font-size:15px;font-weight:700;color:#113d35">What you can expect</td></tr>
                <tr><td style="padding:0 16px 13px;font-size:12px;line-height:19px;color:#66736d">Clear model information &nbsp;·&nbsp; Responsive quotation support &nbsp;·&nbsp; Practical communication for international orders</td></tr>
              </table>
              <p style="margin:0 0 20px">May I send you a short selection for your current industrial or lighting applications?</p>
              <p style="margin:0 0 24px"><a href="mailto:${escapeHtml(sales.email)}?subject=MEAN%20WELL%20product%20selection" style="display:inline-block;padding:11px 18px;background:#45a66f;color:#fff;text-decoration:none;font-weight:700">Discuss a product selection</a></p>
            </td>
          </tr>
          <tr><td style="padding:0 34px 28px">${signature}</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`.trim();
}
