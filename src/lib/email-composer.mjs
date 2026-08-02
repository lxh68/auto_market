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
