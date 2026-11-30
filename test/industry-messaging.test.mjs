import test from 'node:test';
import assert from 'node:assert/strict';

import { DraftService } from '../src/services/draft-service.mjs';
import {
  INDUSTRY_MESSAGING, messagingInstruction, messagingFor, messagingKeys, industryMessagingEntry,
} from '../src/lib/industry-messaging.mjs';
import { INDUSTRY_PRODUCTS } from '../src/lib/industry-products.mjs';
import { classifyIndustry, industryKeys } from '../src/lib/industry-map.mjs';

/** 给 AI 的话术指令本身也是英文，混入中文会让模型拿去拼进邮件。 */
const CHINESE = /[一-鿿]/;

/**
 * 会用字面上出现在邮件里的"硬承诺"。
 * 12V/24V 这类产品参数不算承诺，这里只拦 lifetimes、百分比、年限。
 */
const HARD_CLAIM = /(\d+\s*(years|year|hours|hour)\b)|(\d{1,3}\s*%)/i;

test('三层行业 key 必须完全一致，任一层漂移都会导致客户端荐与话术错配', () => {
  const layer1 = new Set(industryKeys());
  const layer2 = new Set(INDUSTRY_PRODUCTS.map((item) => item.key));
  const layer3 = new Set(messagingKeys());
  assert.equal(layer3.size, layer1.size, '第 3 层行业数量应等于第 1 层');
  for (const key of layer1) {
    assert.ok(layer2.has(key), `第 2 层缺少 ${key}`);
    assert.ok(layer3.has(key), `第 3 层缺少 ${key}`);
  }
  for (const key of layer3) {
    assert.ok(layer1.has(key), `第 3 层多了第 1 层没有的行业 ${key}`);
  }
});

test('归类不可信时一律不注入：任何行业都不例外', () => {
  for (const key of industryKeys()) {
    assert.equal(
      messagingInstruction(key, { confident: false }),
      '',
      `${key} 在不置信时竟然注入了话术，等于把猜测当成事实说给客户`,
    );
  }
});

test('other-industry 即便判定可信也不注入：没有可靠特征可依', () => {
  assert.equal(messagingInstruction('other-industry', { confident: true }), '');
  const entry = industryMessagingEntry('other-industry');
  assert.ok(entry, '条目应存在以便将来扩展');
  assert.equal(entry.angle, '', '这里的角度一旦填上，就意味着把猜测当事实');
});

test('未知行业既不报错也不注入', () => {
  assert.equal(messagingInstruction('totally-unknown-sector', { confident: true }), '');
  assert.equal(messagingFor('totally-unknown-sector'), null);
  assert.equal(messagingInstruction('', { confident: true }), '');
});

test('每个该有话术的行业都能生成完整的四要素', () => {
  const skip = new Set(['other-industry']);
  for (const item of INDUSTRY_MESSAGING) {
    if (skip.has(item.key)) continue;
    const text = messagingInstruction(item.key, { confident: true });
    assert.ok(text.length > 0, `${item.key} 没有生成任何话术指令`);
    assert.ok(text.includes('Messaging angle'), `${item.key} 缺少切入角度`);
    assert.ok(text.includes('Suggested close'), `${item.key} 缺少收尾方向`);
    assert.ok(text.includes('Guardrail'), `${item.key} 缺少禁语护栏`);
  }
});

test('话术里不得出现中文', () => {
  for (const item of INDUSTRY_MESSAGING) {
    for (const field of ['angle', 'value', 'cta', 'avoid']) {
      const value = item[field] || '';
      assert.ok(!CHINESE.test(value), `${item.key} 的 ${field} 含中文: ${value}`);
    }
  }
});

test('话术不得夹带事实性硬承诺：寿命年限与百分比', () => {
  for (const item of INDUSTRY_MESSAGING) {
    for (const field of ['angle', 'value', 'cta']) {
      const value = item[field] || '';
      assert.ok(!HARD_CLAIM.test(value), `${item.key} 的 ${field} 含有硬数字承诺: ${value}`);
    }
  }
});

test('医疗行业的护栏必须禁止宣称认证资质', () => {
  const text = messagingInstruction('medical-equipment', { confident: true });
  assert.ok(/medical certification/i.test(text), '医疗类必须明确禁止自称有认证');
  assert.ok(/regulatory approval/i.test(text));
  assert.ok(!/IEC ?60601/i.test(text), '不得替 AI 写出具体标准号，那是事实主张');
});

