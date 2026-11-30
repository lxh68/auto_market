<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { ArrowDown, Clock, DataAnalysis, Document, Refresh, Search, WarningFilled } from '@element-plus/icons-vue';
import { readStoredFilters, storeFilters } from '../persisted-filters.js';

const delivery = ref({ summary: {}, items: [], period: {}, sentSummary: {}, screening: {}, secondTouch: {} });
const loading = ref(false);
const error = ref('');
const allExpanded = ref(false);
const selectedEmail = ref(null);
const filters = reactive(readStoredFilters('kulon-console:delivery-filters', { period: 'today', campaign: 'all', status: 'all', sort: 'sent_desc', query: '' }));
let timer;

async function request(path) {
  const response = await fetch(path, { cache: 'no-store' });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401) {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body;
}

async function loadDelivery() {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  try {
    const query = new URLSearchParams({ limit: '500', period: filters.period, campaign: filters.campaign, sort: filters.sort });
    if (filters.status !== 'all') query.set('status', filters.status);
    delivery.value = await request(`/api/delivery?${query}`);
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    loading.value = false;
  }
}

const summary = computed(() => delivery.value.summary || {});
const sentSummary = computed(() => delivery.value.sentSummary || {});
const secondTouch = computed(() => delivery.value.secondTouch || {});
const screening = computed(() => delivery.value.screening?.today || {});
const webhookState = computed(() => {
  if (delivery.value.webhookConfigured && delivery.value.publicUrlConfigured && Number(summary.value.eventTotal || 0) > 0) return { label: '状态回传正常', type: 'success' };
  if (delivery.value.webhookConfigured && delivery.value.publicUrlConfigured) return { label: '等待首个事件', type: 'warning' };
  if (delivery.value.webhookConfigured) return { label: '等待公网地址', type: 'warning' };
  return { label: 'Webhook 待配置', type: 'info' };
});

const statusTypes = {
  accepted: 'info', sent: 'info', deferred: 'warning', soft_bounce: 'warning', delivered: 'success',
  opened: 'success', clicked: 'success', error: 'danger', invalid_email: 'danger', hard_bounce: 'danger',
  blocked: 'danger', spam: 'danger', unsubscribed: 'danger',
};
const statusLabels = {
  accepted: 'Brevo 已接收', sent: '已发送', deferred: '延迟投递', soft_bounce: '软退信', delivered: '已送达',
  opened: '已打开', clicked: '已点击', error: '发送错误', invalid_email: '无效邮箱', hard_bounce: '硬退信',
  blocked: '被拦截', spam: '垃圾邮件投诉', unsubscribed: '已退订',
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
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false,
  }).format(date);
}

function slotTimestamp(item) {
  const value = new Date(item.sentAt || item.firstEventAt || item.lastEventAt).getTime();
  return Number.isNaN(value) ? 0 : Math.floor(value / 900_000) * 900_000;
}

