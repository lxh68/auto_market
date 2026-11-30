import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { aiRegionToArea, loadFumengDirectory, resetFumengDirectoryCache } from '../src/lib/fumeng-directory.mjs';

test('aiRegionToArea：region 映射到孚盟大区体系、未知归未分区', () => {
  assert.equal(aiRegionToArea('Europe'), '欧洲区');
  assert.equal(aiRegionToArea('Asia'), '亚洲区');
  assert.equal(aiRegionToArea('North America'), '北美区');
  assert.equal(aiRegionToArea('South America'), '南美洲');
  assert.equal(aiRegionToArea('East-Aus'), '东澳区');
  assert.equal(aiRegionToArea('Unknown'), '未分区');
  assert.equal(aiRegionToArea(''), '未分区');
  assert.equal(aiRegionToArea(null), '未分区');
  assert.equal(aiRegionToArea('欧洲区'), '欧洲区'); // 已是中文大区原样保留
});

test('loadFumengDirectory：读取目录并缓存，缺文件降级空 Map 不抛错', (t) => {
  resetFumengDirectoryCache();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kulon-fumeng-dir-'));
  t.after(() => { resetFumengDirectoryCache(); fs.rmSync(dir, { recursive: true, force: true }); });
  const file = path.join(dir, 'fumeng-directory.json');
  fs.writeFileSync(file, JSON.stringify({ customers: {
    '594674343276871680': { ownerName: '杨辰颢', deptName: '客户开发部', area: '欧洲区' },
    '602242423712546816': { ownerName: '公海客户', deptName: '客户开发部', area: '北美区' },
  } }));

  const map = loadFumengDirectory(file);
  assert.equal(map.size, 2);
  assert.deepEqual(map.get('594674343276871680'), { ownerName: '杨辰颢', deptName: '客户开发部', area: '欧洲区' });
  // 二次读取命中 mtime 缓存
  assert.equal(loadFumengDirectory(file), map);

  // 文件损坏 → 返回已有缓存，不抛错
  fs.writeFileSync(file, '{ broken');
  fs.utimesSync(file, new Date(Date.now() + 1000), new Date(Date.now() + 1000));
  assert.equal(loadFumengDirectory(file).size, 2);

  // 完全不存在的文件、且无缓存 → 空 Map
  resetFumengDirectoryCache();
  assert.equal(loadFumengDirectory(path.join(dir, 'missing.json')).size, 0);
});
