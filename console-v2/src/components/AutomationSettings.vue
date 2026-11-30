<script setup>
import { computed, onMounted, reactive, ref } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Connection, Lock, Message, Promotion, Refresh, Setting } from '@element-plus/icons-vue';

const props = defineProps({
  health: { type: Object, default: () => ({}) },
});
const emit = defineEmits(['refresh']);

const loading = ref(true);
const saving = ref('');
const notice = ref({ type: 'success', text: '' });
const adminToken = ref('');
const relay = ref({});
const mimo = ref({});
const mailbox = ref({});
const completion = ref({});
const marketing = ref({});

const marketingForm = reactive({ dailyCompanyLimit: 300, dailyCandidateLimit: 50, enabled: false, researchEnabled: false, sendingEnabled: false, websiteFallbackEnabled: true, webSearchFallbackEnabled: false, fumengEnhancedFlow: false, fumengDailyEmailLimit: 50, aiLeadDailyEmailLimit: 250 });
const completionForm = reactive({ enabled: false, dailyLimit: 100 });
const relayForm = reactive({ baseUrl: '', model: '', apiStyle: 'chat_completions', reasoningEffort: 'low', webSearchEnabled: false, apiKey: '' });
const mimoForm = reactive({ baseUrl: 'https://token-plan-cn.xiaomimimo.com/v1', model: 'mimo-v2.6-pro', enabled: false, apiKey: '' });
const mailboxForm = reactive({ host: 'imap.qiye.aliyun.com', port: 993, username: '', folder: 'INBOX', secure: true, enabled: false, password: '' });
const passwordForm = reactive({ currentPassword: '', newPassword: '', confirmPassword: '' });

function headers() {
  return adminToken.value.trim() ? { 'x-settings-token': adminToken.value.trim() } : {};
}

async function request(path, options = {}) {
  const response = await fetch(path, {
    cache: 'no-store',
    ...options,
    headers: {
      ...(options.body ? { 'content-type': 'application/json' } : {}),
      ...headers(),
      ...(options.headers || {}),
    },
  });
  const body = await response.json().catch(() => ({}));
  // 仅"登录失效"才跳登录页（2026-10-31 更正：此前一切 401 都被当成登录失效，
  // 局域网访问缺配置令牌时误跳 /login.html，观感是"点击设置就重新进入系统"）
  if (response.status === 401 && body.error?.code === 'WEB_LOGIN_REQUIRED') {
    window.location.replace('/login.html');
    throw new Error('登录已失效');
  }
  if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body;
}

function setNotice(text, type = 'success') {
  notice.value = { text, type };
}

function validateIntField(value, min, max, label) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    ElMessage.error(`${label}必须是 ${min}-${max} 的整数，本次未保存`);
    return null;
  }
  return parsed;
}

function applyMarketing(data) {
  marketing.value = data || {};
  marketingForm.dailyCompanyLimit = Number(data?.dailyCompanyLimit || 300);
  marketingForm.dailyCandidateLimit = Number(data?.dailyCandidateLimit || 50);
  marketingForm.enabled = data?.enabled !== false;
  marketingForm.researchEnabled = data?.researchEnabled !== false;
  marketingForm.sendingEnabled = data?.sendingEnabled === true;
  marketingForm.websiteFallbackEnabled = data?.websiteFallbackEnabled !== false;
  marketingForm.webSearchFallbackEnabled = data?.webSearchFallbackEnabled === true;
  marketingForm.fumengEnhancedFlow = data?.fumengEnhancedFlow === true;
  marketingForm.fumengDailyEmailLimit = Number(data?.fumengDailyEmailLimit || 50);
  marketingForm.aiLeadDailyEmailLimit = Number(data?.aiLeadDailyEmailLimit || 250);
}

function applyCompletion(data) {
  completion.value = data || {};
  completionForm.enabled = Boolean(data?.enabled);
  completionForm.dailyLimit = Number(data?.dailyLimit || 100);
}