function slotLabel(timestamp) {
  if (!timestamp) return '时间未记录';
  const start = new Date(timestamp);
  const end = new Date(timestamp + 900_000);
  const date = new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit' }).format(start);
  const clock = (value) => new Intl.DateTimeFormat('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false }).format(value);
  return `${date} ${clock(start)}–${clock(end)}`;
}

const filteredItems = computed(() => {
  const query = filters.query.trim().toLowerCase();
  if (!query) return delivery.value.items || [];
  return (delivery.value.items || []).filter((item) => [item.companyName, item.contactName, item.email, item.subject, item.country]
    .filter(Boolean).join(' ').toLowerCase().includes(query));
});

const groups = computed(() => {
  if (['opens_desc', 'clicks_desc'].includes(filters.sort)) {
    return [{ key: filters.sort, label: filters.sort === 'opens_desc' ? '联系人打开次数排行' : '联系人点击次数排行', items: filteredItems.value }];
  }
  const map = new Map();
  filteredItems.value.forEach((item) => {
    const key = slotTimestamp(item);
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(item);
  });
  return [...map.entries()].sort((left, right) => right[0] - left[0])
    .map(([key, items]) => ({ key, label: slotLabel(key), items }));
});

function actualWindow(items) {
  const values = items.map((item) => new Date(item.sentAt || item.firstEventAt || item.lastEventAt).getTime()).filter(Number.isFinite);
  if (!values.length) return '—';
  return `${formatTime(Math.min(...values))}–${formatTime(Math.max(...values)).split(' ').at(-1)}`;
}

function openEmail(item) {
  selectedEmail.value = item;
}

watch(filters, (value) => storeFilters('kulon-console:delivery-filters', value), { deep: true });
watch(() => [filters.period, filters.campaign, filters.status, filters.sort], () => {
  allExpanded.value = false;
  loadDelivery();
});
onMounted(() => {
  loadDelivery();
  timer = window.setInterval(loadDelivery, 30_000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="delivery-page">
    <div class="delivery-heading">
      <div><p>BREVO REALTIME EVENTS</p><h1>邮件状态</h1><span>集中查看发送、送达、打开、点击、退信与停止状态。</span></div>
      <div class="heading-actions"><el-tag :type="webhookState.type" effect="light" round>{{ webhookState.label }}</el-tag><span class="auto-sync"><i></i>30 秒自动更新</span><el-button :icon="Refresh" :loading="loading" @click="loadDelivery">刷新状态</el-button></div>
    </div>

    <el-alert v-if="error" :title="`邮件状态读取失败：${error}`" type="error" :closable="false" show-icon class="delivery-alert" />

    <section class="delivery-metrics">
      <article><span>所选范围已发送</span><strong>{{ Number(sentSummary.emails ?? summary.total ?? 0).toLocaleString() }}</strong><small>{{ Number(sentSummary.companies || 0) }} 家公司</small></article>
      <article><span>状态追踪</span><strong>{{ Number(summary.total || 0).toLocaleString() }}</strong><small>{{ Number(summary.eventTotal || 0).toLocaleString() }} 条 Brevo 事件</small></article>
      <article class="green"><span>已送达</span><strong>{{ Number(summary.delivered || 0).toLocaleString() }}</strong><small>含后续打开与点击</small></article>
      <article class="blue"><span>已打开</span><strong>{{ Number(summary.opened || 0).toLocaleString() }}</strong><small>点击 {{ summary.clicked || 0 }} 封</small></article>
      <article class="red"><span>异常 / 停止</span><strong>{{ Number(summary.failed || 0).toLocaleString() }}</strong><small>停止后续营销 {{ summary.stopped || 0 }} 封</small></article>
    </section>

    <section class="period-card">
      <div><p>{{ delivery.period?.label || '所选时间' }}</p><strong>{{ filters.campaign === 'second_touch_v1' ? '第二轮营销' : filters.campaign === 'initial_outreach_v1' ? '首封营销' : '全部营销轮次' }}</strong></div>
      <span><b>{{ sentSummary.emails || 0 }}</b> 封邮件</span><span><b>{{ sentSummary.companies || 0 }}</b> 家公司</span><span class="period-window"><b>{{ formatTime(sentSummary.firstSentAt) }}</b> 至 {{ formatTime(sentSummary.lastSentAt) }}</span>
    </section>

    <section class="second-touch-card">
      <div class="second-title"><p>SECOND TOUCH</p><h2>第二轮营销</h2><el-tag :type="secondTouch.enabled ? 'success' : 'info'" size="small">{{ secondTouch.enabled ? '试运行已开启' : '未开启' }}</el-tag></div>
      <div><span>符合条件</span><strong>{{ secondTouch.eligible || 0 }}</strong></div><div><span>已排队</span><strong>{{ secondTouch.queued || 0 }}</strong></div><div><span>已发送</span><strong>{{ secondTouch.sent || 0 }}</strong></div><div><span>试运行剩余</span><strong>{{ secondTouch.remainingPilot || 0 }}</strong></div>
    </section>

    <section class="screening-strip">
      <span><b>{{ screening.researched || 0 }}</b>背调公司</span><i>→</i><span><b>{{ screening.qualified || 0 }}</b>精准客户</span><i>→</i><span><b>{{ screening.contactsFound || 0 }}</b>找到联系人</span><i>→</i><span><b>{{ screening.queuedCompanies || 0 }}</b>入队公司</span><i>→</i><span><b>{{ screening.queuedEmails || 0 }}</b>排期邮件</span><em>排除 {{ screening.excluded || 0 }} · 待补全 {{ screening.pending || 0 }}</em>
    </section>

    <section class="delivery-board">
      <div class="board-heading"><div><p>{{ ['opens_desc','clicks_desc'].includes(filters.sort) ? 'ENGAGEMENT RANKING' : 'DELIVERY SLOTS' }}</p><h2>{{ filters.sort === 'opens_desc' ? '打开次数从高到低' : filters.sort === 'clicks_desc' ? '点击次数从高到低' : '每 15 分钟一组' }}</h2></div><el-button :icon="ArrowDown" :disabled="!groups.length" @click="allExpanded = !allExpanded">{{ allExpanded ? '收起全部' : '展开全部' }}</el-button></div>
      <div class="delivery-filters">
        <el-input v-model="filters.query" :prefix-icon="Search" clearable placeholder="搜索公司、联系人、邮箱或主题" />
        <el-select v-model="filters.campaign"><el-option label="全部营销轮次" value="all" /><el-option label="首封营销" value="initial_outreach_v1" /><el-option label="第二轮营销" value="second_touch_v1" /></el-select>
        <el-select v-model="filters.period"><el-option label="今天" value="today" /><el-option label="昨天" value="yesterday" /><el-option label="最近 24 小时" value="last24h" /><el-option label="最近 7 天" value="last7d" /><el-option label="全部" value="all" /></el-select>
        <el-select v-model="filters.status"><el-option label="全部状态" value="all" /><el-option v-for="(label, value) in statusLabels" :key="value" :label="label" :value="value" /></el-select>
        <el-select v-model="filters.sort"><el-option label="最近发送" value="sent_desc" /><el-option label="打开次数排行" value="opens_desc" /><el-option label="点击次数排行" value="clicks_desc" /></el-select>
      </div>

      <div v-loading="loading && !delivery.items?.length" class="slot-list" element-loading-text="正在读取 Brevo 状态">
        <details v-for="(group, groupIndex) in groups" :key="group.key" class="delivery-slot" :open="allExpanded || groupIndex === 0">
          <summary><div><strong>{{ group.label }}</strong><small>{{ group.items.length }} 封 · {{ new Set(group.items.map(item => item.customerId || item.companyName || item.email)).size }} 家公司</small></div><time>{{ ['opens_desc','clicks_desc'].includes(filters.sort) ? `最高 ${filters.sort === 'opens_desc' ? group.items[0]?.openCount || 0 : group.items[0]?.clickCount || 0} 次` : actualWindow(group.items) }}</time><span>⌄</span></summary>
          <div class="delivery-records">
            <details v-for="(item, itemIndex) in group.items" :key="item.messageKey || item.messageId" class="delivery-record">
              <summary>
                <div class="identity"><strong><template v-if="['opens_desc','clicks_desc'].includes(filters.sort)">#{{ itemIndex + 1 }} · </template>{{ text(item.companyName, item.customerId ? `客户 ${item.customerId}` : '未知公司') }}</strong><small><span class="source-chip" :class="item.customerSource === 'ai_acquisition' ? 'ai' : 'fumeng'">{{ item.customerSource === 'ai_acquisition' ? 'ai获客' : '孚盟' }}</span>{{ item.campaign === 'second_touch_v1' ? '第二轮' : '首封' }} · {{ text(item.contactName, '未命名联系人') }} · {{ text(item.email, '未知邮箱') }}</small><small>主题：{{ text(item.subject, '未填写') }}</small></div>
                <el-tag :type="statusTypes[item.status] || 'info'" effect="light" round>{{ item.statusLabel || statusLabels[item.status] || item.status }}</el-tag>
                <div class="time-cell"><strong>实际 {{ formatTime(item.sentAt || item.firstEventAt) }}</strong><small>计划 {{ formatTime(item.scheduledAt) }} · {{ text(item.timeZone, 'UTC') }}</small></div>
                <div class="interaction"><strong>打开 {{ item.openCount || 0 }} 次</strong><small>点击 {{ item.clickCount || 0 }} 次 · {{ item.events?.length || 0 }} 条事件</small></div>
              </summary>
              <div class="event-timeline">
                <p v-if="item.stopped" class="stop-notice"><el-icon><WarningFilled /></el-icon>已触发停止条件，不应继续向该邮箱发送。</p>
                <div class="email-action"><el-button :icon="Document" :disabled="!item.emailPreviewAvailable" @click="openEmail(item)">查看完整邮件</el-button><span>{{ item.emailPreviewAvailable ? '显示实际发送版本' : '早期记录没有正文' }}</span></div>
                <div v-for="event in item.events || []" :key="event.id" class="event-row"><i :class="event.tone || 'info'"></i><div><strong>{{ event.label || event.event }}</strong><small>{{ event.reason || (event.link ? `点击：${event.link}` : 'Brevo 事件') }}</small></div><time>{{ formatTime(event.occurredAt) }}</time></div>
              </div>
            </details>
          </div>
        </details>
        <el-empty v-if="!loading && !groups.length" description="当前范围没有邮件状态记录" :image-size="68" />
      </div>
    </section>

    <el-drawer v-model="selectedEmail" :title="selectedEmail?.subject || '邮件详情'" size="680px">
      <template v-if="selectedEmail"><div class="email-drawer-meta"><el-tag :type="statusTypes[selectedEmail.status] || 'info'">{{ selectedEmail.statusLabel || selectedEmail.status }}</el-tag><span>{{ selectedEmail.companyName }} · {{ selectedEmail.email }}</span></div><iframe v-if="selectedEmail.emailPreviewAvailable && selectedEmail.jobId" :src="`/api/marketing/jobs/${encodeURIComponent(selectedEmail.jobId)}/email-preview/document`" title="实际发送邮件预览"></iframe><el-empty v-else description="这条早期记录没有保存邮件正文" /></template>
    </el-drawer>
  </div>
</template>

<style scoped>
.delivery-page { width:calc(100% - 32px); min-height:calc(100vh - 66px); margin:0 auto; padding:27px 0 54px; }.delivery-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:20px; margin-bottom:18px; }.delivery-heading p,.board-heading p,.second-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }.delivery-heading h1 { margin:0 0 5px; font-size:25px; }.delivery-heading span { color:#71837b; font-size:16px; }.heading-actions { display:flex; align-items:center; gap:9px; }.auto-sync { display:flex; align-items:center; gap:6px; }.auto-sync i { width:7px; height:7px; background:#25a574; border-radius:50%; box-shadow:0 0 0 5px #25a57418; }.delivery-alert { margin-bottom:14px; }
.delivery-metrics { display:grid; grid-template-columns:repeat(5,1fr); gap:12px; }.delivery-metrics article { --tone:#4b806d; min-height:108px; padding:16px 18px; background:#fff; border:1px solid #dce7e1; border-top:3px solid var(--tone); border-radius:14px; }.delivery-metrics span,.delivery-metrics strong,.delivery-metrics small { display:block; }.delivery-metrics span { color:#71837b; font-size:16px; }.delivery-metrics strong { margin:9px 0 5px; font-size:25px; }.delivery-metrics small { color:#87978f; font-size:16px; }.delivery-metrics .green{--tone:#23926b}.delivery-metrics .blue{--tone:#4b80cc}.delivery-metrics .red{--tone:#ca5f55}
.period-card { display:grid; grid-template-columns:minmax(230px,1fr) 120px 120px minmax(240px,1fr); align-items:center; gap:20px; margin-top:13px; padding:14px 18px; color:#e6f0ec; background:linear-gradient(110deg,#113f32,#17634c); border-radius:13px; }.period-card p { margin:0 0 4px; color:#9fc0b3; font-size:16px; }.period-card>div>strong { font-size:16px; }.period-card>span { font-size:16px; }.period-card b { display:block; margin-bottom:3px; color:#fff; font-size:17px; }.period-window b { font-size:16px; }
.second-touch-card { display:grid; grid-template-columns:minmax(240px,1.5fr) repeat(4,1fr); gap:1px; margin-top:13px; padding:1px; background:#dce7e1; border-radius:13px; overflow:hidden; }.second-touch-card>div { padding:14px 17px; background:#fff; }.second-title { display:flex; align-items:center; gap:9px; }.second-title>div{}.second-title h2 { margin:0; font-size:16px; }.second-title p { margin-right:auto; }.second-touch-card>div:not(.second-title) span,.second-touch-card>div:not(.second-title) strong { display:block; }.second-touch-card>div:not(.second-title) span { color:#778a81; font-size:16px; }.second-touch-card>div:not(.second-title) strong { margin-top:5px; font-size:19px; }
.screening-strip { display:flex; align-items:center; gap:11px; margin-top:13px; padding:12px 17px; background:#fff; border:1px solid #dce7e1; border-radius:11px; }.screening-strip span { color:#75877e; font-size:16px; }.screening-strip b { margin-right:4px; color:#1b4a3b; font-size:16px; }.screening-strip i { color:#a1b1aa; font-style:normal; }.screening-strip em { margin-left:auto; color:#9a7342; font-size:16px; font-style:normal; }
.delivery-board { margin-top:14px; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.board-heading { display:flex; align-items:center; justify-content:space-between; padding:18px 20px 14px; border-bottom:1px solid #edf2ef; }.board-heading h2 { margin:0; font-size:17px; }.delivery-filters { display:grid; grid-template-columns:minmax(260px,1.5fr) repeat(4,minmax(125px,.7fr)); gap:9px; padding:13px 19px; background:#f7faf8; border-bottom:1px solid #e5ece8; }.slot-list { min-height:320px; }.delivery-slot { border-bottom:1px solid #e7eeea; }.delivery-slot:last-child { border-bottom:0; }.delivery-slot>summary { min-height:62px; display:grid; grid-template-columns:1fr auto 18px; align-items:center; gap:18px; padding:11px 19px; list-style:none; cursor:pointer; }.delivery-slot>summary::-webkit-details-marker,.delivery-record>summary::-webkit-details-marker { display:none; }.delivery-slot>summary:hover { background:#f8fbf9; }.delivery-slot>summary strong,.delivery-slot>summary small { display:block; }.delivery-slot>summary strong { font-size:16px; }.delivery-slot>summary small,.delivery-slot>summary time { margin-top:4px; color:#7c8e85; font-size:16px; }.delivery-slot[open]>summary>span { transform:rotate(180deg); }.delivery-records { border-top:1px solid #e7eeea; background:#f8faf9; }
.delivery-record { margin:9px 13px; background:#fff; border:1px solid #e0e9e4; border-radius:10px; }.delivery-record>summary { min-height:74px; display:grid; grid-template-columns:minmax(270px,1.3fr) 105px minmax(190px,.8fr) 140px; align-items:center; gap:14px; padding:12px 14px; list-style:none; cursor:pointer; }.delivery-record>summary:hover { background:#fbfdfc; }.identity,.time-cell,.interaction { min-width:0; }.identity strong,.identity small,.time-cell strong,.time-cell small,.interaction strong,.interaction small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.identity strong,.time-cell strong,.interaction strong { color:#284a3e; font-size:16px; }.identity small,.time-cell small,.interaction small { margin-top:4px; color:#809188; font-size:16px; }.event-timeline { padding:0 14px 13px; border-top:1px solid #edf2ef; }.email-action { display:flex; align-items:center; gap:10px; padding:11px 0; }.email-action span { color:#809188; font-size:16px; }.event-row { display:grid; grid-template-columns:8px 1fr auto; align-items:center; gap:9px; padding:9px 3px; border-top:1px solid #edf2ef; }.event-row>i { width:7px; height:7px; background:#81938a; border-radius:50%; }.event-row>i.success { background:#21a170; }.event-row>i.warning { background:#d99a3e; }.event-row>i.danger { background:#d05f56; }.event-row strong,.event-row small { display:block; }.event-row strong { font-size:16px; }.event-row small,.event-row time { margin-top:3px; color:#82938b; font-size:16px; }.stop-notice { display:flex; align-items:center; gap:7px; padding:10px; color:#a04943; background:#fff0ef; border-radius:7px; font-size:16px; }.email-drawer-meta { display:flex; align-items:center; gap:10px; margin-bottom:13px; color:#6f8179; font-size:16px; }.el-drawer iframe { width:100%; height:calc(100vh - 140px); border:1px solid #dfe8e3; border-radius:9px; }
@media (max-width:1280px) { .delivery-page { width:calc(100% - 36px); }.delivery-metrics { grid-template-columns:repeat(3,1fr); }.delivery-filters { grid-template-columns:minmax(260px,1.5fr) repeat(2,1fr); }.delivery-record>summary { grid-template-columns:minmax(240px,1.2fr) 100px minmax(170px,.8fr) 120px; } }
/* 来源徽标（2026-11-02）：与人工审核同款，孚盟 / ai获客 */
.source-chip { flex:none; margin-right:6px; padding:2px 5px; border-radius:5px; font-size:16px; font-weight:800; }.source-chip.ai { color:#8a6a14; background:#fff2cf; }.source-chip.fumeng { color:#7d8e86; background:#eef1ef; }
</style>
