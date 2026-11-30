<script setup>
import { onMounted, reactive, ref } from 'vue';
import { ElMessage } from 'element-plus';
import { Promotion } from '@element-plus/icons-vue';

// 测试邮箱（2026-10-31 首封测试；2026-11-06 加问卷模式）：两种模式——
// ① 孚盟邮件：收件邮箱/名字/电话 → 首封测试（Brevo 通道，与真实营销首封同款）；
// ② 问卷邮件：只填收件邮箱 + 选邮件模板（3 模板 × 3 问卷链接 = 9 种组合全部列出）→ 试发。
// 两种模式都是"生成邮件 → 预览 → 发送"，预览与实际投递同一渲染源，预览即所发。

const mode = ref('fumeng'); // 'fumeng' | 'survey'
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

// ---- ① 孚盟邮件（首封测试） ----
const form = reactive({ email: '', name: '', phone: '' });
const generated = ref(null);
const sending = ref(false);
const result = ref(null);
const sendError = ref('');

function generate() {
  const email = form.email.trim();
  if (!EMAIL_PATTERN.test(email)) {
    ElMessage.error('请填写正确的收件邮箱地址');
    return;
  }
  const params = new URLSearchParams({
    email,
    name: form.name.trim(),
    phone: form.phone.trim(),
  });
  generated.value = {
    email,
    name: form.name.trim(),
    phone: form.phone.trim(),
    src: `/test-email-preview.html?${params.toString()}`,
  };
  result.value = null;
  sendError.value = '';
}

async function send() {
  if (!generated.value || sending.value) return;
  sending.value = true;
  sendError.value = '';
  try {
    const response = await fetch('/api/test-email/send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        email: generated.value.email,
        name: generated.value.name,
        phone: generated.value.phone,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 && body.error?.code === 'WEB_LOGIN_REQUIRED') {
      window.location.replace('/login.html');
      return;
    }
    if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
    result.value = body;
    ElMessage.success(`测试邮件已发送至 ${body.to}`);
  } catch (error) {
    sendError.value = error.message;
    ElMessage.error(`发送失败：${error.message}`);
  } finally {
    sending.value = false;
  }
}

// ---- ② 问卷邮件 ----
const surveyForm = reactive({ email: '' });
const combos = ref([]); // 9 种组合（模板 × 问卷链接），全部列出供选择
const selectedCombo = ref(0);
const surveyGenerated = ref(null);
const surveySending = ref(false);
const surveyResult = ref(null);
const surveySendError = ref('');
const optionsError = ref('');

async function loadOptions() {
  try {
    const response = await fetch('/api/survey/test-options');
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 && body.error?.code === 'WEB_LOGIN_REQUIRED') {
      window.location.replace('/login.html');
      return;
    }
    if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
    combos.value = body.combos || [];
  } catch (error) {
    optionsError.value = error.message;
  }
}

function generateSurvey() {
  const email = surveyForm.email.trim();
  if (!EMAIL_PATTERN.test(email)) {
    ElMessage.error('请填写正确的收件邮箱地址');
    return;
  }
  const combo = combos.value[selectedCombo.value];
  if (!combo) {
    ElMessage.error('请选择邮件模板');
    return;
  }
  const params = new URLSearchParams({
    email,
    templateIndex: String(combo.templateIndex),
    formIndex: String(combo.formIndex),
  });
  surveyGenerated.value = {
    email,
    combo,
    src: `/survey-test-preview.html?${params.toString()}`,
  };
  surveyResult.value = null;
  surveySendError.value = '';
}

async function sendSurvey() {
  if (!surveyGenerated.value || surveySending.value) return;
  surveySending.value = true;
  surveySendError.value = '';
  try {
    const combo = surveyGenerated.value.combo;
    const response = await fetch('/api/survey/test-send', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        to: surveyGenerated.value.email,
        templateIndex: combo.templateIndex,
        formIndex: combo.formIndex,
      }),
    });
    const body = await response.json().catch(() => ({}));
    if (response.status === 401 && body.error?.code === 'WEB_LOGIN_REQUIRED') {
      window.location.replace('/login.html');
      return;
    }
    if (!response.ok) throw new Error(body.error?.message || `HTTP ${response.status}`);
    surveyResult.value = body;
    ElMessage.success(`问卷测试邮件已发送至 ${body.to}`);
  } catch (error) {
    surveySendError.value = error.message;
    ElMessage.error(`发送失败：${error.message}`);
  } finally {
    surveySending.value = false;
  }
}

onMounted(loadOptions);
</script>

