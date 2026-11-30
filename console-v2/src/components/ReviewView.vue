<script setup>
import { computed, onMounted, ref, watch } from 'vue';
import { ArrowLeft, CircleCheck, MagicStick, Promotion, WarningFilled } from '@element-plus/icons-vue';

const props = defineProps({
  customerId: { type: String, default: '' },
  health: { type: Object, default: () => ({}) },
});
const emit = defineEmits(['choose-customer', 'refresh']);

const customer = ref(null);
const contacts = ref([]);
const selectedContactId = ref('');
const signature = ref({ teamName: 'MEAN WELL KULON TEAM', email: 'marketing@kulon.com', website: 'https://meanwell-led.com/', websiteLabel: 'meanwell-led.com' });
const loadingCustomer = ref(false);
const generating = ref(false);
const queueing = ref(false);
const researchWebsite = ref(false);
const bundle = ref(null);
const emailSubject = ref('');
const emailBody = ref('');
const notice = ref({ type: 'success', text: '' });

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store', ...options,
    headers: { ...(options.body ? { 'content-type': 'application/json' } : {}), ...(options.headers || {}) },
  });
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

const availableContacts = computed(() => contacts.value.filter((item) => item.email));
const selectedContact = computed(() => contacts.value.find((item) => String(item.id) === String(selectedContactId.value)) || null);
const draft = computed(() => bundle.value?.draft || null);
const warnings = computed(() => [...(draft.value?.riskFlags || []), ...(draft.value?.compliance?.issues || [])]);
const controlled = computed(() => Boolean(props.health?.capabilities?.controlledSending));
const canGenerate = computed(() => Boolean(customer.value && selectedContact.value?.email && props.health?.capabilities?.openai));
const canQueue = computed(() => Boolean(bundle.value && emailSubject.value.trim() && emailBody.value.trim()
  && (controlled.value || props.health?.capabilities?.feishu)));

function setNotice(message, type = 'success') {
  notice.value = { text: message, type };
}

async function loadSelection() {
  bundle.value = null;
  customer.value = null;
  contacts.value = [];
  selectedContactId.value = '';
  notice.value.text = '';
  if (!props.customerId) return;
  loadingCustomer.value = true;
  try {
    const [customerResult, contactsResult] = await Promise.all([
      request(`/api/customers/${encodeURIComponent(props.customerId)}`),
      request(`/api/customers/${encodeURIComponent(props.customerId)}/contacts`),
    ]);
    customer.value = customerResult.customer;
    contacts.value = contactsResult.items || [];
    const preferred = contacts.value.find((item) => String(item.id) === String(customer.value?.mainContactId) && item.email)
      || contacts.value.find((item) => item.primary && item.email)
      || contacts.value.find((item) => item.email);
    selectedContactId.value = preferred?.id || '';
    if (!preferred) setNotice('这个客户没有带邮箱的联系人，请先在孚盟补充', 'warning');
  } catch (error) {
    setNotice(`客户资料读取失败：${error.message}`, 'error');
  } finally {
    loadingCustomer.value = false;
  }
}

async function loadSignature() {
  try {
    const result = await request('/api/email/signature');
    signature.value = result.signature || signature.value;
  } catch {
    // Public fallback is intentionally kept visible when the signature endpoint is unavailable.
  }
}

async function generateDraft() {
  if (!canGenerate.value) return;
  generating.value = true;
  bundle.value = null;
  notice.value.text = '';
  try {
    const result = await request('/api/drafts/generate', {
      method: 'POST',
      body: JSON.stringify({
        customerId: customer.value.id,
        contactId: selectedContact.value.id,
        researchWebsite: researchWebsite.value,
      }),
    });
    bundle.value = result;
    emailSubject.value = result.draft?.emailSubject || '';
    emailBody.value = result.draft?.emailBody || '';
    setNotice('AI 草稿已生成，请核对分析结果和邮件内容');
  } catch (error) {
    setNotice(`草稿生成失败：${error.message}`, 'error');
  } finally {
    generating.value = false;
  }
}

