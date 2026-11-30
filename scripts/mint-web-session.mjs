// 铸造控制台会话 Cookie（冒烟用）：读 web-login-password.hash → issueWebSession → 输出 Cookie 头
import fs from 'node:fs';
import { issueWebSession, serializeWebSessionCookie } from '../src/lib/web-auth.mjs';

const hash = fs.readFileSync('/Users/allenlang/.config/kulon/web-login-password.hash', 'utf8').trim();
const token = issueWebSession(hash);
console.log(serializeWebSessionCookie(token));