<template>
  <div class="test-email-page">
    <section class="te-heading">
      <div><p>TEST EMAIL</p><h1>测试邮箱</h1><span>发一封测试邮件到目标邮箱，验证邮件是否能正常到达。</span></div>
    </section>

    <!-- 模式切换：独立一行大按钮（2026-11-06 放到显眼位置，避免挤在标题行被截断） -->
    <div class="te-mode">
      <el-button size="large" :type="mode === 'fumeng' ? 'primary' : 'default'" @click="mode = 'fumeng'">① 孚盟邮件（首封测试）</el-button>
      <el-button size="large" :type="mode === 'survey' ? 'primary' : 'default'" @click="mode = 'survey'">② 问卷邮件（9 种组合）</el-button>
    </div>

    <!-- ① 孚盟邮件：首封测试 -->
    <template v-if="mode === 'fumeng'">
      <section class="te-section">
        <div class="te-title"><div><p>RECIPIENT</p><h2>收件信息</h2></div></div>
        <form class="te-form" @submit.prevent="generate">
          <label><span>收件邮箱</span><el-input v-model="form.email" type="email" placeholder="目标邮箱地址" required /></label>
          <label><span>名字</span><el-input v-model="form.name" placeholder="收件人称呼（可留空）" /></label>
          <label><span>电话号码</span><el-input v-model="form.phone" placeholder="邮件中展示的联系电话（可留空）" /></label>
          <el-button native-type="submit" type="primary">生成邮件</el-button>
        </form>
      </section>

      <section v-if="generated" class="te-section">
        <div class="te-title">
          <div><p>PREVIEW</p><h2>邮件内容</h2><span>收件人：{{ generated.email }} · 下方即实际发送内容</span></div>
          <el-button type="primary" :icon="Promotion" :loading="sending" @click="send">发送邮件</el-button>
        </div>
        <iframe class="te-preview" :src="generated.src" title="测试邮件预览"></iframe>
        <el-alert v-if="result" type="success" :closable="false" show-icon
          :title="`已发送 · 主题「${result.subject}」 · ${result.sentAt.replace('T', ' ').slice(0, 19)}`"
          :description="`Brevo 回执 ID：${result.messageId}`" />
        <el-alert v-if="sendError" type="error" :closable="false" show-icon :title="`发送失败：${sendError}`" />
      </section>
    </template>

    <!-- ② 问卷邮件：只填收件邮箱 + 选模板（3 模板 × 3 问卷链接 = 9 种组合全部列出） -->
    <template v-else>
      <section class="te-section">
        <div class="te-title"><div><p>RECIPIENT</p><h2>收件邮箱</h2></div></div>
        <form class="te-form" @submit.prevent="generateSurvey">
          <label><span>收件邮箱</span><el-input v-model="surveyForm.email" type="email" placeholder="目标邮箱地址" required /></label>
          <el-button native-type="submit" type="primary">生成邮件</el-button>
        </form>
      </section>

      <section class="te-section">
        <div class="te-title">
          <div><p>TEMPLATE</p><h2>邮件模板</h2><span>3 款邮件模板 × 3 个问卷链接 = 9 种组合，全部列出供选择</span></div>
        </div>
        <el-alert v-if="optionsError" type="error" :closable="false" show-icon :title="`模板清单加载失败：${optionsError}`" />
        <el-radio-group v-else v-model="selectedCombo" class="te-combos">
          <el-radio v-for="(combo, index) in combos" :key="`${combo.templateIndex}-${combo.formIndex}`"
            :value="index" border class="te-combo">
            <div class="te-combo-label">
              <strong>{{ combo.templateLabel }} × {{ combo.formLabel }}</strong>
              <span>{{ combo.surveyUrl }}</span>
            </div>
          </el-radio>
        </el-radio-group>
      </section>

      <section v-if="surveyGenerated" class="te-section">
        <div class="te-title">
          <div><p>PREVIEW</p><h2>邮件内容</h2>
            <span>收件人：{{ surveyGenerated.email }} · {{ surveyGenerated.combo.templateLabel }} × {{ surveyGenerated.combo.formLabel }} · 下方即实际发送内容（主题带 [TEST] 前缀）</span>
          </div>
          <el-button type="primary" :icon="Promotion" :loading="surveySending" @click="sendSurvey">发送邮件</el-button>
        </div>
        <iframe class="te-preview" :src="surveyGenerated.src" title="问卷测试邮件预览"></iframe>
        <el-alert v-if="surveyResult" type="success" :closable="false" show-icon
          :title="`已发送 · 主题「${surveyResult.subject}」 · ${surveyResult.sentAt.replace('T', ' ').slice(0, 19)}`"
          :description="`模板：${surveyResult.templateLabel} × ${surveyResult.formLabel} · SMTP 回执 ID：${surveyResult.messageId}`" />
        <el-alert v-if="surveySendError" type="error" :closable="false" show-icon :title="`发送失败：${surveySendError}`" />
      </section>
    </template>
  </div>
</template>

<style scoped>
.test-email-page { padding:2px 2px 26px; }
.te-heading { display:flex; align-items:flex-end; justify-content:space-between; padding:6px 3px 2px; }
.te-heading p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.te-heading h1 { margin:0; font-size:25px; }
.te-heading span { color:#71837b; font-size:16px; }
.te-section { margin-top:15px; padding:21px; background:#fff; border:1px solid #dce7e1; border-radius:15px; }
.te-title { display:flex; align-items:flex-end; justify-content:space-between; gap:14px; margin-bottom:14px; }
.te-title p { margin:0 0 4px; color:#718b80; font-size:16px; font-weight:800; letter-spacing:.14em; }
.te-title h2 { margin:0; font-size:17px; }
.te-title span { display:block; margin-top:4px; color:#71837b; font-size:16px; }
.te-form { display:flex; align-items:flex-end; flex-wrap:wrap; gap:13px; }
.te-form label { display:grid; gap:7px; min-width:220px; color:#657970; font-size:16px; }
.te-preview { display:block; width:100%; height:640px; border:1px solid #e1eae5; border-radius:11px; background:#fff; }
.te-section .el-alert { margin-top:13px; }
.te-combos { display:grid; grid-template-columns:repeat(auto-fill, minmax(330px, 1fr)); gap:11px; }
.te-combo { margin-right:0 !important; height:auto; padding:11px 14px; }
.te-combo-label { display:grid; gap:3px; }
.te-combo-label strong { font-size:16px; }
.te-combo-label span { color:#71837b; font-size:13px; word-break:break-all; }
</style>
