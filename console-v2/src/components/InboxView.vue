<script setup>
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue';
import { Document, Message, Refresh, Search, View } from '@element-plus/icons-vue';
import { readStoredFilters, storeFilters } from '../persisted-filters.js';

const props = defineProps({ focusMessageId: { type: String, default: '' } });
const emit = defineEmits(['focus-consumed']);

const inbox = ref({ summary: {}, items: [], mailbox: {} });
const loading = ref(true);
const polling = ref(false);
const savingHandling = ref(false);
const loadingHistory = ref(false);
const error = ref('');
const notice = ref('');
const selectedMessage = ref(null);
const previewMode = ref('text');
const otherLimit = ref(20);
const handlingHistory = ref([]);
const filters = reactive(readStoredFilters('kulon-console:inbox-filters', { query: '', classification: 'all', match: 'all', handling: 'active' }));
const handlingForm = reactive({ status: 'pending', assignee: '', note: '', nextFollowUpAt: '' });
let timer;

const classifications = {
  inquiry: { label: '明确询盘', type: 'success' },
  potential_interest: { label: '潜在意向', type: 'warning' },
  ordinary_reply: { label: '普通回复', type: 'primary' },
  opt_out: { label: '拒绝 / 退订', type: 'danger' },
  auto_reply: { label: '自动回复', type: 'warning' },
  bounce: { label: '退信通知', type: 'danger' },
  unrelated: { label: '无关邮件', type: 'info' },
  unmatched: { label: '未识别', type: 'info' },
};

const handlingStatuses = {
  pending: { label: '待处理', type: 'danger' },
  following: { label: '跟进中', type: 'warning' },
  done: { label: '已完成', type: 'success' },
};

async function api(path, options = {}) {
  const response = await fetch(path, { ...options, headers: { 'content-type': 'application/json', ...(options.headers || {}) } });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error?.message || body.message || `HTTP ${response.status}`);
  return body;
}

async function loadInbox({ silent = false } = {}) {
  if (!silent) loading.value = true;
  error.value = '';
  try {
    inbox.value = await api('/api/inbox?limit=200');
    openFocusedMessage();
  } catch (reason) {
    error.value = reason.message;
  } finally {
    loading.value = false;
  }
}

async function pollInbox() {
  polling.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await api('/api/inbox/poll', { method: 'POST', body: '{}' });
    await loadInbox({ silent: true });
    notice.value = `检查完成：新增 ${result.created || 0} 封，识别出 ${result.inquiries || 0} 封人工回复`;
  } catch (reason) {
    error.value = reason.message;
    await loadInbox({ silent: true });
  } finally {
    polling.value = false;
  }
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(date);
}

