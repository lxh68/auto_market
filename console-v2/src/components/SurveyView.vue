<script setup>
import { computed, onMounted, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Promotion, Refresh, View } from '@element-plus/icons-vue';

// 问卷调查（2026-11-03 方案 V2）：孚盟"成交"客户满意度问卷。
// 列表口径：state=3 成交、海外、有邮箱；状态列只区分"已发送 / 未发送"（用户拍板），
// 未发送再细分 已排期 / 待排期 / 发送失败 / 已跳过。
// 匿名问卷：系统只记"邮件发没发出去"，客户填了什么在 Google 表单后台看。

const statusFilter = ref('all');
const items = ref([]);
const summary = ref({});
const settings = ref({});
const loading = ref(false);
const syncing = ref(false);
const ticking = ref(false);

const previewVisible = ref(false);
const previewLoading = ref(false);
const preview = ref(null);

const testVisible = ref(false);
const testEmail = ref('marketing@kulon.com');
const testSending = ref(false);

const STATUS_MAP = {
  sent: { label: '已发送', type: 'success' },
  scheduled: { label: '未发送 · 已排期', type: 'info' },
  pending: { label: '未发送 · 待排期', type: 'info' },
  failed: { label: '未发送 · 发送失败', type: 'danger' },
  skipped: { label: '未发送 · 已跳过', type: 'warning' },
};

const unsentCount = computed(() => Number(summary.value.pending || 0) + Number(summary.value.scheduled || 0)
  + Number(summary.value.failed || 0) + Number(summary.value.skipped || 0));

const stats = computed(() => [
  { label: '成交客户（已入库）', value: Number(summary.value.total || 0), note: `扫描口径 state=${(settings.value.dealWonStateIds || []).join(',') || '3'} 海外有邮箱` },
  { label: '已发送', value: Number(summary.value.sent || 0), note: `今日已发 ${Number(summary.value.sentToday || 0)} 封` },
  { label: '未发送', value: unsentCount.value, note: `已排期 ${Number(summary.value.scheduled || 0)} · 待排 ` + `${Number(summary.value.pending || 0)}` },
  { label: '每日额度', value: Number(settings.value.dailySendLimit || 0), note: `当地 ${settings.value.sendHourStart ?? 9}:00–${settings.value.sendHourEnd ?? 16}:00 随机` },
]);

async function api(path, options = {}) {
  const response = await fetch(path, { cache: 'no-store', ...options });
  const body = await response.json().catch(() => ({}));
  if (response.status === 401 && body.error?.code === 'WEB_LOGIN_REQUIRED') {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body;
}

function formatTime(value) {
  if (!value) return '—';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return value;
  return date.toLocaleString('zh-CN', {
    year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  });
}

function sendTimeText(item) {
  if (item.status === 'sent') return `已发 ${formatTime(item.sentAt)}`;
  if (item.status === 'scheduled') return `计划 ${formatTime(item.scheduledAt)}（客户当地时间）`;
  if (item.status === 'failed') return `失败 ${item.attempts} 次 · ${item.lastError || '未知原因'}`;
  if (item.status === 'skipped') return `已跳过 · ${item.lastError || '缺少时区'}`;
  return '待排期（每天随机抽选）';
}

async function load() {
  loading.value = true;
  try {
    const body = await api(`/api/survey?status=${encodeURIComponent(statusFilter.value)}&limit=500`);
    items.value = body.items || [];
    summary.value = body.summary || {};
    settings.value = body.settings || {};
  } catch (error) {
    ElMessage.error(`读取问卷列表失败：${error.message}`);
  } finally {
    loading.value = false;
  }
}

async function openPreview(item) {
  previewVisible.value = true;
  previewLoading.value = true;
  preview.value = null;
  try {
    const body = await api(`/api/survey/${encodeURIComponent(item.id)}/email`);
    preview.value = { ...body.email, companyName: item.companyName, contactEmail: item.contactEmail, status: item.status };
  } catch (error) {
    ElMessage.error(`读取邮件内容失败：${error.message}`);
    previewVisible.value = false;
  } finally {
    previewLoading.value = false;
  }
}

async function syncCustomers() {
  syncing.value = true;
  try {
    const body = await api('/api/survey/sync', { method: 'POST' });
    const stats_ = body.stats || {};
    ElMessage.success(`同步完成：扫描 ${stats_.scanned || 0} 家，成交 ${stats_.dealWon || 0} 家，新入库 ${stats_.added || 0} 家`);
    await load();
  } catch (error) {
    ElMessage.error(`同步失败：${error.message}`);
  } finally {
    syncing.value = false;
  }
}

async function runTick() {
  ticking.value = true;
  try {
    const body = await api('/api/survey/tick', { method: 'POST' });
    const result = body.result || {};
    const sentCount = result.send?.sent?.length || 0;
    ElMessage.success(result.skipped === 'disabled'
      ? '问卷功能未开启（SURVEY_ENABLED=false），本次未执行'
      : `已执行一轮：抽选 ${result.pick?.picked || 0} 家，本次发出 ${sentCount} 封`);
    await load();
  } catch (error) {
    ElMessage.error(`执行失败：${error.message}`);
  } finally {
    ticking.value = false;
  }
}

async function sendTest() {
  if (!testEmail.value.trim()) {
    ElMessage.error('请填写收件邮箱');
    return;
  }
  testSending.value = true;
  try {
    const body = await api('/api/survey/test-send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ to: testEmail.value.trim() }),
    });
    ElMessage.success(`试发成功：${body.to}（${body.transport}）`);
    testVisible.value = false;
  } catch (error) {
    ElMessage.error(`试发失败：${error.message}`);
  } finally {
    testSending.value = false;
  }
}

