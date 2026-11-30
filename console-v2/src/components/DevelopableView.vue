<script setup>
import { onBeforeUnmount, onMounted, ref } from 'vue';
import { Download, Refresh } from '@element-plus/icons-vue';

// 可开发客户（2026-11-14 拍板，阈值 2026-11-15 定为打开≥1 或 点击≥1）：
// 邮件状态里互动达标的收件人，拼客户档案（公司/联系人/国家/孚盟ID）与背调联系方式（官网/电话/LinkedIn）。
// 2026-11-19：按用户要求去掉 WhatsApp 列。
// 只读接口 /api/developable-customers，每 30 分钟自动刷新，导出 Excel 走同源 xlsx（全量名单，不只当前页）。
const items = ref([]);
const total = ref(0);
const page = ref(1);
const pageSize = 20;
const threshold = ref(1);
const loading = ref(false);
const error = ref('');
const updatedAt = ref('');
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

async function load({ silent = false } = {}) {
  if (loading.value) return;
  loading.value = true;
  if (!silent) error.value = '';
  try {
    const result = await request(`/api/developable-customers?threshold=${threshold.value}&page=${page.value}&pageSize=${pageSize}`);
    items.value = result.items || [];
    total.value = Number(result.total || 0);
    updatedAt.value = new Date().toLocaleTimeString('zh-CN', { hour12: false });
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    loading.value = false;
  }
}

function changeThreshold(value) {
  threshold.value = Math.min(Math.max(Number(value) || 1, 1), 99);
  page.value = 1;
  load();
}

function changePage(next) {
  page.value = next;
  load();
}

function exportExcel() {
  const day = new Date().toISOString().slice(0, 10);
  const link = document.createElement('a');
  link.href = `/api/developable-customers/export?threshold=${threshold.value}`;
  link.download = `可开发客户-打开或点击${threshold.value}次及以上-${day}.xlsx`;
  document.body.appendChild(link);
  link.click();
  link.remove();
}

function formatTime(value) {
  const normalized = String(value ?? '').trim();
  return normalized ? normalized.replace('T', ' ').slice(0, 16) : '—';
}

function seqOf(index) {
  return (page.value - 1) * pageSize + index + 1;
}

onMounted(() => {
  load();
  timer = window.setInterval(() => load({ silent: true }), 30 * 60 * 1000);
});
onBeforeUnmount(() => window.clearInterval(timer));
</script>

