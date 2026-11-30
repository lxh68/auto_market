// 控制台登录密码一键重置（忘记密码时的自救通道，2026-11-23 用户拍板）：
//   node scripts/reset-web-password.mjs <新密码>
//   node scripts/reset-web-password.mjs            （无参数则交互式输入，输入不回显）
//
// 做三件事：
//   1) scrypt 哈希新密码 → 写回 .env 的 WEB_LOGIN_PASSWORD_HASH（复用 persistWebPassword，含 0600 权限）
//   2) 同步 ~/.config/kulon/web-login-password.hash（冒烟脚本 mint-web-session.mjs 读的就是它）
//   3) 提醒重启 8787 后生效（服务启动时读 .env，改完不重启仍验旧密码）
//
// 注意：改密码会使所有已登录会话失效（会话签名密钥=密码哈希），所有人需用新密码重新登录。
// 密码本身不落任何文件——只落哈希，明文仅存在于你敲入的这一刻。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createConfig } from '../src/config.mjs';
import { persistWebPassword, verifyWebPassword, validateWebPassword } from '../src/lib/web-auth.mjs';

const require = createRequire(import.meta.url);
const projectRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HASH_FILE = path.join(process.env.HOME || '', '.config', 'kulon', 'web-login-password.hash');

async function main() {
  let password = String(process.argv[2] || '').trim();
  if (!password) {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    process.stdout.write('请输入新的控制台登录密码（输入不回显，至少 8 位）：');
    password = String(await rl.question('', { signal: AbortSignal.timeout(120000) }).catch(() => '')).trim();
    rl.close();
  }
  try {
    validateWebPassword(password); // 与系统同规则：8-256 字符、非空字符
  } catch (error) {
    console.error(`✗ ${error.message}，未做任何修改。`);
    process.exit(1);
  }

  const config = createConfig();
  const envPath = path.join(projectRoot, '.env');

  // 落盘：scrypt 哈希写 .env（复用系统同款函数，含 0600 权限与旧行清理）
  const hash = await persistWebPassword(config, password, { envPath });
  if (!verifyWebPassword(password, hash)) {
    console.error('✗ 哈希落盘后自校验失败，请勿重启服务并联系排查。');
    process.exit(1);
  }

  // 同步冒烟用哈希文件
  fs.mkdirSync(path.dirname(HASH_FILE), { recursive: true });
  fs.writeFileSync(HASH_FILE, hash, { mode: 0o600 });
  fs.chmodSync(HASH_FILE, 0o600);

  console.log('✓ 控制台登录密码已重置（.env 的 WEB_LOGIN_PASSWORD_HASH 与冒烟哈希文件均已更新）。');
  console.log('  → 重启 8787 后用新密码登录：env -u PYTHONPATH -u PYTHONHOME /usr/bin/python3 scripts/kulon-control.py start');
  console.log('  → 所有旧登录会话已失效，需要重新登录。');
}

main().catch((error) => {
  console.error('✗ 重置失败：', error.message);
  process.exit(1);
});
