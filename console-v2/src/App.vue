<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import {
  Bell, CircleCheck, Compass, Connection, DataAnalysis, Document, DocumentChecked,
  Message, Monitor, Position, Promotion, Refresh, Setting, Tickets, Timer, TrendCharts, User, WarningFilled, ZoomIn,
} from '@element-plus/icons-vue';
import AiLeadsView from './components/AiLeadsView.vue';
import AutomationSettings from './components/AutomationSettings.vue';
import CustomersView from './components/CustomersView.vue';
import DevelopableView from './components/DevelopableView.vue';
import ReviewView from './components/ReviewView.vue';
import ReviewQueueView from './components/ReviewQueueView.vue';
import QueueView from './components/QueueView.vue';
import DeliveryView from './components/DeliveryView.vue';
import InboxView from './components/InboxView.vue';
import TestEmailView from './components/TestEmailView.vue';
import SurveyView from './components/SurveyView.vue';

const health = ref(null);
const marketing = ref({ summary: {}, items: [], pending: [], exclusions: [] });
const delivery = ref({ summary: {}, screening: { today: {} }, secondTouch: {}, items: [] });
const inbox = ref({ summary: {}, items: [] });
const completion = ref({ items: [] });
const live = ref({ runs: {}, events: [], updatedAt: '' });
const loading = ref(true);
const refreshing = ref(false);
const lastError = ref('');
const selectedEvent = ref(null);
const focusedInboxMessageId = ref('');
const activeView = ref('overview');
const reviewCustomerId = ref(window.sessionStorage.getItem('reviewCustomerId') || '');
let liveTimer;
let summaryTimer;
const logoUrl = '/assets/kulon-logo.png';

const stageLabels = {
  starting: '任务启动', fumeng_read: '读取孚盟客户', eligibility_check: '客户资格检查',
  feishu_record: '飞书记录', apollo_enrichment: 'Apollo 公司与联系人补全',
  fumeng_verification: '孚盟回填核验', website_research: '官网证据采集',
  ai_analysis: 'AI 客户判断', feishu_verification: '飞书读回核验',
  email_generation: '邮件生成与质检', queue_verification: '发送队列核验',
  result: '本条处理完成', finished: '本次运行结束', completed: '运行完成',
  paused: '运行暂停', failed: '运行失败', interrupted: '异常中断',
};

const navItems = [
  { id: 'overview', label: '实时总览', icon: Monitor },
  { id: 'customers', label: '孚盟客户池', icon: User },
  // ai获客（2026-10-30 移植自旧版控制台）：获客系统移交线索，原生视图 AiLeadsView
  { id: 'ai-leads', label: 'ai获客池', icon: Compass },
  // 补全客户数据（2026-10-31 改版）：一套分页卡片，tab 筛选 Apollo 补全 / AI 补全客户，导出跟随筛选
  { id: 'enrichment-preview', label: '补全客户数据', icon: ZoomIn },
  { id: 'review', label: 'AI 草稿预览', icon: Document },
  // 人工审核（2026-10-28 方案 C）：needs_attention 邮件的独立复核入口，角标显示待审数量
  { id: 'review-queue', label: '人工审核', icon: DocumentChecked, badge: computed(() => needsAttentionCount.value) },
  { id: 'queue', label: '发送队列', icon: Promotion },
  { id: 'delivery', label: '邮件状态', icon: DataAnalysis },
  { id: 'inbox', label: '询盘回复', icon: Message, badge: computed(() => actionableReplies.value) },
  // 测试邮箱（2026-10-31）：发测试邮件验证到达性，放在询盘回复与自动化设置之间
  { id: 'test-email', label: '测试邮箱', icon: Position },
  // 问卷调查（2026-11-03）：孚盟成交客户满意度问卷，按客户当地时间随机发送，每客户只发一次
  { id: 'survey', label: '问卷调查', icon: Tickets },
  // 可开发客户（2026-11-14 拍板）：邮件状态里打开/点击达标的高互动客户，放在自动化设置之前
  { id: 'developable', label: '可开发客户', icon: TrendCharts },
  { id: 'integrations', label: '自动化设置', icon: Setting },
];

