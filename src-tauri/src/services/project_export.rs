//! プロジェクトの一括ダウンロード(docs/56)。選んだプロジェクト(と未分類)の原寸画像を、
//! 保存先の下にプロジェクトごとのフォルダを作ってコピーする。

use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

use serde::Serialize;

use crate::AppPaths;
use crate::db::Db;
use crate::db::{images as image_repo, projects as project_repo};
use crate::error::{AppError, AppResult};
use crate::services::jobs::join_rel;
use crate::services::settings;

/// 未分類のフォルダ名(表示言語に関わらず固定。docs/56 §4.2)。
pub const UNASSIGNED_FOLDER: &str = "_未分類";
const FALLBACK_FOLDER: &str = "project";
const TMP_EXT: &str = "gazooo-tmp";
/// 結果に載せる失敗の詳細の上限(件数は `failed_count` にすべて数える)。
const MAX_FAILURE_DETAILS: usize = 100;

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    /// 未分類は `None`。
    pub project_name: Option<String>,
    pub file_name: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct Report {
    pub saved: usize,
    pub skipped: usize,
    pub failed: Vec<Failure>,
    pub failed_count: usize,
    pub cancelled: bool,
    /// 全体を中止した理由(空き容量の不足・保存先が無くなった)。
    pub error: Option<String>,
}

impl Report {
    fn fail(&mut self, group: &Group, src: &Path, error: String) {
        self.failed_count += 1;
        if self.failed.len() < MAX_FAILURE_DETAILS {
            self.failed.push(Failure {
                project_name: group.project_name.clone(),
                file_name: src
                    .file_name()
                    .map(|n| n.to_string_lossy().into_owned())
                    .unwrap_or_default(),
                error,
            });
        }
    }
}

#[derive(Debug)]
struct Group {
    project_name: Option<String>,
    dir: PathBuf,
    files: Vec<PathBuf>,
}

/// 開始した時点の対象(docs/56 §4.1)。
#[derive(Debug)]
pub struct Plan {
    dest: PathBuf,
    groups: Vec<Group>,
}

impl Plan {
    pub fn total(&self) -> usize {
        self.groups.iter().map(|g| g.files.len()).sum()
    }
}

/// Windows の予約名か(拡張子の有無と大文字小文字を問わない)。
fn is_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or("").trim_end();
    let upper = stem.to_ascii_uppercase();
    matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL")
        || ["COM", "LPT"].iter().any(|p| {
            upper
                .strip_prefix(p)
                .is_some_and(|n| matches!(n.as_bytes(), [b'1'..=b'9']))
        })
}

/// プロジェクト名を、Windows と macOS のどちらでも使えるフォルダ名にする(docs/56 §4.2 の 1〜4)。
pub fn sanitize_folder_name(name: &str) -> String {
    let replaced: String = name
        .chars()
        .map(|c| {
            if c.is_control() || r#"<>:"/\|?*"#.contains(c) {
                '_'
            } else {
                c
            }
        })
        .collect();
    let mut out = replaced
        .trim_end_matches(|c: char| c == '.' || c.is_whitespace())
        .to_owned();
    if out.starts_with('.') {
        out.replace_range(..1, "_");
    }
    if out.is_empty() {
        return FALLBACK_FOLDER.to_owned();
    }
    if is_reserved_name(&out) {
        out.insert(0, '_');
    }
    out
}

/// `(id, 名前)` を **作成順** に受け取り、重複しないフォルダ名を割り当てる(大文字小文字は区別しない)。
pub fn folder_names(projects: &[(String, String)]) -> HashMap<String, String> {
    let mut taken = HashSet::from([UNASSIGNED_FOLDER.to_lowercase()]);
    projects
        .iter()
        .map(|(id, name)| {
            let base = sanitize_folder_name(name);
            let mut candidate = base.clone();
            let mut n = 2u32;
            while !taken.insert(candidate.to_lowercase()) {
                candidate = format!("{base} ({n})");
                n += 1;
            }
            (id.clone(), candidate)
        })
        .collect()
}

