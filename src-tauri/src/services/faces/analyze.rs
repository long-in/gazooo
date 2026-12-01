//! フォルダ内の画像を並列に解析し、グループ分けの元になる結果を作る(docs/53 §4・§5)。
//!
//! 顔の特徴量は、結合の順序を求めたら破棄する。どこにも保存しない(§7)。

use std::collections::VecDeque;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::SystemTime;

use image::codecs::jpeg::JpegEncoder;
use image::{DynamicImage, RgbImage, imageops};

use super::cluster::{self, Embedding, Merge};
use super::infer::{Detected, FaceWorker};
use super::similar;
use crate::services::convert;

/// 顔の数の上限(§4)。
pub const MAX_FACES: usize = 20_000;
/// 確認画面で使う、顔の切り出し画像の一辺。
const THUMB_SIDE: u32 = 160;
const THUMB_QUALITY: u8 = 85;

/// 解析できた画像。
#[derive(Debug, Clone)]
pub struct ImageRecord {
    pub path: PathBuf,
    /// 対象フォルダからの相対パス(表示用)。
    pub name: String,
    pub width: u32,
    pub height: u32,
    /// 解析した時点のサイズと更新日時。書き出しの前に、変わっていないかを確かめる(§6.3)。
    pub bytes: u64,
    pub modified: Option<SystemTime>,
    pub face_ids: Vec<u32>,
    /// 類似画像を調べた場合の、比べる値と縮小画像。
    pub similar: Option<Box<similar::Features>>,
}

#[derive(Debug, Clone)]
pub struct FaceRecord {
    pub image_id: u32,
    /// 元の画像の px(左・上・右・下)。
    pub bbox: [f32; 4],
    /// 顔の切り出し(JPEG)。メモリ内だけで持つ。
    pub thumbnail: Vec<u8>,
}

#[derive(Debug, Clone)]
pub struct FailedImage {
    pub name: String,
    pub error: String,
}

#[derive(Debug)]
pub struct Analysis {
    pub images: Vec<ImageRecord>,
    pub faces: Vec<FaceRecord>,
    pub failed: Vec<FailedImage>,
    pub merges: Vec<Merge>,
}

#[derive(Debug, PartialEq, Eq)]
pub enum Stop {
    Cancelled,
    Failed(String),
}

/// 顔を調べないときの、何もしないワーカー。推論の準備はいらない。
pub struct NoFaces;

impl FaceWorker for NoFaces {
    fn analyze(&mut self, _: &RgbImage) -> Result<Vec<Detected>, String> {
        Ok(Vec::new())
    }
}

struct Found {
    record: ImageRecord,
    faces: Vec<(FaceRecord, Box<Embedding>)>,
}

/// 顔の周りを正方形に切り出す。
fn thumbnail(image: &RgbImage, bbox: &[f32; 4]) -> Result<Vec<u8>, String> {
    let (cx, cy) = ((bbox[0] + bbox[2]) / 2.0, (bbox[1] + bbox[3]) / 2.0);
    let half = (bbox[2] - bbox[0]).max(bbox[3] - bbox[1]) * 0.65;
    let clamp = |v: f32, max: u32| (v.max(0.0) as u32).min(max.saturating_sub(1));
    let (x, y) = (
        clamp(cx - half, image.width()),
        clamp(cy - half, image.height()),
    );
    let width = ((cx + half).max(0.0) as u32)
        .min(image.width())
        .saturating_sub(x)
        .max(1);
    let height = ((cy + half).max(0.0) as u32)
        .min(image.height())
        .saturating_sub(y)
        .max(1);
    let crop = DynamicImage::ImageRgb8(imageops::crop_imm(image, x, y, width, height).to_image());
    let small = crop.thumbnail(THUMB_SIDE, THUMB_SIDE).to_rgb8();
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, THUMB_QUALITY)
        .encode_image(&small)
        .map_err(|e| e.to_string())?;
    Ok(out)
}