<template>
  <div class="developable-page">
    <div class="dv-heading">
      <div><p>DEVELOPABLE CUSTOMERS</p><h1>可开发客户</h1><span>邮件状态中打开或点击达到阈值的收件人，附客户档案与背调联系方式；每 30 分钟自动更新，导出 Excel 为当前阈值下全量名单。</span></div>
      <div class="heading-actions">
        <span class="auto-sync"><i></i>30 分钟自动更新{{ updatedAt ? ` · ${updatedAt}` : '' }}</span>
        <el-input-number :model-value="threshold" :min="1" :max="99" @change="changeThreshold" />
        <el-button :icon="Download" type="primary" @click="exportExcel">导出 Excel</el-button>
        <el-button :icon="Refresh" :loading="loading" @click="load()">立即刷新</el-button>
      </div>
    </div>

    <el-alert v-if="error" :title="`读取失败：${error}`" type="error" :closable="false" show-icon class="dv-alert" />

    <section class="dv-panel">
      <div class="panel-title">
        <div><p>ENGAGED RECIPIENTS</p><h2>互动达标客户</h2></div>
        <span>打开 ≥ {{ threshold }} 或 点击 ≥ {{ threshold }} · 共 {{ total }} 家 · 每页 20 条</span>
      </div>

      <el-table :data="items" v-loading="loading" empty-text="当前阈值下没有互动达标的客户" style="width: 100%">
        <el-table-column label="序号" width="70"><template #default="{ $index }">{{ seqOf($index) }}</template></el-table-column>
        <el-table-column prop="companyName" label="公司" min-width="180" show-overflow-tooltip />
        <el-table-column prop="contactName" label="联系人" width="110" show-overflow-tooltip />
        <el-table-column prop="email" label="邮箱" min-width="200" show-overflow-tooltip />
        <el-table-column prop="country" label="国家" width="100" show-overflow-tooltip />
        <el-table-column label="官网" min-width="170" show-overflow-tooltip>
          <template #default="{ row }">
            <a v-if="row.website" :href="row.website" target="_blank" rel="noopener">{{ row.website }}</a>
            <span v-else>—</span>
          </template>
        </el-table-column>
        <el-table-column prop="industryLabel" label="行业" min-width="170" show-overflow-tooltip>
          <template #default="{ row }">{{ row.industryLabel || '—' }}</template>
        </el-table-column>
        <el-table-column prop="phone" label="电话" width="140"><template #default="{ row }">{{ row.phone || '—' }}</template></el-table-column>
        <el-table-column label="LinkedIn" min-width="160" show-overflow-tooltip>
          <template #default="{ row }">
            <a v-if="row.linkedin" :href="row.linkedin" target="_blank" rel="noopener">{{ row.linkedin }}</a>
            <span v-else>—</span>
          </template>
        </el-table-column>
        <el-table-column prop="openCount" label="打开次数" width="90" align="center" />
        <el-table-column prop="clickCount" label="点击次数" width="90" align="center" />
        <el-table-column label="最近互动时间(UTC)" width="155"><template #default="{ row }">{{ formatTime(row.lastInteractionAt) }}</template></el-table-column>
        <el-table-column prop="customerSource" label="客户来源" width="95" align="center"><template #default="{ row }">{{ row.customerSource || '未知' }}</template></el-table-column>
        <el-table-column prop="ownerName" label="业务员" width="100" show-overflow-tooltip><template #default="{ row }">{{ row.ownerName || '—' }}</template></el-table-column>
        <el-table-column prop="deptName" label="部门" width="110" show-overflow-tooltip><template #default="{ row }">{{ row.deptName || '—' }}</template></el-table-column>
        <el-table-column prop="area" label="大区" width="95" show-overflow-tooltip><template #default="{ row }">{{ row.area || '—' }}</template></el-table-column>
        <el-table-column prop="customerId" label="孚盟客户ID" width="150" show-overflow-tooltip />
      </el-table>

      <div class="dv-pager">
        <el-pagination
          :current-page="page"
          :page-size="pageSize"
          :total="total"
          layout="total, prev, pager, next"
          @current-change="changePage"
        />
      </div>
    </section>
  </div>
</template>

<style scoped>
.developable-page { display:flex; flex-direction:column; gap:18px; }
.dv-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:2px; }
.dv-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.dv-heading h1 { margin:0 0 5px; font-size:27px; }
.dv-heading span { color:#71837b; font-size:16px; }
.heading-actions { display:flex; align-items:center; gap:11px; flex-wrap:wrap; justify-content:flex-end; }
.auto-sync { display:flex; align-items:center; gap:6px; color:#71837b; font-size:16px; }.auto-sync i { width:7px; height:7px; background:#25a574; border-radius:50%; box-shadow:0 0 0 5px #25a57416; }
.dv-alert { margin-bottom:2px; }
.dv-panel { min-width:0; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:15px; }
.panel-title { display:flex; align-items:center; justify-content:space-between; padding:18px 19px 14px; border-bottom:1px solid #edf2ef; }
.panel-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.panel-title h2 { margin:0; font-size:16px; }
.panel-title>span { color:#7e9087; font-size:16px; }
.dv-panel :deep(a) { color:#1c7f5c; text-decoration:none; word-break:break-all; }
.dv-panel :deep(a:hover) { text-decoration:underline; }
.dv-pager { display:flex; justify-content:flex-end; padding:14px 19px 17px; border-top:1px solid #edf2ef; }
</style>
