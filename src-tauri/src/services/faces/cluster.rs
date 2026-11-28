//! 顔のグループ分け(docs/53 §5)。コサイン類似度の平均連結法による階層クラスタリング。
//!
//! 結合の順序は一度だけ求める。しきい値(「まとめ方」)を変えても、再計算しない。

/// 特徴量の次元数。
pub const DIM: usize = 512;
pub type Embedding = [f32; DIM];

/// 1 回の結合。`a`・`b` は、それぞれのクラスタに含まれる顔の番号。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Merge {
    pub a: u32,
    pub b: u32,
    /// 結合した 2 つのクラスタ間の、類似度の平均。
    pub similarity: f32,
}

fn index(i: usize, j: usize) -> usize {
    let (a, b) = if i > j { (i, j) } else { (j, i) };
    a * (a - 1) / 2 + b
}

fn dot(a: &Embedding, b: &Embedding) -> f32 {
    // 8 要素ずつまとめて、コンパイラがベクトル化できる形にする
    let mut acc = [0f32; 8];
    for (x, y) in a.as_chunks::<8>().0.iter().zip(b.as_chunks::<8>().0) {
        for q in 0..8 {
            acc[q] += x[q] * y[q];
        }
    }
    acc.iter().sum()
}

/// 全ての組の類似度(下三角)。`group_of` が同じ顔(同じ画像の顔)は、結合できない値にする。
fn similarity_matrix(
    embeddings: &[Embedding],
    group_of: &[u32],
    threads: usize,
) -> Result<Vec<f32>, String> {
    let n = embeddings.len();
    let len = n * n.saturating_sub(1) / 2;
    let mut matrix = Vec::new();
    matrix
        .try_reserve_exact(len)
        .map_err(|_| "メモリが足りないため、グループ分けできません".to_string())?;
    matrix.resize(len, 0f32);
    if n < 2 {
        return Ok(matrix);
    }
    let threads = threads.clamp(1, n);
    std::thread::scope(|scope| {
        let mut rest = &mut matrix[..];
        let mut start = 1;
        for k in 1..=threads {
            // 行が下るほど長くなるので、面積が等しくなるように分ける
            let end = if k == threads {
                n
            } else {
                (((n as f64) * (k as f64 / threads as f64).sqrt()) as usize).clamp(start, n)
            };
            let part_len = end * (end - 1) / 2 - start * (start - 1) / 2;
            let (part, tail) = std::mem::take(&mut rest).split_at_mut(part_len);
            rest = tail;
            let from = start;
            start = end;
            scope.spawn(move || {
                let mut p = 0;
                for i in from..end {
                    for j in 0..i {
                        part[p] = if group_of[i] == group_of[j] {
                            f32::NEG_INFINITY
                        } else {
                            dot(&embeddings[i], &embeddings[j])
                        };
                        p += 1;
                    }
                }
            });
        }
    });
    Ok(matrix)
}

/// 結合の順序を、類似度の高い順に返す。`image_of[i]` は顔 `i` が写っている画像の番号で、
/// 同じ画像の顔は同じクラスタにしない。`embeddings` は長さ 1 に正規化されていること。
pub fn linkage(
    embeddings: &[Embedding],
    image_of: &[u32],
    threads: usize,
) -> Result<Vec<Merge>, String> {
    let n = embeddings.len();
    if image_of.len() != n {
        return Err("内部エラー: 顔と画像の対応が一致しません".into());
    }
    let mut m = similarity_matrix(embeddings, image_of, threads)?;
    // Nearest-neighbor chain 法。互いに最も似ている組から結合する
    let mut size = vec![1f32; n];
    let mut alive: Vec<usize> = (0..n).collect();
    let mut chain: Vec<usize> = Vec::new();
    let mut merges = Vec::new();
    while alive.len() > 1 {
        if chain.is_empty() {
            chain.push(alive[0]);
        }
        let Some(&a) = chain.last() else { break };
        let prev = chain.len().checked_sub(2).map(|i| chain[i]);
        // 同じ値なら直前の要素を選ぶ(循環を避ける)
        let mut best = prev.map(|p| (p, m[index(a, p)]));
        for &c in &alive {
            if c == a {
                continue;
            }
            let s = m[index(a, c)];
            if best.is_none_or(|(_, b)| s > b) {
                best = Some((c, s));
            }
        }
        let Some((b, similarity)) = best else { break };
        if similarity == f32::NEG_INFINITY {
            // どこにも結合できない
            alive.retain(|&c| c != a);
            chain.clear();
            continue;
        }
        if Some(b) != prev {
            chain.push(b);
            continue;
        }
        chain.truncate(chain.len() - 2);
        for &c in &alive {
            if c != a && c != b {
                let (i, j) = (index(a, c), index(b, c));
                // どちらかが結合できない相手なら、結合後も結合できない(-∞ のまま)
                m[i] = (m[i] * size[a] + m[j] * size[b]) / (size[a] + size[b]);
            }
        }
        size[a] += size[b];
        alive.retain(|&c| c != b);
        merges.push(Merge {
            a: a as u32,
            b: b as u32,
            similarity,
        });
    }
    // 安定ソート。同じ値の結合は、求めた順を保つ
    merges.sort_by(|x, y| y.similarity.total_cmp(&x.similarity));
    Ok(merges)
}

