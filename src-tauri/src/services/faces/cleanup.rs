//! 類似画像の整理: ゴミ箱への移動、別のフォルダへの移動と取り消し(docs/57 §5・§6)。
//!
//! 守ること:
//! - 解析の後に変わったファイルと、組の残りが無くなった画像は、変えない。
//! - 組の全部は整理できない(フロントを信用せず、ここでも確かめる)。
//! - **既存のファイルを上書きしない。** `rename` は上書きするので、先に名前を確保する。
//! - 別のドライブへの移動は、コピーの中身が解析時と同じと確かめてから、元を消す。

use std::collections::{BTreeSet, HashSet};
use std::fs::OpenOptions;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use serde::Serialize;

use super::analyze::ImageRecord;
use super::similar;
use super::{FaceEvents, FacesService, Held, ResultView};
use crate::error::{AppError, AppResult};
use crate::services::images::Trasher;

/// 同じ名前に付ける番号の上限。
const MAX_SERIAL: u32 = 10_000;
const TMP_EXT: &str = "gazooo-tmp";

/// 変えなかった画像と、その理由。
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Skipped {
    pub name: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CleanupOutcome {
    /// 整理できた(取り消しでは、戻せた)枚数。
    pub done: usize,
    /// 中止して、処理しなかった枚数。
    pub cancelled: usize,
    pub skipped: Vec<Skipped>,
    pub result: ResultView,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CleanupProgress {
    pub run_id: String,
    pub done: usize,
    pub total: usize,
}

/// 移動した 1 枚。取り消しに使う。
#[derive(Debug, Clone)]
pub(super) struct Moved {
    image_id: u32,
    from: PathBuf,
    to: PathBuf,
}

/// 1 回の移動。
#[derive(Debug, Clone)]
pub(super) struct MoveBatch {
    record: PathBuf,
    items: Vec<Moved>,
}

/// 整理の状態。
#[derive(Debug, Default)]
pub(super) struct CleanupState {
    /// 削除か移動をして、無いものとして扱う画像。
    pub removed: BTreeSet<u32>,
    pub moves: Vec<MoveBatch>,
    pub busy: bool,
    /// 中止が指示された。次のファイルから先は変えない。
    cancel: bool,
}

impl CleanupState {
    /// [元に戻す] で戻せる枚数(直前の移動の分)。
    pub fn undoable(&self) -> usize {
        self.moves.last().map_or(0, |b| b.items.len())
    }
}

/// 解析した時点と同じファイルか(通常のファイルで、大きさと更新日時が同じ)。
fn unchanged(path: &Path, bytes: u64, modified: Option<SystemTime>) -> bool {
    std::fs::symlink_metadata(path)
        .is_ok_and(|m| m.is_file() && m.len() == bytes && m.modified().ok() == modified)
}

fn is_unchanged(record: &ImageRecord) -> bool {
    unchanged(&record.path, record.bytes, record.modified)
}

/// `path` の名前を、まだ無い場合だけ確保する(空のファイルを作る)。
fn reserve(path: &Path) -> io::Result<()> {
    OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(path)
        .map(drop)
}

/// `dir` の中で、`name` かその連番の名前を確保して返す。
fn reserve_in(dir: &Path, name: &Path) -> io::Result<PathBuf> {
    let stem = name.file_stem().unwrap_or(name.as_os_str());
    for serial in 0..MAX_SERIAL {
        let mut candidate = stem.to_os_string();
        if serial > 0 {
            candidate.push(format!(" ({serial})"));
        }
        if let Some(extension) = name.extension() {
            candidate.push(".");
            candidate.push(extension);
        }
        let path = dir.join(candidate);
        match reserve(&path) {
            Ok(()) => return Ok(path),
            Err(e) if e.kind() == io::ErrorKind::AlreadyExists => {}
            Err(e) => return Err(e),
        }
    }
    Err(io::Error::other("同じ名前のファイルが多すぎます"))
}

/// 別のドライブへ移す。コピーの中身が `sha256` と同じと確かめてから、元を消す。
/// `target` は確保済みの名前。失敗した場合、元のファイルは残る。
fn copy_then_remove(from: &Path, target: &Path, sha256: &[u8; 32]) -> io::Result<()> {
    let temp = target.with_file_name(format!(".{}.{TMP_EXT}", uuid::Uuid::now_v7()));
    let copied = (|| {
        let meta = std::fs::metadata(from)?;
        let parent = target.parent().unwrap_or(target);
        if fs4::available_space(parent)? < meta.len() {
            return Err(io::Error::other("移動先の空き容量が足りません"));
        }
        std::fs::copy(from, &temp)?;
        let written = similar::file_sha256(&temp).map_err(io::Error::other)?;
        if written != *sha256 {
            return Err(io::Error::other(
                "コピーした内容が解析した時点と一致しないため、移動しませんでした",
            ));
        }
        // 更新日時を保つ(取り消しのときの確認にも使う)
        if let Ok(modified) = meta.modified() {
            OpenOptions::new()
                .write(true)
                .open(&temp)?
                .set_modified(modified)?;
        }
        // 自分で確保した空のファイルを置き換える
        std::fs::rename(&temp, target)
    })();
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&temp);
        return Err(e);
    }
    if let Err(e) = std::fs::remove_file(from) {
        // 元が消せなければ、コピーを残さない(2 つに増やさない)
        let _ = std::fs::remove_file(target);
        return Err(e);
    }
    Ok(())
}

