import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEmailHtml,
  buildFirstTouchEmailHtml,
  buildFirstTouchEmailText,
  buildSecondTouchEmailHtml,
  buildSecondTouchEmailText,
  buildSecondTouchSubject,
  buildThirdTouchSubject,
  buildEmailSignatureHtml,
  getPublicSignature,
} from '../src/lib/email-composer.mjs';

const sales = {
  teamName: 'MEAN WELL KULON TEAM',
  email: 'Sales@kulon.com',
  companyName: 'Hangzhou Kulon Electronics Co.,Ltd.',
  website: 'https://meanwell-led.com/',
  logoUrl: 'https://cdn.shopify.com/kulon-logo.png',
  signatureBackgroundUrl: 'https://meanwell.business/sign_images/bgc.png',
};

const sampleProducts = [
  { model: 'LRS-350-24', price: 105, currency: 'CNY', availability: 'In Stock' },
  {
    model: 'HDR-60-24', price: 63, currency: 'CNY', availability: 'In Stock',
    imageUrl: 'https://assets.example.test/hdr-60-24.jpg',
    imageLabel: 'DIN-rail representative image',
  },
];

test('email signature uses the approved team identity and public links', () => {
  const signature = getPublicSignature(sales);
  const html = buildEmailSignatureHtml(sales);

  assert.equal(signature.websiteLabel, 'meanwell-led.com');
  assert.match(html, /MEAN WELL KULON TEAM/);
  assert.match(html, /mailto:Sales@kulon\.com/);
  assert.match(html, /https:\/\/meanwell-led\.com\//);
  assert.match(html, /https:\/\/meanwell\.business\/sign_images\/bgc\.png/);
  assert.doesNotMatch(html, /WhatsApp|WeChat|Mr\. Brown/i);
});

test('email HTML escapes editable body content before appending the signature', () => {
  const html = buildEmailHtml({
    body: 'Dear Customer,\n<script>alert("x")</script>',
    sales,
  });

  assert.match(html, /Dear Customer,<br>/);
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /Sales@kulon\.com/);
});

