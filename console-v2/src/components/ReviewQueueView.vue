<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { CircleCheck, Delete, Document, EditPen, Refresh, Search } from '@element-plus/icons-vue';
import { readStoredFilters, storeFilters } from '../persisted-filters.js';

const emit = defineEmits(['refresh']);

// 待人工审核列表（2026-10-28 方案 C）：只显示 needs_attention 邮件，人工放行/改邮箱/放弃。
// 数据来自只读接口 /api/marketing/review-queue，操作走既有 /api/marketing/jobs/batch-review。
const data = ref({ total: 0, items: [] });
const loading = ref(false);
const error = ref('');
const filters = reactive(readStoredFilters('kulon-console:review-queue-filters', { query: '', source: 'all' }));
const selectedIds = ref([]);
const actionLoading = ref('');
const detail = ref(null);
const detailOpen = ref(false);
// 自动审核开关（2026-11-14 拍板）：开=质检通过的自动排期发送、没通过的进本队列人工审；
// 关=维持现状（AI 线索 100% 人工审核后放行，质检未达标的照旧排除）。
const autoApprove = ref(false);
const autoApproveSaving = ref(false);
let timer;

watch(filters, (value) => storeFilters('kulon-console:review-queue-filters', value), { deep: true });

async function request(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body;
}

async function load() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    data.value = await request('/api/marketing/review-queue');
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    loading.value = false;
  }
}

// 自动审核开关读写（走既有营销设置接口，部分键更新，会话鉴权同控制台其它模块）
async function loadAutoApprove() {
  try {
    const settings = await request('/api/settings/marketing');
    autoApprove.value = settings.reviewAutoApprove === true;
  } catch {
    // 设置读取失败不影响队列展示，开关保持原值
  }
}

async function toggleAutoApprove(value) {
  autoApproveSaving.value = true;
  error.value = '';
  try {
    const settings = await request('/api/settings/marketing', {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewAutoApprove: value }),
    });
    autoApprove.value = settings.reviewAutoApprove === true;
    window.alert(autoApprove.value
      ? '自动审核已开启：质检与出箱守卫通过的自动排期发送；没通过的进本队列，由你人工审核。'
      : '自动审核已关闭：维持现状——AI 获客线索 100% 人工审核后放行，质检未达标的照旧排除。');
  } catch (toggleError) {
    autoApprove.value = !value;
    error.value = `自动审核开关保存失败：${toggleError.message}`;
  } finally {
    autoApproveSaving.value = false;
  }
}

const items = computed(() => {
  const query = filters.query.trim().toLowerCase();
  const list = data.value.items || [];
  return list.filter((item) => {
    // 来源筛选（2026-11-02）：口径与来源小标签一致——ai: 前缀=ai获客，其余=孚盟。
    if (filters.source === 'ai' && item.customerSource !== 'ai_acquisition') return false;
    if (filters.source === 'fumeng' && item.customerSource === 'ai_acquisition') return false;
    if (!query) return true;
    return [item.companyName, item.contactName, item.email, item.subject, item.reviewReason]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
  });
});

const allSelected = computed(() => items.value.length > 0 &&
  items.value.every((item) => selectedIds.value.includes(item.id)));

function toggleSelect(id) {
  selectedIds.value = selectedIds.value.includes(id)
    ? selectedIds.value.filter((item) => item !== id)
    : [...selectedIds.value, id];
}

function toggleSelectAll() {
  selectedIds.value = allSelected.value ? [] : items.value.map((item) => item.id);
}

function text(value, fallback = '—') {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

function campaignLabel(item) {
  return item.campaign === 'second_touch_v1' ? '第二轮' : item.campaign === 'third_touch_v1' ? '第三轮' : '首封';
}

function sourceLabel(item) {
  return item?.customerSource === 'ai_acquisition' ? 'ai获客' : '孚盟';
}

function previewUrl(item) {
  return `/api/marketing/jobs/${encodeURIComponent(item.id)}/email-preview/document`;
}

function openDetail(item) {
  detail.value = item;
  detailOpen.value = true;
}

async function afterAction(message) {
  selectedIds.value = [];
  detailOpen.value = false;
  detail.value = null;
  await load();
  emit('refresh');
  if (message) window.alert(message);
}

async function review(action, ids, { note = '' } = {}) {
  return request('/api/marketing/jobs/batch-review', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ids, action, note }),
  });
}

