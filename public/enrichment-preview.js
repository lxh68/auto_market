// 补全客户数据（外置脚本：8787 CSP script-src 'self' 禁 inline）。
// 一套分页卡片列表，顶部 tab 筛选 Apollo 补全 / AI 补全客户，导出跟随当前筛选。
// 活数据：GET /api/marketing/enrichment-preview?source=&limit=&offset=（列表概要）
//       + /:id（详情全字段，点开懒加载）+ /export?source=（导出 Excel，按各自完整字段）。
(function () {
  'use strict';
  var PAGE_SIZE = 20;
  var BULK = 2500; // 嵌套对象超过该字符数折叠为 JSON（内容全保留，DOM 不爆炸）
  var state = { source: 'apollo', page: 1, total: 0 };

  function esc(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  }

  function renderValue(v, depth) {
    if (v === null || v === undefined) return '<span class="v-null">（空）</span>';
    if (typeof v === 'boolean') return '<span class="v-bool">' + v + '</span>';
    if (typeof v === 'number') return '<span class="v-num">' + v + '</span>';
    if (typeof v === 'string') {
      if (!v) return '<span class="v-null">（空字符串）</span>';
      if (v.length > 300) {
        return '<span class="v-str">' + esc(v.slice(0, 300)) + '…</span>' +
          '<details class="full"><summary>展开全文（' + v.length + ' 字符）</summary><pre>' + esc(v) + '</pre></details>';
      }
      return '<span class="v-str">' + esc(v) + '</span>';
    }
    var compact = JSON.stringify(v);
    if (compact && compact.length > BULK) {
      return '<details class="full"><summary>展开完整 ' + (Array.isArray(v) ? '列表（' + v.length + ' 项）' : '对象') +
        ' JSON（' + compact.length + ' 字符）</summary><pre>' + esc(compact) + '</pre></details>';
    }
    if (Array.isArray(v)) return renderList(v, depth + 1);
    return renderDict(v, depth + 1);
  }

  function renderDict(d, depth) {
    var keys = Object.keys(d);
    if (!keys.length) return '<span class="v-null">（空对象）</span>';
    var rows = keys.map(function (k) {
      return '<div class="row d' + Math.min(depth, 4) + '"><span class="k">' + esc(k) + '</span>' +
        '<span class="v">' + renderValue(d[k], depth) + '</span></div>';
    });
    return '<div class="kv">' + rows.join('') + '</div>';
  }

  function renderList(lst, depth) {
    if (!lst.length) return '<span class="v-null">（空列表）</span>';
    var allScalar = lst.every(function (x) { return x === null || typeof x !== 'object'; });
    if (allScalar) {
      return '<span class="v-str">' + esc(lst.map(function (x) { return x === null ? '（空）' : x; }).join(', ')) + '</span>';
    }
    var parts = lst.slice(0, 10).map(function (x, i) {
      return '<div class="row d' + Math.min(depth, 4) + '"><span class="k">[' + (i + 1) + ']</span>' +
        '<span class="v">' + renderValue(x, depth) + '</span></div>';
    });
    if (lst.length > 10) {
      parts.push('<div class="row"><span class="k">…</span><span class="v"><span class="v-null">（共 ' +
        lst.length + ' 项，仅展开前 10 项）</span></span></div>');
    }
    return '<div class="kv">' + parts.join('') + '</div>';
  }

  function section(title, body) {
    return '<div class="sec"><div class="sec-t">' + esc(title) + '</div>' + body + '</div>';
  }

  // ---------- 列表卡片（Apollo / AI 兜底概要列略异） ----------
  function cardHtml(item, idx) {
    var created = String(item.createdAt || '').slice(0, 19).replace('T', ' ');
    var badges = '<span class="badge b-' + esc(item.researchSource) + '">' + esc(item.researchSource) + '</span>' +
      '<span class="badge b-st">' + esc(item.status) + '</span>';
    if (item.apolloOrgId || item.apolloPersonId) badges += '<span class="badge b-apollo">Apollo ID ✓</span>';
    if (item.researchSource === 'fallback') badges += '<span class="badge b-fb">兜底触发</span>';
    var meta = item.researchSource === 'fallback'
      ? '置信度 ' + (item.confidence || 0) + ' · 来源 ' + esc((item.sources || []).join('/')) +
        (item.fallbackReason ? ' · ' + esc(String(item.fallbackReason).slice(0, 24)) : '')
      : '置信度 ' + (item.confidence || 0) + ' · 联系人 ' + (item.contactCount || 0) +
        (item.emailVerified ? ' · 邮箱已验证' : '');
    return '<details class="card" data-id="' + esc(item.id) + '"><summary>' +
      '<div class="sum"><span class="idx">#' + idx + '</span>' +
      '<span class="name">' + esc(item.companyName || '') + '</span>' +
      '<span class="meta">' + meta + ' · ' + esc(created) + '</span>' +
      '<span class="badges">' + badges + '</span></div></summary>' +
      '<div class="body" data-loaded="0"><div class="note">展开后加载全字段…</div></div></details>';
  }

  function renderDetailInto(body, run) {
    var det = run.details || {};
    var enr = det.enrichment || {};
    var org = enr.organization || det.organization;
    var person = enr.person || {};
    var contact = enr.contact || {};
    var contacts = enr.contacts || [];
    var cands = enr.contactCandidates || [];
    var changes = run.changes || [];
    var fallback = det.fallback || enr.fallback || {};
    var parts = [];
    parts.push(section('运行记录（enrichment_runs 表字段）', renderDict({
      id: run.id, customer_id: run.customerId, company_name: run.companyName, status: run.status,
      confidence: run.confidence, contact_email: run.contactEmail, contact_name: run.contactName,
      apollo_org_id: run.apolloOrgId, apollo_person_id: run.apolloPersonId,
      research_source: run.researchSource, created_at: run.createdAt, error: run.error,
    }, 0)));
    parts.push(section('客户档案（customer）', renderDict(enr.customer || {}, 0)));
    parts.push(section('组织画像（organization）', org
      ? renderDict(org, 0)
      : '<div class="kv"><div class="row"><span class="v"><span class="v-null">（无组织画像）</span></span></div></div>'));
    parts.push(section('主联系人（contact）', renderDict(contact, 0)));
    parts.push(section('补全人员（person，Apollo 原始返回 raw 亦全字段展开）', renderDict(person, 0)));
    parts.push(section('联系人合并结果（contacts，' + contacts.length + ' 项）', renderList(contacts, 0)));
    var candsView = cands.map(function (c, i) {
      var d = {};
      Object.keys(c).forEach(function (k) { d[k] = c[k]; });
      if (i < contacts.length && JSON.stringify(d.contact) === JSON.stringify(contacts[i])) {
        d.contact = '（同上方 contacts 分区第 ' + (i + 1) + ' 项，不重复展示）';
      }
      if (person && Object.keys(person).length && JSON.stringify(d.person) === JSON.stringify(person)) {
        d.person = '（同上方补全人员 person 分区，不重复展示）';
      }
      return d;
    });
    parts.push(section('联系人候选（contactCandidates，' + cands.length + ' 项）', renderList(candsView, 0)));
    if (fallback && Object.keys(fallback).length) {
      parts.push(section('兜底信息（fallback）', renderDict(fallback, 0)));
    }
    parts.push(section('回写变更（changes，' + changes.length + ' 项）', renderList(changes, 0)));
    body.innerHTML = parts.join('');
    body.setAttribute('data-loaded', '1');
  }

  function api(path) {
    return fetch(path, { credentials: 'same-origin' }).then(function (res) {
      if (!res.ok) throw new Error('HTTP ' + res.status);
      return res.json();
    });
  }

  function load() {
    var listEl = document.getElementById('list');
    var offset = (state.page - 1) * PAGE_SIZE;
    listEl.innerHTML = '<div class="note">加载中…</div>';
    api('/api/marketing/enrichment-preview?source=' + state.source + '&limit=' + PAGE_SIZE + '&offset=' + offset)
      .then(function (data) {
        state.total = Number(data.total) || 0;
        if (!data.items.length) {
          listEl.innerHTML = '<div class="note">暂无记录</div>';
        } else {
          var html = '';
          for (var i = 0; i < data.items.length; i += 1) html += cardHtml(data.items[i], offset + i + 1);
          listEl.innerHTML = html;
        }
        var pages = Math.max(Math.ceil(state.total / PAGE_SIZE), 1);
        document.getElementById('pageinfo').textContent = '第 ' + state.page + ' / ' + pages + ' 页 · 共 ' + state.total + ' 条';
        document.getElementById('loaded').textContent = '每页 ' + PAGE_SIZE + ' 条';
        document.getElementById('prev').disabled = state.page <= 1;
        document.getElementById('next').disabled = state.page >= pages;
      })
      .catch(function (error) {
        listEl.innerHTML = '<div class="note">读取失败：' + esc(error.message) + '</div>';
      });
  }

  // 展开卡片时懒加载详情（一次加载，之后直接切换）
  document.addEventListener('toggle', function (event) {
    var el = event.target;
    if (!el.classList || !el.classList.contains('card') || !el.open) return;
    var body = el.querySelector('.body');
    if (!body || body.getAttribute('data-loaded') === '1') return;
    body.innerHTML = '<div class="note">加载全字段…</div>';
    api('/api/marketing/enrichment-preview/' + encodeURIComponent(el.getAttribute('data-id')))
      .then(function (run) { renderDetailInto(body, run); })
      .catch(function (error) {
        body.innerHTML = '<div class="note">详情读取失败：' + esc(error.message) + '</div>';
      });
  }, true);

  // tab 筛选：Apollo 补全客户 / AI 补全客户
  document.querySelectorAll('#tabs .tab').forEach(function (btn) {
    btn.addEventListener('click', function () {
      if (btn.getAttribute('data-source') === state.source) return;
      document.querySelectorAll('#tabs .tab').forEach(function (b) { b.classList.remove('active'); });
      btn.classList.add('active');
      state.source = btn.getAttribute('data-source');
      state.page = 1;
      load();
    });
  });

  // 分页
  document.getElementById('prev').addEventListener('click', function () {
    if (state.page > 1) { state.page -= 1; load(); }
  });
  document.getElementById('next').addEventListener('click', function () {
    if (state.page < Math.max(Math.ceil(state.total / PAGE_SIZE), 1)) { state.page += 1; load(); }
  });

  // 导出 Excel：跟随当前筛选（apollo 项或 AI 补全项）
  document.getElementById('btn-export').addEventListener('click', function () {
    window.location.href = '/api/marketing/enrichment-preview/export?source=' + state.source;
  });

  load();
})();
