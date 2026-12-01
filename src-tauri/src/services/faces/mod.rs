//! 顔で写真をグループ分けする(docs/53)。
//!
//! - パスはフロントエンドから受け取らない。フォルダは Rust 側のダイアログで選ぶ(§8)。
//! - 解析結果はメモリ内だけで持つ。ユーザーの切り替え・破棄・アプリの終了で消える(§7)。
//! - 通信するのは、ユーザーの操作による ONNX Runtime とモデルの取得だけ。ログには件数と時間だけを残す。

pub mod analyze;
pub mod cleanup;
pub mod cluster;
pub mod gallery;
pub mod infer;
pub mod model;
pub mod review;
pub mod runtime;
pub mod scan;
pub mod similar;

use std::collections::{BTreeMap, HashMap};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime};

use image::codecs::jpeg::JpegEncoder;
use serde::{Deserialize, Serialize};
use tokio::sync::watch;

use crate::db::Db;
use crate::error::{AppError, AppResult};
use crate::services::convert;
use crate::services::events::EventSink;
use crate::services::images::Trasher;
use crate::services::jobs::join_rel;
use crate::services::models::download::{CancelMode, DownloadPolicy, Outcome, Phase};
use analyze::{Analysis, Stop};
use cleanup::{CleanupProgress, CleanupState};
use gallery::{Applied, Destination, GalleryImage, GroupPlan, Order, Target, UndoOutcome};
use infer::{FaceBackend, OnnxBackend};
use model::AssetSet;
use review::{Group, Grouping, MoveTarget};
use runtime::VcRuntime;
use scan::Scanned;
use similar::Level;

/// 「まとめ方」の初期値と範囲(§5)。大きいほど厳しく、分かれやすい。
pub const DEFAULT_STRICTNESS: f32 = 0.40;
const STRICTNESS_RANGE: (f32, f32) = (0.30, 0.50);
/// 確認画面で表示する写真の、長辺の上限(§3.1)。
const PREVIEW_SIDE: u32 = 1600;
const PREVIEW_QUALITY: u8 = 85;
/// 原寸の見比べ(docs/57 §4.2)の画質。圧縮の粗さを足さないようにする。
const FULL_QUALITY: u8 = 95;

// ---------------------------------------------------------------- 型

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputView {
    pub source: Source,
    /// 対象フォルダ。ギャラリーの場合は、画像の保存先。
    pub dir: String,
    pub images: usize,
    pub sub_dirs: usize,
    /// 上限を超えていて、解析できない。
    pub too_many: bool,
    /// ギャラリーで、上限を超えて対象外になる枚数。
    pub excluded: usize,
    /// ギャラリーで、対象に選んだ場所(`null` = 未分類)。フォルダでは空。
    pub sources: Vec<Option<String>>,
}

/// 解析の対象。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Source {
    Folder,
    /// ギャラリーの画像(§15・§18)。
    Gallery,
}

/// 調べる内容(docs/57 §3.0)。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
pub struct Kinds {
    /// 人物の分類。
    pub faces: bool,
    /// 類似画像。
    pub similar: bool,
}

impl Kinds {
    pub const FACES: Self = Self {
        faces: true,
        similar: false,
    };
}

/// 類似画像の結果。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct SimilarView {
    pub level: Level,
    pub groups: Vec<similar::Group>,
}

/// 振り分けた場合の見積もり。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignPreview {
    pub new_projects: usize,
    pub existing_projects: usize,
    pub moving: usize,
    /// 解析した画像のうち、元の場所に残る枚数。
    pub remaining: usize,
    /// `moving` の、元の場所ごとの内訳(0 枚の場所は含めない)。
    pub moves: Vec<SourceMoves>,
}

/// 1 つの元の場所から移す枚数。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SourceMoves {
    /// `None` = 未分類。
    pub project_id: Option<String>,
    pub moving: usize,
}

/// 振り分けた結果。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssignOutcome {
    pub created_projects: usize,
    pub existing_projects: usize,
    pub moved: usize,
    /// 解析の後に削除・移動されていて、変えなかった枚数。
    pub unchanged: usize,
}

