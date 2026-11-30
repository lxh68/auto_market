<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref } from 'vue';
import { Plus, Refresh, Search } from '@element-plus/icons-vue';

const emit = defineEmits(['refresh']);

// ai获客池（2026-10-30 自旧版控制台移植）：获客系统内网 intake 移交的线索池。
// 接口沿用既有 /api/ai-leads 六功能（列表/添加/编辑/删除/转接/批量），对外 intake 契约零变化。
const data = ref({ items: [], handoffUsedToday: 0, handoffDailyLimit: 150 });
const loading = ref(false);
const error = ref('');
const selectedIds = ref([]);
const actionLoading = ref('');
const pollTimer = ref(null);

// 自动转接开关（2026-11-14 拍板）：开=新进线索自动转接（背调+起草，受每日转接限额，超了次日自动续）；关=手动转接。
const autoHandoff = ref(false);
const autoHandoffSaving = ref(false);

const editorOpen = ref(false);
const editorId = ref(null);
const editorTitle = ref('添加线索');
const editorStatus = ref('');
const saving = ref(false);
const form = reactive({
  companyName: '', domain: '', website: '', contactName: '', contactEmail: '', extraEmails: '',
  phone: '', country: '', jobTitle: '',
});

async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) {
    const err = new Error(body.error?.message || `HTTP ${response.status}`);
    err.code = body.error?.code;
    err.details = body.error?.details;
    throw err;
  }
  return body;
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const result = await request('/api/ai-leads?limit=200');
    data.value = {
      items: result.items || [],
      handoffUsedToday: result.handoffUsedToday || 0,
      handoffDailyLimit: result.handoffDailyLimit || 150,
    };
    // 选择集里已被删除/不存在的条目自动清理（与旧版一致）
    const alive = new Set(data.value.items.map((item) => item.leadId));
    selectedIds.value = selectedIds.value.filter((id) => alive.has(id));
  } catch (loadError) {
    error.value = `AI 获客线索读取失败：${loadError.message}`;
  } finally {
    loading.value = false;
  }
}

// 自动转接开关读写（走既有营销设置接口，部分键更新，会话鉴权同控制台其它模块）
async function loadAutoHandoff() {
  try {
    const settings = await request('/api/settings/marketing');
    autoHandoff.value = settings.aiLeadsAutoHandoff === true;
  } catch {
    // 设置读取失败不影响线索列表展示，开关保持原值
  }
}

async function toggleAutoHandoff(value) {
  autoHandoffSaving.value = true;
  error.value = '';
  try {
    const settings = await request('/api/settings/marketing', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ aiLeadsAutoHandoff: value }),
    });
    autoHandoff.value = settings.aiLeadsAutoHandoff === true;
    window.alert(autoHandoff.value
      ? '自动转接已开启：新进线索自动转接（背调+起草），受每日转接限额约束，超了次日自动续。'
      : '自动转接已关闭：恢复手动转接，需要你逐条或批量点转接。');
  } catch (toggleError) {
    autoHandoff.value = !value;
    error.value = `自动转接开关保存失败：${toggleError.message}`;
  } finally {
    autoHandoffSaving.value = false;
  }
}

