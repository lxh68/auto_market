// 刷新孚盟客户归属目录（业务员/部门/大区）：分页拉全量孚盟客户，写 .data/fumeng-directory.json。
// 纯只读孚盟接口，不改任何业务数据。用法（项目根运行）：
//   node scripts/refresh-fumeng-directory.mjs
// 由「可开发客户」模块通过 src/lib/fumeng-directory.mjs 懒加载（带 mtime 缓存，刷新后自动生效）。
import { FumengClient } from '../src/lib/fumeng-client.mjs';
import { createConfig } from '../src/config.mjs';
import fs from 'node:fs';
import path from 'node:path';

const config = createConfig();
const client = new FumengClient(config.fumeng);
const token = await client.getAccessToken();

const customers = new Map(); // key_id -> { ownerName, deptKey, area }
const deptKeys = new Set();
let from = 0;
let total = Number.POSITIVE_INFINITY;
let pages = 0;
const started = Date.now();

while (from < total) {
  const result = await client.post('/bill-server/pure/get_page_list', {
    moduleCode: 'NewBF001', optCode: 'otview',
    page: { from, size: 50 }, withoutRight: true,
    orderBy: { desc: 'desc', realFieldName: 'modify_date', tableCode: '1' },
  }, token);
  total = Number(result.data?.totalNum || 0);
  const list = result.data?.list || [];
  for (const item of list) {
    const id = String(item.key_id || '');
    if (!id) continue;
    customers.set(id, {
      ownerName: String(item._convert?.ownerCtId || ''),   // 业务员中文名；公海客户显示「公海客户」
      deptKey: String(item.ownerDeptKey || ''),             // 部门数字ID
      area: String(item._convert?.custAreas || ''),         // 大区中文名
    });
    if (item.ownerDeptKey) deptKeys.add(String(item.ownerDeptKey));
  }
  from += list.length;
  pages += 1;
  if (!list.length) break;
}
console.log(`孚盟全量客户 ${customers.size} 家 / ${pages} 页 / ${((Date.now() - started) / 1000).toFixed(0)}s / 部门 ${deptKeys.size} 个`);

// 部门中文名：列表接口只给数字ID，详情接口 _convert.ownerDeptKey 给中文名，按部门ID各抽样 1 家。
const deptNames = new Map();
for (const deptKey of deptKeys) {
  const sample = [...customers.entries()].find(([, info]) => info.deptKey === deptKey);
  if (!sample) continue;
  try {
    const detail = await client.post('/open-platform-server/pure/get_detail_info',
      { moduleCode: 'NewBF001', structId: 1, masterKeyId: sample[0] }, token);
    const customer = (Array.isArray(detail.data) ? detail.data : [detail.data])[0] || {};
    const name = String(customer._convert?.ownerDeptKey || '');
    deptNames.set(deptKey, /^\d+$/.test(name) ? deptKey : (name || deptKey));
  } catch {
    deptNames.set(deptKey, deptKey); // 详情失败保留数字ID，不阻断
  }
}

const output = {
  builtAt: new Date().toISOString(),
  totalCustomers: customers.size,
  deptNames: Object.fromEntries(deptNames),
  customers: Object.fromEntries([...customers].map(([id, info]) => [id, {
    ownerName: info.ownerName,
    deptName: deptNames.get(info.deptKey) || info.deptKey,
    area: info.area,
  }])),
};
const target = path.resolve('.data/fumeng-directory.json');
fs.writeFileSync(target, JSON.stringify(output));
console.log(`已写 ${target}`);
