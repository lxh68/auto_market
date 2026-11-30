<script setup>
import { computed, onBeforeUnmount, onMounted, ref } from 'vue';
import { Connection, DataLine, Refresh, TrendCharts, WarningFilled } from '@element-plus/icons-vue';
import MetricTile from './components/MetricTile.vue';
import RunProgressCard from './components/RunProgressCard.vue';
import EventStream from './components/EventStream.vue';

const status = ref(null);
const live = ref({ runs: {}, events: [], funnel: {}, inventory: {}, rounds: [], verification: {}, alerts: [] });
const loading = ref(true);
const refreshing = ref(false);
const lastError = ref('');
const eventWorkflow = ref('all');
let liveTimer;
let statusTimer;
const controlConsoleUrl = `${window.location.protocol}//${window.location.hostname}:8787/`;

const stageLabels = {
  starting: '任务启动', fumeng_read: '读取孚盟客户', eligibility_check: '客户资格检查',
  feishu_record: '创建飞书记录', apollo_enrichment: 'Apollo 公司与联系人补全',
  fumeng_verification: '孚盟回填核验', website_research: '官网证据采集',
  ai_analysis: 'AI 客户判断', feishu_verification: '飞书更新与读回核验',
  email_generation: '邮件生成与质检', queue_verification: '发送队列核验',
  result: '本条处理完成', finished: '本次运行结束', completed: '运行完成',
  paused: '运行暂停', failed: '运行失败', interrupted: '异常中断',
};

const services = computed(() => Object.entries(status.value?.services || {}).map(([key, item]) => ({
  key,
  name: { marketing: '营销后端', n8n: 'n8n 调度', gateway: 'Webhook 网关', tunnel: 'Cloudflare 隧道', public: '公网回调' }[key] || key,
  ...item,
})));
const activeRuns = computed(() => Object.values(live.value.runs || {}).filter((run) => run?.status === 'running').length);
const alertCount = computed(() => live.value.alerts?.length || 0);
const overall = computed(() => {
  if (lastError.value || services.value.some((item) => item.state === 'off') || live.value.alerts?.some((item) => item.level === 'error')) {
    return { label: '需要处理', tone: 'danger', detail: '存在服务异常或任务中断' };
  }
  if (live.value.alerts?.length || services.value.some((item) => item.state === 'warn')) {
    return { label: '部分异常', tone: 'warning', detail: '营销继续运行，请查看异常信息' };
  }
  if (activeRuns.value) return { label: '正在运行', tone: 'success', detail: `${activeRuns.value} 个营销任务正在处理` };
  return { label: '正常待命', tone: 'info', detail: '服务在线，等待下一次调度' };
});
const switches = computed(() => status.value?.switches || {});
const limits = computed(() => status.value?.limits || {});
const funnel = computed(() => live.value.funnel || {});
const funnelItems = computed(() => [
  { label: '完成背调', value: funnel.value.researched || 0 },
  { label: '找到联系人公司', value: funnel.value.contact_companies || 0, compare: 'previous' },
  { label: 'AI 判断通过', value: funnel.value.qualified || 0, compare: 'previous' },
  { label: '入队公司', value: funnel.value.queued_companies || 0, compare: 'previous' },
  { label: '安排邮件', value: funnel.value.queued_emails || 0, perCompany: true },
  { label: '已发送', value: funnel.value.sent || 0, compare: 'previous' },
]);
const funnelRate = (item, index) => {
  const previous = Number(funnelItems.value[index - 1]?.value || 0);
  if (item.perCompany) {
    const companies = Number(funnel.value.queued_companies || 0);
    return companies ? `${(Number(item.value || 0) / companies).toFixed(1)} 封/家` : '0 封/家';
  }
  return item.compare ? `${previous ? Math.round(Number(item.value || 0) / previous * 100) : 0}%` : '';
};
const roundRows = computed(() => [1, 2, 3].map((round) => {
  const rows = (live.value.rounds || []).filter((item) => Number(item.round) === round);
  const count = (statusName) => rows.filter((item) => statusName.includes(item.status)).reduce((sum, item) => sum + Number(item.count), 0);
  return { round, total: rows.reduce((sum, item) => sum + Number(item.count), 0),
    success: count(['queued', 'completed']), waiting: count(['waiting', 'processing']),
    excluded: count(['excluded']), notFound: count(['not_found']) };
}));

async function request(path) {
  const response = await fetch(path, { cache: 'no-store' });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.json();
}

async function loadLive() {
  try {
    live.value = await request('/api/live');
    lastError.value = '';
  } catch (error) { lastError.value = `实时进度读取失败：${error.message}`; }
}

async function loadStatus() {
  try {
    status.value = await request('/api/status');
    lastError.value = '';
  } catch (error) { lastError.value = `系统状态读取失败：${error.message}`; }
}

async function refreshAll() {
  refreshing.value = true;
  await Promise.allSettled([loadStatus(), loadLive()]);
  refreshing.value = false;
}

