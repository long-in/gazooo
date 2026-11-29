//! プロジェクトの一括ダウンロード(docs/56 §5)。保存先は Rust 側で選び、パスは引数で受け取らない。

use std::path::Path;
use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::services::project_export::{self, ProjectExportService, Report};
use crate::services::settings;

type Exports<'a> = State<'a, Arc<ProjectExportService>>;

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Progress {
    job_id: String,
    done: usize,
    total: usize,
    project_name: Option<String>,
}

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
struct Done {
    job_id: String,
    #[serde(flatten)]
    report: Report,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Started {
    job_id: String,
    total: usize,
}

/// 保存済みの保存先。フォルダが無ければ `None`。
async fn saved_dir(db: &Db) -> AppResult<Option<String>> {
    let dir = db.call(|c| settings::get_project_export_dir(c)).await?;
    Ok(dir.filter(|d| Path::new(d).is_dir()))
}

#[tauri::command]
pub async fn project_export_get_dir(db: State<'_, Db>) -> AppResult<Option<String>> {
    saved_dir(&db).await
}

#[tauri::command]
pub async fn project_export_pick_dir(
    app: AppHandle,
    db: State<'_, Db>,
) -> AppResult<Option<String>> {
    let last = saved_dir(&db).await?;
    let picked = tokio::task::spawn_blocking(move || {
        let mut dialog = app.dialog().file();
        if let Some(dir) = last {
            dialog = dialog.set_directory(dir);
        }
        dialog.blocking_pick_folder()
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?;
    let Some(dir) = picked else {
        return Ok(None);
    };
    let dir = dir
        .into_path()
        .map_err(|e| AppError::Storage(e.to_string()))?
        .to_string_lossy()
        .into_owned();
    let saved = dir.clone();
    db.call(move |c| settings::set_project_export_dir(c, &saved))
        .await?;
    Ok(Some(dir))
}

/// 開始する。進捗と結果はイベントで通知する。
#[tauri::command]
pub async fn project_export_start(
    app: AppHandle,
    exports: Exports<'_>,
    project_ids: Vec<String>,
    include_unassigned: bool,
) -> AppResult<Started> {
    let ticket = exports.acquire()?;
    let plan = exports.plan(project_ids, include_unassigned).await?;
    let started = Started {
        job_id: ticket.job_id.clone(),
        total: plan.total(),
    };
    tokio::task::spawn_blocking(move || {
        let job_id = ticket.job_id.clone();
        let report = project_export::run(plan, &ticket.cancel, |done, total, name| {
            let _ = app.emit(
                "project-export://progress",
                Progress {
                    job_id: job_id.clone(),
                    done,
                    total,
                    project_name: name.map(str::to_owned),
                },
            );
        });
        // 結果を受けた画面がすぐに次を始められるよう、通知の前に解放する
        drop(ticket);
        let _ = app.emit("project-export://done", Done { job_id, report });
    });
    Ok(started)
}

#[tauri::command]
pub fn project_export_cancel(exports: Exports<'_>, job_id: String) {
    exports.cancel(Some(&job_id));
}

#[tauri::command]
pub async fn project_export_open_dir(db: State<'_, Db>) -> AppResult<()> {
    let Some(dir) = saved_dir(&db).await? else {
        return Err(AppError::validation(
            "outputDir",
            "保存先のフォルダがありません",
        ));
    };
    tauri_plugin_opener::open_path(dir, None::<&str>).map_err(|e| AppError::Storage(e.to_string()))
}
