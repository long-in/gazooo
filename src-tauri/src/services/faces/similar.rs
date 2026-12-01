//! 類似画像の検出(docs/57 §2・§3)。知覚ハッシュと、縮小した画素の差で比べる。
//!
//! 結果はメモリ内だけで持ち、保存しない(§7)。

use std::collections::{BTreeSet, HashMap};
use std::io::Read;
use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering as AtomicOrdering};

use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, RgbImage, imageops};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// ハッシュと画素の差を求めるときの一辺。
const SIDE: usize = 32;
/// DCT の低い周波数のうち、使う一辺。
const LOW: usize = 8;
/// 鮮明さを調べるときに、そろえる長辺(§13.8)。512 では軽いぼけを見分けられなかった(§14)。
const SHARPNESS_SIDE: u32 = 1024;
/// 比較の画面の一覧に出す、縮小画像の長辺。
const THUMB_SIDE: u32 = 256;
const THUMB_QUALITY: u8 = 80;
/// 全体の明るさの差(0〜255)がこれを超えると、別の画像とする。
const MAX_BRIGHTNESS_OFFSET: f32 = 30.0;
/// 縦横比の差の上限(割合)。
const MAX_ASPECT_DIFFERENCE: f64 = 0.03;

/// 「まとめ方」(§3.1)。基準は仮の値(§12.5)。
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Level {
    /// ほぼ同じ。
    #[default]
    Near,
    /// よく似ている。
    Similar,
}

impl Level {
    /// `(ハッシュの違いの上限, 画素の差の平均の上限)`。
    fn limits(self) -> (u32, f32) {
        match self {
            Self::Near => (4, 6.0),
            Self::Similar => (10, 12.0),
        }
    }
}

/// 1 枚の画像を比べるための値。
#[derive(Debug, Clone)]
pub struct Features {
    sha256: [u8; 32],
    hash: u64,
    /// 32×32 の RGB。
    small: Vec<u8>,
    /// 一覧に出す縮小画像(JPEG)。
    pub thumbnail: Vec<u8>,
    /// 鮮明さ(ぼけの少なさの目安)。**画質の総合的な判定ではない。**
    pub sharpness: f32,
}

impl Features {
    /// ファイルの中身のハッシュ(解析した時点)。
    pub(super) fn sha256(&self) -> [u8; 32] {
        self.sha256
    }
}

pub(super) fn file_sha256(path: &Path) -> Result<[u8; 32], String> {
    let read_error = |e: std::io::Error| format!("ファイルを読めません: {e}");
    let mut file = std::fs::File::open(path).map_err(read_error)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 64 * 1024];
    loop {
        let n = file.read(&mut buffer).map_err(read_error)?;
        if n == 0 {
            return Ok(hasher.finalize().into());
        }
        hasher.update(&buffer[..n]);
    }
}

/// 白黒にして DCT をかけ、低い周波数が中央値より大きいかを 63 bit にする(直流成分は除く)。
fn perceptual_hash(small: &[u8]) -> u64 {
    let gray: Vec<f32> = small
        .as_chunks::<3>()
        .0
        .iter()
        .map(|p| 0.299 * f32::from(p[0]) + 0.587 * f32::from(p[1]) + 0.114 * f32::from(p[2]))
        .collect();
    let cos: Vec<f32> = (0..LOW * SIDE)
        .map(|i| {
            let (frequency, x) = (i / SIDE, i % SIDE);
            ((std::f32::consts::PI / SIDE as f32) * (x as f32 + 0.5) * frequency as f32).cos()
        })
        .collect();
    let mut rows = [0f32; SIDE * LOW];
    for y in 0..SIDE {
        for u in 0..LOW {
            rows[y * LOW + u] = (0..SIDE)
                .map(|x| gray[y * SIDE + x] * cos[u * SIDE + x])
                .sum();
        }
    }
    let mut low = [0f32; LOW * LOW];
    for v in 0..LOW {
        for u in 0..LOW {
            low[v * LOW + u] = (0..SIDE)
                .map(|y| rows[y * LOW + u] * cos[v * SIDE + y])
                .sum();
        }
    }
    let mut sorted = low[1..].to_vec();
    sorted.sort_by(f32::total_cmp);
    let median = sorted[sorted.len() / 2];
    // 単色の画像で、計算の誤差が bit にならないようにする
    (1..low.len()).fold(0u64, |hash, i| {
        hash | (u64::from(low[i] > median + 0.05) << i)
    })
}