const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
const switchText = (key) => switches.value[key] === true ? '开启' : switches.value[key] === false ? '关闭' : '未知';
const switchType = (key) => switches.value[key] === true ? 'success' : switches.value[key] === false ? 'info' : 'warning';

onMounted(async () => {
  await refreshAll();
  loading.value = false;
  liveTimer = window.setInterval(loadLive, 3000);
  statusTimer = window.setInterval(loadStatus, 30000);
});
onBeforeUnmount(() => { window.clearInterval(liveTimer); window.clearInterval(statusTimer); });
</script>

<template>
  <div class="dashboard-shell" v-loading.fullscreen.lock="loading" element-loading-text="正在读取营销运行状态">
    <header class="dashboard-header">
      <div class="brand-block">
        <span class="brand-mark">K</span>
        <div><p>KULON AUTOMATION</p><h1>营销运行驾驶舱</h1></div>
      </div>
      <div class="header-actions">
        <div class="updated-time"><span>实时数据</span><strong>{{ formatTime(live.updated_at) }}</strong></div>
        <el-button :icon="Refresh" :loading="refreshing" @click="refreshAll">立即刷新</el-button>
        <el-button type="primary" tag="a" :href="controlConsoleUrl" target="_blank">营销控制台</el-button>
      </div>
    </header>

    <el-alert v-if="lastError" :title="lastError" type="error" :closable="false" show-icon class="top-alert" />

    <section class="hero-status" :class="`status-${overall.tone}`">
      <div class="status-orb"><span></span></div>
      <div class="hero-copy"><p>当前运行状态</p><h2>{{ overall.label }}</h2><span>{{ overall.detail }}</span></div>
      <div class="hero-switches">
        <el-tag v-for="(label, key) in { marketing: '营销', apollo: 'Apollo', sending: '发信', imap: '邮箱', mimo: 'MiMo' }"
          :key="key" :type="switchType(key)" effect="dark" round>{{ label }} {{ switchText(key) }}</el-tag>
      </div>
      <div class="hero-facts">
        <div><strong>{{ activeRuns }}</strong><span>运行中任务</span></div>
        <div><strong>{{ alertCount }}</strong><span>待关注事项</span></div>
        <div><strong>{{ limits.completion_used ?? 0 }}/{{ limits.completion ?? '—' }}</strong><span>今日补全</span></div>
      </div>
    </section>

    <section class="metrics-grid">
      <MetricTile label="新客户背调" :value="limits.candidates == null ? '—' : (funnel.researched || 0)" :suffix="limits.candidates ? ` / ${limits.candidates}` : ''" note="今日完成背调公司" tone="green" />
      <MetricTile label="补全处理" :value="limits.completion_used ?? '—'" :suffix="limits.completion ? ` / ${limits.completion}` : ''" :note="`待处理库存 ${live.inventory?.completion_waiting || 0}`" tone="blue" />
      <MetricTile label="今日入队公司" :value="funnel.queued_companies || 0" :note="`已安排 ${funnel.queued_emails || 0} 封邮件`" tone="violet" />
      <MetricTile label="今日已发送" :value="limits.sent_today ?? funnel.sent ?? 0" :suffix="limits.emails ? ` / ${limits.emails}` : ''" :note="`待发 ${live.inventory?.email_waiting || 0} 封`" tone="orange" />
    </section>

    <section class="section-block">
      <div class="section-title"><div><p>LIVE EXECUTION</p><h2>01 / 04 实时处理进度</h2></div><span>业务进度每 3 秒刷新</span></div>
      <div class="run-grid">
        <RunProgressCard workflow="01" title="新客户背调与营销排队" subtitle="从孚盟候选到邮件排期的完整处理链路"
          :run="live.runs?.['01']" :stage-labels="stageLabels" color="#16a071" />
        <RunProgressCard workflow="04" title="历史待补全客户" subtitle="按轮次复用资料、补抓联系人并验证回填"
          :run="live.runs?.['04']" :stage-labels="stageLabels" color="#3c78d8" />
      </div>
    </section>

    <section class="two-column-grid">
      <el-card class="panel-card funnel-card" shadow="never">
        <template #header><div class="card-heading"><div><p>TODAY FUNNEL</p><h2>今日营销漏斗</h2></div><el-icon><TrendCharts /></el-icon></div></template>
        <div class="funnel-track">
          <template v-for="(item, index) in funnelItems" :key="item.label">
            <div class="funnel-node"><strong>{{ item.value }}</strong><span>{{ item.label }}</span><small v-if="index">{{ funnelRate(item, index) }}</small></div>
            <div v-if="index < funnelItems.length - 1" class="funnel-arrow">→</div>
          </template>
        </div>
        <div class="outcome-strip">
          <span><i class="success"></i>通过 {{ funnel.qualified || 0 }}</span>
          <span><i class="warning"></i>待补全 {{ funnel.pending || 0 }}</span>
          <span><i class="muted"></i>排除 {{ funnel.excluded || 0 }}</span>
        </div>
      </el-card>

      <el-card class="panel-card inventory-card" shadow="never">
        <template #header><div class="card-heading"><div><p>QUEUE INVENTORY</p><h2>队列与库存</h2></div><el-icon><DataLine /></el-icon></div></template>
        <div class="inventory-grid">
          <div><span>待补全库存</span><strong>{{ live.inventory?.completion_waiting || 0 }}</strong></div>
          <div><span>正在补全</span><strong>{{ live.inventory?.completion_processing || 0 }}</strong></div>
          <div><span>已入发送队列</span><strong>{{ live.inventory?.completion_queued || 0 }}</strong></div>
          <div><span>三轮未找到</span><strong>{{ live.inventory?.completion_not_found || 0 }}</strong></div>
          <div><span>人工暂停</span><strong>{{ live.inventory?.completion_paused || 0 }}</strong></div>
          <div><span>邮件待发送</span><strong>{{ live.inventory?.email_waiting || 0 }}</strong></div>
          <div><span>时区等待</span><strong>{{ live.inventory?.timezone_waiting || 0 }}</strong></div>
          <div><span>发送失败</span><strong :class="{ danger: live.inventory?.email_failed }">{{ live.inventory?.email_failed || 0 }}</strong></div>
        </div>
      </el-card>
    </section>

    <section class="two-column-grid details-grid">
      <el-card class="panel-card" shadow="never">
        <template #header><div class="card-heading"><div><p>COMPLETION ROUNDS</p><h2>补全轮次与结果</h2></div></div></template>
        <el-table :data="roundRows" size="small" class="round-table">
          <el-table-column prop="round" label="轮次"><template #default="scope">第 {{ scope.row.round }} 轮</template></el-table-column>
          <el-table-column prop="total" label="处理" />
          <el-table-column prop="success" label="成功" />
          <el-table-column prop="waiting" label="等待" />
          <el-table-column prop="excluded" label="排除" />
          <el-table-column prop="notFound" label="未找到" />
        </el-table>
        <div class="verification-grid">
          <div><span>复用 Apollo</span><strong>{{ live.verification?.reused_apollo || 0 }}</strong></div>
          <div><span>孚盟回填核验</span><strong>{{ live.verification?.writeback_verified || 0 }}</strong></div>
          <div><span>飞书读回核验</span><strong>{{ live.verification?.feishu_verified || 0 }}</strong></div>
          <div><span>新增字段</span><strong>{{ live.verification?.changed_fields || 0 }}</strong></div>
          <div><span>官网证据页</span><strong>{{ live.verification?.evidence_pages || 0 }}</strong></div>
          <div><span>补全排期邮件</span><strong>{{ live.verification?.queued_emails || 0 }}</strong></div>
        </div>
      </el-card>

      <el-card class="panel-card alerts-card" shadow="never">
        <template #header><div class="card-heading"><div><p>ATTENTION</p><h2>异常与阻塞</h2></div><el-badge :value="alertCount" :hidden="!alertCount"><el-icon><WarningFilled /></el-icon></el-badge></div></template>
        <el-empty v-if="!live.alerts?.length" description="当前没有需要处理的异常" :image-size="54" />
        <div v-for="(alert, index) in live.alerts" :key="index" class="alert-row" :class="alert.level">
          <span class="alert-dot"></span><div><strong>{{ alert.title }}</strong><p>{{ alert.detail }}</p></div><el-tag size="small" :type="alert.level === 'error' ? 'danger' : 'warning'">{{ alert.workflow || '系统' }}</el-tag>
        </div>
      </el-card>
    </section>

    <section class="section-block">
      <div class="section-title event-heading"><div><p>ACTIVITY STREAM</p><h2>最近处理流水</h2></div><el-select v-model="eventWorkflow" style="width: 150px"><el-option label="全部流程" value="all" /><el-option label="01 新客户背调" value="01" /><el-option label="04 自动补全" value="04" /></el-select></div>
      <el-card class="event-card" shadow="never"><EventStream :events="live.events" :workflow="eventWorkflow" :stage-labels="stageLabels" /></el-card>
    </section>

    <section class="section-block service-section">
      <div class="section-title"><div><p>INFRASTRUCTURE</p><h2>调度与连接状态</h2></div><span>每 30 秒检查一次</span></div>
      <div class="service-grid">
        <div v-for="service in services" :key="service.key" class="service-card" :class="service.state">
          <el-icon><Connection /></el-icon><div><strong>{{ service.name }}</strong><span>{{ service.detail }}</span></div><i></i>
        </div>
      </div>
      <div class="workflow-strip">
        <span v-for="item in status?.workflows?.items || []" :key="item.name"><i :class="{ active: item.active }"></i>{{ item.name }}</span>
      </div>
    </section>

    <footer>只读监控 · 业务进度来自本地持久化运行记录 · n8n 触发完成不代表后端处理完成</footer>
  </div>
</template>
