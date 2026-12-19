use crate::models::{DownloadStage, DownloadTask};
use anyhow::Result;
use rusqlite::{params, Connection};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use uuid::Uuid;

#[derive(Clone)]
pub struct HistoryStore {
    conn: Arc<Mutex<Connection>>,
}

impl HistoryStore {
    pub fn open_default() -> Result<Self> {
        let dir = if let Some(pdata) = crate::config::portable_data_dir() {
            pdata
        } else {
            dirs::data_dir()
                .unwrap_or_else(|| PathBuf::from("."))
                .join("opendm")
        };
        std::fs::create_dir_all(&dir)?;
        Self::open(&dir.join("history.db"))
    }

    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        // Fewer journal creation and flush cycles on local disks. Fall back
        // to the current journal on filesystems without WAL support.
        let _ = conn.query_row("PRAGMA journal_mode=WAL", [], |row| row.get::<_, String>(0));
        conn.execute_batch("PRAGMA synchronous=FULL;")?;
        conn.execute_batch(
            "CREATE TABLE IF NOT EXISTS downloads (
                id TEXT PRIMARY KEY,
                created_at TEXT NOT NULL,
                payload TEXT NOT NULL
            );
            UPDATE downloads SET payload = json_remove(payload, '$.cookies')
            WHERE CASE WHEN json_valid(payload) THEN json_type(payload, '$.cookies') IS NOT NULL ELSE 0 END;",
        )?;
        Ok(Self {
            conn: Arc::new(Mutex::new(conn)),
        })
    }

    pub fn upsert(&self, task: &DownloadTask) -> Result<()> {
        let json = serde_json::to_string(task)?;
        let conn = self.conn.lock().expect("SQLite mutex poisoned");
        conn.execute(
            "INSERT INTO downloads (id, created_at, payload)
             VALUES (?1, ?2, ?3)
             ON CONFLICT(id) DO UPDATE SET payload = excluded.payload",
            params![task.id.to_string(), task.created_at.to_rfc3339(), json],
        )?;
        Ok(())
    }

    pub fn load_all(&self) -> Result<Vec<DownloadTask>> {
        let conn = self.conn.lock().expect("SQLite mutex poisoned");
        let mut stmt = conn.prepare("SELECT payload FROM downloads ORDER BY created_at DESC")?;
        let rows = stmt.query_map([], |row| row.get::<_, String>(0))?;

        let mut tasks = Vec::new();
        for row in rows {
            if let Ok(json) = row {
                if let Ok(mut task) = serde_json::from_str::<DownloadTask>(&json) {
                    // Any active download interrupted by app exit becomes Paused on reload
                    if matches!(
                        task.stage,
                        DownloadStage::Initializing
                            | DownloadStage::DetectingContent
                            | DownloadStage::DownloadingFile
                            | DownloadStage::ProcessingStream
                            | DownloadStage::AssemblingAndMuxing
                            | DownloadStage::PostProcessing
                            | DownloadStage::Queued
                    ) {
                        task.stage = if task.window.is_some() && matches!(task.stage,
                            DownloadStage::Queued | DownloadStage::DownloadingFile) {
                            DownloadStage::Scheduled
                        } else { DownloadStage::Paused };
                        task.speed_bps = 0;
                        task.eta_seconds = None;
                    }
                    tasks.push(task);
                }
            }
        }
        Ok(tasks)
    }

    pub fn delete(&self, id: Uuid) -> Result<()> {
        let conn = self.conn.lock().expect("SQLite mutex poisoned");
        conn.execute("DELETE FROM downloads WHERE id = ?1", params![id.to_string()])?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::models::{ContentType, FileCategory};
    use chrono::Utc;
    use tempfile::tempdir;

    #[test]
    fn test_sqlite_history_roundtrip() {
        let dir = tempdir().unwrap();
        let db_path = dir.path().join("test.db");
        let store = HistoryStore::open(&db_path).unwrap();

        let id = Uuid::new_v4();
        let now = Utc::now();
        let task = DownloadTask {
            window: None,
            priority: false,
            id,
            url: "https://example.com/file.zip".into(),
            filename: "file.zip".into(),
            output_path: "/tmp/file.zip".into(),
            content_type: ContentType::StandardFile,
            category: FileCategory::Compressed,
            stage: DownloadStage::Completed,
            total_bytes: Some(1024),
            downloaded_bytes: 1024,
            speed_bps: 0,
            eta_seconds: Some(0),
            segments: 8,
            supports_ranges: true,
            segment_progress: vec![],
            selected_format: None,
            target_container: None,
            scheduled_at: None,
            sha256: None,
            referrer: None,
            user_agent: None,
            cookies: Some("session=test-only".to_owned()),
            download_subtitles: false,
            error: None,
            created_at: now,
            updated_at: now,
            page_url: None,
            needs_refresh: false,
            embed_chapters: false,
            sponsorblock: None,
            torrent_files: None,
            thumbnail: None,
            duration_seconds: None,
            quality: None,
            active_ms: 0,
            trashed_at: None,
            group: None,
            category_key: None,
        };

        store.upsert(&task).unwrap();
        assert!(serde_json::to_value(&task).unwrap().get("cookies").is_none());
        let loaded = store.load_all().unwrap();
        assert_eq!(loaded.len(), 1);
        assert!(loaded[0].cookies.is_none());
        assert_eq!(loaded[0].id, id);
        assert_eq!(loaded[0].filename, "file.zip");

        // Simulate an existing 0.1.x row and check the migration on reopen.
        store.conn.lock().unwrap().execute(
            "UPDATE downloads SET payload=json_set(payload,'$.cookies','session=test-only')", []
        ).unwrap();
        drop(store);
        let store = HistoryStore::open(&db_path).unwrap();
        let raw: String = store.conn.lock().unwrap().query_row(
            "SELECT payload FROM downloads", [], |row| row.get(0)
        ).unwrap();
        assert!(!raw.contains("session=test-only"));
        assert_eq!(store.load_all().unwrap()[0].id, id);
        store.delete(id).unwrap();
        assert!(store.load_all().unwrap().is_empty());
    }
}
