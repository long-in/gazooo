//! 顔で分類のコマンド(docs/53 §8.1、docs/04-ipc-api.md)。パスはフロントエンドから受け取らない。

use std::sync::Arc;

use tauri::ipc::Response;
use tauri::{AppHandle, Emitter, State};
use tauri_plugin_dialog::DialogExt;

use crate::AppPaths;
use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::services::events::TauriSink;
use crate::services::faces::cleanup::{CleanupOutcome, CleanupProgress};
use crate::services::faces::gallery::{GroupPlan, Order, UndoOutcome};
use crate::services::faces::review::MoveTarget;
use crate::services::faces::similar::Level;
use crate::services::faces::{
    AssignPreview, FaceEvents, FacesService, Finished, InputView, Kinds, ModelProgress, Progress,
    ResultView, Status,
};
use crate::services::settings;

type Svc<'a> = State<'a, Arc<FacesService>>;

struct TauriFaceEvents(AppHandle);

impl FaceEvents for TauriFaceEvents {
    fn progress(&self, p: &Progress) {
        let _ = self.0.emit("faces://progress", p);
    }
    fn finished(&self, f: &Finished) {
        let _ = self.0.emit("faces://finished", f);
    }
    fn model(&self, p: &ModelProgress) {
        let _ = self.0.emit("faces://model", p);
    }
    fn cleanup(&self, p: &CleanupProgress) {
        let _ = self.0.emit("faces://cleanup", p);
    }
}

async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> AppResult<T> + Send + 'static,
) -> AppResult<T> {
    tokio::task::spawn_blocking(f)
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
}

#[tauri::command]
pub async fn faces_status(svc: Svc<'_>) -> AppResult<Status> {
    svc.status()
}

#[tauri::command]
pub async fn faces_model_download(app: AppHandle, svc: Svc<'_>) -> AppResult<()> {
    svc.download_model(Arc::new(TauriFaceEvents(app)))
}

#[tauri::command]
pub async fn faces_model_cancel(svc: Svc<'_>) -> AppResult<()> {
    svc.cancel_download()
}

/// 対象フォルダを選んで走査する。キャンセルなら `None`。
#[tauri::command]
pub async fn faces_pick_input_dir(app: AppHandle, svc: Svc<'_>) -> AppResult<Option<InputView>> {
    let service = Arc::clone(&svc);
    blocking(move || {
        let Some(dir) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let dir = dir
            .into_path()
            .map_err(|e| AppError::Storage(e.to_string()))?;
        service.set_input(dir).map(Some)
    })
    .await
}

#[tauri::command]
pub async fn faces_analyze(
    app: AppHandle,
    svc: Svc<'_>,
    faces: bool,
    similar: bool,
) -> AppResult<String> {
    svc.start(Kinds { faces, similar }, Arc::new(TauriFaceEvents(app)))
}

/// 類似画像を、解析し直さずに分け直す。
#[tauri::command]
pub async fn faces_similar_regroup(
    svc: Svc<'_>,
    run_id: String,
    level: Level,
) -> AppResult<ResultView> {
    let service = Arc::clone(&svc);
    blocking(move || service.regroup_similar(&run_id, level)).await
}

/// 類似画像の一覧に出す縮小画像(JPEG のバイト列)。
#[tauri::command]
pub async fn faces_image_thumbnail(
    svc: Svc<'_>,
    run_id: String,
    image_id: u32,
) -> AppResult<Response> {
    svc.image_thumbnail(&run_id, image_id).map(Response::new)
}

#[tauri::command]
pub async fn faces_cancel(svc: Svc<'_>, run_id: String) -> AppResult<()> {
    svc.cancel(&run_id)
}

#[tauri::command]
pub async fn faces_discard(svc: Svc<'_>) -> AppResult<()> {
    svc.discard();
    Ok(())
}

#[tauri::command]
pub async fn faces_get_result(svc: Svc<'_>) -> AppResult<Option<ResultView>> {
    let service = Arc::clone(&svc);
    blocking(move || service.result()).await
}

#[tauri::command]
pub async fn faces_regroup(svc: Svc<'_>, strictness: f32) -> AppResult<ResultView> {
    let service = Arc::clone(&svc);
    blocking(move || service.regroup(strictness)).await
}

/// 顔の切り出し画像(JPEG のバイト列)。
#[tauri::command]
pub async fn faces_thumbnail(svc: Svc<'_>, run_id: String, face_id: u32) -> AppResult<Response> {
    svc.thumbnail(&run_id, face_id).map(Response::new)
}

#[tauri::command]
pub async fn faces_rename_group(
    svc: Svc<'_>,
    run_id: String,
    number: u32,
    name: String,
) -> AppResult<ResultView> {
    svc.rename_group(&run_id, number, &name)
}

