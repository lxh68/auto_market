// 把项目 console-v2 构建产物同步进冻结快照，并重算 snapshot-manifest.json 中
// public/console-v2/ 子树的 sha256 条目（其余条目原样保留），最后 chmod 600。
// 用法：node scripts/sync-console-v2-to-snapshot.mjs
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const project = '/Users/allenlang/n8n项目';
const snapshot = path.join(project, '.data/recovery-backups/customer-summary-feishu-20261015-153750/release/restricted-source');
const srcDir = path.join(project, 'public/console-v2');
const dstDir = path.join(snapshot, 'public/console-v2');
const manifestPath = path.join(snapshot, 'snapshot-manifest.json');
const PREFIX = 'public/console-v2/';

function walk(dir, base = dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(abs, base, out);
    else if (entry.isFile()) out.push(path.relative(base, abs));
  }
  return out;
}

function sha256(file) {
  return createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

if (!fs.existsSync(srcDir)) {
  console.error('项目 console-v2 构建产物不存在：' + srcDir);
  process.exit(1);
}

// 1. 镜像同步（删除快照中不再存在的旧产物，如旧 hash 的 js/css）
const srcFiles = new Set(walk(srcDir));
for (const rel of walk(dstDir)) {
  if (!srcFiles.has(rel)) fs.rmSync(path.join(dstDir, rel));
}
for (const rel of srcFiles) {
  const to = path.join(dstDir, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(path.join(srcDir, rel), to);
}

// 2. 重算 manifest 中 public/console-v2/ 子树条目，其余原样保留
const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
for (const key of Object.keys(manifest)) {
  if (key.startsWith(PREFIX)) delete manifest[key];
}
for (const rel of walk(dstDir)) {
  manifest[PREFIX + rel.split(path.sep).join('/')] = sha256(path.join(dstDir, rel));
}
const sorted = Object.fromEntries(Object.entries(manifest).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)));
fs.writeFileSync(manifestPath, JSON.stringify(sorted, null, 2) + '\n');
fs.chmodSync(manifestPath, 0o600);

// 3. 自校验：按启动器口径逐条验一遍
let ok = 0;
for (const [name, expected] of Object.entries(sorted)) {
  const p = path.join(snapshot, name);
  if (!fs.existsSync(p) || sha256(p) !== expected) {
    console.error('manifest 校验失败：' + name);
    process.exit(1);
  }
  ok += 1;
}
const mode = (fs.statSync(manifestPath).mode & 0o777).toString(8);
console.log(`同步完成：console-v2 产物 ${srcFiles.size} 个文件；manifest 共 ${ok} 条（其中 console-v2 ${Object.keys(sorted).filter((k) => k.startsWith(PREFIX)).length} 条）；权限 ${mode}`);
