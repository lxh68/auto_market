import http from 'node:http';
import { loadEnv } from '../src/config.mjs';

const env = { ...loadEnv(), ...process.env };
const host = '127.0.0.1';
const port = Number(env.BREVO_GATEWAY_PORT || 8790);
const target = new URL(env.BREVO_GATEWAY_TARGET || 'http://127.0.0.1:8787/api/webhooks/brevo');

// P02：退订页也必须能从公网访问，但控制台 8787 仍然不直接暴露，
// 所以走同一条网关通道，只额外放行这一个路径。
const UNSUBSCRIBE_PATH = '/api/public/unsubscribe';

function forward(request, response, { path, method, headers }) {
  const upstream = http.request({
    hostname: target.hostname,
    port: target.port,
    path,
    method,
    headers,
  }, (upstreamResponse) => {
    response.writeHead(upstreamResponse.statusCode || 502, {
      'content-type': upstreamResponse.headers['content-type'] || 'application/json',
      'cache-control': 'no-store',
    });
    upstreamResponse.pipe(response);
  });
  upstream.on('error', () => {
    response.writeHead(502, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end('{"error":"upstream_unavailable"}');
  });
  request.pipe(upstream);
}

const server = http.createServer((request, response) => {
  const url = new URL(request.url, `http://${request.headers.host || host}`);
  const isWebhook = request.method === 'POST' && url.pathname === '/api/webhooks/brevo';
  const isUnsubscribe = (request.method === 'GET' || request.method === 'POST')
    && url.pathname === UNSUBSCRIBE_PATH;

  if (!isWebhook && !isUnsubscribe) {
    response.writeHead(404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end('{"error":"not_found"}');
    return;
  }

  // webhook 沿用既有配置里的完整目标路径；退订页按原路径透传（query 携带加密 token，不能丢）。
  forward(request, response, {
    path: isWebhook ? `${target.pathname}${url.search}` : `${url.pathname}${url.search}`,
    method: request.method,
    headers: isWebhook
      ? {
        'content-type': request.headers['content-type'] || 'application/json',
        authorization: request.headers.authorization || '',
      }
      : { 'content-type': request.headers['content-type'] || 'application/x-www-form-urlencoded' },
  });
});

server.listen(port, host, () => {
  console.log(`Brevo-only gateway: http://${host}:${port}/api/webhooks/brevo`);
  console.log(`Unsubscribe passthrough: http://${host}:${port}${UNSUBSCRIBE_PATH}`);
});
