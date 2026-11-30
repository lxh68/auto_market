<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Clock, Document, EditPen, Promotion, Refresh, Search, WarningFilled } from '@element-plus/icons-vue';
import { readStoredFilters, storeFilters } from '../persisted-filters.js';

const props = defineProps({ health: { type: Object, default: () => ({}) } });
const emit = defineEmits(['refresh']);

const queue = ref({ summary: {}, items: [], pending: [], exclusions: [], enrichments: [] });
const loading = ref(false);
const approvingId = ref('');
const error = ref('');
const filters = reactive(readStoredFilters('kulon-console:queue-filters', { query: '', status: 'all', campaign: 'all' }));
let timer;

watch(filters, (value) => storeFilters('kulon-console:queue-filters', value), { deep: true });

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

async function loadQueue() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    queue.value = await request('/api/marketing?limit=100');
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    loading.value = false;
  }
}

const summary = computed(() => queue.value.summary || {});
const byStatus = computed(() => summary.value.byStatus || {});
const displayedJobs = computed(() => {
  const query = filters.query.trim().toLowerCase();
  return (queue.value.items || []).filter((item) => {
    if (filters.status !== 'all' && item.status !== filters.status) return false;
    if (filters.campaign === 'first' && item.campaign === 'second_touch_v1') return false;
    if (filters.campaign === 'second' && item.campaign !== 'second_touch_v1') return false;
    if (!query) return true;
    return [item.companyName, item.contactName, item.email, item.subject, item.country]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
  });
});

const statusLabels = {
  queued: '待发送', retry: '等待重试', processing: '发送中', sent: '已发送',
  needs_attention: '需要检查', failed: '发送失败', cancelled: '已取消',
};
const statusTypes = {
  queued: 'warning', retry: 'warning', processing: 'primary', sent: 'success',
  needs_attention: 'danger', failed: 'danger', cancelled: 'info',
};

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
  return item.campaign === 'second_touch_v1' ? '第二轮' : '首封';
}

async function approveJob(item) {
  if (!window.confirm(`已核对收件人、主题、正文及排期，批准发送给 ${item.email}？`)) return;
  approvingId.value = item.id;
  error.value = '';
  try {
    await request(`/api/marketing/jobs/${encodeURIComponent(item.id)}/approve`, { method: 'POST' });
    await loadQueue();
    emit('refresh');
  } catch (approveError) {
    error.value = approveError.message;
  } finally {
    approvingId.value = '';
  }
}

// 批量审核已移除（2026-11-02 用户拍板）：发送队列不做批量放行/放弃与多选，批量能力只保留在人工审核。
const batchLoading = ref('');

async function fixEmail(item) {
  const next = window.prompt(`修正收件人邮箱（当前 ${item.email}，保存后退订链接自动重建）：`, item.email);
  if (!next || next.trim() === item.email) return;
  batchLoading.value = `email:${item.id}`;
  error.value = '';
  try {
    await request('/api/marketing/jobs/batch-review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [item.id], action: 'update_email', email: next.trim() }),
    });
    await loadQueue();
    emit('refresh');
  } catch (reviewError) {
    error.value = reviewError.message;
  } finally {
    batchLoading.value = '';
  }
}

async function resendJob(item) {
  if (!window.confirm(`重新发送「${item.companyName || item.email}」这封邮件？`)) return;
  batchLoading.value = `resend:${item.id}`;
  error.value = '';
  try {
    await request('/api/marketing/jobs/batch-review', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ ids: [item.id], action: 'resend' }),
    });
    await loadQueue();
    emit('refresh');
  } catch (resendError) {
    error.value = resendError.message;
  } finally {
    batchLoading.value = '';
  }
}

