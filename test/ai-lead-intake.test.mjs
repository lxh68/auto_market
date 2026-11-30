import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { MarketingStore } from '../src/lib/marketing-store.mjs';
import { AiLeadStore } from '../src/lib/ai-lead-store.mjs';

// AI 获客线索交接（2026-10-29 一期）。对外契约《AI获客线索交接接口文档》：
//   免令牌 + 内网 IP 白名单；错误形状固定 { ok:false, code, message }；
//   幂等（同 leadId 同内容回原回执）、域名去重（409）、customer.id = ai:{leadId}，绝不排营销。
// 403 FORBIDDEN_SOURCE 守卫 = server.mjs 内网白名单（isPrivateNetworkAddress），
// 判定逻辑已由 test/network-access.test.mjs 钉住；测试环境源地址均为内网，无法构造外网连接。

function lead(overrides = {}) {
  return {
    leadId: 'lead-001',
    companyName: 'Apex Industrial Controls',
    domain: 'apex-controls.com',
    contactName: 'Raj Patel',
    contactEmail: 'raj@apex-controls.com',
    country: 'India',
    jobTitle: 'Purchasing Manager',
    productInterest: 'LED drivers and DIN-rail power supplies',
    meta: { campaign: 'q4' },
    ...overrides,
  };
}

test('AI获客 intake 校验、幂等、去重与落库，且绝不排营销', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-leads-store-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { marketing.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const intake = new AiLeadStore({ db: marketing.db });

  // 校验：缺必给字段 / 非法邮箱 / 非根域名 / meta 非对象 → INVALID_LEAD
  assert.throws(() => intake.receive({ leadId: 'x' }), { code: 'INVALID_LEAD' });
  assert.throws(() => intake.receive(lead({ contactEmail: 'not-an-email' })), { code: 'INVALID_LEAD' });
  assert.throws(() => intake.receive(lead({ domain: 'mail.apex-controls.com' })), { code: 'INVALID_LEAD' });
  assert.throws(() => intake.receive(lead({ meta: ['x'] })), { code: 'INVALID_LEAD' });

  // 正常接收
  const first = intake.receive(lead());
  assert.equal(first.ok, true);
  assert.equal(first.leadId, 'lead-001');
  assert.equal(first.status, 'received');
  assert.ok(first.receiptId && first.receivedAt);

  // 幂等：同 leadId 同内容返回原回执
  assert.equal(intake.receive(lead()).receiptId, first.receiptId);
  assert.equal(intake.get('lead-001').receiptId, first.receiptId);

  // 同 leadId 内容变化 → LEAD_CHANGED
  assert.throws(() => intake.receive(lead({ jobTitle: 'Head of Sourcing' })), { code: 'LEAD_CHANGED' });

  // 不同 leadId 同域名 → DOMAIN_CONFLICT
  assert.throws(() => intake.receive(lead({ leadId: 'lead-002' })), { code: 'DOMAIN_CONFLICT' });

  // 域名归一：协议 / www. / 路径 / 大写入库为小写根域名
  const normalized = intake.receive(lead({
    leadId: 'lead-003', domain: 'https://www.Nordlicht-Power.de/catalog',
    contactName: 'Anna Weber', contactEmail: 'anna@nordlicht-power.de',
  }));
  assert.equal(normalized.status, 'received');
  const row = marketing.db.prepare('SELECT * FROM ai_leads WHERE lead_id = ?').get('lead-003');
  assert.equal(row.domain, 'nordlicht-power.de');
  assert.equal(row.customer_id, 'ai:lead-003');
  assert.equal(row.source, 'ai_acquisition');
  assert.equal(row.status, 'received');

  // 产品意向字段下线（2026-11-05 契约取消）：对方旧代码仍传则容忍接收（lead() 夹具刻意保留该字段），
  // 但不落库、不对外暴露；validate() 里仅存的键是 payload_hash 幂等指纹材料（见 ai-lead-store.mjs 文件头），
  // 上方"同内容重推返回原回执"即守卫——删掉 validate() 的键会让带该字段的存量重推误报 LEAD_CHANGED。
  assert.equal(row.product_interest, '', 'productInterest 下线后不再落库');
  assert.equal('productInterest' in intake.getRecord('lead-003'), false, 'productInterest 下线后不再对外暴露');

  // 控制台列表
  const items = intake.list();
  assert.equal(items.length, 2);
  assert.equal(items[0].leadId, 'lead-003');
  assert.equal(items[0].sourceLabel, 'ai获客');

  // 只收客户，不排营销
  assert.equal(marketing.db.prepare('SELECT COUNT(*) AS n FROM marketing_jobs').get().n, 0);
});

