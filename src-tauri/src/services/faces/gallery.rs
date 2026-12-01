//! ギャラリーの画像(未分類と、指定したプロジェクト)を、顔のグループでプロジェクトに整理する
//! (docs/53 §15・§18)。
//!
//! **画像ファイルは読むだけ。** DB に書くのは、新しい `projects` の行と、
//! 対象の画像の `images.project_id` だけ(§15.6)。

use std::collections::{BTreeMap, HashMap, HashSet};

use rusqlite::{Connection, params};
use serde::{Deserialize, Serialize};

use super::analyze::FaceRecord;
use super::review::Grouping;
use crate::db::projects as projects_repo;
use crate::error::{AppError, AppResult};
use crate::services::projects::check_name;

/// 上限を超える場合に、どちら側を解析するか(§15.2)。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Order {
    Newest,
    Oldest,
}

/// ギャラリーの画像と、その所属(`None` = 未分類)。解析した時点の所属が「元の場所」になる。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GalleryImage {
    pub id: String,
    pub project_id: Option<String>,
}

/// 解析の対象になる画像と、そのファイルの相対パス。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TargetImage {
    pub image: GalleryImage,
    pub file_path: String,
}

/// 解析の対象に選んだ場所を確かめて、重複を除いて返す(未分類が先頭。§18.1)。
pub fn check_sources(
    conn: &Connection,
    unassigned: bool,
    project_ids: &[String],
) -> AppResult<Vec<Option<String>>> {
    let mut sources: Vec<Option<String>> = Vec::new();
    if unassigned {
        sources.push(None);
    }
    for id in project_ids {
        if !projects_repo::exists(conn, id)? {
            return Err(AppError::ProjectNotFound(id.clone()));
        }
        let source = Some(id.clone());
        if !sources.contains(&source) {
            sources.push(source);
        }
    }
    if sources.is_empty() {
        return Err(AppError::validation(
            "sources",
            "解析する範囲を選んでください",
        ));
    }
    Ok(sources)
}

/// 選んだ場所の画像を最大 `limit` 件と、選んだ場所の画像の総数を返す。
/// 上限と順序は、選んだ場所の合計に適用する。
pub fn list_targets(
    conn: &Connection,
    sources: &[Option<String>],
    order: Order,
    limit: usize,
) -> AppResult<(Vec<TargetImage>, usize)> {
    const FILTER: &str =
        "((?1 AND project_id IS NULL) OR project_id IN (SELECT value FROM json_each(?2)))";
    let unassigned = sources.contains(&None);
    let ids: Vec<&str> = sources.iter().flatten().map(String::as_str).collect();
    let ids = serde_json::to_string(&ids).map_err(|e| AppError::internal(e.to_string()))?;
    let total: i64 = conn.query_row(
        &format!("SELECT COUNT(*) FROM images WHERE {FILTER}"),
        params![unassigned, ids],
        |r| r.get(0),
    )?;
    let direction = match order {
        Order::Newest => "DESC",
        Order::Oldest => "ASC",
    };
    let mut statement = conn.prepare(&format!(
        "SELECT id, file_path, project_id FROM images WHERE {FILTER}
          ORDER BY created_at {direction}, id {direction} LIMIT ?3"
    ))?;
    let rows = statement
        .query_map(params![unassigned, ids, limit as i64], |r| {
            Ok(TargetImage {
                image: GalleryImage {
                    id: r.get(0)?,
                    project_id: r.get(2)?,
                },
                file_path: r.get(1)?,
            })
        })?
        .collect::<Result<Vec<_>, _>>()?;
    Ok((rows, total as usize))
}

