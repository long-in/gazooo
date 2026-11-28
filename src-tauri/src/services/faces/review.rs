//! 確認画面で修正できるグループ分け(docs/53 §3・§5・§8)。特徴量には依存しない。

use serde::{Deserialize, Serialize};

use super::cluster::{self, Merge};
use crate::error::{AppError, AppResult};

/// グループ名の長さの上限(プロジェクト名と同じ。40 §5.4)。
const MAX_NAME_CHARS: usize = 60;
/// 書き出しで使うフォルダ名(§6.1)。
const RESERVED_NAMES: [&str; 2] = ["_未分類", "_顔なし"];

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    /// 分けた直後の、枚数の多い順の番号(1 から)。修正しても変わらない。
    pub number: u32,
    /// 手で付けた名前。無ければ、画面が番号から `人物01` のように作る。
    pub name: Option<String>,
    pub face_ids: Vec<u32>,
}

/// 顔の移し先。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase")]
pub enum MoveTarget {
    Group { number: u32 },
    Unclassified,
}

#[derive(Debug, Clone, PartialEq, Default)]
pub struct Grouping {
    pub groups: Vec<Group>,
    pub unclassified: Vec<u32>,
    /// 手で修正したか(分け直すと消えるため、画面が確認する)。
    pub edited: bool,
}

fn invalid(field: &str, message: &str) -> AppError {
    AppError::validation(field, message)
}

impl Grouping {
    /// しきい値で分ける。2 個以上をグループに、1 個だけの顔は未分類にする(§5)。
    pub fn automatic(faces: usize, merges: &[Merge], strictness: f32) -> Self {
        let (groups, singles): (Vec<_>, Vec<_>) = cluster::cut(faces, merges, strictness)
            .into_iter()
            .partition(|g| g.len() >= 2);
        Self {
            groups: groups
                .into_iter()
                .zip(1..)
                .map(|(face_ids, number)| Group {
                    number,
                    name: None,
                    face_ids,
                })
                .collect(),
            unclassified: singles.into_iter().flatten().collect(),
            edited: false,
        }
    }

    fn position(&self, number: u32) -> AppResult<usize> {
        self.groups
            .iter()
            .position(|g| g.number == number)
            .ok_or_else(|| invalid("group", "グループが見つかりません"))
    }

    /// 名前を付ける。空にすると、番号の名前に戻る。
    pub fn rename(&mut self, number: u32, name: &str) -> AppResult<()> {
        let target = self.position(number)?;
        let name = name.trim();
        let name = if name.is_empty() {
            None
        } else {
            if name.chars().count() > MAX_NAME_CHARS || name.chars().any(char::is_control) {
                return Err(invalid("name", "名前は 1〜60 文字で入力してください"));
            }
            if RESERVED_NAMES.contains(&name) {
                return Err(invalid("name", "この名前は使えません"));
            }
            // Windows のフォルダ名は大文字と小文字を区別しない
            let lower = name.to_lowercase();
            if self.groups.iter().enumerate().any(|(i, g)| {
                i != target && g.name.as_deref().is_some_and(|n| n.to_lowercase() == lower)
            }) {
                return Err(invalid("name", "同じ名前のグループがあります"));
            }
            Some(name.to_string())
        };
        if self.groups[target].name != name {
            self.groups[target].name = name;
            self.edited = true;
        }
        Ok(())
    }

    /// 複数のグループを 1 つにする。番号が最も小さいグループにまとめ、
    /// 名前は、付いているもののうち番号が最も小さいものを引き継ぐ。
    pub fn merge(&mut self, numbers: &[u32]) -> AppResult<()> {
        let mut numbers = numbers.to_vec();
        numbers.sort_unstable();
        numbers.dedup();
        if numbers.len() < 2 {
            return Err(invalid(
                "group",
                "統合するグループを 2 つ以上選んでください",
            ));
        }
        for &n in &numbers {
            self.position(n)?;
        }
        let mut face_ids = Vec::new();
        let mut name = None;
        for &n in &numbers {
            let index = self.position(n)?;
            let group = &mut self.groups[index];
            face_ids.append(&mut group.face_ids);
            name = name.or_else(|| group.name.take());
        }
        face_ids.sort_unstable();
        let first = self.position(numbers[0])?;
        self.groups[first].face_ids = face_ids;
        self.groups[first].name = name;
        self.groups.retain(|g| !g.face_ids.is_empty());
        self.edited = true;
        Ok(())
    }