function applyRelay(data) {
  relay.value = data || {};
  Object.assign(relayForm, {
    baseUrl: data?.baseUrl || '', model: data?.model || '',
    apiStyle: data?.apiStyle || 'chat_completions',
    reasoningEffort: data?.reasoningEffort || 'low',
    webSearchEnabled: Boolean(data?.webSearchEnabled), apiKey: '',
  });
}

function applyMimo(data) {
  mimo.value = data || {};
  Object.assign(mimoForm, {
    baseUrl: data?.baseUrl || 'https://token-plan-cn.xiaomimimo.com/v1',
    model: data?.model || 'mimo-v2.6-pro', enabled: data?.enabled === true, apiKey: '',
  });
}

function applyMailbox(data) {
  mailbox.value = data || {};
  Object.assign(mailboxForm, {
    host: data?.host || 'imap.qiye.aliyun.com', port: Number(data?.port || 993),
    username: data?.username || '', folder: data?.folder || 'INBOX',
    secure: data?.secure !== false, enabled: data?.enabled === true, password: '',
  });
}

async function loadAll() {
  loading.value = true;
  notice.value.text = '';
  const calls = [
    request('/api/settings/marketing'), request('/api/completion'), request('/api/settings/relay'),
    request('/api/settings/mimo'), request('/api/settings/mailbox'),
  ];
  const results = await Promise.allSettled(calls);
  const apply = [applyMarketing, applyCompletion, applyRelay, applyMimo, applyMailbox];
  results.forEach((result, index) => {
    if (result.status === 'fulfilled') apply[index](result.value);
  });
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) setNotice(`部分设置读取失败：${failed.reason.message}`, 'error');
  loading.value = false;
}

async function saveMarketing(patch, message) {
  const dailyCompanyLimit = validateIntField(marketingForm.dailyCompanyLimit, 1, 300, '每日入队公司上限');
  if (dailyCompanyLimit === null) return;
  const dailyCandidateLimit = validateIntField(marketingForm.dailyCandidateLimit, 1, 300, '每日取客背调上限');
  if (dailyCandidateLimit === null) return;
  saving.value = 'marketing';
  try {
    const data = await request('/api/settings/marketing', {
      method: 'PUT',
      body: JSON.stringify({
        dailyCompanyLimit,
        dailyCandidateLimit,
        enabled: marketingForm.enabled,
        researchEnabled: marketingForm.researchEnabled,
        sendingEnabled: marketingForm.sendingEnabled,
        websiteFallbackEnabled: marketingForm.websiteFallbackEnabled,
        webSearchFallbackEnabled: marketingForm.webSearchFallbackEnabled,
        fumengEnhancedFlow: marketingForm.fumengEnhancedFlow,
        fumengDailyEmailLimit: marketingForm.fumengDailyEmailLimit,
        aiLeadDailyEmailLimit: marketingForm.aiLeadDailyEmailLimit,
        ...patch,
      }),
    });
    applyMarketing(data);
    setNotice(message);
    ElMessage.success(`${message}（公司 ${data.dailyCompanyLimit} / 取客 ${data.dailyCandidateLimit}）`);
    emit('refresh');
  } catch (error) {
    // 失败时不回读覆盖，保留用户已输入的数字，仅提示原因
    setNotice(error.message, 'error');
    ElMessage.error(`保存失败：${error.message}（输入值已保留）`);
  } finally { saving.value = ''; }
}

async function saveCompletion() {
  const dailyLimit = validateIntField(completionForm.dailyLimit, 1, 300, '每日补全上限');
  if (dailyLimit === null) return;
  saving.value = 'completion';
  try {
    await request('/api/settings/marketing', {
      method: 'PUT', body: JSON.stringify({ completionEnabled: completionForm.enabled, dailyCompletionLimit: dailyLimit }),
    });
    applyCompletion(await request('/api/completion'));
    setNotice('自动补全设置已保存');
    ElMessage.success(`自动补全设置已保存（每日上限 ${dailyLimit}）`);
    emit('refresh');
  } catch (error) {
    setNotice(error.message, 'error');
    ElMessage.error(`保存失败：${error.message}（输入值已保留）`);
  }
  finally { saving.value = ''; }
}