onMounted(load);
</script>

<template>
  <div class="survey-page">
    <section class="sv-heading">
      <div>
        <p>CUSTOMER SURVEY</p>
        <h1>问卷调查</h1>
        <span>向孚盟已成交客户发送满意度问卷：每个客户只发一次，按客户当地工作时间的随机分钟点发出。</span>
      </div>
      <div class="sv-actions">
        <el-button :icon="Refresh" :loading="loading" @click="load">刷新</el-button>
        <el-button :loading="ticking" @click="runTick">立即执行一轮</el-button>
        <el-button @click="testVisible = true">试发</el-button>
        <el-button type="primary" :loading="syncing" @click="syncCustomers">同步成交客户</el-button>
      </div>
    </section>

    <el-alert v-if="settings.enabled === false" type="warning" :closable="false" show-icon class="sv-alert"
      title="问卷功能未开启（SURVEY_ENABLED=false），不会自动发送"
      description="代码与界面已就绪，把 .env 的 SURVEY_ENABLED 改成 true 并重启 8787 即开始按日发送。" />
    <el-alert v-else type="info" :closable="false" show-icon class="sv-alert"
      :title="`自动发送已开启 · 每天 ${settings.dailySendLimit} 封 · 当地 ${settings.sendHourStart}:00–${settings.sendHourEnd}:00 随机 · 发件 ${settings.senderName} <${settings.senderEmail}>`"
      description="问卷为匿名链接（不做预填），客户提交的内容在 Google 表单后台查看；本系统只记录邮件是否发出。" />

    <section class="sv-stats">
      <article v-for="stat in stats" :key="stat.label">
        <span>{{ stat.label }}</span>
        <strong>{{ Number(stat.value || 0).toLocaleString() }}</strong>
        <small>{{ stat.note }}</small>
      </article>
    </section>

    <section class="sv-panel">
      <div class="sv-toolbar">
        <div class="sv-filter">
          <span>筛选</span>
          <el-select v-model="statusFilter" size="default" style="width: 148px" @change="load">
            <el-option label="全部" value="all" />
            <el-option label="已发送" value="sent" />
            <el-option label="未发送" value="unsent" />
          </el-select>
        </div>
        <span class="sv-count">{{ items.length }} 条</span>
      </div>

      <el-table :data="items" v-loading="loading" size="default" empty-text="还没有成交客户入队，点右上角「同步成交客户」" style="width: 100%">
        <el-table-column prop="companyName" label="客户名称" min-width="230" show-overflow-tooltip />
        <el-table-column label="国家" width="150">
          <template #default="{ row }">{{ row.country || '—' }}</template>
        </el-table-column>
        <el-table-column prop="contactEmail" label="收件邮箱" min-width="220" show-overflow-tooltip />
        <el-table-column label="状态" width="150">
          <template #default="{ row }">
            <el-tag :type="(STATUS_MAP[row.status] || {}).type || 'info'" size="small" effect="light">
              {{ (STATUS_MAP[row.status] || {}).label || row.status }}
            </el-tag>
          </template>
        </el-table-column>
        <el-table-column label="发送时间" min-width="230">
          <template #default="{ row }">
            <span :class="{ 'sv-error': row.status === 'failed' }">{{ sendTimeText(row) }}</span>
          </template>
        </el-table-column>
        <el-table-column label="模板" width="140">
          <template #default="{ row }">{{ row.templateLabel || '—' }}</template>
        </el-table-column>
        <el-table-column label="操作" width="110" fixed="right">
          <template #default="{ row }">
            <a class="sv-link" @click.prevent="openPreview(row)"><el-icon><View /></el-icon>查看邮件</a>
          </template>
        </el-table-column>
      </el-table>
    </section>

    <el-dialog v-model="previewVisible" title="问卷邮件" width="760px" top="6vh">
      <div v-if="preview" class="sv-preview">
        <dl>
          <dt>收件人</dt><dd>{{ preview.companyName }} · {{ preview.contactEmail }}</dd>
          <dt>主题</dt><dd>{{ preview.subject }}</dd>
          <dt>模板</dt><dd>{{ preview.templateLabel }} · 问卷链接 {{ preview.surveyUrl }}</dd>
        </dl>
        <el-alert v-if="preview.isSample" type="warning" :closable="false" show-icon
          title="该客户还没排期，下方为示例内容（模板与问卷链接在排期时随机确定）" />
        <!-- 沙箱三件套（2026-11-03 修复）：allow-popups 允许 target=_blank 弹新窗，
             allow-popups-to-escape-sandbox 让新标签页摆脱沙箱（否则继承"禁 JS"，Google 表单变成只读+红色报错条），
             allow-scripts 兜底：即使链接在 iframe 内跳转，表单也能正常渲染填写。 -->
        <iframe class="sv-frame" :srcdoc="preview.html" title="问卷邮件内容" sandbox="allow-scripts allow-popups allow-popups-to-escape-sandbox" />
      </div>
      <div v-else v-loading="previewLoading" class="sv-preview-empty">正在生成邮件…</div>
    </el-dialog>

    <el-dialog v-model="testVisible" title="试发问卷邮件" width="460px">
      <p class="sv-tip">用同一套模板与 SMTP 发一封给自己，验证能否到达；不会影响真实客户，也不进队列。</p>
      <el-input v-model="testEmail" placeholder="收件邮箱" />
      <template #footer>
        <el-button @click="testVisible = false">取消</el-button>
        <el-button type="primary" :icon="Promotion" :loading="testSending" @click="sendTest">发送试发邮件</el-button>
      </template>
    </el-dialog>
  </div>
