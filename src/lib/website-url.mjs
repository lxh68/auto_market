// 官网 URL 清洗（2026-10-30 MiMo 联网背调批）：
// 孚盟 customer.web 与 ai获客 intake 的 website 字段格式不统一（实测：裸域名/带协议/逗号多值/
// 尾部 /# 杂字符/只有 linkedin），MiMo 背调与官网抓取前必须归一。规则（方案附录拍板）：
//   1. 逗号分隔多值 → 取第一个非 linkedin 的值；仅 linkedin 视同无官网（返回 ''）；
//   2. 去锚点（#...）与尾部斜杠（含 "/#" 尾巴）；
//   3. 无协议头自动补 https://；
//   4. 形状校验（URL 可解析、hostname 含点、无空格）；不合格返回 ''（按未传处理，不报错）；
//   5. 长度上限 500 字符（超出截断）。
export function cleanWebsiteUrl(value) {
  let text = value === undefined || value === null ? '' : String(value).trim().slice(0, 500);
  if (!text) return '';
  const parts = text.split(',').map((item) => item.trim()).filter(Boolean);
  const isLinkedIn = (item) => /linkedin\.com/i.test(item);
  const chosen = parts.find((item) => !isLinkedIn(item)) || '';
  if (!chosen) return '';
  let url = chosen.split('#')[0].replace(/\/+$/, '');
  if (!url) return '';
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
  try {
    const parsed = new URL(url);
    if (!parsed.hostname || !parsed.hostname.includes('.') || /\s/.test(parsed.hostname)) return '';
    return url;
  } catch {
    return '';
  }
}
