// 补全客户预览：导出 Excel 的列定义与行组装（2026-10-30）。
// Apollo 与 AI 兜底两套列各自完整（用户口径：即使两模块列表字段不同，也各自展示完整字段）。
// 注：person.raw（Apollo API 原始返回 JSON，单条可达百 KB）不进 Excel——单元格上限 32767 字符，
//     该内容在预览页面详情里可完整查看。其余长文本截断到 MAX_CELL 以内。

const MAX_CELL = 30_000;

function clip(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return text.length > MAX_CELL ? `${text.slice(0, MAX_CELL)}…(截断)` : text;
}

function get(obj, path, fallback = '') {
  let cur = obj;
  for (const key of path.split('.')) {
    if (cur === null || cur === undefined) return fallback;
    cur = cur[key];
  }
  return cur === null || cur === undefined ? fallback : cur;
}

function joinList(list, mapper) {
  return (list || []).map(mapper).filter(Boolean).join('; ');
}

// ---------- 共同列（顺序即表头顺序） ----------
const COMMON_HEAD = [
  '公司名', '状态', '置信度', '背调时间', '来源渠道', '错误信息',
  '客户ID', '客户编号', '客户官网', '客户国家', '客户国家(英)', '国家代码',
  '行业', '产品范围', '客户阶段', '客户等级', '最后跟进', '最后跟进内容', '所属人', '入海原因', '客户备注',
  '组织名称', '组织域名', '组织官网', '组织国家', '组织城市', '组织省份', '组织行业', '组织简介', '组织关键词', '组织证据来源',
  '主联系人名', '主联系人邮箱', '主联系人职位', '主联系人来源', '主联系人LinkedIn', '主联系人WhatsApp',
  '补全人员名', '补全人员职位', '补全人员邮箱', '补全人员LinkedIn',
  '邮箱已验证', '联系人数', '全部联系人(名<邮箱> 职位)', '回写变更数', '回写变更内容',
];

function commonRow(run) {
  const det = run.details_json || {};
  const e = det.enrichment || {};
  const customer = e.customer || {};
  const org = e.organization || det.organization || {};
  const contact = e.contact || {};
  const person = e.person || {};
  const changes = run.changes_json || [];
  return [
    clip(run.company_name), clip(run.status), run.confidence ?? '', clip(run.created_at),
    clip(run.research_source), clip(run.error),
    clip(get(customer, 'id', run.customer_id)), clip(customer.billCode), clip(customer.website),
    clip(customer.country), clip(customer.countryEnglish), clip(customer.countryCode),
    clip(customer.industry), clip(customer.productRange), clip(customer.customerStage),
    clip(customer.customerLevel), clip(customer.lastTrackDate), clip(customer.lastTrackInfo),
    clip(customer.ownerName), clip(customer.inSeaReason), clip(customer.remarks),
    clip(org.name), clip(org.domain), clip(org.website), clip(org.country), clip(org.city),
    clip(org.state), clip(org.industry), clip(org.description),
    clip(joinList(org.keywords, (k) => k)), clip(org.evidenceSource),
    clip(contact.name), clip(contact.email), clip(contact.jobRole), clip(contact.emailSource),
    clip(contact.linkedin), clip(contact.whatsapp),
    clip(person.name), clip(person.title), clip(person.email), clip(person.linkedinUrl),
    String(Boolean(e.emailVerified ?? det.emailVerified)), det.contactCount ?? '',
    clip(joinList(e.contacts, (c) => `${c.name || ''} <${c.email || ''}> (${c.jobRole || ''})`)),
    changes.length,
    clip(joinList(changes, (c) => `${c.entity}.${c.field}=${c.value}`)),
  ];
}

// ---------- Apollo 专属列 ----------
const APOLLO_EXTRA_HEAD = [
  'Apollo Org ID', 'Apollo Person ID', '人员邮箱状态(emailStatus)', 'Apollo 匹配置信度',
  '候选人数', '候选来源分布', '写回孚盟状态',
];
function apolloExtraRow(run) {
  const det = run.details_json || {};
  const e = det.enrichment || {};
  const person = e.person || {};
  const cands = e.contactCandidates || [];
  const sourceCount = {};
  for (const c of cands) sourceCount[c.source || '?'] = (sourceCount[c.source || '?'] || 0) + 1;
  return [
    clip(run.apollo_org_id), clip(run.apollo_person_id), clip(person.emailStatus),
    clip(get(person, 'raw.match_confidence')),
    cands.length,
    clip(Object.entries(sourceCount).map(([k, v]) => `${k}×${v}`).join('、')),
    clip(e.writebackApplied ? '已回写' : '未回写'),
  ];
}

// ---------- 兜底专属列 ----------
const FALLBACK_EXTRA_HEAD = [
  '兜底触发原因', '官网抓取成功', '网页搜索人数', '推断邮箱数', '联系人来源分布', '待人工核验数',
];
function fallbackExtraRow(run) {
  const det = run.details_json || {};
  const e = det.enrichment || {};
  const fb = det.fallback || e.fallback || {};
  const sourceCount = {};
  for (const s of det.sources || []) sourceCount[s] = (sourceCount[s] || 0) + 1;
  const needsReview = (e.contactCandidates || []).filter((c) => c.needsReview).length;
  return [
    clip(fb.reason), fb.websiteFetched ? '是' : '否', fb.webPeopleCount ?? '',
    fb.inferredCount ?? '',
    clip(Object.entries(sourceCount).map(([k, v]) => `${k}×${v}`).join('、')),
    needsReview,
  ];
}

/**
 * 生成补全客户预览导出工作簿。
 * @param {'apollo'|'fallback'} source
 * @param {Array<object>} runs enrichment_runs 行（details_json/changes_json 已解析为对象）
 * @returns {{ filename: string, sheets: Array<{name: string, columns: string[], rows: any[][]}> }}
 */
export function buildEnrichmentExport(source, runs) {
  const isApollo = source === 'apollo';
  const columns = isApollo
    ? [...COMMON_HEAD, ...APOLLO_EXTRA_HEAD]
    : [...COMMON_HEAD, ...FALLBACK_EXTRA_HEAD];
  const rows = runs.map((run) => isApollo
    ? [...commonRow(run), ...apolloExtraRow(run)]
    : [...commonRow(run), ...fallbackExtraRow(run)]);
  const date = new Date().toISOString().slice(0, 10);
  return {
    filename: isApollo ? `Apollo补全客户_${date}.xlsx` : `AI补全客户_${date}.xlsx`,
    sheets: [{
      name: isApollo ? 'Apollo补全客户' : 'AI补全客户',
      columns,
      rows,
    }],
  };
}
