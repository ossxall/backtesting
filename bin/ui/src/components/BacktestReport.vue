<script setup lang="ts">
import type { TableColumn } from "@nuxt/ui";
import { computed, ref, watch } from "vue";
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

interface TradeRow {
  id: string;
  positionSide: "long" | "short";
  entryTimestamp: number;
  entryIndex: number;
  entryPrice: number;
  quantity: number;
  exitTimestamp: number | null;
  exitIndex: number | null;
  exitPrice: number | null;
  pnl: number | null;
  pnlPercent: number | null;
  open: boolean;
}

const props = defineProps<{
  report: ConfirmedBacktestReport;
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
const trades = computed<TradeRow[]>(() => {
  const openTrades: TradeRow[] = [];
  const completed: TradeRow[] = [];
  const orderedIntents = executionIntents.value;

  for (const intent of orderedIntents) {
    const fill = intent.payload;
    const positionSide = fill.positionSide;
    if (fill.effect === "open" || fill.effect === "add") {
      openTrades.push({
        id: intent.eventId,
        positionSide,
        entryTimestamp: fill.timestamp,
        entryIndex: fill.index,
        entryPrice: fill.price,
        quantity: fill.quantity,
        exitTimestamp: null,
        exitIndex: null,
        exitPrice: null,
        pnl: null,
        pnlPercent: null,
        open: true,
      });
      continue;
    }

    let remaining = fill.quantity;
    let closedIndex = 0;
    while (remaining > 1e-10) {
      const openTradeIndex = openTrades.findIndex(
        (trade) => trade.positionSide === positionSide,
      );
      if (openTradeIndex < 0) break;
      const openTrade = openTrades[openTradeIndex]!;
      const closedQuantity = Math.min(remaining, openTrade.quantity);
      const pnl =
        (positionSide === "long"
          ? fill.price - openTrade.entryPrice
          : openTrade.entryPrice - fill.price) * closedQuantity;
      completed.push({
        ...openTrade,
        id: `${intent.eventId}:${closedIndex}`,
        quantity: closedQuantity,
        exitTimestamp: fill.timestamp,
        exitIndex: fill.index,
        exitPrice: fill.price,
        pnl,
        pnlPercent:
          openTrade.entryPrice * closedQuantity === 0
            ? null
            : (pnl / (openTrade.entryPrice * closedQuantity)) * 100,
        open: false,
      });
      openTrade.quantity -= closedQuantity;
      remaining -= closedQuantity;
      closedIndex += 1;
      if (openTrade.quantity <= 1e-10) openTrades.splice(openTradeIndex, 1);
    }
  }

  for (const openTrade of openTrades) {
    completed.push({
      ...openTrade,
      pnl: null,
      pnlPercent: null,
    });
  }
  return completed.reverse();
});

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
const closedTrades = computed(() => trades.value.filter((trade) => !trade.open));
const winRate = computed(() => {
  if (closedTrades.value.length === 0) return 0;
  const winners = closedTrades.value.filter(
    (trade) => (trade.pnl ?? 0) > 0,
  ).length;
  return (winners / closedTrades.value.length) * 100;
});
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
    winRate: winRate.value,
    unrealizedPnl,
  };
});

const TRADES_PER_PAGE = 20;
const tradesPage = ref(1);
const paginatedTrades = computed(() => {
  const start = (tradesPage.value - 1) * TRADES_PER_PAGE;
  return trades.value
    .slice(start, start + TRADES_PER_PAGE)
    .map((trade) => {
      if (!trade.open || currentPrice.value === null) return trade;
      const pnl =
        (trade.positionSide === "long"
          ? currentPrice.value - trade.entryPrice
          : trade.entryPrice - currentPrice.value) * trade.quantity;
      return {
        ...trade,
        pnl,
        pnlPercent:
          trade.entryPrice * trade.quantity === 0
            ? null
            : (pnl / (trade.entryPrice * trade.quantity)) * 100,
      };
    });
});
const tradeRangeLabel = computed(() => {
  if (trades.value.length === 0) return "0 rows";
  const start = (tradesPage.value - 1) * TRADES_PER_PAGE + 1;
  const end = Math.min(start + TRADES_PER_PAGE - 1, trades.value.length);
  return `${start.toLocaleString("en-US")}–${end.toLocaleString("en-US")} of ${trades.value.length.toLocaleString("en-US")} rows`;
});
watch(
  () => Math.ceil(trades.value.length / TRADES_PER_PAGE),
  (pageCount) => {
    tradesPage.value = Math.min(tradesPage.value, Math.max(1, pageCount));
  },
);
watch(
  () => props.report.status.backtest_id,
  () => {
    tradesPage.value = 1;
  },
);