/// `dir`(未作成でもよい)が、管理領域 `root`(正規化済み)の内側になるか。
fn is_inside(root: &Path, dest_canon: &Path, dir: &Path) -> bool {
    match std::fs::canonicalize(dir) {
        Ok(c) => c.starts_with(root),
        // 未作成のフォルダは、親(保存先)の下に作られる
        Err(_) => dir
            .file_name()
            .is_some_and(|n| dest_canon.join(n).starts_with(root)),
    }
}

enum Copied {
    Saved,
    Skipped,
}

/// `src` を `dir` へ保存する。同名・同サイズがあれば保存済みとして飛ばし、
/// サイズが違えば連番にする(上書きしない。docs/56 §4.3)。
fn copy_one(src: &Path, dir: &Path) -> std::io::Result<Copied> {
    let len = std::fs::metadata(src)?.len();
    let stem = src
        .file_stem()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "image".into());
    let ext = src
        .extension()
        .map(|s| s.to_string_lossy().into_owned())
        .unwrap_or_else(|| "png".into());
    let mut n = 0u32;
    let out = loop {
        let candidate = dir.join(if n == 0 {
            format!("{stem}.{ext}")
        } else {
            format!("{stem} ({n}).{ext}")
        });
        match std::fs::metadata(&candidate) {
            Ok(m) if m.is_file() && m.len() == len => return Ok(Copied::Skipped),
            Ok(_) => n += 1,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => break candidate,
            Err(e) => return Err(e),
        }
    };
    let tmp = out.with_extension(format!("{ext}.{TMP_EXT}"));
    let copied = std::fs::copy(src, &tmp).and_then(|_| std::fs::rename(&tmp, &out));
    if let Err(e) = copied {
        let _ = std::fs::remove_file(&tmp);
        return Err(e);
    }
    Ok(Copied::Saved)
}

/// 残りもすべて失敗するエラーなら、全体を中止する理由を返す(docs/56 §4.4)。
fn fatal_reason(error: &std::io::Error, dest: &Path) -> Option<String> {
    if error.kind() == std::io::ErrorKind::StorageFull {
        Some("保存先の空き容量が足りません".into())
    } else if !dest.is_dir() {
        Some(DEST_GONE.into())
    } else {
        None
    }
}

const DEST_GONE: &str = "保存先のフォルダが見つかりません";

/// 計画どおりにコピーする(ブロッキング)。`progress` は `(処理済み, 全体, プロジェクト名)`。
pub fn run(
    plan: Plan,
    cancel: &AtomicBool,
    mut progress: impl FnMut(usize, usize, Option<&str>),
) -> Report {
    let total = plan.total();
    let mut report = Report::default();
    let mut done = 0;
    for group in &plan.groups {
        // フォルダは、そのプロジェクトの最初の 1 枚の前に作る
        let mut prepared: Option<Result<(), String>> = None;
        for src in &group.files {
            if cancel.load(Ordering::SeqCst) {
                report.cancelled = true;
                return report;
            }
            // 保存先ごと作り直さないよう、毎回確認する
            if !plan.dest.is_dir() {
                report.error = Some(DEST_GONE.into());
                return report;
            }
            let ready = prepared.get_or_insert_with(|| {
                std::fs::create_dir_all(&group.dir)
                    .map_err(|e| format!("フォルダを作れません: {e}"))
            });
            match ready {
                Err(message) => report.fail(group, src, message.clone()),
                Ok(()) if !src.is_file() => {
                    report.fail(group, src, "元のファイルがありません".into());
                }
                Ok(()) => match copy_one(src, &group.dir) {
                    Ok(Copied::Saved) => report.saved += 1,
                    Ok(Copied::Skipped) => report.skipped += 1,
                    Err(e) => {
                        if let Some(reason) = fatal_reason(&e, &plan.dest) {
                            report.error = Some(reason);
                            return report;
                        }
                        report.fail(group, src, e.to_string());
                    }
                },
            }
            done += 1;
            progress(done, total, group.project_name.as_deref());
        }
    }
    report
}

struct Active {
    job_id: String,
    cancel: Arc<AtomicBool>,
}

/// 実行中の 1 件を持つ。解放は `Ticket` の破棄で行う。
#[derive(Clone, Default)]
pub struct Slot(Arc<Mutex<Option<Active>>>);

