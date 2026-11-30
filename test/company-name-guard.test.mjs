import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { AiLeadStore } from '../src/lib/ai-lead-store.mjs';
import {
  evaluateLeadName,
  isPublicInstitution,
  isSuspiciousCompanyName,
  suggestCompanyNameFromDomain,
} from '../src/lib/company-name-guard.mjs';

// 公司名守卫（2026-11-04 拍板）：A 级政府机构入口拒收、B 级网页栏目词入库打标。
// 判据来自真实池子（Aktualności / Tabela 1 / REJESTR UMÓW / Projekty / Products 等），
// 对照组取自成功发过信的真实客户，确保不误杀。

test('A 级：.gov 域名与市政/采购职务判为公共机构', () => {
  assert.equal(isPublicInstitution({ domain: 'stat.gov.pl', jobTitle: '' }), true);
  assert.equal(isPublicInstitution({ domain: 'ksap.gov.pl', jobTitle: '' }), true);
  assert.equal(isPublicInstitution({ domain: 'ujazd.com.pl', jobTitle: 'Municipal Office General Contact' }), true);
  assert.equal(isPublicInstitution({ companyName: 'REJESTR UMÓW', jobTitle: 'Public Procurement and Investments Officer' }), true);
  // 反例：普通企业域名 + 普通职务
  assert.equal(isPublicInstitution({ domain: 'ledgrowlightsdepot.com', jobTitle: 'Sales Manager' }), false);
  assert.equal(isPublicInstitution({ domain: 'philips.com', jobTitle: '' }), false);
});

test('B 级：网页栏目词判为名称可疑', () => {
  for (const name of ['Aktualności', 'Projekty', 'Products', 'Tabela 1', 'REJESTR UMÓW', 'Kontakt']) {
    assert.equal(isSuspiciousCompanyName({ companyName: name }), true, name);
  }
  // 标题句式：含冒号 / 超长句 / 括号解释短语
  assert.equal(isSuspiciousCompanyName({ companyName: 'Kryzys energetyczny: wyzwanie strategiczne' }), true);
  assert.equal(isSuspiciousCompanyName({ companyName: 'oświetlenie architektoniczne (iluminacja obiektów)' }), true);
  assert.equal(isSuspiciousCompanyName({ companyName: 'Żłobek i przedszkole w Olszewie-Borkach uroczyście otwarte' }), true);
  // 名字 == 联系人名 + 泛称职务
  assert.equal(isSuspiciousCompanyName({ companyName: 'My City Garden', contactName: 'My City Garden', jobTitle: 'General inquiry contact' }), true);
});

test('B 级对照组：真实客户不被误判', () => {
  for (const lead of [
    { companyName: 'LED Grow Lights Depot', contactName: 'Erik Hasenkopf', jobTitle: 'Sales Manager' },
    { companyName: 'Foshan GrowSpec BioTech Co., Ltd.', contactName: 'Candice Mok', jobTitle: 'Sales Director' },
    { companyName: 'Relipowertech', contactName: 'Relipowertech', jobTitle: '' },
    { companyName: 'Philips', contactName: 'Leandro Mazzoni', jobTitle: 'Key Account Manager' },
    { companyName: 'uPowerTek', contactName: 'George Mao', jobTitle: 'GM' },
    { companyName: 'Grow Light Systems', contactName: 'John Smith', jobTitle: 'Buyer' },
  ]) {
    assert.equal(isSuspiciousCompanyName(lead), false, lead.companyName);
  }
});

test('建议名从域名生成', () => {
  assert.equal(suggestCompanyNameFromDomain('ledline.pl'), 'Ledline');
  assert.equal(suggestCompanyNameFromDomain('warehouse-lighting.com'), 'Warehouse Lighting');
  assert.equal(suggestCompanyNameFromDomain('lumax@bestservice.com.pl'), 'Bestservice');
  assert.equal(suggestCompanyNameFromDomain('www.example.com'), 'Example');
  assert.equal(suggestCompanyNameFromDomain(''), '');
});