/// 長辺をそろえた白黒の画像で、隣り合う画素の明るさの変化(ラプラシアン)の分散を求める。
/// ぼけた画像ほど小さい。ノイズや輪郭の強調が多い画像も大きくなる(§14)。
fn sharpness(image: &RgbImage) -> f32 {
    let long = image.width().max(image.height()).max(1);
    let scale = f64::from(SHARPNESS_SIDE) / f64::from(long);
    let side = |v: u32| ((f64::from(v) * scale).round() as u32).max(3);
    let (width, height) = (side(image.width()), side(image.height()));
    let gray = imageops::grayscale(image);
    let resized = if long > SHARPNESS_SIDE {
        imageops::thumbnail(&gray, width, height)
    } else {
        // 小さい画像は引き伸ばす(引き伸ばした分は、鮮明でないとみなす)
        imageops::resize(&gray, width, height, imageops::FilterType::Triangle)
    };
    let (width, height) = (resized.width() as usize, resized.height() as usize);
    let pixels = resized.as_raw();
    let (mut sum, mut squares, mut count) = (0f64, 0f64, 0f64);
    for y in 1..height - 1 {
        for x in 1..width - 1 {
            let i = y * width + x;
            let value = f64::from(
                i32::from(pixels[i - 1])
                    + i32::from(pixels[i + 1])
                    + i32::from(pixels[i - width])
                    + i32::from(pixels[i + width])
                    - 4 * i32::from(pixels[i]),
            );
            sum += value;
            squares += value * value;
            count += 1.0;
        }
    }
    (squares / count - (sum / count).powi(2)).max(0.0) as f32
}

/// ファイル(`path`)と、向きを反映して読み込んだ画像から、比べるための値を作る。
pub fn features(path: &Path, image: &RgbImage) -> Result<Features, String> {
    let small = imageops::thumbnail(image, SIDE as u32, SIDE as u32).into_raw();
    // 小さな画像は引き伸ばさない
    let thumbnail = if image.width().max(image.height()) > THUMB_SIDE {
        let scale = f64::from(THUMB_SIDE) / f64::from(image.width().max(image.height()));
        let side = |v: u32| ((f64::from(v) * scale).round() as u32).max(1);
        imageops::thumbnail(image, side(image.width()), side(image.height()))
    } else {
        image.clone()
    };
    let mut jpeg = Vec::new();
    JpegEncoder::new_with_quality(&mut jpeg, THUMB_QUALITY)
        .encode_image(&DynamicImage::ImageRgb8(thumbnail))
        .map_err(|e| e.to_string())?;
    Ok(Features {
        sha256: file_sha256(path)?,
        hash: perceptual_hash(&small),
        small,
        thumbnail: jpeg,
        sharpness: sharpness(image),
    })
}

/// 画素の差の平均。全体の明るさの差(全チャンネル共通の 1 つの値)を引いてから比べる。
/// 明るさの差が大きすぎる場合は `None`。
fn pixel_difference(a: &[u8], b: &[u8]) -> Option<f32> {
    let n = a.len() as f32;
    let deltas = || a.iter().zip(b).map(|(x, y)| f32::from(*x) - f32::from(*y));
    let offset = deltas().sum::<f32>() / n;
    (offset.abs() <= MAX_BRIGHTNESS_OFFSET)
        .then(|| deltas().map(|d| (d - offset).abs()).sum::<f32>() / n)
}

/// 比べる対象の 1 枚。
#[derive(Debug, Clone, Copy)]
pub struct Item<'a> {
    pub image_id: u32,
    pub width: u32,
    pub height: u32,
    pub features: &'a Features,
}

