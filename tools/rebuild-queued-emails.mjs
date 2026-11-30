#!/usr/bin/env node
/**
 * P4/P5 一次性重建排队积压邮件（默认 dry-run 只报告；--apply 才写库）。
 *
 * 做什么：对所有 status=queued/retry 的营销任务，用「当前模板」重渲染 html/text——
 *   补正文退订行（P5）、隐藏价格（P4）、市场句改大区（P2）、称呼清洗（P1）——
 *   只改内容列（updateQueuedContent 仅允许 queued/retry），排期/评分/draft_json 原样保留。
 *
 * 退订密钥一致性：.env 没有 UNSUBSCRIBE_TOKEN_SECRET 时，运行进程回退 AUTOMATION_TOKEN，
 *   而正式进程的 AUTOMATION_TOKEN 由启动器从 ~/.config/kulon/controlled-automation.token 注入。
 *   所以本脚本先读同一个令牌文件覆盖 process.env.AUTOMATION_TOKEN，保证重建出的退订链接与正式一致。
 *
 * 出箱扫描（报告不拦截）：重建结果里若仍含价格/国家词（来自旧提示词生成的 AI 正文残留），
 *   逐条列出，供人工决定是否改写；缺退订行同样列出（退订地址未配置时豁免）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig } from '../src/config.mjs';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { UnsubscribeLink } from '../src/lib/unsubscribe-link.mjs';
import {
  buildFirstTouchEmailHtml,
  buildFirstTouchEmailText,
  buildSecondTouchEmailHtml,
  buildSecondTouchEmailText,
} from '../src/lib/email-composer.mjs';
import { PRICE_LEAK_PATTERN, detectCountryMention } from '../src/services/marketing-service.mjs';

const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apply = process.argv.includes('--apply');

const tokenPath = path.join(os.homedir(), '.config/kulon/controlled-automation.token');
if (fs.existsSync(tokenPath)) {
  process.env.AUTOMATION_TOKEN = fs.readFileSync(tokenPath, 'utf8').trim();
}

process.chdir(projectRoot);
const config = createConfig({ envFile: path.join(projectRoot, '.env') });
const store = new MarketingStore({
  databasePath: path.resolve(projectRoot, config.marketing.databasePath),
});
const unsubscribe = new UnsubscribeLink({
  secret: config.unsubscribe?.tokenSecret || '',
  publicBaseUrl: config.unsubscribe?.publicBaseUrl || '',
  salesEmail: config.sales?.email || '',
  path: config.unsubscribe?.path || '/api/public/unsubscribe',
});

const CAMPAIGNS = [
  { campaign: 'initial_outreach_v1', touch: 1 },
  { campaign: 'second_touch_v1', touch: 2 },
  { campaign: 'third_touch_v1', touch: 3 },
];

function normalizeTokens(value) {
  return String(value || '').replace(/\?t=[A-Za-z0-9_-]{8,}/g, '?t=TOKEN');
}

function rebuildJob(job, touch) {
  const draft = job.draft || {};
  const products = Array.isArray(draft?.pricing?.products) ? draft.pricing.products : [];
  const priceListDate = draft?.pricing?.priceListDate || '';
  const unsubscribeUrl = unsubscribe.urlFor(job.email);
  const customer = {
    companyName: job.companyName,
    country: job.country,
    countryEnglish: draft.country,
    industry: draft.industry,
  };
  const contact = { name: job.contactName, email: job.email };
  if (touch === 1) {
    if (!cleanText(draft.emailBody)) return null;
    const input = {
      body: draft.emailBody,
      sales: config.sales,
      customer,
      contact,
      pricedProducts: products,
      priceListDate,
      unsubscribeUrl,
      region: draft.region || '',
      showPrices: false,
    };
    return {
      subject: job.subject,
      htmlContent: buildFirstTouchEmailHtml(input),
      textContent: buildFirstTouchEmailText(input),
    };
  }
  const input = {
    sales: config.sales,
    customer,
    contact,
    draft,
    pricedProducts: products.slice(0, 4),
    priceListDate,
    unsubscribeUrl,
    touchNumber: touch,
    showPrices: false,
  };
  return {
    subject: job.subject,
    htmlContent: buildSecondTouchEmailHtml(input),
    textContent: buildSecondTouchEmailText(input),
  };
}

function cleanText(value) {
  return value === undefined || value === null ? '' : String(value).trim();
}

const totals = {
  scanned: 0, changed: 0, unchanged: 0, skippedNoBody: 0,
  priceLeak: 0, countryLeak: 0, missingUnsubscribe: 0,
};
const details = [];
const perCampaign = new Map();

for (const { campaign, touch } of CAMPAIGNS) {
  const bucket = { scanned: 0, changed: 0, unchanged: 0, skipped: 0 };
  perCampaign.set(campaign, bucket);
  for (const status of ['queued', 'retry']) {
    for (const job of store.listCampaignJobs(campaign, { status })) {
      totals.scanned += 1;
      bucket.scanned += 1;
      const rebuilt = rebuildJob(job, touch);
      if (!rebuilt) {
        totals.skippedNoBody += 1;
        bucket.skipped += 1;
        details.push(`- ${job.id}（${campaign} / ${job.email}）跳过：draft_json 无 emailBody，无法重渲染`);
        continue;
      }
      // 出箱扫描：只扫自由文本（主题+纯文本版），模板静态文案由测试守护。
      const scanText = `${rebuilt.subject}\n${rebuilt.textContent}`;
      const priceHit = PRICE_LEAK_PATTERN.test(scanText);
      const countryHit = detectCountryMention(scanText, {
        companyName: job.companyName,
        contactName: job.contactName,
        country: job.country,
      });
      const missingUnsubscribe = Boolean(config.unsubscribe?.publicBaseUrl) && !/unsubscribe here/i.test(scanText);
      if (priceHit) totals.priceLeak += 1;
      if (countryHit) totals.countryLeak += 1;
      if (missingUnsubscribe) totals.missingUnsubscribe += 1;
      if (priceHit || countryHit || missingUnsubscribe) {
        details.push(`- ${job.id}（${campaign} / ${job.email}）残留：价格=${priceHit ? 'Y' : 'N'} 国家=${countryHit || '-'} 退订行=${missingUnsubscribe ? '缺' : 'OK'}`);
      }
      const changed = job.subject !== rebuilt.subject
        || normalizeTokens(job.htmlContent) !== normalizeTokens(rebuilt.htmlContent)
        || normalizeTokens(job.textContent) !== normalizeTokens(rebuilt.textContent);
      if (!changed) {
        totals.unchanged += 1;
        bucket.unchanged += 1;
        continue;
      }
      if (apply) {
        // draft 原样传回，避免 updateQueuedContent 把 draft_json 清成 {}。
        store.updateQueuedContent(job.id, { ...rebuilt, draft: job.draft || {} });
      }
      totals.changed += 1;
      bucket.changed += 1;
    }
  }
}

const mode = apply ? 'APPLY（已写库）' : 'DRY-RUN（未写库，加 --apply 执行）';
console.log(`# 排队积压邮件重建 · ${mode}`);
console.log(`扫描 ${totals.scanned} 封：需重建 ${totals.changed} / 已是当前模板 ${totals.unchanged} / 无正文跳过 ${totals.skippedNoBody}`);
for (const [campaign, bucket] of perCampaign) {
  console.log(`- ${campaign}：扫描 ${bucket.scanned}，重建 ${bucket.changed}，未变 ${bucket.unchanged}，跳过 ${bucket.skipped}`);
}
console.log(`出箱扫描（重建结果）：价格残留 ${totals.priceLeak}，国家残留 ${totals.countryLeak}，缺退订行 ${totals.missingUnsubscribe}`);
if (details.length) {
  console.log('\n明细：');
  for (const line of details) console.log(line);
} else {
  console.log('出箱扫描无残留。');
}