const items = computed(() => data.value.items || []);
// 企业名称搜索（2026-10-31）：前端过滤，忽略大小写的包含匹配。
const searchText = ref('');
// 状态筛选（2026-11-02，2026-11-03 扩展）：口径与状态标签 statusPill 完全一致——
// handoffError 以"未产生可发送邮件"开头 = 未产出邮件（业务结果，黄色）；
// 其余 handoffError = 转接失败（系统故障，红色）；pending=转接中；handed_off=已转接；其余=已接收。
const statusFilter = ref('all');
function handoffState(item) {
  const error = String(item.handoffError || '');
  if (error) return error.startsWith('未产生可发送邮件') ? 'no_output' : 'failed';
  if (item.status === 'pending') return 'pending';
  if (item.status === 'handed_off') return 'handed_off';
  return 'received';
}
const filteredItems = computed(() => {
  const query = searchText.value.trim().toLowerCase();
  return items.value.filter((item) => {
    if (statusFilter.value !== 'all' && handoffState(item) !== statusFilter.value) return false;
    if (!query) return true;
    return String(item.companyName || '').toLowerCase().includes(query);
  });
});
const quotaText = computed(() => `今日转接 ${data.value.handoffUsedToday || 0}/${data.value.handoffDailyLimit || 150}`);
const metaText = computed(() => (items.value.length
  ? `共 ${items.value.length} 条线索 · ${quotaText.value} · 最近接收 ${formatTime(items.value[0].receivedAt)}`
  : '暂无接收记录'));

const allSelected = computed(() => filteredItems.value.length > 0 &&
  filteredItems.value.every((item) => selectedIds.value.includes(item.leadId)));

function toggleSelect(leadId) {
  selectedIds.value = selectedIds.value.includes(leadId)
    ? selectedIds.value.filter((item) => item !== leadId)
    : [...selectedIds.value, leadId];
}

function toggleSelectAll() {
  selectedIds.value = allSelected.value ? [] : filteredItems.value.map((item) => item.leadId);
}