/// 似ている場合は、近さ(小さいほど近い)を返す。
fn distance(a: &Item, b: &Item, level: Level) -> Option<(u8, u32, f32)> {
    if a.features.sha256 == b.features.sha256 {
        return Some((0, 0, 0.0));
    }
    let (max_hash, max_pixel) = level.limits();
    let hash = (a.features.hash ^ b.features.hash).count_ones();
    if hash > max_hash {
        return None;
    }
    let ratio = |i: &Item| f64::from(i.width) / f64::from(i.height.max(1));
    let (x, y) = (ratio(a), ratio(b));
    if (x - y).abs() > MAX_ASPECT_DIFFERENCE * x.max(y) {
        return None;
    }
    let pixel = pixel_difference(&a.features.small, &b.features.small)?;
    (pixel <= max_pixel).then_some((1, hash, pixel))
}

/// 似た画像の組。
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Group {
    /// 画像の番号の順。
    pub image_ids: Vec<u32>,
    /// 中身が全く同じファイルの集まり(2 枚以上のものだけ)。
    pub identical: Vec<Vec<u32>>,
}

fn describe(items: &[Item], members: &[usize]) -> Group {
    let mut identical: Vec<([u8; 32], Vec<u32>)> = Vec::new();
    for &i in members {
        let sha = items[i].features.sha256;
        match identical.iter_mut().find(|(s, _)| *s == sha) {
            Some((_, ids)) => ids.push(items[i].image_id),
            None => identical.push((sha, vec![items[i].image_id])),
        }
    }
    Group {
        image_ids: members.iter().map(|&i| items[i].image_id).collect(),
        identical: identical
            .into_iter()
            .map(|(_, ids)| ids)
            .filter(|ids| ids.len() > 1)
            .collect(),
    }
}

/// 整理して無くなった画像を除いた組にする。1 枚以下の組は消し、並び順は変えない。
/// `items` は全ての画像(除いたものを含む)。
pub fn without(groups: &[Group], items: &[Item], removed: &BTreeSet<u32>) -> Vec<Group> {
    if removed.is_empty() {
        return groups.to_vec();
    }
    let position: HashMap<u32, usize> = items
        .iter()
        .enumerate()
        .map(|(i, item)| (item.image_id, i))
        .collect();
    groups
        .iter()
        .filter_map(|group| {
            let members: Vec<usize> = group
                .image_ids
                .iter()
                .filter(|id| !removed.contains(id))
                .filter_map(|id| position.get(id).copied())
                .collect();
            (members.len() > 1).then(|| describe(items, &members))
        })
        .collect()
}