const activeNav = computed(() => navItems.find((item) => item.id === activeView.value) || navItems[0]);

function selectView(itemOrId, { updateHash = true } = {}) {
  const requested = typeof itemOrId === 'string' ? itemOrId : itemOrId.id;
  activeView.value = navItems.some((item) => item.id === requested) ? requested : 'overview';
  if (updateHash) history.replaceState(null, '', activeView.value === 'overview' ? '/console-v2/' : `/console-v2/#${activeView.value}`);
  window.scrollTo({ top: 0, behavior: 'smooth' });
}

function openActionItem(item) {
  if (item.view === 'inbox' && item.messageId) focusedInboxMessageId.value = item.messageId;
  selectView(item.view);
}

function syncViewFromHash() {
  // 兼容 #survey 与 #/survey 两种写法（地址栏手输常带斜杠，之前多出的 '/' 会静默回落总览）
  const requested = window.location.hash.replace(/^#\/?/, '') || 'overview';
  selectView(requested, { updateHash: false });
}

function openReviewFromCustomer(customerId) {
  reviewCustomerId.value = String(customerId || '');
  window.sessionStorage.setItem('reviewCustomerId', reviewCustomerId.value);
  selectView('review');
}

async function api(path) {
  const response = await fetch(path, { cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body;
}

async function loadLive() {
  try {
    live.value = await api('/api/console/live?limit=100');
    lastError.value = '';
  } catch (error) {
    lastError.value = `实时进度读取失败：${error.message}`;
  }
}

async function loadSummary() {
  const requests = [
    ['/api/health', health],
    ['/api/marketing?limit=100', marketing],
    ['/api/delivery?limit=100&period=today', delivery],
    ['/api/inbox?limit=100', inbox],
    ['/api/completion', completion],
  ];
  const results = await Promise.allSettled(requests.map(([path]) => api(path)));
  const failures = [];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') requests[index][1].value = result.value;
    else failures.push(result.reason?.message || '读取失败');
  });
  if (failures.length) lastError.value = `部分数据读取失败：${failures[0]}`;
}

async function refreshAll() {
  refreshing.value = true;
  await Promise.all([loadLive(), loadSummary()]);
  refreshing.value = false;
}

const settings = computed(() => health.value?.marketing || {});
const screening = computed(() => delivery.value?.screening?.today || {});
const queueSummary = computed(() => marketing.value?.summary || {});
const deliverySummary = computed(() => delivery.value?.summary || {});
const inboxSummary = computed(() => inbox.value?.summary || {});
const actionableReplies = computed(() => Number(inboxSummary.value.actionable || 0));
const needsAttentionCount = computed(() => Number(queueSummary.value.byStatus?.needs_attention || 0));
const runningRuns = computed(() => Object.values(live.value.runs || {}).filter((run) => run?.status === 'running'));
const latestRun = computed(() => Object.values(live.value.runs || {}).filter(Boolean)
  .sort((left, right) => String(right.startedAt || '').localeCompare(String(left.startedAt || '')))[0] || null);
const focusRun = computed(() => runningRuns.value[0] || latestRun.value);

const overall = computed(() => {
  const broken = Object.values(live.value.runs || {}).some((run) => ['failed', 'interrupted'].includes(run?.status));
  if (lastError.value || broken || Number(queueSummary.value.failed || 0) > 0) {
    return { label: '需要关注', detail: '有数据或发送异常需要处理', tone: 'danger' };
  }
  if (runningRuns.value.length) {
    return { label: '正在自动处理', detail: `${runningRuns.value.length} 个任务正在执行`, tone: 'success' };
  }
  if (settings.value.enabled) return { label: '自动营销运行中', detail: '后台按 n8n 调度自动处理', tone: 'ready' };
  return { label: '自动营销已暂停', detail: '已排队数据保留，等待重新开启', tone: 'paused' };
});

const metrics = computed(() => [
  { label: '今日处理公司', value: screening.value.researched || 0, limit: settings.value.dailyCandidateLimit, note: `AI 判断通过 ${screening.value.qualified || 0} 家`, tone: 'green' },
  { label: '今日排期邮件', value: settings.value.emailsAllocatedToday ?? screening.value.queuedEmails ?? 0, note: `${settings.value.companiesMarketedToday || screening.value.queuedCompanies || 0} 家公司`, tone: 'blue' },
  { label: '今日已发送', value: settings.value.emailsSentToday ?? deliverySummary.value.sentToday ?? 0, limit: health.value?.controlledDailySendLimit || health.value?.dailySendLimit, note: `待发 ${queueSummary.value.queued || 0} 封`, tone: 'violet' },
  { label: '需要业务员处理', value: actionableReplies.value + Number(queueSummary.value.failed || 0), note: `待处理 ${inboxSummary.value.handling?.pending || 0} · 跟进中 ${inboxSummary.value.handling?.following || 0}`, tone: 'orange' },
]);

function runProgress(run) {
  const target = Number(run?.targetCount || 0);
  return target ? Math.min(Math.round(Number(run.processedCount || 0) / target * 100), 100) : 0;
}

function formatTime(value, short = false) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', short
    ? { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false }
    : { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
}

function elapsed(run) {
  if (!run?.startedAt) return '—';
  const end = run.finishedAt ? new Date(run.finishedAt) : new Date();
  const seconds = Math.max(Math.round((end - new Date(run.startedAt)) / 1000), 0);
  if (seconds < 60) return `${seconds} 秒`;
  return `${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒`;
}

function statusLabel(status) {
  return ({ running: '运行中', completed: '已完成', queued: '已入队', success: '已完成', waiting: '等待后续', excluded: '已排除', failed: '失败', interrupted: '已中断', ai_search: 'AI搜索' })[status] || status || '待命';
}

function statusType(status) {
  return ({ running: 'success', completed: 'info', queued: 'success', success: 'success', waiting: 'warning', excluded: 'info', failed: 'danger', interrupted: 'danger', ai_search: 'success' })[status] || 'info';
}

const workflowCards = computed(() => {
  const one = live.value.runs?.['01'];
  const four = live.value.runs?.['04'];
  const processing = Number(queueSummary.value.byStatus?.processing || 0);
  // ④（2026-10-27 拍板）：背调启用官网/AI 搜索兜底时，01 卡片角标显示绿色"AI搜索"；
  // 兜底也失败（run failed/interrupted）才保留红色"失败/已中断"。
  const oneFallbackUsed = Number(one?.metadata?.fallbackUsed || 0) > 0;
  const oneStatus = one?.status || '待命';
  const oneDisplayStatus = oneFallbackUsed && oneStatus === 'completed' ? 'ai_search' : oneStatus;
  return [
    { code: '01', title: '新客户背调', subtitle: '孚盟 → Apollo → AI → 排期', status: oneDisplayStatus, value: one ? `${one.processedCount}/${one.targetCount || '—'}` : screening.value.researched || 0, label: '本次处理', progress: runProgress(one), active: one?.status === 'running', note: one?.currentCompanyName || '等待下次 n8n 调度' },
    { code: '02', title: '邮件发送', subtitle: '按客户当地工作时间发送', status: processing ? 'running' : '待命', value: settings.value.emailsSentToday ?? deliverySummary.value.sentToday ?? 0, label: '今日已发', progress: health.value?.dailySendLimit ? Math.round(Number(settings.value.emailsSentToday || 0) / Number(health.value.dailySendLimit) * 100) : 0, active: processing > 0, note: processing ? `${processing} 封正在发送` : `待发 ${queueSummary.value.queued || 0} 封` },
    { code: '03', title: '询盘回复', subtitle: '阿里邮箱监控与 AI 分类', status: health.value?.capabilities?.mailbox ? '监听中' : '未连接', value: actionableReplies.value, label: '待处理', progress: 100, active: Boolean(health.value?.capabilities?.mailbox), note: `跟进中 ${inboxSummary.value.handling?.following || 0} · 已完成 ${inboxSummary.value.handling?.done || 0}` },
    { code: '04', title: '自动补全', subtitle: '历史待补全客户按轮次处理', status: four?.status || (completion.value.enabled ? '待命' : '已暂停'), value: `${completion.value.completionUsedToday || 0}/${completion.value.dailyLimit || '—'}`, label: '今日额度', progress: runProgress(four), active: four?.status === 'running', note: four?.currentCompanyName || `待处理 ${completion.value.backlog?.waiting || completion.value.items?.filter((item) => item.status === 'waiting').length || 0} 家` },
  ];
});

const pipeline = computed(() => [
  { label: '完成背调', value: screening.value.researched || 0 },
  { label: '找到联系人', value: screening.value.contactsFound || 0 },
  { label: 'AI 判断通过', value: screening.value.qualified || 0 },
  { label: '入队公司', value: screening.value.queuedCompanies || 0 },
  { label: '排期邮件', value: screening.value.queuedEmails || 0 },
  { label: '已发送', value: settings.value.emailsSentToday ?? deliverySummary.value.sentToday ?? 0 },
  { label: '有效回复', value: actionableReplies.value },
]);

const groupedEvents = computed(() => {
  const seen = new Set();
  return (live.value.events || []).filter((event) => {
    const key = event.customerId || event.companyName || `${event.runId}-${event.stage}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return event.companyName || ['finished', 'failed', 'interrupted'].includes(event.stage);
  }).slice(0, 9);
});

const actionItems = computed(() => {
  const items = [];
  const replies = (inbox.value.items || [])
    .filter((item) => ['inquiry', 'potential_interest'].includes(item.classification) && item.handlingStatus !== 'done')
    .sort((left, right) => Number(right.followUpOverdue) - Number(left.followUpOverdue) || String(left.nextFollowUpAt || '9999').localeCompare(String(right.nextFollowUpAt || '9999')));
  for (const message of replies.slice(0, 4)) {
    const state = message.followUpOverdue ? '跟进已超时' : message.handlingStatus === 'following' ? '跟进中' : '待处理';
    const detail = message.nextFollowUpAt
      ? `${state} · 下次跟进 ${formatTime(message.nextFollowUpAt)}`
      : `${state} · ${message.classification === 'inquiry' ? '收到明确询盘' : '收到潜在意向回复'}`;
    items.push({
      type: message.followUpOverdue || message.classification === 'inquiry' ? 'danger' : 'warning',
      title: message.companyName || message.fromName || message.fromEmail,
      detail, time: message.nextFollowUpAt || message.receivedAt, view: 'inbox', messageId: message.id,
    });
  }
  if (Number(queueSummary.value.failed || 0)) items.push({ type: 'danger', title: `${queueSummary.value.failed} 封邮件发送失败`, detail: '查看失败原因和重试状态', view: 'queue' });
  // 人工审核（2026-10-28 方案 C）：待审邮件进总览待办，避免再出现"看不到要审核的邮件"
  if (needsAttentionCount.value) items.push({ type: 'warning', title: `${needsAttentionCount.value} 封邮件待人工审核`, detail: '推断邮箱或低置信客户，复核后放行', view: 'review-queue' });
  const unresolved = (completion.value.items || []).filter((item) => ['not_found', 'paused'].includes(item.status)).length;
  if (unresolved) items.push({ type: 'warning', title: `${unresolved} 家客户需要人工确认`, detail: '三轮未找到或已暂停自动补全', view: 'integrations' });
  if (!items.length) items.push({ type: 'success', title: '当前没有待办异常', detail: '自动营销正常执行，保持关注新询盘', view: 'inbox' });
  return items.slice(0, 6);
});

const capabilityChips = computed(() => {
  const caps = health.value?.capabilities || {};
  return [
    ['孚盟', caps.fumeng], ['Apollo', caps.apollo], ['AI', caps.openai],
    ['飞书', caps.feishu], ['Brevo', caps.sending], ['阿里邮箱', caps.mailbox],
  ];
});

onMounted(async () => {
  syncViewFromHash();
  window.addEventListener('hashchange', syncViewFromHash);
  await refreshAll();
  loading.value = false;
  liveTimer = window.setInterval(loadLive, 3000);
  summaryTimer = window.setInterval(loadSummary, 20000);
});

onBeforeUnmount(() => {
  window.removeEventListener('hashchange', syncViewFromHash);
  window.clearInterval(liveTimer);
  window.clearInterval(summaryTimer);
});
</script>

<template>
  <div class="console-shell" v-loading.fullscreen.lock="loading" element-loading-text="正在读取营销运行状态">
    <aside class="sidebar">
      <a class="brand" href="/console-v2/" @click.prevent="selectView('overview')">
        <img :src="logoUrl" alt="KULON" />
        <span><strong>营销控制台</strong><small>LIVE OPERATIONS</small></span>
      </a>
      <p class="nav-label">工作台</p>
      <nav>
        <button v-for="item in navItems" :key="item.id" type="button" class="nav-item" :class="{ active: activeView === item.id }" @click="selectView(item)">
          <el-icon><component :is="item.icon" /></el-icon><span>{{ item.label }}</span>
          <b v-if="item.badge?.value">{{ item.badge.value }}</b>
        </button>
      </nav>
      <div class="sidebar-state">
        <span class="state-pulse" :class="overall.tone"></span>
        <div><strong>{{ overall.label }}</strong><small>8787 营销服务</small></div>
      </div>
    </aside>

    <main class="main-area">
      <header class="topbar">
        <div><span>营销运营</span><strong>/ {{ activeNav.label }}</strong></div>
        <div class="top-actions">
          <span class="updated"><i></i>{{ formatTime(live.updatedAt, true) }} 已同步</span>
          <el-button :icon="Refresh" :loading="refreshing" @click="refreshAll">刷新</el-button>
          <el-button v-if="activeView !== 'overview'" :icon="Monitor" @click="selectView('overview')">实时总览</el-button>
          <el-button type="primary" :icon="Setting" @click="selectView('integrations')">自动化设置</el-button>
        </div>
      </header>

      <div class="content" :class="{ 'legacy-content': activeView !== 'overview' }">
        <el-alert v-if="lastError" :title="lastError" type="error" :closable="false" show-icon class="page-alert" />

        <template v-if="activeView === 'overview'">
        <section class="hero" :class="`tone-${overall.tone}`">
          <div class="hero-status"><span class="hero-orb"><i></i></span><div><p>当前状态</p><h1>{{ overall.label }}</h1><small>{{ overall.detail }}</small></div></div>
          <div class="hero-focus" v-if="focusRun">
            <span>{{ focusRun.status === 'running' ? '当前处理' : '最近一次运行' }}</span>
            <strong>{{ focusRun.currentCompanyName || `${focusRun.workflow} 工作流` }}</strong>
            <small>{{ stageLabels[focusRun.currentStage] || focusRun.currentStage || '已完成' }} · {{ elapsed(focusRun) }}</small>
          </div>
          <div class="hero-switches">
            <span><i :class="{ on: settings.enabled }"></i>营销 {{ settings.enabled ? '开启' : '暂停' }}</span>
            <span><i :class="{ on: settings.researchEnabled }"></i>Apollo {{ settings.researchEnabled ? '开启' : '暂停' }}</span>
            <span><i :class="{ on: settings.sendingEnabled }"></i>发信 {{ settings.sendingEnabled ? '开启' : '暂停' }}</span>
          </div>
        </section>

        <section class="metrics-grid">
          <article v-for="metric in metrics" :key="metric.label" class="metric-card" :class="`metric-${metric.tone}`">
            <div><span>{{ metric.label }}</span><i></i></div>
            <strong>{{ Number(metric.value || 0).toLocaleString() }}<small v-if="metric.limit"> / {{ metric.limit }}</small></strong>
            <p>{{ metric.note }}</p>
          </article>
        </section>

        <div class="section-heading">
          <div><p>LIVE WORKFLOWS</p><h2>01–04 自动化运行</h2></div>
          <span>进度每 3 秒更新</span>
        </div>
        <section class="workflow-grid">
          <article v-for="flow in workflowCards" :key="flow.code" class="workflow-card" :class="{ active: flow.active }">
            <div class="workflow-top"><b>{{ flow.code }}</b><el-tag :type="statusType(flow.status)" size="small" effect="light" round>{{ statusLabel(flow.status) }}</el-tag></div>
            <h3>{{ flow.title }}</h3><p>{{ flow.subtitle }}</p>
            <div class="workflow-value"><strong>{{ flow.value }}</strong><span>{{ flow.label }}</span></div>
            <el-progress :percentage="Math.min(flow.progress || 0, 100)" :stroke-width="6" :show-text="false" />
            <small class="workflow-note" :title="flow.note">{{ flow.note }}</small>
          </article>
        </section>

        <section class="operations-grid">
          <article class="panel pipeline-panel">
            <div class="panel-heading"><div><p>TODAY PIPELINE</p><h2>今日营销链路</h2></div><el-icon><Connection /></el-icon></div>
            <div class="pipeline">
              <template v-for="(step, index) in pipeline" :key="step.label">
                <div class="pipeline-node"><strong>{{ step.value }}</strong><span>{{ step.label }}</span></div>
                <div v-if="index < pipeline.length - 1" class="pipeline-link"><i></i></div>
              </template>
            </div>
            <div class="pipeline-foot">
              <span><b>{{ screening.excluded || 0 }}</b> 明确排除</span>
              <span><b>{{ screening.pending || 0 }}</b> 等待补全</span>
              <span><b>{{ deliverySummary.opened || 0 }}</b> 已打开</span>
              <span><b>{{ deliverySummary.failed || 0 }}</b> 发送失败</span>
            </div>
          </article>

          <article class="panel action-panel">
            <div class="panel-heading"><div><p>ACTION CENTER</p><h2>需要业务员处理</h2></div><el-badge :value="actionableReplies" :hidden="!actionableReplies"><el-icon><Bell /></el-icon></el-badge></div>
            <div class="action-list">
              <button v-for="(item, index) in actionItems" :key="`${item.title}-${index}`" type="button" class="action-row" @click="openActionItem(item)">
                <span class="action-icon" :class="item.type"><el-icon><CircleCheck v-if="item.type === 'success'" /><WarningFilled v-else /></el-icon></span>
                <div><strong>{{ item.title }}</strong><small>{{ item.detail }}</small></div>
                <time>{{ formatTime(item.time, true) }}</time><span>→</span>
              </button>
            </div>
          </article>
        </section>

        <section class="lower-grid">
          <article class="panel activity-panel">
            <div class="panel-heading"><div><p>LIVE ACTIVITY</p><h2>实时处理流水</h2></div><span class="live-chip"><i></i>LIVE</span></div>
            <transition-group name="event" tag="div" class="event-list">
              <button v-for="event in groupedEvents" :key="event.id" class="event-row" type="button" @click="selectedEvent = event">
                <time>{{ formatTime(event.createdAt, true) }}</time><b>{{ event.workflow }}</b>
                <div><strong>{{ event.companyName || `${event.workflow} 工作流` }}</strong><small>{{ stageLabels[event.stage] || event.stage }}<template v-if="event.round"> · 第 {{ event.round }} 轮</template></small></div>
                <el-tag :type="statusType(event.status)" size="small" effect="light">{{ statusLabel(event.status) }}</el-tag><span>›</span>
              </button>
            </transition-group>
            <el-empty v-if="!groupedEvents.length" description="暂无实时处理记录" :image-size="56" />
          </article>

          <article class="panel inventory-panel">
            <div class="panel-heading"><div><p>CAPACITY</p><h2>今日额度与库存</h2></div><el-icon><Timer /></el-icon></div>
            <div class="quota-row"><div><span>自动补全</span><strong>{{ completion.completionUsedToday || 0 }} / {{ completion.dailyLimit || '—' }}</strong></div><el-progress type="circle" :width="72" :stroke-width="7" :percentage="completion.dailyLimit ? Math.round((completion.completionUsedToday || 0) / completion.dailyLimit * 100) : 0" /></div>
            <div class="inventory-grid">
              <div><span>待补全</span><strong>{{ completion.backlog?.waiting ?? completion.items?.filter(item => item.status === 'waiting').length ?? 0 }}</strong></div>
              <div><span>正在补全</span><strong>{{ completion.backlog?.processing ?? completion.items?.filter(item => item.status === 'processing').length ?? 0 }}</strong></div>
              <div><span>邮件待发</span><strong>{{ queueSummary.queued || 0 }}</strong></div>
              <div><span>三轮未找到</span><strong>{{ completion.backlog?.notFound ?? completion.items?.filter(item => item.status === 'not_found').length ?? 0 }}</strong></div>
            </div>
            <div class="capabilities"><span v-for="chip in capabilityChips" :key="chip[0]" :class="{ ready: chip[1] }"><i></i>{{ chip[0] }}</span></div>
          </article>
        </section>
        </template>

        <CustomersView v-else-if="activeView === 'customers'" @open-review="openReviewFromCustomer" />

        <AiLeadsView v-else-if="activeView === 'ai-leads'" @refresh="refreshAll" />

        <section v-else-if="activeView === 'enrichment-preview'" class="legacy-workspace">
          <iframe src="/enrichment-preview.html" title="补全客户数据 · KULON"></iframe>
        </section>

        <ReviewView v-else-if="activeView === 'review'" :customer-id="reviewCustomerId" :health="health" @choose-customer="selectView('customers')" @refresh="refreshAll" />

        <ReviewQueueView v-else-if="activeView === 'review-queue'" @refresh="refreshAll" />

        <QueueView v-else-if="activeView === 'queue'" :health="health" @refresh="refreshAll" />

        <DeliveryView v-else-if="activeView === 'delivery'" />

        <InboxView v-else-if="activeView === 'inbox'" :focus-message-id="focusedInboxMessageId" @focus-consumed="focusedInboxMessageId = ''" />

        <TestEmailView v-else-if="activeView === 'test-email'" />

        <SurveyView v-else-if="activeView === 'survey'" />

        <DevelopableView v-else-if="activeView === 'developable'" />

        <AutomationSettings v-else-if="activeView === 'integrations'" :health="health" @refresh="refreshAll" />

        <el-empty v-else description="页面不存在" />
      </div>
    </main>

    <el-drawer v-model="selectedEvent" :title="selectedEvent?.companyName || '处理详情'" size="460px">
      <template v-if="selectedEvent">
        <div class="drawer-status"><el-tag :type="statusType(selectedEvent.status)">{{ statusLabel(selectedEvent.status) }}</el-tag><span>{{ formatTime(selectedEvent.createdAt) }}</span></div>
        <dl class="event-detail">
          <dt>工作流</dt><dd>{{ selectedEvent.workflow }}</dd>
          <dt>处理阶段</dt><dd>{{ stageLabels[selectedEvent.stage] || selectedEvent.stage }}</dd>
          <dt>客户编号</dt><dd>{{ selectedEvent.customerId || '—' }}</dd>
          <dt>补全轮次</dt><dd>{{ selectedEvent.round || '—' }}</dd>
        </dl>
        <div class="drawer-message"><span>处理说明</span><p>{{ selectedEvent.message || '暂无补充说明' }}</p></div>
        <button class="drawer-link" type="button" @click="selectedEvent = null; selectView('integrations')">查看自动化设置 →</button>
      </template>
    </el-drawer>
  </div>
</template>
