<script setup>
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { ArrowRight, Refresh, Search, User } from '@element-plus/icons-vue';
import { readStoredFilters, storeFilters } from '../persisted-filters.js';

const emit = defineEmits(['open-review']);

const customers = ref([]);
const total = ref(0);
const from = ref(0);
const loading = ref(false);
const error = ref('');
const selectedCustomer = ref(null);
const contacts = ref([]);
const contactsLoading = ref(false);
const drawerOpen = ref(false);
const pageSize = 50;

const filters = reactive(readStoredFilters('kulon-console:customers-filters', {
  query: '', scope: 'public', owner: 'all', country: 'all', industry: 'all', state: 'all', contact: 'all',
}));
const sort = reactive(readStoredFilters('kulon-console:customers-sort', { by: 'modified', direction: 'desc' }));

watch(filters, (value) => storeFilters('kulon-console:customers-filters', value), { deep: true });
watch(sort, (value) => storeFilters('kulon-console:customers-sort', value), { deep: true });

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

function text(value, fallback = '—') {
  const normalized = String(value ?? '').trim();
  return normalized || fallback;
}

function uniqueValues(field) {
  return [...new Set(customers.value.map((item) => String(item[field] || '').trim()).filter(Boolean))]
    .sort((left, right) => left.localeCompare(right, 'zh-CN', { numeric: true }));
}

const owners = computed(() => uniqueValues('ownerName'));
const countries = computed(() => uniqueValues('country'));
const industries = computed(() => uniqueValues('industry'));
const states = computed(() => {
  const map = new Map();
  customers.value.forEach((item) => {
    const id = String(item.customerStateId || '').trim();
    if (id) map.set(id, text(item.customerState, id));
  });
  return [...map.entries()].sort((left, right) => left[1].localeCompare(right[1], 'zh-CN'));
});

function customerIsEligible(customer) {
  return !['3', '5', '6'].includes(String(customer.customerStateId || '').trim());
}

function stateTone(customer) {
  if (customerIsEligible(customer)) return 'success';
  if (['5', '6'].includes(String(customer.customerStateId || ''))) return 'danger';
  return 'info';
}

const filteredCustomers = computed(() => {
  const query = filters.query.trim().toLowerCase();
  return customers.value.filter((customer) => {
    const haystack = [
      customer.companyName, customer.billCode, customer.ownerName, customer.country,
      customer.industry, customer.mainContactName, customer.mainContactEmail,
    ].filter(Boolean).join(' ').toLowerCase();
    if (query && !haystack.includes(query)) return false;
    if (filters.owner !== 'all' && customer.ownerName !== filters.owner) return false;
    if (filters.country !== 'all' && customer.country !== filters.country) return false;
    if (filters.industry !== 'all' && String(customer.industry) !== filters.industry) return false;
    if (filters.state === 'eligible' && !customerIsEligible(customer)) return false;
    if (filters.state === 'missing' && customer.customerStateId) return false;
    if (!['eligible', 'all', 'missing'].includes(filters.state) && String(customer.customerStateId) !== filters.state) return false;
    if (filters.contact === 'email' && !customer.mainContactEmail) return false;
    if (filters.contact === 'missing' && customer.mainContactEmail) return false;
    return true;
  });
});

const sortLabels = {
  modified: '最近更新', company: '公司', owner: '所属人', country: '国家', state: '状态',
  industry: '行业', contact: '联系人', lastTrack: '最后跟进',
};

const summaryText = computed(() => {
  const direction = sort.direction === 'asc' ? '升序' : '降序';
  return `显示 ${filteredCustomers.value.length} · 已加载 ${customers.value.length} · 实时总量 ${total.value.toLocaleString()} · ${sortLabels[sort.by]}${direction}`;
});

const emailContacts = computed(() => contacts.value.filter((item) => item.email));

async function loadCustomers({ reset = false } = {}) {
  if (loading.value) return;
  loading.value = true;
  error.value = '';
  if (reset) {
    from.value = 0;
    customers.value = [];
  }
  try {
    const query = new URLSearchParams({
      from: String(from.value), size: String(pageSize), scope: filters.scope,
      sortBy: sort.by, sortDirection: sort.direction,
    });
    const result = await request(`/api/customers?${query}`);
    total.value = Number(result.total || 0);
    const known = new Set(customers.value.map((item) => String(item.id)));
    const additions = (result.items || []).filter((item) => !known.has(String(item.id)));
    customers.value.push(...additions);
    from.value += (result.items || []).length;
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    loading.value = false;
  }
}