function text(value, fallback = '—') {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

// 多邮箱展示（2026-10-31）：主邮箱第一行带「主」标记，备用邮箱逐行按优先级降序。
function emailRows(item) {
  const rows = [];
  const primary = String(item.contactEmail || '').trim();
  if (primary) rows.push({ value: primary, primary: true });
  for (const entry of String(item.extraEmails || '').split(',')) {
    const value = entry.trim();
    if (value) rows.push({ value, primary: false });
  }
  return rows;
}

// 电话展示：逗号拆分后每个号码各占一行（对方契约 phone 为多值逗号分隔）。
function phoneRows(item) {
  return String(item.phone || '').split(',').map((entry) => entry.trim()).filter(Boolean);
}

// 同名疑似重复（2026-10-31 拍板 A）：同名（归一：trim+小写+压缩空格）不同域名互标「疑似重复」，
// 不拦不删，人工决定删留（同名不同企真实存在，自动拦会误杀；同域名重复已被 DOMAIN_CONFLICT 拦在接收层）。
function nameKey(value) {
  return String(value || '').trim().toLowerCase().replace(/\s+/g, ' ');
}
const nameGroups = computed(() => {
  const map = new Map();
  for (const item of items.value) {
    const key = nameKey(item.companyName);
    if (!key) continue;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  }
  return map;
});
function duplicatePeers(item) {
  return (nameGroups.value.get(nameKey(item.companyName)) || []).filter((peer) => peer.leadId !== item.leadId);
}
function isDuplicate(item) {
  return duplicatePeers(item).length > 0;
}
function duplicateTitle(item) {
  const peers = duplicatePeers(item);
  return peers.length
    ? `疑似重复：与 ${peers.map((peer) => peer.domain || peer.leadId).join('、')} 同名（不同域名），请人工确认后删除其一`
    : '';
}

// 公司名体检标记（2026-11-04）：后端 nameGuard 写入 meta；改名保存后后端自动清除。
// renamed = 系统已自动采用建议名（originalCompanyName 为网页抓取时的原名）。
function nameGuardLevel(item) {
  return item?.meta?.nameGuard?.level || '';
}
function nameGuardTip(item) {
  const guard = item?.meta?.nameGuard || {};
  if (guard.level === 'public_institution') return `${guard.reason || '疑似政府/公共机构'}，建议直接删除`;
  if (guard.level === 'renamed') {
    return guard.originalCompanyName
      ? `系统已自动改名：原名「${guard.originalCompanyName}」（网页抓取到的栏目词/标题）→ 现名「${guard.companyName || item.companyName}」。如不满意可点「编辑」手动修改`
      : '系统已自动采用域名建议名';
  }
  if (guard.level === 'suspect') {
    const base = guard.reason || '公司名疑似网页栏目词';
    // 后端 reason 里通常已带建议名，避免重复拼接。
    const suggestion = guard.suggested && !base.includes(guard.suggested) ? `（建议改为「${guard.suggested}」）` : '';
    return `${base}${suggestion}；点「编辑」改名后即可正常转接`;
  }
  return '';
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

// 转接失败代码 → 人类可读标签（完整判断理由另走 excludeReason）。
function failReasonLabel(code) {
  return ({
    not_precise: 'AI 公司判断：非精准客户，未产生可发送邮件',
  })[code] || code;
}

function statusPill(item) {
  const error = String(item.handoffError || '');
  if (error) {
    const reason = item.excludeReason ? `｜${item.excludeReason}` : '';
    // 未产生可发送邮件 = 业务结果（公司精准但收件人/型号暂不达标），不是系统故障，用黄色区分。
    if (error.startsWith('未产生可发送邮件')) {
      return { label: '未产出邮件', type: 'warning', title: `${failReasonLabel(error)}${reason}` };
    }
    return { label: '转接失败', type: 'danger', title: `${failReasonLabel(error)}${reason}` };
  }
  if (item.status === 'pending') return { label: '转接中', type: 'warning', title: '正在执行背调与起草，请稍后刷新查看' };
  if (item.status === 'handed_off') return { label: '已转接', type: 'success', title: `转接时间 ${formatTime(item.handoffAt)}` };
  return { label: '已接收', type: 'info', title: '' };
}

function canHandoff(item) {
  return item.status !== 'pending' && !(item.status === 'handed_off' && !item.handoffError);
}

function openEditor(item) {
  editorId.value = item ? item.leadId : null;
  editorTitle.value = item ? `编辑线索 · ${item.companyName}` : '添加线索';
  editorStatus.value = '';
  form.companyName = item?.companyName || '';
  form.domain = item?.domain || '';
  form.website = item?.website || '';
  form.contactName = item?.contactName || '';
  form.contactEmail = item?.contactEmail || '';
  form.extraEmails = item?.extraEmails || '';
  form.phone = item?.phone || '';
  form.country = item?.country || '';
  form.jobTitle = item?.jobTitle || '';
  editorOpen.value = true;
}

function closeEditor() {
  editorOpen.value = false;
  editorId.value = null;
}

async function saveLead() {
  const payload = {
    companyName: form.companyName.trim(),
    domain: form.domain.trim(),
    website: form.website.trim(),
    contactName: form.contactName.trim(),
    contactEmail: form.contactEmail.trim(),
    extraEmails: form.extraEmails.trim(),
    phone: form.phone.trim(),
    country: form.country.trim(),
    jobTitle: form.jobTitle.trim(),
  };
  if (!payload.companyName || !payload.contactName || !payload.contactEmail) {
    editorStatus.value = '公司名称、联系人、邮箱为必填';
    return;
  }
  saving.value = true;
  editorStatus.value = '保存中…';
  try {
    if (editorId.value) {
      await request(`/api/ai-leads/${encodeURIComponent(editorId.value)}`, {
        method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
    } else {
      await request('/api/ai-leads/manual', {
        method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload),
      });
    }
    closeEditor();
    window.alert('线索资料已保存');
    await load();
    emit('refresh');
  } catch (saveError) {
    editorStatus.value = saveError.message;
  } finally {
    saving.value = false;
  }
}

async function deleteLead(item) {
  const label = `${item.companyName}（${item.leadId}）`;
  if (!window.confirm(`确认删除线索 ${label}？删除后对方对账将查不到此线索。`)) return;
  actionLoading.value = `delete-${item.leadId}`;
  try {
    await request(`/api/ai-leads/${encodeURIComponent(item.leadId)}`, { method: 'DELETE' });
    window.alert(`已删除 ${item.companyName}`);
    selectedIds.value = selectedIds.value.filter((id) => id !== item.leadId);
    await load();
    emit('refresh');
  } catch (deleteError) {
    if (deleteError.code === 'CONFIRM_REQUIRED') {
      if (window.confirm(`${deleteError.message}\n\n仍要删除？`)) {
        try {
          await request(`/api/ai-leads/${encodeURIComponent(item.leadId)}?confirm=1`, { method: 'DELETE' });
          window.alert(`已删除 ${item.companyName}`);
          selectedIds.value = selectedIds.value.filter((id) => id !== item.leadId);
          await load();
          emit('refresh');
        } catch (retryError) {
          error.value = `删除失败：${retryError.message}`;
        }
      }
    } else {
      error.value = `删除失败：${deleteError.message}`;
    }
  } finally {
    actionLoading.value = '';
  }
}

async function handoffLead(item) {
  if (!window.confirm(`将 ${item.companyName} 转接进入人工审核发信流程？转接后系统会自动背调并起草邮件，发出前仍需人工审核。`)) return;
  actionLoading.value = `handoff-${item.leadId}`;
  try {
    const result = await request(`/api/ai-leads/${encodeURIComponent(item.leadId)}/handoff`, { method: 'POST' });
    window.alert(result.lead?.handoffError
      ? `转接完成但有报错：${result.lead.handoffError}`
      : `${item.companyName} 已转接进入人工审核`);
    await load();
    emit('refresh');
  } catch (handoffError) {
    error.value = `转接失败：${handoffError.message}`;
  } finally {
    actionLoading.value = '';
  }
}

async function batchDelete() {
  const ids = [...selectedIds.value];
  if (!ids.length) return;
  if (!window.confirm(`确认删除选中的 ${ids.length} 条线索？删除后对方对账将查不到这些线索。`)) return;
  actionLoading.value = 'batch-delete';
  error.value = '';
  try {
    let result = await request('/api/ai-leads/batch-delete', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ leadIds: ids }),
    });
    if (result.requireConfirm?.length) {
      // 折中拍板：已有邮件在流程的线索要二次确认（邮件仍会发出，但公司详情将无法查看）。
      const names = result.requireConfirm.map((entry) => entry.companyName).slice(0, 10).join('、');
      if (window.confirm(`其中 ${result.requireConfirm.length} 条已有邮件在流程中（${names}${result.requireConfirm.length > 10 ? ' 等' : ''}），删除后邮件仍会正常发出，但公司详情将无法查看、对方对账将查不到。仍要删除这些？`)) {
        result = await request('/api/ai-leads/batch-delete', {
          method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ leadIds: ids, confirm: true }),
        });
      }
    }
    window.alert(`已删除 ${result.deleted?.length || 0} 条${result.failed?.length ? `，失败 ${result.failed.length} 条` : ''}`);
    selectedIds.value = [];
    await load();
    emit('refresh');
  } catch (batchError) {
    error.value = `批量删除失败：${batchError.message}`;
  } finally {
    actionLoading.value = '';
  }
}

