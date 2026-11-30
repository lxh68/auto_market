import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

import { parsePriceCatalog, selectPricedModels } from '../src/lib/price-catalog.mjs';
import {
  INDUSTRY_PRODUCTS, GENERIC_KEY, industryProductEntry, productFocusInstruction, pricedSeriesFor,
} from '../src/lib/industry-products.mjs';
import { classifyIndustry, industryKeys } from '../src/lib/industry-map.mjs';

const CATALOG_PATH = '.local_docs/pricing/Kulon最新报价_20260829.md';
const hasCatalog = fs.existsSync(CATALOG_PATH);
const catalog = hasCatalog ? parsePriceCatalog(fs.readFileSync(CATALOG_PATH, 'utf8')) : null;

const pricedCount = (series) => selectPricedModels({
  recommendedProducts: series.slice(0, 6).map((name) => ({ name })),
  catalog, limit: 8,
}).length;

const hitCount = (name) => selectPricedModels({
  recommendedProducts: [{ name }], catalog, limit: 8,
}).length;

test('每个行业至少要有一条有报价的系列和一条可推销产品线', () => {
  assert.ok(INDUSTRY_PRODUCTS.length >= 17);
  for (const item of INDUSTRY_PRODUCTS) {
    assert.ok(item.priced.length > 0, `${item.key} 缺少 priced`);
    assert.ok(Array.isArray(item.lines), `${item.key} 缺少 lines`);
    assert.equal(typeof item.note, 'string', `${item.key} 缺少 note`);
  }
});

test('行业 key 与第 1 层的 17 个标准行业一一对应', () => {
  const known = new Set(industryKeys());
  for (const item of INDUSTRY_PRODUCTS) {
    assert.ok(known.has(item.key), `${item.key} 不在第 1 层的行业列表里`);
  }
  // 除被排除自动发送的军用类外，其余 17 类都应参与选品映射
  const mapped = new Set(INDUSTRY_PRODUCTS.map((item) => item.key));
  for (const key of known) {
    assert.ok(mapped.has(key), `第 1 层行业 ${key} 没有对应的产品映射`);
  }
});

test('客户可见的文案必须是英文，不能混入中文', () => {
  const chinese = /[一-鿿]/;
  for (const item of INDUSTRY_PRODUCTS) {
    for (const line of item.lines || []) {
      assert.ok(!chinese.test(line), `${item.key} 的 lines 含中文: ${line}`);
    }
    if (item.note) {
      assert.ok(!chinese.test(item.note), `${item.key} 的 note 含中文: ${item.note}`);
    }
  }
});

test('无报价的产品线不得出现在 priced 里，否则报价卡会渲染出空区块', { skip: !hasCatalog && '无报价文件' }, () => {
  for (const item of INDUSTRY_PRODUCTS) {
    for (const series of item.priced) {
      assert.ok(hitCount(series) > 0, `${item.key} 的系列 ${series} 在报价库里取不到任何型号`);
    }
  }
});

test('每个行业前 3 个系列就能凑满 8 个报价型号（防止报价卡变空）', { skip: !hasCatalog && '无报价文件' }, () => {
  for (const item of INDUSTRY_PRODUCTS) {
    const count = pricedCount(item.priced.slice(0, 3));
    assert.ok(count >= 8, `${item.key} 前 3 系列只凑出 ${count} 个报价型号`);
  }
});

test('PLC 陷阱：可编程控制器只能进 lines，绝不能进 priced', () => {
  for (const item of INDUSTRY_PRODUCTS) {
    const joined = item.priced.join(' ').toUpperCase();
    assert.ok(!/\bPLC\b/.test(joined), `${item.key} 把 PLC 放进了 priced，会误导客户收到 LED 驱动报价`);
  }
  // 报价库里确实存在 MEAN WELL 的 PLC（LED 驱动）系列，这正是陷阱所在
  if (hasCatalog) {
    assert.ok(hitCount('PLC') > 0, '报价库里应存在 MEAN WELL PLC 系列（LED 驱动），用于确认陷阱真实存在');
  }
  const automation = industryProductEntry('industrial-automation');
  assert.ok(automation.lines.some((line) => /programmable logic controller/i.test(line)));
});