pub struct Ticket {
    slot: Slot,
    pub job_id: String,
    pub cancel: Arc<AtomicBool>,
}

impl Drop for Ticket {
    fn drop(&mut self) {
        if let Ok(mut g) = self.slot.0.lock()
            && g.as_ref().is_some_and(|a| a.job_id == self.job_id)
        {
            *g = None;
        }
    }
}

pub struct ProjectExportService {
    db: Db,
    paths: AppPaths,
    slot: Slot,
}

impl ProjectExportService {
    pub fn new(db: Db, paths: AppPaths) -> Arc<Self> {
        Arc::new(Self {
            db,
            paths,
            slot: Slot::default(),
        })
    }

    pub fn is_running(&self) -> bool {
        self.slot.0.lock().is_ok_and(|g| g.is_some())
    }

    /// 実行の権利を取る。実行中なら失敗する。
    pub fn acquire(&self) -> AppResult<Ticket> {
        let mut g = self
            .slot
            .0
            .lock()
            .map_err(|_| AppError::internal("export slot poisoned"))?;
        if g.is_some() {
            return Err(AppError::validation("projects", "ダウンロードを実行中です"));
        }
        let job_id = uuid::Uuid::now_v7().to_string();
        let cancel = Arc::new(AtomicBool::new(false));
        *g = Some(Active {
            job_id: job_id.clone(),
            cancel: cancel.clone(),
        });
        Ok(Ticket {
            slot: self.slot.clone(),
            job_id,
            cancel,
        })
    }

    /// `job_id` を中止する(`None` なら実行中のもの)。
    pub fn cancel(&self, job_id: Option<&str>) {
        if let Ok(g) = self.slot.0.lock()
            && let Some(a) = g.as_ref()
            && job_id.is_none_or(|id| id == a.job_id)
        {
            a.cancel.store(true, Ordering::SeqCst);
        }
    }