/// 確保済みの `target` へ移す。失敗した場合は、確保した名前を消して、元のファイルを残す。
fn move_onto(from: &Path, target: &Path, sha256: &[u8; 32]) -> io::Result<()> {
    let result = match std::fs::rename(from, target) {
        Err(e) if e.kind() == io::ErrorKind::CrossesDevices => {
            copy_then_remove(from, target, sha256)
        }
        other => other,
    };
    // 確保した空のファイルが残っている場合だけ消す(移せた後の中身は消さない)
    if result.is_err() && from.exists() {
        let _ = std::fs::remove_file(target);
    }
    result
}

/// 移動の記録(1 行に 1 件の JSON)。移動の **前** に書くので、途中で止まっても追える。
fn append_record(record: &Path, operation: &str, from: &Path, to: &Path) -> io::Result<()> {
    let line = serde_json::json!({
        "operation": operation,
        "from": from.to_string_lossy(),
        "to": to.to_string_lossy(),
    });
    let mut file = OpenOptions::new().create(true).append(true).open(record)?;
    writeln!(file, "{line}")?;
    file.flush()
}

enum Step {
    Continue,
    Cancelled,
    Discarded,
}

/// 整理の対象の 1 枚と、その組の「残る画像」。
struct Task {
    image_id: u32,
    record: ImageRecord,
    keepers: Vec<ImageRecord>,
}

impl Task {
    /// 実行の直前の確認。変えてはいけない場合は、理由を返す。
    fn blocked(&self) -> Option<&'static str> {
        if !is_unchanged(&self.record) {
            Some("解析の後で、ファイルが変更されたか、削除されています")
        } else if !self.keepers.iter().any(is_unchanged) {
            Some("同じ組の残りの画像が無いか、変更されているため、変えませんでした")
        } else {
            None
        }
    }
}

/// 指定された画像を確かめて、実行する内容にする。組の全部を指定した場合は、何もせずに断る。
fn tasks(held: &Held, image_ids: &[u32]) -> AppResult<Vec<Task>> {
    let invalid = |message: &str| AppError::validation("imageIds", message);
    let similar = held
        .similar
        .as_ref()
        .ok_or_else(|| AppError::validation("analysis", "類似画像を調べていません"))?;
    let removed = &held.cleanup.removed;
    let selected: BTreeSet<u32> = image_ids.iter().copied().collect();
    if selected.is_empty() {
        return Err(invalid("画像を選んでください"));
    }
    let record = |id: u32| held.analysis.images.get(id as usize).cloned();
    let mut covered = HashSet::new();
    let mut tasks = Vec::new();
    for group in &similar.groups {
        let present: Vec<u32> = group
            .image_ids
            .iter()
            .copied()
            .filter(|id| !removed.contains(id))
            .collect();
        let targets: Vec<u32> = present
            .iter()
            .copied()
            .filter(|id| selected.contains(id))
            .collect();
        if targets.is_empty() {
            continue;
        }
        if targets.len() == present.len() {
            return Err(invalid("組の画像をすべて整理することはできません"));
        }
        let keepers: Vec<ImageRecord> = present
            .iter()
            .filter(|id| !selected.contains(id))
            .filter_map(|&id| record(id))
            .collect();
        for image_id in targets {
            covered.insert(image_id);
            tasks.push(Task {
                image_id,
                record: record(image_id).ok_or_else(|| invalid("画像が見つかりません"))?,
                keepers: keepers.clone(),
            });
        }
    }
    if covered.len() != selected.len() {
        return Err(invalid("似た画像の組にない画像が含まれています"));
    }
    Ok(tasks)
}

