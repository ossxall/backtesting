import { existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { Database } from "bun:sqlite";
import { valueAtIndex } from "./indicators.ts";
import { TIMEFRAMES, type BacktestResult, type Candle, type Timeframe } from "./types.ts";
import { canonicalJson } from "./canonical.ts";
import { ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION } from "./constants.ts";

const DECISIONS_SCHEMA = `
CREATE TABLE IF NOT EXISTS decisions (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w')),
  base_timeframe TEXT NOT NULL DEFAULT '1m' CHECK (base_timeframe = '1m'),
  candle_index INTEGER NOT NULL,
  strategy_id TEXT NOT NULL,
  strategy_version TEXT NOT NULL,
  decision_json TEXT NOT NULL,
  PRIMARY KEY (backtest_id, candle_index, strategy_id, strategy_version, timeframe),
  FOREIGN KEY (backtest_id, base_timeframe, candle_index)
    REFERENCES candles(backtest_id, timeframe, candle_index) ON DELETE CASCADE
);
`;

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS backtests (
  id TEXT PRIMARY KEY,
  created_at TEXT NOT NULL,
  dataset_path TEXT NOT NULL,
  dataset_hash TEXT NOT NULL,
  strategy_hash TEXT,
  config_json TEXT NOT NULL,
  engine_version TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status = 'complete')
);
CREATE TABLE IF NOT EXISTS candles (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w')),
  candle_index INTEGER NOT NULL,
  time INTEGER NOT NULL,
  open REAL NOT NULL,
  high REAL NOT NULL,
  low REAL NOT NULL,
  close REAL NOT NULL,
  volume REAL NOT NULL,
  PRIMARY KEY (backtest_id, timeframe, candle_index),
  UNIQUE (backtest_id, timeframe, time)
);
CREATE TABLE IF NOT EXISTS indicators (
  backtest_id TEXT NOT NULL REFERENCES backtests(id) ON DELETE CASCADE,
  indicator_id TEXT NOT NULL,
  version TEXT NOT NULL,
  timeframe TEXT NOT NULL CHECK (timeframe IN ('1m', '3m', '5m', '15m', '30m', '1h', '2h', '4h', '6h', '8h', '12h', '1d', '3d', '1w')),
  parameters_json TEXT NOT NULL,
  schema_version INTEGER NOT NULL,
  output_schema_json TEXT,
  visual_json TEXT NOT NULL,
  contract_hash TEXT,
  PRIMARY KEY (backtest_id, timeframe, indicator_id)
);
CREATE TABLE IF NOT EXISTS indicator_outputs (
  backtest_id TEXT NOT NULL,
  indicator_id TEXT NOT NULL,
  timeframe TEXT NOT NULL,
  candle_index INTEGER NOT NULL,
  outputs_json TEXT NOT NULL,
  PRIMARY KEY (backtest_id, timeframe, indicator_id, candle_index),
  FOREIGN KEY (backtest_id, timeframe, indicator_id)
    REFERENCES indicators(backtest_id, timeframe, indicator_id) ON DELETE CASCADE,
  FOREIGN KEY (backtest_id, timeframe, candle_index)
    REFERENCES candles(backtest_id, timeframe, candle_index) ON DELETE CASCADE
);
${DECISIONS_SCHEMA}
`;

export function openDatabase(path: string): Database {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(SCHEMA);
  migrateTimeframeConstraints(db);
  migrateDecisionSchema(db);
  ensureReproducibilityColumns(db);
  return db;
}

function ensureReproducibilityColumns(db: Database): void {
  const backtestColumns = db.query("PRAGMA table_info(backtests)").all() as Array<{ name: string }>;
  if (!backtestColumns.some((column) => column.name === "strategy_hash")) {
    db.exec("ALTER TABLE backtests ADD COLUMN strategy_hash TEXT");
  }
  const indicatorColumns = db.query("PRAGMA table_info(indicators)").all() as Array<{ name: string }>;
  if (!indicatorColumns.some((column) => column.name === "contract_hash")) {
    db.exec("ALTER TABLE indicators ADD COLUMN contract_hash TEXT");
  }
  if (!indicatorColumns.some((column) => column.name === "output_schema_json")) {
    db.exec("ALTER TABLE indicators ADD COLUMN output_schema_json TEXT");
  }
}

function migrateTimeframeConstraints(db: Database): void {
  const table = db.query(
    "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'candles'",
  ).get() as { sql?: string } | null;
  if (!table?.sql || !table.sql.includes("'1m', '30m', '1h'")) return;

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    const migrate = db.transaction(() => {
      db.exec(`
        CREATE TEMP TABLE __saved_candles AS SELECT * FROM candles;
        CREATE TEMP TABLE __saved_indicators AS SELECT * FROM indicators;
        CREATE TEMP TABLE __saved_indicator_outputs AS SELECT * FROM indicator_outputs;
        CREATE TEMP TABLE __saved_decisions AS SELECT * FROM decisions;
        DROP TABLE decisions;
        DROP TABLE indicator_outputs;
        DROP TABLE indicators;
        DROP TABLE candles;
      `);
      db.exec(SCHEMA);
      db.exec(`
        INSERT INTO candles SELECT * FROM __saved_candles;
        INSERT INTO indicators (
          backtest_id, indicator_id, version, timeframe, parameters_json,
          schema_version, visual_json
        ) SELECT
          backtest_id, indicator_id, version, timeframe, parameters_json,
          schema_version, visual_json
        FROM __saved_indicators;
        INSERT INTO indicator_outputs SELECT * FROM __saved_indicator_outputs;
        INSERT INTO decisions (
          backtest_id, timeframe, candle_index, strategy_id, strategy_version, decision_json
        ) SELECT
          backtest_id, '1m', candle_index, rule_id, 'legacy', decision_json
        FROM __saved_decisions;
        DROP TABLE __saved_decisions;
        DROP TABLE __saved_indicator_outputs;
        DROP TABLE __saved_indicators;
        DROP TABLE __saved_candles;
      `);
    });
    migrate();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function migrateDecisionSchema(db: Database): void {
  const columns = db.query("PRAGMA table_info(decisions)").all() as Array<{ name: string }>;
  const names = new Set(columns.map((column) => column.name));
  if (["backtest_id", "timeframe", "base_timeframe", "candle_index", "strategy_id", "strategy_version", "decision_json"]
    .every((name) => names.has(name))) return;
  if (!names.has("backtest_id") || !names.has("candle_index") || !names.has("decision_json")) {
    throw new Error("Cannot migrate the persisted decisions table: required legacy columns are missing.");
  }

  const timeframe = names.has("timeframe") ? "timeframe" : "'1m'";
  const strategyId = names.has("strategy_id")
    ? "strategy_id"
    : names.has("rule_id") ? "rule_id" : "'legacy'";
  const strategyVersion = names.has("strategy_version") ? "strategy_version" : "'legacy'";
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    const migrate = db.transaction(() => {
      db.exec("ALTER TABLE decisions RENAME TO __legacy_decisions");
      db.exec(DECISIONS_SCHEMA);
      db.exec(`
        INSERT INTO decisions (
          backtest_id, timeframe, candle_index, strategy_id, strategy_version, decision_json
        )
        SELECT backtest_id, ${timeframe}, candle_index, ${strategyId},
          ${strategyVersion}, decision_json
        FROM __legacy_decisions;
        DROP TABLE __legacy_decisions;
      `);
    });
    migrate();
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

export function openReadDatabase(path: string): Database {
  return new Database(path, { readonly: true, create: false });
}

export type PersistedBacktestSummary = {
  id: string;
  createdAt: string;
  dataset: string;
  status: "complete";
  candleCount: number;
  indicatorCount: number;
  decisionCount: number;
};

export function listPersistedBacktests(path: string): PersistedBacktestSummary[] {
  if (!existsSync(path)) return [];

  const db = openReadDatabase(path);
  try {
    const rows = db.query(`
      SELECT
        backtests.id AS id,
        backtests.created_at AS createdAt,
        backtests.config_json AS configJson,
        (SELECT COUNT(*) FROM candles WHERE backtest_id = backtests.id) AS candleCount,
        (SELECT COUNT(*) FROM indicators WHERE backtest_id = backtests.id) AS indicatorCount,
        (SELECT COUNT(*) FROM decisions WHERE backtest_id = backtests.id) AS decisionCount
      FROM backtests
      ORDER BY backtests.created_at DESC, backtests.id DESC
    `).all() as Array<{
      id: string;
      createdAt: string;
      configJson: string;
      candleCount: number;
      indicatorCount: number;
      decisionCount: number;
    }>;

    return rows.map((row) => {
      let dataset = "Unknown dataset";
      try {
        const config: unknown = JSON.parse(row.configJson);
        if (
          typeof config === "object" &&
          config !== null &&
          "dataset" in config &&
          typeof config.dataset === "string"
        ) {
          dataset = config.dataset;
        }
      } catch {
        // Keep malformed legacy config out of the API response.
      }

      return {
        id: row.id,
        createdAt: row.createdAt,
        dataset,
        status: "complete",
        candleCount: Number(row.candleCount),
        indicatorCount: Number(row.indicatorCount),
        decisionCount: Number(row.decisionCount),
      };
    });
  } finally {
    db.close();
  }
}

function json(value: unknown): string {
  return canonicalJson(value);
}

export function persistBacktest(path: string, result: BacktestResult): void {
  const db = openDatabase(path);
  try {
    const persist = db.transaction(() => {
      db.query(`
        INSERT OR IGNORE INTO backtests
          (id, created_at, dataset_path, dataset_hash, strategy_hash, config_json, engine_version, schema_version, status)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'complete')
      `).run(result.id, result.createdAt, result.datasetPath, result.datasetHash,
        result.strategyHash ?? null, json(result.config), ENGINE_VERSION, PERSISTENCE_SCHEMA_VERSION);

      const existing = db.query("SELECT id FROM backtests WHERE id = ?").get(result.id);
      if (!existing) throw new Error(`Failed to persist backtest '${result.id}'.`);
      const insertCandle = db.query(`
        INSERT OR IGNORE INTO candles
          (backtest_id, timeframe, candle_index, time, open, high, low, close, volume)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const timeframe of TIMEFRAMES) {
        for (const candle of result.candles[timeframe] ?? []) {
          insertCandle.run(result.id, timeframe, candle.index, candle.time, candle.open,
            candle.high, candle.low, candle.close, candle.volume);
        }
      }

      const insertIndicator = db.query(`
        INSERT OR IGNORE INTO indicators
          (backtest_id, indicator_id, version, timeframe, parameters_json, schema_version, output_schema_json, visual_json, contract_hash)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertOutput = db.query(`
        INSERT OR IGNORE INTO indicator_outputs
          (backtest_id, indicator_id, timeframe, candle_index, outputs_json)
        VALUES (?, ?, ?, ?, ?)
      `);
      for (const indicator of result.indicators) {
        insertIndicator.run(result.id, indicator.id, indicator.version, indicator.timeframe,
          json(indicator.parameters), indicator.schemaVersion,
          indicator.outputSchema === undefined ? null : json(indicator.outputSchema),
          json(indicator.visual), indicator.contractHash ?? null);
        const bars = result.candles[indicator.timeframe] ?? [];
        for (let index = 0; index < bars.length; index += 1) {
          insertOutput.run(result.id, indicator.id, indicator.timeframe, index,
            json(valueAtIndex(indicator.outputs, index, bars.length)));
        }
      }
      const insertDecision = db.query(`
        INSERT OR IGNORE INTO decisions (
          backtest_id, timeframe, candle_index, strategy_id, strategy_version, decision_json
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const decision of result.decisions) {
        insertDecision.run(
          result.id,
          decision.timeframe,
          decision.index,
          decision.strategyId,
          decision.strategyVersion,
          json(decision.value),
        );
      }
    });
    persist();
  } finally {
    db.close();
  }
}

export function loadCandles(db: Database, backtestId: string, timeframe: Timeframe): Candle[] {
  return db.query(`
    SELECT candle_index AS "index", time, open, high, low, close, volume
    FROM candles WHERE backtest_id = ? AND timeframe = ? ORDER BY candle_index
  `).all(backtestId, timeframe) as Candle[];
}