/// グループの振り分け先。
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum Target {
    New {
        name: String,
    },
    Existing {
        #[serde(rename = "projectId")]
        project_id: String,
    },
    None,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct GroupPlan {
    pub number: u32,
    pub target: Target,
}

/// 振り分け先と、そこへ移す画像(解析結果の画像番号)。
#[derive(Debug, Clone, PartialEq)]
pub struct Destination {
    pub target: Target,
    pub images: Vec<u32>,
}

fn area(b: &[f32; 4]) -> f32 {
    (b[2] - b[0]).max(0.0) * (b[3] - b[1]).max(0.0)
}

/// 画像ごとの行き先を決める(§15.4)。複数の人が写る画像は、振り分けるグループの顔のうち、
/// 最も大きい顔のグループへ。指定のないグループは「振り分けない」。
///
/// 返す順は、グループの番号順。移す画像がないグループは含めない。
pub fn destinations(
    grouping: &Grouping,
    faces: &[FaceRecord],
    plan: &[GroupPlan],
) -> AppResult<Vec<Destination>> {
    let invalid = |message: String| AppError::validation("plan", message);
    let mut targets: BTreeMap<u32, Target> = BTreeMap::new();
    for entry in plan {
        if !grouping.groups.iter().any(|g| g.number == entry.number) {
            return Err(invalid("グループが見つかりません".into()));
        }
        let target = match &entry.target {
            Target::None => continue,
            Target::New { name } => Target::New {
                name: check_name(name)?,
            },
            other => other.clone(),
        };
        if targets.insert(entry.number, target).is_some() {
            return Err(invalid("同じグループが 2 回指定されています".into()));
        }
    }

    // 画像ごとに、(顔の大きさ, グループ番号) が最大のもの。同じ大きさなら番号の小さいグループ
    let mut best: BTreeMap<u32, (f32, u32)> = BTreeMap::new();
    for group in &grouping.groups {
        if !targets.contains_key(&group.number) {
            continue;
        }
        for face in group.face_ids.iter().filter_map(|&i| faces.get(i as usize)) {
            let size = area(&face.bbox);
            let entry = best.entry(face.image_id).or_insert((size, group.number));
            if size > entry.0 || (size == entry.0 && group.number < entry.1) {
                *entry = (size, group.number);
            }
        }
    }
    let mut images: HashMap<u32, Vec<u32>> = HashMap::new();
    for (image, (_, number)) in best {
        images.entry(number).or_default().push(image);
    }

    let mut new_names = HashSet::new();
    targets
        .into_iter()
        .filter_map(|(number, target)| images.remove(&number).map(|images| (target, images)))
        .map(|(target, images)| {
            if let Target::New { name } = &target
                && !new_names.insert(name.clone())
            {
                return Err(AppError::validation(
                    "name",
                    format!("新しいプロジェクトの名前「{name}」が重なっています"),
                ));
            }
            Ok(Destination { target, images })
        })
        .collect()
}

fn name_taken(name: &str) -> AppError {
    AppError::validation(
        "name",
        format!("「{name}」という名前のプロジェクトがすでにあります"),
    )
}

/// 振り分け先が、今の DB で使えるか(新しい名前の重複、既存プロジェクトの有無)。
pub fn check_targets(conn: &Connection, targets: &[Target]) -> AppResult<()> {
    for target in targets {
        match target {
            Target::New { name } => {
                if projects_repo::find_by_name(conn, name)?.is_some() {
                    return Err(name_taken(name));
                }
            }
            Target::Existing { project_id } => {
                if !projects_repo::exists(conn, project_id)? {
                    return Err(AppError::ProjectNotFound(project_id.clone()));
                }
            }
            Target::None => {}
        }
    }
    Ok(())
}

/// 実行した内容(取り消しに使う)。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Applied {
    /// `(プロジェクト id, そこへ移した画像)`。画像の所属は、移す前の元の場所。
    pub moved: Vec<(String, Vec<GalleryImage>)>,
    pub created: Vec<String>,
    /// 画像を移した、既存のプロジェクトの数。
    pub existing: usize,
    /// 解析の後に削除されたか、別のプロジェクトへ移されていて、変えなかった画像の数。
    pub unchanged: usize,
}