async function batchHandoff() {
  const ids = [...selectedIds.value];
  if (!ids.length) return;
  if (!window.confirm(`将选中的 ${ids.length} 条线索转接进入人工审核发信流程？每条转接含背调与起草，批量转接在后台逐条执行，稍后刷新查看进度。`)) return;
  actionLoading.value = 'batch-handoff';
  error.value = '';
  try {
    const result = await request('/api/ai-leads/batch-handoff', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ leadIds: ids }),
    });
    const skipped = result.skipped?.length || 0;
    window.alert(`已开始转接 ${result.accepted?.length || 0} 条${skipped ? `，跳过 ${skipped} 条（额度用尽或处理中）` : ''} · 今日转接 ${result.handoffUsedToday}/${result.handoffDailyLimit}`);
    selectedIds.value = [];
    await load();
    emit('refresh');
  } catch (batchError) {
    error.value = `批量转接失败：${batchError.message}`;
  } finally {
    actionLoading.value = '';
  }
}

onMounted(() => {
  load();
  loadAutoHandoff();
  pollTimer.value = window.setInterval(load, 30_000);
});
onBeforeUnmount(() => window.clearInterval(pollTimer.value));
</script>

<template>
  <div class="ai-leads-page">
    <div class="al-heading">
      <div><p>AI ACQUISITION</p><h1>ai获客池</h1><span>获客系统通过内网接口移交的线索，核对资料后可转接进入人工审核发信流程（转接自动背调并起草邮件，发出前仍需人工审核）。</span></div>
      <div class="heading-actions">
        <span class="auto-handoff"><span>自动转接</span><el-switch :model-value="autoHandoff" :loading="autoHandoffSaving" @change="toggleAutoHandoff" /></span>
        <span class="auto-sync"><i></i>30 秒自动更新</span>
        <el-button :icon="Plus" @click="openEditor(null)">添加线索</el-button>
        <el-button :icon="Refresh" :loading="loading" @click="load">刷新</el-button>
      </div>
    </div>

    <el-alert v-if="error" :title="error" type="error" :closable="false" show-icon class="al-alert" />

    <section class="al-metrics">
      <article class="green"><span>线索总数</span><strong>{{ items.length }}</strong><small>{{ metaText }}</small></article>
      <article class="blue"><span>今日转接额度</span><strong>{{ data.handoffUsedToday || 0 }} / {{ data.handoffDailyLimit || 150 }}</strong><small>每条转接含背调与起草，批量转接后台逐条执行</small></article>
    </section>

    <section class="al-panel">
      <div class="panel-title"><div><p>LEAD INTAKE</p><h2>移交线索</h2></div><span>共 {{ filteredItems.length }} 条{{ searchText.trim() ? `（总 ${items.length} 条）` : '' }} · 可勾选后批量转接 / 批量删除</span></div>

      <div class="al-toolbar">
        <el-input v-model="searchText" :prefix-icon="Search" clearable placeholder="按企业名称搜索" class="al-search" />
        <el-select v-model="statusFilter" class="al-status-filter">
          <el-option label="全部状态" value="all" />
          <el-option label="已接收" value="received" />
          <el-option label="转接中" value="pending" />
          <el-option label="已转接" value="handed_off" />
          <el-option label="未产出邮件" value="no_output" />
          <el-option label="转接失败" value="failed" />
        </el-select>
        <span v-if="searchText.trim() || statusFilter !== 'all'" class="al-search-note">匹配 {{ filteredItems.length }} / {{ items.length }} 条</span>
      </div>

      <div v-if="items.length || selectedIds.length" class="al-batch-bar">
        <el-checkbox :model-value="allSelected" @change="toggleSelectAll">全选（{{ filteredItems.length }} 条）</el-checkbox>
        <div class="al-batch-actions">
          <span v-if="selectedIds.length">已选 {{ selectedIds.length }} 条 · {{ quotaText }}</span>
          <el-button size="small" type="success" :loading="actionLoading === 'batch-handoff'" :disabled="!selectedIds.length" @click="batchHandoff">批量转接</el-button>
          <el-button size="small" type="danger" plain :loading="actionLoading === 'batch-delete'" :disabled="!selectedIds.length" @click="batchDelete">批量删除</el-button>
        </div>
      </div>

      <div v-loading="loading && !items.length" class="al-table-wrap" element-loading-text="正在读取 AI 获客线索">
        <table class="al-table">
          <thead>
            <tr>
              <th class="al-check"></th><th>公司</th><th>域名</th><th>官网</th><th>联系人</th><th>邮箱</th><th>电话</th>
              <th>国家</th><th>职位</th><th>接收时间</th><th>状态</th><th class="al-ops-col">操作</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="item in filteredItems" :key="item.leadId">
              <td class="al-check"><el-checkbox :model-value="selectedIds.includes(item.leadId)" @change="toggleSelect(item.leadId)" /></td>
              <td class="al-strong al-wrap" :title="item.companyName">
                <span v-if="nameGuardLevel(item) === 'public_institution'" class="al-name-danger" :title="nameGuardTip(item)">疑似公共机构</span>
                <span v-else-if="nameGuardLevel(item) === 'renamed'" class="al-name-renamed" :title="nameGuardTip(item)">已自动改名</span>
                <span v-else-if="nameGuardLevel(item) === 'suspect'" class="al-name-warn" :title="nameGuardTip(item)">名称可疑</span>
                <span v-if="isDuplicate(item)" class="al-dup" :title="duplicateTitle(item)">疑似重复</span>{{ text(item.companyName) }}
              </td>
              <td :title="item.domain">{{ text(item.domain) }}</td>
              <td class="al-wrap" :title="item.website"><a v-if="item.website" class="al-web" :href="item.website" target="_blank" rel="noopener noreferrer">{{ item.website }}</a><span v-else>—</span></td>
              <td :title="item.contactName">{{ text(item.contactName) }}</td>
              <td class="al-wrap al-multi" :title="`${item.contactEmail}${item.extraEmails ? ' | ' + item.extraEmails : ''}`">
                <div v-for="(row, idx) in emailRows(item)" :key="idx" class="al-multi-row">
                  <span v-if="row.primary" class="al-tag-main">主</span><span v-else class="al-tag-sub">备</span>{{ row.value }}
                </div>
              </td>
              <td class="al-wrap al-multi" :title="item.phone">
                <div v-for="(entry, idx) in phoneRows(item)" :key="idx" class="al-multi-row">{{ entry }}</div>
                <span v-if="!phoneRows(item).length">—</span>
              </td>
              <td :title="item.country">{{ text(item.country) }}</td>
              <td :title="item.jobTitle">{{ text(item.jobTitle) }}</td>
              <td>{{ formatTime(item.receivedAt) }}</td>
              <td class="al-status">
                <el-tag size="small" effect="light" :type="statusPill(item).type" :title="statusPill(item).title">{{ statusPill(item).label }}</el-tag>
                <div v-if="item.handoffError" class="al-fail-reason" :class="{ 'is-warn': String(item.handoffError).startsWith('未产生可发送邮件') }" :title="statusPill(item).title">{{ item.excludeReason || failReasonLabel(item.handoffError) }}</div>
              </td>
              <td class="al-ops">
                <a href="#" @click.prevent="openEditor(item)">编辑</a>
                <a v-if="canHandoff(item)" href="#" @click.prevent="handoffLead(item)">{{ item.handoffError ? '重试转接' : '转接' }}</a>
                <a href="#" class="danger" @click.prevent="deleteLead(item)">删除</a>
              </td>
            </tr>
          </tbody>
        </table>
        <el-empty v-if="!loading && !filteredItems.length" :description="searchText.trim() ? `没有匹配「${searchText.trim()}」的线索` : '暂无 AI 获客线索'" :image-size="64" />
      </div>
    </section>

    <el-drawer v-model="editorOpen" :title="editorTitle" size="460px" destroy-on-close>
      <form class="al-form" @submit.prevent="saveLead">
        <label>公司名称<input v-model="form.companyName" type="text" maxlength="240" required /></label>
        <label>域名（小写根域名，如 acme.com.br）<input v-model="form.domain" type="text" maxlength="240" placeholder="acme.com.br" /></label>
        <label>官网网址（对方系统可选字段 website）<input v-model="form.website" type="text" maxlength="500" placeholder="https://www.acme.com.br" /></label>
        <label>联系人<input v-model="form.contactName" type="text" maxlength="200" required /></label>
        <label>邮箱（主邮箱，发信对象）<input v-model="form.contactEmail" type="email" maxlength="254" required /></label>
        <label>备用邮箱（每行或逗号分隔多个；仅展示/备用，发信只用主邮箱）<textarea v-model="form.extraEmails" rows="2" maxlength="600" placeholder="info@example.com&#10;service@example.com"></textarea></label>
        <label>电话（多个用逗号分隔，展示时逐行排列）<input v-model="form.phone" type="text" maxlength="200" /></label>
        <label>国家/地区<input v-model="form.country" type="text" maxlength="120" /></label>
        <label>职位<input v-model="form.jobTitle" type="text" maxlength="200" /></label>
        <div class="al-form-actions">
          <span class="al-form-status">{{ editorStatus }}</span>
          <el-button type="primary" native-type="submit" :loading="saving">保存</el-button>
          <el-button @click="closeEditor">取消</el-button>
        </div>
      </form>
    </el-drawer>
  </div>
