import assert from 'node:assert/strict';
import test from 'node:test';
import { buildTestEmail, buildTestEmailDocument, validateTestEmailInput, TEST_PRODUCT_RECOMMENDATIONS } from '../src/lib/test-email.mjs';

const sales = {
  teamName: 'MEAN WELL KULON TEAM',
  email: 'marketing@kulon.com',
  companyName: 'Hangzhou Kulon Electronics Co.,Ltd.',
  website: 'https://meanwell-led.com/',
  signatureBackgroundUrl: 'https://meanwell.business/sign_images/bgc.png',
};

const pricedProducts = [
  { model: 'RSP-500-24', price: 120.5, currency: 'CNY', availability: 'In Stock', imageUrl: '' },
  { model: 'LRS-350-12', price: 45, currency: 'CNY', availability: 'In Stock', imageUrl: '' },
];

test('validateTestEmailInput 收件邮箱必填且格式合法', () => {
  assert.throws(() => validateTestEmailInput({ email: '' }), /收件邮箱/);
  assert.throws(() => validateTestEmailInput({ email: 'not-an-email' }), /收件邮箱/);
  const input = validateTestEmailInput({ email: ' Test@Example.com ', name: ' Amy ', phone: ' +86 138 0000 0000 ' });
  assert.deepEqual(input, { to: 'test@example.com', name: 'Amy', phone: '+86 138 0000 0000' });
});

test('buildTestEmail 与真实首封同款：称呼转义、电话进正文、主题同风格', () => {
  const message = buildTestEmail({
    email: 'test@example.com',
    name: 'Amy <script>',
    phone: '+86 138 0000 0000',
    sales,
  });
  assert.equal(message.to, 'test@example.com');
  assert.equal(message.subject, 'Power supply options for your company');
  assert.ok(message.html.includes('Dear Amy &lt;script&gt;,'), '称呼应转义后进入 HTML');
  assert.ok(!message.html.includes('<script>'), 'HTML 输出不得携带可执行标签');
  assert.ok(message.html.includes('phone or WhatsApp at +86 138 0000 0000'));
  assert.ok(message.text.includes('Dear Amy <script>,'), '纯文本保留原文');
  assert.ok(message.text.includes(sales.email), '纯文本含签名邮箱');
  assert.ok(message.html.includes('A practical starting point for your company.'), '真实模板市场句式');
});

test('buildTestEmail 产品卡与真实首封同款：报价卡+报价库字段+退订脚注', () => {
  const message = buildTestEmail({
    email: 'test@example.com',
    name: 'Amy',
    phone: '',
    sales,
    pricedProducts,
    priceListDate: '2026-08-29',
    showPrices: false,
    unsubscribeUrl: 'https://meanwell.business/unsubscribe?u=1',
  });
  assert.ok(message.html.includes('Selected MEAN WELL models'), '真实报价卡区块标题');
  assert.ok(message.html.includes('RSP-500-24') && message.html.includes('LRS-350-12'), '型号进报价卡');
  assert.ok(message.html.includes('Reply for the latest quote'), '隐藏价格时卡片给询价话术');
  assert.ok(!message.html.includes('CNY 120.50'), '隐藏价格时不渲染价格数字');
  assert.ok(message.html.includes('unsubscribe here'), '真实模板退订脚注');
  assert.ok(message.text.includes('RSP-500-24 (In Stock)'), '纯文本列型号');
});

test('buildTestEmail showPrices=true 时渲染价格与报价日期', () => {
  const message = buildTestEmail({
    email: 'test@example.com',
    name: 'Amy',
    phone: '',
    sales,
    pricedProducts,
    priceListDate: '2026-08-29',
    showPrices: true,
  });
  assert.ok(message.html.includes('CNY 120.50 / PC'), '价格进报价卡');
  assert.ok(message.html.includes('List updated 2026-08-29.'), '报价日期进脚注');
});

test('buildTestEmail 留空名字与电话：称呼回退 Dear Team 且无电话句', () => {
  const message = buildTestEmail({ email: 'test@example.com', name: '', phone: '', sales });
  assert.ok(message.html.includes('Dear Team,'));
  assert.ok(!message.html.includes('phone or WhatsApp'));
});

test('buildTestEmailDocument 含主题栏与收件人', () => {
  const message = buildTestEmail({ email: 'test@example.com', name: 'Amy', phone: '', sales });
  const document = buildTestEmailDocument(message);
  assert.ok(document.includes('主题：Power supply options for your company'));
  assert.ok(document.includes('收件人：test@example.com'));
});

test('TEST_PRODUCT_RECOMMENDATIONS 覆盖报价库主力系列族', () => {
  assert.equal(TEST_PRODUCT_RECOMMENDATIONS.length, 8);
  assert.ok(TEST_PRODUCT_RECOMMENDATIONS.every((item) => / SERIES$/.test(item.name)));
});