impl FacesService {
    /// 整理を始める。ほかの整理や修正が重ならないようにする。
    fn begin_cleanup<T>(
        &self,
        run_id: &str,
        prepare: impl FnOnce(&Held) -> AppResult<T>,
    ) -> AppResult<T> {
        let mut s = self.lock()?;
        let held = Self::held_result(&mut s, run_id)?;
        super::ensure_editable(held)?;
        let prepared = prepare(held)?;
        held.cleanup.busy = true;
        held.cleanup.cancel = false;
        Ok(prepared)
    }

    /// 結果が残っていれば更新する。破棄されていれば `false`(整理を打ち切る)。
    fn update_cleanup(&self, run_id: &str, update: impl FnOnce(&mut CleanupState)) -> bool {
        let Ok(mut s) = self.lock() else { return false };
        match s.result.as_mut().filter(|h| h.run_id == run_id) {
            Some(held) => {
                update(&mut held.cleanup);
                true
            }
            None => false,
        }
    }

    /// 次のファイルを処理するかどうか。結果が破棄されたか、中止されていれば止める。
    fn next_step(&self, run_id: &str) -> Step {
        let mut step = Step::Discarded;
        self.update_cleanup(run_id, |c| {
            step = if c.cancel {
                Step::Cancelled
            } else {
                Step::Continue
            };
        });
        step
    }

    /// 実行中の整理(ゴミ箱への移動・移動)を中止する。処理中の 1 ファイルは最後まで行う。
    pub fn cancel_cleanup(&self, run_id: &str) -> AppResult<()> {
        self.update_cleanup(run_id, |c| c.cancel = c.busy);
        Ok(())
    }

    fn finish_cleanup(
        &self,
        run_id: &str,
        done: usize,
        cancelled: usize,
        skipped: Vec<Skipped>,
    ) -> AppResult<CleanupOutcome> {
        self.update_cleanup(run_id, |c| c.busy = false);
        tracing::info!(
            done,
            cancelled,
            skipped = skipped.len(),
            "similar images cleaned up"
        );
        Ok(CleanupOutcome {
            done,
            cancelled,
            skipped,
            result: self.require_view(run_id)?,
        })
    }

    /// 選んだ画像を、OS のゴミ箱へ移す。同期処理。
    pub fn cleanup_trash(
        &self,
        run_id: &str,
        image_ids: &[u32],
        events: &dyn FaceEvents,
    ) -> AppResult<CleanupOutcome> {
        let tasks = self.begin_cleanup(run_id, |held| tasks(held, image_ids))?;
        let trasher: Arc<dyn Trasher> = Arc::clone(&self.trasher);
        let total = tasks.len();
        let (mut done, mut cancelled, mut skipped) = (0, 0, Vec::new());
        for (index, task) in tasks.into_iter().enumerate() {
            // 結果が破棄された(ユーザーの切り替えなど)場合と、中止では、残りを変えない
            match self.next_step(run_id) {
                Step::Continue => {}
                Step::Cancelled => {
                    cancelled = total - index;
                    break;
                }
                Step::Discarded => break,
            }
            let failure = match task.blocked() {
                Some(reason) => Some(reason.to_string()),
                None => trasher
                    .trash(&task.record.path)
                    .err()
                    .map(|e| e.to_string()),
            };
            match failure {
                Some(reason) => skipped.push(Skipped {
                    name: task.record.name,
                    reason,
                }),
                None => {
                    done += 1;
                    self.update_cleanup(run_id, |c| {
                        c.removed.insert(task.image_id);
                    });
                }
            }
            events.cleanup(&CleanupProgress {
                run_id: run_id.into(),
                done: index + 1,
                total,
            });
        }
        self.finish_cleanup(run_id, done, cancelled, skipped)
    }

    /// 移動先を決める。対象フォルダそのものは選べない。
    pub fn set_cleanup_dir(&self, run_id: &str, dir: PathBuf) -> AppResult<String> {
        let invalid = |message: &str| AppError::validation("cleanupDir", message);
        if !dir.is_absolute() || !dir.is_dir() {
            return Err(invalid("移動先のフォルダが不正です"));
        }
        let mut s = self.lock()?;
        let held = Self::held_result(&mut s, run_id)?;
        let real = |p: &Path| std::fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
        if real(&dir) == real(&held.input_dir) {
            return Err(invalid("対象のフォルダそのものは、移動先にできません"));
        }
        let shown = dir.to_string_lossy().into_owned();
        held.cleanup_dir = Some(dir);
        Ok(shown)
    }