test('isolated AI leads intake API is token-free on the LAN and returns contract receipts', async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-leads-api-'));
  const socket = net.createServer(); socket.listen(0, '127.0.0.1'); await once(socket, 'listening');
  const port = socket.address().port; await new Promise((resolve) => socket.close(resolve));
  fs.writeFileSync(path.join(directory, '.env'), `HOST=127.0.0.1\nPORT=${port}\nMARKETING_AUTOMATION_ENABLED=false\nEMAIL_SENDING_ENABLED=false\n`, { mode: 0o600 });
  let stderr = '';
  const child = spawn(process.execPath, [path.resolve('src/server.mjs')], {
    cwd: directory, env: { PATH: process.env.PATH, HOME: process.env.HOME,
      STARTUP_MARKETING_BATCH_ENABLED: 'false', RECOVER_IMAGE_READY_CANCELLED_JOBS: 'false' },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  t.after(async () => {
    if (child.exitCode === null) { child.kill('SIGTERM'); await once(child, 'exit'); }
    fs.rmSync(directory, { recursive: true, force: true });
  });
  const root = `http://127.0.0.1:${port}`;
  let ready = false;
  for (let i = 0; i < 100; i++) {
    try { if ((await fetch(root + '/api/health')).ok) { ready = true; break; } } catch {}
    if (child.exitCode !== null) throw new Error(stderr);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.equal(ready, true, stderr);

  const post = (payload) => fetch(root + '/api/ai-leads/intake', {
    method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify(payload),
  });

  // 免令牌：不带 Authorization 也接收（127.0.0.1 内网白名单放行）
  const missing = await post({ leadId: 'lead-1' });
  assert.equal(missing.status, 400);
  const missingBody = await missing.json();
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.code, 'INVALID_LEAD');
  assert.ok(missingBody.message);
  assert.equal('error' in missingBody, false, `错误形状必须是 { ok:false, code, message }，实际：${JSON.stringify(missingBody)}`);

  const first = await post(lead());
  assert.equal(first.status, 200);
  const receipt = await first.json();
  assert.equal(receipt.ok, true);
  assert.equal(receipt.leadId, 'lead-001');
  assert.equal(receipt.status, 'received');
  assert.ok(receipt.receiptId && receipt.receivedAt);

  // 幂等：同内容重推返回原回执
  const again = await (await post(lead())).json();
  assert.equal(again.receiptId, receipt.receiptId);

  // 同 leadId 内容变化 → 409 LEAD_CHANGED（契约形状）
  const changed = await post(lead({ contactName: 'Priya Sharma' }));
  assert.equal(changed.status, 409);
  const changedBody = await changed.json();
  assert.equal(changedBody.ok, false);
  assert.equal(changedBody.code, 'LEAD_CHANGED');
  assert.equal('error' in changedBody, false);

  // 不同 leadId 同域名 → 409 DOMAIN_CONFLICT
  const conflict = await post(lead({ leadId: 'lead-2', contactEmail: 'other@apex-controls.com' }));
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).code, 'DOMAIN_CONFLICT');

  // 回执查询：命中 200 / 未命中 404 NOT_FOUND
  const lookup = await fetch(root + '/api/ai-leads/intake/lead-001');
  assert.equal(lookup.status, 200);
  assert.equal((await lookup.json()).receiptId, receipt.receiptId);
  const missingLookup = await fetch(root + '/api/ai-leads/intake/lead-404');
  assert.equal(missingLookup.status, 404);
  assert.equal((await missingLookup.json()).code, 'NOT_FOUND');

  // 其他方法 → 405 METHOD_NOT_ALLOWED（契约形状）
  const wrongMethod = await fetch(root + '/api/ai-leads/intake/lead-001', { method: 'POST' });
  assert.equal(wrongMethod.status, 405);
  assert.equal((await wrongMethod.json()).code, 'METHOD_NOT_ALLOWED');

  // 控制台列表仍在网页登录后（不带 Cookie → 401）
  assert.equal((await fetch(root + '/api/ai-leads')).status, 401);

  // 落库校验：ai:{leadId} + ai_acquisition，且绝不排营销
  const marketing = new MarketingStore({ databasePath: path.join(directory, '.data/marketing.sqlite') });
  const row = marketing.db.prepare('SELECT customer_id, source FROM ai_leads WHERE lead_id = ?').get('lead-001');
  assert.equal(row.customer_id, 'ai:lead-001');
  assert.equal(row.source, 'ai_acquisition');
  assert.equal(marketing.db.prepare('SELECT COUNT(*) AS n FROM marketing_jobs').get().n, 0);
  marketing.close();
});