async function release(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length) return;
  if (!window.confirm(`确认放行 ${list.length} 封邮件？放行后进入发送排期，仍受日限额与出箱守卫把关。`)) return;
  actionLoading.value = 'release';
  error.value = '';
  try {
    const result = await review('release', list);
    await afterAction(`已放行 ${result.updated} 封`);
  } catch (actionError) {
    error.value = actionError.message;
  } finally {
    actionLoading.value = '';
  }
}

async function discard(ids) {
  const list = Array.isArray(ids) ? ids : [ids];
  if (!list.length) return;
  if (!window.confirm(`确认放弃 ${list.length} 封邮件？放弃后不再发送（数据保留可查）。`)) return;
  actionLoading.value = 'discard';
  error.value = '';
  try {
    const result = await review('discard', list);
    await afterAction(`已放弃 ${result.updated} 封`);
  } catch (actionError) {
    error.value = actionError.message;
  } finally {
    actionLoading.value = '';
  }
}

// 改邮箱（单条）：走 update_email（服务端重建退订 token），保持 needs_attention，改完可再点放行
async function fixEmail(item) {
  const next = window.prompt(`修正收件人邮箱（当前 ${item.email}，保存后退订链接自动重建）：`, item.email);
  if (!next || !next.trim() || next.trim() === item.email) return;
  actionLoading.value = 'email';
  error.value = '';
  try {
    await request('/api/marketing/jobs/batch-review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [item.id], action: 'update_email', email: next.trim() }),
    });
    await afterAction(`邮箱已改为 ${next.trim()}，退订链接已重建；确认无误后可点放行`);
  } catch (actionError) {
    error.value = actionError.message;
  } finally {
    actionLoading.value = '';
  }
}

