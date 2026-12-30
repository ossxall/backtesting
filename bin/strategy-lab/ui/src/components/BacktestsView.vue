<script setup lang="ts">
import { onMounted, ref } from 'vue'
import { lucideIcons } from '../icons'
import { loadBacktests, type BacktestListItem } from '../services/backtests'

const backtests = ref<BacktestListItem[]>([])
const isLoading = ref(false)
const error = ref('')
const hasLoaded = ref(false)

async function refreshBacktests() {
  if (isLoading.value) return

  isLoading.value = true
  error.value = ''
  try {
    backtests.value = await loadBacktests()
    hasLoaded.value = true
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : 'Unable to load backtests.'
  } finally {
    isLoading.value = false
  }
}

function formatCreatedAt(value: string) {
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return value

  return new Intl.DateTimeFormat(undefined, {
    dateStyle: 'medium',
    timeStyle: 'short',
  }).format(date)
}

onMounted(() => {
  void refreshBacktests()
})
</script>

<template>
  <main class="backtests-page">
    <header class="backtests-header">
      <div>
        <p class="backtests-eyebrow">RUN HISTORY</p>
        <h1>Backtests</h1>
        <p class="backtests-description">Review completed backtests saved by the engine.</p>
      </div>
      <UButton
        class="refresh-button"
        type="button"
        color="neutral"
        variant="ghost"
        size="xs"
        :disabled="isLoading"
        aria-label="Refresh backtests"
        @click="refreshBacktests"
      >
        <component :is="lucideIcons.history" :size="14" aria-hidden="true" />
        {{ isLoading ? 'Refreshing…' : 'Refresh' }}
      </UButton>
    </header>

    <p v-if="isLoading && !hasLoaded" class="backtests-message" role="status">
      Loading backtests…
    </p>
    <div v-else-if="error" class="backtests-message backtests-error" role="alert">
      <p>{{ error }}</p>
      <UButton type="button" color="neutral" variant="outline" size="xs" @click="refreshBacktests">
        Try again
      </UButton>
    </div>
    <div v-else-if="backtests.length === 0" class="backtests-message backtests-empty">
      <span class="empty-icon">
        <component :is="lucideIcons.history" :size="19" aria-hidden="true" />
      </span>
      <strong>No backtests yet</strong>
      <span>Completed runs will appear here.</span>
    </div>
    <section v-else class="backtests-list" aria-label="Saved backtests">
      <article v-for="backtest in backtests" :key="backtest.id" class="backtest-card">
        <div class="backtest-card-heading">
          <div class="backtest-dataset">
            <span class="dataset-mark">
              <component :is="lucideIcons.chart" :size="15" aria-hidden="true" />
            </span>
            <div class="backtest-title">
              <strong>{{ backtest.dataset }}</strong>
              <span>{{ formatCreatedAt(backtest.createdAt) }}</span>
            </div>
          </div>
          <span class="backtest-status">
            <span class="completed-dot"></span>
            Completed
          </span>
        </div>
        <div class="backtest-card-footer">
          <span class="backtest-id" :title="backtest.id">ID {{ backtest.id.slice(0, 12) }}</span>
          <div class="backtest-metrics">
            <span>{{ backtest.candleCount.toLocaleString() }} candles</span>
            <span>{{ backtest.indicatorCount }} indicators</span>
            <span>{{ backtest.decisionCount }} decisions</span>
          </div>
        </div>
      </article>
    </section>
  </main>
</template>

<style scoped>
.backtests-page {
  display: flex;
  min-width: 0;
  min-height: 0;
  flex-direction: column;
  overflow: hidden;
  background: var(--app-background);
}

.backtests-header {
  display: flex;
  min-height: 98px;
  flex: 0 0 auto;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 18px 24px;
  border-bottom: 1px solid var(--ui-border-muted);
  background: var(--workspace-background);
}

.backtests-eyebrow {
  margin: 0 0 6px;
  color: var(--ui-text-dimmed);
  font-size: var(--text-chart-legend);
  font-weight: 700;
  letter-spacing: 1px;
}

h1 {
  margin: 0;
  color: var(--ui-text-highlighted);
  font-size: var(--text-title);
  font-weight: 620;
  line-height: 1.3;
}

.backtests-description {
  margin: 5px 0 0;
  color: var(--ui-text-dimmed);
  font-size: var(--text-chart-legend);
}

.refresh-button {
  display: flex;
  align-items: center;
  gap: 7px;
  flex: 0 0 auto;
  border: 1px solid var(--ui-border-accented);
  color: var(--ui-text-toned);
}

.backtests-list {
  display: flex;
  min-height: 0;
  flex-direction: column;
  gap: 9px;
  overflow-y: auto;
  padding: 18px 24px 24px;
}

.backtest-card {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 14px;
  padding: 15px 16px 12px;
  border: 1px solid var(--ui-border-muted);
  border-radius: 8px;
  background: var(--workspace-background);
  transition: border-color 120ms ease, background 120ms ease;
}

.backtest-card:hover {
  border-color: var(--ui-border-accented);
  background: var(--surface-raised);
}

.backtest-card-heading,
.backtest-card-footer,
.backtest-dataset,
.backtest-metrics,
.backtest-status {
  display: flex;
  align-items: center;
}

.backtest-card-heading,
.backtest-card-footer {
  justify-content: space-between;
  gap: 14px;
}

.backtest-dataset {
  min-width: 0;
  gap: 11px;
}

.dataset-mark,
.empty-icon {
  display: grid;
  width: 32px;
  height: 32px;
  flex: 0 0 auto;
  place-items: center;
  border: 1px solid var(--ui-border-accented);
  border-radius: 7px;
  background: var(--surface-overlay);
  color: var(--ui-text-toned);
}

.backtest-title {
  display: flex;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.backtest-title strong {
  overflow: hidden;
  color: var(--ui-text-highlighted);
  font-size: var(--text-small);
  font-weight: 580;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.backtest-title span,
.backtest-id,
.backtest-metrics {
  color: var(--ui-text-dimmed);
  font-size: var(--text-chart-legend);
}

.backtest-status {
  gap: 6px;
  flex: 0 0 auto;
  padding: 4px 7px;
  border: 1px solid color-mix(in srgb, var(--status-success) 30%, transparent);
  border-radius: 999px;
  color: var(--status-success);
  font-size: var(--text-chart-legend);
  line-height: 1;
}

.completed-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.backtest-card-footer {
  min-width: 0;
  padding-top: 10px;
  border-top: 1px solid var(--ui-border-muted);
}

.backtest-id {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.backtest-metrics {
  justify-content: flex-end;
  gap: 15px;
  flex-wrap: wrap;
}

.backtests-message {
  display: flex;
  min-height: 0;
  flex: 1;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 10px;
  padding: 24px;
  color: var(--ui-text-dimmed);
  text-align: center;
}

.backtests-message p {
  margin: 0 0 3px;
  color: inherit;
}

.backtests-empty strong {
  color: var(--ui-text-toned);
  font-size: var(--text-small);
  font-weight: 580;
}

.empty-icon {
  width: 42px;
  height: 42px;
  margin-bottom: 3px;
  border-radius: 10px;
}

.backtests-error {
  color: var(--ui-error);
}

@media (max-width: 760px) {
  .backtests-header,
  .backtests-list {
    padding-right: 14px;
    padding-left: 14px;
  }

  .backtest-card-footer {
    align-items: flex-start;
    flex-direction: column;
  }

  .backtest-metrics {
    justify-content: flex-start;
  }
}
</style>
