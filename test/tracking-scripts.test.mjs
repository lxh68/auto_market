import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

test('Brevo tunnel dry-run validates local configuration without exposing a token', () => {
  const result = spawnSync(
    process.execPath,
    ['scripts/run-brevo-tunnel.mjs', '--dry-run'],
    {
      encoding: 'utf8',
      env: {
        ...process.env,
        BREVO_TUNNEL_ID: '7d4a0578-48ad-4955-a18f-bbac6e16ff81',
        CLOUDFLARED_BIN: process.execPath,
        CLOUDFLARED_ORIGIN_CERT: fileURLToPath(import.meta.url),
      },
    },
  );

  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout);
  assert.equal(output.tokenStored, false);
  assert.match(output.tunnelId, /^[0-9a-f-]{36}$/);
  assert.equal(result.stdout.includes('eyJ'), false);
});
