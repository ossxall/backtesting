<script setup lang="ts">
import type { TableColumn } from "@nuxt/ui";
import { computed, ref, watch } from "vue";
import { Triangle } from "@lucide/vue";
import type {
  ExecutionIntent,
  MasterView,
  PortfolioState,
} from "@/services/master";

interface ConfirmedBacktestReport {
  status: MasterView;
  portfolioState: PortfolioState | null;
  executionIntents: ExecutionIntent[];
}

interface ExecutionRow {
  id: string;
  positionSide: "long" | "short";
  effect: ExecutionIntent["payload"]["effect"];
  reason: ExecutionIntent["payload"]["reason"] | null;
  timestamp: number;
  price: number;
  quantity: number;
  strategy: string;
  tradePnl: number | null;
}

const props = defineProps<{
  report: ConfirmedBacktestReport;
  pocket?: boolean;
}>();

const formatter = new Intl.NumberFormat("en-US", {
  minimumFractionDigits: 2,
  maximumFractionDigits: 2,
});
const quantityFormatter = new Intl.NumberFormat("en-US", {
  maximumFractionDigits: 6,
});
const currentPrice = computed(
  () => props.report.status.candle?.close ?? null,
);
const portfolio = computed(() => props.report.portfolioState);
const reportIndex = computed(() => props.report.status.index ?? -1);
const executionIntents = computed(() => {
  const intents = props.report.executionIntents;
  const index = reportIndex.value;
  if (intents.length === 0 || intents[intents.length - 1]!.payload.index <= index) {
    return intents;
  }
  let low = 0;
  let high = intents.length;
  while (low < high) {
    const middle = low + Math.floor((high - low) / 2);
    if (intents[middle]!.payload.index <= index) low = middle + 1;
    else high = middle;
  }
  return intents.slice(0, low);
});
const executions = computed<ExecutionRow[]>(() =>
  executionIntents.value
    .map((intent) => ({
      id: intent.eventId,
      positionSide: intent.payload.positionSide,
      effect: intent.payload.effect,
      reason: intent.payload.reason ?? null,
      timestamp: intent.payload.timestamp,
      price: intent.payload.price,
      quantity: intent.payload.quantity,
      strategy: intent.payload.strategy,
      tradePnl: intent.payload.tradePnl,
    }))
    .reverse(),
);

const reportLots = computed(() => {
  const state = portfolio.value;
  if (!state) return [];
  return [
    ...state.longLots.map((lot) => ({
      side: "long" as const,
      quantity: lot.quantity,
      entryPrice: lot.entryPrice,
      stopLossPrice: lot.stopLossPrice,
    })),
    ...state.shortLots.map((lot) => ({
      side: "short" as const,
      quantity: lot.quantity,
      entryPrice: lot.entryPrice,
      stopLossPrice: lot.stopLossPrice,
    })),
  ];
});
const positions = computed(() =>
  (["long", "short"] as const)
    .map((side) => {
      const lots = reportLots.value.filter((lot) => lot.side === side);
      const quantity = lots.reduce((total, lot) => total + lot.quantity, 0);
      if (quantity <= 0) return null;
      return {
        side,
        quantity,
        entryPrice:
          lots.reduce((total, lot) => total + lot.quantity * lot.entryPrice, 0) /
          quantity,
        lotCount: lots.length,
        stopLossPrices: [
          ...new Set(
            lots
              .map((lot) => lot.stopLossPrice)
              .filter((price): price is number => price !== null),
          ),
        ].sort((left, right) => left - right),
      };
    })
    .filter((position) => position !== null),
);
const reportMetrics = computed(() => {
  const state = portfolio.value;
  if (!state) return null;

  const longQuantity = state.longLots.reduce(
    (total, lot) => total + lot.quantity,
    0,
  );
  const shortQuantity = state.shortLots.reduce(
    (total, lot) => total + lot.quantity,
    0,
  );
  const equity =
    currentPrice.value === null
      ? state.cash
      : state.cash +
        longQuantity * currentPrice.value -
        shortQuantity * currentPrice.value;
  const unrealizedPnl =
    currentPrice.value === null
      ? 0
      : reportLots.value.reduce(
          (total, lot) =>
            total +
            (lot.side === "long"
              ? currentPrice.value! - lot.entryPrice
              : lot.entryPrice - currentPrice.value!) *
              lot.quantity,
          0,
        );
  return {
    equity,
    availableCash: state.cash - state.reservedCollateral,
    reservedCollateral: state.reservedCollateral,
    totalPnl: equity - state.initialCash,
    realizedPnl: state.realizedPnl,
    closedTrades: state.closedTrades,
    unrealizedPnl,
  };
});

