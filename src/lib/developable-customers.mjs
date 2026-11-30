// 可开发客户聚合（2026-11-14 拍板）：邮件状态里 打开≥N 或 点击≥N（任一满足）的收件人，
// 拼上客户档案（公司/联系人/国家/孚盟客户ID）与背调联系方式（官网/电话/LinkedIn），
// 供控制台「可开发客户」模块与导出 Excel 共用。纯只读，不写任何库。
//
// 2026-11-19 追加：客户来源（孚盟/ai获客）+ 孚盟归属（业务员/部门/大区）。
// 孚盟客户按 customer_id 从孚盟目录回填；AI 获客不在孚盟建档，业务员/部门标 —，
// 大区用 draft.region 映射到孚盟同一套大区中文名（两套来源口径统一，供按大区分表）。
// 2026-11-19 追加：按用户要求去掉 WhatsApp 列（数据几乎全空，无展示价值）。

import { loadFumengDirectory, aiRegionToArea } from './fumeng-directory.mjs';
import { industryLabel } from './industry-map.mjs';

// 2026-11-23 追加：行业列（放在「官网」后面）。数据源 marketing_jobs.industry_key（17 类英文 key），
// 展示用英文 label（对外口径：只用英文行业名）。空值留空，前端/Excel 显示 —。
export const DEVELOPABLE_COLUMNS = [
  '序号', '公司', '联系人', '邮箱', '国家', '官网', '行业', '电话', 'LinkedIn',
  '打开次数', '点击次数', '最近互动时间(UTC)', '客户来源', '业务员', '部门', '大区', '孚盟客户ID',
];

// 客户来源（2026-11-19 拍板）：customer_id 前缀即来源——`ai:{leadId}` 是 AI 获客影子客户
// （孚盟零痕迹），纯数字是孚盟建档客户主键（key_id）。空/其他标"未知"，不让业务员猜。
export function classifyCustomerSource(customerId) {
  const id = String(customerId || '').trim();
  if (!id) return '未知';
  if (id.startsWith('ai:')) return 'ai获客';
  if (/^\d+$/.test(id)) return '孚盟';
  return '未知';
}

/**
 * @param {{ delivery: { getEngagedRecipients: Function }, marketing: { describeRecipientDirectory: Function },
 *   threshold?: number, fumengDirectory?: Map }} params
 *   fumengDirectory: Map<customerId, {ownerName, deptName, area}>；不传则从 .data/fumeng-directory.json 懒加载。
 * @returns {{ threshold: number, total: number, items: Array<object> }}
 */
export function collectDevelopableCustomers({ delivery, marketing, threshold = 1, fumengDirectory } = {}) {
  const safeThreshold = Math.min(Math.max(Number(threshold) || 1, 1), 9999);
  const engaged = delivery.getEngagedRecipients({
    minOpens: safeThreshold, minClicks: safeThreshold,
  }) || [];
  const directory = marketing.describeRecipientDirectory(engaged.map((row) => row.email)) || new Map();
  const fumengDir = fumengDirectory || loadFumengDirectory();
  const items = engaged.map((row) => {
    const info = directory.get(String(row.email || '').toLowerCase()) || {};
    const customerId = row.customerId || info.customerId || '';
    const source = classifyCustomerSource(customerId);
    const attribution = source === '孚盟' ? (fumengDir.get(String(customerId)) || {}) : {};
    const industryKey = info.industryKey || '';
    return {
      email: row.email,
      companyName: info.companyName || '',
      contactName: info.contactName || '',
      country: info.country || '',
      website: info.website || '',
      // 行业：key 供外部系统对枚举，label 供人工阅读（英文，17 类标准名）。
      industryKey,
      industryLabel: industryKey ? industryLabel(industryKey) : '',
      phone: info.phone || '',
      linkedin: info.linkedin || '',
      openCount: Number(row.openCount || 0),
      clickCount: Number(row.clickCount || 0),
      lastInteractionAt: row.lastInteractionAt || '',
      customerId,
      customerSource: source,
      // 孚盟客户：业务员/部门/大区来自孚盟目录（公海客户即业务员="公海客户"、部门="客户开发部"，如实反映）。
      // AI 获客：不在孚盟建档 → 业务员/部门标 —；大区用 draft.region 映射到孚盟大区体系。
      ownerName: source === '孚盟' ? (attribution.ownerName || '') : '—',
      deptName: source === '孚盟' ? (attribution.deptName || '') : '—',
      area: source === '孚盟'
        ? (attribution.area || '未分区')
        : (source === 'ai获客' ? aiRegionToArea(info.draftRegion) : '未分区'),
    };
  });
  return { threshold: safeThreshold, total: items.length, items };
}

/**
 * 对外读取（2026-11-23 拍板）：我方提供只读 GET 接口，对方系统自己带水位来拉增量，
 * 不需要我方推送、不需要对方接收 URL、不需要定时器与本地水位文件。
 *
 * @param {{ items: Array<object>, since?: string, page?: number, pageSize?: number }} params
 *   since: ISO8601 时间字符串；只返回「最近互动时间 > since」的客户。留空 = 全量基线。
 * @returns {{ mode: 'full'|'incremental', since: string|null, total: number,
 *   page: number, pageSize: number, pageCount: number, customers: Array<object> }}
 *
 * 说明：增量的判据是「最近一次打开/点击时间」（delivery_events.occurred_at 聚合值）。
 * 打开/点击次数增加必然伴随新的互动时间，因此新达标与指标变化都能被 since 捕获；
 * 纯档案字段（公司名/联系人/行业等）变更但没有新互动的，不会被增量带出——
 * 对方如需档案刷新，定期（每 7 天）拉一次不带 since 的全量即可覆盖。
 */
export function buildDevelopableFeed({ items = [], since = '', page, pageSize } = {}) {
  const rawSince = String(since || '').trim();
  const sinceMs = rawSince ? Date.parse(rawSince) : Number.NaN;
  if (rawSince && !Number.isFinite(sinceMs)) {
    throw new TypeError('since 必须是有效的 ISO8601 时间字符串');
  }
  const isIncremental = Number.isFinite(sinceMs);
  const customers = isIncremental
    ? items.filter((item) => {
        const t = Date.parse(item.lastInteractionAt || '');
        return Number.isFinite(t) && t > sinceMs;
      })
    : items.slice();

  const safePage = Math.min(Math.max(Number(page) || 1, 1), 100000);
  const safePageSize = Math.min(Math.max(Number(pageSize) || 200, 1), 2000);
  const start = (safePage - 1) * safePageSize;
  const pageCount = Math.max(Math.ceil(customers.length / safePageSize), 1);
  return {
    mode: isIncremental ? 'incremental' : 'full',
    since: isIncremental ? new Date(sinceMs).toISOString() : null,
    total: customers.length,
    page: safePage,
    pageSize: safePageSize,
    pageCount,
    customers: customers.slice(start, start + safePageSize),
  };
}

/** 导出 Excel 行（与 DEVELOPABLE_COLUMNS 一一对应，序号从 1 开始）。 */
export function developableRows(items = []) {
  return items.map((item, index) => [
    index + 1,
    item.companyName,
    item.contactName,
    item.email,
    item.country,
    item.website,
    item.industryLabel,
    item.phone,
    item.linkedin,
    item.openCount,
    item.clickCount,
    item.lastInteractionAt,
    item.customerSource,
    item.ownerName,
    item.deptName,
    item.area,
    item.customerId,
  ]);
}