impl Applied {
    pub fn moved_count(&self) -> usize {
        self.moved.iter().map(|(_, ids)| ids.len()).sum()
    }
}

/// 1 つのトランザクションで、プロジェクトを作って画像を移す(§15.5)。失敗したら何も変えない。
///
/// `plan` は `(振り分け先, 画像)`。実行の時点で元の場所にある画像だけを移し、
/// 移す画像がなくなった新しいプロジェクトは作らない。
pub fn apply(
    conn: &mut Connection,
    plan: &[(Target, Vec<GalleryImage>)],
    now: i64,
) -> AppResult<Applied> {
    let tx = conn.transaction()?;
    let mut applied = Applied::default();
    let mut existing = HashSet::new();
    {
        // `IS` で比べて、未分類(NULL)も同じように扱う
        let mut is_at_source =
            tx.prepare("SELECT 1 FROM images WHERE id = ?1 AND project_id IS ?2")?;
        let mut assign =
            tx.prepare("UPDATE images SET project_id = ?2 WHERE id = ?1 AND project_id IS ?3")?;
        for (target, images) in plan {
            let mut movable = Vec::new();
            for image in images {
                if is_at_source.exists(params![image.id, image.project_id])? {
                    movable.push(image);
                } else {
                    applied.unchanged += 1;
                }
            }
            if movable.is_empty() {
                continue;
            }
            check_targets(&tx, std::slice::from_ref(target))?;
            let project_id = match target {
                Target::New { name } => {
                    let id = uuid::Uuid::now_v7().to_string();
                    projects_repo::insert(&tx, &id, name, None, now)?;
                    applied.created.push(id.clone());
                    id
                }
                Target::Existing { project_id } => {
                    // この実行で作ったプロジェクトは、既存として数えない
                    existing.insert(project_id.clone());
                    project_id.clone()
                }
                Target::None => continue,
            };
            let mut moved = Vec::with_capacity(movable.len());
            for image in movable {
                if assign.execute(params![image.id, project_id, image.project_id])? > 0 {
                    moved.push(image.clone());
                }
            }
            applied.moved.push((project_id, moved));
        }
    }
    applied.existing = existing.len();
    tx.commit()?;
    Ok(applied)
}

#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct UndoOutcome {
    /// 元の場所(元のプロジェクトが無ければ未分類)へ戻した画像の数。
    pub restored: usize,
    /// `restored` のうち、元のプロジェクトが削除されていて、未分類へ戻した画像の数。
    pub orphaned: usize,
    pub deleted_projects: usize,
    /// この実行で作ったが、使われているので残したプロジェクトの数。
    pub kept_projects: usize,
}