test('军工行业的话术最保守：不得提及国防用途、出口管制或任何认证', () => {
  const entry = industryMessagingEntry('military-defense');
  assert.ok(/defence|defense/i.test(entry.avoid), '必须明令禁止提及国防用途');
  assert.ok(/export/i.test(entry.avoid), '必须明令禁止提及出口分类');
  assert.ok(/certification/i.test(entry.avoid), '必须明令禁止提及认证');
});

test('标识行业的护栏禁止在正文报价，避免与自动渲染的价格卡冲突', () => {
  const text = messagingInstruction('signage-display', { confident: true });
  assert.ok(/unit price/i.test(text), 'signage 应明确禁止在正文里写单价');
  assert.ok(/discount/i.test(text), 'signage 应明确禁止在正文里承诺折扣档位');
});

test('第 3 层不重复第 2 层的产品线推销职责', () => {
  // 第 2 层负责"提到哪些无报价产品线、怎么摆、能不能说价格"，
  // 同一条要求出现两次会把 AI 的注意力从正文拖到产品线清单上。
  for (const item of INDUSTRY_MESSAGING) {
    const text = messagingInstruction(item.key, { confident: true });
    if (!text) continue;
    assert.ok(!/capability/i.test(text), `${item.key} 的指令里又讲了一遍产品线推销`);
    assert.ok(!/recommendedProducts/i.test(text), `${item.key} 的指令侵入了选品职责`);
  }
});

test('系统集成商有自己的 BOM 话术，而不是泛泛的好评', () => {
  const text = messagingInstruction('system-integrator', { confident: true });
  assert.ok(/BOM/i.test(text), '系统集成商应围绕项目物料表切入');
  assert.ok(/line until/i.test(text), '必须先确认供货范围再承诺，而不是一口答应');
});

// ---------------------------------------------------------------------------
// 端到端：真实 DraftService 链路下的开关行为
// ---------------------------------------------------------------------------

/** 用桩 OpenAI 捕获真实交给模型的提示词，避免联网调用。 */
async function captureInstructions({ messaging = {}, customer }) {
  let instructions = '';
  const openai = {
    createOutboundDraft: async (payload) => {
      instructions = payload.instructions;
      return {
        qualified: true, qualificationReason: '', customerProfile: '', industry: '',
        customerType: 'factory', recommendedProducts: [], emailSubject: 'S', emailBody: 'B',
        riskFlags: [], compliance: { approved: true, reason: '' },
      };
    },
  };
  const service = new DraftService({
    fumeng: {}, openai,
    sales: { companyName: 'KULON', teamName: 'Marketing', email: 'marketing@kulon.com', website: 'kulon.com' },
    messaging,
  });
  await service.analyzeCompanyFromData({ customer, contact: { email: 'ops@example.test' } });
  return instructions;
}

const roadCustomer = {
  id: 'c1', companyName: 'Road Co',
  industry: 'Road and public lighting',
  productRange: 'LED street lights, highway luminaires',
};

test('端到端：可信行业会在提示词里收到话术角度', async () => {
  const text = await captureInstructions({ customer: roadCustomer });
  assert.ok(text.includes('Messaging angle for this sector'), '应注入行业话术');
  assert.ok(text.includes('pole to replace a failed driver'), '应带该行业的切入角度');
});

test('端到端：关闭第 3 层开关后，提示词不含任何话术角度', async () => {
  const text = await captureInstructions({ messaging: { enabled: false }, customer: roadCustomer });
  assert.ok(!text.includes('Messaging angle'), '关闭后不应残留第 3 层指令');
  // 第 2 层是独立开关，关第 3 层不应连带影响选品清单
  assert.ok(text.includes('HLG'), '第 2 层仍应正常工作');
});

test('端到端：原有的角色话术三句始终保留，行业话术是叠加而非替换', async () => {
  const text = await captureInstructions({ customer: roadCustomer });
  assert.ok(text.includes('For a factory, emphasize cost control'), '角色话术不应被行业话术覆盖');
  assert.ok(text.includes('For a trader/distributor, emphasize cost'), '角色话术不应被行业话术覆盖');
});

test('端到端：归类不可信的客户不收到任何行业话术', async () => {
  const text = await captureInstructions({
    customer: { id: 'c2', companyName: 'Whatever SA', industry: 'wholesale trade', productRange: 'general goods' },
  });
  assert.ok(!text.includes('Messaging angle'), '不置信时不得注入');
  // 但第 2 层的通用候选仍在
  assert.ok(text.includes('LRS'), '通用选品清单应仍在');
});
