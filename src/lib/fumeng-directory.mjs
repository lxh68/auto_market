// 孚盟客户归属目录（2026-11-19 拍板）：把孚盟接口返回的「业务员/部门/大区」按客户ID落到本地 JSON，
// 供「可开发客户」模块与导出 Excel 回填。纯只读，文件缺失/损坏时降级为空目录，不阻断主流程。
//
// 目录文件由 scripts/refresh-fumeng-directory.mjs 生成（开放平台全局凭证分页拉全量客户，
// ownerCtId→业务中文名、ownerDeptKey→部门中文名、custAreas→大区中文名）。
// 与三个活库一样放 .data/ 下，不进冻结快照 manifest（是活数据不是代码）。

import fs from 'node:fs';
import path from 'node:path';

const DEFAULT_FILE = path.resolve('.data/fumeng-directory.json');

// AI 获客线索不在孚盟建档，没有孚盟大区；用起草时的 region 映射到孚盟同一套大区名称，
// 保证「可开发客户」按大区分表时两套来源口径一致。
export const AI_REGION_TO_AREA = {
  Europe: '欧洲区',
  Asia: '亚洲区',
  'North America': '北美区',
  'South America': '南美洲',
  'East-Aus': '东澳区',
  Africa: '中非区',
  China: '中国区',
  Oceania: '东澳区',
};

export function aiRegionToArea(region) {
  const key = String(region || '').trim();
  if (!key || /^unknown$/i.test(key)) return '未分区';
  return AI_REGION_TO_AREA[key] || key;
}

let cache = null;
let cacheMtime = 0;

/** 读取目录（带 mtime 缓存），返回 Map<customerId, {ownerName, deptName, area}>；失败降级空 Map。 */
export function loadFumengDirectory(file = DEFAULT_FILE) {
  try {
    const stat = fs.statSync(file);
    const mtime = stat.mtimeMs;
    if (cache && mtime === cacheMtime) return cache;
    const data = JSON.parse(fs.readFileSync(file, 'utf8'));
    const map = new Map();
    const customers = data && typeof data.customers === 'object' ? data.customers : {};
    for (const [id, info] of Object.entries(customers)) {
      if (!id || !info) continue;
      map.set(String(id), {
        ownerName: String(info.ownerName || ''),
        deptName: String(info.deptName || ''),
        area: String(info.area || ''),
      });
    }
    cache = map;
    cacheMtime = mtime;
    return map;
  } catch {
    // 文件不存在/损坏：返回已有缓存或空目录，绝不抛错影响导出
    return cache || new Map();
  }
}

/** 仅供测试：清缓存。 */
export function resetFumengDirectoryCache() {
  cache = null;
  cacheMtime = 0;
}