onMounted(() => {
  load();
  loadAutoApprove();
  timer = window.setInterval(load, 30_000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="review-queue-page">
    <div class="rq-heading">
      <div><p>HUMAN REVIEW</p><h1>人工审核</h1><span>系统拦截的邮件在这里人工复核：核对收件人与内容后放行，或修正邮箱后放行，确认不发就放弃。</span></div>
      <div class="heading-actions"><span class="auto-approve"><span>自动审核</span><el-switch :model-value="autoApprove" :loading="autoApproveSaving" @change="toggleAutoApprove" /></span><span class="auto-sync"><i></i>30 秒自动更新</span><el-button :icon="Refresh" :loading="loading" @click="load">刷新</el-button></div>
    </div>

    <el-alert v-if="error" :title="`操作失败：${error}`" type="error" :closable="false" show-icon class="rq-alert" />

    <section class="rq-metrics">
      <article class="orange"><span>待人工审核</span><strong>{{ Number(data.total || 0).toLocaleString() }}</strong><small>全部为 needs_attention 状态，未进发送排期</small></article>
      <article class="blue"><span>本页显示</span><strong>{{ items.length }}</strong><small>可勾选后批量放行 / 批量放弃</small></article>
    </section>

    <section class="rq-panel">
      <div class="panel-title"><div><p>REVIEW QUEUE</p><h2>待审核邮件</h2></div><span>共 {{ data.total || 0 }} 条 · 点击主题可预览正文</span></div>
      <div class="rq-filters">
        <el-input v-model="filters.query" :prefix-icon="Search" clearable placeholder="搜索公司、联系人、邮箱、主题或拦截原因" />
        <el-select v-model="filters.source" class="rq-source-filter">
          <el-option label="全部来源" value="all" />
          <el-option label="ai获客" value="ai" />
          <el-option label="孚盟" value="fumeng" />
        </el-select>
      </div>

      <div v-if="items.length || selectedIds.length" class="review-bar">
        <el-checkbox :model-value="allSelected" @change="toggleSelectAll">全选本页（{{ items.length }} 条）</el-checkbox>
        <div class="review-actions">
          <span v-if="selectedIds.length">已选 {{ selectedIds.length }} 条</span>
          <el-button size="small" type="success" :loading="actionLoading === 'release'" :disabled="!selectedIds.length" @click="release(selectedIds)">批量放行</el-button>
          <el-button size="small" type="danger" plain :loading="actionLoading === 'discard'" :disabled="!selectedIds.length" @click="discard(selectedIds)">批量放弃</el-button>
        </div>
      </div>

      <div v-loading="loading && !items.length" class="rq-records" element-loading-text="正在读取待审核邮件">
        <article v-for="item in items" :key="item.id" class="rq-record">
          <div class="record-main">
            <el-checkbox :model-value="selectedIds.includes(item.id)" @change="toggleSelect(item.id)" />
            <span class="campaign-chip">{{ campaignLabel(item) }}</span>
            <div><strong>{{ text(item.companyName, '未关联公司') }}</strong><small><span class="source-chip" :class="item.customerSource === 'ai_acquisition' ? 'ai' : 'fumeng'">{{ sourceLabel(item) }}</span>{{ [item.contactName, item.email].filter(Boolean).join(' · ') || '收件人待补充' }}</small></div>
          </div>
          <div class="record-subject">
            <strong><a href="#" class="subject-link" @click.prevent="openDetail(item)">{{ text(item.subject, '未填写主题') }}</a></strong>
            <small class="reason" :title="item.reviewReason">拦截原因：{{ text(item.reviewReason, '未记录') }}</small>
          </div>
          <div class="record-meta">
            <strong>质检 {{ text(item.score, '—') }}</strong>
            <small>生成 {{ formatTime(item.createdAt) }}</small>
          </div>
          <div class="record-actions">
            <a href="#" @click.prevent="openDetail(item)"><el-icon><Document /></el-icon>查看邮件</a>
            <a href="#" @click.prevent="fixEmail(item)"><el-icon><EditPen /></el-icon>改邮箱</a>
            <a href="#" class="ok" @click.prevent="release(item.id)"><el-icon><CircleCheck /></el-icon>放行</a>
            <a href="#" class="danger" @click.prevent="discard(item.id)"><el-icon><Delete /></el-icon>放弃</a>
          </div>
        </article>
        <el-empty v-if="!loading && !items.length" description="当前没有需要人工审核的邮件" :image-size="64" />
      </div>
    </section>

    <el-dialog v-model="detailOpen" :title="detail ? `${detail.companyName || '未关联公司'} · ${detail.email || ''}` : '邮件详情'" width="min(760px, 92vw)" top="6vh" destroy-on-close>
      <template v-if="detail">
        <div class="detail-meta">
          <span><b>收件人</b>{{ [text(detail.contactName), text(detail.email)].join(' · ') }}</span>
          <span><b>客户来源</b>{{ sourceLabel(detail) }}</span>
          <span><b>主题</b>{{ text(detail.subject, '未填写主题') }}</span>
          <span><b>拦截原因</b>{{ text(detail.reviewReason, '未记录') }}</span>
          <span><b>质检分</b>{{ text(detail.score, '—') }} · {{ campaignLabel(detail) }} · 生成 {{ formatTime(detail.createdAt) }}</span>
        </div>
        <iframe class="detail-preview" :src="previewUrl(detail)" title="邮件内容预览" sandbox="allow-same-origin"></iframe>
        <div class="detail-actions">
          <el-button :icon="EditPen" :loading="actionLoading === 'email'" @click="fixEmail(detail)">改邮箱</el-button>
          <el-button type="success" :loading="actionLoading === 'release'" @click="release(detail.id)">放行</el-button>
          <el-button type="danger" plain :loading="actionLoading === 'discard'" @click="discard(detail.id)">放弃</el-button>
          <a :href="previewUrl(detail)" target="_blank" rel="noreferrer">新窗口查看完整邮件 →</a>
        </div>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.review-queue-page { width:calc(100% - 32px); min-height:calc(100vh - 66px); margin:0 auto; padding:27px 0 54px; }.rq-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:18px; }.rq-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }.rq-heading h1 { margin:0 0 5px; font-size:25px; }.rq-heading span { color:#71837b; font-size:16px; }.heading-actions { display:flex; align-items:center; gap:11px; }.auto-sync { display:flex; align-items:center; gap:6px; color:#71837b; font-size:16px; }.auto-sync i { width:7px; height:7px; background:#25a574; border-radius:50%; box-shadow:0 0 0 5px #25a57416; }
.auto-approve { display:flex; align-items:center; gap:8px; color:#71837b; font-size:16px; padding:5px 12px; border:1px solid #dce7e1; border-radius:11px; background:#fff; }
.rq-alert { margin-bottom:14px; }
.rq-metrics { display:grid; grid-template-columns:repeat(2,minmax(0,340px)); gap:12px; margin-bottom:15px; }.rq-metrics article { position:relative; min-height:96px; padding:15px 18px; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:14px; }.rq-metrics article::before { content:""; position:absolute; inset:0 auto 0 0; width:4px; background:var(--tone); }.rq-metrics span,.rq-metrics strong,.rq-metrics small { display:block; }.rq-metrics span { color:#71837b; font-size:16px; }.rq-metrics strong { margin:8px 0 5px; color:#18332b; font-size:23px; }.rq-metrics small { color:#87978f; font-size:16px; }.rq-metrics .orange{--tone:#d18a37}.rq-metrics .blue{--tone:#4b80cc}
.rq-panel { min-width:0; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.panel-title { display:flex; align-items:center; justify-content:space-between; padding:18px 19px 14px; border-bottom:1px solid #edf2ef; }.panel-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }.panel-title h2 { margin:0; font-size:16px; }.panel-title>span { color:#7e9087; font-size:16px; }
.rq-filters { display:grid; grid-template-columns:minmax(260px,1fr) 180px; gap:9px; padding:13px 19px; background:#f7faf8; border-bottom:1px solid #e6ede9; }.rq-source-filter { width:180px; }.review-bar { display:flex; align-items:center; justify-content:space-between; gap:12px; padding:10px 19px; background:#eef6f1; border-bottom:1px solid #e6ede9; }.review-actions { display:flex; align-items:center; gap:8px; }.review-actions span { color:#5c7a6d; font-size:16px; }.review-bar :deep(.el-checkbox__label) { font-size:16px; color:#27483d; }
.rq-records { min-height:300px; }.rq-record { min-height:83px; display:grid; grid-template-columns:minmax(220px,1fr) minmax(280px,1.3fr) minmax(120px,.5fr) 170px; align-items:center; gap:15px; padding:13px 18px; border-bottom:1px solid #edf2ef; transition:.15s; }.rq-record:last-child { border-bottom:0; }.rq-record:hover { background:#f8fbf9; }.record-main { min-width:0; display:flex; align-items:center; gap:10px; }.campaign-chip { flex:none; padding:4px 6px; color:#17684d; background:#e6f3ed; border-radius:6px; font-size:16px; font-weight:800; }.record-main>div,.record-subject,.record-meta { min-width:0; }.record-main strong,.record-main small,.record-subject strong,.record-subject small,.record-meta strong,.record-meta small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.record-main strong,.record-subject strong,.record-meta strong { color:#25473b; font-size:16px; }.record-main small,.record-subject small,.record-meta small { margin-top:5px; color:#7d8e86; font-size:16px; }.record-subject .reason { color:#9a6550; }.subject-link { color:#25473b; text-decoration:none; }.subject-link:hover { color:#177153; text-decoration:underline; }.record-actions { display:grid; grid-template-columns:repeat(2,auto); gap:7px 12px; }.record-actions>a { display:flex; align-items:center; gap:5px; color:#177153; font-size:16px; font-weight:700; }.record-actions>a:hover { text-decoration:underline; }.record-actions>a.danger { color:#b4544b; }.record-actions>a.ok { color:#177153; }
.detail-meta { display:grid; grid-template-columns:repeat(2,minmax(0,1fr)); gap:8px 18px; margin-bottom:12px; padding:12px 14px; background:#f7faf8; border:1px solid #e6ede9; border-radius:10px; }.detail-meta span { color:#3c5a4e; font-size:16px; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.detail-meta b { margin-right:8px; color:#7d8e86; font-size:16px; font-weight:700; }.detail-preview { width:100%; height:420px; background:#fff; border:1px solid #e6ede9; border-radius:10px; }.detail-actions { display:flex; align-items:center; gap:10px; margin-top:14px; }.detail-actions a { margin-left:auto; color:#177153; font-size:16px; font-weight:700; }
.source-chip { flex:none; margin-right:6px; padding:2px 5px; border-radius:5px; font-size:16px; font-weight:800; }.source-chip.ai { color:#8a6a14; background:#fff2cf; }.source-chip.fumeng { color:#7d8e86; background:#eef1ef; }
@media (max-width:1280px) { .review-queue-page { width:calc(100% - 36px); }.rq-record { grid-template-columns:minmax(190px,1fr) minmax(240px,1.1fr) minmax(110px,.5fr) 150px; }.detail-meta { grid-template-columns:1fr; } }
</style>