/// 似た画像をまとめる。**組の中の全ての 2 枚が似ている** ようにする(完全連結法。§3.1)。
/// 近い順にまとめ、1 枚は 1 つの組にだけ入る。組は枚数の多い順。`cancel` が立つと `None`。
pub fn group(items: &[Item], level: Level, cancel: &AtomicBool) -> Option<Vec<Group>> {
    let n = items.len();
    let mut neighbors: Vec<Vec<usize>> = vec![Vec::new(); n];
    let mut pairs: Vec<((u8, u32, f32), usize, usize)> = Vec::new();
    for i in 0..n {
        if cancel.load(AtomicOrdering::SeqCst) {
            return None;
        }
        for j in i + 1..n {
            if let Some(d) = distance(&items[i], &items[j], level) {
                // どちらの一覧も、番号の順になる
                neighbors[i].push(j);
                neighbors[j].push(i);
                pairs.push((d, i, j));
            }
        }
    }
    pairs.sort_by(|a, b| {
        (a.0.0, a.0.1)
            .cmp(&(b.0.0, b.0.1))
            .then(a.0.2.total_cmp(&b.0.2))
            .then((a.1, a.2).cmp(&(b.1, b.2)))
    });

    let mut cluster_of: Vec<usize> = (0..n).collect();
    let mut members: Vec<Vec<usize>> = (0..n).map(|i| vec![i]).collect();
    for (_, i, j) in pairs {
        if cancel.load(AtomicOrdering::SeqCst) {
            return None;
        }
        let (a, b) = (cluster_of[i], cluster_of[j]);
        if a == b {
            continue;
        }
        let all_similar = members[a].iter().all(|&x| {
            members[b]
                .iter()
                .all(|y| neighbors[x].binary_search(y).is_ok())
        });
        if all_similar {
            let moved = std::mem::take(&mut members[b]);
            for &m in &moved {
                cluster_of[m] = a;
            }
            members[a].extend(moved);
        }
    }

    let mut groups: Vec<Group> = members
        .into_iter()
        .filter(|m| m.len() > 1)
        .map(|mut m| {
            m.sort_unstable();
            describe(items, &m)
        })
        .collect();
    groups.sort_by(|a, b| {
        b.image_ids
            .len()
            .cmp(&a.image_ids.len())
            .then_with(|| a.image_ids.cmp(&b.image_ids))
    });
    Some(groups)
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;

    use super::*;
    use crate::services::faces::analyze::tests::temp_dir;

    /// 明るさの違う四角を並べた、写真の代わりの画像。`seed` が違うと別の絵になる。
    /// なめらかな濃淡だけの画像は、ハッシュが不安定になる(docs/57 §12.6)ので、輪郭を持たせる。
    fn scene(seed: u32, width: u32, height: u32) -> RgbImage {
        RgbImage::from_fn(width, height, |x, y| {
            let (column, row) = (x * 6 / width, y * 5 / height);
            let mixed =
                (seed * 7919 + column * 104_729 + row * 1_299_709).wrapping_mul(2_654_435_761);
            let v = 40 + (mixed >> 24) * 160 / 255;
            image::Rgb([v as u8, (v * 4 / 5) as u8, (220 - v) as u8])
        })
    }

    fn save(dir: &Path, name: &str, image: &RgbImage) -> (PathBuf, Features) {
        let path = dir.join(name);
        image.save(&path).unwrap();
        let loaded = image::open(&path).unwrap().into_rgb8();
        let features = features(&path, &loaded).unwrap();
        (path, features)
    }

    fn item<'a>(id: u32, width: u32, height: u32, features: &'a Features) -> Item<'a> {
        Item {
            image_id: id,
            width,
            height,
            features,
        }
    }

    fn grouped(items: &[Item], level: Level) -> Vec<Vec<u32>> {
        group(items, level, &AtomicBool::new(false))
            .unwrap()
            .into_iter()
            .map(|g| g.image_ids)
            .collect()
    }

    #[test]
    fn finds_resized_recompressed_and_brightened_copies_only() {
        let dir = temp_dir();
        let original = scene(1, 400, 300);
        let (_, a) = save(&dir, "a.png", &original);
        let small = imageops::resize(&original, 200, 150, imageops::FilterType::Lanczos3);
        let (_, b) = save(&dir, "b.jpg", &small);
        let (_, c) = save(&dir, "c.png", &imageops::brighten(&original, 15));
        let (_, other) = save(&dir, "d.png", &scene(7, 400, 300));
        let items = [
            item(0, 400, 300, &a),
            item(1, 200, 150, &b),
            item(2, 400, 300, &c),
            item(3, 400, 300, &other),
        ];
        assert_eq!(grouped(&items, Level::Near), [vec![0, 1, 2]]);
        assert_eq!(grouped(&items, Level::Similar), [vec![0, 1, 2]]);
        assert!(image::load_from_memory(&a.thumbnail).unwrap().width() == 256);
        assert!(image::load_from_memory(&b.thumbnail).unwrap().width() == 200);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn solid_pictures_of_different_colors_are_not_grouped() {
        let dir = temp_dir();
        let solid = |v: [u8; 3]| RgbImage::from_pixel(64, 64, image::Rgb(v));
        let colors = [
            [0, 0, 0],
            [60, 60, 60],
            [255, 255, 255],
            [200, 0, 0],
            [0, 0, 200],
        ];
        let features: Vec<Features> = colors
            .iter()
            .enumerate()
            .map(|(i, c)| save(&dir, &format!("{i}.png"), &solid(*c)).1)
            .collect();
        let items: Vec<Item> = (0..)
            .zip(&features)
            .map(|(i, f)| item(i, 64, 64, f))
            .collect();
        assert!(grouped(&items, Level::Similar).is_empty());
        // 1 画素の画像でも失敗しない
        save(&dir, "tiny.png", &RgbImage::new(1, 1));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn different_aspect_ratios_are_not_grouped_unless_identical() {
        let dir = temp_dir();
        let (_, a) = save(&dir, "a.png", &scene(2, 400, 300));
        let (_, b) = save(&dir, "b.png", &scene(2, 400, 400));
        let items = [item(0, 400, 300, &a), item(1, 400, 400, &b)];
        assert!(grouped(&items, Level::Similar).is_empty());
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 比べる値を直接作る。`level` ごとの基準と、連鎖の扱いを確かめる。
    fn synthetic(sha: u8, hash: u64) -> Features {
        Features {
            sha256: [sha; 32],
            hash,
            small: vec![100; SIDE * SIDE * 3],
            thumbnail: Vec::new(),
            sharpness: 0.0,
        }
    }

    #[test]
    fn does_not_chain_pictures_that_are_not_similar_to_each_other() {
        // 0-1 と 1-2 は 4 bit 違いで似ているが、0-2 は 8 bit 違う
        let features = [synthetic(0, 0), synthetic(1, 0x0F), synthetic(2, 0xFF)];
        let items: Vec<Item> = (0..)
            .zip(&features)
            .map(|(i, f)| item(i, 10, 10, f))
            .collect();
        assert_eq!(grouped(&items, Level::Near), [vec![0, 1]]);
        assert_eq!(grouped(&items, Level::Similar), [vec![0, 1, 2]]);
    }

    #[test]
    fn joins_the_closest_pictures_first() {
        // 2-1 の方が 0-1 より近い。0 と 2 は似ていない
        let features = [synthetic(0, 0x0F), synthetic(1, 0), synthetic(2, 0x100)];
        let items: Vec<Item> = (0..)
            .zip(&features)
            .map(|(i, f)| item(i, 10, 10, f))
            .collect();
        assert_eq!(grouped(&items, Level::Near), [vec![1, 2]]);
    }

    #[test]
    fn marks_identical_files() {
        let features = [synthetic(5, 0), synthetic(5, 0), synthetic(6, 0)];
        let items: Vec<Item> = (0..)
            .zip(&features)
            .map(|(i, f)| item(i, 10, 10, f))
            .collect();
        let found = group(&items, Level::Near, &AtomicBool::new(false)).unwrap();
        assert_eq!(found[0].image_ids, [0, 1, 2]);
        assert_eq!(found[0].identical, [vec![0, 1]]);
    }

    #[test]
    fn sharpness_is_lower_for_blurred_and_enlarged_pictures() {
        let original = scene(3, 1600, 1200);
        let sharp = sharpness(&original);
        assert!(sharpness(&imageops::blur(&original, 3.0)) < sharp * 0.9);
        let small = imageops::thumbnail(&original, 200, 150);
        assert!(sharpness(&small) < sharp * 0.9);
        // 単色と、極端に小さい・細長い画像でも失敗しない
        assert_eq!(sharpness(&RgbImage::new(64, 64)), 0.0);
        assert!(sharpness(&RgbImage::new(1, 1)).is_finite());
        assert!(sharpness(&RgbImage::new(4000, 2)).is_finite());
    }

    fn files_under(dir: &Path) -> Vec<PathBuf> {
        let mut files = Vec::new();
        crate::services::convert::walk(dir, 0, &mut files, 10_000);
        files.retain(|p| {
            let name = p.to_string_lossy().to_lowercase();
            (name.ends_with(".jpg") || name.ends_with(".png")) && !name.contains("4k")
        });
        files
    }

    /// 実物での確認(通常は実行しない)。`GAZOOO_SIMILAR_SAMPLE` に画像のフォルダを指定する(読むだけ)。
    #[test]
    #[ignore]
    fn real_pictures_match_their_copies() {
        let source = PathBuf::from(std::env::var("GAZOOO_SIMILAR_SAMPLE").expect("画像のフォルダ"));
        let dir = temp_dir();
        let files = files_under(&source);
        let mut caught = [[0usize; 3]; 2];
        let mut originals = Vec::new();
        for (n, path) in files.iter().enumerate() {
            let image = crate::services::convert::decode(path).unwrap().into_rgb8();
            let base = features(path, &image).unwrap();
            let (w, h) = (image.width(), image.height());
            let small = imageops::resize(&image, w / 4, h / 4, imageops::FilterType::Lanczos3);
            let copies = [
                save(&dir, &format!("{n}-small.jpg"), &small),
                save(
                    &dir,
                    &format!("{n}-bright.png"),
                    &imageops::brighten(&image, 15),
                ),
                save(
                    &dir,
                    &format!("{n}-dark.png"),
                    &imageops::brighten(&image, -15),
                ),
            ];
            for (k, (_, copy)) in copies.iter().enumerate() {
                let (cw, ch) = if k == 0 { (w / 4, h / 4) } else { (w, h) };
                for (l, level) in [Level::Near, Level::Similar].into_iter().enumerate() {
                    let pair = [item(0, w, h, &base), item(1, cw, ch, copy)];
                    caught[l][k] += grouped(&pair, level).len();
                }
            }
            originals.push((w, h, base));
        }
        println!(
            "sources={} [small, bright, dark] near={:?} similar={:?}",
            files.len(),
            caught[0],
            caught[1]
        );
        let items: Vec<Item> = (0..)
            .zip(&originals)
            .map(|(i, (w, h, f))| item(i, *w, *h, f))
            .collect();
        for level in [Level::Near, Level::Similar] {
            for g in group(&items, level, &AtomicBool::new(false)).unwrap() {
                let same_file = g
                    .identical
                    .first()
                    .is_some_and(|s| s.len() == g.image_ids.len());
                println!(
                    "{level:?} group of originals: {:?} identical={same_file}",
                    g.image_ids
                );
            }
        }
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 1 万枚の時間の確認(通常は実行しない)。同じフォルダの画像を、繰り返して 1 万枚にする。
    /// 同じファイルが多いため、組にする処理には厳しい条件になる。
    #[test]
    #[ignore]
    fn real_pictures_ten_thousand() {
        use crate::services::faces::analyze;

        let source = PathBuf::from(std::env::var("GAZOOO_SIMILAR_SAMPLE").expect("画像のフォルダ"));
        let files = files_under(&source);
        let paths: Vec<PathBuf> = files.iter().cycle().take(10_000).cloned().collect();
        let cores = std::thread::available_parallelism().map_or(1, |n| n.get());
        let workers = (0..cores.clamp(1, 4))
            .map(|_| Box::new(analyze::NoFaces) as _)
            .collect();
        let cancel = AtomicBool::new(false);
        let started = std::time::Instant::now();
        let analysis = analyze::analyze(
            &source,
            &paths,
            workers,
            true,
            &cancel,
            analyze::MAX_FACES,
            cores,
            &|_, _| {},
        )
        .unwrap();
        println!("analyze: {:.1} s", started.elapsed().as_secs_f64());
        let held: usize = analysis
            .images
            .iter()
            .filter_map(|i| i.similar.as_ref())
            .map(|f| f.thumbnail.len() + f.small.len())
            .sum();
        println!("held: {:.0} MB", held as f64 / 1e6);
        let items: Vec<Item> = (0..)
            .zip(&analysis.images)
            .map(|(i, r)| item(i, r.width, r.height, r.similar.as_deref().unwrap()))
            .collect();
        for level in [Level::Near, Level::Similar] {
            let started = std::time::Instant::now();
            let groups = group(&items, level, &cancel).unwrap();
            println!(
                "{level:?}: {} groups in {:.1} s",
                groups.len(),
                started.elapsed().as_secs_f64()
            );
        }
    }

    #[test]
    fn cancel_stops_grouping() {
        let features = [synthetic(0, 0), synthetic(1, 0)];
        let items = [item(0, 1, 1, &features[0]), item(1, 1, 1, &features[1])];
        assert!(group(&items, Level::Near, &AtomicBool::new(true)).is_none());
    }
}