    /// 顔を、別のグループか未分類へ移す。空になったグループは消える。
    /// 手で移す場合は、同じ画像の顔が同じグループになってもよい。
    pub fn move_faces(&mut self, face_ids: &[u32], target: MoveTarget) -> AppResult<()> {
        let mut ids = face_ids.to_vec();
        ids.sort_unstable();
        ids.dedup();
        if ids.is_empty() {
            return Err(invalid("faceIds", "移す顔を選んでください"));
        }
        if let MoveTarget::Group { number } = target {
            self.position(number)?;
        }
        let known = |id: &u32| {
            self.unclassified.contains(id) || self.groups.iter().any(|g| g.face_ids.contains(id))
        };
        if !ids.iter().all(known) {
            return Err(invalid("faceIds", "顔が見つかりません"));
        }
        let moving = |id: &u32| ids.binary_search(id).is_ok();
        self.unclassified.retain(|id| !moving(id));
        for group in &mut self.groups {
            group.face_ids.retain(|id| !moving(id));
        }
        let destination = match target {
            MoveTarget::Group { number } => {
                let index = self.position(number)?;
                &mut self.groups[index].face_ids
            }
            MoveTarget::Unclassified => &mut self.unclassified,
        };
        destination.extend_from_slice(&ids);
        destination.sort_unstable();
        self.groups.retain(|g| !g.face_ids.is_empty());
        self.edited = true;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 顔 0〜2、3〜4 の 2 グループと、未分類の 5。
    fn grouping() -> Grouping {
        let merge = |a, b| Merge {
            a,
            b,
            similarity: 0.9,
        };
        Grouping::automatic(6, &[merge(0, 1), merge(0, 2), merge(3, 4)], 0.4)
    }

    fn faces(g: &Grouping) -> Vec<(u32, Vec<u32>)> {
        g.groups
            .iter()
            .map(|g| (g.number, g.face_ids.clone()))
            .collect()
    }

    #[test]
    fn automatic_puts_single_faces_aside() {
        let g = grouping();
        assert_eq!(faces(&g), [(1, vec![0, 1, 2]), (2, vec![3, 4])]);
        assert_eq!(g.unclassified, [5]);
        assert!(!g.edited);
    }

    #[test]
    fn renames_and_rejects_bad_names() {
        let mut g = grouping();
        g.rename(1, "  Yamada ").unwrap();
        assert_eq!(g.groups[0].name.as_deref(), Some("Yamada"));
        assert!(g.edited);
        for bad in ["yamada", "_未分類", "a\nb"] {
            assert!(g.rename(2, bad).is_err(), "{bad}");
        }
        assert!(g.rename(2, &"あ".repeat(61)).is_err());
        assert!(g.rename(9, "x").is_err());
        // 自分の名前の大文字・小文字は変えられる。空にすると番号に戻る
        g.rename(1, "YAMADA").unwrap();
        g.rename(1, "").unwrap();
        assert_eq!(g.groups[0].name, None);
    }

    #[test]
    fn unchanged_name_is_not_an_edit() {
        let mut g = grouping();
        g.rename(1, "").unwrap();
        assert!(!g.edited);
    }

    #[test]
    fn merges_into_the_smallest_number_and_keeps_a_name() {
        let mut g = grouping();
        g.rename(2, "B").unwrap();
        g.merge(&[2, 1, 2]).unwrap();
        assert_eq!(faces(&g), [(1, vec![0, 1, 2, 3, 4])]);
        assert_eq!(g.groups[0].name.as_deref(), Some("B"));
    }

    #[test]
    fn failed_merge_changes_nothing() {
        let mut g = grouping();
        let before = g.clone();
        assert!(g.merge(&[1]).is_err());
        assert!(g.merge(&[1, 9]).is_err());
        assert_eq!(g, before);
    }

    #[test]
    fn moves_faces_and_drops_empty_groups() {
        let mut g = grouping();
        g.move_faces(&[5, 0], MoveTarget::Group { number: 2 })
            .unwrap();
        assert_eq!(faces(&g), [(1, vec![1, 2]), (2, vec![0, 3, 4, 5])]);
        assert!(g.unclassified.is_empty());
        g.move_faces(&[1, 2], MoveTarget::Unclassified).unwrap();
        assert_eq!(faces(&g), [(2, vec![0, 3, 4, 5])]);
        assert_eq!(g.unclassified, [1, 2]);
    }

    #[test]
    fn failed_move_changes_nothing() {
        let mut g = grouping();
        let before = g.clone();
        assert!(g.move_faces(&[], MoveTarget::Unclassified).is_err());
        assert!(g.move_faces(&[0, 99], MoveTarget::Unclassified).is_err());
        assert!(g.move_faces(&[0], MoveTarget::Group { number: 9 }).is_err());
        assert_eq!(g, before);
    }

    #[test]
    fn move_target_is_parsed_from_the_ipc_shape() {
        let parse = |s: &str| serde_json::from_str::<MoveTarget>(s).unwrap();
        assert_eq!(
            parse(r#"{"kind":"group","number":3}"#),
            MoveTarget::Group { number: 3 }
        );
        assert_eq!(
            parse(r#"{"kind":"unclassified"}"#),
            MoveTarget::Unclassified
        );
    }
}