    /// 選んだ画像を、直前に選んだフォルダの直下へ移動する。同期処理。
    pub fn cleanup_move(
        &self,
        run_id: &str,
        image_ids: &[u32],
        events: &dyn FaceEvents,
    ) -> AppResult<CleanupOutcome> {
        let (dir, tasks, shas) = self.begin_cleanup(run_id, |held| {
            let dir = held
                .cleanup_dir
                .clone()
                .ok_or_else(|| AppError::validation("cleanupDir", "移動先を選んでください"))?;
            let tasks = tasks(held, image_ids)?;
            let shas: Vec<Option<[u8; 32]>> = tasks
                .iter()
                .map(|t| t.record.similar.as_ref().map(|f| f.sha256()))
                .collect();
            Ok((dir, tasks, shas))
        })?;
        let record = dir.join(format!("gazooo-cleanup-{}.jsonl", uuid::Uuid::now_v7()));
        let total = tasks.len();
        let (mut done, mut cancelled, mut skipped) = (0, 0, Vec::new());
        let real_dir = std::fs::canonicalize(&dir).ok();
        let mut batch_started = false;
        for (index, (task, sha)) in tasks.into_iter().zip(shas).enumerate() {
            match self.next_step(run_id) {
                Step::Continue => {}
                Step::Cancelled => {
                    cancelled = total - index;
                    break;
                }
                Step::Discarded => break,
            }
            let moved = (|| -> Result<PathBuf, String> {
                if let Some(reason) = task.blocked() {
                    return Err(reason.into());
                }
                let from = &task.record.path;
                if from.parent().and_then(|p| std::fs::canonicalize(p).ok()) == real_dir {
                    return Err("すでに移動先のフォルダにあります".into());
                }
                let sha = sha.ok_or("比較の値がありません")?;
                let name = Path::new(from.file_name().ok_or("ファイル名がありません")?);
                let target = reserve_in(&dir, name).map_err(|e| e.to_string())?;
                // 記録できない場合は、移動しない
                if let Err(e) = append_record(&record, "move", from, &target) {
                    let _ = std::fs::remove_file(&target);
                    return Err(format!("記録を書けないため、移動しませんでした: {e}"));
                }
                if let Err(e) = move_onto(from, &target, &sha) {
                    let _ = append_record(&record, "move-failed", from, &target);
                    return Err(e.to_string());
                }
                Ok(target)
            })();
            match moved {
                Err(reason) => skipped.push(Skipped {
                    name: task.record.name,
                    reason,
                }),
                Ok(target) => {
                    done += 1;
                    let item = Moved {
                        image_id: task.image_id,
                        from: task.record.path,
                        to: target,
                    };
                    let first = !batch_started;
                    batch_started = true;
                    self.update_cleanup(run_id, |c| {
                        c.removed.insert(item.image_id);
                        if first {
                            c.moves.push(MoveBatch {
                                record: record.clone(),
                                items: Vec::new(),
                            });
                        }
                        if let Some(batch) = c.moves.last_mut() {
                            batch.items.push(item);
                        }
                    });
                }
            }
            events.cleanup(&CleanupProgress {
                run_id: run_id.into(),
                done: index + 1,
                total,
            });
        }
        self.finish_cleanup(run_id, done, cancelled, skipped)
    }