const columns: TableColumn<TradeRow>[] = [
  {
    accessorKey: "positionSide",
    header: "Position",
    cell: ({ row }) => row.original.positionSide === "long" ? "Long" : "Short",
  },
  {
    accessorKey: "entryTimestamp",
    header: "Entry",
    cell: ({ row }) => formatDate(row.original.entryTimestamp),
  },
  {
    accessorKey: "entryPrice",
    header: "Entry price",
    cell: ({ row }) => `${formatNumber(row.original.entryPrice)} USDT`,
  },
  {
    accessorKey: "exitTimestamp",
    header: "Exit",
    cell: ({ row }) =>
      row.original.open
        ? "Open"
        : formatDate(row.original.exitTimestamp!),
  },
  {
    accessorKey: "exitPrice",
    header: "Exit price",
    cell: ({ row }) =>
      row.original.exitPrice === null
        ? "—"
        : `${formatNumber(row.original.exitPrice)} USDT`,
  },
  {
    accessorKey: "quantity",
    header: "Quantity",
    cell: ({ row }) => quantityFormatter.format(row.original.quantity),
  },
  {
    accessorKey: "pnl",
    header: "P&L",
    cell: ({ row }) =>
      row.original.pnl === null
        ? "—"
        : `${row.original.pnl >= 0 ? "+" : ""}${formatNumber(row.original.pnl)} USDT`,
    meta: {
      class: {
        td: "text-right font-medium",
        th: "text-right",
      },
    },
  },
  {
    accessorKey: "pnlPercent",
    header: "Retorno",
    cell: ({ row }) =>
      row.original.pnlPercent === null
        ? "—"
        : `${row.original.pnlPercent >= 0 ? "+" : ""}${formatNumber(row.original.pnlPercent)}%`,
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
</script>

<template>
  <div class="backtest-report">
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
        <p>Closed trades</p>
        <strong>{{ reportMetrics.closedTrades.toLocaleString("en-US") }}</strong>
      </UCard>
      <UCard variant="subtle">
        <p>Tasa de acierto</p>
        <strong>{{ formatNumber(reportMetrics.winRate) }}%</strong>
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
      <div
        v-for="position in positions"
        :key="position.side"
        class="report-position"
      >
        <span>
          Open {{ position.side }} ·
          {{ quantityFormatter.format(position.quantity) }}
          {{ report.status.symbol }}
        </span>
        <span>
          {{ position.lotCount }} {{ position.lotCount === 1 ? "entry" : "entries" }}
          · Avg. entry: {{ formatNumber(position.entryPrice) }} USDT
        </span>
        <span v-if="position.stopLossPrices.length > 0">
          Stop-loss:
          {{ position.stopLossPrices.map(formatNumber).join(" · ") }} USDT
        </span>
        <span v-if="currentPrice !== null">
          Cursor price: {{ formatNumber(currentPrice) }} USDT
        </span>
      </div>
    </template>

    <section class="report-trades" aria-labelledby="report-trades-heading">
      <div class="report-section-heading">
        <h3 id="report-trades-heading">Trades</h3>
        <span>{{ tradeRangeLabel }}</span>
      </div>
      <UTable
        :data="paginatedTrades"
        :columns="columns"
        sticky
        class="max-h-[min(32vh,22rem)]"
        :empty-state="{ icon: 'i-lucide-chart-no-axes-combined', label: 'No trades executed yet.' }"
      />
      <div
        v-if="trades.length > TRADES_PER_PAGE"
        class="report-trades-pagination"
      >
        <UPagination
          v-model:page="tradesPage"
          :total="trades.length"
          :items-per-page="TRADES_PER_PAGE"
          :sibling-count="1"
          show-edges
          size="sm"
          aria-label="Trades pagination"
        />
      </div>
    </section>

  </div>
</template>

<style scoped>
.backtest-report {
  display: grid;
  gap: 1rem;
}

.report-context,
.report-position,
.report-section-heading {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 0.75rem;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.report-context {
  flex-wrap: wrap;
}

.report-metrics {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
  gap: 0.6rem;
}

.report-metrics p {
  margin: 0 0 0.45rem;
  color: var(--color-muted);
  font-size: var(--text-small);
}

.report-metrics strong {
  font-size: var(--text-body);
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
  flex-wrap: wrap;
  justify-content: flex-start;
  padding: 0.75rem;
  border: 1px solid var(--color-border);
  border-radius: 0.5rem;
  color: var(--color-text);
}

.report-trades {
  min-width: 0;
}

.report-trades-pagination {
  display: flex;
  justify-content: flex-end;
  margin-top: 0.75rem;
}

.report-section-heading {
  margin-bottom: 0.5rem;
}

.report-section-heading h3 {
  margin: 0;
  color: var(--color-text);
  font-size: var(--text-title);
  font-weight: var(--text-title--font-weight);
  letter-spacing: var(--text-title--letter-spacing);
  line-height: var(--text-title--line-height);
}

.report-trades :deep(table) {
  font-size: var(--text-small);
  line-height: var(--text-small--line-height);
}
</style>