// 发送配额 50:250（2026-11-14 拍板）：孚盟/ai获客每日发信上限，按来源分账互不挤占。
async function saveEmailQuotas() {
  const fumengDailyEmailLimit = validateIntField(marketingForm.fumengDailyEmailLimit, 1, 300, '孚盟每日发送上限');
  if (fumengDailyEmailLimit === null) return;
  const aiLeadDailyEmailLimit = validateIntField(marketingForm.aiLeadDailyEmailLimit, 1, 300, 'ai获客每日发送上限');
  if (aiLeadDailyEmailLimit === null) return;
  saving.value = 'email-quotas';
  try {
    const data = await request('/api/settings/marketing', {
      method: 'PUT',
      body: JSON.stringify({ fumengDailyEmailLimit, aiLeadDailyEmailLimit }),
    });
    applyMarketing(data);
    setNotice('发送配额已保存');
    ElMessage.success(`发送配额已保存（孚盟 ${data.fumengDailyEmailLimit} / ai获客 ${data.aiLeadDailyEmailLimit}）`);
    emit('refresh');
  } catch (error) {
    setNotice(error.message, 'error');
    ElMessage.error(`保存失败：${error.message}（输入值已保留）`);
  } finally { saving.value = ''; }
}

async function saveRelay() {
  saving.value = 'relay';
  try {
    const body = { ...relayForm };
    if (!body.apiKey) delete body.apiKey;
    applyRelay(await request('/api/settings/relay', { method: 'PUT', body: JSON.stringify(body) }));
    setNotice('AI 中转站设置已保存');
    emit('refresh');
  } catch (error) { setNotice(error.message, 'error'); }
  finally { saving.value = ''; }
}

async function saveMimo() {
  saving.value = 'mimo';
  const desiredEnabled = mimoForm.enabled;
  try {
    if (mimoForm.apiKey) {
      try {
        await ElMessageBox.confirm(
          `将替换现有 AI模型 APIKey（${mimo.value.apiKey || '未配置'}），确认继续？`,
          '替换 API Key',
          { type: 'warning', confirmButtonText: '确认替换', cancelButtonText: '取消' },
        );
      } catch {
        saving.value = '';
        return;
      }
    }
    // 第一步：只保存连接配置，绝不提前改动识别开关
    const body = { baseUrl: mimoForm.baseUrl, model: mimoForm.model };
    if (mimoForm.apiKey) body.apiKey = mimoForm.apiKey;
    await request('/api/settings/mimo', { method: 'PUT', body: JSON.stringify(body) });
    // 第二步：无论开关状态如何，永远先跑连接测试
    const tested = await request('/api/settings/mimo/test', { method: 'POST', body: '{}' });
    if (!tested.modelAvailable) throw new Error(`AI模型连接成功，但账号不支持 ${mimoForm.model}`);
    // 第三步：测试通过才按开关意图更新 enabled
    const data = await request('/api/settings/mimo', { method: 'PUT', body: JSON.stringify({ enabled: desiredEnabled }) });
    applyMimo(data);
    const message = desiredEnabled ? 'AI模型连接测试通过，询盘识别已开启' : 'AI模型连接测试通过，自动识别保持关闭';
    setNotice(message);
    ElMessage.success(message);
    emit('refresh');
  } catch (error) {
    // 测试/保存失败：不改动识别开关状态，保留表单内容
    setNotice(`${error.message}；识别开关未变更`, 'error');
    ElMessage.error(`${error.message}；识别开关未变更`);
  } finally { mimoForm.apiKey = ''; saving.value = ''; }
}

