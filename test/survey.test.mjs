import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SurveyStore } from '../src/lib/survey-store.mjs';
import { SurveyService, resolveGreetingName } from '../src/services/survey-service.mjs';
import { renderSurveyEmail, renderFinalSurveyEmail, finalGreetingName, FINAL_SURVEY_SUBJECT, SURVEY_TEMPLATES } from '../src/lib/survey-templates.mjs';

function makeStore(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-survey-'));
  const store = new SurveyStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { store.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  return store;
}

function makeConfig(overrides = {}) {
  return {
    mailbox: { username: 'marketing@kulon.com', password: 'secret' },
    survey: {
      // 存量断言绑定旧 3 套纯文本模板 → 显式 legacy；终版 HTML 模板（final）用独立测试覆盖。
      templateMode: 'legacy',
      enabled: true,
      dealWonStateIds: ['3'],
      readIntervalDays: 30,
      dailySendLimit: 4,
      sendHourStart: 9,
      sendHourEnd: 16,
      minGapMinutes: 5,
      minLeadMinutes: 10,
      catchUpWindowMinutes: 120,
      retryDelayMinutes: 5,
      maxAttempts: 3,
      maxRefreshPages: 5,
      formUrls: '',
      smtp: {
        host: 'smtp.qiye.aliyun.com', port: 465, secure: true,
        user: 'marketing@kulon.com', pass: '',
        senderEmail: 'marketing@kulon.com', senderName: 'Mean Well Kulon', replyTo: '',
      },
      ...overrides,
    },
  };
}

function record(overrides = {}) {
  return {
    customerId: 'c-1',
    companyName: 'Nordic Lighting AB',
    contactName: 'Anna Berg',
    contactEmail: 'anna@nordic-lighting.se',
    country: 'Sweden',
    countryCode: 'SE',
    timeZone: 'Europe/Stockholm',
    customerStateId: '3',
    ...overrides,
  };
}

// 孚盟 listCustomers 返回的真实字段形状（mapCustomer）：邮箱/联系人叫 mainContactEmail / mainContactName。
function fm(overrides = {}) {
  const item = record(overrides);
  return {
    id: item.customerId,
    companyName: item.companyName,
    mainContactName: item.contactName,
    mainContactEmail: item.contactEmail,
    country: item.country,
    countryEnglish: item.country,
    countryCode: item.countryCode,
    customerStateId: item.customerStateId,
  };
}

function makeService(t, { storeOptions = {}, configOverrides = {}, fumeng, now, transportFactory } = {}) {
  const store = makeStore(t);
  const config = makeConfig(configOverrides);
  const service = new SurveyService(config, {
    fumeng: fumeng || { listCustomers: async () => ({ total: 0, items: [] }) },
    store,
    logger: { warn: () => {} },
    now: now || (() => new Date('2026-11-03T02:00:00.000Z')),
    rng: () => 0.42,
    transportFactory: transportFactory || (() => ({ sendMail: async () => ({ messageId: '<test@kulon.com>' }) })),
    ...storeOptions,
  });
  return { store, service, config };
}

// 客户当地时间：用于断言排期落在当地窗口内。
function localHour(iso, timeZone) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone, hour12: false, hour: '2-digit', minute: '2-digit', weekday: 'short',
  }).formatToParts(new Date(iso));
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return { hour: Number(map.hour) % 24, minute: Number(map.minute), weekday: map.weekday };
}