async function changeScope() {
  filters.owner = 'all';
  filters.country = 'all';
  filters.industry = 'all';
  filters.state = 'all';
  filters.contact = 'all';
  await loadCustomers({ reset: true });
}

async function toggleSort(field) {
  if (sort.by === field) sort.direction = sort.direction === 'asc' ? 'desc' : 'asc';
  else {
    sort.by = field;
    sort.direction = field === 'lastTrack' || field === 'modified' ? 'desc' : 'asc';
  }
  await loadCustomers({ reset: true });
}

function sortMark(field) {
  if (sort.by !== field) return '↕';
  return sort.direction === 'asc' ? '↑' : '↓';
}

async function openCustomer(customer) {
  selectedCustomer.value = customer;
  contacts.value = [];
  drawerOpen.value = true;
  contactsLoading.value = true;
  try {
    const result = await request(`/api/customers/${encodeURIComponent(customer.id)}/contacts`);
    contacts.value = result.items || [];
  } catch (loadError) {
    error.value = loadError.message;
  } finally {
    contactsLoading.value = false;
  }
}

function websiteUrl(value) {
  if (!value) return '';
  return /^https?:\/\//i.test(value) ? value : `https://${value}`;
}

function openReview() {
  if (!selectedCustomer.value || !emailContacts.value.length) return;
  drawerOpen.value = false;
  emit('open-review', selectedCustomer.value.id);
}

onMounted(() => loadCustomers({ reset: true }));
</script>

