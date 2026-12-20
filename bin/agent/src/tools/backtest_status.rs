use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde_json::Value;
use std::time::Duration;

use crate::config::MasterConfig;

#[derive(Clone, Debug)]
pub struct CurrentBacktestState {
    pub summary: String,
    pub configured_timeframes: Option<Vec<String>>,
    pub configured_indicators: Option<Vec<ConfiguredIndicator>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ConfiguredIndicator {
    pub name: String,
    pub timeframe: String,
}

/// Recognize direct status questions so they are answered locally instead of
/// being mistaken for indicator-generation requests.
pub fn is_status_request(message: &str) -> bool {
    let normalized = message
        .to_lowercase()
        .replace(['?', '¿', '!', '¡', '.', ',', ':', ';'], " ");
    let words: Vec<&str> = normalized.split_whitespace().collect();
    let asks_which_indicators = words.windows(2).any(|pair| {
        matches!(
            pair,
            ["que", "indicadores"]
                | ["qué", "indicadores"]
                | ["cuales", "indicadores"]
                | ["cuáles", "indicadores"]
                | ["which", "indicators"]
                | ["what", "indicators"]
        )
    });
    let refers_to_current_state = words.iter().any(|word| {
        matches!(
            *word,
            "actual"
                | "actualmente"
                | "activo"
                | "activos"
                | "configurado"
                | "configurados"
                | "current"
                | "active"
                | "configured"
                | "backtest"
                | "backtesting"
        )
    });
    if asks_which_indicators && refers_to_current_state {
        return true;
    }

    if words.is_empty()
        || words.iter().any(|word| {
            matches!(
                *word,
                "indicator"
                    | "indicators"
                    | "indicador"
                    | "indicadores"
                    | "strategy"
                    | "strategies"
                    | "estrategia"
                    | "estrategias"
                    | "code"
                    | "código"
                    | "codigo"
            )
        })
    {
        return false;
    }

    let has_status_term = words.iter().any(|word| {
        matches!(
            *word,
            "estado"
                | "status"
                | "progreso"
                | "progress"
                | "avance"
                | "situacion"
                | "situación"
                | "current"
                | "actual"
        )
    });
    let has_backtest_context = words.iter().any(|word| {
        matches!(
            *word,
            "backtest" | "backtesting" | "prueba" | "simulacion" | "simulación"
        )
    });
    let asks_how_it_is_going = words.windows(2).any(|pair| {
        matches!(
            pair,
            ["como", "va"]
                | ["cómo", "va"]
                | ["como", "esta"]
                | ["cómo", "está"]
                | ["how", "going"]
        )
    }) || words.windows(3).any(|triple| {
        matches!(
            triple,
            ["que", "tal", "va"] | ["qué", "tal", "va"] | ["how", "is", "it"]
        )
    }) || words.windows(4).any(|quad| {
        matches!(
            quad,
            ["how", "is", "it", "going"] | ["how", "is", "the", "backtest"]
        )
    });

    (has_status_term && (has_backtest_context || words.len() <= 4)) || asks_how_it_is_going
}

pub async fn read_current(config: &MasterConfig, locale: &str) -> Result<CurrentBacktestState> {
    let client = reqwest::Client::builder()
        .timeout(Duration::from_secs(config.timeout_seconds))
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .build()
        .context("could not initialize Master status client")?;
    let base = config.base_url.trim_end_matches('/');

    let snapshot = client
        .get(format!("{base}/master/engine-state"))
        .send()
        .await
        .context("could not read current backtest state")?
        .error_for_status()
        .context("Master rejected the backtest status query")?
        .json::<Value>()
        .await
        .context("Master returned invalid backtest state")?;
    let playback = client
        .get(format!("{base}/master/playback"))
        .send()
        .await
        .context("could not read playback settings")?
        .error_for_status()
        .context("Master rejected the playback settings query")?
        .json::<Value>()
        .await
        .context("Master returned invalid playback settings")?;

    let configured_timeframes = configured_timeframes(&snapshot);
    let configured_indicators = configured_indicators(&snapshot);
    let mut summary = format_snapshot(&snapshot, &playback, locale)?;
    if let Some(timeframes) = &configured_timeframes {
        let label = if locale.to_lowercase().starts_with("es") {
            "Timeframes configurados en el backtest actual"
        } else {
            "Timeframes configured in the current backtest"
        };
        summary.push_str(&format!(" {label}: {}.", timeframes.join(", ")));
    }
    if snapshot.get("engine_state").is_some_and(Value::is_object) {
        summary.push(' ');
        summary.push_str(&format_configured_indicators(
            configured_indicators.as_deref(),
            locale,
        ));
    }

    Ok(CurrentBacktestState {
        summary,
        configured_timeframes,
        configured_indicators,
    })
}

fn configured_indicators(snapshot: &Value) -> Option<Vec<ConfiguredIndicator>> {
    let entries = snapshot
        .pointer("/engine_state/indicator/configuredIndicators")?
        .as_array()?;
    let mut indicators = Vec::with_capacity(entries.len());
    for entry in entries {
        let name = entry.get("name")?.as_str()?.trim();
        let timeframe = entry.get("timeframe")?.as_str()?.trim();
        if name.is_empty() || timeframe.is_empty() {
            return None;
        }
        indicators.push(ConfiguredIndicator {
            name: name.to_owned(),
            timeframe: timeframe.to_owned(),
        });
    }
    Some(indicators)
}

fn format_configured_indicators(
    indicators: Option<&[ConfiguredIndicator]>,
    locale: &str,
) -> String {
    let spanish = locale.to_lowercase().starts_with("es");
    match indicators {
        Some(indicators) if indicators.is_empty() => {
            if spanish {
                "Indicadores configurados en la revisión activa: ninguno.".to_owned()
            } else {
                "Indicators configured in the active revision: none.".to_owned()
            }
        }
        Some(indicators) => {
            let entries = indicators
                .iter()
                .map(|indicator| format!("{} ({})", indicator.name, indicator.timeframe))
                .collect::<Vec<_>>()
                .join(", ");
            if spanish {
                format!("Indicadores configurados en la revisión activa: {entries}.")
            } else {
                format!("Indicators configured in the active revision: {entries}.")
            }
        }
        None => {
            if spanish {
                "No se pudo determinar el inventario de indicadores de la revisión activa."
                    .to_owned()
            } else {
                "Could not determine the active revision's indicator inventory.".to_owned()
            }
        }
    }
}

fn configured_timeframes(snapshot: &Value) -> Option<Vec<String>> {
    let entries = snapshot
        .pointer("/engine_state/aggregator/timeframes")?
        .as_array()?;
    let mut timeframes = vec!["1m".to_owned()];
    for entry in entries {
        let minutes = entry.get("minutes")?.as_u64()?;
        if minutes <= 1 {
            return None;
        }
        timeframes.push(format_timeframe(minutes));
    }
    timeframes.dedup();
    Some(timeframes)
}

fn format_timeframe(minutes: u64) -> String {
    if minutes % 1_440 == 0 {
        format!("{}d", minutes / 1_440)
    } else if minutes % 60 == 0 {
        format!("{}h", minutes / 60)
    } else {
        format!("{minutes}m")
    }
}

pub fn requested_timeframes(message: &str) -> Vec<String> {
    let normalized = message
        .to_lowercase()
        .replace('á', "a")
        .replace('é', "e")
        .replace('í', "i")
        .replace('ó', "o")
        .replace('ú', "u");
    let tokens: Vec<String> = normalized
        .split(|character: char| !character.is_ascii_alphanumeric())
        .filter(|token| !token.is_empty())
        .map(str::to_owned)
        .collect();
    let mut requested = Vec::new();
    for (index, token) in tokens.iter().enumerate() {
        if let Some(timeframe) = parse_timeframe_token(token) {
            requested.push(timeframe);
            continue;
        }
        if let Ok(value) = token.parse::<u64>()
            && let Some(unit) = tokens.get(index + 1)
            && let Some(timeframe) = format_timeframe_with_unit(value, unit)
        {
            requested.push(timeframe);
        }
    }
    requested.sort();
    requested.dedup();
    requested
}

fn parse_timeframe_token(token: &str) -> Option<String> {
    let digit_count = token.bytes().take_while(u8::is_ascii_digit).count();
    if digit_count == 0 || digit_count == token.len() {
        return None;
    }
    let value = token[..digit_count].parse::<u64>().ok()?;
    format_timeframe_with_unit(value, &token[digit_count..])
}

fn format_timeframe_with_unit(value: u64, unit: &str) -> Option<String> {
    let multiplier = match unit {
        "m" | "min" | "mins" | "minute" | "minutes" | "minuto" | "minutos" => 1,
        "h" | "hr" | "hrs" | "hour" | "hours" | "hora" | "horas" => 60,
        "d" | "day" | "days" | "dia" | "dias" => 1_440,
        "w" | "week" | "weeks" | "semana" | "semanas" => 10_080,
        _ => return None,
    };
    let minutes = value.checked_mul(multiplier)?;
    if minutes == 0 {
        return None;
    }
    Some(format_timeframe(minutes))
}

pub fn timeframe_clarification(
    locale: &str,
    requested: &[String],
    current_state: Option<&CurrentBacktestState>,
) -> Option<String> {
    let timeframe = requested.first()?;
    let spanish = locale.to_lowercase().starts_with("es");
    let Some(state) = current_state else {
        return Some(if spanish {
            format!(
                "No pude consultar el estado actual del backtest, así que no puedo confirmar si {timeframe} está configurado. ¿Quieres indicar un timeframe que ya esté configurado o revisar primero la configuración?"
            )
        } else {
            format!(
                "I couldn't check the current backtest state, so I can't confirm whether {timeframe} is configured. Would you like to specify a configured timeframe or check the configuration first?"
            )
        });
    };
    let Some(configured) = state.configured_timeframes.as_ref() else {
        return Some(if spanish {
            format!(
                "No pude confirmar los timeframes configurados del backtest actual. ¿Quieres verificar si {timeframe} está disponible o prefieres indicarme otro timeframe?"
            )
        } else {
            format!(
                "I couldn't confirm the timeframes configured for the current backtest. Would you like to verify whether {timeframe} is available, or specify another timeframe?"
            )
        });
    };
    let unsupported: Vec<_> = requested
        .iter()
        .filter(|timeframe| !configured.contains(timeframe))
        .collect();
    if unsupported.is_empty() {
        return None;
    }
    let available = configured.join(", ");
    let requested = unsupported
        .iter()
        .map(|timeframe| timeframe.as_str())
        .collect::<Vec<_>>()
        .join(", ");
    Some(if spanish {
        format!(
            "El timeframe {requested} no aparece configurado en el backtest actual ({available}). ¿Quieres configurar ese timeframe o prefieres que use uno de los disponibles?"
        )
    } else {
        format!(
            "The {requested} timeframe isn't configured in the current backtest ({available}). Would you like to configure it, or should I use one of the available timeframes?"
        )
    })
}

pub fn ema_clarification(
    locale: &str,
    message: &str,
    current_state: Option<&CurrentBacktestState>,
) -> Option<String> {
    if !requests_ema(message) {
        return None;
    }

    let spanish = locale.to_lowercase().starts_with("es");
    let requested = requested_timeframes(message);
    let Some(state) = current_state else {
        return Some(if spanish {
            "No pude consultar el inventario de indicadores del backtest actual, así que no puedo confirmar que las EMAs solicitadas existan. ¿Quieres que primero revise o configure los indicadores?"
                .to_owned()
        } else {
            "I couldn't check the current backtest's indicator inventory, so I can't confirm the requested EMAs exist. Would you like me to check or configure the indicators first?"
                .to_owned()
        });
    };
    let Some(indicators) = state.configured_indicators.as_ref() else {
        return Some(if spanish {
            "No pude determinar qué indicadores están configurados en la revisión activa; no voy a proponer una estrategia que pueda referenciar indicadores inexistentes. ¿Quieres que revisemos primero los indicadores?"
                .to_owned()
        } else {
            "I couldn't determine which indicators are configured in the active revision, so I won't propose a strategy that may reference missing indicators. Would you like to review the indicators first?"
                .to_owned()
        });
    };

    let ema_indicators: Vec<_> = indicators
        .iter()
        .filter(|indicator| is_ema_name(&indicator.name))
        .collect();
    let missing_timeframes: Vec<_> = if requested.is_empty() {
        if ema_indicators.is_empty() {
            vec![]
        } else {
            return None;
        }
    } else {
        requested
            .iter()
            .filter(|timeframe| {
                !ema_indicators
                    .iter()
                    .any(|indicator| &indicator.timeframe == *timeframe)
            })
            .cloned()
            .collect()
    };
    if !requested.is_empty() && missing_timeframes.is_empty() {
        return None;
    }

    let configured = if indicators.is_empty() {
        if spanish {
            "No hay indicadores configurados en la revisión activa.".to_owned()
        } else {
            "There are no indicators configured in the active revision.".to_owned()
        }
    } else {
        let available = indicators
            .iter()
            .map(|indicator| format!("{} ({})", indicator.name, indicator.timeframe))
            .collect::<Vec<_>>()
            .join(", ");
        if spanish {
            format!("Indicadores configurados actualmente: {available}.")
        } else {
            format!("Currently configured indicators: {available}.")
        }
    };
    let unavailable = if missing_timeframes.is_empty() {
        if spanish {
            "en los indicadores activos del backtest actual".to_owned()
        } else {
            "in the active indicators of the current backtest".to_owned()
        }
    } else {
        if spanish {
            format!("en el timeframe {}", missing_timeframes.join(", "))
        } else {
            format!("in the {} timeframe", missing_timeframes.join(", "))
        }
    };
    Some(if spanish {
        format!(
            "{configured} No encuentro EMAs disponibles {unavailable}, así que no debo generar una estrategia que las use como si existieran. ¿Quieres que primero cree y active las EMAs necesarias?"
        )
    } else {
        format!(
            "{configured} I can't find EMAs available {unavailable}, so I shouldn't generate a strategy that assumes they exist. Would you like me to create and activate the required EMAs first?"
        )
    })
}

fn requests_ema(message: &str) -> bool {
    let normalized = normalize_text(message);
    normalized
        .split(|character: char| !character.is_ascii_alphanumeric())
        .any(|token| matches!(token, "ema" | "emas"))
        || normalized.contains("exponential moving average")
        || normalized.contains("media exponencial")
        || normalized.contains("medias exponenciales")
}

fn is_ema_name(name: &str) -> bool {
    let normalized = normalize_text(name);
    normalized.contains("ema")
        || normalized.contains("exponential moving average")
        || normalized.contains("media exponencial")
}

fn normalize_text(value: &str) -> String {
    value
        .to_lowercase()
        .replace('á', "a")
        .replace('é', "e")
        .replace('í', "i")
        .replace('ó', "o")
        .replace('ú', "u")
}

fn format_snapshot(snapshot: &Value, playback: &Value, locale: &str) -> Result<String> {
    let status = snapshot
        .get("status")
        .filter(|value| value.is_object())
        .context("Master status response is missing backtest status")?;
    let spanish = locale.to_lowercase().starts_with("es");
    if status.get("status").and_then(Value::as_str) == Some("idle") {
        return Ok(if spanish {
            "No hay ningún backtest activo.".to_owned()
        } else {
            "There is no active backtest.".to_owned()
        });
    }

    let symbol = status
        .get("symbol")
        .and_then(Value::as_str)
        .unwrap_or(if spanish { "desconocido" } else { "unknown" });
    let size = status.get("size").and_then(Value::as_u64).unwrap_or(0);
    let index = status.get("index").and_then(Value::as_u64);
    let completed = index.map_or(0, |value| value + 1).min(size);
    let percentage = if size == 0 {
        0.0
    } else {
        completed as f64 * 100.0 / size as f64
    };
    let mut lines = vec![if spanish {
        format!("Backtest de {symbol}: vela {completed}/{size} ({percentage:.1}%).")
    } else {
        format!("Backtest for {symbol}: candle {completed}/{size} ({percentage:.1}%).")
    }];

    if let Some(candle) = status.get("candle").filter(|value| value.is_object()) {
        let close = candle.get("close").and_then(Value::as_f64);
        let timestamp = candle.get("timestamp").and_then(Value::as_i64);
        if let Some(close) = close {
            let date = timestamp
                .and_then(DateTime::<Utc>::from_timestamp_millis)
                .map(|value| value.to_rfc3339());
            lines.push(match (spanish, date) {
                (true, Some(date)) => format!("Última vela: {date}, cierre {close:.8}."),
                (false, Some(date)) => format!("Latest candle: {date}, close {close:.8}."),
                (true, None) => format!("Último cierre: {close:.8}."),
                (false, None) => format!("Latest close: {close:.8}."),
            });
        }
    }

    let playing = playback
        .get("playing")
        .and_then(Value::as_bool)
        .unwrap_or(false);
    let speed = playback.get("speed").and_then(Value::as_u64);
    let batch_size = playback.get("batch_size").and_then(Value::as_u64);
    let playback_state = match (spanish, playing, speed, batch_size) {
        (true, true, Some(speed), Some(batch)) => {
            format!("Reproducción activa (velocidad {speed}, lote {batch}).")
        }
        (true, true, _, _) => "Reproducción activa.".to_owned(),
        (true, false, Some(speed), Some(batch)) => {
            format!("Reproducción pausada (velocidad {speed}, lote {batch}).")
        }
        (true, false, _, _) => "Reproducción pausada.".to_owned(),
        (false, true, Some(speed), Some(batch)) => {
            format!("Playback running (speed {speed}, batch {batch}).")
        }
        (false, true, _, _) => "Playback running.".to_owned(),
        (false, false, Some(speed), Some(batch)) => {
            format!("Playback paused (speed {speed}, batch {batch}).")
        }
        (false, false, _, _) => "Playback paused.".to_owned(),
    };
    lines.push(playback_state);

    if snapshot
        .get("pending_event_id")
        .is_some_and(|value| !value.is_null())
    {
        lines.push(if spanish {
            "Hay una vela en proceso.".to_owned()
        } else {
            "A candle is currently being processed.".to_owned()
        });
    }

    if let Some(finish) = snapshot
        .get("finish_progress")
        .filter(|value| !value.is_null())
    {
        let finish_status = finish
            .get("status")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let processed = finish
            .get("processed_index")
            .and_then(Value::as_u64)
            .map_or(0, |value| value + 1);
        let total = finish.get("total").and_then(Value::as_u64).unwrap_or(0);
        lines.push(if spanish {
            format!("Cálculo completo: {finish_status}, {processed}/{total} velas.")
        } else {
            format!("Finish job: {finish_status}, {processed}/{total} candles.")
        });
    }

    if let Some(engine) = snapshot
        .get("engine_state")
        .filter(|value| value.is_object())
    {
        append_portfolio_summary(&mut lines, engine, status, spanish);
    }
    Ok(lines.join(" "))
}

fn append_portfolio_summary(
    lines: &mut Vec<String>,
    engine: &Value,
    status: &Value,
    spanish: bool,
) {
    let Some(executor) = engine.get("executor") else {
        return;
    };
    let portfolio = executor.get("portfolio").unwrap_or(executor);
    let cash = portfolio.get("cash").and_then(Value::as_f64);
    let realized_pnl = portfolio.get("realizedPnl").and_then(Value::as_f64);
    let closed_trades = portfolio.get("closedTrades").and_then(Value::as_u64);
    let close = status.pointer("/candle/close").and_then(Value::as_f64);

    let mut details = Vec::new();
    if let Some(cash) = cash {
        details.push(if spanish {
            format!("efectivo {cash:.2}")
        } else {
            format!("cash {cash:.2}")
        });
    }
    if let Some(realized_pnl) = realized_pnl {
        details.push(if spanish {
            format!("PnL realizado {realized_pnl:+.2}")
        } else {
            format!("realized PnL {realized_pnl:+.2}")
        });
    }
    if let Some(closed_trades) = closed_trades {
        details.push(if spanish {
            format!("{closed_trades} operaciones cerradas")
        } else {
            format!("{closed_trades} closed trades")
        });
    }

    let mut positions = Vec::new();
    for (field, label) in [("longLots", "long"), ("shortLots", "short")] {
        if let Some(lots) = portfolio.get(field).and_then(Value::as_array) {
            let quantity: f64 = lots
                .iter()
                .filter_map(|lot| lot.get("quantity").and_then(Value::as_f64))
                .sum();
            if quantity <= 0.0 {
                continue;
            }
            let entry_notional: f64 = lots
                .iter()
                .filter_map(|lot| {
                    Some(lot.get("quantity")?.as_f64()? * lot.get("entryPrice")?.as_f64()?)
                })
                .sum();
            let average_entry = entry_notional / quantity;
            let unrealized_pnl = close.map(|price| {
                lots.iter()
                    .filter_map(|lot| {
                        let quantity = lot.get("quantity")?.as_f64()?;
                        let entry = lot.get("entryPrice")?.as_f64()?;
                        Some(if field == "longLots" {
                            (price - entry) * quantity
                        } else {
                            (entry - price) * quantity
                        })
                    })
                    .sum::<f64>()
            });
            let label = if spanish {
                if field == "longLots" {
                    "larga"
                } else {
                    "corta"
                }
            } else {
                label
            };
            positions.push(match unrealized_pnl {
                Some(pnl) => {
                    format!("{label} {quantity:.8} @ {average_entry:.8} (PnL abierto {pnl:+.2})")
                }
                None => format!("{label} {quantity:.8} @ {average_entry:.8}"),
            });
        }
    }
    if !positions.is_empty() {
        details.push(if spanish {
            format!("posiciones: {}", positions.join(", "))
        } else {
            format!("positions: {}", positions.join(", "))
        });
    }

    if let Some(pending_orders) = executor.get("pendingOrders").and_then(Value::as_array) {
        details.push(if spanish {
            format!("{} órdenes pendientes", pending_orders.len())
        } else {
            format!("{} pending orders", pending_orders.len())
        });
    }

    if !details.is_empty() {
        lines.push(if spanish {
            format!("Cartera: {}.", details.join("; "))
        } else {
            format!("Portfolio: {}.", details.join("; "))
        });
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn recognizes_spanish_and_english_status_questions() {
        assert!(is_status_request("¿Cuál es el estado actual del backtest?"));
        assert!(is_status_request("Dime el progreso"));
        assert!(is_status_request("How is the backtest doing?"));
        assert!(is_status_request("¿Qué tal va?"));
        assert!(is_status_request("¿Cómo está el backtest ahora?"));
        assert!(is_status_request(
            "¿Qué indicadores tiene actualmente el backtest?"
        ));
        assert!(is_status_request("Which indicators are active?"));
        assert!(!is_status_request("Añade un indicador RSI"));
        assert!(!is_status_request("Show me progress on the RSI indicator"));
    }

    #[test]
    fn reads_current_backtest_timeframes_from_engine_state() {
        let snapshot = json!({
            "engine_state": {
                "aggregator": {
                    "timeframes": [
                        {"label": "30m", "minutes": 30},
                        {"label": "1h", "minutes": 60}
                    ]
                }
            }
        });

        assert_eq!(
            configured_timeframes(&snapshot),
            Some(vec!["1m".to_owned(), "30m".to_owned(), "1h".to_owned()])
        );
    }

    #[test]
    fn parses_requested_timeframes_in_compact_and_spelled_forms() {
        assert_eq!(
            requested_timeframes("Crea un indicador para timeframe 50m y otro para 2 horas"),
            vec!["2h".to_owned(), "50m".to_owned()]
        );
    }

    #[test]
    fn asks_before_proposing_an_unconfigured_timeframe() {
        let state = CurrentBacktestState {
            summary: "Backtest active".to_owned(),
            configured_timeframes: Some(vec!["1m".to_owned(), "30m".to_owned()]),
            configured_indicators: Some(vec![]),
        };
        let question = timeframe_clarification("es", &["50m".to_owned()], Some(&state)).unwrap();

        assert!(question.contains("50m"));
        assert!(question.contains("¿Quieres"));
        assert!(!question.contains("pasó la validación"));
    }

    #[test]
    fn reads_current_revision_indicator_names_and_timeframes() {
        let snapshot = json!({
            "engine_state": {
                "indicator": {
                    "configuredIndicators": [
                        {"name": "EMA 20", "timeframe": "30m"},
                        {"name": "EMA 50", "timeframe": "30m"}
                    ]
                }
            }
        });
        assert_eq!(
            configured_indicators(&snapshot),
            Some(vec![
                ConfiguredIndicator {
                    name: "EMA 20".to_owned(),
                    timeframe: "30m".to_owned(),
                },
                ConfiguredIndicator {
                    name: "EMA 50".to_owned(),
                    timeframe: "30m".to_owned(),
                },
            ])
        );
    }

    #[test]
    fn strategy_ema_request_gets_feedback_when_emas_are_not_active() {
        let state = CurrentBacktestState {
            summary: "No indicators".to_owned(),
            configured_timeframes: Some(vec!["1m".to_owned(), "30m".to_owned()]),
            configured_indicators: Some(vec![]),
        };
        let question = ema_clarification(
            "es",
            "Diseña una estrategia básica con las EMAs del timeframe 30m",
            Some(&state),
        )
        .unwrap();
        assert!(question.contains("No hay indicadores configurados"));
        assert!(question.contains("30m"));
        assert!(question.contains("¿Quieres"));
    }

    #[test]
    fn allows_ema_strategy_when_requested_timeframe_is_active() {
        let state = CurrentBacktestState {
            summary: "Two active EMAs".to_owned(),
            configured_timeframes: Some(vec!["1m".to_owned(), "30m".to_owned()]),
            configured_indicators: Some(vec![
                ConfiguredIndicator {
                    name: "EMA 20".to_owned(),
                    timeframe: "30m".to_owned(),
                },
                ConfiguredIndicator {
                    name: "EMA 50".to_owned(),
                    timeframe: "30m".to_owned(),
                },
            ]),
        };
        assert!(ema_clarification("es", "estrategia con las EMAs en 30m", Some(&state)).is_none());
    }

    #[test]
    fn asks_when_the_current_state_cannot_confirm_timeframes() {
        let question = timeframe_clarification("es", &["50m".to_owned()], None).unwrap();

        assert!(question.contains("consultar el estado actual"));
        assert!(question.contains("¿Quieres"));
    }

    #[test]
    fn formats_current_playback_and_portfolio_status() {
        let snapshot = json!({
            "status": {
                "status": "ready",
                "symbol": "BTCUSDT",
                "index": 1,
                "size": 4,
                "candle": {"timestamp": 1_700_000_000_000i64, "close": 110.0}
            },
            "engine_state": {
                "executor": {
                    "portfolio": {
                        "cash": 9500.0,
                        "realizedPnl": 12.5,
                        "closedTrades": 1,
                        "longLots": [{"quantity": 2.0, "entryPrice": 100.0}],
                        "shortLots": []
                    },
                    "pendingOrders": []
                }
            },
            "pending_event_id": null,
            "finish_progress": null
        });
        let playback = json!({"playing": true, "speed": 2, "batch_size": 10});
        let result = format_snapshot(&snapshot, &playback, "es-ES").unwrap();

        assert!(result.contains("Backtest de BTCUSDT: vela 2/4 (50.0%)"));
        assert!(result.contains("Reproducción activa (velocidad 2, lote 10)"));
        assert!(result.contains("efectivo 9500.00"));
        assert!(result.contains("larga 2.00000000 @ 100.00000000 (PnL abierto +20.00)"));
    }

    #[test]
    fn reports_an_idle_master_without_exposing_other_state() {
        let snapshot = json!({"status": {"status": "idle"}});
        let playback = json!({"playing": false});
        assert_eq!(
            format_snapshot(&snapshot, &playback, "es").unwrap(),
            "No hay ningún backtest activo."
        );
    }

    #[test]
    fn rejects_malformed_master_status() {
        assert!(format_snapshot(&json!({}), &json!({}), "en").is_err());
    }
}