</template>

<style scoped>
.survey-page { padding:2px 2px 26px; }
.sv-heading { display:flex; align-items:flex-end; justify-content:space-between; gap:16px; padding:6px 3px 2px; }
.sv-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.sv-heading h1 { margin:0; font-size:25px; }
.sv-heading span { color:#71837b; font-size:16px; }
.sv-actions { display:flex; gap:9px; flex-shrink:0; }
.sv-alert { margin-top:14px; }
.sv-stats { display:grid; grid-template-columns:repeat(4, minmax(0, 1fr)); gap:13px; margin-top:15px; }
.sv-stats article { padding:16px 18px; background:#fff; border:1px solid #dce7e1; border-radius:14px; }
.sv-stats span { display:block; color:#657970; font-size:15px; }
.sv-stats strong { display:block; margin:6px 0 4px; font-size:28px; line-height:1.1; }
.sv-stats small { color:#8b9b93; font-size:14px; }
.sv-panel { margin-top:15px; padding:16px 18px 8px; background:#fff; border:1px solid #dce7e1; border-radius:15px; }
.sv-toolbar { display:flex; align-items:center; justify-content:space-between; gap:14px; margin-bottom:12px; }
.sv-filter { display:flex; align-items:center; gap:9px; color:#657970; font-size:15px; }
.sv-count { color:#8b9b93; font-size:15px; }
.sv-link { display:inline-flex; align-items:center; gap:4px; color:#2f6b4f; font-weight:600; cursor:pointer; }
.sv-link:hover { text-decoration:underline; }
.sv-error { color:#c45656; }
.sv-preview dl { display:grid; grid-template-columns:64px 1fr; gap:6px 12px; margin:0 0 12px; color:#657970; font-size:15px; }
.sv-preview dt { color:#8b9b93; }
.sv-preview dd { margin:0; color:#2c3a33; word-break:break-all; }
.sv-preview .el-alert { margin-bottom:10px; }
.sv-frame { display:block; width:100%; height:520px; border:1px solid #e1eae5; border-radius:11px; background:#fff; }
.sv-preview-empty { height:220px; display:flex; align-items:center; justify-content:center; color:#8b9b93; }
.sv-tip { margin:0 0 12px; color:#71837b; font-size:15px; }
@media (max-width: 1180px) {
  .sv-stats { grid-template-columns:repeat(2, minmax(0, 1fr)); }
}
</style>
