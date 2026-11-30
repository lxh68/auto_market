// 型号匹配四步方案第 4 步：影子回放（只算不发）。
// 对近 N 天被 price_models_insufficient 卡住的排除记录，用真实报价库 + 真实产品图清单
// 重放新选品链（含 2026-11-14 兜底链），统计有多少家现在能凑满首封 6 卡且全部有图。
// 口径：排除记录里 recommendedProducts 全是空数组（AI 当时没给弹药），
// 按最坏口径 industrySeries=[] 重放——连行业配额都不借用，纯靠通用六族兜底。
// 成功判据 = 选满 6 卡 且 每卡图片可用（缺图会卡 product_images_missing，一样发不出去）。
// 用法：node tools/shadow-replay-model-match.mjs [天数=7]
import { DatabaseSync } from 'node:sqlite';
import { loadPriceCatalog } from '../src/lib/price-catalog.mjs';
import { selectEmailProducts } from '../src/services/marketing-service.mjs';

const days = Math.max(1, Number(process.argv[2]) || 7);
const MIN_EMAIL_MODELS = 6;

const catalog = await loadPriceCatalog();
if (!catalog.entries?.length) {
  console.error('报价库不可用：' + catalog.error);
  process.exit(1);
}

const db = new DatabaseSync('/Users/allenlang/n8n项目/.data/marketing.sqlite', { readOnly: true });
const rows = db.prepare(
  "SELECT customer_id, company_name, details_json, created_at FROM marketing_exclusions WHERE reason_code='price_models_insufficient' AND created_at >= datetime('now', ?) ORDER BY created_at DESC",
).all(`-${days} days`);
db.close();

const emailAssets = {
  productImageDirectory: 'public/assets/product-images',
  productImageManifestPath: 'public/assets/product-images/index.json',
  productImagePublicPath: '/product-images',
  allowBaseModelFallback: true,
};

let reachedSix = 0;
let imageComplete = 0;
let pass = 0;
const stillShort = [];

for (const row of rows) {
  let recommendedProducts = [];
  try { recommendedProducts = JSON.parse(row.details_json).recommendedProducts || []; } catch {}
  const products = selectEmailProducts({
    recommendedProducts,
    catalog,
    limit: 8,
    emailAssets,
    industrySeries: [],
  });
  const fullSix = products.length >= MIN_EMAIL_MODELS;
  const allImages = products.length > 0 && products.every((product) => product.imageAvailable);
  if (fullSix) reachedSix += 1;
  if (allImages) imageComplete += 1;
  if (fullSix && allImages) pass += 1;
  else stillShort.push({
    customer: row.company_name,
    at: row.created_at,
    models: products.length,
    images: products.filter((product) => product.imageAvailable).length,
    picked: products.map((product) => product.model).join('/'),
  });
}

const pct = (n) => (rows.length ? ((n / rows.length) * 100).toFixed(1) : '0.0');
console.log(`影子回放（近 ${days} 天 price_models_insufficient，共 ${rows.length} 家，最坏口径 industrySeries=[]）`);
console.log(`凑满 6 卡：${reachedSix} 家（${pct(reachedSix)}%）`);
console.log(`全卡有图：${imageComplete} 家（${pct(imageComplete)}%）`);
console.log(`可发送（6卡+全图）：${pass} 家（${pct(pass)}%）  ← ≥90% 达标线`);
if (stillShort.length) {
  console.log(`\n仍不达标 ${stillShort.length} 家（前 10）：`);
  for (const item of stillShort.slice(0, 10)) {
    console.log(`- ${item.customer} | ${item.at} | ${item.models} 卡 ${item.images} 有图 | ${item.picked || '(空)'}`);
  }
}
console.log(process.argv.includes('--json') ? JSON.stringify({ rows: rows.length, reachedSix, imageComplete, pass }, null, 2) : '');