async function queueDraft() {
  if (!canQueue.value || queueing.value) return;
  queueing.value = true;
  notice.value.text = '';
  try {
    const updatedDraft = { ...bundle.value.draft, emailSubject: emailSubject.value.trim(), emailBody: emailBody.value.trim() };
    if (controlled.value) {
      const result = await request('/api/marketing/controlled-queue', {
        method: 'POST',
        body: JSON.stringify({ customerId: customer.value.id, contactId: selectedContact.value?.id, draft: updatedDraft }),
      });
      setNotice(`已加入待批准队列 ${result.job?.id || ''}`);
    } else {
      const result = await request('/api/feishu/drafts', {
        method: 'POST',
        body: JSON.stringify({ ...bundle.value, draft: updatedDraft }),
      });
      setNotice(`已写入飞书并进入队列 ${result.record?.record_id || result.record?.recordId || ''}`);
    }
    bundle.value = { ...bundle.value, draft: updatedDraft };
    emit('refresh');
  } catch (error) {
    setNotice(`排队失败：${error.message}`, 'error');
  } finally {
    queueing.value = false;
  }
}

watch(() => props.customerId, loadSelection);
onMounted(() => Promise.all([loadSelection(), loadSignature()]));
</script>

<template>
  <div class="review-page" v-loading="loadingCustomer" element-loading-text="正在读取客户资料">
    <div class="review-heading">
      <div><p>单客户预览</p><h1>AI 草稿预览</h1><span>临时查看、编辑单封邮件；自动营销主流程无需逐条操作。</span></div>
      <el-tag type="success" effect="light" round>{{ health?.model || '模型待配置' }}</el-tag>
    </div>

    <el-alert v-if="notice.text" :title="notice.text" :type="notice.type" :closable="false" show-icon class="review-alert" />

    <section v-if="!customerId && !loadingCustomer" class="review-empty">
      <span><el-icon><MagicStick /></el-icon></span><h2>还没有选择客户</h2>
      <p>从孚盟客户池选择一家公司，核对联系人后再生成开发信。</p>
      <el-button type="primary" @click="emit('choose-customer')">进入孚盟客户池</el-button>
    </section>

    <template v-else-if="customer">
      <section class="review-context">
        <div class="context-heading"><div><p>CURRENT CUSTOMER</p><h2>{{ text(customer.companyName, '未命名客户') }}</h2></div><el-button text :icon="ArrowLeft" @click="emit('choose-customer')">更换客户</el-button></div>
        <div class="customer-fact-strip">
          <div><span>所属人</span><strong>{{ text(customer.ownerName) }}</strong></div>
          <div><span>国家/地区</span><strong>{{ text(customer.country || customer.countryId) }}</strong></div>
          <div><span>客户状态</span><strong>{{ text(customer.customerState || customer.customerStateId, '未填写') }}</strong></div>
          <div><span>行业</span><strong>{{ text(customer.industry) }}</strong></div>
          <div><span>官网</span><strong>{{ text(customer.website) }}</strong></div>
        </div>
        <div class="contact-controls">
          <label><span>收件联系人</span><el-select v-model="selectedContactId" placeholder="请选择带邮箱的联系人">
            <el-option v-for="contact in availableContacts" :key="contact.id" :label="`${text(contact.name, '未命名')} · ${text(contact.jobRole, '职位待补充')} · ${contact.email}`" :value="contact.id" />
          </el-select></label>
          <label v-if="health?.capabilities?.webSearch" class="research-check"><input v-model="researchWebsite" type="checkbox" /><span>允许 AI 研究客户官网</span></label>
          <el-button type="primary" :icon="MagicStick" :loading="generating" :disabled="!canGenerate" @click="generateDraft">生成 AI 草稿</el-button>
        </div>
        <p v-if="!availableContacts.length" class="contact-warning">当前客户没有带邮箱的联系人，请先在孚盟补充。</p>
      </section>

      <section v-if="generating" class="draft-loading-card">
        <span class="draft-spinner"></span><div><strong>AI 正在准备客户分析</strong><small>生成客户画像、产品建议和首封邮件</small></div>
      </section>

      <div v-if="draft" class="draft-layout">
        <aside class="analysis-panel">
          <div class="qualification" :class="draft.qualified ? 'qualified' : 'paused'">
            <el-icon><CircleCheck v-if="draft.qualified" /><WarningFilled v-else /></el-icon>
            <span>{{ draft.qualified ? '建议开发' : '建议暂缓' }}</span>
            <h3>{{ draft.qualified ? '可进入自动发送队列' : '暂不进入发送队列' }}</h3>
            <p>{{ text(draft.qualificationReason) }}</p>
          </div>
          <dl class="profile-facts">
            <div><dt>国家 / 区域</dt><dd>{{ text(draft.country) }} / {{ text(draft.region) }}</dd></div>
            <div><dt>行业</dt><dd>{{ text(draft.industry) }}</dd></div>
            <div><dt>客户类型</dt><dd>{{ text(draft.customerType) }}</dd></div>
          </dl>
          <section class="analysis-section"><p>CUSTOMER PROFILE</p><h3>客户画像</h3><div>{{ text(draft.customerProfile) }}</div></section>
          <section class="analysis-section"><p>RECOMMENDATIONS</p><h3>推荐产品</h3>
            <article v-for="(product, index) in draft.recommendedProducts || []" :key="`${product.name}-${index}`"><strong>{{ text(product.name) }}</strong><span>{{ text(product.reason) }}</span></article>
          </section>
          <section class="analysis-section"><p>QUALITY CHECK</p><h3>风险检查</h3>
            <div v-if="!warnings.length" class="quality-ok"><el-icon><CircleCheck /></el-icon>自动质检未发现明显风险</div>
            <div v-for="(warning, index) in warnings" :key="index" class="quality-warning"><el-icon><WarningFilled /></el-icon>{{ warning }}</div>
          </section>
        </aside>

        <section class="email-editor">
          <div class="editor-heading"><div><p>EMAIL DRAFT</p><h2>首封轻量开发信</h2></div><el-tag effect="plain">{{ draft.debug?.model || health?.model || 'AI' }}</el-tag></div>
          <label><span>邮件主题</span><el-input v-model="emailSubject" /></label>
          <label><span>邮件正文</span><el-input v-model="emailBody" type="textarea" :rows="12" resize="vertical" /></label>
          <div class="mail-preview">
            <div class="mail-subject"><span>Subject</span><strong>{{ emailSubject || 'Untitled email' }}</strong></div>
            <div class="mail-message">{{ emailBody }}</div>
            <div class="mail-signature"><strong>{{ signature.teamName }}</strong><span>Email <a :href="`mailto:${signature.email}`">{{ signature.email }}</a></span><span>Website <a :href="signature.website" target="_blank" rel="noreferrer">{{ signature.websiteLabel }}</a></span></div>
          </div>
          <div class="editor-actions"><span>{{ controlled ? '审核后加入待批准队列' : '确认后写入飞书并排队' }}</span><el-button type="primary" :icon="Promotion" :loading="queueing" :disabled="!canQueue" @click="queueDraft">{{ controlled ? '加入待批准队列' : '写入飞书并排队' }}</el-button></div>
        </section>
      </div>
    </template>
  </div>
