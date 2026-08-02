import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildEmailHtml,
  buildEmailSignatureHtml,
  getPublicSignature,
} from '../src/lib/email-composer.mjs';

const sales = {
  teamName: 'MEAN WELL KULON TEAM',
  email: 'Sales@kulon.com',
  companyName: 'Hangzhou Kulon Electronics Co.,Ltd.',
  website: 'https://meanwell-led.com/',
  signatureBackgroundUrl: 'https://meanwell.business/sign_images/bgc.png',
};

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