    /// 対象と保存先を確定する。保存先は設定に保存した値で、フロントからは受け取らない。
    pub async fn plan(
        &self,
        project_ids: Vec<String>,
        include_unassigned: bool,
    ) -> AppResult<Plan> {
        if project_ids.is_empty() && !include_unassigned {
            return Err(AppError::validation(
                "projects",
                "プロジェクトを選んでください",
            ));
        }
        let (current, dest, targets) = self
            .db
            .call(move |c| {
                let current = settings::load(c)?;
                let dest = settings::get_project_export_dir(c)?;

                let mut all: Vec<_> = project_repo::list(c)?.into_iter().map(|s| s.row).collect();
                // フォルダ名は、選び方や並べ替えで変わらないよう、全プロジェクトの作成順で決める
                all.sort_by(|a, b| (a.created_at, &a.id).cmp(&(b.created_at, &b.id)));
                let pairs: Vec<_> = all.iter().map(|p| (p.id.clone(), p.name.clone())).collect();
                let folders = folder_names(&pairs);

                let wanted: HashSet<&str> = project_ids.iter().map(String::as_str).collect();
                if let Some(missing) = wanted.iter().find(|id| !folders.contains_key(**id)) {
                    return Err(AppError::ProjectNotFound((*missing).to_owned()));
                }
                let mut targets = Vec::new();
                for (id, name) in &pairs {
                    if let (true, Some(folder)) = (wanted.contains(id.as_str()), folders.get(id)) {
                        let files = image_repo::file_paths_in_project(c, Some(id))?;
                        targets.push((Some(name.clone()), folder.clone(), files));
                    }
                }
                if include_unassigned {
                    let files = image_repo::file_paths_in_project(c, None)?;
                    targets.push((None, UNASSIGNED_FOLDER.to_owned(), files));
                }
                Ok((current, dest, targets))
            })
            .await?;

        let invalid = |m: &str| AppError::validation("outputDir", m);
        let dest = PathBuf::from(dest.ok_or_else(|| invalid("保存先を選んでください"))?);
        if !dest.is_absolute() || !dest.is_dir() {
            return Err(invalid(DEST_GONE));
        }
        let root = self.paths.resolve_images_dir(&current);
        let groups: Vec<Group> = targets
            .into_iter()
            .filter(|(_, _, files)| !files.is_empty())
            .map(|(project_name, folder, files)| Group {
                project_name,
                dir: dest.join(folder),
                files: files.iter().map(|f| join_rel(&root, f)).collect(),
            })
            .collect();
        if groups.is_empty() {
            return Err(AppError::validation("projects", "保存する画像がありません"));
        }
        // 管理領域の内側への保存は拒否する(自分自身へのコピーを防ぐ)
        if let (Ok(r), Ok(d)) = (std::fs::canonicalize(&root), std::fs::canonicalize(&dest))
            && (d.starts_with(&r) || groups.iter().any(|g| is_inside(&r, &d, &g.dir)))
        {
            return Err(invalid("ギャラリーの保存先の内側には保存できません"));
        }
        Ok(Plan { dest, groups })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::db::jobs::{ImageRow, insert_image};

    struct Harness {
        svc: Arc<ProjectExportService>,
        db: Db,
        root: PathBuf,
        out: PathBuf,
        dir: PathBuf,
    }
    impl Drop for Harness {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.dir);
        }
    }

    async fn harness() -> Harness {
        let dir =
            std::env::temp_dir().join(format!("gazooo-project-export-{}", uuid::Uuid::now_v7()));
        let out = dir.join("out");
        std::fs::create_dir_all(&out).unwrap();
        let db = Db::open_in_memory().unwrap();
        let svc = ProjectExportService::new(db.clone(), AppPaths::new(dir.clone()));
        let h = Harness {
            svc,
            db,
            root: dir.join("images"),
            out,
            dir,
        };
        set_dest(&h, &h.out.clone()).await;
        h.db.call(|c| crate::db::jobs::insert(c, "job", r#"{"prompt":"a"}"#, "a", "m", 0))
            .await
            .unwrap();
        h
    }

    async fn set_dest(h: &Harness, dest: &Path) {
        let dest = dest.to_string_lossy().into_owned();
        h.db.call(move |c| settings::set_project_export_dir(c, &dest))
            .await
            .unwrap();
    }

    async fn add_project(h: &Harness, id: &str, name: &str, created_at: i64) {
        let (id, name) = (id.to_owned(), name.to_owned());
        h.db.call(move |c| project_repo::insert(c, &id, &name, None, created_at))
            .await
            .unwrap();
    }

    async fn add_image(h: &Harness, id: &str, project: Option<&str>) {
        let rel = format!("2026/11/{id}.png");
        let abs = join_rel(&h.root, &rel);
        std::fs::create_dir_all(abs.parent().unwrap()).unwrap();
        std::fs::write(&abs, id.as_bytes()).unwrap();
        let (id, project) = (id.to_owned(), project.map(str::to_owned));
        h.db.call(move |c| {
            let moved = vec![id.clone()];
            insert_image(
                c,
                &ImageRow {
                    id,
                    job_id: "job".into(),
                    file_path: rel.clone(),
                    thumb_path: rel,
                    width: 1,
                    height: 1,
                    seed: 1,
                    file_size: 1,
                    is_favorite: false,
                    created_at: 1,
                    project_id: None,
                },
            )?;
            // 所属はジョブから写されるため、登録後に移す
            image_repo::move_to_project(c, &moved, project.as_deref())?;
            Ok(())
        })
        .await
        .unwrap();
    }

    fn go(plan: Plan) -> Report {
        run(plan, &AtomicBool::new(false), |_, _, _| {})
    }

    fn ids(ids: &[&str]) -> Vec<String> {
        ids.iter().map(|s| (*s).to_owned()).collect()
    }

    fn all_files(dir: &Path) -> Vec<String> {
        let mut out = Vec::new();
        for e in std::fs::read_dir(dir).unwrap().flatten() {
            if e.path().is_dir() {
                let name = e.file_name().to_string_lossy().into_owned();
                out.extend(
                    all_files(&e.path())
                        .into_iter()
                        .map(|f| format!("{name}/{f}")),
                );
            } else {
                out.push(e.file_name().to_string_lossy().into_owned());
            }
        }
        out.sort();
        out
    }

    #[test]
    fn folder_names_are_safe_on_both_platforms() {
        assert_eq!(sanitize_folder_name(r#"a<>:"/\|?*b"#), "a_________b");
        assert_eq!(sanitize_folder_name("tab\there"), "tab_here");
        assert_eq!(sanitize_folder_name("name. . "), "name");
        assert_eq!(sanitize_folder_name(".hidden"), "_hidden");
        assert_eq!(sanitize_folder_name(".."), "project");
        assert_eq!(sanitize_folder_name("con"), "_con");
        assert_eq!(sanitize_folder_name("LPT9.txt"), "_LPT9.txt");
        assert_eq!(sanitize_folder_name("COM10"), "COM10");
        assert_eq!(sanitize_folder_name("console"), "console");
        assert_eq!(sanitize_folder_name("キャラ A"), "キャラ A");
    }

    #[test]
    fn colliding_folder_names_get_numbers_in_creation_order() {
        let input: Vec<(String, String)> = [
            ("1", "a/b"),
            ("2", "a:b"),
            ("3", "Abc"),
            ("4", "abc"),
            ("5", "_未分類"),
            ("6", "a_b (2)"),
        ]
        .iter()
        .map(|(i, n)| ((*i).to_owned(), (*n).to_owned()))
        .collect();
        let names = folder_names(&input);
        assert_eq!(names["1"], "a_b");
        assert_eq!(names["2"], "a_b (2)");
        assert_eq!(names["3"], "Abc");
        assert_eq!(names["4"], "abc (2)");
        assert_eq!(names["5"], "_未分類 (2)");
        assert_eq!(names["6"], "a_b (2) (2)");
    }

    #[tokio::test]
    async fn saves_into_project_folders_and_only_new_images_on_rerun() {
        let h = harness().await;
        add_project(&h, "p1", "a/b", 1).await;
        add_project(&h, "p2", "a:b", 2).await;
        add_project(&h, "p3", "empty", 3).await;
        add_image(&h, "x", Some("p1")).await;
        add_image(&h, "y", Some("p2")).await;
        add_image(&h, "z", None).await;

        // 後から作った方だけを選んでも、フォルダ名は変わらない
        let r = go(h.svc.plan(ids(&["p2"]), false).await.unwrap());
        assert_eq!((r.saved, r.skipped, r.failed_count), (1, 0, 0));
        assert_eq!(all_files(&h.out), ["a_b (2)/y.png"]);

        let plan = h.svc.plan(ids(&["p1", "p2", "p3"]), true).await.unwrap();
        assert_eq!(plan.total(), 3);
        let r = go(plan);
        assert_eq!((r.saved, r.skipped, r.failed_count), (2, 1, 0));
        // 画像の無いプロジェクトはフォルダを作らず、一時ファイルも残らない
        assert_eq!(
            all_files(&h.out),
            ["_未分類/z.png", "a_b (2)/y.png", "a_b/x.png"]
        );
        assert!(!h.out.join("empty").exists());
    }

    #[tokio::test]
    async fn never_overwrites_a_file_with_a_different_size() {
        let h = harness().await;
        add_project(&h, "p1", "A", 1).await;
        add_image(&h, "x", Some("p1")).await;
        std::fs::create_dir_all(h.out.join("A")).unwrap();
        std::fs::write(h.out.join("A/x.png"), b"someone else").unwrap();

        let r = go(h.svc.plan(ids(&["p1"]), false).await.unwrap());
        assert_eq!(r.saved, 1);
        assert_eq!(
            std::fs::read(h.out.join("A/x.png")).unwrap(),
            b"someone else"
        );
        assert_eq!(std::fs::read(h.out.join("A/x (1).png")).unwrap(), b"x");
        // 連番で保存したものも、次の実行では保存済みになる
        let r = go(h.svc.plan(ids(&["p1"]), false).await.unwrap());
        assert_eq!((r.saved, r.skipped), (0, 1));
    }

    #[tokio::test]
    async fn continues_after_missing_source_and_blocked_folder() {
        let h = harness().await;
        add_project(&h, "p1", "blocked", 1).await;
        add_project(&h, "p2", "ok", 2).await;
        add_image(&h, "a", Some("p1")).await;
        add_image(&h, "b", Some("p2")).await;
        add_image(&h, "c", Some("p2")).await;
        std::fs::write(h.out.join("blocked"), b"file").unwrap();
        std::fs::remove_file(join_rel(&h.root, "2026/11/b.png")).unwrap();

        let mut seen = Vec::new();
        let r = run(
            h.svc.plan(ids(&["p1", "p2"]), false).await.unwrap(),
            &AtomicBool::new(false),
            |done, total, name| seen.push((done, total, name.map(str::to_owned))),
        );
        assert_eq!((r.saved, r.failed_count), (1, 2));
        assert!(r.error.is_none());
        assert_eq!(r.failed[0].project_name.as_deref(), Some("blocked"));
        assert_eq!(r.failed[1].file_name, "b.png");
        assert_eq!(seen.last(), Some(&(3, 3, Some("ok".to_owned()))));
    }

    #[tokio::test]
    async fn cancel_stops_before_the_next_file_and_lost_destination_aborts() {
        let h = harness().await;
        add_image(&h, "a", None).await;
        add_image(&h, "b", None).await;

        let cancel = AtomicBool::new(false);
        let r = run(
            h.svc.plan(vec![], true).await.unwrap(),
            &cancel,
            |_, _, _| cancel.store(true, Ordering::SeqCst),
        );
        assert!(r.cancelled);
        assert_eq!(r.saved, 1);
        assert_eq!(all_files(&h.out), ["_未分類/a.png"]);

        let plan = h.svc.plan(vec![], true).await.unwrap();
        std::fs::remove_dir_all(&h.out).unwrap();
        let r = go(plan);
        assert_eq!(r.error.as_deref(), Some(DEST_GONE));
        assert_eq!(r.saved, 0);
        assert!(!h.out.exists(), "保存先を作り直さない");
    }

    #[tokio::test]
    async fn saves_more_than_the_bulk_selection_limit() {
        let h = harness().await;
        let count = crate::services::images::MAX_EXPORT_IDS + 1;
        for i in 0..count {
            add_image(&h, &format!("i{i:05}"), None).await;
        }
        let r = go(h.svc.plan(vec![], true).await.unwrap());
        assert_eq!(r.saved, count);
    }

    #[tokio::test]
    async fn rejects_invalid_targets_and_destinations() {
        let h = harness().await;
        add_project(&h, "p1", "images", 1).await;
        add_project(&h, "p2", "empty", 2).await;
        add_image(&h, "x", Some("p1")).await;
        let code = |r: AppResult<Plan>| r.unwrap_err().code();

        assert_eq!(code(h.svc.plan(vec![], false).await), "VALIDATION");
        assert_eq!(code(h.svc.plan(ids(&["p2"]), false).await), "VALIDATION");
        assert_eq!(
            code(h.svc.plan(ids(&["ghost"]), false).await),
            "PROJECT_NOT_FOUND"
        );
        // 管理領域の内側
        set_dest(&h, &h.root.join("2026")).await;
        assert_eq!(code(h.svc.plan(ids(&["p1"]), false).await), "VALIDATION");
        // 管理領域の親を選び、プロジェクトのフォルダ名が管理領域と一致する
        set_dest(&h, &h.dir.clone()).await;
        assert_eq!(code(h.svc.plan(ids(&["p1"]), false).await), "VALIDATION");
        set_dest(&h, &h.dir.join("missing")).await;
        assert_eq!(code(h.svc.plan(ids(&["p1"]), false).await), "VALIDATION");
    }

    #[test]
    fn only_one_export_can_run_at_a_time() {
        let svc = ProjectExportService::new(
            Db::open_in_memory().unwrap(),
            AppPaths::new(std::env::temp_dir()),
        );
        let ticket = svc.acquire().unwrap();
        assert!(svc.is_running());
        assert!(svc.acquire().is_err());
        svc.cancel(Some("other"));
        assert!(!ticket.cancel.load(Ordering::SeqCst));
        svc.cancel(None);
        assert!(ticket.cancel.load(Ordering::SeqCst));
        drop(ticket);
        assert!(!svc.is_running());
    }
}