test('first-touch HTML uses the approved layout around AI copy and hides prices by default', () => {
  const html = buildFirstTouchEmailHtml({
    body: 'Dear Maria,\n\nWe can review your requirement and suggest suitable categories.',
    sales,
    customer: { companyName: 'Example Power', country: 'India' },
    contact: { name: 'Maria Lopez' },
    pricedProducts: sampleProducts,
    priceListDate: '2026-08-29',
    region: 'Asia',
  });

  assert.match(html, /KULON/);
  assert.match(html, /https:\/\/cdn\.shopify\.com\/kulon-logo\.png/);
  assert.match(html, /background:#fff;border-bottom:1px solid #dbe6e1/);
  assert.match(html, /Selected MEAN WELL/);
  assert.match(html, /3000\+/);
  assert.match(html, /What you can expect/);
  assert.match(html, /Dear Maria Lopez,/);
  assert.match(html, /We can review your requirement/);
  assert.match(html, /LRS-350-24/);
  assert.match(html, /https:\/\/assets\.example\.test\/hdr-60-24\.jpg/);
  assert.match(html, /DIN-rail representative image/);
  assert.match(html, /In Stock/);
  assert.match(html, /Request a better quotation/);
  assert.doesNotMatch(html, /Dear Maria Lopez,.*Dear Maria Lopez,/s);
  assert.match(html, /mailto:Sales@kulon\.com\?subject=MEAN%20WELL%20distributor%20quotation/);
  // P4 拍板：默认隐藏价格——不出现货币/金额/价格脚注/价格简报措辞，换成报价引导。
  assert.doesNotMatch(html, /CNY|USD|EUR|GBP|Price list updated|DISTRIBUTOR PRICE BRIEF|REFERENCE CURRENCY|\/ PC/i);
  assert.match(html, /MODEL BRIEF/);
  assert.match(html, /A practical model reference/);
  assert.match(html, /Reply for the latest quote/);
  assert.match(html, /Reply with your target models, quantity and destination for a current quotation\./);
});

test('first-touch HTML restores full price language only when showPrices is enabled', () => {
  const html = buildFirstTouchEmailHtml({
    body: 'Industrial power supply support.',
    sales,
    customer: { companyName: 'Example Power', country: 'India' },
    contact: { name: 'Maria Lopez' },
    pricedProducts: sampleProducts,
    priceListDate: '2026-08-29',
    showPrices: true,
  });
  assert.match(html, /DISTRIBUTOR PRICE BRIEF/);
  assert.match(html, /CNY \/ PC/);
  assert.match(html, /CNY 105\.00 \/ PC/);
  assert.match(html, /List updated 2026-08-29/);
});

test('first-touch market line uses the sales region, never the country', () => {
  const html = buildFirstTouchEmailHtml({
    body: 'Industrial power supply support.',
    sales,
    customer: { companyName: 'Example Power', country: '土耳其', countryEnglish: 'Turkey' },
    contact: { name: 'Maria Lopez' },
    region: 'Europe',
  });
  assert.match(html, /Example Power in the European market/);
  assert.doesNotMatch(html, /土耳其|Turkey/i);

  const htmlUnknown = buildFirstTouchEmailHtml({
    body: 'Industrial power supply support.',
    sales,
    customer: { companyName: 'Example Power', country: 'Turkey' },
    contact: { name: 'Maria Lopez' },
    region: 'Unknown',
  });
  assert.match(htmlUnknown, /A practical starting point for Example Power\./);
  assert.doesNotMatch(htmlUnknown, /Turkey/i);
});

test('first-touch output removes CJK-only market labels and contact greetings', () => {
  const input = {
    body: 'Dear 黄至诚,\n\nIndustrial power supply support for your applications.',
    sales,
    customer: { companyName: 'Example Power', country: '法国' },
    contact: { name: '黄至诚' },
    pricedProducts: [{ model: 'LRS-350-24', price: 15.31, currency: 'USD', availability: 'In Stock' }],
  };
  const html = buildFirstTouchEmailHtml(input);
  const text = buildFirstTouchEmailText(input);
  assert.doesNotMatch(html, /[㐀-鿿豈-﫿]/);
  assert.doesNotMatch(text, /[㐀-鿿豈-﫿]/);
  assert.match(html, /Dear Example Power Team,/);
  // P4：默认隐藏价格，价格只在 showPrices=true 时出现。
  assert.doesNotMatch(html, /USD 15\.31/);
  assert.doesNotMatch(text, /USD 15\.31/);
  assert.match(text, /LRS-350-24 \(In Stock\)/);
  const priced = buildFirstTouchEmailText({ ...input, showPrices: true });
  assert.match(priced, /USD 15\.31/);
});

test('contact name cleaning falls back to the company team greeting', () => {
  const greetingFor = (name) => buildFirstTouchEmailText({
    body: 'Industrial power supply support for your applications.',
    sales,
    customer: { companyName: 'Example Power' },
    contact: { name },
  }).split('\n')[0];

  // 转义残留/占位名/部门词/纯中文 → 回退公司团队称呼；真名保留原样，不做强制大写。
  assert.equal(greetingFor('u0022'), 'Dear Example Power Team,');
  assert.equal(greetingFor('"Maria"'), 'Dear Maria,');
  assert.equal(greetingFor('Info'), 'Dear Example Power Team,');
  assert.equal(greetingFor('sales'), 'Dear Example Power Team,');
  assert.equal(greetingFor('Buyer'), 'Dear Example Power Team,');
  assert.equal(greetingFor('无'), 'Dear Example Power Team,');
  assert.equal(greetingFor('ljones'), 'Dear ljones,');
  assert.equal(greetingFor('Maria Lopez'), 'Dear Maria Lopez,');
  assert.equal(greetingFor(''), 'Dear Example Power Team,');
});

test('first and follow-up emails always carry the visible unsubscribe line', () => {
  const unsubscribeUrl = 'https://brevo-webhook.kulon.net/unsubscribe?t=AbCdEf123456';
  const firstInput = {
    body: 'Industrial power supply support for your applications.',
    sales,
    customer: { companyName: 'Example Power' },
    contact: { name: 'Maria Lopez' },
    pricedProducts: sampleProducts,
    unsubscribeUrl,
    region: 'Asia',
  };
  const followInput = {
    sales,
    customer: { companyName: 'Example Power' },
    contact: { name: 'Maria Lopez' },
    draft: { industry: 'Industrial automation' },
    pricedProducts: sampleProducts,
    unsubscribeUrl,
    touchNumber: 2,
  };
  for (const content of [
    buildFirstTouchEmailHtml(firstInput),
    buildFirstTouchEmailText(firstInput),
    buildSecondTouchEmailHtml(followInput),
    buildSecondTouchEmailText(followInput),
    buildSecondTouchEmailHtml({ ...followInput, touchNumber: 3 }),
    buildSecondTouchEmailText({ ...followInput, touchNumber: 3 }),
  ]) {
    assert.match(content, /unsubscribe here/);
    assert.match(content, /brevo-webhook\.kulon\.net/);
  }
  // 未配置退订地址时不渲染死链。
  assert.doesNotMatch(buildFirstTouchEmailHtml({ ...firstInput, unsubscribeUrl: '' }), /unsubscribe here/);
});

test('second-touch output uses four products, hides prices by default, and has no tracking language', () => {
  const input = {
    sales,
    customer: { companyName: 'Apex Controls', country: '印度', countryEnglish: 'India' },
    contact: { name: 'Raj' },
    draft: { industry: 'Industrial automation' },
    pricedProducts: Array.from({ length: 6 }, (_, index) => ({
      model: `MODEL-${index + 1}`,
      price: 10 + index,
      currency: 'USD',
      availability: 'In Stock',
      imageUrl: `https://assets.example.test/model-${index + 1}.png`,
    })),
    priceListDate: '2026-08-29',
  };
  const subject = buildSecondTouchSubject(input);
  const html = buildSecondTouchEmailHtml(input);
  const text = buildSecondTouchEmailText(input);

  assert.equal(subject, 'A short MEAN WELL shortlist for Apex Controls');
  assert.doesNotMatch(html, /FOLLOW-UP|SECOND TOUCH|Focused model selection/i);
  assert.match(html, /A shorter list/);
  assert.match(html, /MODEL-4/);
  assert.doesNotMatch(html, /MODEL-5/);
  assert.match(html, /In Stock/);
  // P4：默认隐藏价格。
  assert.doesNotMatch(`${html}\n${text}`, /USD 10\.00|\/ PC|Reference prices are shown in|prices are initial USD references/i);
  assert.match(html, /Reply for the latest quote/);
  assert.doesNotMatch(`${subject}\n${html}\n${text}`, /opened|tracking|打开/i);
  assert.doesNotMatch(`${subject}\n${html}\n${text}`, /[㐀-鿿豈-﫿]/);
});

test('follow-up prices only appear when showPrices is enabled, and third touch keeps the closing-the-loop language', () => {
  const input = {
    sales,
    customer: { companyName: 'Apex Controls', country: '印度', countryEnglish: 'India' },
    contact: { name: 'Raj' },
    draft: { industry: 'Industrial automation' },
    pricedProducts: Array.from({ length: 6 }, (_, index) => ({
      model: `MODEL-${index + 1}`,
      price: 10 + index,
      currency: 'USD',
      availability: 'In Stock',
      imageUrl: `https://assets.example.test/model-${index + 1}.png`,
    })),
    priceListDate: '2026-08-29',
    showPrices: true,
  };
  const html = buildSecondTouchEmailHtml(input);
  assert.match(html, /USD 10\.00 \/ PC/);
  assert.match(html, /Reference prices are shown in USD per piece/);

  const thirdHtml = buildSecondTouchEmailHtml({ ...input, touchNumber: 3, showPrices: false });
  const thirdText = buildSecondTouchEmailText({ ...input, touchNumber: 3, showPrices: false });
  assert.equal(buildThirdTouchSubject({ customer: input.customer }), 'Following up: MEAN WELL shortlist for Apex Controls');
  assert.match(thirdHtml, /ONE LAST SHORTLIST/);
  assert.match(thirdHtml, /close the loop here/);
  assert.match(thirdText, /close the loop here/);
  assert.doesNotMatch(`${thirdHtml}\n${thirdText}`, /USD 10\.00|\/ PC/i);
});