<template>
  <div class="customers-page">
    <div class="customers-heading">
      <div><p>孚盟 CRM</p><h1>孚盟客户池</h1><span>从孚盟读取客户与联系人，筛选后进入 AI 邮件分析。</span></div>
      <div class="heading-actions">
        <span class="customer-total"><b>{{ total.toLocaleString() }}</b> 实时客户总量</span>
        <el-button :icon="Refresh" :loading="loading" @click="loadCustomers({ reset: true })">同步孚盟</el-button>
      </div>
    </div>

    <el-alert v-if="error" :title="`客户数据读取失败：${error}`" type="error" :closable="false" show-icon class="customer-alert" />

    <section class="customer-filters">
      <el-input v-model="filters.query" :prefix-icon="Search" clearable placeholder="搜索公司、客户编号、联系人或邮箱" class="customer-search" />
      <el-select v-model="filters.scope" @change="changeScope"><el-option label="公海客户" value="public" /><el-option label="私海客户" value="private" /><el-option label="全部客户" value="all" /></el-select>
      <el-select v-model="filters.owner"><el-option label="全部所属人" value="all" /><el-option v-for="item in owners" :key="item" :label="item" :value="item" /></el-select>
      <el-select v-model="filters.country"><el-option label="全部国家/地区" value="all" /><el-option v-for="item in countries" :key="item" :label="item" :value="item" /></el-select>
      <el-select v-model="filters.industry"><el-option label="全部行业" value="all" /><el-option v-for="item in industries" :key="item" :label="item" :value="item" /></el-select>
      <el-select v-model="filters.state"><el-option label="全部客户状态" value="all" /><el-option label="可开发客户" value="eligible" /><el-option label="状态未填写" value="missing" /><el-option v-for="item in states" :key="item[0]" :label="item[1]" :value="item[0]" /></el-select>
      <el-select v-model="filters.contact"><el-option label="全部联系人" value="all" /><el-option label="已有主邮箱" value="email" /><el-option label="主邮箱待补充" value="missing" /></el-select>
    </section>

    <section class="customer-table-card" v-loading="loading && !customers.length" element-loading-text="正在读取孚盟客户">
      <div class="table-meta"><span>{{ summaryText }}</span><span>双击一行可查看客户详情</span></div>
      <div class="table-scroll">
        <table class="customer-table">
          <thead><tr>
            <th><button type="button" @click="toggleSort('company')">公司 <i>{{ sortMark('company') }}</i></button></th>
            <th><button type="button" @click="toggleSort('owner')">所属人 <i>{{ sortMark('owner') }}</i></button></th>
            <th><button type="button" @click="toggleSort('country')">国家/地区 <i>{{ sortMark('country') }}</i></button></th>
            <th><button type="button" @click="toggleSort('state')">状态 <i>{{ sortMark('state') }}</i></button></th>
            <th><button type="button" @click="toggleSort('industry')">行业 <i>{{ sortMark('industry') }}</i></button></th>
            <th><button type="button" @click="toggleSort('contact')">主联系人 <i>{{ sortMark('contact') }}</i></button></th>
            <th><button type="button" @click="toggleSort('lastTrack')">最后跟进 <i>{{ sortMark('lastTrack') }}</i></button></th>
            <th aria-label="操作"></th>
          </tr></thead>
          <tbody>
            <tr v-for="customer in filteredCustomers" :key="customer.id" @dblclick="openCustomer(customer)">
              <td class="company-cell"><strong>{{ text(customer.companyName, '未命名客户') }}</strong><small>{{ text(customer.billCode, customer.id) }}</small></td>
              <td>{{ text(customer.ownerName) }}</td><td>{{ text(customer.country || customer.countryId) }}</td>
              <td><el-tag :type="stateTone(customer)" size="small" effect="light" round>{{ text(customer.customerState || customer.customerStateId, '未填写') }}</el-tag></td>
              <td>{{ text(customer.industry) }}</td>
              <td class="contact-cell"><strong>{{ text(customer.mainContactName, '未填写') }}</strong><small>{{ text(customer.mainContactEmail, '主邮箱待补充') }}</small></td>
              <td>{{ text(customer.lastTrackDate) }}</td>
              <td><button type="button" class="row-open" :aria-label="`查看 ${customer.companyName}`" @click="openCustomer(customer)"><el-icon><ArrowRight /></el-icon></button></td>
            </tr>
          </tbody>
        </table>
      </div>
      <el-empty v-if="!loading && !filteredCustomers.length" description="没有符合当前筛选条件的客户" :image-size="64" />
      <div class="table-footer">
        <span>已加载 {{ customers.length }} / {{ total.toLocaleString() }}</span>
        <el-button :loading="loading" :disabled="customers.length >= total" @click="loadCustomers()">{{ customers.length >= total ? '已加载全部' : '继续加载 50 条' }}</el-button>
      </div>
    </section>

    <el-drawer v-model="drawerOpen" :title="selectedCustomer?.companyName || '客户详情'" size="520px">
      <template v-if="selectedCustomer">
        <div class="drawer-code"><el-icon><User /></el-icon><span>{{ text(selectedCustomer.billCode, selectedCustomer.id) }}</span></div>
        <a v-if="selectedCustomer.website" class="customer-website" :href="websiteUrl(selectedCustomer.website)" target="_blank" rel="noreferrer">{{ selectedCustomer.website }} ↗</a>
        <dl class="customer-facts">
          <div><dt>所属人</dt><dd>{{ text(selectedCustomer.ownerName) }}</dd></div>
          <div><dt>国家/地区</dt><dd>{{ text(selectedCustomer.country || selectedCustomer.countryId) }}</dd></div>
          <div><dt>客户状态</dt><dd>{{ text(selectedCustomer.customerState || selectedCustomer.customerStateId, '未填写') }}</dd></div>
          <div><dt>行业</dt><dd>{{ text(selectedCustomer.industry) }}</dd></div>
          <div class="wide"><dt>最后跟进</dt><dd>{{ text(selectedCustomer.lastTrackDate) }}</dd></div>
        </dl>
        <div class="contacts-heading"><div><p>CONTACTS</p><h3>联系人</h3></div><el-tag type="success" effect="light">{{ emailContacts.length }} 个可用邮箱</el-tag></div>
        <div v-loading="contactsLoading" class="contact-list">
          <article v-for="contact in contacts" :key="contact.id" :class="{ primary: contact.primary }">
            <div><strong>{{ text(contact.name, '未命名联系人') }}</strong><span>{{ text(contact.email, '无邮箱') }}</span></div>
            <small>{{ [contact.jobRole, contact.primary ? '主联系人' : '', contact.emailSource === 'fumeng_contact' ? '孚盟邮箱' : ''].filter(Boolean).join(' · ') || '联系人资料待补充' }}</small>
          </article>
          <el-empty v-if="!contactsLoading && !contacts.length" description="没有可用联系人，请先在孚盟补充" :image-size="56" />
        </div>
        <div class="drawer-actions">
          <span v-if="!emailContacts.length">需要至少一个带邮箱的联系人</span>
          <el-button type="primary" :icon="ArrowRight" :disabled="!emailContacts.length" @click="openReview">进入 AI 分析</el-button>
        </div>
      </template>
    </el-drawer>
  </div>
</template>

