/**
 * P02 退订页面（纯英文、零 JavaScript、内联样式）。
 *
 * 两条硬性约束：
 *  1. 确认页不显示收件人邮箱地址 —— 链接可能被转发、被存进浏览器历史或邮件日志。
 *  2. 不使用任何 JS，因此响应头可以收紧到 `default-src 'none'`，
 *     即使页面被公开访问也没有脚本执行面。
 */

function page(title, body) {
  return `<!doctype html>
<html lang="en">
  <head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${title}</title></head>
  <body style="margin:0;padding:32px 16px;background:#f4f7f6;color:#2e3c40;font-family:Arial,Helvetica,sans-serif">
    <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #dce5e2;padding:32px 28px">
      <p style="margin:0 0 18px;color:#153e34;font-size:13px;font-weight:800;letter-spacing:1px">MEAN WELL KULON</p>
      ${body}
    </div>
  </body>
</html>`;
}

function button(label, href, secondary = false) {
  return `<form method="post" action="${href}" style="margin:0">
        <button type="submit" style="display:inline-block;padding:11px 18px;border:0;font-size:14px;font-weight:700;cursor:pointer;${
  secondary ? 'color:#2e3c40;background:#e3eae7;' : 'color:#fff;background:#18824b;'}">${label}</button>
      </form>`;
}

export function renderConfirmPage({ actionUrl = '' } = {}) {
  return page('Unsubscribe from KULON emails', `
      <h1 style="margin:0 0 14px;font-size:22px;line-height:28px;color:#153e34">Unsubscribe from KULON product emails</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:22px">You are about to stop receiving product and quotation updates from KULON, a MEAN WELL distributor.</p>
      <p style="margin:0 0 22px;font-size:13px;line-height:20px;color:#5f6d68">This only stops our marketing emails. If you already have an open enquiry with us, we will still reply to your messages.</p>
      ${button('Unsubscribe', actionUrl)}
      <p style="margin:22px 0 0;font-size:12px;line-height:18px;color:#8a9490">If you did not request this, just close the page &mdash; nothing changes until you confirm.</p>`);
}

export function renderUnsubscribedPage({ restoreUrl = '', canRestore = true } = {}) {
  return page('Unsubscribed', `
      <h1 style="margin:0 0 14px;font-size:22px;line-height:28px;color:#153e34">You have been unsubscribed</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:22px">You will no longer receive marketing emails from KULON.</p>
      <p style="margin:0 0 22px;font-size:13px;line-height:20px;color:#5f6d68">Emails that were already scheduled have been cancelled. We will still answer any message you send us.</p>
      ${canRestore ? `${button('Undo &mdash; restore my subscription', restoreUrl, true)}
      <p style="margin:18px 0 0;font-size:12px;line-height:18px;color:#8a9490">Changed your mind? You can restore your subscription within 72 hours.</p>` : ''}`);
}

export function renderRestoredPage({ restored = false } = {}) {
  return restored
    ? page('Subscription restored', `
      <h1 style="margin:0 0 14px;font-size:22px;line-height:28px;color:#153e34">Subscription restored</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:22px">You will receive KULON product emails again.</p>
      <p style="margin:0;font-size:13px;line-height:20px;color:#5f6d68">Emails cancelled earlier will not be resent, but future campaigns will include you.</p>`)
    : page('Could not restore', `
      <h1 style="margin:0 0 14px;font-size:22px;line-height:28px;color:#153e34">This link can no longer be used</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:22px">The 72-hour window has passed, or the subscription was already restored.</p>
      <p style="margin:0;font-size:13px;line-height:20px;color:#5f6d68">If you want to hear from us again, simply reply to one of our emails or write to us directly.</p>`);
}

export function renderInvalidPage({ contactEmail = '' } = {}) {
  return page('Invalid unsubscribe link', `
      <h1 style="margin:0 0 14px;font-size:22px;line-height:28px;color:#153e34">This unsubscribe link is not valid</h1>
      <p style="margin:0 0 14px;font-size:14px;line-height:22px">It may be incomplete, already used, or issued under an older configuration.</p>
      <p style="margin:0;font-size:13px;line-height:20px;color:#5f6d68">Please write to ${contactEmail || 'our sales team'} and we will remove your address manually.</p>`);
}