</template>

<style scoped>
.review-page { width:calc(100% - 32px); min-height:calc(100vh - 66px); margin:0 auto; padding:27px 0 54px; }
.review-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:24px; margin-bottom:18px; }.review-heading p,.context-heading p,.editor-heading p,.analysis-section>p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }.review-heading h1 { margin:0 0 5px; font-size:25px; }.review-heading span { color:#71837b; font-size:16px; }.review-alert { margin-bottom:14px; }
.review-empty { min-height:430px; display:flex; flex-direction:column; align-items:center; justify-content:center; padding:40px; background:#fff; border:1px solid #dce7e1; border-radius:15px; text-align:center; }.review-empty>span { width:56px; height:56px; display:grid; place-items:center; color:#167354; background:#e8f4ee; border-radius:16px; font-size:25px; }.review-empty h2 { margin:17px 0 6px; font-size:18px; }.review-empty p { margin:0 0 18px; color:#7c8d85; font-size:16px; }
.review-context { padding:20px; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.context-heading { display:flex; align-items:center; justify-content:space-between; }.context-heading h2 { margin:0; font-size:18px; }.customer-fact-strip { display:grid; grid-template-columns:repeat(5,1fr); gap:1px; margin:16px 0; padding:1px; overflow:hidden; background:#dfe9e4; border-radius:10px; }.customer-fact-strip div { min-width:0; padding:12px 13px; background:#f8faf9; }.customer-fact-strip span,.customer-fact-strip strong { display:block; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }.customer-fact-strip span { color:#7c8e85; font-size:16px; }.customer-fact-strip strong { margin-top:5px; color:#25483c; font-size:16px; }
.contact-controls { display:grid; grid-template-columns:minmax(360px,1fr) auto auto; align-items:end; gap:12px; padding-top:15px; border-top:1px solid #ebf0ed; }.contact-controls>label:first-child { display:grid; gap:7px; color:#667b71; font-size:16px; }.research-check { height:32px; display:flex; align-items:center; gap:7px; color:#61766d; font-size:16px; }.research-check input { accent-color:#147558; }.contact-warning { margin:11px 0 0; color:#aa7131; font-size:16px; }
.draft-loading-card { display:flex; align-items:center; justify-content:center; gap:15px; min-height:130px; margin-top:15px; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.draft-spinner { width:30px; height:30px; border:3px solid #dceae3; border-top-color:#18825e; border-radius:50%; animation:spin .8s linear infinite; }.draft-loading-card strong,.draft-loading-card small { display:block; }.draft-loading-card strong { font-size:16px; }.draft-loading-card small { margin-top:5px; color:#7a8d84; font-size:16px; }@keyframes spin{to{transform:rotate(360deg)}}
.draft-layout { display:grid; grid-template-columns:minmax(330px,.78fr) minmax(600px,1.45fr); gap:15px; margin-top:15px; }.analysis-panel,.email-editor { min-width:0; padding:20px; background:#fff; border:1px solid #dce7e1; border-radius:15px; }.qualification { padding:16px; border-radius:11px; }.qualification.qualified { color:#145c45; background:#eaf6f0; }.qualification.paused { color:#8a5c25; background:#fff4e4; }.qualification>.el-icon { float:left; margin:1px 8px 0 0; font-size:17px; }.qualification>span { font-size:16px; font-weight:800; }.qualification h3 { margin:7px 0 6px; font-size:16px; }.qualification p { margin:0; font-size:16px; line-height:1.6; }
.profile-facts { display:grid; grid-template-columns:repeat(3,1fr); gap:1px; margin:13px 0; padding:1px; background:#e1eae5; border-radius:9px; overflow:hidden; }.profile-facts div { padding:11px; background:#f9fbfa; }.profile-facts dt { color:#7d8f86; font-size:16px; }.profile-facts dd { margin:5px 0 0; color:#294b3f; font-size:16px; font-weight:700; }.analysis-section { padding:15px 1px; border-top:1px solid #edf2ef; }.analysis-section h3 { margin:0 0 9px; font-size:16px; }.analysis-section>div:not(.quality-ok):not(.quality-warning) { color:#53675e; font-size:16px; line-height:1.65; }.analysis-section article { padding:10px; background:#f7faf8; border-radius:8px; margin-top:7px; }.analysis-section article strong,.analysis-section article span { display:block; }.analysis-section article strong { font-size:16px; }.analysis-section article span { margin-top:4px; color:#6e8078; font-size:16px; line-height:1.5; }.quality-ok,.quality-warning { display:flex; gap:7px; margin-top:7px; padding:9px; font-size:16px; line-height:1.5; border-left:3px solid; }.quality-ok { color:#176a4e; background:#eaf6f0; border-color:#34a579; }.quality-warning { color:#9a5b3e; background:#fff0e9; border-color:#dc7d53; }
.editor-heading { display:flex; align-items:flex-start; justify-content:space-between; margin-bottom:16px; }.editor-heading h2 { margin:0; font-size:17px; }.email-editor>label { display:grid; gap:7px; margin-top:13px; color:#5e746a; font-size:16px; }.mail-preview { margin-top:16px; overflow:hidden; background:#f9faf9; border:1px solid #dfe7e3; border-radius:11px; }.mail-subject { display:grid; grid-template-columns:60px 1fr; gap:10px; padding:12px 15px; background:#f0f4f2; border-bottom:1px solid #dfe7e3; }.mail-subject span { color:#809188; font-size:16px; }.mail-subject strong { font-size:16px; }.mail-message { min-height:150px; padding:18px; color:#3f554c; font-size:16px; line-height:1.75; white-space:pre-wrap; }.mail-signature { display:grid; gap:4px; margin:0 18px 18px; padding:12px 14px; color:#5f7269; background:#fff; border-left:3px solid #1c8260; font-size:16px; }.mail-signature strong { color:#174c3d; font-size:16px; }.mail-signature a { color:#147558; }.editor-actions { display:flex; align-items:center; justify-content:space-between; gap:14px; margin-top:16px; padding-top:15px; border-top:1px solid #e8efeb; }.editor-actions span { color:#768981; font-size:16px; }
@media (max-width:1280px) { .review-page { width:calc(100% - 36px); }.draft-layout { grid-template-columns:1fr; }.customer-fact-strip { grid-template-columns:repeat(3,1fr); } }
</style>