<style scoped>
.customers-page { width:calc(100% - 32px); margin:0 auto; padding:27px 0 54px; }
.customers-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:18px; }
.customers-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.customers-heading h1 { margin:0 0 5px; color:#18332b; font-size:25px; }.customers-heading span { color:#71837b; font-size:16px; }
.heading-actions { display:flex; align-items:center; gap:10px; }.customer-total { padding:9px 13px; background:#e7f3ed; border-radius:9px; }.customer-total b { margin-right:5px; color:#146348; font-size:16px; }
.customer-alert { margin-bottom:14px; }.customer-filters { display:grid; grid-template-columns:minmax(280px,1.6fr) repeat(6,minmax(130px,1fr)); gap:9px; padding:15px; background:#fff; border:1px solid #dce7e1; border-radius:14px 14px 0 0; }.customer-search { min-width:0; }
.customer-table-card { min-height:430px; background:#fff; border:1px solid #dce7e1; border-top:0; border-radius:0 0 14px 14px; overflow:hidden; }.table-meta { display:flex; justify-content:space-between; padding:12px 16px; color:#778a81; background:#f8faf9; border-bottom:1px solid #e8efeb; font-size:16px; }
.table-scroll { overflow:auto; }.customer-table { width:100%; min-width:1050px; border-collapse:collapse; table-layout:fixed; }.customer-table th { height:42px; padding:0 13px; color:#63776e; background:#fbfcfb; border-bottom:1px solid #e5ece8; text-align:left; }.customer-table th:nth-child(1) { width:19%; }.customer-table th:nth-child(2) { width:10%; }.customer-table th:nth-child(3) { width:10%; }.customer-table th:nth-child(4) { width:10%; }.customer-table th:nth-child(5) { width:13%; }.customer-table th:nth-child(6) { width:19%; }.customer-table th:nth-child(7) { width:13%; }.customer-table th:nth-child(8) { width:50px; }
.customer-table th button { display:flex; align-items:center; gap:5px; padding:0; color:inherit; background:none; border:0; font-size:16px; font-weight:750; cursor:pointer; }.customer-table th button:hover { color:#147558; }.customer-table th i { color:#2e8a68; font-style:normal; }
.customer-table td { height:62px; padding:10px 13px; color:#3f554c; border-bottom:1px solid #edf2ef; font-size:16px; vertical-align:middle; }.customer-table tbody tr { cursor:default; transition:.15s; }.customer-table tbody tr:hover { background:#f5faf7; }.company-cell strong,.company-cell small,.contact-cell strong,.contact-cell small { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.company-cell strong,.contact-cell strong { color:#173e31; font-size:16px; }.company-cell small,.contact-cell small { margin-top:4px; color:#86978f; font-size:16px; }
.row-open { width:29px; height:29px; display:grid; place-items:center; color:#176b4d; background:#e8f3ed; border:0; border-radius:8px; cursor:pointer; }.row-open:hover { color:#fff; background:#176b4d; }.table-footer { display:flex; align-items:center; justify-content:space-between; padding:13px 16px; color:#778a81; background:#fbfcfb; font-size:16px; }
.drawer-code { display:flex; align-items:center; gap:7px; color:#6c8177; font-size:16px; }.drawer-code .el-icon { color:#177154; }.customer-website { display:block; margin-top:9px; color:#167354; font-size:16px; word-break:break-all; }.customer-facts { display:grid; grid-template-columns:1fr 1fr; gap:1px; margin:18px 0; padding:1px; background:#e1eae5; border-radius:10px; overflow:hidden; }.customer-facts div { padding:13px; background:#f8faf9; }.customer-facts .wide { grid-column:1/-1; }.customer-facts dt,.customer-facts dd { margin:0; }.customer-facts dt { color:#7b8d84; font-size:16px; }.customer-facts dd { margin-top:5px; color:#26483d; font-size:16px; font-weight:700; }
.contacts-heading { display:flex; align-items:center; justify-content:space-between; padding-bottom:11px; border-bottom:1px solid #e7eeea; }.contacts-heading p { margin:0 0 3px; color:#7b8d84; font-size:16px; font-weight:800; letter-spacing:.14em; }.contacts-heading h3 { margin:0; font-size:16px; }.contact-list { min-height:110px; }.contact-list article { padding:12px 2px; border-bottom:1px solid #edf2ef; }.contact-list article > div { display:flex; justify-content:space-between; gap:12px; }.contact-list strong { color:#25493c; font-size:16px; }.contact-list span { color:#526b61; font-size:16px; }.contact-list small { display:block; margin-top:5px; color:#84958d; font-size:16px; }.contact-list article.primary { border-left:3px solid #42a47d; padding-left:10px; }.drawer-actions { display:flex; align-items:center; justify-content:flex-end; gap:12px; margin-top:18px; padding-top:15px; border-top:1px solid #e4ece8; }.drawer-actions span { margin-right:auto; color:#a06c35; font-size:16px; }
@media (max-width:1400px) { .customer-filters { grid-template-columns:minmax(280px,2fr) repeat(3,1fr); }.customers-page { width:calc(100% - 36px); } }
</style>