// 多邮箱（2026-10-31 拍板）：contactEmail=主邮箱发信不动，extraEmails=备用邮箱仅展示。
// 口径：剔除非法项收下合法项、去重（含主邮箱）、超 5 个/总长 500 截断；不传省略键保老 payload 幂等。
test('AI获客 intake 多邮箱 extraEmails：双形态、剔除、去重、截断与幂等兼容', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-leads-emails-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { marketing.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const intake = new AiLeadStore({ db: marketing.db });

  // 逗号串形态：按序入库，输出同序
  intake.receive(lead({ leadId: 'm-1', domain: 'multi-one.com', contactEmail: 'main@multi-one.com',
    extraEmails: 'sales@multi-one.com, info@multi-one.com, service@multi-one.com' }));
  const one = intake.getRecord('m-1');
  assert.equal(one.extraEmails, 'sales@multi-one.com,info@multi-one.com,service@multi-one.com');
  assert.equal(one.contactEmail, 'main@multi-one.com');

  // 数组形态同样接收（对方若改产数组不用改代码）
  intake.receive(lead({ leadId: 'm-2', domain: 'multi-two.com', contactEmail: 'a@multi-two.com',
    extraEmails: ['B@multi-two.com', 'c@multi-two.com'] }));
  assert.equal(intake.getRecord('m-2').extraEmails, 'b@multi-two.com,c@multi-two.com');

  // 拍板②剔除：混入非法项只收合法项，不打回
  intake.receive(lead({ leadId: 'm-3', domain: 'multi-three.com', contactEmail: 'x@multi-three.com',
    extraEmails: 'ok@multi-three.com, not-an-email, also bad!!, fine@multi-three.com' }));
  assert.equal(intake.getRecord('m-3').extraEmails, 'ok@multi-three.com,fine@multi-three.com');

  // 去重：自身重复 + 与主邮箱重复都剔除，保首次出现顺序
  intake.receive(lead({ leadId: 'm-4', domain: 'multi-four.com', contactEmail: 'main@multi-four.com',
    extraEmails: 'dup@multi-four.com, main@multi-four.com, dup@multi-four.com, other@multi-four.com' }));
  assert.equal(intake.getRecord('m-4').extraEmails, 'dup@multi-four.com,other@multi-four.com');

  // 拍板①截断：超 5 个收前 5；总长超 500 也截断
  intake.receive(lead({ leadId: 'm-5', domain: 'multi-five.com', contactEmail: 'p@multi-five.com',
    extraEmails: ['1@multi-five.com', '2@multi-five.com', '3@multi-five.com', '4@multi-five.com', '5@multi-five.com', '6@multi-five.com', '7@multi-five.com'] }));
  assert.equal(intake.getRecord('m-5').extraEmails, '1@multi-five.com,2@multi-five.com,3@multi-five.com,4@multi-five.com,5@multi-five.com');
  const longLocal = 'a'.repeat(90);
  intake.receive(lead({ leadId: 'm-6', domain: 'multi-six.com', contactEmail: 'p@multi-six.com',
    extraEmails: [`${longLocal}1@multi-six.com`, `${longLocal}2@multi-six.com`, `${longLocal}3@multi-six.com`, `${longLocal}4@multi-six.com`, `${longLocal}5@multi-six.com`] }));
  const six = intake.getRecord('m-6').extraEmails;
  assert.ok(six.length <= 500, `总长应截断在 500 内，实际 ${six.length}`);
  assert.equal(six.split(',').length, 4, '超长截断后应只保留装得下的个数');

  // 幂等兼容：不传 extraEmails 的老 payload 重推不受影响（键省略 → hash 不变）
  const legacy = intake.receive(lead({ leadId: 'm-7', domain: 'multi-seven.com', contactEmail: 'p@multi-seven.com' }));
  assert.equal(intake.receive(lead({ leadId: 'm-7', domain: 'multi-seven.com', contactEmail: 'p@multi-seven.com' })).receiptId, legacy.receiptId);
  assert.equal(intake.getRecord('m-7').extraEmails, '');

  // 编辑：设置/更新/清空备用邮箱；与新主邮箱重复的自动剔除
  intake.update('m-7', { extraEmails: 'edit1@multi-seven.com, edit2@multi-seven.com' });
  assert.equal(intake.getRecord('m-7').extraEmails, 'edit1@multi-seven.com,edit2@multi-seven.com');
  intake.update('m-7', { contactEmail: 'edit1@multi-seven.com', extraEmails: 'edit1@multi-seven.com, edit3@multi-seven.com' });
  assert.equal(intake.getRecord('m-7').extraEmails, 'edit3@multi-seven.com');
  intake.update('m-7', { extraEmails: '' });
  assert.equal(intake.getRecord('m-7').extraEmails, '');
  intake.update('m-7', { phone: '+86 138 0000 0000, +86 139 0000 0000' });
  assert.equal(intake.getRecord('m-7').phone, '+86 138 0000 0000, +86 139 0000 0000');

  // 手工添加同校验同口径
  const manual = intake.createManual({ companyName: 'Manual Multi', domain: 'manual-multi.com',
    contactName: 'A', contactEmail: 'a@manual-multi.com', extraEmails: 'b@manual-multi.com, bad-email' });
  assert.equal(manual.extraEmails, 'b@manual-multi.com');
});