impl From<&Applied> for AssignOutcome {
    fn from(a: &Applied) -> Self {
        Self {
            created_projects: a.created.len(),
            existing_projects: a.existing,
            moved: a.moved_count(),
            unchanged: a.unchanged,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    pub run_id: String,
    pub done: usize,
    pub total: usize,
    pub faces: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum RunOutcome {
    Done,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Finished {
    pub run_id: String,
    pub outcome: RunOutcome,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ModelPhase {
    Downloading,
    Verifying,
    Done,
    Cancelled,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelProgress {
    pub phase: ModelPhase,
    pub received: u64,
    pub total: u64,
    pub bytes_per_sec: Option<u64>,
    /// 失敗の理由。`code` は `MODELS_*` などの安定した値。
    pub error: Option<ErrorView>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ErrorView {
    pub code: String,
    pub message: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Status {
    /// ONNX Runtime とモデルがそろっている。
    pub model_installed: bool,
    /// Visual C++ ランタイム。足りなければ解析できない。
    pub vc_runtime: VcRuntime,
    /// 取得で通信する量。
    pub download_bytes: u64,
    /// 取得の途中経過(取得していなければ `None`)。
    pub model_download: Option<ModelProgress>,
    pub input: Option<InputView>,
    pub running: Option<Progress>,
    pub has_result: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageView {
    pub id: u32,
    pub name: String,
    pub width: u32,
    pub height: u32,
    pub face_ids: Vec<u32>,
    /// ファイルのバイト数。
    pub bytes: u64,
    /// 更新日時(Unix ミリ秒)。分からなければ `None`。
    pub modified_at: Option<i64>,
    /// 整理(削除・移動)して、無いものとして扱う。
    pub removed: bool,
    /// 鮮明さ(ぼけの少なさの目安)。類似画像を調べていなければ `None`。
    pub sharpness: Option<f32>,
    /// ギャラリーの画像の、解析した時点の所属。未分類とフォルダの画像は `None`。
    pub project_id: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FaceView {
    pub id: u32,
    pub image_id: u32,
    /// 元の画像の px(左・上・右・下)。
    pub bbox: [f32; 4],
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct FailedView {
    pub name: String,
    pub error: String,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ResultView {
    pub run_id: String,
    pub source: Source,
    /// ギャラリーで、対象に選んだ場所(`null` = 未分類)。フォルダでは空。
    pub sources: Vec<Option<String>>,
    /// 振り分け済みなら、その結果(取り消すまで、修正と再実行はできない)。
    pub assigned: Option<AssignOutcome>,
    pub input_dir: String,
    pub strictness: f32,
    pub groups: Vec<Group>,
    /// 1 個だけのグループの顔(§5)。
    pub unclassified: Vec<u32>,
    /// 手で修正した(分け直すと消える)。
    pub edited: bool,
    /// 人物の分類を調べた。
    pub faces_analyzed: bool,
    /// 類似画像を調べていなければ `None`。
    pub similar: Option<SimilarView>,
    /// [元に戻す] で戻せる、直前の移動の枚数。
    pub undoable_moves: usize,
    pub images: Vec<ImageView>,
    pub faces: Vec<FaceView>,
    pub failed: Vec<FailedView>,
}

/// フロントへの通知先(テストでは記録用の実装に差し替える)。
pub trait FaceEvents: Send + Sync {
    fn progress(&self, _p: &Progress) {}
    fn finished(&self, _f: &Finished) {}
    fn model(&self, _p: &ModelProgress) {}
    fn cleanup(&self, _p: &CleanupProgress) {}
}

pub fn validate_strictness(value: f32) -> AppResult<f32> {
    let (low, high) = STRICTNESS_RANGE;
    if value.is_finite() && value >= low - 1e-4 && value <= high + 1e-4 {
        Ok((value * 100.0).round() / 100.0)
    } else {
        Err(AppError::validation(
            "strictness",
            "まとめ方は 0.30〜0.50 で指定してください",
        ))
    }
}

fn unix_ms(time: SystemTime) -> Option<i64> {
    let since = time.duration_since(SystemTime::UNIX_EPOCH).ok()?;
    i64::try_from(since.as_millis()).ok()
}

/// 比べる値がある画像の一覧。
fn similar_items(analysis: &Analysis) -> Vec<similar::Item<'_>> {
    (0..)
        .zip(&analysis.images)
        .filter_map(|(image_id, i)| {
            Some(similar::Item {
                image_id,
                width: i.width,
                height: i.height,
                features: i.similar.as_deref()?,
            })
        })
        .collect()
}

/// 解析結果の画像を、まとめ方に従って組にする。中止されると `None`。
/// 整理した画像も含めて組にし、表示のときに除く(取り消しで戻せるようにする)。
fn group_similar(analysis: &Analysis, level: Level, cancel: &AtomicBool) -> Option<SimilarView> {
    similar::group(&similar_items(analysis), level, cancel)
        .map(|groups| SimilarView { level, groups })
}

/// 向きを反映した JPEG にする。`full` でなければ、長辺を上限以下にする。
fn render_preview(path: &std::path::Path, full: bool) -> AppResult<Vec<u8>> {
    let mut image = convert::decode(path).map_err(AppError::Storage)?;
    if !full && image.width().max(image.height()) > PREVIEW_SIDE {
        image = image.thumbnail(PREVIEW_SIDE, PREVIEW_SIDE);
    }
    let quality = if full { FULL_QUALITY } else { PREVIEW_QUALITY };
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .encode_image(&image.to_rgb8())
        .map_err(|e| AppError::Storage(e.to_string()))?;
    Ok(out)
}

// ---------------------------------------------------------------- サービス

/// 解析の対象。
struct Input {
    scanned: Scanned,
    gallery: Option<GalleryInput>,
}

struct GalleryInput {
    /// ファイルの場所から、画像を引く。
    images: HashMap<PathBuf, GalleryImage>,
    sources: Vec<Option<String>>,
    excluded: usize,
}

/// 結果が持つ、ギャラリーの画像との対応。
struct GalleryHeld {
    /// 解析結果の画像番号の順。所属は、解析した時点の元の場所。
    images: Vec<GalleryImage>,
    sources: Vec<Option<String>>,
    /// 解析の対象にした枚数(失敗した画像を含む)。
    targets: usize,
    applied: Option<Applied>,
    /// 振り分けか取り消しを実行中。
    busy: bool,
}

struct Held {
    cleanup: CleanupState,
    /// 直前に選んだ移動先。
    cleanup_dir: Option<PathBuf>,
    faces_analyzed: bool,
    similar: Option<SimilarView>,
    gallery: Option<GalleryHeld>,
    run_id: String,
    input_dir: PathBuf,
    analysis: Analysis,
    strictness: f32,
    grouping: Grouping,
}

impl Held {
    /// 顔のある画像が、整理されずに残っているか。
    fn has_face(&self, face_id: u32) -> bool {
        self.analysis
            .faces
            .get(face_id as usize)
            .is_some_and(|f| !self.cleanup.removed.contains(&f.image_id))
    }

    fn view(&self) -> ResultView {
        ResultView {
            run_id: self.run_id.clone(),
            source: if self.gallery.is_some() {
                Source::Gallery
            } else {
                Source::Folder
            },
            sources: self
                .gallery
                .as_ref()
                .map_or_else(Vec::new, |g| g.sources.clone()),
            assigned: self
                .gallery
                .as_ref()
                .and_then(|g| g.applied.as_ref())
                .map(AssignOutcome::from),
            input_dir: self.input_dir.to_string_lossy().into_owned(),
            strictness: self.strictness,
            // 整理した画像の顔は除く。グループ分け自体は変えないので、取り消すと戻る
            groups: self
                .grouping
                .groups
                .iter()
                .filter_map(|g| {
                    let mut group = g.clone();
                    group.face_ids.retain(|&f| self.has_face(f));
                    (!group.face_ids.is_empty()).then_some(group)
                })
                .collect(),
            unclassified: self
                .grouping
                .unclassified
                .iter()
                .copied()
                .filter(|&f| self.has_face(f))
                .collect(),
            edited: self.grouping.edited,
            faces_analyzed: self.faces_analyzed,
            similar: self.similar.as_ref().map(|s| SimilarView {
                level: s.level,
                groups: similar::without(
                    &s.groups,
                    &similar_items(&self.analysis),
                    &self.cleanup.removed,
                ),
            }),
            undoable_moves: self.cleanup.undoable(),
            images: (0..)
                .zip(&self.analysis.images)
                .map(|(id, i)| ImageView {
                    id,
                    name: i.name.clone(),
                    width: i.width,
                    height: i.height,
                    face_ids: i.face_ids.clone(),
                    bytes: i.bytes,
                    modified_at: i.modified.and_then(unix_ms),
                    removed: self.cleanup.removed.contains(&id),
                    sharpness: i.similar.as_ref().map(|f| f.sharpness),
                    project_id: self
                        .gallery
                        .as_ref()
                        .and_then(|g| g.images.get(id as usize))
                        .and_then(|g| g.project_id.clone()),
                })
                .collect(),
            faces: (0..)
                .zip(&self.analysis.faces)
                .map(|(id, f)| FaceView {
                    id,
                    image_id: f.image_id,
                    bbox: f.bbox,
                })
                .collect(),
            failed: self
                .analysis
                .failed
                .iter()
                .map(|f| FailedView {
                    name: f.name.clone(),
                    error: f.error.clone(),
                })
                .collect(),
        }
    }
}

struct Run {
    progress: Progress,
    cancel: Arc<AtomicBool>,
}

struct Download {
    progress: ModelProgress,
    cancel: watch::Sender<CancelMode>,
}

#[derive(Default)]
struct State {
    input: Option<Arc<Input>>,
    run: Option<Run>,
    result: Option<Held>,
    download: Option<Download>,
}

pub struct FacesService {
    model_dir: PathBuf,
    assets: AssetSet,
    policy: DownloadPolicy,
    backend: Arc<dyn FaceBackend>,
    /// Visual C++ ランタイムの確認(テストでは差し替える)。
    vc_runtime: fn() -> VcRuntime,
    /// ファイルを OS のゴミ箱へ移す(テストでは差し替える)。
    trasher: Arc<dyn Trasher>,
    state: Mutex<State>,
}

/// 並列に解析する数と、1 回の推論が使うスレッド数。画像の読み込みも並列になる。
fn parallelism(cores: usize) -> (usize, usize) {
    let workers = (cores / 4).clamp(1, 4);
    (workers, (cores / workers).clamp(1, 4))
}

fn input_view(input: &Input) -> InputView {
    let s = &input.scanned;
    InputView {
        source: if input.gallery.is_some() {
            Source::Gallery
        } else {
            Source::Folder
        },
        dir: s.dir.to_string_lossy().into_owned(),
        images: s.images.len(),
        sub_dirs: s.sub_dirs,
        too_many: s.too_many(),
        excluded: input.gallery.as_ref().map_or(0, |g| g.excluded),
        sources: input
            .gallery
            .as_ref()
            .map_or_else(Vec::new, |g| g.sources.clone()),
    }
}

/// 修正できない状態(振り分け済み・実行中)なら断る。
fn ensure_editable(held: &Held) -> AppResult<()> {
    if held.cleanup.busy {
        return Err(AppError::validation(
            "analysis",
            "画像を整理しています。終わるまで待ってください",
        ));
    }
    if held
        .gallery
        .as_ref()
        .is_some_and(|g| g.busy || g.applied.is_some())
    {
        return Err(AppError::validation(
            "analysis",
            "振り分けた後は変更できません。先に元に戻してください",
        ));
    }
    Ok(())
}

impl FacesService {
    /// `model_dir` はアプリのデータ領域内の `models/face/`(Q-462)。
    pub fn new(model_dir: PathBuf, trasher: Arc<dyn Trasher>) -> Arc<Self> {
        let assets = AssetSet::production();
        let backend = Arc::new(OnnxBackend {
            library: assets.library_path(&model_dir),
            detector: assets.detector_path(&model_dir),
            recognizer: assets.recognizer_path(&model_dir),
        });
        Self::with_parts(
            model_dir,
            assets,
            AssetSet::policy(),
            backend,
            runtime::check,
            trasher,
        )
    }

    fn with_parts(
        model_dir: PathBuf,
        assets: AssetSet,
        policy: DownloadPolicy,
        backend: Arc<dyn FaceBackend>,
        vc_runtime: fn() -> VcRuntime,
        trasher: Arc<dyn Trasher>,
    ) -> Arc<Self> {
        Arc::new(Self {
            model_dir,
            assets,
            policy,
            backend,
            vc_runtime,
            trasher,
            state: Mutex::new(State::default()),
        })
    }

    fn lock(&self) -> AppResult<MutexGuard<'_, State>> {
        self.state
            .lock()
            .map_err(|_| AppError::internal("faces state poisoned"))
    }

    pub fn status(&self) -> AppResult<Status> {
        let installed = self.assets.installed(&self.model_dir);
        let pending = self.assets.pending_bytes(&self.model_dir);
        let vc_runtime = (self.vc_runtime)();
        let s = self.lock()?;
        Ok(Status {
            model_installed: installed,
            vc_runtime,
            download_bytes: pending,
            model_download: s.download.as_ref().map(|d| d.progress.clone()),
            input: s.input.as_deref().map(input_view),
            running: s.run.as_ref().map(|r| r.progress.clone()),
            has_result: s.result.is_some(),
        })
    }

    // ------------------------------------------------------------ モデル

    /// ONNX Runtime とモデルのうち、足りないものの取得を始める。進捗と結果は `events` で通知する。
    pub fn download_model(self: &Arc<Self>, events: Arc<dyn FaceEvents>) -> AppResult<()> {
        if self.assets.installed(&self.model_dir) {
            return Err(AppError::models(
                "MODELS_ALREADY_INSTALLED",
                "モデルは取得済みです",
            ));
        }
        let (sender, mut receiver) = watch::channel(CancelMode::Run);
        let total = self.assets.pending_bytes(&self.model_dir);
        let first = ModelProgress {
            phase: ModelPhase::Downloading,
            received: 0,
            total,
            bytes_per_sec: None,
            error: None,
        };
        {
            let mut s = self.lock()?;
            if s.download.is_some() {
                return Err(AppError::validation("model", "モデルを取得中です"));
            }
            s.download = Some(Download {
                progress: first.clone(),
                cancel: sender,
            });
        }
        let service = Arc::clone(self);
        tauri::async_runtime::spawn(async move {
            let reporter = Arc::clone(&service);
            let sink = Arc::clone(&events);
            let mut last = first.clone();
            let mut on_progress = |p: crate::services::models::download::Progress| {
                last.phase = match p.phase {
                    Phase::Downloading => ModelPhase::Downloading,
                    Phase::Verifying => ModelPhase::Verifying,
                };
                last.received = p.received;
                last.bytes_per_sec = p.bytes_per_sec;
                if let Ok(mut s) = reporter.lock()
                    && let Some(d) = &mut s.download
                {
                    d.progress = last.clone();
                }
                sink.model(&last);
            };
            let result = model::install(
                &service.assets,
                &service.policy,
                &service.model_dir,
                &mut receiver,
                &mut on_progress,
            )
            .await;
            let mut done = ModelProgress {
                phase: ModelPhase::Done,
                received: total,
                ..first
            };
            match result {
                Ok(Outcome::Done) => tracing::info!("face models installed"),
                Ok(Outcome::Cancelled(_)) => done.phase = ModelPhase::Cancelled,
                Err(e) => {
                    tracing::warn!(code = e.code(), "face model download failed");
                    done.phase = ModelPhase::Failed;
                    done.error = Some(ErrorView {
                        code: e.code().into(),
                        message: e.to_string(),
                    });
                }
            }
            if let Ok(mut s) = service.lock() {
                s.download = None;
            }
            events.model(&done);
        });
        Ok(())
    }

    /// 取得を中止する。途中のファイルは、次の再開のために残す。
    pub fn cancel_download(&self) -> AppResult<()> {
        if let Some(d) = &self.lock()?.download {
            let _ = d.cancel.send(CancelMode::Cancel);
        }
        Ok(())
    }

    // ------------------------------------------------------------ 解析

    fn ensure_idle(state: &State) -> AppResult<()> {
        if state.run.is_some() {
            return Err(AppError::validation(
                "analysis",
                "解析中です。中止してから操作してください",
            ));
        }
        Ok(())
    }

    /// ダイアログで選ばれたフォルダを走査して、解析の対象にする。同期処理。
    pub fn set_input(&self, dir: PathBuf) -> AppResult<InputView> {
        Self::ensure_idle(&*self.lock()?)?;
        let scanned = scan::scan(&dir)?;
        self.hold_input(Input {
            scanned,
            gallery: None,
        })
    }

    fn hold_input(&self, input: Input) -> AppResult<InputView> {
        let view = input_view(&input);
        let mut s = self.lock()?;
        Self::ensure_idle(&s)?;
        s.input = Some(Arc::new(input));
        Ok(view)
    }

    /// ギャラリーの画像(未分類と、指定したプロジェクト)を、解析の対象にする(§18.1)。
    /// `root` は画像の保存先。
    pub async fn use_gallery(
        &self,
        db: &Db,
        root: &Path,
        unassigned: bool,
        project_ids: Vec<String>,
        order: Order,
    ) -> AppResult<InputView> {
        Self::ensure_idle(&*self.lock()?)?;
        let (sources, rows, total) = db
            .call(move |c| {
                let sources = gallery::check_sources(c, unassigned, &project_ids)?;
                let (rows, total) = gallery::list_targets(c, &sources, order, scan::MAX_IMAGES)?;
                Ok((sources, rows, total))
            })
            .await?;
        let excluded = total - rows.len();
        let mut by_path = HashMap::with_capacity(rows.len());
        let mut images = Vec::with_capacity(rows.len());
        for row in rows {
            let path = join_rel(root, &row.file_path);
            by_path.insert(path.clone(), row.image);
            images.push(path);
        }
        self.hold_input(Input {
            scanned: Scanned {
                dir: root.to_path_buf(),
                images,
                sub_dirs: 0,
            },
            gallery: Some(GalleryInput {
                images: by_path,
                sources,
                excluded,
            }),
        })
    }

    /// 解析を始める。前の結果は破棄する。`runId` を返す。
    /// 顔のモデルと Visual C++ ランタイムは、人物の分類を調べる場合だけ必要(docs/57 §3.0)。
    pub fn start(self: &Arc<Self>, kinds: Kinds, events: Arc<dyn FaceEvents>) -> AppResult<String> {
        // ギャラリーは、人物の分類だけを調べる
        let gallery = self
            .lock()?
            .input
            .as_ref()
            .is_some_and(|i| i.gallery.is_some());
        let kinds = if gallery { Kinds::FACES } else { kinds };
        if !kinds.faces && !kinds.similar {
            return Err(AppError::validation("kinds", "調べる内容を選んでください"));
        }
        if kinds.faces && !self.assets.installed(&self.model_dir) {
            return Err(AppError::validation(
                "model",
                "先にモデルを取得してください",
            ));
        }
        // 足りない状態で読み込むと、アプリごと異常終了することがある
        if kinds.faces
            && let vc = (self.vc_runtime)()
            && !vc.ok
        {
            return Err(AppError::validation(
                "vcRuntime",
                format!(
                    "Microsoft Visual C++ 再頒布可能パッケージ(x64。{} 以上)をインストールしてください",
                    vc.required
                ),
            ));
        }
        let run_id = uuid::Uuid::now_v7().to_string();
        let cancel = Arc::new(AtomicBool::new(false));
        let input = {
            let mut s = self.lock()?;
            Self::ensure_idle(&s)?;
            let input = s.input.clone().ok_or_else(|| {
                AppError::validation("inputDir", "対象のフォルダを選んでください")
            })?;
            // 上で調べた後に、対象がギャラリーに変わっていないことを確かめる
            if input.gallery.is_some() != gallery {
                return Err(AppError::validation("inputDir", "対象が変わりました"));
            }
            if input.scanned.images.is_empty() {
                return Err(AppError::validation("inputDir", "画像がありません"));
            }
            if input.scanned.too_many() {
                return Err(AppError::validation(
                    "inputDir",
                    "画像が多すぎます(1 万枚まで)。対象のフォルダを分けてください",
                ));
            }
            // 整理の途中で結果を作り直すと、どこまで進んだか分からなくなる
            if s.result.as_ref().is_some_and(|h| h.cleanup.busy) {
                return Err(AppError::validation(
                    "analysis",
                    "画像を整理しています。終わるまで待ってください",
                ));
            }
            s.result = None;
            s.run = Some(Run {
                progress: Progress {
                    run_id: run_id.clone(),
                    done: 0,
                    total: input.scanned.images.len(),
                    faces: 0,
                },
                cancel: Arc::clone(&cancel),
            });
            input
        };
        let service = Arc::clone(self);
        let id = run_id.clone();
        std::thread::spawn(move || service.execute(id, kinds, &input, &cancel, events.as_ref()));
        Ok(run_id)
    }

    fn execute(
        &self,
        run_id: String,
        kinds: Kinds,
        input: &Input,
        cancel: &AtomicBool,
        events: &dyn FaceEvents,
    ) {
        let started = Instant::now();
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        let (workers, threads) = parallelism(cores);
        let total = input.scanned.images.len();
        let last_sent: Mutex<Option<Instant>> = Mutex::new(None);
        let progress = |done: usize, faces: usize| {
            let p = Progress {
                run_id: run_id.clone(),
                done,
                total,
                faces,
            };
            if let Ok(mut s) = self.lock()
                && let Some(run) = &mut s.run
                && run.progress.run_id == run_id
            {
                run.progress = p.clone();
            }
            // 通知は間引く。最後の 1 回は必ず送る
            if let Ok(mut last) = last_sent.lock()
                && (done == total || last.is_none_or(|t| t.elapsed() >= Duration::from_millis(200)))
            {
                *last = Some(Instant::now());
                events.progress(&p);
            }
        };
        let prepared = if kinds.faces {
            self.backend.workers(workers, threads)
        } else {
            // 画像の読み込みだけなので、顔の推論より多く並べる
            Ok((0..cores.clamp(1, 4))
                .map(|_| Box::new(analyze::NoFaces) as Box<dyn infer::FaceWorker>)
                .collect())
        };
        let result = prepared
            .map_err(Stop::Failed)
            .and_then(|w| {
                analyze::analyze(
                    &input.scanned.dir,
                    &input.scanned.images,
                    w,
                    kinds.similar,
                    cancel,
                    analyze::MAX_FACES,
                    cores,
                    &progress,
                )
            })
            .and_then(|analysis| {
                // 組にするのは時間がかかる場合があるので、ロックの外で行う
                let similar = if kinds.similar {
                    let found = group_similar(&analysis, Level::default(), cancel);
                    Some(found.ok_or(Stop::Cancelled)?)
                } else {
                    None
                };
                Ok((analysis, similar))
            });

        let mut finished = Finished {
            run_id: run_id.clone(),
            outcome: RunOutcome::Done,
            error: None,
        };
        {
            let Ok(mut s) = self.lock() else { return };
            // 破棄された(ユーザーの切り替えなど)解析の結果は、残さず、通知もしない
            if !s.run.as_ref().is_some_and(|r| r.progress.run_id == run_id) {
                return;
            }
            s.run = None;
            match result {
                Ok((analysis, similar)) if !cancel.load(Ordering::SeqCst) => {
                    tracing::info!(
                        images = analysis.images.len(),
                        faces = analysis.faces.len(),
                        failed = analysis.failed.len(),
                        similar_groups = similar.as_ref().map_or(0, |s| s.groups.len()),
                        seconds = started.elapsed().as_secs(),
                        "face analysis finished"
                    );
                    let grouping = Grouping::automatic(
                        analysis.faces.len(),
                        &analysis.merges,
                        DEFAULT_STRICTNESS,
                    );
                    let gallery = input.gallery.as_ref().map(|g| GalleryHeld {
                        images: analysis
                            .images
                            .iter()
                            .map(|i| {
                                g.images.get(&i.path).cloned().unwrap_or(GalleryImage {
                                    id: String::new(),
                                    project_id: None,
                                })
                            })
                            .collect(),
                        sources: g.sources.clone(),
                        targets: input.scanned.images.len(),
                        applied: None,
                        busy: false,
                    });
                    s.result = Some(Held {
                        cleanup: CleanupState::default(),
                        cleanup_dir: None,
                        faces_analyzed: kinds.faces,
                        similar,
                        gallery,
                        run_id,
                        input_dir: input.scanned.dir.clone(),
                        analysis,
                        strictness: DEFAULT_STRICTNESS,
                        grouping,
                    });
                }
                Ok(_) | Err(Stop::Cancelled) => finished.outcome = RunOutcome::Cancelled,
                Err(Stop::Failed(message)) => {
                    tracing::warn!("face analysis failed");
                    finished.outcome = RunOutcome::Failed;
                    finished.error = Some(message);
                }
            }
        }
        events.finished(&finished);
    }

    pub fn cancel(&self, run_id: &str) -> AppResult<()> {
        if let Some(run) = &self.lock()?.run
            && run.progress.run_id == run_id
        {
            run.cancel.store(true, Ordering::SeqCst);
        }
        Ok(())
    }

    /// 解析を止め、対象フォルダと結果を破棄する。ユーザーを切り替えるときにも呼ぶ。
    pub fn discard(&self) {
        if let Ok(mut s) = self.lock() {
            if let Some(run) = s.run.take() {
                run.cancel.store(true, Ordering::SeqCst);
            }
            s.input = None;
            s.result = None;
        }
    }

    // ------------------------------------------------------------ 結果

    pub fn result(&self) -> AppResult<Option<ResultView>> {
        Ok(self.lock()?.result.as_ref().map(Held::view))
    }

    /// 解析し直さずに、分け直す。
    pub fn regroup(&self, strictness: f32) -> AppResult<ResultView> {
        let strictness = validate_strictness(strictness)?;
        let mut s = self.lock()?;
        let held = s
            .result
            .as_mut()
            .ok_or_else(|| AppError::validation("analysis", "解析の結果がありません"))?;
        // 同じ値なら、手での修正を残す
        if (held.strictness - strictness).abs() > 1e-4 {
            ensure_editable(held)?;
            held.strictness = strictness;
            held.grouping =
                Grouping::automatic(held.analysis.faces.len(), &held.analysis.merges, strictness);
        }
        Ok(held.view())
    }

    /// 類似画像を、解析し直さずに分け直す。同期処理。
    pub fn regroup_similar(&self, run_id: &str, level: Level) -> AppResult<ResultView> {
        let mut s = self.lock()?;
        let held = Self::held_result(&mut s, run_id)?;
        let current = held
            .similar
            .as_ref()
            .ok_or_else(|| AppError::validation("analysis", "類似画像を調べていません"))?;
        if current.level != level {
            ensure_editable(held)?;
            held.similar = group_similar(&held.analysis, level, &AtomicBool::new(false));
        }
        Ok(held.view())
    }

    /// 類似画像の一覧に出す、画像の縮小版(JPEG)。
    pub fn image_thumbnail(&self, run_id: &str, image_id: u32) -> AppResult<Vec<u8>> {
        self.lock()?
            .result
            .as_ref()
            .filter(|h| h.run_id == run_id)
            .and_then(|h| h.analysis.images.get(image_id as usize))
            .and_then(|i| i.similar.as_ref())
            .map(|f| f.thumbnail.clone())
            .ok_or_else(|| AppError::validation("imageId", "画像が見つかりません"))
    }

    /// `run_id` の結果のグループ分けを、手で修正する。
    fn revise(
        &self,
        run_id: &str,
        apply: impl FnOnce(&mut Grouping) -> AppResult<()>,
    ) -> AppResult<ResultView> {
        let mut s = self.lock()?;
        let held = s
            .result
            .as_mut()
            .filter(|h| h.run_id == run_id)
            .ok_or_else(|| AppError::validation("analysis", "解析の結果がありません"))?;
        ensure_editable(held)?;
        apply(&mut held.grouping)?;
        Ok(held.view())
    }

    pub fn rename_group(&self, run_id: &str, number: u32, name: &str) -> AppResult<ResultView> {
        self.revise(run_id, |g| g.rename(number, name))
    }

    pub fn merge_groups(&self, run_id: &str, numbers: &[u32]) -> AppResult<ResultView> {
        self.revise(run_id, |g| g.merge(numbers))
    }

    pub fn move_faces(
        &self,
        run_id: &str,
        face_ids: &[u32],
        target: MoveTarget,
    ) -> AppResult<ResultView> {
        self.revise(run_id, |g| g.move_faces(face_ids, target))
    }

    // ------------------------------------------------------------ ギャラリーの整理(§15)

    /// 振り分け先ごとの、移す画像を求める。行き先が元の場所と同じ画像は含めない(§18.2)。
    fn gallery_plan(
        held: &Held,
        plan: &[GroupPlan],
    ) -> AppResult<Vec<(Target, Vec<GalleryImage>)>> {
        let held_gallery = held.gallery.as_ref().ok_or_else(|| {
            AppError::validation("analysis", "ギャラリーの解析結果ではありません")
        })?;
        // 対象が 1 つのプロジェクトだけなら、そのプロジェクト自身は振り分け先にできない
        if let [Some(only)] = held_gallery.sources.as_slice()
            && plan
                .iter()
                .any(|p| matches!(&p.target, Target::Existing { project_id } if project_id == only))
        {
            return Err(AppError::validation(
                "plan",
                "解析の対象にしたプロジェクトは、振り分け先にできません",
            ));
        }
        let destinations = gallery::destinations(&held.grouping, &held.analysis.faces, plan)?;
        Ok(destinations
            .into_iter()
            .filter_map(|Destination { target, images }| {
                let images: Vec<GalleryImage> = images
                    .iter()
                    .filter_map(|&i| held_gallery.images.get(i as usize))
                    .filter(|image| {
                        !matches!(&target, Target::Existing { project_id }
                            if image.project_id.as_ref() == Some(project_id))
                    })
                    .cloned()
                    .collect();
                (!images.is_empty()).then_some((target, images))
            })
            .collect())
    }

    fn held_result<'a>(state: &'a mut State, run_id: &str) -> AppResult<&'a mut Held> {
        state
            .result
            .as_mut()
            .filter(|h| h.run_id == run_id)
            .ok_or_else(|| AppError::validation("analysis", "解析の結果がありません"))
    }

    /// 実行前の見積もり。名前の重複や、無くなったプロジェクトもここで知らせる。
    pub async fn preview_assign(
        &self,
        db: &Db,
        run_id: &str,
        plan: &[GroupPlan],
    ) -> AppResult<AssignPreview> {
        let (resolved, targets, sources) = {
            let mut s = self.lock()?;
            let held = Self::held_result(&mut s, run_id)?;
            let resolved = Self::gallery_plan(held, plan)?;
            let (targets, sources) = held
                .gallery
                .as_ref()
                .map_or((0, Vec::new()), |g| (g.targets, g.sources.clone()));
            (resolved, targets, sources)
        };
        let checks: Vec<Target> = resolved.iter().map(|(t, _)| t.clone()).collect();
        db.call(move |c| gallery::check_targets(c, &checks)).await?;
        let moving = resolved.iter().map(|(_, images)| images.len()).sum();
        let moves = sources
            .into_iter()
            .filter_map(|source| {
                let moving = resolved
                    .iter()
                    .flat_map(|(_, images)| images)
                    .filter(|image| image.project_id == source)
                    .count();
                (moving > 0).then_some(SourceMoves {
                    project_id: source,
                    moving,
                })
            })
            .collect();
        let new_projects = resolved
            .iter()
            .filter(|(t, _)| matches!(t, Target::New { .. }))
            .count();
        let existing: std::collections::HashSet<&str> = resolved
            .iter()
            .filter_map(|(t, _)| match t {
                Target::Existing { project_id } => Some(project_id.as_str()),
                _ => None,
            })
            .collect();
        Ok(AssignPreview {
            new_projects,
            existing_projects: existing.len(),
            moving,
            remaining: targets.saturating_sub(moving),
            moves,
        })
    }

    /// 振り分けを実行する。同じ結果には、取り消すまで 1 回だけ。
    pub async fn assign(
        &self,
        db: &Db,
        sink: &dyn EventSink,
        run_id: &str,
        plan: &[GroupPlan],
    ) -> AppResult<ResultView> {
        let resolved = {
            let mut s = self.lock()?;
            let held = Self::held_result(&mut s, run_id)?;
            ensure_editable(held)?;
            let resolved = Self::gallery_plan(held, plan)?;
            if resolved.is_empty() {
                return Err(AppError::validation("plan", "移す画像がありません"));
            }
            if let Some(g) = &mut held.gallery {
                g.busy = true;
            }
            resolved
        };
        let now = crate::util::now_ms();
        let result = db.call(move |c| gallery::apply(c, &resolved, now)).await;
        // 失敗しても、実行中の印は外す
        let applied = match result {
            Ok(applied) => applied,
            Err(e) => {
                self.finish_assign(run_id, |g| g.busy = false)?;
                return Err(e);
            }
        };
        for (project_id, images) in &applied.moved {
            let ids: Vec<String> = images.iter().map(|i| i.id.clone()).collect();
            sink.image_moved(&ids, Some(project_id));
        }
        sink.project_changed();
        tracing::info!(
            moved = applied.moved_count(),
            created = applied.created.len(),
            "faces assigned to projects"
        );
        self.finish_assign(run_id, |g| {
            g.busy = false;
            g.applied = Some(applied);
        })?;
        self.require_view(run_id)
    }

    /// 直前の振り分けを取り消す。
    pub async fn undo_assign(
        &self,
        db: &Db,
        sink: &dyn EventSink,
        run_id: &str,
    ) -> AppResult<(UndoOutcome, ResultView)> {
        let applied = {
            let mut s = self.lock()?;
            let held = Self::held_result(&mut s, run_id)?;
            let g = held.gallery.as_mut().filter(|g| !g.busy);
            let applied = g.and_then(|g| {
                let applied = g.applied.clone();
                g.busy = applied.is_some();
                applied
            });
            applied
                .ok_or_else(|| AppError::validation("analysis", "元に戻せる振り分けがありません"))?
        };
        let result = db.call(move |c| gallery::undo(c, &applied)).await;
        let (outcome, restored) = match result {
            Ok(done) => done,
            Err(e) => {
                self.finish_assign(run_id, |g| g.busy = false)?;
                return Err(e);
            }
        };
        // 戻した先ごとに通知する
        let mut by_place: BTreeMap<Option<String>, Vec<String>> = BTreeMap::new();
        for image in restored {
            by_place.entry(image.project_id).or_default().push(image.id);
        }
        for (place, ids) in &by_place {
            sink.image_moved(ids, place.as_deref());
        }
        sink.project_changed();
        self.finish_assign(run_id, |g| {
            g.busy = false;
            g.applied = None;
        })?;
        Ok((outcome, self.require_view(run_id)?))
    }

    fn finish_assign(&self, run_id: &str, update: impl FnOnce(&mut GalleryHeld)) -> AppResult<()> {
        if let Some(g) = self
            .lock()?
            .result
            .as_mut()
            .filter(|h| h.run_id == run_id)
            .and_then(|h| h.gallery.as_mut())
        {
            update(g);
        }
        Ok(())
    }

    fn require_view(&self, run_id: &str) -> AppResult<ResultView> {
        let mut s = self.lock()?;
        Ok(Self::held_result(&mut s, run_id)?.view())
    }

    /// 確認画面で表示する写真(JPEG)。元のファイルを読み直して作り、保持しない(§3.1)。同期処理。
    /// `full` は元の解像度(類似画像の原寸の見比べ用)。
    pub fn preview(&self, run_id: &str, image_id: u32, full: bool) -> AppResult<Vec<u8>> {
        // 読み込みは時間がかかるので、ロックを外してから行う
        let record = self
            .lock()?
            .result
            .as_ref()
            .filter(|h| h.run_id == run_id)
            .and_then(|h| h.analysis.images.get(image_id as usize))
            .cloned()
            .ok_or_else(|| AppError::validation("imageId", "画像が見つかりません"))?;
        let changed = || {
            AppError::validation(
                "imageId",
                "解析の後で、ファイルが変更されたか、削除されています",
            )
        };
        let meta = std::fs::metadata(&record.path).map_err(|_| changed())?;
        if meta.len() != record.bytes || meta.modified().ok() != record.modified {
            return Err(changed());
        }
        render_preview(&record.path, full)
    }

    /// 顔の切り出し画像(JPEG)。
    pub fn thumbnail(&self, run_id: &str, face_id: u32) -> AppResult<Vec<u8>> {
        self.lock()?
            .result
            .as_ref()
            .filter(|h| h.run_id == run_id)
            .and_then(|h| h.analysis.faces.get(face_id as usize))
            .map(|f| f.thumbnail.clone())
            .ok_or_else(|| AppError::validation("faceId", "顔の画像が見つかりません"))
    }
}

#[cfg(test)]
pub(super) mod tests {
    use std::sync::mpsc;

    use super::*;
    use analyze::tests::{mock_workers, picture, temp_dir};
    use infer::FaceWorker;
    use model::{Archive, FileSpec};

    struct MockBackend;

    impl FaceBackend for MockBackend {
        fn workers(
            &self,
            count: usize,
            _threads: usize,
        ) -> Result<Vec<Box<dyn FaceWorker>>, String> {
            Ok(mock_workers(count))
        }
    }

    pub struct Channel(pub Mutex<mpsc::Sender<Finished>>);

    impl FaceEvents for Channel {
        fn finished(&self, f: &Finished) {
            let _ = self.0.lock().unwrap().send(f.clone());
        }
    }

    fn runtime_ok() -> VcRuntime {
        VcRuntime {
            ok: true,
            found: Some("14.50".into()),
            required: "14.44".into(),
            installer_url: runtime::INSTALLER_URL,
        }
    }

    fn runtime_old() -> VcRuntime {
        VcRuntime {
            ok: false,
            ..runtime_ok()
        }
    }

    fn service_with(
        dir: &std::path::Path,
        installed: bool,
        vc_runtime: fn() -> VcRuntime,
    ) -> Arc<FacesService> {
        let archive = |names: &[&str]| Archive {
            name: format!("{}.zip", names[0]),
            url: String::new(),
            size: 2,
            sha256: String::new(),
            files: names
                .iter()
                .map(|name| FileSpec {
                    entry: (*name).into(),
                    name: (*name).into(),
                    size: 1,
                    sha256: String::new(),
                })
                .collect(),
        };
        let assets = AssetSet {
            runtime: archive(&["lib"]),
            models: archive(&["det", "rec"]),
        };
        if installed {
            for name in ["lib", "det", "rec"] {
                std::fs::write(dir.join(name), b"x").unwrap();
            }
        }
        FacesService::with_parts(
            dir.to_path_buf(),
            assets,
            AssetSet::policy(),
            Arc::new(MockBackend),
            vc_runtime,
            Arc::new(crate::services::images::OsTrash),
        )
    }

    pub fn service(dir: &std::path::Path, installed: bool) -> Arc<FacesService> {
        service_with(dir, installed, runtime_ok)
    }

    fn run_to_end(service: &Arc<FacesService>) -> Finished {
        let (tx, rx) = mpsc::channel();
        service
            .start(Kinds::FACES, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(30)).unwrap()
    }

    #[test]
    fn analyzes_groups_and_regroups() {
        let dir = temp_dir();
        let photos = dir.join("photos");
        std::fs::create_dir_all(&photos).unwrap();
        // 人物 3 が 3 枚、人物 9 が 1 枚、顔なし 1 枚
        for (name, faces, person) in [
            ("1.png", 1, 3),
            ("2.png", 1, 3),
            ("3.png", 2, 3),
            ("4.png", 1, 9),
            ("5.png", 0, 0),
        ] {
            picture(&photos, name, faces, person, false);
        }
        let service = service(&dir, true);
        assert_eq!(service.set_input(photos).unwrap().images, 5);
        assert_eq!(run_to_end(&service).outcome, RunOutcome::Done);

        let result = service.result().unwrap().unwrap();
        assert_eq!(result.strictness, DEFAULT_STRICTNESS);
        assert_eq!(result.groups.len(), 1);
        assert_eq!(result.groups[0].number, 1);
        assert_eq!(result.groups[0].face_ids, [0, 1, 2]);
        // 3.png の 2 個目(同じ画像の顔は分ける)と、4.png
        assert_eq!(result.unclassified, [3, 4]);
        assert_eq!(result.images.len(), 5);
        assert!(service.thumbnail(&result.run_id, 0).is_ok());
        assert!(service.thumbnail("old-run", 0).is_err());
        assert!(service.thumbnail(&result.run_id, 99).is_err());
        // 手での修正は、同じ値の分け直しでは残り、値を変えると消える
        let run = result.run_id.clone();
        let edited = service.rename_group(&run, 1, "A").unwrap();
        assert!(edited.edited);
        let moved = service
            .move_faces(&run, &[3], MoveTarget::Group { number: 1 })
            .unwrap();
        assert_eq!(moved.groups[0].face_ids, [0, 1, 2, 3]);
        assert!(service.merge_groups(&run, &[1, 2]).is_err());
        assert!(service.rename_group("old-run", 1, "B").is_err());
        assert!(service.regroup(DEFAULT_STRICTNESS).unwrap().edited);
        let regrouped = service.regroup(0.35).unwrap();
        assert!(!regrouped.edited && regrouped.groups[0].name.is_none());

        let preview = service.preview(&run, 0, false).unwrap();
        assert_eq!(image::load_from_memory(&preview).unwrap().width(), 64);
        assert!(service.preview(&run, 99, false).is_err());
        picture(&dir.join("photos"), "1.png", 2, 30, false);
        std::fs::write(dir.join("photos/2.png"), b"changed").unwrap();
        assert!(service.preview(&run, 1, true).is_err());

        assert_eq!(service.regroup(0.5).unwrap().strictness, 0.5);
        assert!(service.regroup(0.2).is_err());
        assert!(service.regroup(f32::NAN).is_err());

        service.discard();
        let status = service.status().unwrap();
        assert!(!status.has_result && status.input.is_none() && status.running.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn requires_models_and_a_folder() {
        let dir = temp_dir();
        let without = service(&dir, false);
        let (tx, _rx) = mpsc::channel();
        let events: Arc<dyn FaceEvents> = Arc::new(Channel(Mutex::new(tx)));
        let err = without
            .start(Kinds::FACES, Arc::clone(&events))
            .unwrap_err();
        assert!(err.to_string().contains("モデル"));
        let with = service(&dir, true);
        assert!(with.start(Kinds::FACES, events).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn does_not_load_the_library_without_the_vc_runtime() {
        let dir = temp_dir();
        let photos = dir.join("photos");
        std::fs::create_dir_all(&photos).unwrap();
        picture(&photos, "1.png", 1, 0, false);
        let service = service_with(&dir, true, runtime_old);
        service.set_input(photos).unwrap();
        let (tx, _rx) = mpsc::channel();
        let err = service
            .start(Kinds::FACES, Arc::new(Channel(Mutex::new(tx))))
            .unwrap_err();
        assert!(err.to_string().contains("Visual C++"));
        let status = service.status().unwrap();
        assert!(!status.vc_runtime.ok && status.running.is_none());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 推論の準備が呼ばれたら失敗する。
    struct UnusableBackend;

    impl FaceBackend for UnusableBackend {
        fn workers(&self, _: usize, _: usize) -> Result<Vec<Box<dyn FaceWorker>>, String> {
            panic!("類似画像だけの解析で、推論を準備した");
        }
    }

    fn run_kinds(service: &Arc<FacesService>, kinds: Kinds) -> ResultView {
        let (tx, rx) = mpsc::channel();
        service
            .start(kinds, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        let finished = rx.recv_timeout(Duration::from_secs(30)).unwrap();
        assert_eq!(finished.outcome, RunOutcome::Done, "{:?}", finished.error);
        service.result().unwrap().unwrap()
    }

    const SIMILAR_ONLY: Kinds = Kinds {
        faces: false,
        similar: true,
    };

    #[test]
    fn finds_similar_images_across_folders_without_models_or_runtime() {
        let dir = temp_dir();
        let photos = dir.join("photos");
        std::fs::create_dir_all(photos.join("sub")).unwrap();
        // 同じ画素の画像は、フォルダが違っても同じ組になる
        picture(&photos, "1.png", 1, 3, false);
        picture(&photos.join("sub"), "2.png", 1, 3, false);
        picture(&photos, "3.png", 200, 200, false);
        let mut service = service_with(&dir, false, runtime_old);
        Arc::get_mut(&mut service).unwrap().backend = Arc::new(UnusableBackend);
        service.set_input(photos).unwrap();

        let (tx, _rx) = mpsc::channel();
        let events: Arc<dyn FaceEvents> = Arc::new(Channel(Mutex::new(tx)));
        let nothing = Kinds {
            faces: false,
            similar: false,
        };
        assert!(service.start(nothing, Arc::clone(&events)).is_err());
        // 人物の分類を含むと、モデルが必要
        let both = Kinds {
            faces: true,
            similar: true,
        };
        assert!(service.start(both, events).is_err());

        let result = run_kinds(&service, SIMILAR_ONLY);
        assert!(!result.faces_analyzed && result.faces.is_empty() && result.groups.is_empty());
        let found = result.similar.unwrap();
        assert_eq!(found.level, Level::Near);
        assert_eq!(found.groups.len(), 1);
        assert_eq!(found.groups[0].image_ids.len(), 2);
        assert_eq!(found.groups[0].identical.len(), 1);
        assert!(
            result
                .images
                .iter()
                .all(|i| i.bytes > 0 && i.modified_at.is_some())
        );

        let run = result.run_id;
        let looser = service.regroup_similar(&run, Level::Similar).unwrap();
        assert_eq!(looser.similar.unwrap().level, Level::Similar);
        assert!(service.regroup_similar("old-run", Level::Near).is_err());
        assert!(service.image_thumbnail(&run, 0).is_ok());
        assert!(service.image_thumbnail(&run, 99).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn analyzes_faces_and_similar_images_together_only_when_asked() {
        let dir = temp_dir();
        let photos = dir.join("photos");
        std::fs::create_dir_all(&photos).unwrap();
        picture(&photos, "1.png", 1, 3, false);
        picture(&photos, "2.png", 1, 3, false);
        let service = service(&dir, true);
        service.set_input(photos).unwrap();

        let both = Kinds {
            faces: true,
            similar: true,
        };
        let result = run_kinds(&service, both);
        assert!(result.faces_analyzed);
        assert_eq!(result.groups.len(), 1);
        assert_eq!(result.similar.unwrap().groups.len(), 1);

        let result = run_kinds(&service, Kinds::FACES);
        assert!(result.similar.is_none());
        assert!(
            service
                .regroup_similar(&result.run_id, Level::Similar)
                .is_err()
        );
        assert!(service.image_thumbnail(&result.run_id, 0).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[derive(Default)]
    struct Moves(Mutex<Vec<(usize, Option<String>)>>);

    impl EventSink for Moves {
        fn job_updated(&self, _: &crate::domain::job::Job) {}
        fn job_progress(&self, _: &crate::domain::job::ProgressEvent) {}
        fn image_created(&self, _: &crate::domain::job::ImageItem) {}
        fn image_deleted(&self, _: &[String]) {}
        fn image_moved(&self, ids: &[String], project_id: Option<&str>) {
            self.0
                .lock()
                .unwrap()
                .push((ids.len(), project_id.map(str::to_string)));
        }
    }

    #[tokio::test]
    async fn organizes_unassigned_gallery_images_once_and_undoes() {
        let dir = temp_dir();
        let root = dir.join("images");
        std::fs::create_dir_all(root.join("a")).unwrap();
        let db = gallery::tests::database();
        db.call(|c| {
            gallery::tests::seed(c);
            Ok(())
        })
        .await
        .unwrap();
        // i1・i2 は同じ人。i3 はファイルが無い。o1 は未分類ではない
        for name in ["i1", "i2", "o1"] {
            picture(&root.join("a"), &format!("{name}.png"), 1, 3, false);
        }
        let service = service(&dir, true);
        let input = service
            .use_gallery(&db, &root, true, Vec::new(), Order::Oldest)
            .await
            .unwrap();
        assert_eq!(input.sources, [None]);
        assert_eq!(
            (input.source, input.images, input.excluded),
            (Source::Gallery, 3, 0)
        );
        let (tx, rx) = mpsc::channel();
        // ギャラリーでは、類似画像を指定しても人物の分類だけを調べる
        service
            .start(SIMILAR_ONLY, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(30)).unwrap().outcome,
            RunOutcome::Done
        );
        let result = service.result().unwrap().unwrap();
        assert_eq!(result.source, Source::Gallery);
        assert!(result.faces_analyzed && result.similar.is_none());
        assert_eq!(result.failed.len(), 1);
        assert_eq!(result.groups.len(), 1);
        let run = result.run_id;
        let plan = vec![GroupPlan {
            number: 1,
            target: Target::New { name: "A".into() },
        }];
        let preview = service.preview_assign(&db, &run, &plan).await.unwrap();
        assert_eq!(
            (preview.new_projects, preview.moving, preview.remaining),
            (1, 2, 1)
        );
        let taken = vec![GroupPlan {
            number: 1,
            target: Target::New { name: "Old".into() },
        }];
        assert!(service.preview_assign(&db, &run, &taken).await.is_err());

        let sink = Moves::default();
        // 失敗した後も、実行し直せる
        assert!(service.assign(&db, &sink, &run, &taken).await.is_err());
        assert!(service.assign(&db, &sink, &run, &[]).await.is_err());
        let view = service.assign(&db, &sink, &run, &plan).await.unwrap();
        assert_eq!(view.assigned.as_ref().map(|a| a.moved), Some(2));
        // 二重に実行できず、修正もできない
        assert!(service.assign(&db, &sink, &run, &plan).await.is_err());
        assert!(service.rename_group(&run, 1, "x").is_err());
        assert!(service.regroup(0.35).is_err());
        assert!(service.regroup(DEFAULT_STRICTNESS).is_ok());

        let (outcome, view) = service.undo_assign(&db, &sink, &run).await.unwrap();
        assert_eq!((outcome.restored, outcome.deleted_projects), (2, 1));
        assert!(view.assigned.is_none());
        assert!(service.undo_assign(&db, &sink, &run).await.is_err());
        assert!(service.rename_group(&run, 1, "x").is_ok());
        let moves = sink.0.lock().unwrap();
        assert_eq!(moves.len(), 2);
        assert!(moves[0].1.is_some() && moves[1] == (2, None));
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 解析して、結果を返す。ギャラリーの対象は、選んだ後で呼ぶ。
    fn analyze_selected(service: &Arc<FacesService>) -> ResultView {
        let (tx, rx) = mpsc::channel();
        service
            .start(Kinds::FACES, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        assert_eq!(
            rx.recv_timeout(Duration::from_secs(30)).unwrap().outcome,
            RunOutcome::Done
        );
        service.result().unwrap().unwrap()
    }

    #[tokio::test]
    async fn organizes_selected_projects_and_returns_images_to_their_places() {
        let dir = temp_dir();
        let root = dir.join("images");
        std::fs::create_dir_all(root.join("a")).unwrap();
        let db = gallery::tests::database();
        db.call(|c| {
            gallery::tests::seed(c);
            Ok(())
        })
        .await
        .unwrap();
        // i1(未分類)と o1(プロジェクト old)は同じ人
        for name in ["i1", "o1"] {
            picture(&root.join("a"), &format!("{name}.png"), 1, 3, false);
        }
        let service = service(&dir, true);
        let into_old = vec![GroupPlan {
            number: 1,
            target: Target::Existing {
                project_id: "old".into(),
            },
        }];

        // 未分類と合わせて選ぶと、まとめて解析し、対象のプロジェクトへ集められる
        let input = service
            .use_gallery(&db, &root, true, vec!["old".into()], Order::Oldest)
            .await
            .unwrap();
        assert_eq!(input.images, 4);
        let result = analyze_selected(&service);
        assert_eq!(result.sources, [None, Some("old".to_string())]);
        let in_old = result
            .images
            .iter()
            .filter(|i| i.project_id.as_deref() == Some("old"))
            .count();
        assert_eq!(in_old, 1);
        assert_eq!(result.groups.len(), 1);
        let run = result.run_id;
        let preview = service.preview_assign(&db, &run, &into_old).await.unwrap();
        // すでに old にある o1 は移さない。i2・i3 はファイルが無く、元の場所に残る
        assert_eq!(
            (preview.moving, preview.existing_projects, preview.remaining),
            (1, 1, 3)
        );
        assert_eq!(
            preview.moves,
            [SourceMoves {
                project_id: None,
                moving: 1
            }]
        );

        let to_new = vec![GroupPlan {
            number: 1,
            target: Target::New { name: "A".into() },
        }];
        let sink = Moves::default();
        let view = service.assign(&db, &sink, &run, &to_new).await.unwrap();
        assert_eq!(view.assigned.as_ref().map(|a| a.moved), Some(2));
        let (outcome, _) = service.undo_assign(&db, &sink, &run).await.unwrap();
        assert_eq!((outcome.restored, outcome.orphaned), (2, 0));
        // 戻した先ごと(未分類と old)に通知する
        assert_eq!(
            sink.0.lock().unwrap()[1..],
            [(1, None), (1, Some("old".to_string()))]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn the_only_target_project_cannot_be_a_destination() {
        let dir = temp_dir();
        let root = dir.join("images");
        std::fs::create_dir_all(root.join("a")).unwrap();
        let db = gallery::tests::database();
        db.call(|c| {
            gallery::tests::seed(c);
            c.execute("UPDATE images SET project_id = 'old'", [])?;
            Ok(())
        })
        .await
        .unwrap();
        for name in ["i1", "i2"] {
            picture(&root.join("a"), &format!("{name}.png"), 1, 3, false);
        }
        let service = service(&dir, true);
        let input = service
            .use_gallery(&db, &root, false, vec!["old".into()], Order::Oldest)
            .await
            .unwrap();
        assert_eq!(input.sources, [Some("old".to_string())]);
        let run = analyze_selected(&service).run_id;
        let plan = vec![GroupPlan {
            number: 1,
            target: Target::Existing {
                project_id: "old".into(),
            },
        }];
        assert!(service.preview_assign(&db, &run, &plan).await.is_err());
        let sink = Moves::default();
        assert!(service.assign(&db, &sink, &run, &plan).await.is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn folder_results_cannot_be_assigned() {
        let dir = temp_dir();
        let photos = dir.join("photos");
        std::fs::create_dir_all(&photos).unwrap();
        picture(&photos, "1.png", 1, 3, false);
        picture(&photos, "2.png", 1, 3, false);
        let service = service(&dir, true);
        service.set_input(photos).unwrap();
        let (tx, rx) = mpsc::channel();
        service
            .start(Kinds::FACES, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        let run = service.result().unwrap().unwrap().run_id;
        let db = gallery::tests::database();
        let err = service
            .assign(&db, &Moves::default(), &run, &[])
            .await
            .unwrap_err();
        assert!(err.to_string().contains("ギャラリー"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn preview_is_limited_in_size() {
        let dir = temp_dir();
        let path = dir.join("large.png");
        image::RgbImage::new(3200, 800).save(&path).unwrap();
        let small = image::load_from_memory(&render_preview(&path, false).unwrap()).unwrap();
        assert_eq!((small.width(), small.height()), (1600, 400));
        let full = image::load_from_memory(&render_preview(&path, true).unwrap()).unwrap();
        assert_eq!((full.width(), full.height()), (3200, 800));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn parallelism_stays_within_the_cores() {
        assert_eq!(parallelism(1), (1, 1));
        assert_eq!(parallelism(8), (2, 4));
        assert_eq!(parallelism(16), (4, 4));
        assert_eq!(parallelism(64), (4, 4));
    }
}
