use std::{collections::HashMap, sync::LazyLock, time::Duration};

use chrono::{DateTime, Utc};
use tokio::{
    sync::Mutex,
    time::{Instant, sleep_until},
};

const MIN_REQUEST_INTERVAL: Duration = Duration::from_secs(1);
const RATE_LIMIT_FALLBACK: Duration = Duration::from_secs(2);
const MAX_RETRY_AFTER: Duration = Duration::from_secs(15 * 60);

struct RequestSchedule {
    next_request_at: Option<Instant>,
    cooldown_until: Option<Instant>,
}

impl RequestSchedule {
    const fn new() -> Self {
        Self {
            next_request_at: None,
            cooldown_until: None,
        }
    }
}

static REQUEST_SCHEDULES: LazyLock<Mutex<HashMap<String, RequestSchedule>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Pace requests independently for each remote provider in this process.
pub(crate) async fn wait_for_provider_slot(provider: &str) {
    loop {
        let slot = {
            let mut schedules = REQUEST_SCHEDULES.lock().await;
            let schedule = schedules
                .entry(provider.to_owned())
                .or_insert_with(RequestSchedule::new);
            let now = Instant::now();
            let slot = schedule
                .next_request_at
                .unwrap_or(now)
                .max(now)
                .max(schedule.cooldown_until.unwrap_or(now));
            schedule.next_request_at = Some(slot + MIN_REQUEST_INTERVAL);
            slot
        };

        sleep_until(slot).await;
        let schedules = REQUEST_SCHEDULES.lock().await;
        let Some(schedule) = schedules.get(provider) else {
            continue;
        };
        if schedule
            .cooldown_until
            .is_some_and(|cooldown_until| cooldown_until > slot)
        {
            continue;
        }
        return;
    }
}

/// Push a provider's schedule back after a 429, honoring its hint.
pub(crate) async fn defer_provider_after_rate_limit(provider: &str, retry_after: Option<&str>) {
    let delay = retry_after_delay(retry_after);
    let retry_at = Instant::now() + delay;
    let mut schedules = REQUEST_SCHEDULES.lock().await;
    let schedule = schedules
        .entry(provider.to_owned())
        .or_insert_with(RequestSchedule::new);
    schedule.cooldown_until = Some(
        schedule
            .cooldown_until
            .map_or(retry_at, |cooldown| cooldown.max(retry_at)),
    );
    schedule.next_request_at = Some(
        schedule
            .next_request_at
            .map_or(retry_at, |scheduled| scheduled.max(retry_at)),
    );
}

fn retry_after_delay(retry_after: Option<&str>) -> Duration {
    let Some(value) = retry_after else {
        return RATE_LIMIT_FALLBACK;
    };

    let delay = value
        .trim()
        .parse::<u64>()
        .ok()
        .map(Duration::from_secs)
        .or_else(|| {
            DateTime::parse_from_rfc2822(value)
                .ok()
                .and_then(|deadline| deadline.signed_duration_since(Utc::now()).to_std().ok())
        })
        .unwrap_or(RATE_LIMIT_FALLBACK);

    delay.min(MAX_RETRY_AFTER)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn retry_after_is_bounded_and_has_a_fallback() {
        assert_eq!(retry_after_delay(Some("7")), Duration::from_secs(7));
        assert_eq!(retry_after_delay(Some("9999")), MAX_RETRY_AFTER);
        assert_eq!(retry_after_delay(Some("not-a-date")), RATE_LIMIT_FALLBACK);
        assert_eq!(retry_after_delay(None), RATE_LIMIT_FALLBACK);
    }

    #[test]
    fn retry_after_accepts_http_dates() {
        let deadline = (Utc::now() + chrono::Duration::seconds(30)).to_rfc2822();
        let delay = retry_after_delay(Some(&deadline));
        assert!(delay <= Duration::from_secs(30));
        assert!(delay > Duration::from_secs(20));
    }
}
