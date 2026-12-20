<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { WorkspaceFileId } from "@/services/workspace";

type ExplorerItem = {
  label: string;
  path: string;
  fileId?: WorkspaceFileId;
  icon?: string;
  defaultExpanded?: boolean;
  children?: ExplorerItem[];
};

const emit = defineEmits<{
  select: [item: { id: WorkspaceFileId; label: string }];
}>();

const items: ExplorerItem[] = [
  {
    label: "Indicadores",
    path: "indicators-folder",
    children: [
      {
        label: "indicators.ts",
        path: "indicators",
        fileId: "indicators",
        icon: "i-lucide-file-code-2",
      },
    ],
  },
  {
    label: "Estrategia",
    path: "strategy-folder",
    children: [
      {
        label: "strategy.ts",
        path: "strategy",
        fileId: "strategy",
        icon: "i-lucide-file-code-2",
      },
    ],
  },
];

const search = ref("");
const expanded = ref<string[]>(["indicators-folder", "strategy-folder"]);
const selectedItem = ref<ExplorerItem>(items[0]!.children![0]!);

function filterItems(source: ExplorerItem[], query: string): ExplorerItem[] {
  if (!query) return source;
  return source.flatMap((item) => {
    const matches = item.label.toLowerCase().includes(query);
    const children = item.children
      ? filterItems(item.children, query)
      : undefined;
    if (!matches && !children?.length) return [];
    return [{ ...item, defaultExpanded: true, children: matches ? item.children : children }];
  });
}

const visibleItems = computed(() =>
  filterItems(items, search.value.trim().toLowerCase()),
);

function expandablePaths(source: ExplorerItem[]): string[] {
  return source.flatMap((item) =>
    item.children?.length
      ? [item.path, ...expandablePaths(item.children)]
      : [],
  );
}

watch(search, (value) => {
  expanded.value = value.trim()
    ? expandablePaths(visibleItems.value)
    : ["indicators-folder", "strategy-folder"];
});

watch(
  () => selectedItem.value?.fileId,
  () => {
    const item = selectedItem.value;
    if (item?.fileId) emit("select", { id: item.fileId, label: item.label });
  },
  { immediate: true },
);
</script>

<template>
  <div class="file-explorer">
    <header class="explorer-toolbar">
      <div class="explorer-location" aria-label="Editable files">
        <UIcon name="i-lucide-folder" aria-hidden="true" />
        <span>My backtest files</span>
      </div>
      <UInput
        v-model="search"
        class="explorer-search"
        icon="i-lucide-search"
        size="xs"
        color="neutral"
        placeholder="Search files"
        aria-label="Search files"
      />
    </header>

    <div class="explorer-tree">
      <UTree
        v-model="selectedItem"
        v-model:expanded="expanded"
        :items="visibleItems"
        :get-key="(item: ExplorerItem) => item.path"
        size="xs"
        color="neutral"
        class="tree"
      />
    </div>
  </div>
</template>

<style scoped>
.file-explorer {
  display: grid;
  grid-template-rows: 32px minmax(0, 1fr);
  width: 100%;
  height: 100%;
  min-width: 0;
  min-height: 0;
}

.explorer-toolbar {
  display: flex;
  min-width: 0;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-4);
  padding-bottom: var(--space-3);
  border-bottom: 1px solid var(--color-border);
}

.explorer-location {
  display: flex;
  min-width: 0;
  align-items: center;
  gap: var(--space-3);
  color: var(--color-muted);
  font-size: var(--text-small);
}

.explorer-location :deep(svg) {
  width: 14px;
  height: 14px;
  flex: 0 0 auto;
  color: var(--color-slow);
}

.explorer-location span {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.explorer-search {
  width: min(230px, 42%);
  flex: 0 0 auto;
}

.explorer-tree {
  min-width: 0;
  min-height: 0;
  overflow: auto;
  padding-block: var(--space-3);
}

.tree {
  width: 100%;
}

.tree :deep([data-slot="link"]) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}
</style>
