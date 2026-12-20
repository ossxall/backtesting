import type { OhlcvBar } from "../indicators/series/types.js";
import type { PortfolioSnapshot } from "../portfolio/portfolio.js";

/** Position direction tracked independently from the transaction side. */
export type PositionSide = "long" | "short";
export type PositionAction = "open" | "add" | "reduce" | "close";
export type OrderSide = "buy" | "sell";
/** Legacy action vocabulary retained for fills and older strategy revisions. */
export type OrderEffect = PositionAction;
export type OrderType = "market" | "limit" | "stop";

export interface StrategySignalRecord {
  id: string;
  strategy: string;
  /** Actual transaction side for chart compatibility. */
  action: OrderSide;
  positionSide: PositionSide;
  effect: PositionAction;
  timeframe: string;
  completedAtIndex: number;
  fastValue: number;
  slowValue: number;
  stopLossPercent?: number;
}

export interface StrategyFillUpdate {
  orderId: string;
  signalId: string;
  positionSide: PositionSide;
  action: OrderSide;
  effect: PositionAction;
  index: number;
  price: number;
  quantity: number;
  tradePnl: number | null;
  reason?: "stop-loss" | "margin-liquidation";
}

/** Read-only execution context supplied immediately before strategy evaluation. */
export interface StrategyContext {
  index: number;
  symbol: string;
  candle: OhlcvBar;
  portfolio: PortfolioSnapshot;
  /** Fills from stops and pending orders processed before this update. */
  fills: readonly StrategyFillUpdate[];
}

interface StrategyOrderIntentBase {
  kind: "order";
  id: string;
  strategy: string;
  type: OrderType;
  timeframe: string;
  completedAtIndex: number;
  /** Fraction of initial cash to allocate to a long entry. */
  cashFraction?: number;
  /** Fraction of initial equity to allocate as short notional. */
  notionalFraction?: number;
  /** Required for limit and stop orders. */
  price?: number;
  /**
   * Signed distance from entry: negative for long stops, positive for short
   * stops (for example -1 for a long stop 1% below entry).
   */
  stopLossPercent?: number;
  /** Optional values retained as chart metadata. */
  fastValue?: number;
  slowValue?: number;
}

/**
 * New explicit position/action form plus the legacy long-only side/effect
 * form. Legacy intents continue to work and are normalized as long orders.
 */
export type StrategyOrderIntent = StrategyOrderIntentBase &
  (
    | {
        positionSide: PositionSide;
        action: "open" | "add";
        /** Exact entry quantity; omitted to use the configured sizing. */
        quantity?: number;
        side?: never;
        effect?: never;
      }
    | {
        positionSide: PositionSide;
        action: "reduce";
        /** Partial exits must specify an exact quantity. */
        quantity: number;
        side?: never;
        effect?: never;
      }
    | {
        positionSide: PositionSide;
        action: "close";
        /** A close exits the full position and must not specify a quantity. */
        quantity?: never;
        side?: never;
        effect?: never;
      }
    | {
        side: "buy";
        effect: "open" | "add";
        quantity?: number;
        positionSide?: never;
        action?: never;
      }
    | {
        side: "sell";
        effect: "reduce";
        quantity: number;
        positionSide?: never;
        action?: never;
      }
    | {
        side: "sell";
        effect: "close";
        quantity?: never;
        positionSide?: never;
        action?: never;
      }
  );

export interface StrategyExecutionConfig {
  pyramiding?: {
    enabled?: boolean;
    /** Maximum simultaneous entry lots per direction, including pending entries. */
    maxEntries?: number;
    /** Default cash allocation per long entry as a fraction of initial cash. */
    entryCashFraction?: number;
    /** Default short notional per entry as a fraction of initial cash. */
    entryNotionalFraction?: number;
  };
  margin?: {
    /** Initial margin required as a fraction of short notional. */
    initialMarginFraction?: number;
    /** Maintenance margin required as a fraction of short notional. */
    maintenanceMarginFraction?: number;
  };
}

export interface UserStrategy {
  update(
    indicatorValues: readonly import("../indicators/indicators.js").IndicatorValue[],
    context?: StrategyContext,
  ): StrategyOrderIntent[];
  applyOldState(state: unknown): void;
  getOldState(): unknown;
  execution?: StrategyExecutionConfig;
}
