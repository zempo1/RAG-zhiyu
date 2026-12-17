<template>
  <div v-if="progress" class="index-counts">
    <template v-if="wholeDocumentParsing">
      <span>整份 PDF 解析中（Docling）</span>
      <el-progress
        class="page-progress"
        :percentage="35"
        :indeterminate="true"
        :duration="2"
        :show-text="false"
      />
    </template>
    <template v-else>
      <span v-for="[key, label] in stages" :key="key">
        {{ label }} {{ completed(key)
        }}{{ progress[key].total == null ? "（统计中）" : " / " + progress[key].total }}
      </span>
      <span v-if="replaying" class="cache-note">正在核对前次进度并复用缓存</span>
      <el-progress
        v-if="progress.pages.total"
        class="page-progress"
        :class="{ 'is-flowing': flowing }"
        :show-text="false"
        :percentage="pagePercent"
      />
    </template>
  </div>
</template>

<script setup lang="ts">
import { computed } from "vue";
import {
  isIndexProgressActive,
  isWholeDocumentParsing,
  visibleIndexStages,
  type IndexProgress,
  type IndexStageKey,
} from "../../utils/index-progress";

const props = defineProps<{ progress?: IndexProgress }>();

const stages = computed(() => visibleIndexStages(props.progress));
const wholeDocumentParsing = computed(() => isWholeDocumentParsing(props.progress));
function completed(key: IndexStageKey) {
  const current = props.progress?.[key];
  if (!current) return 0;
  const previous =
    key === "pages" || key === "regions" ? (props.progress?.previousRecognition?.[key] ?? 0) : 0;
  return Math.min(current.total ?? Infinity, Math.max(current.completed, previous));
}
const pagePercent = computed(() => {
  const total = props.progress?.pages.total;
  if (!total) return 0;
  return Math.min(100, Math.round((completed("pages") / total) * 100));
});
/** 解析、向量化、写入仍在进行时保持流动，全部完成才停下。 */
const flowing = computed(
  () => isIndexProgressActive(props.progress) && pagePercent.value > 0,
);
const replaying = computed(() => {
  const progress = props.progress;
  return (
    !!progress &&
    (completed("pages") > progress.pages.completed ||
      completed("regions") > progress.regions.completed)
  );
});
</script>

<style scoped>
.index-counts {
  display: flex;
  flex-wrap: wrap;
  gap: 2px 10px;
  margin-top: 4px;
  color: var(--el-text-color-regular);
  font-size: 12px;
  line-height: 1.5;
}
.cache-note,
.page-progress {
  flex-basis: 100%;
}
/* 流动光带：只在解析进行中扫过进度条，完成即停。 */
.page-progress.is-flowing :deep(.el-progress-bar__inner) {
  position: relative;
  overflow: hidden;
}
.page-progress.is-flowing :deep(.el-progress-bar__inner)::after {
  content: "";
  position: absolute;
  top: 0;
  bottom: 0;
  left: 0;
  width: 45%;
  background: linear-gradient(
    90deg,
    transparent 30%,
    rgb(255 255 255 / 85%) 50%,
    transparent 70%
  );
  box-shadow: 0 0 10px rgb(255 255 255 / 50%);
  transform: translateX(-130%) skewX(-18deg);
  animation: page-progress-flow 1.4s linear infinite;
  pointer-events: none;
}
@keyframes page-progress-flow {
  from {
    transform: translateX(-130%) skewX(-18deg);
  }
  to {
    transform: translateX(330%) skewX(-18deg);
  }
}
@media (prefers-reduced-motion: reduce) {
  .page-progress.is-flowing :deep(.el-progress-bar__inner)::after {
    animation: none;
    opacity: 0;
  }
}
</style>