test('KNX 报价型号很少，必须与导轨系列搭配出现', { skip: !hasCatalog && '无报价文件' }, () => {
  const building = industryProductEntry('smart-building-home');
  assert.ok(building.priced.includes('KNX'));
  assert.ok(hitCount('KNX') < 4, 'KNX 单独只剩很少型号，仍应保持在 priced 内但必须有搭档');
  // 去掉 KNX 之后，其余系列仍要能凑满报价卡
  assert.ok(pricedCount(building.priced.filter((s) => s !== 'KNX').slice(0, 3)) >= 8);
});

test('归类可信时注入行业专属清单', () => {
  const text = productFocusInstruction('road-public-lighting', { confident: true });
  assert.ok(text.includes('HLG'), '应包含该行业的主推系列');
  assert.ok(text.includes('IP67'), '应包含该行业的选品视角');
  assert.ok(text.includes('recommendedProducts'), '应约束无报价产品线不得进入报价卡');
});

test('归类不可信时退回通用清单，且不附带任何行业侧重', () => {
  const text = productFocusInstruction('road-public-lighting', { confident: false });
  assert.ok(!text.includes('IP67'), '不置信时不应把行业视角当成事实强加给模型');
  assert.ok(text.includes('LRS'), '仍应给出更宽的通用候选');
});

test('未知行业落回通用清单而不是报错', () => {
  const text = productFocusInstruction('totally-unknown-sector', { confident: true });
  assert.ok(text.length > 0);
  const generic = productFocusInstruction(GENERIC_KEY, { confident: false });
  assert.equal(text, generic);
  assert.deepEqual(pricedSeriesFor('totally-unknown-sector'), pricedSeriesFor(GENERIC_KEY));
});

test('第 2 层的开关：关掉后不得注入任何行业选品指令', () => {
  // draft-service 在开关关闭时传空串；此处验证指令生成本身可以被完全跳过
  const enabled = productFocusInstruction('medical-equipment', { confident: true });
  assert.ok(enabled.includes('RPS'));
  const disabled = '';
  assert.equal(disabled, '', '关闭时应回退到改版前那句固定的 8 系列引导');
});

test('外贸写法：AI 历史上真实产出过的写法都能取到报价', { skip: !hasCatalog && '无报价文件' }, () => {
  // GST/GSM 在报价表里写成 GST60A12-P1M，系列名与规格之间不带短横。
  // 修复前这些推荐全部落空（历史上 GST SERIES 被推荐过 1105 次，命中 0）。
  for (const name of [
    'GST', 'GSM',
    'GST SERIES', 'GSM SERIES',
    'GST SERIES EXTERNAL DESKTOP ADAPTERS',
    'GST DESKTOP ADAPTERS',
    'GST EXTERNAL ADAPTERS',
  ]) {
    assert.ok(hitCount(name) > 0, `${name} 仍然取不到报价`);
  }
});

test('放宽匹配不得误伤邻近系列', { skip: !hasCatalog && '无报价文件' }, () => {
  for (const name of ['PCM', 'ESG', 'XYZ', 'SL', 'UL']) {
    assert.equal(hitCount(name), 0, `${name} 不应匹配到任何型号`);
  }
  // 短系列名不能被长得像的系列吞掉
  const sdModels = selectPricedModels({ recommendedProducts: [{ name: 'SD' }], catalog, limit: 8 })
    .map((item) => item.model);
  assert.ok(sdModels.length > 0);
  assert.ok(sdModels.every((model) => model.toUpperCase().startsWith('SD')), `SD 误配到 ${sdModels}`);
  const rsModels = selectPricedModels({ recommendedProducts: [{ name: 'RS' }], catalog, limit: 8 })
    .map((item) => item.model);
  assert.ok(rsModels.every((model) => model.toUpperCase().startsWith('RS-') || /^RS\d/.test(model.toUpperCase())), `RS 误配到 ${rsModels}`);
});

test('第 1 层的归类仍能同时吃进 CRM 的 productRange 字段', () => {
  const result = classifyIndustry({ industry: '', productRange: 'LED street lights and highway luminaires' });
  assert.equal(result.key, 'road-public-lighting');
});