    /// 直前の移動を元に戻す。元の場所に同じ名前があれば、上書きせずに知らせる。同期処理。
    pub fn cleanup_undo(&self, run_id: &str) -> AppResult<CleanupOutcome> {
        let (batch, records) = self.begin_cleanup(run_id, |held| {
            let batch =
                held.cleanup.moves.last().cloned().ok_or_else(|| {
                    AppError::validation("analysis", "元に戻せる移動がありません")
                })?;
            let records: Vec<ImageRecord> = batch
                .items
                .iter()
                .filter_map(|m| held.analysis.images.get(m.image_id as usize).cloned())
                .collect();
            Ok((batch, records))
        })?;
        let mut restored = HashSet::new();
        let mut skipped = Vec::new();
        for (item, original) in batch.items.iter().zip(records) {
            if !self.update_cleanup(run_id, |_| {}) {
                break;
            }
            let result = (|| -> Result<(), String> {
                if !unchanged(&item.to, original.bytes, original.modified) {
                    return Err("移動先のファイルが無いか、変更されています".into());
                }
                let sha = original
                    .similar
                    .as_ref()
                    .map(|f| f.sha256())
                    .ok_or("比較の値がありません")?;
                if let Some(parent) = item.from.parent() {
                    std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
                }
                reserve(&item.from).map_err(|e| {
                    if e.kind() == io::ErrorKind::AlreadyExists {
                        "元の場所に同じ名前のファイルがあるため、戻しませんでした".to_string()
                    } else {
                        e.to_string()
                    }
                })?;
                // 記録に残せなくても、戻すことを優先する
                let _ = append_record(&batch.record, "undo", &item.to, &item.from);
                move_onto(&item.to, &item.from, &sha).map_err(|e| e.to_string())
            })();
            match result {
                Ok(()) => {
                    restored.insert(item.image_id);
                }
                Err(reason) => skipped.push(Skipped {
                    name: original.name,
                    reason,
                }),
            }
        }
        // 戻せなかった分は残して、もう一度試せるようにする
        self.update_cleanup(run_id, |c| {
            c.removed.retain(|id| !restored.contains(id));
            if let Some(last) = c.moves.last_mut() {
                last.items.retain(|m| !restored.contains(&m.image_id));
                if last.items.is_empty() {
                    c.moves.pop();
                }
            }
        });
        self.finish_cleanup(run_id, restored.len(), 0, skipped)
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;
    use std::sync::mpsc;
    use std::time::Duration;

    use super::*;
    use crate::services::faces::analyze::tests::temp_dir;
    use crate::services::faces::tests::{Channel, service};
    use crate::services::faces::{Kinds, MoveTarget};

    struct Silent;
    impl FaceEvents for Silent {}

    /// 本物のゴミ箱の代わりに、別のフォルダへ移す。`deny` を含む名前は失敗させる。
    struct FakeTrash {
        bin: PathBuf,
        deny: &'static str,
        trashed: Mutex<Vec<String>>,
    }

    impl Trasher for FakeTrash {
        fn trash(&self, path: &Path) -> io::Result<()> {
            let name = path.file_name().unwrap().to_string_lossy().into_owned();
            if !self.deny.is_empty() && name.contains(self.deny) {
                return Err(io::Error::other(
                    "ゴミ箱に入れられないため、削除しませんでした",
                ));
            }
            let mut trashed = self.trashed.lock().unwrap();
            std::fs::rename(path, self.bin.join(format!("{}-{name}", trashed.len())))?;
            trashed.push(name);
            Ok(())
        }
    }

    struct Fixture {
        root: PathBuf,
        photos: PathBuf,
        service: Arc<FacesService>,
        trash: Arc<FakeTrash>,
        run: String,
    }

    impl Drop for Fixture {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.root);
        }
    }

    /// 単色の画像を作る。色が同じなら同じ組になる。
    fn solid(path: &Path, color: [u8; 3]) {
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        image::RgbImage::from_pixel(32, 32, image::Rgb(color))
            .save(path)
            .unwrap();
    }

    const RED: [u8; 3] = [1, 3, 0];
    const BLUE: [u8; 3] = [0, 0, 200];

    /// 赤が 3 枚(a.png・sub/a.png・c.png)、青が 2 枚(d.png・e.png)。
    fn fixture(deny: &'static str, faces: bool) -> Fixture {
        let root = temp_dir();
        let photos = root.join("photos");
        solid(&photos.join("a.png"), RED);
        solid(&photos.join("sub/a.png"), RED);
        solid(&photos.join("c.png"), RED);
        solid(&photos.join("d.png"), BLUE);
        solid(&photos.join("e.png"), BLUE);
        let bin = root.join("bin");
        std::fs::create_dir_all(&bin).unwrap();
        let trash = Arc::new(FakeTrash {
            bin,
            deny,
            trashed: Mutex::default(),
        });
        let mut service = service(&root, true);
        Arc::get_mut(&mut service).unwrap().trasher = Arc::clone(&trash) as Arc<dyn Trasher>;
        service.set_input(photos.clone()).unwrap();
        let (tx, rx) = mpsc::channel();
        let kinds = Kinds {
            faces,
            similar: true,
        };
        service
            .start(kinds, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        let run = service.result().unwrap().unwrap().run_id;
        Fixture {
            root,
            photos,
            service,
            trash,
            run,
        }
    }

    impl Fixture {
        fn id(&self, name: &str) -> u32 {
            let view = self.service.result().unwrap().unwrap();
            let name = name.replace('/', std::path::MAIN_SEPARATOR_STR);
            view.images.iter().find(|i| i.name == name).unwrap().id
        }

        fn groups(view: &ResultView) -> Vec<usize> {
            let similar = view.similar.as_ref().unwrap();
            similar.groups.iter().map(|g| g.image_ids.len()).collect()
        }

        fn exists(&self, name: &str) -> bool {
            self.photos.join(name).exists()
        }
    }

    /// 1 枚処理するたびに、中止を指示する。
    struct CancelAfterFirst {
        service: Arc<FacesService>,
        run: String,
    }

    impl FaceEvents for CancelAfterFirst {
        fn cleanup(&self, _: &CleanupProgress) {
            self.service.cancel_cleanup(&self.run).unwrap();
        }
    }

    #[test]
    fn cancel_leaves_the_remaining_files_and_does_not_affect_the_next_run() {
        let f = fixture("", false);
        let events = CancelAfterFirst {
            service: Arc::clone(&f.service),
            run: f.run.clone(),
        };
        let ids = [f.id("c.png"), f.id("sub/a.png"), f.id("d.png")];
        let outcome = f.service.cleanup_trash(&f.run, &ids, &events).unwrap();
        assert_eq!(
            (outcome.done, outcome.cancelled, outcome.skipped.len()),
            (1, 2, 0)
        );
        assert_eq!(f.trash.trashed.lock().unwrap().len(), 1);
        assert_eq!(
            outcome.result.images.iter().filter(|i| i.removed).count(),
            1
        );

        // 移動も、途中で中止でき、移した分は戻せる
        let dest = f.root.join("moved");
        std::fs::create_dir_all(&dest).unwrap();
        f.service.set_cleanup_dir(&f.run, dest).unwrap();
        let rest: Vec<u32> = ids
            .iter()
            .copied()
            .filter(|&id| !outcome.result.images[id as usize].removed)
            .collect();
        let moved = f.service.cleanup_move(&f.run, &rest, &events).unwrap();
        assert_eq!((moved.done, moved.cancelled), (1, 1));
        assert_eq!(moved.result.undoable_moves, 1);
        assert_eq!(f.service.cleanup_undo(&f.run).unwrap().done, 1);

        // 実行していないときの中止は、次の実行に影響しない
        f.service.cancel_cleanup(&f.run).unwrap();
        let view = f.service.result().unwrap().unwrap();
        let left: Vec<u32> = ids
            .iter()
            .copied()
            .filter(|&id| !view.images[id as usize].removed)
            .collect();
        let outcome = f.service.cleanup_trash(&f.run, &left, &Silent).unwrap();
        assert_eq!((outcome.done, outcome.cancelled), (left.len(), 0));
    }

    #[test]
    fn trashes_only_the_selected_pictures() {
        let f = fixture("", false);
        let ids = [f.id("sub/a.png"), f.id("c.png")];
        let outcome = f.service.cleanup_trash(&f.run, &ids, &Silent).unwrap();
        assert_eq!((outcome.done, outcome.skipped.len()), (2, 0));
        assert!(!f.exists("sub/a.png") && !f.exists("c.png"));
        assert!(f.exists("a.png") && f.exists("d.png") && f.exists("e.png"));
        // 空になったサブフォルダは残す。1 枚だけになった組は消える
        assert!(f.photos.join("sub").is_dir());
        assert_eq!(Fixture::groups(&outcome.result), [2]);
        assert!(outcome.result.images[ids[0] as usize].removed);
        assert_eq!(outcome.result.undoable_moves, 0);
        // 整理した画像は、もう指定できない
        assert!(f.service.cleanup_trash(&f.run, &ids, &Silent).is_err());
    }

    #[test]
    fn refuses_a_whole_group_and_pictures_outside_groups_without_changing_anything() {
        let f = fixture("", false);
        let all_blue = [f.id("c.png"), f.id("d.png"), f.id("e.png")];
        assert!(f.service.cleanup_trash(&f.run, &all_blue, &Silent).is_err());
        assert!(f.service.cleanup_trash(&f.run, &[99], &Silent).is_err());
        assert!(f.service.cleanup_trash(&f.run, &[], &Silent).is_err());
        assert!(f.service.cleanup_trash("old-run", &[0], &Silent).is_err());
        assert!(f.trash.trashed.lock().unwrap().is_empty());
        // 断った後も、続けて整理できる
        assert!(
            f.service
                .cleanup_trash(&f.run, &[f.id("d.png")], &Silent)
                .is_ok()
        );
    }

    #[test]
    fn keeps_changed_files_and_groups_whose_keeper_is_gone() {
        let f = fixture("", false);
        let ids = [f.id("c.png"), f.id("sub/a.png"), f.id("d.png")];
        // 赤の組の残り(a.png)が消え、青の組の対象(d.png)が変わった
        std::fs::remove_file(f.photos.join("a.png")).unwrap();
        std::fs::write(f.photos.join("d.png"), b"changed").unwrap();
        let outcome = f.service.cleanup_trash(&f.run, &ids, &Silent).unwrap();
        assert_eq!((outcome.done, outcome.skipped.len()), (0, 3));
        assert!(f.exists("c.png") && f.exists("sub/a.png") && f.exists("d.png"));
        assert!(outcome.result.images.iter().all(|i| !i.removed));
    }

    #[test]
    fn a_failed_file_stays_in_the_result_and_others_continue() {
        let f = fixture("c.png", false);
        let ids = [f.id("c.png"), f.id("d.png")];
        let outcome = f.service.cleanup_trash(&f.run, &ids, &Silent).unwrap();
        assert_eq!((outcome.done, outcome.skipped.len()), (1, 1));
        assert!(outcome.skipped[0].reason.contains("ゴミ箱"));
        assert!(f.exists("c.png") && !f.exists("d.png"));
        assert_eq!(Fixture::groups(&outcome.result), [3]);
    }

    #[test]
    fn moves_without_overwriting_and_restores() {
        let f = fixture("", false);
        let ids = [f.id("a.png"), f.id("sub/a.png")];
        assert!(f.service.cleanup_move(&f.run, &ids, &Silent).is_err());
        assert!(f.service.set_cleanup_dir(&f.run, f.photos.clone()).is_err());
        let dest = f.root.join("moved");
        std::fs::create_dir_all(&dest).unwrap();
        std::fs::write(dest.join("a.png"), b"already here").unwrap();
        f.service.set_cleanup_dir(&f.run, dest.clone()).unwrap();

        let outcome = f.service.cleanup_move(&f.run, &ids, &Silent).unwrap();
        assert_eq!((outcome.done, outcome.result.undoable_moves), (2, 2));
        assert_eq!(std::fs::read(dest.join("a.png")).unwrap(), b"already here");
        assert!(dest.join("a (1).png").exists() && dest.join("a (2).png").exists());
        assert!(!f.exists("a.png") && !f.exists("sub/a.png"));
        assert_eq!(Fixture::groups(&outcome.result), [2]);
        let records: Vec<_> = std::fs::read_dir(&dest)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().ends_with(".jsonl"))
            .collect();
        assert_eq!(records.len(), 1);
        assert_eq!(
            std::fs::read_to_string(records[0].path())
                .unwrap()
                .lines()
                .count(),
            2
        );

        // 元の場所に別のファイルができたら、上書きしない
        std::fs::write(f.photos.join("a.png"), b"new file").unwrap();
        let undone = f.service.cleanup_undo(&f.run).unwrap();
        assert_eq!((undone.done, undone.skipped.len()), (1, 1));
        assert_eq!(std::fs::read(f.photos.join("a.png")).unwrap(), b"new file");
        assert!(f.exists("sub/a.png"));
        assert_eq!(undone.result.undoable_moves, 1);
        // 邪魔なファイルが無くなれば、残りも戻せる
        std::fs::remove_file(f.photos.join("a.png")).unwrap();
        let undone = f.service.cleanup_undo(&f.run).unwrap();
        assert_eq!((undone.done, undone.result.undoable_moves), (1, 0));
        assert!(f.exists("a.png"));
        assert_eq!(Fixture::groups(&undone.result), [3, 2]);
        assert!(f.service.cleanup_undo(&f.run).is_err());
        assert_eq!(std::fs::read(dest.join("a.png")).unwrap(), b"already here");
    }

    #[test]
    fn cross_drive_move_checks_the_contents_before_removing_the_source() {
        let dir = temp_dir();
        let from = dir.join("from.bin");
        std::fs::write(&from, b"original").unwrap();
        let modified = std::fs::metadata(&from).unwrap().modified().unwrap();
        let good = similar::file_sha256(&from).unwrap();

        let target = reserve_in(&dir, Path::new("to.bin")).unwrap();
        assert!(copy_then_remove(&from, &target, &[0; 32]).is_err());
        assert_eq!(std::fs::read(&from).unwrap(), b"original");
        // 一時ファイルを残さない
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2);

        copy_then_remove(&from, &target, &good).unwrap();
        assert!(!from.exists());
        assert_eq!(std::fs::read(&target).unwrap(), b"original");
        assert_eq!(
            std::fs::metadata(&target).unwrap().modified().unwrap(),
            modified
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 実機: 別のドライブへの移動と取り消し(通常は実行しない)。`GAZOOO_OTHER_DRIVE` に、
    /// 一時フォルダと別のドライブの作業フォルダを指定する。
    /// 指定先に作ったフォルダ(中は移動の記録だけ)は残すので、確認の後に手で消す。
    #[test]
    #[ignore]
    fn real_move_to_another_drive_and_back() {
        let base =
            PathBuf::from(std::env::var("GAZOOO_OTHER_DRIVE").expect("別のドライブのフォルダ"));
        let dest = base.join(format!("gazooo-move-test-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dest).unwrap();
        println!("created: {}", dest.display());
        let f = fixture("", false);
        let source = f.photos.join("c.png");
        // 本当に別のドライブであること(同じドライブでは、コピーの経路を通らない)
        let probe = dest.join("probe");
        let error = std::fs::rename(&source, &probe).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::CrossesDevices, "{error}");

        let contents = std::fs::read(&source).unwrap();
        let modified = std::fs::metadata(&source).unwrap().modified().unwrap();
        f.service.set_cleanup_dir(&f.run, dest.clone()).unwrap();
        let outcome = f
            .service
            .cleanup_move(&f.run, &[f.id("c.png")], &Silent)
            .unwrap();
        assert_eq!(outcome.done, 1, "{:?}", outcome.skipped);
        assert!(!source.exists());
        assert_eq!(std::fs::read(dest.join("c.png")).unwrap(), contents);
        // 移動の記録のほかに、一時ファイルが残らない
        assert_eq!(std::fs::read_dir(&dest).unwrap().count(), 2);

        let undone = f.service.cleanup_undo(&f.run).unwrap();
        assert_eq!(undone.done, 1, "{:?}", undone.skipped);
        assert_eq!(std::fs::read(&source).unwrap(), contents);
        assert_eq!(
            std::fs::metadata(&source).unwrap().modified().unwrap(),
            modified
        );
        assert!(!dest.join("c.png").exists());
        println!("moved across drives and back: ok");
    }

    #[test]
    fn reserving_never_reuses_an_existing_name() {
        let dir = temp_dir();
        let first = reserve_in(&dir, Path::new("x.tar.gz")).unwrap();
        let second = reserve_in(&dir, Path::new("x.tar.gz")).unwrap();
        assert_eq!(first.file_name().unwrap(), "x.tar.gz");
        assert_eq!(second.file_name().unwrap(), "x.tar (1).gz");
        assert!(reserve(&first).is_err());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn removed_pictures_leave_the_people_groups_and_come_back_on_undo() {
        // 赤の画像には顔が 1 つずつあり、1 つのグループになる(モック)
        let f = fixture("", true);
        let before = f.service.result().unwrap().unwrap();
        assert_eq!(before.groups.len(), 1);
        assert_eq!(before.groups[0].face_ids.len(), 3);
        f.service.rename_group(&f.run, 1, "A").unwrap();

        let dest = f.root.join("moved");
        std::fs::create_dir_all(&dest).unwrap();
        f.service.set_cleanup_dir(&f.run, dest).unwrap();
        let outcome = f
            .service
            .cleanup_move(&f.run, &[f.id("c.png")], &Silent)
            .unwrap();
        assert_eq!(outcome.result.groups[0].face_ids.len(), 2);
        assert_eq!(outcome.result.groups[0].name.as_deref(), Some("A"));
        // 分け直しても、除いた顔は戻らない
        let regrouped = f.service.regroup(0.35).unwrap();
        let faces: usize = regrouped.groups.iter().map(|g| g.face_ids.len()).sum();
        assert_eq!(faces, 2);
        let similar = f
            .service
            .regroup_similar(&f.run, similar::Level::Similar)
            .unwrap();
        assert_eq!(Fixture::groups(&similar), [2, 2]);

        let undone = f.service.cleanup_undo(&f.run).unwrap();
        let faces: usize = undone.result.groups.iter().map(|g| g.face_ids.len()).sum();
        assert_eq!(faces, 3);
        assert_eq!(Fixture::groups(&undone.result), [3, 2]);
        // 顔の移し替えは、残っている顔に対してできる
        assert!(
            f.service
                .move_faces(&f.run, &[0], MoveTarget::Unclassified)
                .is_ok()
        );
    }

    #[test]
    fn results_without_similar_images_cannot_be_cleaned_up() {
        let f = fixture("", false);
        let (tx, rx) = mpsc::channel();
        f.service
            .start(Kinds::FACES, Arc::new(Channel(Mutex::new(tx))))
            .unwrap();
        rx.recv_timeout(Duration::from_secs(30)).unwrap();
        let run = f.service.result().unwrap().unwrap().run_id;
        assert!(f.service.cleanup_trash(&run, &[0], &Silent).is_err());
        assert!(f.trash.trashed.lock().unwrap().is_empty());
    }
}
