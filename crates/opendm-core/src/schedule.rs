use anyhow::{ensure, Result};
use chrono::{Datelike, Local, Timelike};
use serde::{Deserialize, Serialize};

/// Local wall clock, Monday = bit 0. Overnight windows belong to the start day.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct WeeklyWindow {
    pub name: String,
    pub days: u8,
    pub start: u16,
    pub end: u16,
}

impl WeeklyWindow {
    pub fn validate(&self) -> Result<()> {
        ensure!(!self.name.trim().is_empty() && self.name.chars().count() <= 40,
                "Choisissez un nom de file de 1 à 40 caractères");
        ensure!((1..=127).contains(&self.days), "Sélectionnez au moins un jour");
        ensure!(self.start < 1440 && self.end < 1440 && self.start != self.end,
                "Heures de début et de fin incorrectes");
        Ok(())
    }

    pub fn open(&self) -> bool {
        let now = Local::now();
        self.contains(now.weekday().num_days_from_monday() as u8,
                      (now.hour() * 60 + now.minute()) as u16)
    }

    fn contains(&self, day: u8, minute: u16) -> bool {
        let today = self.days & (1 << day) != 0;
        if self.start < self.end {
            today && (self.start..self.end).contains(&minute)
        } else {
            (today && minute >= self.start) ||
                (minute < self.end && self.days & (1 << ((day + 6) % 7)) != 0)
        }
    }
}

#[test]
fn overnight_crosses_sunday_and_excludes_end() {
    let w = WeeklyWindow { name: "Nuit".into(), days: 64, start: 1380, end: 360 };
    assert!(w.validate().is_ok());
    assert!(!w.contains(6,1379));
    assert!(w.contains(6,1380));
    assert!(w.contains(0,359));
    assert!(!w.contains(0,360));
    assert!(!w.contains(0,1380));
    assert!(!w.contains(6,0));
}

#[test]
fn daylight_and_invalid_windows() {
    let mut w = WeeklyWindow { name: "Bureau".into(), days: 31, start: 480, end: 1020 };
    assert!(w.contains(0,480) && w.contains(4,1019));
    assert!(!w.contains(5,480) && !w.contains(0,1020));
    w.days = 0;
    assert!(w.validate().is_err());
    w.days = 127;
    w.end = w.start;
    assert!(w.validate().is_err());
    w.end = 1440;
    assert!(w.validate().is_err());
}