const EXECUTIONS_PER_PAGE = 20;
const executionsPage = ref(1);
const paginatedExecutions = computed(() => {
  const start = (executionsPage.value - 1) * EXECUTIONS_PER_PAGE;
  return executions.value.slice(start, start + EXECUTIONS_PER_PAGE);
});
const executionRangeLabel = computed(() => {
  if (executions.value.length === 0) return "0 executions";
  const start = (executionsPage.value - 1) * EXECUTIONS_PER_PAGE + 1;
  const end = Math.min(
    start + EXECUTIONS_PER_PAGE - 1,
    executions.value.length,
  );
  return `${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${executions.value.length.toLocaleString("en-US")} executions`;
});
watch(
  () => Math.ceil(executions.value.length / EXECUTIONS_PER_PAGE),
  (pageCount) => {
    executionsPage.value = Math.min(
      executionsPage.value,
      Math.max(1, pageCount),
    );
  },
);
watch(
  () => props.report.status.backtest_id,
  () => {
    executionsPage.value = 1;
  },
);

const columns: TableColumn<ExecutionRow>[] = [
  {
    accessorKey: "positionSide",
    header: "Position",
    cell: ({ row }) => row.original.positionSide === "long" ? "Long" : "Short",
  },
  {
    accessorKey: "effect",
    header: "Execution",
    cell: ({ row }) => formatExecutionLabel(row.original),
  },
  {
    accessorKey: "timestamp",
    header: "Time",
    cell: ({ row }) => formatDate(row.original.timestamp),
  },
  {
    accessorKey: "strategy",
    header: "Strategy",
  },
  {
    accessorKey: "price",
    header: "Price",
    cell: ({ row }) => `${formatNumber(row.original.price)} USDT`,
  },
  {
    accessorKey: "quantity",
    header: "Quantity",
    cell: ({ row }) => quantityFormatter.format(row.original.quantity),
  },
  {
    accessorKey: "tradePnl",
    header: "Realized P&L",
    cell: ({ row }) =>
      row.original.tradePnl === null
        ? "—"
        : `${row.original.tradePnl >= 0 ? "+" : ""}${formatNumber(row.original.tradePnl)} USDT`,
    meta: {
      class: {
        td: "text-right font-medium",
        th: "text-right",
      },
    },
  },
];

function formatNumber(value: number): string {
  return formatter.format(value);
}

function formatDate(timestamp: number): string {
  return new Intl.DateTimeFormat("en-US", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(timestamp));
}

function formatExecutionLabel(execution: ExecutionRow): string {
  const label =
    execution.effect.charAt(0).toUpperCase() + execution.effect.slice(1);
  if (!execution.reason) return label;
  return `${label} · ${execution.reason === "stop-loss" ? "Stop-loss" : "Margin liquidation"}`;
}

function formatTradePnl(value: number | null): string {
  if (value === null) return "—";
  return `${value >= 0 ? "+" : ""}${formatNumber(value)} USDT`;
}
</script>

