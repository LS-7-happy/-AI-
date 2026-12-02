<script setup lang="ts">
defineProps<{ error?: string; loading?: boolean; empty?: boolean }>();
</script>
<template>
  <el-alert v-if="error" :title="error" type="error" show-icon :closable="false" />
  <div v-else-if="loading" class="panel muted">正在读取数据…</div>
  <el-empty v-else-if="empty" description="当前范围暂无数据" />
</template>