#[tauri::command]
pub async fn faces_merge_groups(
    svc: Svc<'_>,
    run_id: String,
    numbers: Vec<u32>,
) -> AppResult<ResultView> {
    svc.merge_groups(&run_id, &numbers)
}

#[tauri::command]
pub async fn faces_move_faces(
    svc: Svc<'_>,
    run_id: String,
    face_ids: Vec<u32>,
    target: MoveTarget,
) -> AppResult<ResultView> {
    svc.move_faces(&run_id, &face_ids, target)
}

/// 確認画面で表示する写真(JPEG のバイト列)。
#[tauri::command]
pub async fn faces_image_preview(
    svc: Svc<'_>,
    run_id: String,
    image_id: u32,
    full: Option<bool>,
) -> AppResult<Response> {
    let service = Arc::clone(&svc);
    blocking(move || service.preview(&run_id, image_id, full.unwrap_or(false)))
        .await
        .map(Response::new)
}

/// 類似画像の移動先を選ぶ。キャンセルなら `None`。
#[tauri::command]
pub async fn faces_pick_cleanup_dir(
    app: AppHandle,
    svc: Svc<'_>,
    run_id: String,
) -> AppResult<Option<String>> {
    let service = Arc::clone(&svc);
    blocking(move || {
        let Some(dir) = app.dialog().file().blocking_pick_folder() else {
            return Ok(None);
        };
        let dir = dir
            .into_path()
            .map_err(|e| AppError::Storage(e.to_string()))?;
        service.set_cleanup_dir(&run_id, dir).map(Some)
    })
    .await
}

/// 選んだ類似画像を、OS のゴミ箱へ移す。
#[tauri::command]
pub async fn faces_cleanup_trash(
    app: AppHandle,
    svc: Svc<'_>,
    run_id: String,
    image_ids: Vec<u32>,
) -> AppResult<CleanupOutcome> {
    let service = Arc::clone(&svc);
    blocking(move || service.cleanup_trash(&run_id, &image_ids, &TauriFaceEvents(app))).await
}

/// 選んだ類似画像を、選んであるフォルダへ移動する。
#[tauri::command]
pub async fn faces_cleanup_move(
    app: AppHandle,
    svc: Svc<'_>,
    run_id: String,
    image_ids: Vec<u32>,
) -> AppResult<CleanupOutcome> {
    let service = Arc::clone(&svc);
    blocking(move || service.cleanup_move(&run_id, &image_ids, &TauriFaceEvents(app))).await
}

/// 実行中の整理を中止する。
#[tauri::command]
pub async fn faces_cleanup_cancel(svc: Svc<'_>, run_id: String) -> AppResult<()> {
    svc.cancel_cleanup(&run_id)
}

/// 直前の移動を元に戻す。
#[tauri::command]
pub async fn faces_cleanup_undo(svc: Svc<'_>, run_id: String) -> AppResult<CleanupOutcome> {
    let service = Arc::clone(&svc);
    blocking(move || service.cleanup_undo(&run_id)).await
}

/// ギャラリーの画像(未分類と、指定したプロジェクト)を、解析の対象にする。
#[tauri::command]
pub async fn faces_use_gallery(
    svc: Svc<'_>,
    db: State<'_, Db>,
    paths: State<'_, AppPaths>,
    order: Order,
    unassigned: bool,
    project_ids: Vec<String>,
) -> AppResult<InputView> {
    let current = db.call(|c| settings::load(c)).await?;
    let root = paths.resolve_images_dir(&current);
    svc.use_gallery(&db, &root, unassigned, project_ids, order)
        .await
}

#[tauri::command]
pub async fn faces_preview_assign(
    svc: Svc<'_>,
    db: State<'_, Db>,
    run_id: String,
    plan: Vec<GroupPlan>,
) -> AppResult<AssignPreview> {
    svc.preview_assign(&db, &run_id, &plan).await
}

#[tauri::command]
pub async fn faces_assign(
    app: AppHandle,
    svc: Svc<'_>,
    db: State<'_, Db>,
    run_id: String,
    plan: Vec<GroupPlan>,
) -> AppResult<ResultView> {
    svc.assign(&db, &TauriSink(app), &run_id, &plan).await
}

#[derive(serde::Serialize)]
pub struct UndoResult {
    pub outcome: UndoOutcome,
    pub result: ResultView,
}

#[tauri::command]
pub async fn faces_assign_undo(
    app: AppHandle,
    svc: Svc<'_>,
    db: State<'_, Db>,
    run_id: String,
) -> AppResult<UndoResult> {
    let (outcome, result) = svc.undo_assign(&db, &TauriSink(app), &run_id).await?;
    Ok(UndoResult { outcome, result })
}