<template>
  <div
    class="backtest-report"
    :class="{ 'backtest-report-pocket': pocket }"
  >
    <div class="report-context">
      <span>{{ report.status.symbol ?? "—" }}</span>
      <span>
        Cursor · candle
        {{
          report.status.index === null
            ? "0"
            : (report.status.index + 1).toLocaleString("en-US")
        }}
        / {{ report.status.size.toLocaleString("en-US") }}
      </span>
      <span v-if="report.status.candle">
        {{ formatDate(report.status.candle.timestamp) }}
      </span>
    </div>

    <div v-if="reportMetrics" class="report-metrics">
      <UCard variant="subtle">
        <p>Equity</p>
        <strong>{{ formatNumber(reportMetrics.equity) }} USDT</strong>
      </UCard>
      <UCard variant="subtle">
        <p>Available cash</p>
        <strong>{{ formatNumber(reportMetrics.availableCash) }} USDT</strong>
      </UCard>
      <UCard variant="subtle">
        <p>Reserved collateral</p>
        <strong>{{ formatNumber(reportMetrics.reservedCollateral) }} USDT</strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L total</p>
        <strong
          :class="
            reportMetrics.totalPnl >= 0
              ? 'report-positive'
              : 'report-negative'
          "
        >
          {{ reportMetrics.totalPnl >= 0 ? "+" : ""
          }}{{ formatNumber(reportMetrics.totalPnl) }} USDT
        </strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L realizado</p>
        <strong
          :class="
            reportMetrics.realizedPnl >= 0
              ? 'report-positive'
              : 'report-negative'
          "
        >
          {{ reportMetrics.realizedPnl >= 0 ? "+" : ""
          }}{{ formatNumber(reportMetrics.realizedPnl) }} USDT
        </strong>
      </UCard>
      <UCard variant="subtle">
        <p>Closed positions</p>
        <strong>{{ reportMetrics.closedTrades.toLocaleString("en-US") }}</strong>
      </UCard>
      <UCard variant="subtle">
        <p>P&L no realizado</p>
        <strong
          :class="
            reportMetrics.unrealizedPnl >= 0
              ? 'report-positive'
              : 'report-negative'
          "
        >
          {{ reportMetrics.unrealizedPnl >= 0 ? "+" : ""
          }}{{ formatNumber(reportMetrics.unrealizedPnl) }} USDT
        </strong>
      </UCard>
    </div>

    <template v-if="reportMetrics">
      <div class="report-position-bar" role="group" aria-label="Position status">
        <UBadge
          v-if="positions.length === 0"
          color="neutral"
          variant="subtle"
          size="sm"
        >
          No active trade
        </UBadge>
        <div
          v-for="position in positions"
          :key="position.side"
          class="report-position"
        >
          <Triangle
            :size="16"
            :class="
              position.side === 'long'
                ? 'report-positive'
                : 'report-negative'
            "
            fill="currentColor"
            aria-hidden="true"
          />
          <span
            class="report-position-detail report-position-identity"
            :title="`Open ${position.side} · ${quantityFormatter.format(position.quantity)} ${report.status.symbol}`"
          >
            Open {{ position.side }} ·
            {{ quantityFormatter.format(position.quantity) }}
            {{ report.status.symbol }}
          </span>
          <span
            class="report-position-detail report-position-entry"
            :title="`${position.lotCount} ${position.lotCount === 1 ? 'entry' : 'entries'} · Avg. entry: ${formatNumber(position.entryPrice)} USDT`"
          >
            {{ position.lotCount }} {{ position.lotCount === 1 ? "entry" : "entries" }}
            · Avg. entry: {{ formatNumber(position.entryPrice) }} USDT
          </span>
          <span
            v-if="position.stopLossPrices.length > 0"
            class="report-position-detail report-position-stop"
            :title="`Stop-loss: ${position.stopLossPrices.map(formatNumber).join(' · ')} USDT`"
          >
            Stop-loss:
            {{ position.stopLossPrices.map(formatNumber).join(" · ") }} USDT
          </span>
          <span
            v-if="currentPrice !== null"
            class="report-position-detail report-position-cursor"
            :title="`Cursor price: ${formatNumber(currentPrice)} USDT`"
          >
            Cursor price: {{ formatNumber(currentPrice) }} USDT
          </span>
        </div>
      </div>
    </template>

    <section
      class="report-executions"
      aria-labelledby="report-executions-heading"
    >
      <div class="report-section-heading">
        <h3
          id="report-executions-heading"
          class="report-executions-heading"
        >
          Executions
        </h3>
        <span>{{ executionRangeLabel }}</span>
      </div>
      <div v-if="pocket" class="report-execution-cards">
        <UCard
          v-for="execution in paginatedExecutions"
          :key="execution.id"
          variant="subtle"
          class="report-execution-card"
          :ui="{ body: 'p-3' }"
        >
          <div class="report-execution-card-heading">
            <strong>{{ execution.positionSide === "long" ? "Long" : "Short" }}</strong>
            <span>{{ formatExecutionLabel(execution) }}</span>
          </div>
          <dl class="report-execution-details">
            <div>
              <dt>Time</dt>
              <dd>{{ formatDate(execution.timestamp) }}</dd>
            </div>
            <div>
              <dt>Strategy</dt>
              <dd>{{ execution.strategy }}</dd>
            </div>
            <div>
              <dt>Price</dt>
              <dd>{{ formatNumber(execution.price) }} USDT</dd>
            </div>
            <div>
              <dt>Quantity</dt>
              <dd>{{ quantityFormatter.format(execution.quantity) }}</dd>
            </div>
            <div>
              <dt>Realized P&amp;L</dt>
              <dd
                :class="
                  execution.tradePnl === null
                    ? ''
                    : execution.tradePnl >= 0
                      ? 'report-positive'
                      : 'report-negative'
                "
              >
                {{ formatTradePnl(execution.tradePnl) }}
              </dd>
            </div>
          </dl>
        </UCard>
        <p v-if="paginatedExecutions.length === 0" class="report-empty-state">
          No executions yet.
        </p>
      </div>
      <UTable
        v-else
        :data="paginatedExecutions"
        :columns="columns"
        sticky
        class="max-h-[min(32vh,22rem)]"
        :ui="{ root: 'overflow-x-auto overflow-y-scroll' }"
        :empty-state="{ icon: 'i-lucide-chart-no-axes-combined', label: 'No executions yet.' }"
      />
      <div
        v-if="executions.length > EXECUTIONS_PER_PAGE"
        class="report-executions-pagination"
      >
        <UPagination
          v-model:page="executionsPage"
          :total="executions.length"
          :items-per-page="EXECUTIONS_PER_PAGE"
          :sibling-count="1"
          show-edges
          size="sm"
          aria-label="Executions pagination"
        />
      </div>
    </section>

  </div>