test('evaluateLeadName 分级汇总', () => {
  assert.equal(evaluateLeadName({ companyName: 'Aktualności', jobTitle: 'Municipal Office General Contact' }).level, 'public_institution');
  const suspect = evaluateLeadName({ companyName: 'Projekty', domain: 'ledline.pl' });
  assert.equal(suspect.level, 'suspect');
  assert.equal(suspect.suggested, 'Ledline');
  assert.equal(evaluateLeadName({ companyName: 'Philips', domain: 'philips.com' }).level, 'ok');
});

function makeStore(t, { nameGuardEnabled = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'name-guard-'));
  const marketing = new MarketingStore({ databasePath: path.join(dir, 'marketing.sqlite') });
  t.after(() => { marketing.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  return new AiLeadStore({ db: marketing.db, nameGuardEnabled });
}

function lead(overrides = {}) {
  return {
    leadId: 'lead-guard-1',
    companyName: 'Apex Industrial Controls',
    domain: 'apex-controls.com',
    contactName: 'Raj Patel',
    contactEmail: 'raj@apex-controls.com',
    country: 'India',
    jobTitle: 'Purchasing Manager',
    ...overrides,
  };
}

test('入口 A 级：政府机构拒收，不入库', (t) => {
  const store = makeStore(t);
  assert.throws(
    () => store.receive(lead({ leadId: 'gov-1', companyName: 'Tabela 1', domain: 'jeleniagora.pl', jobTitle: 'Municipal Mayor' })),
    { code: 'NOT_A_BUSINESS' },
  );
  assert.equal(store.getRecord('gov-1'), null);
});

test('入口 B 级：自动改名（拍板 2026-11-04）——公司名用建议名，原名留档', (t) => {
  const store = makeStore(t);
  store.receive(lead({ leadId: 'sus-1', companyName: 'Projekty', domain: 'ledline.pl' }));
  const record = store.getRecord('sus-1');
  assert.equal(record.companyName, 'Ledline');
  assert.equal(record.meta.nameGuard.level, 'renamed');
  assert.equal(record.meta.nameGuard.originalCompanyName, 'Projekty');
  assert.equal(record.meta.nameGuard.suggested, 'Ledline');
  // 正常企业不落标记
  store.receive(lead({ leadId: 'ok-1' }));
  assert.equal(store.getRecord('ok-1').meta.nameGuard, undefined);
});

test('入口 B 级：建议名与原名归一相同时不改名也不标记', (t) => {
  const store = makeStore(t);
  store.receive(lead({ leadId: 'same-1', companyName: 'Ledline', domain: 'ledline.pl' }));
  const record = store.getRecord('same-1');
  assert.equal(record.companyName, 'Ledline');
  assert.equal(record.meta.nameGuard, undefined);
});

test('编辑再次改名后标记清除（用户不满意自动名时可手动改）', (t) => {
  const store = makeStore(t);
  store.receive(lead({ leadId: 'sus-2', companyName: 'Products', domain: 'lumax.pl' }));
  // 自动改名：Products → Lumax
  assert.equal(store.getRecord('sus-2').companyName, 'Lumax');
  assert.equal(store.getRecord('sus-2').meta.nameGuard.level, 'renamed');
  // 用户不满意自动名，手动改成别的 → 标记清除
  store.update('sus-2', { companyName: 'Lumax Lighting' });
  assert.equal(store.getRecord('sus-2').meta.nameGuard, undefined);
});

test('开关关闭时完全不拦不标（可一键回退）', (t) => {
  const store = makeStore(t, { nameGuardEnabled: false });
  store.receive(lead({ leadId: 'off-1', companyName: 'Aktualności', domain: 'ujazd.com.pl', jobTitle: 'Municipal Office General Contact' }));
  assert.equal(store.getRecord('off-1').meta.nameGuard, undefined);
  store.receive(lead({ leadId: 'off-2', companyName: 'Projekty', domain: 'ledline.pl' }));
  assert.equal(store.getRecord('off-2').meta.nameGuard, undefined);
});

test('幂等不受影响：同 payload 重推仍返回原回执', (t) => {
  const store = makeStore(t);
  const first = store.receive(lead({ leadId: 'idem-1', companyName: 'Projekty', domain: 'ledline.pl' }));
  const again = store.receive(lead({ leadId: 'idem-1', companyName: 'Projekty', domain: 'ledline.pl' }));
  assert.equal(again.receiptId, first.receiptId);
});
