<script setup>
import { computed } from 'vue';

const props = defineProps({
  events: { type: Array, default: () => [] },
  workflow: { type: String, default: 'all' },
  stageLabels: { type: Object, default: () => ({}) },
});

const filtered = computed(() => props.workflow === 'all'
  ? props.events
  : props.events.filter((event) => event.workflow === props.workflow));
const statusLabel = (status) => ({
  running: '处理中', queued: '已入队', completed: '已完成', waiting: '等待重试',
  excluded: '已排除', failed: '技术失败', interrupted: '异常中断',
}[status] || status || '记录');
const statusType = (status) => ({ queued: 'success', completed: 'success', waiting: 'warning', excluded: 'info', failed: 'danger', interrupted: 'danger' }[status] || 'primary');
const formatTime = (value) => value ? new Date(value).toLocaleTimeString('zh-CN', { hour12: false }) : '—';
</script>

<template>
  <div class="event-stream">
    <el-empty v-if="!filtered.length" description="暂无处理流水" :image-size="54" />
    <div v-for="event in filtered" :key="event.id" class="event-row">
      <time>{{ formatTime(event.created_at) }}</time>
      <span class="event-workflow">{{ event.workflow }}</span>
      <div class="event-company"><strong>{{ event.company_name || '系统任务' }}</strong><small>{{ event.customer_id || event.run_id.slice(0, 8) }}</small></div>
      <div class="event-stage"><strong>{{ stageLabels[event.stage] || event.stage }}</strong><small>{{ event.message || '—' }}</small></div>
      <el-tag :type="statusType(event.status)" effect="light" size="small">{{ statusLabel(event.status) }}</el-tag>
    </div>
  </div>
</template>
