//! Lets a caller follow and stop a long operation.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde::Serialize;

use super::service::{CheckpointError, Result};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum Phase {
    /// Listing the project. The total is not known yet.
    Scanning,
    /// Saving files that may have changed.
    Saving,
    /// Comparing the project with a checkpoint.
    Comparing,
    Restoring,
    /// Moving the data folder.
    Copying,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub phase: Phase,
    pub items: u64,
    pub total_items: Option<u64>,
    pub bytes: u64,
    /// Zero for phases that are not measured in bytes.
    pub total_bytes: u64,
}

type Report = dyn Fn(Progress) + Send + Sync;

/// Often enough to look smooth without flooding the UI.
const REPORT_INTERVAL: Duration = Duration::from_millis(100);

#[derive(Default)]
pub struct Control {
    cancelled: Arc<AtomicBool>,
    report: Option<Box<Report>>,
    interval: Duration,
    last: Mutex<Option<(Instant, Phase)>>,
}

impl Control {
    /// Setting `cancelled` stops the operation between two files.
    pub fn new(
        cancelled: Arc<AtomicBool>,
        report: impl Fn(Progress) + Send + Sync + 'static,
    ) -> Self {
        Self {
            cancelled,
            report: Some(Box::new(report)),
            interval: REPORT_INTERVAL,
            last: Mutex::new(None),
        }
    }

    #[cfg(test)]
    pub(super) fn report_always(mut self) -> Self {
        self.interval = Duration::ZERO;
        self
    }

    /// Report progress, and fail if the operation was cancelled.
    pub(crate) fn step(&self, progress: Progress) -> Result<()> {
        if let Some(report) = &self.report {
            let is_last = progress.total_items == Some(progress.items);
            let mut last = self.last.lock().unwrap_or_else(|err| err.into_inner());
            let is_due = last.map_or(true, |(at, phase)| {
                phase != progress.phase || at.elapsed() >= self.interval
            });
            if is_due || is_last {
                *last = Some((Instant::now(), progress.phase));
                drop(last);
                report(progress);
            }
        }
        self.check()
    }

    pub(super) fn check(&self) -> Result<()> {
        if self.cancelled.load(Ordering::Relaxed) {
            Err(CheckpointError::Cancelled)
        } else {
            Ok(())
        }
    }
}
