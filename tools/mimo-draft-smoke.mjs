// MiMo 顶班起草质量冒烟（2026-10-29，一次性验证工具，不进生产链路）：
// 取孚盟真实客户 + 联系人 → DraftService.generateFromData 真 MiMo 调用 →
// 用生产同款校验（validateDraft / draftQuality 出箱守卫 / 词数）判定质量，并完整打印邮件供人工审读。
// 用法：node tools/mimo-draft-smoke.mjs [customerId]
import { createConfig } from '../src/config.mjs';
import { FumengClient } from '../src/lib/fumeng-client.mjs';
import { MiMoClient } from '../src/lib/mimo-client.mjs';
import { DraftService } from '../src/services/draft-service.mjs';
import { draftQuality, PRICE_LEAK_PATTERN, detectCountryMention } from '../src/services/marketing-service.mjs';

const config = createConfig();
if (config.draftProvider !== 'mimo') {
  console.error(`当前 DRAFT_PROVIDER=${config.draftProvider}，冒烟需要 .env 里 DRAFT_PROVIDER=mimo`);
  process.exit(1);
}

const fumeng = new FumengClient(config.fumeng);
const mimo = new MiMoClient(config.mimo);
const drafts = new DraftService({ fumeng, openai: mimo, sales: config.sales });

const wantedId = String(process.argv[2] || '').trim();
let customer;
if (wantedId) {
  customer = await fumeng.getCustomer(wantedId);
} else {
  const listed = await fumeng.listCustomers({ size: 20 });
  const items = Array.isArray(listed) ? listed : listed?.items || listed?.data || [];
  customer = items.find((item) => item.companyName && (item.website || item.industry)) || items[0];
  if (customer?.id) customer = await fumeng.getCustomer(customer.id);
}
if (!customer?.id) {
  console.error('孚盟没有取到可用客户');
  process.exit(1);
}

const contacts = await fumeng.listContacts(customer.id);
const contact = contacts.find((item) => item.email) || {};
if (!contact.email) {
  console.error(`客户 ${customer.id} 没有带邮箱的联系人`);
  process.exit(1);
}

console.log(`冒烟客户：${customer.companyName}（${customer.id}）| 联系人：${contact.name || '-'} <${contact.email}>`);
console.log(`起草通道：mimo ${config.mimo.model} | thinking=${config.mimo.draft.thinkingEnabled} max_completion_tokens=${config.mimo.draft.maxCompletionTokens}\n`);

const startedAt = Date.now();
const bundle = await drafts.generateFromData({ customer, contact, researchWebsite: false });
const elapsedMs = Date.now() - startedAt;
const draft = bundle.draft;

// 生产同款质量闸门（含 P2 国家词 / P4 价格守卫）
const quality = draftQuality({
  enrichment: {
    contact: { email: contact.email, name: contact.name, jobRole: contact.jobRole },
    confidence: 0,
    emailVerified: false,
    source: 'fumeng',
  },
  draft,
  autoApproveScore: config.marketing.autoApproveScore,
  showPrices: config.marketing.emailPricesVisible,
  customer: { ...customer, contactName: contact.name },
  contentGuardEnabled: config.marketing.outboxContentGuardEnabled,
});

const body = String(draft.emailBody || '');
const bodyWords = body.split(/\s+/).filter(Boolean).length;
const countryHit = detectCountryMention(`${draft.emailSubject}\n${body}`, { ...customer, contactName: contact.name });
const priceHit = PRICE_LEAK_PATTERN.test(`${draft.emailSubject}\n${body}`);
const hasChinese = /[一-鿿鿿㐀-䶿]/.test(body);

const summary = {
  延迟毫秒: elapsedMs,
  调试: draft.debug,
  qualified: draft.qualified,
  customerType: draft.customerType,
  region: draft.region,
  industry: draft.industry,
  正文词数: bodyWords,
  目标词数区间: '120-190（生产闸门 70-230）',
  价格泄漏: priceHit,
  国家词命中: countryHit || '无',
  中文残留: hasChinese,
  生产质量闸门: {
    approved: quality.approved,
    score: quality.score,
    issues: quality.issues,
    warnings: quality.warnings,
  },
  recommendedProducts: draft.recommendedProducts,
};
console.log('=== 摘要 ===');
console.log(JSON.stringify(summary, null, 2));
console.log('\n=== 邮件主题 ===');
console.log(draft.emailSubject);
console.log('\n=== 邮件正文 ===');
console.log(body);
console.log('\n=== 个性化备注 ===');
console.log(JSON.stringify(draft.personalizationNotes, null, 2));
console.log('\n=== 风险标记 ===');
console.log(JSON.stringify(draft.riskFlags, null, 2));
