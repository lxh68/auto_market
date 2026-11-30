<script setup>
import { computed } from 'vue';
import { Clock, Connection, DataAnalysis, Warning } from '@element-plus/icons-vue';

const props = defineProps({
  workflow: { type: String, required: true },
  title: { type: String, required: true },
  subtitle: { type: String, default: '' },
  run: { type: Object, default: null },
  stageLabels: { type: Object, default: () => ({}) },
  color: { type: String, default: '#17a673' },
});

const number = (value) => Number(value || 0);
const target = computed(() => Math.max(number(props.run?.target_count), 0));
const processed = computed(() => number(props.run?.processed_count));
const percent = computed(() => target.value ? Math.min(Math.round(processed.value / target.value * 100), 100) : 0);
const statusMeta = computed(() => ({
  running: ['运行中', 'success'], completed: ['已完成', 'info'], paused: ['已暂停', 'warning'],
  failed: ['运行失败', 'danger'], interrupted: ['异常中断', 'danger'],
}[props.run?.status] || ['等待运行', 'info']));
const stage = computed(() => props.stageLabels[props.run?.current_stage] || props.run?.current_stage || '等待启动');
const duration = computed(() => {
  if (!props.run?.started_at) return '—';
  const end = props.run.finished_at || new Date().toISOString();
  const seconds = Math.max((new Date(end) - new Date(props.run.started_at)) / 1000, 0);
  if (seconds < 60) return `${Math.round(seconds)} 秒`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)} 分 ${Math.round(seconds % 60)} 秒`;
  return `${Math.floor(seconds / 3600)} 小时 ${Math.floor(seconds % 3600 / 60)} 分`;
});
const average = computed(() => processed.value && props.run?.started_at
  ? Math.max(Math.round((Date.now() - new Date(props.run.started_at).getTime()) / 1000 / processed.value), 1)
  : 0);
const eta = computed(() => {
  if (props.run?.status !== 'running' || !average.value || target.value <= processed.value) return '—';
  const seconds = average.value * (target.value - processed.value);
  return seconds < 3600 ? `约 ${Math.ceil(seconds / 60)} 分钟` : `约 ${Math.floor(seconds / 3600)} 小时 ${Math.ceil(seconds % 3600 / 60)} 分`;
});
const formatTime = (value) => value ? new Date(value).toLocaleString('zh-CN', { hour12: false }) : '—';
</script>

<template>
  <el-card class="run-card" shadow="never" :style="{ '--run-color': color }">
    <template #header>
      <div class="run-heading">
        <div class="run-title-block">
          <span class="workflow-badge">{{ workflow }}</span>
          <div><h2>{{ title }}</h2><p>{{ subtitle }}</p></div>
        </div>
        <el-tag :type="statusMeta[1]" effect="light" round>{{ statusMeta[0] }}</el-tag>
      </div>
    </template>

    <el-empty v-if="!run" description="下一次运行后开始记录实时进度" :image-size="54" />
    <template v-else>
      <div class="run-progress-head">
        <div><strong>{{ processed }}</strong><span>/ {{ target || '—' }}</span></div>
        <span>{{ percent }}%</span>
      </div>
      <el-progress :percentage="percent" :stroke-width="10" :show-text="false" :color="color" />

      <div class="current-work" :class="{ active: run.status === 'running' }">
        <el-icon><Connection /></el-icon>
        <div>
          <span>当前阶段</span>
          <strong>{{ stage }}</strong>
          <small v-if="run.current_company_name">{{ run.current_company_name }}<template v-if="run.workflow === '04' && run.current_round"> · 第 {{ run.current_round }} 轮</template></small>
        </div>
      </div>

      <div class="run-counts">
        <div><span>成功解决</span><strong>{{ number(run.success_count) }}</strong></div>
        <div><span>等待后续</span><strong>{{ number(run.waiting_count) }}</strong></div>
        <div><span>明确排除</span><strong>{{ number(run.excluded_count) }}</strong></div>
        <div><span>技术失败</span><strong :class="{ danger: number(run.failed_count) }">{{ number(run.failed_count) }}</strong></div>
        <div><span>排期邮件</span><strong>{{ number(run.queued_emails) }}</strong></div>
      </div>

      <div class="run-meta-grid">
        <span><el-icon><Clock /></el-icon><b>已运行</b>{{ duration }}</span>
        <span><el-icon><DataAnalysis /></el-icon><b>平均耗时</b>{{ average ? `${average} 秒/家` : '—' }}</span>
        <span><el-icon><Clock /></el-icon><b>预计完成</b>{{ eta }}</span>
        <span><el-icon><Connection /></el-icon><b>最后进度</b>{{ formatTime(run.heartbeat_at) }}</span>
      </div>

      <el-alert v-if="run.error" :title="run.error" type="error" :closable="false" show-icon>
        <template #icon><el-icon><Warning /></el-icon></template>
      </el-alert>
    </template>
  </el-card>
</template>