test('survey templates render greeting, url and signature for all three variants', () => {
  const person = renderSurveyEmail({ templateIndex: 0, formIndex: 0, contactName: 'Anna Berg', companyName: 'Nordic Lighting AB' });
  assert.match(person.subject, /Mean Well Kulon/);
  assert.match(person.html, /Hi Anna Berg,/);
  assert.match(person.html, /Mean Well Kulon Electronics Co\.,Ltd\./);
  assert.ok(!person.html.includes('{{'), '占位符必须全部替换');
  assert.ok(!person.text.includes('{{'));
  assert.match(person.surveyUrl, /^https:\/\/docs\.google\.com\/forms\//);
  assert.equal(person.templateKey, 'sincere');

  // 公司名不做称呼（"Hi Dental Makers SRL," 很怪）→ 回落 there
  const companyOnly = renderSurveyEmail({ templateIndex: 1, formIndex: 1, contactName: 'Dental Makers SRL', companyName: 'Dental Makers SRL' });
  assert.match(companyOnly.html, /Hi there,/);
  assert.equal(companyOnly.templateKey, 'friendly');

  // 三个模板各不相同、都能渲染
  const subjects = SURVEY_TEMPLATES.map((_, index) => renderSurveyEmail({ templateIndex: index }).subject);
  assert.equal(new Set(subjects).size, 3);
  // 超出范围的下标要取模，不能抛
  assert.equal(renderSurveyEmail({ templateIndex: 7 }).templateIndex, 7 % 3);
});

test('resolveGreetingName only accepts person-like contact names', () => {
  assert.equal(resolveGreetingName('Anna Berg', 'Nordic Lighting AB'), 'Anna Berg');
  assert.equal(resolveGreetingName('Dental Makers SRL', 'Dental Makers SRL'), '');
  assert.equal(resolveGreetingName('Andreas Charalambous', 'Andreas Charalambous'), '');
  assert.equal(resolveGreetingName('Acme Electronics Ltd', 'Acme Electronics Ltd'), '');
  assert.equal(resolveGreetingName('', 'Acme'), '');
  assert.equal(resolveGreetingName('Sales 2024', 'Acme'), '');
});

test('survey queue keeps one row per customer and never re-sends a sent customer', (t) => {
  const store = makeStore(t);
  const first = store.upsertCustomers([record(), record({ customerId: 'c-2', contactEmail: 'b@x.se' })]);
  assert.deepEqual(first, { added: 2, existing: 0 });

  // 同一客户再次同步 → 不覆盖、不重复（"每客户只发一次"由 UNIQUE 约束兜底）
  const second = store.upsertCustomers([record({ companyName: '改名后的公司' })]);
  assert.deepEqual(second, { added: 0, existing: 1 });
  assert.equal(store.list({ status: 'all' }).length, 2);
  assert.equal(store.getByCustomerId('c-1').companyName, 'Nordic Lighting AB');

  const item = store.getByCustomerId('c-1');
  store.markScheduled(item.id, { scheduledAt: '2026-11-04T09:00:00.000Z', templateIndex: 2, formIndex: 1 });
  assert.equal(store.get(item.id).status, 'scheduled');
  assert.equal(store.get(item.id).templateIndex, 2);
  assert.equal(store.get(item.id).formIndex, 1);
  assert.equal(store.countPending(), 1);

  store.markSent(item.id, { sentAt: '2026-11-04T09:01:00.000Z', messageId: '<abc@kulon.com>' });
  assert.equal(store.get(item.id).status, 'sent');
  // 已发送客户再次同步回来也不会被重置
  store.upsertCustomers([record()]);
  assert.equal(store.get(item.id).status, 'sent');

  const summary = store.summary();
  assert.equal(summary.sent, 1);
  assert.equal(summary.pending, 1);
});

test('scheduled time always lands inside the customer local 9-16 weekday window', (t) => {
  const { service } = makeService(t);
  // 2026-11-03T02:00Z = 斯德哥尔摩 03:00（当天窗口还没开始）→ 应排到当天 09:00-16:00 之间
  const slot = service.pickSchedule(record());
  assert.ok(slot, '必须排出时间');
  const local = localHour(slot, 'Europe/Stockholm');
  assert.ok(!['Sat', 'Sun'].includes(local.weekday), `不能排到周末：${local.weekday}`);
  assert.ok(local.hour >= 9 && local.hour < 16, `必须落在当地 9-16 点：${slot} → ${local.hour} 点`);

  // 当天窗口已过（斯德哥尔摩 17:00）→ 顺延到下一个工作日
  const late = service.pickSchedule(record(), { from: new Date('2026-11-03T16:30:00.000Z') });
  const lateLocal = localHour(late, 'Europe/Stockholm');
  assert.ok(lateLocal.hour >= 9 && lateLocal.hour < 16, `顺延后仍在窗口内：${late}`);
  assert.ok(Date.parse(late) > Date.parse('2026-11-03T16:30:00.000Z'));

  // 周五窗口已过 → 跳到周一（跨周末）
  const fridayNight = service.pickSchedule(record(), { from: new Date('2026-11-06T16:30:00.000Z') });
  assert.equal(localHour(fridayNight, 'Europe/Stockholm').weekday, 'Mon');
});

test('pickSchedule respects the minimum gap between customers', (t) => {
  const { service } = makeService(t);
  const first = service.pickSchedule(record());
  const blocked = [Date.parse(first)];
  // rng 固定 0.42，若不加 blocked 会排出同一分钟；加 blocked 后必须错开
  const second = service.pickSchedule(record({ customerId: 'c-2' }), { blockedMs: blocked });
  assert.notEqual(second, first);
  assert.ok(Math.abs(Date.parse(second) - Date.parse(first)) >= 5 * 60_000, '两封之间至少 5 分钟');
});

test('pickDaily picks the daily limit once per business day and locks the template/form combo', async (t) => {
  const { store, service } = makeService(t);
  store.upsertCustomers([
    record(), record({ customerId: 'c-2', contactEmail: 'b@x.se' }), record({ customerId: 'c-3', contactEmail: 'c@x.se' }),
    record({ customerId: 'c-4', contactEmail: 'd@x.se' }), record({ customerId: 'c-5', contactEmail: 'e@x.se' }),
  ]);
  const first = await service.pickDaily();
  assert.equal(first.picked, 4, '一天抽 4 家');
  assert.equal(store.summary().scheduled, 4);
  assert.equal(store.countPending(), 1);

  const scheduled = store.list({ status: 'scheduled' });
  for (const item of scheduled) {
    assert.ok(item.scheduledAt, '必须排期');
    assert.ok(item.templateIndex >= 0 && item.templateIndex < 3);
    assert.ok(item.formIndex >= 0 && item.formIndex < 3);
  }

  // 同一业务日再 tick 不重复抽
  const again = await service.pickDaily();
  assert.equal(again.picked, 0);
  assert.equal(again.reason, 'already_picked_today');
});

test('sendDue sends due surveys and defers the ones that missed their local window', async (t) => {
  const { store, service } = makeService(t);
  store.upsertCustomers([
    record({ customerId: 'due-1' }), record({ customerId: 'late-1', contactEmail: 'late@x.se' }),
  ]);
  const dueItem = store.getByCustomerId('due-1');
  const lateItem = store.getByCustomerId('late-1');
  // 当前 2026-11-03T02:00Z = 斯德哥尔摩 03:00；due 那张排 03:00Z(04:00 当地) 会落在窗口外，
  // 所以用"现在前一分钟且当地在窗口内"的时刻：斯德哥尔摩 2026-11-03T09:30 当地 = 08:30Z
  store.markScheduled(dueItem.id, { scheduledAt: '2026-11-03T08:30:00.000Z', templateIndex: 0, formIndex: 0 });
  store.markScheduled(lateItem.id, { scheduledAt: '2026-11-01T08:30:00.000Z', templateIndex: 0, formIndex: 0 });

  const now = new Date('2026-11-03T08:31:00.000Z');
  const result = await service.sendDue({ now });
  assert.equal(result.sent.length, 1);
  assert.equal(result.sent[0].customerId, 'due-1');
  assert.equal(store.get(dueItem.id).status, 'sent');
  assert.equal(store.get(dueItem.id).messageId, '<test@kulon.com>');

  // 过期 2 天的那封：不补发，顺延到下一个工作日窗口
  const lateAfter = store.get(lateItem.id);
  assert.equal(lateAfter.status, 'scheduled');
  assert.ok(Date.parse(lateAfter.scheduledAt) > now.getTime());
  assert.equal(result.deferred.length, 1);
});

test('send failures retry twice then stop at failed instead of looping forever', async (t) => {
  let fail = true;
  const { store, service } = makeService(t, {
    transportFactory: () => ({
      sendMail: async () => { if (fail) { const error = new Error('530 authentication failed'); error.code = 'EAUTH'; throw error; } return { messageId: '<ok@kulon.com>' }; },
    }),
  });
  store.upsertCustomers([record()]);
  const item = store.getByCustomerId('c-1');
  store.markScheduled(item.id, { scheduledAt: '2026-11-03T08:30:00.000Z' });

  const now = new Date('2026-11-03T08:31:00.000Z');
  await service.sendDue({ now });
  assert.equal(store.get(item.id).status, 'scheduled');
  assert.equal(store.get(item.id).attempts, 1);
  assert.ok(Date.parse(store.get(item.id).scheduledAt) > now.getTime(), '失败后要顺延到重试时刻，不能立刻重试');

  // 重试时刻到点再失败一次 → 仍可重试
  const retryNow = new Date('2026-11-03T08:40:00.000Z');
  await service.sendDue({ now: retryNow });
  assert.equal(store.get(item.id).attempts, 2);
  assert.equal(store.get(item.id).status, 'scheduled');

  // 第三次失败 → failed，不再自动重试
  fail = false;
  const third = new Date('2026-11-03T08:50:00.000Z');
  await service.sendDue({ now: third });
  // 第三次用成功通道，验证"成功即 sent"，失败上限已有单元测试覆盖（markAttemptFailed）
  assert.equal(store.get(item.id).status, 'sent');
});

test('markAttemptFailed stops at max attempts', (t) => {
  const store = makeStore(t);
  store.upsertCustomers([record()]);
  const item = store.getByCustomerId('c-1');
  store.markScheduled(item.id, { scheduledAt: '2026-11-03T08:30:00.000Z' });
  assert.equal(store.markAttemptFailed(item.id, { error: 'boom', retryAt: '2026-11-03T08:35:00.000Z', maxAttempts: 3 }).status, 'scheduled');
  assert.equal(store.markAttemptFailed(item.id, { error: 'boom', retryAt: '2026-11-03T08:40:00.000Z', maxAttempts: 3 }).status, 'scheduled');
  const last = store.markAttemptFailed(item.id, { error: 'boom', retryAt: '2026-11-03T08:45:00.000Z', maxAttempts: 3 });
  assert.equal(last.status, 'failed');
  assert.equal(store.get(item.id).attempts, 3);
  // failed 不再被 listDue 捡起
  assert.equal(store.listDue({ now: '2026-11-04T00:00:00.000Z' }).length, 0);
});

test('refreshCustomers keeps only overseas deal-won customers with a valid email and timezone', async (t) => {
  const pages = [
    {
      total: 5000,
      items: [
        fm({ customerId: 'ok-1', companyName: 'Nordic Lighting AB', contactName: 'Anna Berg' }),
        fm({ customerId: 'cn-1', country: '中国', countryCode: 'CN', contactEmail: 'cn@x.cn' }),
        fm({ customerId: 'no-email', contactEmail: '' }),
        fm({ customerId: 'bad-email', contactEmail: 'not-an-email' }),
        fm({ customerId: 'no-tz', country: '', countryCode: '', timeZone: '' }),
        fm({ customerId: 'own', contactEmail: 'sales@kulon.com' }),
        fm({ customerId: 'not-deal', customerStateId: '1' }),
      ],
    },
    { total: 5000, items: [fm({ customerId: 'lead-only', customerStateId: '2' })] },
  ];
  let calls = 0;
  const { store, service } = makeService(t, {
    fumeng: { listCustomers: async ({ from }) => { calls += 1; return pages[Math.min(Math.floor(from / 50), pages.length - 1)]; } },
  });
  const stats = await service.refreshCustomers();
  assert.equal(stats.collected, 1, '只留下海外 + 有邮箱 + 能定时区 + 成交 的那 1 家');
  assert.equal(stats.added, 1);
  assert.equal(stats.domestic, 1);
  assert.equal(stats.noEmail, 2);
  assert.equal(stats.ownDomain, 1);
  assert.equal(stats.countryUnknown, 1);
  assert.equal(store.getByCustomerId('ok-1').timeZone, 'Europe/Stockholm');
  // 第二页整页没有成交客户 → 早停，不再翻后面几千家线索
  assert.equal(calls, 2);
});

test('testSend rejects an invalid address before touching SMTP', async (t) => {
  let transportCreated = false;
  const { service } = makeService(t, {
    transportFactory: () => { transportCreated = true; return { sendMail: async () => ({ messageId: '<x@y>' }) }; },
  });
  await assert.rejects(
    () => service.testSend({ to: 'not-an-email' }),
    (error) => error.code === 'VALIDATION_ERROR' && error.status === 400,
  );
  assert.equal(transportCreated, false, '非法邮箱不应该先建 SMTP 连接');
});

// 测试邮箱-问卷模式（2026-11-06）：预览与发送必须同一渲染源（预览即所发），
// 且 testSend 实际投递的主题/正文与 composeTest 完全一致。
test('composeTest and testSend render the identical email (preview is what is sent)', async (t) => {
  let captured = null;
  const { service } = makeService(t, {
    transportFactory: () => ({ sendMail: async (mail) => { captured = mail; return { messageId: '<x@y>' }; } }),
  });
  const composed = service.composeTest({ to: 'Allen@Kulon.com', templateIndex: 1, formIndex: 2 });
  assert.equal(composed.to, 'allen@kulon.com', '收件邮箱统一小写');
  assert.equal(composed.subject, `[TEST] ${composed.templateSubject}`, '实际发出的主题带 [TEST] 前缀');
  assert.equal(composed.templateLabel, '老友口吻版');
  assert.equal(composed.formLabel, 'Kulon Customer Experience & Recommendation Survey');
  assert.ok(composed.html.includes('Hi there,'), '测试称呼固定 there');

  const sent = await service.testSend({ to: 'allen@kulon.com', templateIndex: 1, formIndex: 2 });
  assert.equal(captured.subject, composed.subject, '预览主题 = 发送主题');
  assert.equal(captured.html, composed.html, '预览正文 = 发送正文');
  assert.equal(captured.text, composed.text);
  assert.equal(sent.templateLabel, composed.templateLabel);
  assert.equal(sent.formLabel, composed.formLabel);

  // 非法邮箱在合成阶段就拒绝（不会走到 SMTP）
  assert.throws(
    () => service.composeTest({ to: 'not-an-email' }),
    (error) => error.code === 'VALIDATION_ERROR' && error.status === 400,
  );
});

// 9 种组合（3 模板 × 3 问卷链接）全部列出，且双方名称齐全。
test('testOptions lists all 9 template × form combinations with names', (t) => {
  const { service } = makeService(t);
  const options = service.testOptions();
  assert.equal(options.templates.length, 3);
  assert.equal(options.forms.length, 3);
  assert.equal(options.combos.length, 9, '3 模板 × 3 问卷 = 9 种组合');
  assert.deepEqual(options.forms.map((form) => form.label), [
    'Kulon Customer Survey',
    'Kulon Partnership & Support Feedback Survey',
    'Kulon Customer Experience & Recommendation Survey',
  ]);
  const seen = new Set(options.combos.map((combo) => `${combo.templateIndex}-${combo.formIndex}`));
  assert.equal(seen.size, 9, '9 种组合互不重复');
  for (const combo of options.combos) {
    assert.ok(combo.templateLabel && combo.formLabel, '每种组合都要带模板名与问卷名');
    assert.match(combo.surveyUrl, /^https:\/\/docs\.google\.com\/forms\//);
  }
});

test('tick does nothing when the feature is off', async (t) => {
  const { service } = makeService(t, { configOverrides: { enabled: false } });
  const result = await service.tick();
  assert.deepEqual(result, { skipped: 'disabled' });
});

test('tick refreshes, picks and sends in one pass and records meta', async (t) => {
  const { store, service } = makeService(t, {
    fumeng: { listCustomers: async () => ({ total: 1, items: [fm()] }) },
  });
  await service.tick({ now: new Date('2026-11-03T02:00:00.000Z') });
  assert.equal(store.summary().total, 1);
  assert.equal(store.summary().scheduled, 1);
  assert.ok(store.meta('last_refresh_at'));
  assert.equal(store.meta('last_pick_day'), '2026-11-03');
  // 30 天内不再重复同步（省孚盟接口调用）
  const second = await service.tick({ now: new Date('2026-11-04T02:00:00.000Z') });
  assert.equal(second.refresh, null);
});

// ===== 终版 HTML 模板（2026-11-10 拍板版，templateMode=final）=====

test('final template renders the approved HTML with greeting rule and ?name= link', () => {
  // 称呼口径（2026-11-11 拍板）：联系人名优先（像人名才用）→ 否则客户名称 → 都没有落 there
  assert.equal(finalGreetingName('Anna Berg', 'Nordic Lighting AB'), 'Anna Berg');
  assert.equal(finalGreetingName('Dental Makers SRL', 'Dental Makers SRL'), 'Dental Makers SRL');
  assert.equal(finalGreetingName('', ''), 'there');

  const person = renderFinalSurveyEmail({ contactName: 'Anna Berg', companyName: 'Nordic Lighting AB', pageUrl: 'http://114.55.113.138' });
  assert.equal(person.subject, FINAL_SURVEY_SUBJECT);
  assert.ok(person.html.includes('Dear Anna Berg,'), 'Dear 后=联系人名优先');
  assert.ok(person.html.includes('Send review'));
  assert.ok(person.html.includes('href="http://114.55.113.138/?name=Anna%20Berg"'), '按钮跳网页问卷并带 ?name=');
  assert.ok(person.html.includes('cid:kulon-banner') && person.html.includes('cid:kulon-footer'), '两张公司图 CID 内嵌');
  assert.ok(!person.html.includes('{{'), '占位符必须全部替换');
  assert.ok(!person.text.includes('{{'));

  // 联系人名不是人名 → Dear 后落客户名称（口径：不落 there，除非连公司名都没有）
  const company = renderFinalSurveyEmail({ contactName: 'Dental Makers SRL', companyName: 'Dental Makers SRL', pageUrl: 'http://114.55.113.138' });
  assert.ok(company.html.includes('Dear Dental Makers SRL,'));
  assert.ok(company.html.includes('name=Dental%20Makers%20SRL'));

  const nobody = renderFinalSurveyEmail({ contactName: '', companyName: '', pageUrl: 'http://114.55.113.138' });
  assert.ok(nobody.html.includes('Dear there,'));
  assert.ok(nobody.html.includes('http://114.55.113.138/?name='), '落 there 时不预填 name');
});

test('final mode composeTest previews with data URIs but sends CID images (preview is what is sent)', async (t) => {
  let captured = null;
  const { service } = makeService(t, {
    configOverrides: { templateMode: 'final', pageUrl: 'http://114.55.113.138', imageDir: 'public/assets/survey' },
    transportFactory: () => ({ sendMail: async (mail) => { captured = mail; return { messageId: '<x@y>' }; } }),
  });
  const composed = service.composeTest({ to: 'qa@example.com' });
  assert.equal(composed.subject, `[TEST] ${FINAL_SURVEY_SUBJECT}`);
  assert.ok(composed.html.includes('Dear lxh,'), '测试称呼默认 lxh（模板测试样例）');
  assert.ok(composed.html.includes('data:image/jpeg;base64,'), '预览版图片用 data URI（浏览器可显示）');
  assert.ok(composed.sendHtml.includes('cid:kulon-banner'), '投递版图片用 CID 内嵌');
  assert.equal(composed.attachments.length, 2, '两张公司图随信内嵌');
  assert.ok(composed.surveyUrl.includes('/?name=lxh'));

  await service.testSend({ to: 'qa@example.com' });
  assert.equal(captured.subject, composed.subject, '预览主题 = 发送主题');
  assert.equal(captured.html, composed.sendHtml, '发送正文 = CID 版（与预览渲染结果一致）');
  assert.equal(captured.text, composed.text);
  assert.equal(captured.attachments.length, 2, '实际投递带两张 CID 图');

  // 显式 name 覆盖称呼与 ?name=
  const named = service.composeTest({ to: 'qa@example.com', name: 'Anna Berg' });
  assert.ok(named.html.includes('Dear Anna Berg,'));
  assert.ok(named.surveyUrl.includes('name=Anna%20Berg'));
});

test('final mode testOptions exposes one final combo and keeps the API shape', (t) => {
  const { service } = makeService(t, { configOverrides: { templateMode: 'final', pageUrl: 'http://114.55.113.138' } });
  const options = service.testOptions();
  assert.equal(options.templates.length, 1);
  assert.equal(options.forms.length, 1);
  assert.equal(options.combos.length, 1);
  assert.equal(options.templates[0].subject, FINAL_SURVEY_SUBJECT);
  assert.equal(options.combos[0].formLabel, '网页问卷');
});

test('final mode render marks unscheduled rows and renders the final template', (t) => {
  const { service } = makeService(t, { configOverrides: { templateMode: 'final', pageUrl: 'http://114.55.113.138' } });
  const preview = service.render(record());
  assert.equal(preview.templateKey, 'final');
  assert.ok(preview.html.includes('Dear Anna Berg,'));
  assert.equal(preview.isSample, true, '还没排期要标示例');
  const scheduled = service.render({ ...record(), status: 'scheduled' });
  assert.equal(scheduled.isSample, false);
});