function text(value, fallback = '—') {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

function classMeta(value) {
  return classifications[value] || classifications.unmatched;
}

function sourceLabel(item) {
  if (item.classificationSource === 'mimo') return `AI模型 · ${item.classifierModel || ''}`.trim();
  if (item.classificationSource === 'rule') return '固定规则';
  return '保守规则降级';
}

function matchLabel(item) {
  if (!item.matched) return '未匹配';
  if (item.matchMethod === 'reply_header') return '邮件回复链';
  if (item.matchMethod === 'sender_email') return '发件邮箱';
  return '已匹配';
}

function feishuLabel(item) {
  if (item.feishuSyncStatus === 'synced') return '已同步';
  if (item.feishuSyncStatus === 'failed') return '同步失败';
  if (item.feishuRecordId) return '待同步';
  return '无关联记录';
}

function populateHandlingForm(item) {
  handlingForm.status = item.handlingStatus || 'pending';
  handlingForm.assignee = item.handlingAssignee || '';
  handlingForm.note = item.handlingNote || '';
  handlingForm.nextFollowUpAt = item.nextFollowUpAt ? new Date(item.nextFollowUpAt) : '';
}

async function openMessage(item) {
  selectedMessage.value = item;
  previewMode.value = 'text';
  handlingHistory.value = [];
  populateHandlingForm(item);
  if (!['inquiry', 'potential_interest'].includes(item.classification)) return;
  loadingHistory.value = true;
  try {
    const result = await api(`/api/inbox/${encodeURIComponent(item.id)}/handling`);
    if (selectedMessage.value?.id !== item.id) return;
    selectedMessage.value = result.item;
    handlingHistory.value = result.history || [];
    populateHandlingForm(result.item);
  } catch (reason) {
    error.value = reason.message;
  } finally {
    loadingHistory.value = false;
  }
}

function openFocusedMessage() {
  if (!props.focusMessageId) return;
  const item = (inbox.value.items || []).find((message) => message.id === props.focusMessageId);
  if (!item) return;
  emit('focus-consumed');
  void openMessage(item);
}

function handlingMeta(item) {
  return handlingStatuses[item?.handlingStatus || 'pending'] || handlingStatuses.pending;
}

async function saveHandling() {
  if (!selectedMessage.value) return;
  if (handlingForm.status === 'done' && !handlingForm.note.trim()) {
    error.value = '标记为已完成前，请填写处理结果。';
    return;
  }
  savingHandling.value = true;
  error.value = '';
  notice.value = '';
  try {
    const result = await api(`/api/inbox/${encodeURIComponent(selectedMessage.value.id)}/handling`, {
      method: 'PUT',
      body: JSON.stringify({
        ...handlingForm,
        nextFollowUpAt: handlingForm.nextFollowUpAt ? new Date(handlingForm.nextFollowUpAt).toISOString() : '',
      }),
    });
    selectedMessage.value = result.item;
    handlingHistory.value = result.history || [];
    populateHandlingForm(result.item);
    const index = (inbox.value.items || []).findIndex((item) => item.id === result.item.id);
    if (index >= 0) inbox.value.items.splice(index, 1, result.item);
    await loadInbox({ silent: true });
    selectedMessage.value = (inbox.value.items || []).find((item) => item.id === result.item.id) || result.item;
    notice.value = `已保存：${handlingMeta(result.item).label}${result.item.handlingAssignee ? ` · ${result.item.handlingAssignee}` : ''}`;
  } catch (reason) {
    error.value = reason.message;
  } finally {
    savingHandling.value = false;
  }
}

function replyHref(item) {
  const subject = /^\s*(re|回复)\s*:/i.test(item.subject || '') ? item.subject : `Re: ${item.subject || ''}`;
  return `mailto:${encodeURIComponent(item.fromEmail || '')}?subject=${encodeURIComponent(subject)}`;
}

function historyTitle(entry) {
  const meta = handlingStatuses[entry.status] || handlingStatuses.pending;
  return `${meta.label}${entry.assignee ? ` · ${entry.assignee}` : ''}`;
}

const summary = computed(() => inbox.value.summary || {});
const mailbox = computed(() => inbox.value.mailbox || {});
const mailboxState = computed(() => {
  if (!mailbox.value.configured) return { label: '邮箱待配置', type: 'info', detail: '请在自动化设置中配置阿里企业邮箱' };
  if (!mailbox.value.enabled) return { label: '监控未开启', type: 'warning', detail: '邮箱已经配置，但自动监控尚未开启' };
  if (mailbox.value.state?.lastError) return { label: '最近检查异常', type: 'danger', detail: mailbox.value.state.lastError };
  return { label: '邮箱监控正常', type: 'success', detail: `最近成功 ${formatTime(mailbox.value.state?.lastSuccessAt)}` };
});

const visibleItems = computed(() => {
  const query = filters.query.trim().toLowerCase();
  return (inbox.value.items || []).filter((item) => {
    if (filters.classification !== 'all' && item.classification !== filters.classification) return false;
    if (filters.match === 'matched' && !item.matched) return false;
    if (filters.match === 'unmatched' && item.matched) return false;
    if (filters.handling === 'active' && item.handlingStatus === 'done') return false;
    if (!['all', 'active'].includes(filters.handling) && item.handlingStatus !== filters.handling) return false;
    if (!query) return true;
    return [item.companyName, item.contactName, item.fromName, item.fromEmail, item.subject, item.classificationSummary, item.preview]
      .filter(Boolean).join(' ').toLowerCase().includes(query);
  });
});

const priorityItems = computed(() => visibleItems.value.filter((item) => ['inquiry', 'potential_interest'].includes(item.classification)));
const otherItems = computed(() => visibleItems.value.filter((item) => !['inquiry', 'potential_interest'].includes(item.classification)));
const displayedOtherItems = computed(() => otherItems.value.slice(0, otherLimit.value));

watch(filters, (value) => {
  storeFilters('kulon-console:inbox-filters', value);
  otherLimit.value = 20;
}, { deep: true });

watch(() => props.focusMessageId, openFocusedMessage);

onMounted(() => {
  loadInbox();
  timer = window.setInterval(() => loadInbox({ silent: true }), 60_000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="inbox-page">
    <header class="inbox-heading">
      <div><p>ALIYUN MAIL · MIMO CLASSIFICATION</p><h1>询盘回复</h1><span>优先处理客户采购需求，并核对营销匹配与停止状态。</span></div>
      <div class="heading-actions">
        <div class="monitor-copy"><el-tag :type="mailboxState.type" effect="light" round>{{ mailboxState.label }}</el-tag><small>{{ mailboxState.detail }}</small></div>
        <el-button :icon="Refresh" :loading="polling" :disabled="!mailbox.enabled || !mailbox.configured" @click="pollInbox">立即检查</el-button>
      </div>
    </header>

    <el-alert v-if="error" :title="`询盘回复读取失败：${error}`" type="error" :closable="false" show-icon class="page-alert" />
    <el-alert v-if="notice" :title="notice" type="success" show-icon class="page-alert" @close="notice = ''" />

    <section class="inbox-metrics">
      <article class="urgent"><span>需要业务员处理</span><strong>{{ summary.actionable || 0 }}</strong><small>待处理 {{ summary.handling?.pending || 0 }} · 跟进中 {{ summary.handling?.following || 0 }}</small></article>
      <article class="green"><span>明确询盘</span><strong>{{ summary.inquiries || 0 }}</strong><small>已完成 {{ summary.handling?.done || 0 }} 条处理</small></article>
      <article><span>普通回复</span><strong>{{ summary.ordinaryReplies || 0 }}</strong><small>保持联系，无明确采购需求</small></article>
      <article class="blue"><span>AI 已分析</span><strong>{{ summary.aiClassified || 0 }}</strong><small>共 {{ summary.total || 0 }} 封收件记录</small></article>
      <article class="violet"><span>匹配营销记录</span><strong>{{ summary.matched || 0 }}</strong><small>人工回复会停止后续营销</small></article>
    </section>

    <section class="inbox-board">
      <div class="filter-heading"><div><p>REPLY CENTER</p><h2>客户回复处理中心</h2></div><span><i></i>60 秒自动更新</span></div>
      <div class="inbox-filters">
        <el-input v-model="filters.query" :prefix-icon="Search" clearable placeholder="搜索公司、联系人、邮箱或主题" />
        <el-select v-model="filters.classification">
          <el-option label="全部邮件类型" value="all" />
          <el-option v-for="(meta, value) in classifications" :key="value" :label="meta.label" :value="value" />
        </el-select>
        <el-select v-model="filters.match"><el-option label="全部匹配状态" value="all" /><el-option label="已匹配营销记录" value="matched" /><el-option label="未匹配营销记录" value="unmatched" /></el-select>
        <el-select v-model="filters.handling"><el-option label="当前待跟进" value="active" /><el-option label="全部处理状态" value="all" /><el-option label="待处理" value="pending" /><el-option label="跟进中" value="following" /><el-option label="已完成" value="done" /></el-select>
        <el-button :icon="Refresh" :loading="loading" @click="loadInbox()">刷新列表</el-button>
      </div>

      <div v-loading="loading && !inbox.items?.length" class="message-sections" element-loading-text="正在读取阿里邮箱">
        <section class="message-section priority-section">
          <div class="section-heading"><div><p>PRIORITY</p><h2>优先处理</h2><small>明确询盘与潜在意向，建议业务员尽快联系。</small></div><b>{{ priorityItems.length }} 封</b></div>
          <div class="message-list">
            <article v-for="item in priorityItems" :key="item.id" class="message-card priority" :class="{ overdue: item.followUpOverdue }">
              <div class="message-accent"></div>
              <div class="message-main">
                <div class="message-top"><span><el-tag :type="classMeta(item.classification).type" effect="light" round>{{ classMeta(item.classification).label }}</el-tag><el-tag :type="handlingMeta(item).type" effect="plain" round>{{ handlingMeta(item).label }}</el-tag></span><time>{{ formatTime(item.receivedAt) }}</time></div>
                <strong class="message-company"><span v-if="item.customerId" class="source-chip" :class="item.customerSource === 'ai_acquisition' ? 'ai' : 'fumeng'">{{ item.customerSource === 'ai_acquisition' ? 'ai获客' : '孚盟' }}</span>{{ text(item.companyName, item.fromName || item.fromEmail || '未知发件人') }}</strong>
                <span class="message-sender">{{ [item.contactName || item.fromName, item.fromEmail].filter(Boolean).join(' · ') }}</span>
                <h3>{{ text(item.subject, '(无主题)') }}</h3>
                <p class="message-summary">{{ text(item.classificationSummary, item.preview || '邮件正文为空') }}</p>
                <div v-if="item.classificationDetails?.purchaseSignals?.length" class="signal-row"><span v-for="signal in item.classificationDetails.purchaseSignals" :key="signal">{{ signal }}</span></div>
              </div>
              <div class="message-status">
                <span v-if="item.followUpOverdue" class="overdue-label">跟进已超时</span>
                <span v-else-if="item.nextFollowUpAt">下次跟进 {{ formatTime(item.nextFollowUpAt) }}</span>
                <span v-if="item.handlingAssignee">处理人 {{ item.handlingAssignee }}</span>
                <span><i :class="{ on: item.matched }"></i>营销记录 {{ item.matched ? '已匹配' : '未匹配' }}</span>
                <span v-if="item.matched" class="stop-confirmed">后续营销已停止</span>
                <strong>{{ Math.round(Number(item.classificationConfidence || 0) * 100) }}% <small>置信度</small></strong>
              </div>
              <div class="message-actions"><a class="reply-link" :href="replyHref(item)"><el-icon><Message /></el-icon>回复客户</a><el-button :icon="View" @click="openMessage(item)">查看详情</el-button></div>
            </article>
            <el-empty v-if="!loading && !priorityItems.length" description="当前筛选范围没有待处理询盘" :image-size="58" />
          </div>
        </section>

        <section class="message-section other-section">
          <div class="section-heading"><div><p>OTHER MESSAGES</p><h2>辅助记录</h2><small>普通回复、自动邮件、拒绝联系及无关记录。</small></div><b class="neutral">{{ displayedOtherItems.length }} / {{ otherItems.length }} 封</b></div>
          <div class="compact-list">
            <button v-for="item in displayedOtherItems" :key="item.id" type="button" class="compact-message" @click="openMessage(item)">
              <span class="sender-icon">{{ (item.fromName || item.fromEmail || '?').slice(0, 1).toUpperCase() }}</span>
              <span class="compact-identity"><strong><span v-if="item.customerId" class="source-chip" :class="item.customerSource === 'ai_acquisition' ? 'ai' : 'fumeng'">{{ item.customerSource === 'ai_acquisition' ? 'ai获客' : '孚盟' }}</span>{{ text(item.fromName, item.fromEmail || '未知发件人') }}</strong><small>{{ text(item.fromEmail) }}</small></span>
              <span class="compact-subject"><strong>{{ text(item.subject, '(无主题)') }}</strong><small>{{ text(item.preview, '邮件正文为空') }}</small></span>
              <el-tag :type="classMeta(item.classification).type" effect="light" round>{{ classMeta(item.classification).label }}</el-tag>
              <span class="compact-match" :class="{ matched: item.matched }">{{ item.matched ? '已匹配' : '未匹配' }}</span>
              <time>{{ formatTime(item.receivedAt) }}</time><span class="arrow">›</span>
            </button>
            <el-empty v-if="!loading && !otherItems.length" description="当前筛选范围没有辅助记录" :image-size="58" />
            <div v-if="displayedOtherItems.length < otherItems.length" class="load-more"><el-button @click="otherLimit += 20">显示更多（剩余 {{ otherItems.length - displayedOtherItems.length }} 封）</el-button></div>
          </div>
        </section>
      </div>
    </section>

    <el-drawer v-model="selectedMessage" :title="selectedMessage?.subject || '(无主题)'" size="720px">
      <template v-if="selectedMessage">
        <div class="drawer-head">
          <el-tag :type="classMeta(selectedMessage.classification).type" effect="light">{{ classMeta(selectedMessage.classification).label }}</el-tag>
          <span>{{ formatTime(selectedMessage.receivedAt) }}</span>
          <a :href="replyHref(selectedMessage)"><el-icon><Message /></el-icon>回复客户</a>
        </div>
        <div class="sender-card"><span>{{ (selectedMessage.fromName || selectedMessage.fromEmail || '?').slice(0, 1).toUpperCase() }}</span><div><strong>{{ text(selectedMessage.companyName, selectedMessage.fromName || selectedMessage.fromEmail) }}</strong><small>{{ [selectedMessage.contactName || selectedMessage.fromName, selectedMessage.fromEmail].filter(Boolean).join(' · ') }}</small></div></div>

        <div v-if="selectedMessage.matched" class="stop-banner"><strong>已匹配营销记录，后续营销已停止</strong><span>系统通过{{ matchLabel(selectedMessage) }}识别到该客户回复。</span></div>

        <section v-if="['inquiry', 'potential_interest'].includes(selectedMessage.classification)" class="handling-card">
          <div class="handling-title"><div><strong>业务处理记录</strong><span>更新状态后，待处理数量会同步变化。</span></div><el-tag :type="handlingMeta(selectedMessage).type" effect="light">{{ handlingMeta(selectedMessage).label }}</el-tag></div>
          <div class="handling-grid">
            <label><span>处理状态</span><el-select v-model="handlingForm.status"><el-option label="待处理" value="pending" /><el-option label="跟进中" value="following" /><el-option label="已完成" value="done" /></el-select></label>
            <label><span>处理人</span><el-input v-model="handlingForm.assignee" maxlength="100" placeholder="填写业务员姓名" /></label>
            <label class="follow-up-field"><span>下次跟进时间</span><el-date-picker v-model="handlingForm.nextFollowUpAt" type="datetime" format="YYYY-MM-DD HH:mm" placeholder="选择提醒时间" :disabled="handlingForm.status === 'done'" /></label>
          </div>
          <label class="handling-note"><span>跟进备注</span><el-input v-model="handlingForm.note" type="textarea" :rows="3" maxlength="4000" show-word-limit placeholder="记录报价、联系结果或下一步安排" /></label>
          <div class="handling-actions"><small v-if="selectedMessage.handlingUpdatedAt">上次更新 {{ formatTime(selectedMessage.handlingUpdatedAt) }}<template v-if="selectedMessage.handledAt"> · 完成 {{ formatTime(selectedMessage.handledAt) }}</template></small><el-button type="primary" :loading="savingHandling" @click="saveHandling">保存处理记录</el-button></div>
          <div class="history-block" v-loading="loadingHistory">
            <div class="history-heading"><strong>处理历史</strong><small>每次保存都会保留，最新记录在前。</small></div>
            <el-timeline v-if="handlingHistory.length">
              <el-timeline-item v-for="entry in handlingHistory" :key="entry.id" :timestamp="formatTime(entry.createdAt)" placement="top" :type="handlingStatuses[entry.status]?.type || 'info'">
                <strong>{{ historyTitle(entry) }}</strong>
                <p>{{ text(entry.note, '未填写备注') }}</p>
                <small v-if="entry.nextFollowUpAt">下次跟进：{{ formatTime(entry.nextFollowUpAt) }}</small>
              </el-timeline-item>
            </el-timeline>
            <el-empty v-else-if="!loadingHistory" description="保存后将在这里形成处理历史" :image-size="42" />
          </div>
        </section>

        <section class="analysis-card">
          <div class="analysis-title"><span>AI 判断结果</span><strong>{{ Math.round(Number(selectedMessage.classificationConfidence || 0) * 100) }}%</strong></div>
          <p>{{ text(selectedMessage.classificationReason, '暂无判断依据') }}</p>
          <dl><dt>需求摘要</dt><dd>{{ text(selectedMessage.classificationSummary, '暂无需求摘要') }}</dd><dt>判断来源</dt><dd>{{ sourceLabel(selectedMessage) }}</dd><dt>营销匹配</dt><dd>{{ matchLabel(selectedMessage) }}</dd><dt>飞书回填</dt><dd>{{ feishuLabel(selectedMessage) }}</dd></dl>
          <div v-if="selectedMessage.classificationDetails?.purchaseSignals?.length" class="drawer-signals"><b>采购信号</b><span v-for="signal in selectedMessage.classificationDetails.purchaseSignals" :key="signal">{{ signal }}</span></div>
        </section>

        <section class="mail-content">
          <div class="mail-content-title"><div><el-icon><Document /></el-icon><strong>客户原始邮件</strong></div><el-button v-if="selectedMessage.htmlAvailable" size="small" @click="previewMode = previewMode === 'text' ? 'html' : 'text'">{{ previewMode === 'text' ? '查看原始样式' : '查看纯文本' }}</el-button></div>
          <iframe v-if="previewMode === 'html' && selectedMessage.htmlAvailable" :src="`/api/inbox/${encodeURIComponent(selectedMessage.id)}/html`" title="客户原始邮件样式" sandbox="allow-same-origin" referrerpolicy="no-referrer"></iframe>
          <pre v-else>{{ text(selectedMessage.textBody, selectedMessage.preview || '邮件正文为空') }}</pre>
        </section>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.inbox-page{width:calc(100% - 32px);min-height:calc(100vh - 66px);margin:0 auto;padding:27px 0 54px}.inbox-heading{display:flex;align-items:flex-start;justify-content:space-between;gap:24px;margin-bottom:18px}.inbox-heading p,.filter-heading p,.section-heading p{margin:0 0 4px;color:#718b80;font-size:16px;font-weight:800;letter-spacing:.14em}.inbox-heading h1{margin:0 0 5px;font-size:25px}.inbox-heading>div>span{color:#71837b;font-size:16px}.heading-actions{display:flex;align-items:center;gap:11px}.monitor-copy{display:flex;align-items:flex-end;flex-direction:column;gap:4px}.monitor-copy small{color:#809088;font-size:16px}.page-alert{margin-bottom:13px}
.inbox-metrics{display:grid;grid-template-columns:repeat(5,1fr);gap:12px}.inbox-metrics article{--tone:#6d877c;min-height:108px;padding:16px 18px;background:#fff;border:1px solid #dce7e1;border-top:3px solid var(--tone);border-radius:14px}.inbox-metrics span,.inbox-metrics strong,.inbox-metrics small{display:block}.inbox-metrics span{color:#71837b;font-size:16px}.inbox-metrics strong{margin:9px 0 5px;font-size:25px}.inbox-metrics small{color:#87978f;font-size:16px}.inbox-metrics .urgent{--tone:#d86d57;background:linear-gradient(145deg,#fff,#fff8f5)}.inbox-metrics .green{--tone:#25936b}.inbox-metrics .blue{--tone:#4b80cc}.inbox-metrics .violet{--tone:#806bb3}
.inbox-board{margin-top:14px;overflow:hidden;background:#fff;border:1px solid #dce7e1;border-radius:15px}.filter-heading{display:flex;align-items:center;justify-content:space-between;padding:18px 20px 14px;border-bottom:1px solid #edf2ef}.filter-heading h2{margin:0;font-size:17px}.filter-heading>span{display:flex;align-items:center;gap:7px;color:#71837b;font-size:16px}.filter-heading>span i{width:7px;height:7px;background:#25a574;border-radius:50%;box-shadow:0 0 0 5px #25a57418}.inbox-filters{display:grid;grid-template-columns:minmax(280px,1.35fr) repeat(3,minmax(145px,.65fr)) auto;gap:9px;padding:13px 19px;background:#f7faf8;border-bottom:1px solid #e5ece8}.message-sections{min-height:420px}.message-section+.message-section{border-top:1px solid #dce7e1}.section-heading{display:flex;align-items:center;justify-content:space-between;padding:17px 20px 13px}.section-heading h2{display:inline;margin:0 8px 0 0;font-size:16px}.section-heading small{color:#82938b;font-size:16px}.section-heading>b{min-width:46px;padding:6px 10px;color:#8c4b3f;background:#fff0ec;border-radius:14px;text-align:center;font-size:16px}.section-heading>b.neutral{color:#65776f;background:#edf3f0}
.message-list{padding:0 14px 15px}.message-card{position:relative;display:grid;grid-template-columns:4px minmax(360px,1fr) 190px 190px;align-items:center;gap:16px;margin-bottom:10px;padding:15px 16px 15px 0;overflow:hidden;background:#fff;border:1px solid #dfe8e3;border-radius:12px}.message-card.priority{box-shadow:0 8px 22px #234c3b0b}.message-card.overdue{border-color:#e7a496;background:#fffaf8}.message-card.overdue .message-accent{background:#c9412e}.message-accent{align-self:stretch;background:#e16f57;border-radius:0 5px 5px 0}.message-main{min-width:0}.message-top{display:flex;align-items:center;justify-content:space-between;gap:12px}.message-top>span{display:flex;align-items:center;gap:6px}.message-top time{color:#7c8d85;font-size:16px}.message-company,.message-sender,.message-main h3,.message-summary{display:block}.message-company{margin-top:9px;color:#254b3d;font-size:16px}.message-sender{margin-top:3px;color:#7f9188;font-size:16px}.message-main h3{margin:10px 0 4px;font-size:16px}.message-summary{margin:0;color:#5f7269;font-size:16px;line-height:1.55}.signal-row{display:flex;flex-wrap:wrap;gap:5px;margin-top:8px}.signal-row span,.drawer-signals span{padding:4px 7px;color:#87622c;background:#fff5df;border-radius:5px;font-size:16px}.message-status{display:flex;align-items:flex-start;flex-direction:column;gap:8px;padding-left:16px;border-left:1px solid #e7eeea}.message-status>span{display:flex;align-items:center;gap:6px;color:#6e8078;font-size:16px}.message-status .overdue-label{padding:5px 8px;color:#a83323;background:#ffebe7;border-radius:5px;font-weight:800}.message-status i{width:7px;height:7px;background:#aab7b1;border-radius:50%}.message-status i.on{background:#25a574}.message-status .stop-confirmed{padding:5px 8px;color:#237352;background:#eaf8f1;border-radius:5px}.message-status>strong{font-size:16px}.message-status>strong small{color:#7e8f87;font-size:16px;font-weight:400}.message-actions{display:flex;align-items:center;justify-content:flex-end;gap:8px}.reply-link,.drawer-head>a{display:inline-flex;align-items:center;justify-content:center;gap:6px;padding:8px 12px;color:#fff;background:#16875f;border-radius:6px;text-decoration:none;font-size:16px}.reply-link:hover,.drawer-head>a:hover{background:#116f4e}
.compact-list{padding:0 14px 15px}.compact-message{width:100%;display:grid;grid-template-columns:34px minmax(150px,.65fr) minmax(320px,1.5fr) 100px 72px 90px 14px;align-items:center;gap:12px;margin-bottom:7px;padding:10px 12px;color:inherit;background:#fff;border:1px solid #e2eae6;border-radius:10px;text-align:left;cursor:pointer}.compact-message:hover{background:#f8fbf9;border-color:#bfd5ca}.sender-icon{display:flex;align-items:center;justify-content:center;width:32px;height:32px;color:#fff;background:#5e8273;border-radius:9px;font-size:16px;font-weight:700}.compact-identity,.compact-subject{min-width:0}.compact-identity strong,.compact-identity small,.compact-subject strong,.compact-subject small{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}.compact-identity strong,.compact-subject strong{font-size:16px}.compact-identity small,.compact-subject small,.compact-message time{margin-top:4px;color:#82938b;font-size:16px}.compact-match{color:#87978f;font-size:16px}.compact-match.matched{color:#1e805b}.arrow{color:#8c9b94;font-size:17px}
.load-more{display:flex;justify-content:center;padding:12px 0 2px}
.drawer-head{display:flex;align-items:center;gap:9px;color:#778980;font-size:16px}.drawer-head>a{margin-left:auto}.sender-card{display:flex;align-items:center;gap:11px;margin-top:15px;padding:14px;background:#f5f8f6;border-radius:10px}.sender-card>span{display:flex;align-items:center;justify-content:center;width:38px;height:38px;color:#fff;background:#537d6b;border-radius:10px;font-weight:700}.sender-card strong,.sender-card small{display:block}.sender-card strong{font-size:16px}.sender-card small{margin-top:4px;color:#778980;font-size:16px}.stop-banner{margin-top:12px;padding:11px 13px;color:#236d50;background:#eaf8f1;border-left:3px solid #25a574;border-radius:7px}.stop-banner strong,.stop-banner span{display:block}.stop-banner strong{font-size:16px}.stop-banner span{margin-top:4px;font-size:16px}.handling-card{margin-top:12px;padding:15px;background:#f8fbf9;border:1px solid #d8e7df;border-radius:10px}.handling-title,.handling-actions{display:flex;align-items:center;justify-content:space-between;gap:12px}.handling-title strong,.handling-title span{display:block}.handling-title strong{font-size:16px}.handling-title span{margin-top:4px;color:#778980;font-size:16px}.handling-grid{display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:13px}.handling-grid label>span,.handling-note>span{display:block;margin-bottom:6px;color:#61756b;font-size:16px;font-weight:700}.handling-grid .follow-up-field{grid-column:1/3}.handling-grid .el-date-editor{width:100%}.handling-note{display:block;margin-top:11px}.handling-actions{margin-top:11px}.handling-actions small{color:#7a8d83;font-size:16px}.history-block{min-height:64px;margin-top:15px;padding-top:14px;border-top:1px solid #dce7e1}.history-heading{display:flex;align-items:center;justify-content:space-between;margin-bottom:12px}.history-heading strong{font-size:16px}.history-heading small,.history-block :deep(.el-timeline-item__timestamp),.history-block :deep(.el-timeline-item__content)>small{color:#7c8e85;font-size:16px}.history-block :deep(.el-timeline){padding-left:5px}.history-block :deep(.el-timeline-item){padding-bottom:14px}.history-block :deep(.el-timeline-item__content)>strong{font-size:16px}.history-block :deep(.el-timeline-item__content)>p{margin:4px 0;color:#546b60;font-size:16px;line-height:1.55}.analysis-card{margin-top:12px;padding:14px 15px;border:1px solid #dfe8e3;border-radius:10px}.analysis-title{display:flex;align-items:center;justify-content:space-between}.analysis-title span{font-size:16px;font-weight:700}.analysis-title strong{color:#25805d;font-size:16px}.analysis-card>p{margin:9px 0;color:#51685d;font-size:16px;line-height:1.6}.analysis-card dl{display:grid;grid-template-columns:75px 1fr;margin:12px 0 0;font-size:16px}.analysis-card dt,.analysis-card dd{margin:0;padding:7px;border-top:1px solid #edf2ef}.analysis-card dt{color:#7f9088}.analysis-card dd{font-weight:600}.drawer-signals{display:flex;align-items:center;flex-wrap:wrap;gap:6px;margin-top:10px}.drawer-signals b{margin-right:3px;font-size:16px}.mail-content{margin-top:12px}.mail-content-title{display:flex;align-items:center;justify-content:space-between;margin-bottom:8px}.mail-content-title>div{display:flex;align-items:center;gap:7px;font-size:16px}.mail-content pre{max-height:520px;margin:0;padding:16px;overflow:auto;color:#314c41;background:#f7f9f8;border:1px solid #e1e9e5;border-radius:10px;white-space:pre-wrap;word-break:break-word;font:16px/1.7 ui-monospace,SFMono-Regular,Menlo,monospace}.mail-content iframe{width:100%;height:620px;border:1px solid #dfe8e3;border-radius:10px}
@media(max-width:1280px){.inbox-page{width:calc(100% - 36px)}.inbox-metrics{grid-template-columns:repeat(3,1fr)}.message-card{grid-template-columns:4px minmax(300px,1fr) 160px}.message-actions{grid-column:2/4;justify-content:flex-start}.compact-message{grid-template-columns:34px minmax(130px,.6fr) minmax(260px,1.4fr) 90px 70px 80px 12px}}
/* 来源徽标（2026-11-02）：与人工审核同款，孚盟 / ai获客（仅匹配到客户的询盘显示） */
.source-chip { flex:none; margin-right:6px; padding:2px 5px; border-radius:5px; font-size:16px; font-weight:800; vertical-align:2px; }.source-chip.ai { color:#8a6a14; background:#fff2cf; }.source-chip.fumeng { color:#7d8e86; background:#eef1ef; }
</style>
