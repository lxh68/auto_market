import fs from 'node:fs/promises';
import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createConfig, getCapabilityStatus } from './config.mjs';
import { AppError } from './lib/errors.mjs';
import { buildEmailHtml, getPublicSignature } from './lib/email-composer.mjs';
import { DeliveryStore } from './lib/delivery-store.mjs';
import { FeishuClient } from './lib/feishu-client.mjs';
import { FumengClient } from './lib/fumeng-client.mjs';
import { OpenAIClient } from './lib/openai-client.mjs';
import { DraftService } from './services/draft-service.mjs';

const config = createConfig();
const fumeng = new FumengClient(config.fumeng);
const openai = new OpenAIClient(config.openai);
const feishu = new FeishuClient(config.feishu);
const drafts = new DraftService({ fumeng, openai, sales: config.sales });
const delivery = new DeliveryStore({ databasePath: path.resolve(config.brevo.databasePath) });
const publicDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
};

function sendJson(response, status, body) {
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
  });
  response.end(JSON.stringify(body));
}

async function readBody(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > 1_000_000) {
      throw new AppError('请求内容过大', { status: 413, code: 'PAYLOAD_TOO_LARGE' });
    }
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new AppError('请求不是有效 JSON', { status: 400, code: 'INVALID_JSON' });
  }
}

async function handleApi(request, response, url) {
  if (request.method === 'GET' && url.pathname === '/api/health') {
    return sendJson(response, 200, {
      ok: true,
      capabilities: getCapabilityStatus(config),
      model: config.openai.model,
      bind: `${config.server.host}:${config.server.port}`,
    });
  }

  if (request.method === 'GET' && url.pathname === '/api/customers') {
    const result = await fumeng.listCustomers({
      from: url.searchParams.get('from'),
      size: url.searchParams.get('size'),
      scope: url.searchParams.get('scope'),
      sortBy: url.searchParams.get('sortBy'),
      sortDirection: url.searchParams.get('sortDirection'),
    });
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/email/signature') {
    return sendJson(response, 200, { signature: getPublicSignature(config.sales) });
  }

  if (request.method === 'GET' && url.pathname === '/api/delivery') {
    const result = delivery.getDashboard({
      limit: url.searchParams.get('limit'),
      status: url.searchParams.get('status'),
    });
    return sendJson(response, 200, {
      ...result,
      webhookConfigured: Boolean(config.brevo.webhookToken),
      publicUrlConfigured: Boolean(config.brevo.webhookPublicUrl),
    });
  }

  if (request.method === 'POST' && url.pathname === '/api/webhooks/brevo') {
    if (!config.brevo.webhookToken) {
      throw new AppError('Brevo Webhook 尚未配置', {
        status: 503,
        code: 'BREVO_WEBHOOK_NOT_CONFIGURED',
      });
    }
    const authorization = String(request.headers.authorization || '');
    const bearer = authorization.toLowerCase().startsWith('bearer ')
      ? authorization.slice(7).trim()
      : '';
    const candidate = bearer || String(request.headers['x-brevo-webhook-token'] || '').trim();
    const expected = Buffer.from(config.brevo.webhookToken);
    const received = Buffer.from(candidate);
    if (!candidate || received.length !== expected.length || !crypto.timingSafeEqual(received, expected)) {
      throw new AppError('Brevo Webhook 鉴权失败', { status: 401, code: 'UNAUTHORIZED' });
    }
    const result = delivery.ingest(await readBody(request));
    return sendJson(response, 202, { ok: true, ...result });
  }

  if (request.method === 'POST' && url.pathname === '/api/email/preview') {
    const body = await readBody(request);
    return sendJson(response, 200, {
      html: buildEmailHtml({ body: body.emailBody || '', sales: config.sales }),
    });
  }

  const contactMatch = url.pathname.match(/^\/api\/customers\/([^/]+)\/contacts$/);
  if (request.method === 'GET' && contactMatch) {
    const items = await fumeng.listContacts(decodeURIComponent(contactMatch[1]));
    return sendJson(response, 200, { items });
  }

  if (request.method === 'POST' && url.pathname === '/api/drafts/generate') {
    const body = await readBody(request);
    const result = await drafts.generate(body);
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/feishu/schema') {
    const result = await feishu.checkDraftFields();
    return sendJson(response, 200, result);
  }

  if (request.method === 'GET' && url.pathname === '/api/feishu/drafts') {
    const result = await feishu.listDraftRecords({ limit: url.searchParams.get('limit') });
    return sendJson(response, 200, result);
  }

  if (request.method === 'POST' && url.pathname === '/api/feishu/drafts') {
    const body = await readBody(request);
    if (!body.customer || !body.contact || !body.draft) {
      throw new AppError('缺少 customer、contact 或 draft', {
        status: 400,
        code: 'VALIDATION_ERROR',
      });
    }
    const record = await feishu.createDraftRecord(body);
    return sendJson(response, 201, { record });
  }

  throw new AppError('接口不存在', { status: 404, code: 'NOT_FOUND' });
}

async function serveStatic(response, pathname) {
  const relative = pathname === '/' ? 'index.html' : pathname.replace(/^\//, '');
  const target = path.resolve(publicDir, relative);
  if (!target.startsWith(`${publicDir}${path.sep}`)) {
    throw new AppError('文件不存在', { status: 404, code: 'NOT_FOUND' });
  }
  try {
    const body = await fs.readFile(target);
    response.writeHead(200, {
      'content-type': MIME_TYPES[path.extname(target)] || 'application/octet-stream',
      'cache-control': 'no-cache',
      'x-content-type-options': 'nosniff',
      'content-security-policy': "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'",
    });
    response.end(body);
  } catch (error) {
    if (error.code === 'ENOENT') {
      throw new AppError('文件不存在', { status: 404, code: 'NOT_FOUND' });
    }
    throw error;
  }
}

const server = http.createServer(async (request, response) => {
  try {
    const url = new URL(request.url, `http://${request.headers.host || 'localhost'}`);
    if (url.pathname.startsWith('/api/')) {
      await handleApi(request, response, url);
    } else if (request.method === 'GET') {
      await serveStatic(response, url.pathname);
    } else {
      throw new AppError('请求方法不支持', { status: 405, code: 'METHOD_NOT_ALLOWED' });
    }
  } catch (error) {
    const status = error instanceof AppError ? error.status : 500;
    const code = error instanceof AppError ? error.code : 'INTERNAL_ERROR';
    if (status >= 500) console.error(error);
    sendJson(response, status, {
      error: { code, message: error.message || '服务内部错误', details: error.details },
    });
  }
});

server.listen(config.server.port, config.server.host, () => {
  console.log(`V2 review service: http://${config.server.host}:${config.server.port}`);
  console.log('Email sending and Fumeng write-back are disabled in this version.');
});