</template>

<style scoped>
.backtest-report {
  display: grid;
  gap: var(--space-5);
}

.report-context,
.report-position,
.report-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--space-5);
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.report-context {
  flex-wrap: wrap;
}

.report-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: var(--space-5);
}

.report-metrics p {
  margin: 0 0 var(--space-4);
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.report-metrics strong {
  font-size: var(--text-body);
  font-weight: var(--text-subtitle--font-weight);
  line-height: var(--text-body--line-height);
  font-variant-numeric: tabular-nums;
}

.report-positive {
  color: var(--color-up);
}

.report-negative {
  color: var(--color-down);
}

.report-position {
  display: flex;
  height: 100%;
  flex: 1 1 0;
  min-width: 0;
  flex-wrap: nowrap;
  align-items: center;
  gap: var(--space-3);
  overflow: hidden;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: 0.5rem;
  color: var(--color-text);
}

.report-position-bar {
  display: flex;
  height: 3.5rem;
  min-width: 0;
  align-items: center;
  gap: var(--space-3);
  overflow: hidden;
  padding: var(--space-3);
  border: 1px solid var(--color-border);
  border-radius: 0.5rem;
}

.report-position-detail {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.report-position-identity {
  flex: 0 1 14rem;
}

.report-position-entry {
  flex: 0 1 15rem;
}

.report-position-stop,
.report-position-cursor {
  flex: 0 1 13rem;
}

.report-executions {
  min-width: 0;
}

.report-executions-pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: var(--space-5);
}

.report-section-heading {
  margin-bottom: var(--space-5);
}

.report-section-heading h3 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-title);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
  line-height: var(--text-title--line-height);
}

.report-section-heading .report-executions-heading {
  font-size: var(--text-subtitle);
  font-weight: var(--text-subtitle--font-weight);
  letter-spacing: var(--text-subtitle--letter-spacing);
  line-height: var(--text-subtitle--line-height);
}

.report-executions :deep(table) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.backtest-report-pocket {
  gap: var(--space-4);
}

.backtest-report-pocket .report-context {
  align-items: flex-start;
  flex-direction: column;
  gap: var(--space-2);
}

.backtest-report-pocket .report-metrics {
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
}

.backtest-report-pocket .report-metrics :deep([data-slot="body"]) {
  padding: var(--space-3);
}

.backtest-report-pocket .report-metrics p {
  margin-bottom: var(--space-2);
}

.backtest-report-pocket .report-metrics strong {
  display: block;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
  overflow-wrap: anywhere;
}

.backtest-report-pocket .report-position-bar {
  height: auto;
  flex-direction: column;
  align-items: stretch;
  gap: var(--space-3);
  padding: var(--space-3);
}

.backtest-report-pocket .report-position {
  height: auto;
  width: 100%;
  flex: 1 1 auto;
  flex-direction: column;
  align-items: flex-start;
  gap: var(--space-2);
}

.backtest-report-pocket .report-position-detail {
  width: 100%;
  flex: 0 1 auto;
  white-space: normal;
  overflow-wrap: anywhere;
}

.backtest-report-pocket .report-section-heading {
  gap: var(--space-3);
}

.backtest-report-pocket .report-execution-cards {
  display: grid;
  max-height: min(32vh, 22rem);
  gap: var(--space-3);
  overflow-y: auto;
  padding: 1px;
}

.report-execution-card-heading {
  display: flex;
  flex-wrap: wrap;
  align-items: baseline;
  justify-content: space-between;
  gap: var(--space-2);
}

.report-execution-card-heading strong {
  color: var(--color-text);
  font-size: var(--text-small);
  font-weight: var(--text-subtitle--font-weight);
}

.report-execution-card-heading span {
  color: var(--color-muted);
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.report-execution-details {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--space-3);
  margin: var(--space-3) 0 0;
}

.report-execution-details > div {
  min-width: 0;
}

.report-execution-details dt {
  color: var(--color-muted);
  font-size: var(--text-chart-legend);
  line-height: var(--text-chart-legend--line-height);
}

.report-execution-details dd {
  margin: 0;
  overflow-wrap: anywhere;
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}

.report-empty-state {
  margin: 0;
  padding: var(--space-4);
  color: var(--color-muted);
  font-size: var(--text-small);
  text-align: center;
}
</style>