fn analyze_one(
    root: &Path,
    path: &Path,
    worker: &mut dyn FaceWorker,
    with_similar: bool,
) -> Result<Found, String> {
    // 読む前の状態を記録する(読んでいる間に変わった場合も、書き出しで気付ける)
    let meta = std::fs::metadata(path).map_err(|e| format!("ファイルを読めません: {e}"))?;
    let image = convert::decode(path)?.into_rgb8();
    let detected: Vec<Detected> = worker.analyze(&image)?;
    let similar = with_similar
        .then(|| similar::features(path, &image).map(Box::new))
        .transpose()?;
    let faces = detected
        .into_iter()
        .map(|d| {
            Ok((
                FaceRecord {
                    image_id: 0,
                    bbox: d.bbox,
                    thumbnail: thumbnail(&image, &d.bbox)?,
                },
                d.embedding,
            ))
        })
        .collect::<Result<_, String>>()?;
    Ok(Found {
        record: ImageRecord {
            path: path.to_path_buf(),
            name: relative_name(root, path),
            width: image.width(),
            height: image.height(),
            bytes: meta.len(),
            modified: meta.modified().ok(),
            face_ids: Vec::new(),
            similar,
        },
        faces,
    })
}

fn relative_name(root: &Path, path: &Path) -> String {
    path.strip_prefix(root)
        .unwrap_or(path)
        .to_string_lossy()
        .into_owned()
}