onMounted(() => {
  loadQueue();
  timer = window.setInterval(loadQueue, 20_000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="queue-page">
    <div class="queue-heading">
      <div><p>DELIVERY CONTROL</p><h1>发送队列</h1><span>Apollo 补全、孚盟回填和 AI 质检通过后自动排期，n8n 负责后台执行。</span></div>
      <div class="heading-actions"><span class="auto-sync"><i></i>20 秒自动更新</span><el-button :icon="Refresh" :loading="loading" @click="loadQueue">刷新队列</el-button></div>
    </div>

    <el-alert v-if="error" :title="`队列读取失败：${error}`" type="error" :closable="false" show-icon class="queue-alert" />

    <section class="queue-metrics">
      <article class="green"><span>累计营销任务</span><strong>{{ Number(summary.total || 0).toLocaleString() }}</strong><small>已完成补全 {{ Number(summary.enriched || 0).toLocaleString() }}</small></article>
      <article class="orange"><span>等待发送</span><strong>{{ Number(summary.queued || 0).toLocaleString() }}</strong><small>排队 {{ byStatus.queued || 0 }} · 重试 {{ byStatus.retry || 0 }}</small></article>
      <article class="blue"><span>正在发送</span><strong>{{ Number(byStatus.processing || 0).toLocaleString() }}</strong><small>由 n8n 按当地工作时间执行</small></article>
      <article class="violet"><span>累计已发送</span><strong>{{ Number(summary.sent || 0).toLocaleString() }}</strong><small>停止名单 {{ Number(summary.suppressed || 0).toLocaleString() }}</small></article>
      <article class="red"><span>需要处理</span><strong>{{ Number(summary.failed || 0) + Number(byStatus.needs_attention || 0) + Number(byStatus.cancelled || 0) }}</strong><small>失败 {{ byStatus.failed || 0 }} · 待检查 {{ byStatus.needs_attention || 0 }}</small></article>
    </section>

    <section class="queue-workspace">
      <aside class="guard-panel">
        <div class="panel-title"><div><p>SEND GUARDRAILS</p><h2>发送护栏</h2></div><el-icon><Promotion /></el-icon></div>
        <ul>
          <li><span>每日发送上限</span><strong>{{ health?.controlledDailySendLimit || health?.dailySendLimit || '配置限额' }} 封</strong></li>
          <li><span>同一公司</span><strong>最多 5 个联系人</strong></li>
          <li><span>客户冷却期</span><strong>7 天</strong></li>
          <li><span>发送时段</span><strong>客户当地工作时间</strong></li>
          <li><span>发送前置条件</span><strong>有效客户与关键联系人</strong></li>
          <li><span>自动停止条件</span><strong>退信 / 退订 / 投诉</strong></li>
        </ul>
        <div class="guard-state" :class="{ ready: health?.marketing?.sendingEnabled }"><i></i><div><strong>{{ health?.marketing?.sendingEnabled ? '自动发送已开启' : '自动发送已暂停' }}</strong><small>现有排期和队列数据会保留</small></div></div>
      </aside>

      <section class="queue-list-panel">
        <div class="panel-title list-title"><div><p>MARKETING JOBS</p><h2>营销任务</h2></div><span>显示 {{ displayedJobs.length }} / 最近 {{ queue.items?.length || 0 }} 条</span></div>
        <div class="queue-filters">
          <el-input v-model="filters.query" :prefix-icon="Search" clearable placeholder="搜索公司、联系人、邮箱或主题" />
          <el-select v-model="filters.status"><el-option label="全部状态" value="all" /><el-option v-for="(label, value) in statusLabels" :key="value" :label="label" :value="value" /></el-select>
          <el-select v-model="filters.campaign"><el-option label="全部轮次" value="all" /><el-option label="首封邮件" value="first" /><el-option label="第二轮营销" value="second" /></el-select>
        </div>

        <div v-loading="loading && !queue.items?.length" class="queue-records" element-loading-text="正在读取发送队列">
          <article v-for="item in displayedJobs" :key="item.id" class="queue-record" :class="`status-${item.status}`">
            <div class="record-main"><span class="campaign-chip">{{ campaignLabel(item) }}</span><div><strong>{{ text(item.companyName, '未关联公司') }}</strong><small><span class="source-chip" :class="item.customerSource === 'ai_acquisition' ? 'ai' : 'fumeng'">{{ item.customerSource === 'ai_acquisition' ? 'ai获客' : '孚盟' }}</span>{{ [item.contactName, item.email].filter(Boolean).join(' · ') || '收件人待补充' }}</small></div></div>
            <div class="record-subject"><strong>{{ text(item.subject, '未填写主题') }}</strong><small><el-icon><Clock /></el-icon>{{ text(item.timeZone, 'UTC') }} · 上海时间 {{ formatTime(item.scheduledAt) }}</small></div>
            <div class="record-status"><el-tag :type="statusTypes[item.status] || 'info'" effect="light" round>{{ statusLabels[item.status] || item.status }}</el-tag><small v-if="item.failureReason" :title="item.failureReason">{{ item.failureReason }}</small><small v-else>更新 {{ formatTime(item.updatedAt) }}</small></div>
            <div class="record-actions">
              <a :href="`/sent-email-preview.html?job=${encodeURIComponent(item.id)}`" target="_blank" rel="noreferrer"><el-icon><Document /></el-icon>查看邮件</a>
              <a v-if="item.status === 'needs_attention'" href="#" @click.prevent="fixEmail(item)"><el-icon><EditPen /></el-icon>改邮箱</a>
              <a v-if="item.status === 'failed'" href="#" @click.prevent="resendJob(item)"><el-icon><Refresh /></el-icon>{{ batchLoading === `resend:${item.id}` ? '重发中…' : '重发' }}</a>
              <template v-if="health?.capabilities?.controlledSending && item.status === 'queued'">
                <el-tag v-if="item.approvedAt" type="success" effect="plain">已人工批准</el-tag>
                <el-button v-else size="small" :loading="approvingId === item.id" @click="approveJob(item)">审核后批准</el-button>
              </template>
            </div>
          </article>
          <el-empty v-if="!loading && !displayedJobs.length" description="当前筛选条件下没有营销任务" :image-size="64" />
        </div>
      </section>
    </section>

    <section v-if="summary.excludedToday || summary.pendingToday" class="screening-note">
      <el-icon><WarningFilled /></el-icon><div><strong>今日背调未入队</strong><span>明确排除 {{ summary.excludedToday || 0 }} 家 · 等待补全 {{ summary.pendingToday || 0 }} 家</span></div>
    </section>
  </div>
</template>

<style scoped>
.queue-page { width:calc(100% - 32px); min-height:calc(100vh - 66px); margin:0 auto; padding:27px 0 54px; }.queue-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:18px; }.queue-heading p,.panel-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }.queue-heading h1 { margin:0 0 5px; font-size:25px; }.queue-heading span { color:#71837b; font-size:16px; }.heading-actions { display:flex; align-items:center; gap:11px; }.auto-sync { display:flex; align-items:center; gap:6px; }.auto-sync i { width:7px; height:7px; background:#25a574; border-radius:50%; box-shadow:0 0 0 5px #25a57416; }.queue-alert { margin-bottom:14px; }
.queue-metrics { display:grid; grid-template-columns:repeat(5,1fr); gap:12px; margin-bottom:15px; }.queue-metrics article { position:relative; min-height:112px; padding:17px 18px; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:14px; }.queue-metrics article::before { content:""; position:absolute; inset:0 auto 0 0; width:4px; background:var(--tone); }.queue-metrics span,.queue-metrics strong,.queue-metrics small { display:block; }.queue-metrics span { color:#71837b; font-size:16px; }.queue-metrics strong { margin:10px 0 6px; color:#18332b; font-size:25px; }.queue-metrics small { color:#87978f; font-size:16px; }.queue-metrics .green{--tone:#23926b}.queue-metrics .orange{--tone:#d18a37}.queue-metrics .blue{--tone:#4b80cc}.queue-metrics .violet{--tone:#7b64c2}.queue-metrics .red{--tone:#c85e55}
.queue-workspace { display:grid; grid-template-columns:290px minmax(0,1fr); gap:14px; }.guard-panel,.queue-list-panel { min-width:0; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.guard-panel { padding:19px; align-self:start; }.panel-title { display:flex; align-items:center; justify-content:space-between; padding-bottom:14px; border-bottom:1px solid #edf2ef; }.panel-title h2 { margin:0; font-size:16px; }.panel-title>.el-icon { width:34px; height:34px; color:#176a4e; background:#e7f3ed; border-radius:9px; }.guard-panel ul { list-style:none; margin:5px 0 0; padding:0; }.guard-panel li { display:flex; align-items:flex-start; justify-content:space-between; gap:15px; padding:12px 2px; border-bottom:1px solid #edf2ef; }.guard-panel li span { color:#71837b; font-size:16px; }.guard-panel li strong { color:#27483d; font-size:16px; text-align:right; }.guard-state { display:flex; align-items:center; gap:10px; margin-top:15px; padding:12px; background:#f2f4f3; border-radius:10px; }.guard-state>i { width:9px; height:9px; background:#9ca9a3; border-radius:50%; }.guard-state.ready { background:#eaf6f0; }.guard-state.ready>i { background:#23a474; box-shadow:0 0 0 5px #23a47415; }.guard-state strong,.guard-state small { display:block; }.guard-state strong { font-size:16px; }.guard-state small { margin-top:4px; color:#7f9188; font-size:16px; }
.queue-list-panel { overflow:hidden; }.list-title { padding:18px 19px 14px; }.list-title>span { color:#7e9087; font-size:16px; }.queue-filters { display:grid; grid-template-columns:minmax(260px,1fr) 150px 150px; gap:9px; padding:13px 19px; background:#f7faf8; border-bottom:1px solid #e6ede9; }.queue-records { min-height:300px; }.queue-record { min-height:83px; display:grid; grid-template-columns:minmax(210px,.9fr) minmax(280px,1.35fr) minmax(150px,.65fr) 130px; align-items:center; gap:15px; padding:13px 18px; border-bottom:1px solid #edf2ef; transition:.15s; }.queue-record:last-child { border-bottom:0; }.queue-record:hover { background:#f8fbf9; }.record-main { min-width:0; display:flex; align-items:center; gap:10px; }.campaign-chip { flex:none; padding:4px 6px; color:#17684d; background:#e6f3ed; border-radius:6px; font-size:16px; font-weight:800; }.record-main>div,.record-subject,.record-status { min-width:0; }.record-main strong,.record-main small,.record-subject strong,.record-subject small,.record-status small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.record-main strong,.record-subject strong { color:#25473b; font-size:16px; }.record-main small,.record-subject small,.record-status small { margin-top:5px; color:#7d8e86; font-size:16px; }.record-subject small { display:flex; align-items:center; gap:5px; }.record-status small { color:#9a6550; }.record-actions { display:flex; flex-direction:column; align-items:flex-start; gap:7px; }.record-actions>a { display:flex; align-items:center; gap:5px; color:#177153; font-size:16px; font-weight:700; }.record-actions>a:hover { text-decoration:underline; }.status-failed,.status-needs_attention { background:#fffafa; }.status-processing { box-shadow:inset 3px 0 #4c83d0; }
.screening-note { display:flex; align-items:center; gap:10px; margin-top:14px; padding:13px 16px; color:#805b2c; background:#fff8e9; border:1px solid #f0dfbd; border-radius:11px; }.screening-note .el-icon { font-size:18px; }.screening-note strong,.screening-note span { display:block; }.screening-note strong { font-size:16px; }.screening-note span { margin-top:4px; font-size:16px; }
@media (max-width:1280px) { .queue-page { width:calc(100% - 36px); }.queue-metrics { grid-template-columns:repeat(3,1fr); }.queue-workspace { grid-template-columns:1fr; }.guard-panel ul { display:grid; grid-template-columns:repeat(3,1fr); gap:1px; background:#edf2ef; }.guard-panel li { display:grid; background:#fff; padding:11px; }.guard-panel li strong { text-align:left; }.queue-record { grid-template-columns:minmax(190px,.9fr) minmax(250px,1.2fr) minmax(130px,.6fr) 120px; } }
/* 来源徽标（2026-11-02）：与人工审核同款，孚盟 / ai获客 */
.source-chip { flex:none; margin-right:6px; padding:2px 5px; border-radius:5px; font-size:16px; font-weight:800; }.source-chip.ai { color:#8a6a14; background:#fff2cf; }.source-chip.fumeng { color:#7d8e86; background:#eef1ef; }
</style>