</template>

<style scoped>
.ai-leads-page { width:calc(100% - 32px); min-height:calc(100vh - 66px); margin:0 auto; padding:27px 0 54px; }
.al-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:18px; }
.al-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.al-heading h1 { margin:0 0 5px; font-size:27px; }
.al-heading span { color:#71837b; font-size:16px; }
.heading-actions { display:flex; align-items:center; gap:11px; }
.auto-sync { display:flex; align-items:center; gap:6px; color:#71837b; font-size:16px; }.auto-sync i { width:7px; height:7px; background:#25a574; border-radius:50%; box-shadow:0 0 0 5px #25a57416; }
.auto-handoff { display:flex; align-items:center; gap:8px; color:#71837b; font-size:16px; padding:5px 12px; border:1px solid #dce7e1; border-radius:11px; background:#fff; }
.al-alert { margin-bottom:14px; }
.al-metrics { display:grid; grid-template-columns:repeat(2,minmax(0,440px)); gap:14px; margin-bottom:16px; }
.al-metrics article { position:relative; min-height:110px; padding:18px 22px; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:14px; }
.al-metrics article::before { content:""; position:absolute; inset:0 auto 0 0; width:4px; background:var(--tone); }
.al-metrics span,.al-metrics strong,.al-metrics small { display:block; }
.al-metrics span { color:#71837b; font-size:16px; }
.al-metrics strong { margin:8px 0 6px; color:#18332b; font-size:26px; }
.al-metrics small { color:#87978f; font-size:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.al-metrics .green { --tone:#25a574; }.al-metrics .blue { --tone:#4b80cc; }
.al-panel { min-width:0; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:15px; }
.panel-title { display:flex; align-items:center; justify-content:space-between; padding:20px 22px 15px; border-bottom:1px solid #edf2ef; }
.panel-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.panel-title h2 { margin:0; font-size:18px; }
.panel-title>span { color:#7e9087; font-size:16px; }
.al-toolbar { display:flex; align-items:center; gap:12px; padding:12px 22px; border-bottom:1px solid #edf2ef; }
.al-search { width:300px; }
.al-status-filter { width:170px; }
.al-search :deep(.el-input__wrapper) { border-radius:9px; }
.al-search-note { color:#5c7a6d; font-size:16px; }
.al-batch-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:11px 22px; background:#eef6f1; border-bottom:1px solid #e6ede9; }
.al-batch-actions { display:flex; align-items:center; gap:8px; }.al-batch-actions span { color:#5c7a6d; font-size:16px; }
.al-batch-bar :deep(.el-checkbox__label) { font-size:16px; color:#27483d; }
.al-table-wrap { min-height:300px; overflow-x:auto; }
.al-table { width:100%; border-collapse:collapse; }
.al-table th { padding:12px 13px; color:#7d8e86; background:#f7faf8; border-bottom:1px solid #e6ede9; font-size:16px; font-weight:700; text-align:left; white-space:nowrap; }
.al-table td { max-width:260px; padding:13px; color:#3c5a4e; border-bottom:1px solid #edf2ef; font-size:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
.al-table td.al-wrap { max-width:320px; white-space:normal; word-break:break-word; text-overflow:clip; }
/* 多邮箱/多电话逐行展示（2026-10-31）：每行一个值，主/备小标记区分 */
.al-table td.al-multi { white-space:normal; }
.al-multi-row { line-height:1.75; word-break:break-all; }
.al-tag-main, .al-tag-sub { display:inline-block; margin-right:5px; padding:0 5px; border-radius:3px; font-size:16px; line-height:16px; vertical-align:1px; }
.al-tag-main { background:#e3f4ea; color:#1c7a4d; }
.al-tag-sub { background:#eef1f4; color:#8a97a1; }
.al-table td.al-status { min-width:230px; max-width:320px; vertical-align:top; }
.al-fail-reason { margin-top:6px; font-size:16px; line-height:1.55; color:#b4534a; word-break:break-word; display:-webkit-box; -webkit-line-clamp:4; -webkit-box-orient:vertical; overflow:hidden; cursor:help; }
/* 未产出邮件（业务结果）：琥珀色，与红色系统故障区分（2026-11-03 拍板） */
.al-fail-reason.is-warn { color:#9a6b00; }
/* 同名疑似重复（2026-10-31 拍板 A）：黄色小标，不拦不删，人工决定 */
.al-dup { display:inline-block; margin-right:5px; padding:0 5px; border-radius:3px; background:#fff3d1; color:#9a6b00; font-size:16px; line-height:16px; vertical-align:1px; cursor:help; }
/* 公司名体检标记（2026-11-04）：名称可疑=黄（提醒改名），疑似公共机构=红（建议删除） */
.al-name-warn { display:inline-block; margin-right:5px; padding:0 5px; border-radius:3px; background:#fff3d1; color:#9a6b00; font-size:16px; line-height:16px; vertical-align:1px; cursor:help; }
.al-name-danger { display:inline-block; margin-right:5px; padding:0 5px; border-radius:3px; background:#fdeaea; color:#c45656; font-size:16px; line-height:16px; vertical-align:1px; cursor:help; }
.al-name-renamed { display:inline-block; margin-right:5px; padding:0 5px; border-radius:3px; background:#e8f1fb; color:#2c5f8f; font-size:16px; line-height:16px; vertical-align:1px; cursor:help; }
.al-table tr:hover td { background:#f8fbf9; }
.al-table .al-check { width:40px; }
.al-table .al-strong { color:#25473b; font-weight:700; }
.al-table .al-web { color:#2f7a62; text-decoration:none; }
.al-table .al-web:hover { text-decoration:underline; }
.al-ops-col { width:170px; }
.al-ops { display:flex; gap:12px; white-space:nowrap; }
.al-ops a { color:#177153; font-size:16px; font-weight:700; text-decoration:none; }
.al-ops a:hover { text-decoration:underline; }
.al-ops a.danger { color:#b4544b; }
.al-form { display:grid; gap:13px; }
.al-form label { display:grid; gap:6px; color:#5c7a6d; font-size:16px; font-weight:700; }
.al-form input,.al-form textarea { width:100%; padding:9px 11px; color:#25473b; background:#fff; border:1px solid #d6e2db; border-radius:9px; font-size:16px; font-family:inherit; }
.al-form input:focus,.al-form textarea:focus { outline:none; border-color:#25a574; box-shadow:0 0 0 3px #25a57422; }
.al-form-actions { display:flex; align-items:center; gap:10px; margin-top:4px; }
.al-form-status { flex:1; color:#b4544b; font-size:16px; }
@media (max-width:1560px) { .ai-leads-page { width:calc(100% - 28px); } }
</style>