async function saveMailbox() {
  saving.value = 'mailbox';
  const desiredEnabled = mailboxForm.enabled;
  try {
    const body = { ...mailboxForm, enabled: false };
    if (!body.password) delete body.password;
    let data = await request('/api/settings/mailbox', { method: 'PUT', body: JSON.stringify(body) });
    const tested = await request('/api/settings/mailbox/test', { method: 'POST', body: '{}' });
    if (desiredEnabled) data = await request('/api/settings/mailbox', { method: 'PUT', body: JSON.stringify({ enabled: true }) });
    applyMailbox(data);
    setNotice(`邮箱连接成功，可读取 ${tested.messages || 0} 封邮件，自动监控${desiredEnabled ? '已开启' : '保持关闭'}`);
    emit('refresh');
  } catch (error) {
    mailboxForm.enabled = false;
    setNotice(`${error.message}；收件监控未开启`, 'error');
  } finally { mailboxForm.password = ''; saving.value = ''; }
}

async function savePassword() {
  if (passwordForm.newPassword !== passwordForm.confirmPassword) {
    setNotice('两次输入的新密码不一致', 'error');
    return;
  }
  saving.value = 'password';
  try {
    await request('/api/auth/password', { method: 'PUT', body: JSON.stringify({ currentPassword: passwordForm.currentPassword, newPassword: passwordForm.newPassword }) });
    Object.assign(passwordForm, { currentPassword: '', newPassword: '', confirmPassword: '' });
    setNotice('网页登录密码已更新，本设备保持登录');
  } catch (error) { setNotice(error.message, 'error'); }
  finally { saving.value = ''; }
}

const connections = computed(() => {
  const caps = props.health?.capabilities || {};
  return [
    { code: 'FM', name: '孚盟 CRM', note: '客户与联系人数据源', ready: caps.fumeng },
    { code: 'AP', name: 'Apollo', note: '公司、联系人与邮箱补全', ready: caps.apolloConfigured, paused: caps.apolloConfigured && !caps.apollo },
    { code: 'AI', name: 'AI 中转站', note: props.health?.model || '内容生成', ready: caps.openai },
    { code: 'FS', name: '飞书', note: '背调、草稿与状态留痕', ready: caps.feishu },
    { code: 'BR', name: 'Brevo', note: '邮件发送与追踪', ready: caps.brevo },
    { code: 'IM', name: '阿里企业邮箱', note: '收件监控', ready: caps.mailbox },
    { code: 'MI', name: 'AI 模型', note: '询盘意图识别', ready: caps.inboxAi },
    { code: 'PI', name: '产品图片', note: `${props.health?.productImages?.availableCount || 0} 个型号`, ready: caps.productImages },
  ];
});

const completionStatus = computed(() => {
  if (completion.value.running) return '正在补全';
  if (!completion.value.enabled) return '已暂停';
  if (completion.value.remainingToday === 0) return '今日额度已用完';
  return '已开启，每 30 分钟检查';
});

onMounted(loadAll);
</script>

