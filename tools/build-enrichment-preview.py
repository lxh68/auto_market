#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
生成《补全客户预览模块》静态 HTML：Apollo 补全 vs AI 兜底补全 全字段对照。
数据源：.data/marketing.sqlite → enrichment_runs（只读，不改任何生产数据）。
数据以 JSON 内嵌、前端按需渲染字段列表（打开秒开、点开卡片才展开全字段）。
默认输出到 public/enrichment-preview.html（8787 控制台「补全客户预览」模块经 iframe 加载，重新生成即刷新数据）。
用法：python3 tools/build-enrichment-preview.py [输出.html]
"""
import json
import sqlite3
import sys
from datetime import datetime
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
DB = ROOT / '.data' / 'marketing.sqlite'
OUT = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / 'public' / 'enrichment-preview.html'

RUN_COLS = ['id', 'customer_id', 'company_name', 'status', 'confidence',
            'contact_email', 'contact_name', 'apollo_org_id', 'apollo_person_id',
            'research_source', 'created_at', 'error', 'feishu_record_id', 'feishu_sync_status']


def load_runs(conn, where, params):
    rows = conn.execute(
        f"SELECT {', '.join(RUN_COLS)}, changes_json, details_json FROM enrichment_runs "
        f"WHERE {where} ORDER BY created_at DESC", params).fetchall()
    out = []
    for r in rows:
        item = {c: r[i] for i, c in enumerate(RUN_COLS)}
        for j, c in enumerate(['changes_json', 'details_json']):
            raw = r[len(RUN_COLS) + j]
            try:
                item[c] = json.loads(raw) if raw else None
            except Exception:
                item[c] = raw
        out.append(item)
    return out


def dist(items):
    return '、'.join(f'{k} × {v}' for k, v in items) if items else '（无）'


def org_rate(runs):
    n = sum(1 for r in runs if (r.get('details_json') or {}).get('enrichment', {}).get('organization')
            or (r.get('details_json') or {}).get('organization'))
    return f'{n}/{len(runs)}'


def main():
    conn = sqlite3.connect(f'file:{DB}?mode=ro', uri=True)
    apollo = load_runs(conn, "research_source IN ('new','completion') AND status='enriched' AND created_at >= ?",
                       ('2026-10-25',))
    apollo_total = conn.execute(
        "SELECT COUNT(*) FROM enrichment_runs WHERE research_source IN ('new','completion') AND status='enriched'"
    ).fetchone()[0]
    apollo_src = conn.execute(
        "SELECT research_source, COUNT(*) FROM enrichment_runs WHERE research_source IN ('new','completion') "
        "AND status='enriched' AND created_at >= '2026-10-25' GROUP BY research_source").fetchall()
    fallback = load_runs(conn, "research_source = 'fallback'", ())
    fb_reasons = conn.execute(
        "SELECT json_extract(details_json,'$.fallback.reason'), COUNT(*) FROM enrichment_runs "
        "WHERE research_source='fallback' GROUP BY 1").fetchall()
    conn.close()

    from collections import Counter
    src_counter = Counter()
    for r in fallback:
        for s in ((r.get('details_json') or {}).get('sources') or []):
            src_counter[s] += 1

    now = datetime.now().strftime('%Y-%m-%d %H:%M')

    # 内嵌数据（紧凑 JSON；把 '</' 转义防破坏 <script> 标签）
    data_json = json.dumps({'apollo': apollo, 'fallback': fallback},
                           ensure_ascii=False, separators=(',', ':')).replace('</', '<\\/')

    compare = '''
    <table class="cmp">
      <tr><th>维度</th><th>Apollo 补全客户</th><th>AI 补全客户（兜底）</th></tr>
      <tr><td>触发时机</td><td>正常背调流程（matchPerson / revealPerson）</td>
          <td>Apollo 额度耗尽 / reveal 预算耗尽时自动接管，不硬暂停</td></tr>
      <tr><td>组织画像 organization</td><td>Apollo 组织库：industry、city、state、keywords、规模等</td>
          <td>官网抓取：title、description、domain，evidenceSource=official_website</td></tr>
      <tr><td>人员 person</td><td>Apollo 人员库：person id、姓名、职位、emailStatus、raw 原始返回</td>
          <td>孚盟已有联系人 / 官网公开邮箱 / 域名模式推断（pattern_inferred）</td></tr>
      <tr><td>邮箱来源 sources</td><td>Apollo 邮箱（verified / guessed 等 emailStatus）</td>
          <td>fumeng（CRM 已有）、official_website（官网公开）、pattern_inferred（推断）</td></tr>
      <tr><td>邮箱验证</td><td>emailStatus + emailVerified</td>
          <td>官网公开=可信；推断邮箱标记 needsReview 待人工核</td></tr>
      <tr><td>Apollo ID</td><td>apollo_org_id / apollo_person_id 有值</td><td>空</td></tr>
      <tr><td>额度消耗</td><td>消耗 Apollo 积分</td><td>0 消耗（免费官网/网页搜索兜底）</td></tr>
      <tr><td>兜底信息 fallback</td><td>无该块</td><td>有：reason（触发原因）、websiteFetched、webPeopleCount、inferredCount</td></tr>
      <tr><td>回写变更 changes</td><td>联系人备注写入「Apollo Person ID / Apollo title」</td><td>通常无 changes</td></tr>
    </table>'''

    def stats_html(pairs):
        return ''.join(f'<div class="stat"><div class="n">{v}</div><div class="l">{k}</div></div>'
                       for k, v in pairs)

    apollo_stats = stats_html([
        ('本页展示', len(apollo)), ('历史累计 enriched', apollo_total),
        ('触发管道分布', dist(apollo_src)), ('含组织画像', org_rate(apollo)),
    ])
    fb_stats = stats_html([
        ('兜底记录总数', len(fallback)), ('触发原因', dist(fb_reasons)),
        ('联系人来源分布', dist(src_counter.most_common())), ('含组织画像', org_rate(fallback)),
    ])

    html = f'''<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>补全客户预览模块</title>
<style>
  * {{ box-sizing: border-box; }}
  body {{ margin: 0; font: 14px/1.6 -apple-system, "PingFang SC", "Microsoft YaHei", sans-serif;
         background: #f5f6f8; color: #222; }}
  .wrap {{ max-width: 1280px; margin: 0 auto; padding: 24px 20px 80px; }}
  h1 {{ font-size: 26px; margin: 0 0 6px; }}
  .sub {{ color: #667; margin-bottom: 20px; font-size: 13px; }}
  .panel {{ background: #fff; border: 1px solid #e3e6ea; border-radius: 12px; padding: 20px; margin-bottom: 28px; }}
  .panel > h2 {{ margin: 0 0 4px; font-size: 20px; }}
  .panel > .desc {{ color: #667; font-size: 13px; margin-bottom: 14px; }}
  table.cmp {{ width: 100%; border-collapse: collapse; font-size: 13px; }}
  table.cmp th, table.cmp td {{ border: 1px solid #e3e6ea; padding: 8px 10px; text-align: left; vertical-align: top; }}
  table.cmp th {{ background: #f0f2f5; }}
  table.cmp td:first-child {{ white-space: nowrap; font-weight: 600; background: #fafbfc; }}
  .stats {{ display: flex; flex-wrap: wrap; gap: 12px; margin: 12px 0 16px; }}
  .stat {{ background: #f7f8fa; border: 1px solid #e8ebef; border-radius: 10px; padding: 10px 16px; min-width: 130px; }}
  .stat .n {{ font-size: 15px; font-weight: 700; }}
  .stat .l {{ font-size: 12px; color: #667; }}
  .note {{ background: #fff8e6; border: 1px solid #f0ddad; border-radius: 8px; padding: 10px 14px;
           font-size: 13px; color: #7a5c00; margin: 10px 0 16px; }}
  .filter {{ width: 100%; padding: 9px 12px; border: 1px solid #ccd2da; border-radius: 8px;
             font-size: 14px; margin-bottom: 14px; }}
  details.card {{ background: #fff; border: 1px solid #e3e6ea; border-radius: 10px; margin-bottom: 10px; }}
  details.card[open] {{ box-shadow: 0 2px 10px rgba(20,30,50,.07); }}
  details.card > summary {{ cursor: pointer; padding: 12px 16px; list-style: none; display: flex;
                            flex-wrap: wrap; align-items: center; gap: 10px; }}
  details.card > summary::-webkit-details-marker {{ display: none; }}
  .sum .idx {{ color: #98a1ad; font-size: 12px; min-width: 34px; }}
  .sum .name {{ font-weight: 700; font-size: 15px; }}
  .sum .meta {{ color: #667; font-size: 12.5px; }}
  .badges {{ display: flex; gap: 6px; margin-left: auto; flex-wrap: wrap; }}
  .badge {{ font-size: 11px; padding: 2px 8px; border-radius: 999px; white-space: nowrap; }}
  .b-new {{ background: #e8f0fe; color: #1a56c4; }}
  .b-completion {{ background: #e6f6ee; color: #0d7a43; }}
  .b-fallback {{ background: #fdeee3; color: #b45a10; }}
  .b-st {{ background: #eef1f4; color: #445060; }}
  .b-apollo {{ background: #ede4fd; color: #6a35c9; }}
  .b-fb {{ background: #fff3d6; color: #9a6a00; }}
  .body {{ padding: 4px 16px 16px; border-top: 1px solid #eef1f4; }}
  .sec {{ margin-top: 14px; }}
  .sec-t {{ font-size: 12.5px; font-weight: 700; color: #41506b; margin-bottom: 6px; }}
  .kv {{ border: 1px solid #edf0f3; border-radius: 8px; overflow: hidden; }}
  .row {{ display: flex; border-bottom: 1px solid #f1f3f6; }}
  .row:last-child {{ border-bottom: none; }}
  .row .k {{ flex: 0 0 240px; background: #fafbfc; padding: 6px 10px; font-family: ui-monospace, Menlo, monospace;
             font-size: 12px; color: #556; word-break: break-all; }}
  .row.d1 .k {{ padding-left: 22px; }}
  .row.d2 .k {{ padding-left: 34px; }}
  .row.d3 .k {{ padding-left: 46px; }}
  .row.d4 .k {{ padding-left: 58px; }}
  .row .v {{ flex: 1; padding: 6px 10px; min-width: 0; }}
  .v-null {{ color: #9aa3af; }}
  .v-bool {{ color: #7a3fb8; }}
  .v-num {{ color: #b35c00; }}
  .v-str {{ word-break: break-word; white-space: pre-wrap; }}
  details.full {{ margin-top: 4px; }}
  details.full summary {{ cursor: pointer; color: #1a56c4; font-size: 12px; }}
  details.full pre {{ background: #f7f8fa; border: 1px solid #e8ebef; border-radius: 6px;
                      padding: 8px; white-space: pre-wrap; word-break: break-word; font-size: 12px; }}
  .foot {{ color: #98a1ad; font-size: 12px; text-align: center; margin-top: 30px; }}
</style>
</head>
<body>
<div class="wrap">
  <h1>补全客户预览模块</h1>
  <div class="sub">两类客户信息补全方式的全字段对照 · 数据源 enrichment_runs（marketing.sqlite）· 生成于 {now}</div>

  <div class="panel">
    <h2>字段结构对照</h2>
    <div class="desc">Apollo 补全与 AI 兜底补全的产出差异一览（依据 enrichment-service.mjs 真实代码逻辑）</div>
    {compare}
  </div>

  <div class="panel" id="apollo">
    <h2>模块一 · Apollo 补全客户</h2>
    <div class="desc">走 Apollo 人员/组织库的正常背调产出。历史累计 enriched <b>{apollo_total}</b> 条（含 new + completion 两种触发管道）；
    本页展示 <b>2026-10-25 以来的 {len(apollo)}</b> 条最近记录，与下方兜底批次同期、便于对照。</div>
    <div class="stats">{apollo_stats}</div>
    <div class="note">点开任意卡片，按「运行记录 / 客户档案 / 组织画像 / 主联系人 / 补全人员 / 联系人合并 / 联系人候选 / 回写变更」分区，
    以列表形式逐项展示全部字段（含 person.raw 的 Apollo 原始返回，超大内容折叠可展开）。</div>
    <input class="filter" id="f1" placeholder="按公司名 / 邮箱筛选…" oninput="filterCards('listApollo', this.value)">
    <div id="listApollo"><div class="note">加载中…</div></div>
  </div>

  <div class="panel" id="ai">
    <h2>模块二 · AI 补全客户（额度耗尽兜底）</h2>
    <div class="desc">Apollo 额度用完后由免费官网抓取 + 网页搜索兜底链路补全的<b>全部 {len(fallback)}</b> 条记录，0 Apollo 积分消耗。</div>
    <div class="stats">{fb_stats}</div>
    <div class="note">与模块一使用完全相同的卡片分区与字段渲染，方便逐字段对照两类补全方式的产出差异。</div>
    <input class="filter" id="f2" placeholder="按公司名 / 邮箱筛选…" oninput="filterCards('listFb', this.value)">
    <div id="listFb"><div class="note">加载中…</div></div>
  </div>

  <div class="foot">补全客户预览模块 · 只读快照，不含任何写操作 · KULON 营销系统</div>
</div>

<script id="preview-data" type="application/json">{data_json}</script>
<script>
(function () {{
  var DATA = JSON.parse(document.getElementById('preview-data').textContent);
  var BULK = 2500;

  function esc(s) {{
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }}

  function renderValue(v, depth) {{
    if (v === null || v === undefined) return '<span class="v-null">（空）</span>';
    if (typeof v === 'boolean') return '<span class="v-bool">' + v + '</span>';
    if (typeof v === 'number') return '<span class="v-num">' + v + '</span>';
    if (typeof v === 'string') {{
      if (!v) return '<span class="v-null">（空字符串）</span>';
      if (v.length > 300) {{
        return '<span class="v-str">' + esc(v.slice(0, 300)) + '…</span>' +
          '<details class="full"><summary>展开全文（' + v.length + ' 字符）</summary><pre>' + esc(v) + '</pre></details>';
      }}
      return '<span class="v-str">' + esc(v) + '</span>';
    }}
    var compact = JSON.stringify(v);
    if (compact && compact.length > BULK) {{
      return '<details class="full"><summary>展开完整 ' + (Array.isArray(v) ? '列表（' + v.length + ' 项）' : '对象') +
        ' JSON（' + compact.length + ' 字符）</summary><pre>' + esc(compact) + '</pre></details>';
    }}
    if (Array.isArray(v)) return renderList(v, depth + 1);
    return renderDict(v, depth + 1);
  }}

  function renderDict(d, depth) {{
    var keys = Object.keys(d);
    if (!keys.length) return '<span class="v-null">（空对象）</span>';
    var rows = keys.map(function (k) {{
      return '<div class="row d' + Math.min(depth, 4) + '"><span class="k">' + esc(k) + '</span>' +
        '<span class="v">' + renderValue(d[k], depth) + '</span></div>';
    }});
    return '<div class="kv">' + rows.join('') + '</div>';
  }}

  function renderList(lst, depth) {{
    if (!lst.length) return '<span class="v-null">（空列表）</span>';
    var allScalar = lst.every(function (x) {{ return x === null || typeof x !== 'object'; }});
    if (allScalar) {{
      return '<span class="v-str">' + esc(lst.map(function (x) {{ return x === null ? '（空）' : x; }}).join(', ')) + '</span>';
    }}
    var parts = lst.slice(0, 10).map(function (x, i) {{
      return '<div class="row d' + Math.min(depth, 4) + '"><span class="k">[' + (i + 1) + ']</span>' +
        '<span class="v">' + renderValue(x, depth) + '</span></div>';
    }});
    if (lst.length > 10) {{
      parts.push('<div class="row"><span class="k">…</span><span class="v"><span class="v-null">（共 ' +
        lst.length + ' 项，仅展开前 10 项）</span></span></div>');
    }}
    return '<div class="kv">' + parts.join('') + '</div>';
  }}

  function section(title, body) {{
    return '<div class="sec"><div class="sec-t">' + esc(title) + '</div>' + body + '</div>';
  }}

  function card(run, idx) {{
    var det = run.details_json || {{}};
    var enr = det.enrichment || {{}};
    var org = enr.organization || det.organization;
    var person = enr.person || {{}};
    var contact = enr.contact || {{}};
    var contacts = enr.contacts || [];
    var cands = enr.contactCandidates || [];
    var changes = run.changes_json || [];
    var fallback = det.fallback || enr.fallback || {{}};
    var created = String(run.created_at || '').slice(0, 19).replace('T', ' ');

    var badges = '<span class="badge b-' + esc(run.research_source) + '">' + esc(run.research_source) + '</span>' +
      '<span class="badge b-st">' + esc(run.status) + '</span>';
    if (run.apollo_org_id || run.apollo_person_id) badges += '<span class="badge b-apollo">Apollo ID ✓</span>';
    if (fallback && Object.keys(fallback).length) badges += '<span class="badge b-fb">兜底触发</span>';

    var summary = '<div class="sum"><span class="idx">#' + idx + '</span>' +
      '<span class="name">' + esc(run.company_name || '') + '</span>' +
      '<span class="meta">置信度 ' + (run.confidence || 0) + ' · 联系人 ' + contacts.length + ' · ' + esc(created) + '</span>' +
      '<span class="badges">' + badges + '</span></div>';

    var body = [];
    body.push(section('运行记录（enrichment_runs 表字段）', renderDict({{
      id: run.id, customer_id: run.customer_id, company_name: run.company_name, status: run.status,
      confidence: run.confidence, contact_email: run.contact_email, contact_name: run.contact_name,
      apollo_org_id: run.apollo_org_id, apollo_person_id: run.apollo_person_id,
      research_source: run.research_source, created_at: run.created_at, error: run.error,
      feishu_record_id: run.feishu_record_id, feishu_sync_status: run.feishu_sync_status
    }}, 0)));
    body.push(section('客户档案（customer）', renderDict(enr.customer || {{}}, 0)));
    body.push(section('组织画像（organization）', org ? renderDict(org, 0) : '<div class="kv"><div class="row"><span class="v"><span class="v-null">（无组织画像）</span></span></div></div>'));
    body.push(section('主联系人（contact）', renderDict(contact, 0)));
    body.push(section('补全人员（person，Apollo 原始返回 raw 亦全字段展开）', renderDict(person, 0)));
    body.push(section('联系人合并结果（contacts，' + contacts.length + ' 项）', renderList(contacts, 0)));

    var candsView = cands.map(function (c, i) {{
      var d = {{}};
      Object.keys(c).forEach(function (k) {{ d[k] = c[k]; }});
      if (i < contacts.length && JSON.stringify(d.contact) === JSON.stringify(contacts[i])) {{
        d.contact = '（同上方 contacts 分区第 ' + (i + 1) + ' 项，不重复展示）';
      }}
      if (person && Object.keys(person).length && JSON.stringify(d.person) === JSON.stringify(person)) {{
        d.person = '（同上方补全人员 person 分区，不重复展示）';
      }}
      return d;
    }});
    body.push(section('联系人候选（contactCandidates，' + cands.length + ' 项）', renderList(candsView, 0)));
    if (fallback && Object.keys(fallback).length) {{
      body.push(section('兜底信息（fallback）', renderDict(fallback, 0)));
    }}
    body.push(section('回写变更（changes，' + changes.length + ' 项）', renderList(changes, 0)));

    return '<details class="card"><summary>' + summary + '</summary><div class="body">' + body.join('') + '</div></details>';
  }}

  function renderInto(id, runs) {{
    var el = document.getElementById(id);
    el.innerHTML = runs.map(function (r, i) {{ return card(r, i + 1); }}).join('');
  }}

  // 分两批渲染，避免一次性阻塞首屏
  renderInto('listApollo', DATA.apollo);
  renderInto('listFb', DATA.fallback);
}})();

function filterCards(listId, q) {{
  q = (q || '').trim().toLowerCase();
  document.querySelectorAll('#' + listId + ' details.card').forEach(function (el) {{
    var t = el.textContent.toLowerCase();
    el.style.display = (!q || t.indexOf(q) !== -1) ? '' : 'none';
  }});
}}
</script>
</body>
</html>'''

    OUT.parent.mkdir(parents=True, exist_ok=True)
    OUT.write_text(html, encoding='utf-8')
    print(f'OK → {OUT}')
    print(f'  Apollo 卡片: {len(apollo)}  兜底卡片: {len(fallback)}  文件大小: {OUT.stat().st_size // 1024} KB')


if __name__ == '__main__':
    main()
