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
  const message = renderMessageParagraphs(body);

  return `<!doctype html>
<html lang="en">
  <body style="margin:0;padding:0;background:#f3f6f4;color:#252b2f;font-family:Calibri,Arial,sans-serif">
    <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;background:#f3f6f4">
      <tr><td align="center" style="padding:20px 10px">
        <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="640" style="width:640px;max-width:100%;border-collapse:collapse;background:#fff">
          <tr>
            <td style="padding:22px 28px;background:#113d35;color:#fff">
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="border-collapse:collapse">
                <tr>
                  <td style="font-size:25px;line-height:28px;font-weight:700;letter-spacing:.5px">KULON</td>
                  <td align="right" style="font-size:11px;line-height:16px;letter-spacing:1.2px;color:#cfe8dd">POWER SUPPLY SOLUTIONS</td>
                </tr>
              </table>
            </td>
          </tr>
          <tr><td style="height:5px;background:#45a66f;font-size:0;line-height:0">&nbsp;</td></tr>
          <tr>
            <td style="padding:30px 34px 10px;font-size:15px;line-height:1.6">
              <p style="margin:0 0 18px;font-size:17px;font-weight:700;color:#113d35">${greeting}</p>
              <p style="margin:0 0 18px;color:#586267">A practical starting point for ${companyName} in ${country}.</p>
              ${message}
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;margin:22px 0 18px;background:#f0f7f2;border-left:4px solid #45a66f">
                <tr><td style="padding:13px 16px 4px;font-size:15px;font-weight:700;color:#113d35">Selected price reference</td></tr>
                <tr><td style="padding:0 16px 13px;font-size:12px;color:#66736d">USD / PC &nbsp; · &nbsp; Indicative lead time: 3-5 days</td></tr>
              </table>
              <table role="presentation" cellpadding="0" cellspacing="0" border="0" width="100%" style="width:100%;border-collapse:collapse;font-size:12px;margin-bottom:18px">
                <tr style="background:#113d35;color:#fff"><th align="left" style="padding:9px 8px">Model</th><th align="left" style="padding:9px 8px">USD/PC</th><th align="left" style="padding:9px 8px">EUR/PC</th><th align="left" style="padding:9px 8px">Lead time</th></tr>
                <tr><td style="padding:8px;border-bottom:1px solid #dce7e1">RSP-100-24</td><td style="padding:8px;border-bottom:1px solid #dce7e1">25.35</td><td style="padding:8px;border-bottom:1px solid #dce7e1">23.38</td><td style="padding:8px;border-bottom:1px solid #dce7e1">3-5 days</td></tr>
                <tr style="background:#f7faf8"><td style="padding:8px;border-bottom:1px solid #dce7e1">RSP-150-24</td><td style="padding:8px;border-bottom:1px solid #dce7e1">25.79</td><td style="padding:8px;border-bottom:1px solid #dce7e1">23.78</td><td style="padding:8px;border-bottom:1px solid #dce7e1">3-5 days</td></tr>
                <tr><td style="padding:8px;border-bottom:1px solid #dce7e1">HRP-150-24</td><td style="padding:8px;border-bottom:1px solid #dce7e1">41.02</td><td style="padding:8px;border-bottom:1px solid #dce7e1">37.82</td><td style="padding:8px;border-bottom:1px solid #dce7e1">3-5 days</td></tr>
                <tr style="background:#f7faf8"><td style="padding:8px">NSP-1600-12</td><td style="padding:8px">245.60</td><td style="padding:8px">226.46</td><td style="padding:8px">3-5 days</td></tr>
              </table>
              <p style="margin:0 0 20px;font-size:11px;line-height:17px;color:#78837e">Prices are for reference only and should be reconfirmed before quotation. Final model, stock, lead time and shipping terms are confirmed case by case.</p>
              <p style="margin:0 0 24px"><a href="mailto:${escapeHtml(sales.email)}?subject=Power%20supply%20requirement" style="display:inline-block;padding:11px 18px;background:#45a66f;color:#fff;text-decoration:none;font-weight:700">Reply with your requirement</a></p>
            </td>
          </tr>
          <tr><td style="padding:0 34px 28px">${signature}</td></tr>
        </table>
      </td></tr>
    </table>
  </body>
</html>`.trim();
}