<template>
  <div class="settings-page" v-loading="loading">
    <section class="settings-heading">
      <div><p>AUTOMATION SETTINGS</p><h1>自动化设置</h1><span>集中管理运行开关、每日额度和系统连接。</span></div>
      <div class="settings-heading-actions">
        <el-input v-model="adminToken" type="password" show-password placeholder="局域网配置令牌（本机可留空）" />
        <el-button :icon="Refresh" :loading="loading" @click="loadAll">重新检查</el-button>
      </div>
    </section>

    <el-alert v-if="notice.text" :title="notice.text" :type="notice.type" show-icon closable @close="notice.text = ''" />

    <section class="settings-section">
      <div class="settings-title"><div><p>RUN CONTROL</p><h2>自动营销运行</h2></div><el-icon><Promotion /></el-icon></div>
      <div class="switch-grid">
        <article><div><strong>营销总开关</strong><small>控制新背调与发送调度</small></div><el-switch v-model="marketingForm.enabled" :loading="saving === 'marketing'" @change="saveMarketing({ enabled: $event }, $event ? '自动营销已开启' : '自动营销已暂停')" /></article>
        <article><div><strong>Apollo 背调</strong><small>暂停后不再消耗 Apollo 额度</small></div><el-switch v-model="marketingForm.researchEnabled" :loading="saving === 'marketing'" @change="saveMarketing({ researchEnabled: $event }, $event ? 'Apollo 背调已恢复' : 'Apollo 背调已暂停')" /></article>
        <article><div><strong>Brevo 邮箱发送</strong><small>关闭后已排队邮件保留</small></div><el-switch v-model="marketingForm.sendingEnabled" :loading="saving === 'marketing'" @change="saveMarketing({ sendingEnabled: $event }, $event ? '邮箱发送已开启' : '邮箱发送已暂停')" /></article>
        <article><div><strong>官网搜索兜底</strong><small>Apollo 无额度时抓官网公开邮箱</small></div><el-switch v-model="marketingForm.websiteFallbackEnabled" :loading="saving === 'marketing'" @change="saveMarketing({ websiteFallbackEnabled: $event }, $event ? '官网搜索兜底已开启' : '官网搜索兜底已关闭')" /></article>
        <article><div><strong>网页搜索兜底</strong><small>官网查不到时用网页搜索找人名线索</small></div><el-switch v-model="marketingForm.webSearchFallbackEnabled" :loading="saving === 'marketing'" @change="saveMarketing({ webSearchFallbackEnabled: $event }, $event ? '网页搜索兜底已开启' : '网页搜索兜底已关闭')" /></article>
        <article><div><strong>孚盟增强流程</strong><small>开=证据部分契合就放行+孚盟邮箱兜底；关=孚盟现有流程（回滚）。立即生效，仅影响孚盟客户</small></div><el-switch v-model="marketingForm.fumengEnhancedFlow" :loading="saving === 'marketing'" @change="saveMarketing({ fumengEnhancedFlow: $event }, $event ? '孚盟增强流程已开启' : '孚盟增强流程已关闭（孚盟现状流程）')" /></article>
      </div>
      <form class="quota-form" @submit.prevent="saveMarketing({}, '每日取客和入队上限已保存')">
        <label><span>每日入队公司上限</span><el-input-number v-model="marketingForm.dailyCompanyLimit" :min="1" :max="300" /></label>
        <label><span>每日取客背调上限</span><el-input-number v-model="marketingForm.dailyCandidateLimit" :min="1" :max="300" /></label>
        <el-button native-type="submit" type="primary" :loading="saving === 'marketing'">保存营销额度</el-button>
        <div class="quota-facts"><span>今日入队 <b>{{ marketing.companiesMarketedToday || 0 }}</b></span><span>今日取客 <b>{{ marketing.companiesPreparedToday || 0 }}</b></span><span>已排期邮件 <b>{{ marketing.emailsAllocatedToday || 0 }}</b></span><span>发送余量 <b>{{ marketing.remainingEmailsToday || 0 }}</b></span></div>
      </form>
    </section>

    <section class="settings-section completion-control">
      <div class="settings-title"><div><p>AUTO COMPLETION</p><h2>历史客户自动补全</h2><span>{{ completionStatus }}</span></div><el-switch v-model="completionForm.enabled" /></div>
      <form class="quota-form" @submit.prevent="saveCompletion">
        <label><span>每日补全上限</span><el-input-number v-model="completionForm.dailyLimit" :min="1" :max="300" /></label>
        <el-button native-type="submit" type="primary" :loading="saving === 'completion'">保存补全设置</el-button>
        <div class="quota-facts"><span>今日已用 <b>{{ completion.completionUsedToday || 0 }}</b></span><span>今日完成 <b>{{ completion.completionCompletedToday || 0 }}</b></span><span>剩余额度 <b>{{ completion.remainingToday || 0 }}</b></span><span>待补全 <b>{{ completion.completionWaitingTotal ?? completion.backlog?.waiting ?? 0 }}</b></span></div>
      </form>
      <form class="quota-form" @submit.prevent="saveEmailQuotas">
        <label><span>孚盟每日发送上限</span><el-input-number v-model="marketingForm.fumengDailyEmailLimit" :min="1" :max="300" /></label>
        <label><span>ai获客每日发送上限</span><el-input-number v-model="marketingForm.aiLeadDailyEmailLimit" :min="1" :max="300" /></label>
        <el-button native-type="submit" type="primary" :loading="saving === 'email-quotas'">保存发送配额</el-button>
        <div class="quota-facts"><span>孚盟 : ai获客 = <b>{{ marketingForm.fumengDailyEmailLimit }}</b> : <b>{{ marketingForm.aiLeadDailyEmailLimit }}</b></span><span>按来源分账，互不挤占</span><span>今日已发 <b>{{ marketing.emailsSentToday || 0 }}</b></span></div>
      </form>
    </section>

    <section class="settings-section">
      <div class="settings-title"><div><p>CONNECTIONS</p><h2>系统连接</h2></div><el-icon><Connection /></el-icon></div>
      <div class="connection-grid">
        <article v-for="item in connections" :key="item.code" :class="{ ready: item.ready, paused: item.paused }"><b>{{ item.code }}</b><div><strong>{{ item.name }}</strong><small>{{ item.note }}</small></div><span><i></i>{{ item.ready ? (item.paused ? '已暂停' : '已连接') : '未连接' }}</span></article>
      </div>
    </section>

    <el-collapse class="settings-collapse">
      <el-collapse-item name="relay">
        <template #title><div class="collapse-title"><el-icon><Setting /></el-icon><div><strong>OpenAI 兼容中转站</strong><small>{{ relay.apiKey || '未配置' }} · {{ relay.model || '未设置模型' }}</small></div></div></template>
        <form class="settings-form" @submit.prevent="saveRelay">
          <label><span>中转站地址</span><el-input v-model="relayForm.baseUrl" required /></label><label><span>模型名称</span><el-input v-model="relayForm.model" required /></label>
          <label><span>API 风格</span><el-select v-model="relayForm.apiStyle"><el-option label="Chat Completions" value="chat_completions" /><el-option label="Responses" value="responses" /></el-select></label>
          <label><span>推理强度</span><el-select v-model="relayForm.reasoningEffort"><el-option label="low" value="low" /><el-option label="medium" value="medium" /><el-option label="high" value="high" /></el-select></label>
          <label class="wide"><span>API Key</span><el-input v-model="relayForm.apiKey" type="password" show-password :placeholder="relay.apiKeyConfigured ? 'Key 已配置，留空保持不变' : '请输入 API Key'" /></label>
          <label class="inline"><span>允许 Responses 官网 Web Search</span><el-switch v-model="relayForm.webSearchEnabled" /></label>
          <div class="form-actions wide"><el-button native-type="submit" type="primary" :loading="saving === 'relay'">保存中转站配置</el-button></div>
        </form>
      </el-collapse-item>

      <el-collapse-item name="mimo">
        <template #title><div class="collapse-title"><el-icon><Message /></el-icon><div><strong>AI模型询盘识别</strong><small>{{ mimo.configured ? (mimo.enabled ? '已启用' : '已配置未开启') : '未配置' }} · {{ mimo.model }}</small></div></div></template>
        <form class="settings-form" @submit.prevent="saveMimo">
          <label><span>AI模型地址</span><el-input v-model="mimoForm.baseUrl" required /></label><label><span>分类模型</span><el-input v-model="mimoForm.model" placeholder="自行填写模型名，如 mimo-v2.6-pro" required /></label>
          <label class="wide"><span>AI模型 APIKey</span><el-input v-model="mimoForm.apiKey" type="password" show-password :placeholder="mimo.apiKeyConfigured ? 'Key 已配置，留空保持不变' : '请输入 API Key'" /></label>
          <label class="inline"><span>连接测试通过后开启自动询盘识别</span><el-switch v-model="mimoForm.enabled" /></label>
          <div class="form-actions wide"><el-button native-type="submit" type="primary" :loading="saving === 'mimo'">保存并测试</el-button></div>
        </form>
      </el-collapse-item>

      <el-collapse-item name="mailbox">
        <template #title><div class="collapse-title"><el-icon><Message /></el-icon><div><strong>阿里企业邮箱 IMAP</strong><small>{{ mailbox.configured ? (mailbox.enabled ? '收件监控已开启' : '已配置未开启') : '未配置' }}</small></div></div></template>
        <form class="settings-form" @submit.prevent="saveMailbox">
          <label><span>IMAP 服务器</span><el-input v-model="mailboxForm.host" required /></label><label><span>端口</span><el-input-number v-model="mailboxForm.port" :min="1" :max="65535" /></label>
          <label><span>邮箱账号</span><el-input v-model="mailboxForm.username" type="email" required /></label><label><span>收件文件夹</span><el-input v-model="mailboxForm.folder" required /></label>
          <label class="wide"><span>客户端授权码</span><el-input v-model="mailboxForm.password" type="password" show-password :placeholder="mailbox.passwordConfigured ? '授权码已加密保存，留空保持不变' : '请输入客户端授权码'" /></label>
          <label class="inline"><span>使用 SSL / TLS</span><el-switch v-model="mailboxForm.secure" /></label><label class="inline"><span>连接成功后开启自动收件监控</span><el-switch v-model="mailboxForm.enabled" /></label>
          <div class="form-actions wide"><el-button native-type="submit" type="primary" :loading="saving === 'mailbox'">保存并测试</el-button></div>
        </form>
      </el-collapse-item>

      <el-collapse-item name="password">
        <template #title><div class="collapse-title"><el-icon><Lock /></el-icon><div><strong>修改网页登录密码</strong><small>更新后其他设备需要重新登录</small></div></div></template>
        <form class="settings-form" @submit.prevent="savePassword">
          <label><span>当前密码</span><el-input v-model="passwordForm.currentPassword" type="password" show-password required /></label><label><span>新密码</span><el-input v-model="passwordForm.newPassword" type="password" show-password minlength="8" required /></label>
          <label class="wide"><span>确认新密码</span><el-input v-model="passwordForm.confirmPassword" type="password" show-password minlength="8" required /></label>
          <div class="form-actions wide"><el-button native-type="submit" type="primary" :loading="saving === 'password'">更新登录密码</el-button></div>
        </form>
      </el-collapse-item>
    </el-collapse>
  </div>