/// 取り消し。移した先にまだある画像をそれぞれの元の場所へ戻し、この実行で作ったプロジェクトは、
/// 画像もジョブも生成設定も無ければ削除する。戻した画像(所属は戻した先)も返す。
pub fn undo(
    conn: &mut Connection,
    applied: &Applied,
) -> AppResult<(UndoOutcome, Vec<GalleryImage>)> {
    let tx = conn.transaction()?;
    let mut outcome = UndoOutcome::default();
    let mut restored = Vec::new();
    {
        let mut back =
            tx.prepare("UPDATE images SET project_id = ?3 WHERE id = ?1 AND project_id = ?2")?;
        for (project_id, images) in &applied.moved {
            for image in images {
                // 元のプロジェクトが削除されていれば、未分類へ戻す
                let (to, orphaned) = match &image.project_id {
                    Some(source) if !projects_repo::exists(&tx, source)? => (None, true),
                    source => (source.clone(), false),
                };
                if back.execute(params![image.id, project_id, to])? > 0 {
                    outcome.orphaned += usize::from(orphaned);
                    restored.push(GalleryImage {
                        id: image.id.clone(),
                        project_id: to,
                    });
                }
            }
        }
        for project_id in &applied.created {
            // ユーザーが先に削除していれば、何もしない
            let Some(project) = projects_repo::get(&tx, project_id)? else {
                continue;
            };
            let used: i64 = tx.query_row(
                "SELECT (SELECT COUNT(*) FROM images WHERE project_id = ?1)
                      + (SELECT COUNT(*) FROM jobs WHERE project_id = ?1)",
                [project_id],
                |r| r.get(0),
            )?;
            if used == 0 && project.last_params_json.is_none() {
                tx.execute("DELETE FROM projects WHERE id = ?1", [project_id])?;
                outcome.deleted_projects += 1;
            } else {
                outcome.kept_projects += 1;
            }
        }
    }
    tx.commit()?;
    outcome.restored = restored.len();
    Ok((outcome, restored))
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::services::faces::review::Group;

    fn face(image_id: u32, size: f32) -> FaceRecord {
        FaceRecord {
            image_id,
            bbox: [0.0, 0.0, size, size],
            thumbnail: Vec::new(),
        }
    }

    fn grouping(groups: &[&[u32]]) -> Grouping {
        Grouping {
            groups: groups
                .iter()
                .zip(1..)
                .map(|(faces, number)| Group {
                    number,
                    name: None,
                    face_ids: faces.to_vec(),
                })
                .collect(),
            unclassified: Vec::new(),
            edited: false,
        }
    }

    fn new(name: &str) -> Target {
        Target::New { name: name.into() }
    }

    fn existing(id: &str) -> Target {
        Target::Existing {
            project_id: id.into(),
        }
    }

    fn plan(targets: &[(u32, Target)]) -> Vec<GroupPlan> {
        targets
            .iter()
            .map(|(number, target)| GroupPlan {
                number: *number,
                target: target.clone(),
            })
            .collect()
    }

    #[test]
    fn an_image_goes_to_the_largest_face_among_assigned_groups() {
        // 画像 0: グループ 1 の小さい顔と、グループ 2 の大きい顔
        let faces = [face(0, 10.0), face(0, 90.0), face(1, 50.0), face(2, 50.0)];
        let groups = grouping(&[&[0, 2], &[1, 3]]);
        let both = destinations(&groups, &faces, &plan(&[(1, new("a")), (2, new("b"))])).unwrap();
        assert_eq!(both[0].images, [1]);
        assert_eq!(both[1].images, [0, 2]);
        // 大きい顔のグループを振り分けないなら、小さい顔のグループへ
        let first =
            destinations(&groups, &faces, &plan(&[(1, new("a")), (2, Target::None)])).unwrap();
        assert_eq!(
            first,
            [Destination {
                target: new("a"),
                images: vec![0, 1]
            }]
        );
    }

    #[test]
    fn groups_without_images_are_dropped_and_names_checked() {
        let faces = [face(0, 10.0), face(0, 90.0)];
        let groups = grouping(&[&[0], &[1]]);
        // 画像 0 はグループ 2 へ行くので、グループ 1 には移す画像がない
        let d = destinations(&groups, &faces, &plan(&[(1, new("a")), (2, new("a"))])).unwrap();
        assert_eq!(d.len(), 1);
        let faces = [face(0, 10.0), face(1, 10.0)];
        for bad in [
            plan(&[(1, new("a")), (2, new(" a "))]),
            plan(&[(1, new(""))]),
            plan(&[(9, new("x"))]),
            plan(&[(1, new("x")), (1, new("y"))]),
        ] {
            assert!(destinations(&groups, &faces, &bad).is_err(), "{bad:?}");
        }
        // 同じ既存プロジェクトは、複数のグループで選べる
        let same = plan(&[(1, existing("p")), (2, existing("p"))]);
        assert_eq!(destinations(&groups, &faces, &same).unwrap().len(), 2);
    }

    #[test]
    fn plan_is_parsed_from_the_ipc_shape() {
        let parsed: Vec<GroupPlan> = serde_json::from_str(
            r#"[{"number":1,"target":{"kind":"new","name":"a"}},
                {"number":2,"target":{"kind":"existing","projectId":"p"}},
                {"number":3,"target":{"kind":"none"}}]"#,
        )
        .unwrap();
        assert_eq!(
            parsed,
            plan(&[(1, new("a")), (2, existing("p")), (3, Target::None)])
        );
    }

    // ------------------------------------------------------------ DB

    /// 未分類の i1・i2・i3 と、既存プロジェクト `old`(画像 o1 と生成設定つき)。
    pub fn database() -> crate::db::Db {
        crate::db::Db::open_in_memory().unwrap()
    }

    pub fn seed(c: &Connection) {
        c.execute_batch(
            "INSERT INTO projects (id, name, color, sort_order, last_params_json, created_at, updated_at)
             VALUES ('old', 'Old', 'red', 0, '{\"k\":1}', 1, 1);",
        )
        .unwrap();
        for (i, (id, project)) in [
            ("i1", None),
            ("i2", None),
            ("i3", None),
            ("o1", Some("old")),
        ]
        .into_iter()
        .enumerate()
        {
            let job = format!("job-{id}");
            crate::db::jobs::insert(c, &job, "{}", "p", "m", 0).unwrap();
            c.execute(
                "INSERT INTO images (id, job_id, file_path, thumb_path, width, height, seed, file_size,
                                     is_favorite, created_at, project_id)
                 VALUES (?1, ?2, ?3, ?3, 1, 1, 0, 7, 1, ?4, ?5)",
                params![id, job, format!("a/{id}.png"), i as i64, project],
            )
            .unwrap();
        }
    }

    /// テーブルの全行を文字列にする(変わっていないことの確認用)。
    fn dump(c: &Connection, sql: &str) -> Vec<String> {
        let mut statement = c.prepare(sql).unwrap();
        let columns = statement.column_count();
        statement
            .query_map([], |r| {
                Ok((0..columns)
                    .map(|i| format!("{:?}", r.get_ref(i).unwrap()))
                    .collect::<Vec<_>>()
                    .join("|"))
            })
            .unwrap()
            .collect::<Result<_, _>>()
            .unwrap()
    }

    /// 対象外であるべきもの全て(`images.project_id` 以外の列と、ジョブ)。
    fn untouched(c: &Connection) -> Vec<Vec<String>> {
        vec![
            dump(
                c,
                "SELECT id, job_id, file_path, thumb_path, width, height, seed, file_size, is_favorite,
                        created_at
                   FROM images ORDER BY id",
            ),
            dump(c, "SELECT * FROM jobs ORDER BY id"),
            dump(c, "SELECT * FROM projects WHERE id = 'old'"),
            dump(c, "SELECT * FROM images WHERE id = 'o1'"),
            dump(c, "SELECT * FROM settings ORDER BY 1"),
            dump(c, "SELECT * FROM presets ORDER BY 1"),
        ]
    }

    fn project_of(c: &Connection, image: &str) -> Option<String> {
        c.query_row(
            "SELECT project_id FROM images WHERE id = ?1",
            [image],
            |r| r.get(0),
        )
        .unwrap()
    }

    /// 未分類の画像。
    fn ids(list: &[&str]) -> Vec<GalleryImage> {
        at(None, list)
    }

    /// 元の場所が `source` の画像。
    fn at(source: Option<&str>, list: &[&str]) -> Vec<GalleryImage> {
        list.iter()
            .map(|id| GalleryImage {
                id: id.to_string(),
                project_id: source.map(str::to_string),
            })
            .collect()
    }

    fn sources(list: &[Option<&str>]) -> Vec<Option<String>> {
        list.iter().map(|s| s.map(str::to_string)).collect()
    }

    /// `seed` に加えて、プロジェクト `src`(s1・s2)を作る。
    fn seed_source(c: &Connection) {
        seed(c);
        projects_repo::insert(c, "src", "Src", None, 1).unwrap();
        for (id, created) in [("s1", 10), ("s2", 11)] {
            let job = format!("job-{id}");
            crate::db::jobs::insert(c, &job, "{}", "p", "m", 0).unwrap();
            c.execute(
                "INSERT INTO images (id, job_id, file_path, thumb_path, width, height, seed, file_size,
                                     is_favorite, created_at, project_id)
                 VALUES (?1, ?2, ?3, ?3, 1, 1, 0, 7, 0, ?4, 'src')",
                params![id, job, format!("a/{id}.png"), created],
            )
            .unwrap();
        }
    }

    fn listed(rows: &[TargetImage]) -> Vec<&str> {
        rows.iter().map(|r| r.image.id.as_str()).collect()
    }

    fn project_count(c: &Connection) -> i64 {
        c.query_row("SELECT COUNT(*) FROM projects", [], |r| r.get(0))
            .unwrap()
    }

    #[tokio::test]
    async fn lists_only_the_selected_places_in_the_requested_order() {
        database()
            .call(|c| {
                seed_source(c);
                let unassigned = sources(&[None]);
                let (newest, total) = list_targets(c, &unassigned, Order::Newest, 2)?;
                assert_eq!(total, 3);
                assert_eq!(listed(&newest), ["i3", "i2"]);
                let (oldest, _) = list_targets(c, &unassigned, Order::Oldest, 10)?;
                assert_eq!(listed(&oldest), ["i1", "i2", "i3"]);

                let (one, total) = list_targets(c, &sources(&[Some("src")]), Order::Oldest, 10)?;
                assert_eq!((listed(&one), total), (vec!["s1", "s2"], 2));
                assert!(
                    one.iter()
                        .all(|r| r.image.project_id.as_deref() == Some("src"))
                );

                let two = sources(&[Some("src"), Some("old")]);
                let (rows, _) = list_targets(c, &two, Order::Oldest, 10)?;
                assert_eq!(listed(&rows), ["o1", "s1", "s2"]);

                // 上限と順序は、選んだ場所の合計に適用する
                let mixed = sources(&[None, Some("src")]);
                let (rows, total) = list_targets(c, &mixed, Order::Newest, 3)?;
                assert_eq!((listed(&rows), total), (vec!["s2", "s1", "i3"], 5));
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn sources_are_checked_and_deduplicated() {
        database()
            .call(|c| {
                seed(c);
                let twice = ["old".to_string(), "old".to_string()];
                assert_eq!(
                    check_sources(c, true, &twice)?,
                    sources(&[None, Some("old")])
                );
                assert!(check_sources(c, false, &[]).is_err());
                assert!(check_sources(c, true, &["no-such".to_string()]).is_err());
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn images_return_to_their_own_places() {
        database()
            .call(|c| {
                seed_source(c);
                let before = untouched(c);
                let mut images = ids(&["i1"]);
                images.extend(at(Some("src"), &["s1", "s2"]));
                let applied = apply(
                    c,
                    &[
                        (new("A"), images),
                        // 元の場所が違う(解析の後に移された)画像は変えない
                        (new("B"), at(Some("src"), &["i2"])),
                    ],
                    100,
                )?;
                assert_eq!((applied.moved_count(), applied.unchanged), (3, 1));
                assert_eq!(project_of(c, "i2"), None);
                assert!(
                    projects_repo::exists(c, "src")?,
                    "空になった元のプロジェクトは残す"
                );

                let (outcome, restored) = undo(c, &applied)?;
                assert_eq!(
                    (outcome.restored, outcome.orphaned, outcome.deleted_projects),
                    (3, 0, 1)
                );
                assert_eq!(restored.len(), 3);
                assert_eq!(project_of(c, "i1"), None);
                assert_eq!(project_of(c, "s1").as_deref(), Some("src"));
                assert_eq!(project_of(c, "s2").as_deref(), Some("src"));
                assert_eq!(untouched(c), before);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn undo_returns_to_unassigned_when_the_source_is_gone() {
        database()
            .call(|c| {
                seed_source(c);
                let applied = apply(c, &[(existing("old"), at(Some("src"), &["s1"]))], 100)?;
                c.execute("DELETE FROM projects WHERE id = 'src'", [])?;
                let (outcome, restored) = undo(c, &applied)?;
                assert_eq!((outcome.restored, outcome.orphaned), (1, 1));
                assert_eq!(restored, ids(&["s1"]));
                assert_eq!(project_of(c, "s1"), None);
                assert_eq!(project_of(c, "o1").as_deref(), Some("old"));
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn changes_only_the_project_of_target_images() {
        database()
            .call(|c| {
                seed(c);
                let before = untouched(c);
                let applied = apply(
                    c,
                    &[
                        (new("A"), ids(&["i1"])),
                        // 解析の後に消えた画像と、別のプロジェクトにある画像は変えない
                        (existing("old"), ids(&["i2", "gone", "o1"])),
                        (new("empty"), ids(&["gone"])),
                    ],
                    100,
                )?;
                assert_eq!(applied.moved_count(), 2);
                assert_eq!(applied.unchanged, 3);
                assert_eq!(applied.created.len(), 1);
                assert_eq!(applied.existing, 1);
                assert_eq!(project_of(c, "i1").as_ref(), applied.created.first());
                assert_eq!(project_of(c, "i2").as_deref(), Some("old"));
                assert_eq!(project_of(c, "i3"), None);
                assert_eq!(project_count(c), 2, "移す画像がないプロジェクトは作らない");
                assert_eq!(untouched(c), before);

                let (outcome, restored) = undo(c, &applied)?;
                assert_eq!(
                    outcome,
                    UndoOutcome {
                        restored: 2,
                        orphaned: 0,
                        deleted_projects: 1,
                        kept_projects: 0
                    }
                );
                assert_eq!(restored, ids(&["i1", "i2"]));
                assert_eq!(project_of(c, "i1"), None);
                assert_eq!(
                    project_of(c, "o1").as_deref(),
                    Some("old"),
                    "元からの画像は戻さない"
                );
                assert_eq!(project_count(c), 1);
                assert_eq!(untouched(c), before);
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn a_failure_changes_nothing() {
        database()
            .call(|c| {
                seed(c);
                for bad in [new("Old"), existing("no-such")] {
                    let result = apply(c, &[(new("A"), ids(&["i1"])), (bad, ids(&["i2"]))], 100);
                    assert!(result.is_err());
                    assert_eq!(project_of(c, "i1"), None);
                    assert_eq!(project_count(c), 1);
                }
                Ok(())
            })
            .await
            .unwrap();
    }

    #[tokio::test]
    async fn undo_keeps_what_the_user_changed_afterwards() {
        database()
            .call(|c| {
                seed(c);
                let applied = apply(
                    c,
                    &[(new("A"), ids(&["i1", "i2"])), (new("B"), ids(&["i3"]))],
                    100,
                )?;
                let (a, b) = (applied.created[0].clone(), applied.created[1].clone());
                // i2 は手で別のプロジェクトへ移した。B は生成に使った
                c.execute("UPDATE images SET project_id = 'old' WHERE id = 'i2'", [])?;
                c.execute(
                    "UPDATE projects SET last_params_json = '{}' WHERE id = ?1",
                    [&b],
                )?;
                let (outcome, _) = undo(c, &applied)?;
                assert_eq!(
                    outcome,
                    UndoOutcome {
                        restored: 2,
                        orphaned: 0,
                        deleted_projects: 1,
                        kept_projects: 1
                    }
                );
                assert_eq!(project_of(c, "i2").as_deref(), Some("old"));
                assert!(!projects_repo::exists(c, &a)?);
                assert!(projects_repo::exists(c, &b)?);
                Ok(())
            })
            .await
            .unwrap();
    }
}