/// しきい値で切り分ける。類似度が `threshold` 以上の結合だけを適用する。
/// 大きいグループから順(同数なら、番号の小さい顔を含む順)に返す。
pub fn cut(n: usize, merges: &[Merge], threshold: f32) -> Vec<Vec<u32>> {
    fn root(parent: &mut [usize], mut x: usize) -> usize {
        while parent[x] != x {
            parent[x] = parent[parent[x]];
            x = parent[x];
        }
        x
    }
    let mut parent: Vec<usize> = (0..n).collect();
    for merge in merges.iter().take_while(|m| m.similarity >= threshold) {
        let a = root(&mut parent, merge.a as usize);
        let b = root(&mut parent, merge.b as usize);
        parent[b] = a;
    }
    let mut groups: Vec<Vec<u32>> = Vec::new();
    let mut slot = vec![usize::MAX; n];
    for i in 0..n {
        let r = root(&mut parent, i);
        if slot[r] == usize::MAX {
            slot[r] = groups.len();
            groups.push(Vec::new());
        }
        groups[slot[r]].push(i as u32);
    }
    groups.sort_by(|a, b| b.len().cmp(&a.len()).then(a[0].cmp(&b[0])));
    groups
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 指定した成分を持つ、長さ 1 の特徴量。
    pub(super) fn embedding(parts: &[(usize, f32)]) -> Embedding {
        let mut e = [0f32; DIM];
        for &(i, v) in parts {
            e[i] = v;
        }
        let norm = e.iter().map(|v| v * v).sum::<f32>().sqrt();
        e.map(|v| v / norm)
    }

    fn groups(embeddings: &[Embedding], image_of: &[u32], threshold: f32) -> Vec<Vec<u32>> {
        let merges = linkage(embeddings, image_of, 4).unwrap();
        cut(embeddings.len(), &merges, threshold)
    }

    #[test]
    fn separates_people() {
        let faces = [
            embedding(&[(0, 1.0), (10, 0.2)]),
            embedding(&[(1, 1.0), (11, 0.2)]),
            embedding(&[(0, 1.0), (12, 0.2)]),
            embedding(&[(1, 1.0), (13, 0.2)]),
            embedding(&[(0, 1.0), (14, 0.2)]),
        ];
        assert_eq!(
            groups(&faces, &[0, 1, 2, 3, 4], 0.4),
            vec![vec![0, 2, 4], vec![1, 3]]
        );
    }

    #[test]
    fn faces_in_the_same_image_never_join() {
        let same = embedding(&[(0, 1.0)]);
        let faces = [same, same, same];
        // 0 と 1 は同じ画像。2 はどちらか一方にだけ入る
        let result = groups(&faces, &[7, 7, 8], 0.3);
        assert_eq!(result.len(), 2);
        assert!(result.iter().all(|g| !(g.contains(&0) && g.contains(&1))));
    }

    #[test]
    fn faces_of_one_image_only_stay_separate() {
        let same = embedding(&[(0, 1.0)]);
        assert_eq!(groups(&[same, same], &[1, 1], 0.3).len(), 2);
    }

    #[test]
    fn average_linkage_suppresses_chaining() {
        // 隣どうしは似ている(cos 50° ≒ 0.64)が、両端は似ていない(cos 100° < 0)
        let at = |deg: f32| {
            let r = deg.to_radians();
            embedding(&[(0, r.cos()), (1, r.sin())])
        };
        let faces = [at(0.0), at(50.0), at(100.0)];
        assert_eq!(groups(&faces, &[0, 1, 2], 0.4).len(), 2);
    }

    #[test]
    fn stricter_threshold_splits_more_without_recomputing() {
        let faces = [
            embedding(&[(0, 1.0)]),
            // 0 番との類似度は約 0.45
            embedding(&[(0, 0.45), (1, 0.893)]),
        ];
        let merges = linkage(&faces, &[0, 1], 1).unwrap();
        assert_eq!(cut(2, &merges, 0.40).len(), 1);
        assert_eq!(cut(2, &merges, 0.50).len(), 2);
    }

    #[test]
    fn handles_empty_and_single() {
        assert!(groups(&[], &[], 0.4).is_empty());
        assert_eq!(groups(&[embedding(&[(0, 1.0)])], &[0], 0.4), vec![vec![0]]);
    }

    #[test]
    fn result_does_not_depend_on_thread_count() {
        let faces: Vec<Embedding> = (0..97)
            .map(|i| embedding(&[(i % 7, 1.0), (20 + i, 0.3 + (i % 5) as f32 * 0.05)]))
            .collect();
        let images: Vec<u32> = (0..97).collect();
        let one = linkage(&faces, &images, 1).unwrap();
        assert_eq!(one, linkage(&faces, &images, 8).unwrap());
        assert_eq!(cut(97, &one, 0.4).len(), 7);
    }
}
