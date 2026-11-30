<script setup>
defineProps({
  label: { type: String, required: true },
  value: { type: [String, Number], default: '—' },
  suffix: { type: String, default: '' },
  note: { type: String, default: '' },
  tone: { type: String, default: 'green' },
});
</script>

<template>
  <div class="metric-tile" :class="`tone-${tone}`">
    <span class="metric-label">{{ label }}</span>
    <div class="metric-value">{{ value }}<small v-if="suffix">{{ suffix }}</small></div>
    <span class="metric-note">{{ note }}</span>
  </div>
</template>