</template>

<style scoped>
.settings-page { width:calc(100% - 32px); margin: 0 auto; padding: 27px 0 54px; }
.settings-heading { display:flex; align-items:flex-start; justify-content:space-between; gap:28px; margin-bottom:18px; }
.settings-heading p,.settings-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.settings-heading h1 { margin:0; font-size:25px; }.settings-heading span,.settings-title span { color:#71837b; font-size:16px; }
.settings-heading-actions { width:min(520px,48%); display:grid; grid-template-columns:minmax(260px,1fr) auto; gap:9px; }
.settings-section { margin-top:15px; padding:21px; background:white; border:1px solid #dce7e1; border-radius:15px; }
.settings-title { display:flex; align-items:center; justify-content:space-between; gap:16px; padding-bottom:15px; border-bottom:1px solid #edf2ef; }
.settings-title h2 { margin:0; font-size:17px; }.settings-title .el-icon { color:#3a8067; font-size:21px; }
.switch-grid { display:grid; grid-template-columns:repeat(3,1fr); gap:12px; margin-top:16px; }
.switch-grid article { min-height:78px; display:flex; align-items:center; justify-content:space-between; gap:15px; padding:15px 17px; background:#f7faf8; border:1px solid #e1eae5; border-radius:11px; }
.switch-grid strong,.switch-grid small { display:block; }.switch-grid strong { font-size:16px; }.switch-grid small { margin-top:5px; color:#7b8d84; font-size:16px; }
.quota-form { display:flex; align-items:flex-end; flex-wrap:wrap; gap:13px; margin-top:16px; }.quota-form label { display:grid; gap:7px; color:#657970; font-size:16px; }
.quota-facts { margin-left:auto; display:flex; align-items:center; gap:18px; padding:9px 13px; background:#eef5f1; border-radius:9px; }.quota-facts span { color:#70837a; font-size:16px; }.quota-facts b { margin-left:4px; color:#174c3d; font-size:16px; }
.completion-control { background:linear-gradient(120deg,#f6fbf8,#fff); }
.connection-grid { display:grid; grid-template-columns:repeat(4,1fr); gap:10px; margin-top:16px; }
.connection-grid article { display:grid; grid-template-columns:34px minmax(0,1fr) auto; align-items:center; gap:10px; padding:13px; background:#fafcfb; border:1px solid #e5ece8; border-radius:10px; }
.connection-grid article > b { width:32px; height:32px; display:grid; place-items:center; color:#6f8078; background:#edf1ef; border-radius:8px; font-size:16px; }.connection-grid article.ready > b { color:#176b4d; background:#e3f2ea; }
.connection-grid strong,.connection-grid small { display:block; }.connection-grid strong { font-size:16px; }.connection-grid small { margin-top:3px; overflow:hidden; color:#84938c; font-size:16px; text-overflow:ellipsis; white-space:nowrap; }
.connection-grid article > span { display:flex; align-items:center; gap:5px; color:#8a9891; font-size:16px; white-space:nowrap; }.connection-grid article > span i { width:6px; height:6px; background:#abb5b0; border-radius:50%; }.connection-grid article.ready > span { color:#167354; }.connection-grid article.ready > span i { background:#22a36f; }.connection-grid article.paused > span { color:#a8792e; }.connection-grid article.paused > span i { background:#d7a84a; }
.settings-collapse { margin-top:15px; overflow:hidden; background:#fff; border:1px solid #dce7e1; border-radius:15px; --el-collapse-border-color:#e8efeb; }.settings-collapse :deep(.el-collapse-item__header) { height:70px; padding:0 21px; }.settings-collapse :deep(.el-collapse-item__content) { padding:0 21px 22px; }
.collapse-title { display:flex; align-items:center; gap:12px; }.collapse-title > .el-icon { width:34px; height:34px; color:#176b4d; background:#e9f4ee; border-radius:9px; }.collapse-title strong,.collapse-title small { display:block; }.collapse-title strong { font-size:16px; }.collapse-title small { margin-top:4px; color:#7b8d84; font-size:16px; }
.settings-form { display:grid; grid-template-columns:1fr 1fr; gap:14px; padding:18px; background:#f8faf9; border-radius:11px; }.settings-form label { min-width:0; display:grid; gap:7px; color:#667b71; font-size:16px; }.settings-form .wide { grid-column:1/-1; }.settings-form .inline { display:flex; align-items:center; justify-content:space-between; padding:10px 12px; background:#fff; border:1px solid #e2eae6; border-radius:8px; }.form-actions { display:flex; justify-content:flex-end; }
@media (max-width:1280px) { .settings-page { width:calc(100% - 36px); }.connection-grid { grid-template-columns:repeat(2,1fr); }.quota-facts { width:100%; margin-left:0; justify-content:space-between; } }
</style>