test('转接失败原因接出：list/getRecord 附带 excludeReason，解除后不再带出', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-ai-leads-xfail-'));
  const marketing = new MarketingStore({ databasePath: path.join(directory, 'marketing.sqlite') });
  t.after(() => { marketing.close(); fs.rmSync(directory, { recursive: true, force: true }); });
  const intake = new AiLeadStore({ db: marketing.db });
  intake.receive(lead({ leadId: 'x-1', domain: 'x-fail.com', contactEmail: 'p@x-fail.com' }));

  // 无排除记录 → 不带 excludeReason
  assert.equal(intake.getRecord('x-1').excludeReason, undefined);

  // 写入排除档案（AI 公司判断：非精准）
  marketing.db.prepare(`INSERT INTO marketing_exclusions
    (id, dedupe_key, customer_id, company_name, country, contact_email, reason_code, reason, details_json, created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(
    'x-ex-1', 'x-dedupe-1', 'ai:x-1', 'X Fail Co', '', 'p@x-fail.com',
    'not_precise', '非精准：测试理由', '{}', new Date().toISOString(),
  );
  assert.equal(intake.getRecord('x-1').excludeReason, '非精准：测试理由');
  assert.equal(intake.list({ limit: 50 }).find((item) => item.leadId === 'x-1').excludeReason, '非精准：测试理由');

  // 解除排除后不再带出
  marketing.db.prepare("UPDATE marketing_exclusions SET resolved_at = ? WHERE id = 'x-ex-1'")
    .run(new Date().toISOString());
  assert.equal(intake.getRecord('x-1').excludeReason, undefined);
});