/// `paths` を解析する。`progress` は、処理した枚数と見つかった顔の数を受け取る。
/// `with_similar` なら、類似画像を比べる値も作る。
#[allow(clippy::too_many_arguments)]
pub fn analyze(
    root: &Path,
    paths: &[PathBuf],
    workers: Vec<Box<dyn FaceWorker>>,
    with_similar: bool,
    cancel: &AtomicBool,
    max_faces: usize,
    cluster_threads: usize,
    progress: &(dyn Fn(usize, usize) + Sync),
) -> Result<Analysis, Stop> {
    if workers.is_empty() {
        return Err(Stop::Failed("解析の準備ができていません".into()));
    }
    let queue: Mutex<VecDeque<usize>> = Mutex::new((0..paths.len()).collect());
    let results: Mutex<Vec<(usize, Result<Found, String>)>> = Mutex::new(Vec::new());
    let face_count = AtomicUsize::new(0);
    let too_many = AtomicBool::new(false);
    std::thread::scope(|scope| {
        for mut worker in workers {
            let (queue, results, face_count, too_many) = (&queue, &results, &face_count, &too_many);
            scope.spawn(move || {
                loop {
                    if cancel.load(Ordering::SeqCst) || too_many.load(Ordering::SeqCst) {
                        break;
                    }
                    let Some(index) = queue.lock().ok().and_then(|mut q| q.pop_front()) else {
                        break;
                    };
                    // 読み込みの部品が異常終了しても、その 1 枚の失敗にする
                    let result = catch_unwind(AssertUnwindSafe(|| {
                        analyze_one(root, &paths[index], worker.as_mut(), with_similar)
                    }))
                    .unwrap_or_else(|_| Err("画像の解析中にエラーが起きました".into()));
                    let found = result.as_ref().map(|f| f.faces.len()).unwrap_or(0);
                    if face_count.fetch_add(found, Ordering::SeqCst) + found > max_faces {
                        too_many.store(true, Ordering::SeqCst);
                    }
                    let Ok(mut all) = results.lock() else { break };
                    all.push((index, result));
                    // 件数が前後しないよう、ロックを持ったまま通知する
                    progress(all.len(), face_count.load(Ordering::SeqCst));
                }
            });
        }
    });
    if cancel.load(Ordering::SeqCst) {
        return Err(Stop::Cancelled);
    }
    if too_many.load(Ordering::SeqCst) {
        return Err(Stop::Failed(format!(
            "顔が多すぎます({max_faces} 個まで)。対象のフォルダを分けてください"
        )));
    }
    let mut all = results
        .into_inner()
        .map_err(|_| Stop::Failed("内部エラー".into()))?;
    if all.len() != paths.len() {
        return Err(Stop::Failed("解析が途中で止まりました".into()));
    }
    // 完了した順ではなく、走査した順にそろえる(同じ入力なら同じ結果にする)
    all.sort_by_key(|(index, _)| *index);

    let mut analysis = Analysis {
        images: Vec::new(),
        faces: Vec::new(),
        failed: Vec::new(),
        merges: Vec::new(),
    };
    let mut embeddings: Vec<Embedding> = Vec::new();
    let mut image_of: Vec<u32> = Vec::new();
    for (index, result) in all {
        match result {
            Err(error) => analysis.failed.push(FailedImage {
                name: relative_name(root, &paths[index]),
                error,
            }),
            Ok(Found { mut record, faces }) => {
                let image_id = analysis.images.len() as u32;
                for (mut face, embedding) in faces {
                    face.image_id = image_id;
                    record.face_ids.push(analysis.faces.len() as u32);
                    analysis.faces.push(face);
                    embeddings.push(*embedding);
                    image_of.push(image_id);
                }
                analysis.images.push(record);
            }
        }
    }
    analysis.merges =
        cluster::linkage(&embeddings, &image_of, cluster_threads).map_err(Stop::Failed)?;
    if cancel.load(Ordering::SeqCst) {
        return Err(Stop::Cancelled);
    }
    Ok(analysis)
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use crate::services::faces::cluster::DIM;

    /// 画像の左上の画素で、顔の数(R)と人物(G から連番)を決めるモック。
    pub struct Mock;

    impl FaceWorker for Mock {
        fn analyze(&mut self, image: &RgbImage) -> Result<Vec<Detected>, String> {
            let p = image.get_pixel(0, 0);
            if p[2] == 255 {
                panic!("decoder bug");
            }
            Ok((0..p[0])
                .map(|i| {
                    let mut e = Box::new([0f32; DIM]);
                    e[usize::from(p[1] + i)] = 1.0;
                    Detected {
                        bbox: [1.0, 1.0, 50.0, 50.0],
                        embedding: e,
                    }
                })
                .collect())
        }
    }

    pub fn mock_workers(n: usize) -> Vec<Box<dyn FaceWorker>> {
        (0..n)
            .map(|_| Box::new(Mock) as Box<dyn FaceWorker>)
            .collect()
    }

    pub fn temp_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("gazooo-faces-run-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    pub fn picture(dir: &Path, name: &str, faces: u8, person: u8, panics: bool) -> PathBuf {
        let path = dir.join(name);
        let blue = if panics { 255 } else { 0 };
        RgbImage::from_pixel(64, 64, image::Rgb([faces, person, blue]))
            .save(&path)
            .unwrap();
        path
    }

    fn run(dir: &Path, paths: &[PathBuf], max_faces: usize) -> Result<Analysis, Stop> {
        analyze(
            dir,
            paths,
            mock_workers(3),
            false,
            &AtomicBool::new(false),
            max_faces,
            2,
            &|_, _| {},
        )
    }

    #[test]
    fn keeps_scan_order_and_reports_failures_per_image() {
        let dir = temp_dir();
        let broken = dir.join("broken.png");
        std::fs::write(&broken, b"\x89PNG\r\n\x1a\nbroken").unwrap();
        let paths = vec![
            picture(&dir, "a.png", 1, 3, false),
            broken,
            picture(&dir, "b.png", 0, 0, false),
            picture(&dir, "c.png", 1, 0, true),
            picture(&dir, "d.png", 2, 3, false),
        ];
        let analysis = run(&dir, &paths, MAX_FACES).unwrap();
        let names: Vec<_> = analysis.images.iter().map(|i| i.name.as_str()).collect();
        assert_eq!(names, ["a.png", "b.png", "d.png"]);
        let failed: Vec<_> = analysis.failed.iter().map(|f| f.name.as_str()).collect();
        assert_eq!(failed, ["broken.png", "c.png"]);
        assert_eq!(analysis.faces.len(), 3);
        assert_eq!(analysis.images[2].face_ids, [1, 2]);
        assert_eq!(analysis.faces[2].image_id, 2);
        assert!(analysis.faces[0].thumbnail.starts_with(&[0xff, 0xd8]));
        // 顔 0 と顔 1 は同じ人
        assert_eq!(
            cluster::cut(3, &analysis.merges, 0.4),
            vec![vec![0, 1], vec![2]]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn stops_instead_of_dropping_faces_over_the_limit() {
        let dir = temp_dir();
        let paths = vec![
            picture(&dir, "a.png", 2, 0, false),
            picture(&dir, "b.png", 2, 0, false),
        ];
        assert!(matches!(run(&dir, &paths, 3), Err(Stop::Failed(_))));
        assert!(run(&dir, &paths, 4).is_ok());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cancel_discards_the_run() {
        let dir = temp_dir();
        let paths = vec![picture(&dir, "a.png", 1, 0, false)];
        let result = analyze(
            &dir,
            &paths,
            mock_workers(1),
            false,
            &AtomicBool::new(true),
            MAX_FACES,
            1,
            &|_, _| {},
        );
        assert_eq!(result.unwrap_err(), Stop::Cancelled);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn thumbnail_handles_boxes_outside_the_image() {
        let image = RgbImage::new(100, 80);
        assert!(thumbnail(&image, &[-50.0, -50.0, 30.0, 30.0]).is_ok());
        assert!(thumbnail(&image, &[150.0, 150.0, 200.0, 200.0]).is_ok());
    }

    /// 実物での確認。`GAZOOO_FACE_MODELS`(ONNX Runtime とモデルのフォルダ)と `GAZOOO_FACE_SAMPLE`
    /// (別人が複数写る画像)を指定して、`cargo test -- --ignored` で手動実行する。
    #[test]
    #[ignore]
    fn real_models_find_distinct_people_and_match_their_copies() {
        use crate::services::faces::infer::{FaceBackend, OnnxBackend};
        use crate::services::faces::model::AssetSet;

        let models = PathBuf::from(std::env::var("GAZOOO_FACE_MODELS").expect("モデルのフォルダ"));
        let sample = PathBuf::from(std::env::var("GAZOOO_FACE_SAMPLE").expect("サンプル画像"));
        let set = AssetSet::production();
        let backend = OnnxBackend {
            library: set.library_path(&models),
            detector: set.detector_path(&models),
            recognizer: set.recognizer_path(&models),
        };
        // 解析のたびに作り直しても、読み込めること
        drop(backend.workers(1, 1).unwrap());
        let dir = temp_dir();
        let original = image::open(&sample).unwrap().to_rgb8();
        original.save(dir.join("1.png")).unwrap();
        imageops::flip_horizontal(&original)
            .save(dir.join("2.png"))
            .unwrap();
        let paths = vec![dir.join("1.png"), dir.join("2.png")];
        let analysis = analyze(
            &dir,
            &paths,
            backend.workers(2, 4).unwrap(),
            false,
            &AtomicBool::new(false),
            MAX_FACES,
            4,
            &|_, _| {},
        )
        .unwrap();
        let people = analysis.images[0].face_ids.len();
        assert!(people >= 2, "顔が足りません: {people}");
        assert_eq!(analysis.images[1].face_ids.len(), people);
        let groups = cluster::cut(analysis.faces.len(), &analysis.merges, 0.4);
        println!("faces per image: {people}, groups: {}", groups.len());
        // 全員が、反転した画像の自分とだけ同じグループになる
        assert_eq!(groups.len(), people);
        assert!(groups.iter().all(|g| g.len() == 2));
        let _ = std::fs::remove_dir_all(&dir);
    }
}
