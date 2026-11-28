//! 顔の検出と特徴量の計算(docs/53 §13.1)。InsightFace `buffalo_l` を ONNX Runtime の CPU で実行する。
//! ONNX Runtime は組み込まず、取得したライブラリを使うときに読み込む(§13.4)。

use std::path::{Path, PathBuf};
use std::sync::Mutex;

use image::{RgbImage, imageops};
use ort::environment::Environment;
use ort::session::Session;
use ort::value::Tensor;

use super::cluster::{DIM, Embedding};

/// この大きさ(短辺。元の画像の px)より小さい顔は、分類に使わない(§4)。
pub const MIN_FACE_PX: f32 = 40.0;
const SCORE_THRESHOLD: f32 = 0.5;
const NMS_IOU: f32 = 0.4;
const DET_SIDE: u32 = 640;
const REC_SIDE: u32 = 112;
const STRIDES: [usize; 3] = [8, 16, 32];
/// 認識モデルの、5 点(両目・鼻・口の両端)の基準位置(112×112)。
const TEMPLATE: [[f32; 2]; 5] = [
    [38.2946, 51.6963],
    [73.5318, 51.5014],
    [56.0252, 71.7366],
    [41.5493, 92.3655],
    [70.7299, 92.2041],
];

/// 見つかった顔。`bbox` は元の画像の px(左・上・右・下)。
#[derive(Debug, Clone)]
pub struct Detected {
    pub bbox: [f32; 4],
    pub embedding: Box<Embedding>,
}

/// 解析の処理役。1 つのスレッドが 1 つ持つ。
pub trait FaceWorker: Send {
    fn analyze(&mut self, image: &RgbImage) -> Result<Vec<Detected>, String>;
}

/// 処理役を作る(テストではモックに差し替える)。
pub trait FaceBackend: Send + Sync {
    /// `threads` は、1 回の推論が使うスレッド数。
    fn workers(&self, count: usize, threads: usize) -> Result<Vec<Box<dyn FaceWorker>>, String>;
}

pub struct OnnxBackend {
    /// ONNX Runtime のライブラリ(絶対パス)。
    pub library: PathBuf,
    pub detector: PathBuf,
    pub recognizer: PathBuf,
}

impl FaceBackend for OnnxBackend {
    fn workers(&self, count: usize, threads: usize) -> Result<Vec<Box<dyn FaceWorker>>, String> {
        let failed = |e: String| format!("モデルを読み込めません: {e}");
        let env = environment(&self.library)?;
        (0..count)
            .map(|_| {
                let detector = session(&env, &self.detector, threads).map_err(failed)?;
                let recognizer = session(&env, &self.recognizer, threads).map_err(failed)?;
                Ok(Box::new(OnnxWorker {
                    detector,
                    recognizer,
                }) as Box<dyn FaceWorker>)
            })
            .collect()
    }
}

/// ONNX Runtime を読み込み、環境を返す。
///
/// 環境はプロセスに 1 つしか作れず、解放しても作り直せないため、最初に作ったものを使い続ける。
fn environment(library: &Path) -> Result<Environment, String> {
    static ENVIRONMENT: Mutex<Option<Environment>> = Mutex::new(None);
    let mut held = ENVIRONMENT
        .lock()
        .map_err(|_| "内部エラーが起きました".to_string())?;
    if let Some(env) = held.as_ref() {
        return Ok(env.clone());
    }
    // 必ず場所を指定して読み込む(指定しないと、OS にある別の版が使われうる)。
    // テレメトリは無効にする(§7)
    let env = ort::init_from(library)
        .map_err(|e| format!("ONNX Runtime を読み込めません: {e}"))?
        .with_telemetry(false)
        .build()
        .map_err(|e| format!("ONNX Runtime を初期化できません: {e}"))?;
    *held = Some(env.clone());
    Ok(env)
}

fn session(env: &Environment, model: &Path, threads: usize) -> Result<Session, String> {
    Session::builder(env)
        .map_err(|e| e.to_string())?
        .with_intra_threads(threads)
        .map_err(|e| e.to_string())?
        .commit_from_file(model)
        .map_err(|e| e.to_string())
}

struct OnnxWorker {
    detector: Session,
    recognizer: Session,
}

impl FaceWorker for OnnxWorker {
    fn analyze(&mut self, image: &RgbImage) -> Result<Vec<Detected>, String> {
        let faces = detect(&mut self.detector, image)?;
        faces
            .into_iter()
            .filter(|f| large_enough(&f.bbox))
            .map(|f| {
                let aligned = align(image, &f.keypoints);
                Ok(Detected {
                    bbox: f.bbox,
                    embedding: embed(&mut self.recognizer, &aligned)?,
                })
            })
            .collect()
    }
}

#[derive(Debug, Clone)]
struct Candidate {
    score: f32,
    bbox: [f32; 4],
    keypoints: [[f32; 2]; 5],
}

fn large_enough(b: &[f32; 4]) -> bool {
    (b[2] - b[0]).min(b[3] - b[1]) >= MIN_FACE_PX
}

/// RGB を `(x − 127.5) / std` にした、`1×3×side×side` の入力。画像は左上に置き、余白は黒。
fn blob(image: &RgbImage, side: u32, std: f32) -> Result<Tensor<f32>, String> {
    let n = (side * side) as usize;
    let mut data = vec![(0.0 - 127.5) / std; 3 * n];
    for (x, y, p) in image.enumerate_pixels() {
        for c in 0..3 {
            data[c * n + (y * side + x) as usize] = (f32::from(p[c]) - 127.5) / std;
        }
    }
    Tensor::from_array(([1usize, 3, side as usize, side as usize], data)).map_err(|e| e.to_string())
}

fn detect(session: &mut Session, image: &RgbImage) -> Result<Vec<Candidate>, String> {
    let scale = DET_SIDE as f32 / image.width().max(image.height()) as f32;
    let fit = |v: u32| ((v as f32 * scale).round() as u32).clamp(1, DET_SIDE);
    let small = imageops::resize(
        image,
        fit(image.width()),
        fit(image.height()),
        imageops::FilterType::Triangle,
    );
    let input = blob(&small, DET_SIDE, 128.0)?;
    let outputs = session
        .run(ort::inputs![input])
        .map_err(|e| e.to_string())?;
    if outputs.len() != STRIDES.len() * 3 {
        return Err("検出モデルの出力が想定と異なります".into());
    }
    let mut found = Vec::new();
    for (level, stride) in STRIDES.into_iter().enumerate() {
        let tensor = |i: usize| {
            outputs[i]
                .try_extract_tensor::<f32>()
                .map(|(_, data)| data)
                .map_err(|e| e.to_string())
        };
        // 順に、全ストライドのスコア、枠、5 点
        let (scores, boxes, points) = (
            tensor(level)?,
            tensor(level + STRIDES.len())?,
            tensor(level + STRIDES.len() * 2)?,
        );
        decode_level(stride, scores, boxes, points, scale, &mut found)?;
    }
    Ok(suppress_overlaps(found))
}

/// 1 つのストライドの出力を、元の画像の座標の候補にする。1 マスに候補は 2 個。
fn decode_level(
    stride: usize,
    scores: &[f32],
    boxes: &[f32],
    points: &[f32],
    scale: f32,
    out: &mut Vec<Candidate>,
) -> Result<(), String> {
    let side = DET_SIDE as usize / stride;
    if scores.len() != side * side * 2
        || boxes.len() != scores.len() * 4
        || points.len() != scores.len() * 10
    {
        return Err("検出モデルの出力が想定と異なります".into());
    }
    let st = stride as f32;
    for (i, &score) in scores.iter().enumerate() {
        if score < SCORE_THRESHOLD {
            continue;
        }
        let cell = i / 2;
        let (cx, cy) = (
            ((cell % side) * stride) as f32,
            ((cell / side) * stride) as f32,
        );
        // 値は、マスの位置からの距離(ストライドが単位)
        let bbox = [
            (cx - boxes[i * 4] * st) / scale,
            (cy - boxes[i * 4 + 1] * st) / scale,
            (cx + boxes[i * 4 + 2] * st) / scale,
            (cy + boxes[i * 4 + 3] * st) / scale,
        ];
        let mut keypoints = [[0.0; 2]; 5];
        for (j, point) in keypoints.iter_mut().enumerate() {
            *point = [
                (cx + points[i * 10 + 2 * j] * st) / scale,
                (cy + points[i * 10 + 2 * j + 1] * st) / scale,
            ];
        }
        out.push(Candidate {
            score,
            bbox,
            keypoints,
        });
    }
    Ok(())
}

fn iou(a: &[f32; 4], b: &[f32; 4]) -> f32 {
    let w = (a[2].min(b[2]) - a[0].max(b[0])).max(0.0);
    let h = (a[3].min(b[3]) - a[1].max(b[1])).max(0.0);
    let inter = w * h;
    let union = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter;
    if union > 0.0 { inter / union } else { 0.0 }
}

/// スコアの高い順に残し、重なりが大きい候補を除く。
fn suppress_overlaps(mut found: Vec<Candidate>) -> Vec<Candidate> {
    found.sort_by(|a, b| b.score.total_cmp(&a.score));
    let mut keep: Vec<Candidate> = Vec::new();
    for c in found {
        if keep.iter().all(|k| iou(&c.bbox, &k.bbox) < NMS_IOU) {
            keep.push(c);
        }
    }
    keep
}

/// 5 点を基準位置へ合わせる相似変換(最小二乗)を求め、112×112 に切り出す。
fn align(image: &RgbImage, keypoints: &[[f32; 2]; 5]) -> RgbImage {
    let mean = |p: &[[f32; 2]; 5]| {
        [
            p.iter().map(|v| v[0]).sum::<f32>() / 5.0,
            p.iter().map(|v| v[1]).sum::<f32>() / 5.0,
        ]
    };
    let (src, dst) = (mean(keypoints), mean(&TEMPLATE));
    let (mut a, mut b, mut norm) = (0.0f32, 0.0f32, 0.0f32);
    for (k, t) in keypoints.iter().zip(&TEMPLATE) {
        let (x, y) = (k[0] - src[0], k[1] - src[1]);
        let (u, v) = (t[0] - dst[0], t[1] - dst[1]);
        a += x * u + y * v;
        b += x * v - y * u;
        norm += x * x + y * y;
    }
    let norm = norm.max(f32::EPSILON);
    let (a, b) = (a / norm, b / norm);
    let det = (a * a + b * b).max(f32::EPSILON);
    // 出力の各画素に対応する元の位置を、逆変換で求める
    RgbImage::from_fn(REC_SIDE, REC_SIDE, |dx, dy| {
        let (u, v) = (dx as f32 - dst[0], dy as f32 - dst[1]);
        let x = (a * u + b * v) / det + src[0];
        let y = (-b * u + a * v) / det + src[1];
        imageops::interpolate_bilinear(image, x, y).unwrap_or(image::Rgb([0, 0, 0]))
    })
}

fn embed(session: &mut Session, face: &RgbImage) -> Result<Box<Embedding>, String> {
    let input = blob(face, REC_SIDE, 127.5)?;
    let outputs = session
        .run(ort::inputs![input])
        .map_err(|e| e.to_string())?;
    let (_, raw) = outputs[0]
        .try_extract_tensor::<f32>()
        .map_err(|e| e.to_string())?;
    normalize(raw)
}

fn normalize(raw: &[f32]) -> Result<Box<Embedding>, String> {
    let mut e: Box<Embedding> = Box::new(
        <Embedding>::try_from(raw).map_err(|_| "認識モデルの出力が想定と異なります".to_string())?,
    );
    debug_assert_eq!(e.len(), DIM);
    let norm = e.iter().map(|v| v * v).sum::<f32>().sqrt();
    if !norm.is_finite() || norm <= 0.0 {
        return Err("顔の特徴量を計算できません".into());
    }
    e.iter_mut().for_each(|v| *v /= norm);
    Ok(e)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decodes_a_candidate_back_to_image_coordinates() {
        let side = 640 / 32;
        let n = side * side * 2;
        let mut scores = vec![0.0; n];
        let mut boxes = vec![0.0; n * 4];
        let mut points = vec![0.0; n * 10];
        // 3 行目・5 列目のマスの、2 番目の候補
        let i = (2 * side + 4) * 2 + 1;
        scores[i] = 0.9;
        boxes[i * 4..i * 4 + 4].copy_from_slice(&[1.0, 1.0, 2.0, 2.0]);
        points[i * 10..i * 10 + 2].copy_from_slice(&[0.5, -0.5]);
        let mut out = Vec::new();
        decode_level(32, &scores, &boxes, &points, 0.5, &mut out).unwrap();
        assert_eq!(out.len(), 1);
        assert_eq!(out[0].bbox, [192.0, 64.0, 384.0, 256.0]);
        assert_eq!(out[0].keypoints[0], [288.0, 96.0]);
    }

    #[test]
    fn rejects_unexpected_output_shapes() {
        let mut out = Vec::new();
        assert!(decode_level(32, &[0.0; 4], &[0.0; 16], &[0.0; 40], 1.0, &mut out).is_err());
    }

    #[test]
    fn removes_overlapping_candidates() {
        let c = |score, x: f32| Candidate {
            score,
            bbox: [x, 0.0, x + 100.0, 100.0],
            keypoints: [[0.0; 2]; 5],
        };
        let kept = suppress_overlaps(vec![c(0.6, 5.0), c(0.9, 0.0), c(0.7, 300.0)]);
        assert_eq!(
            kept.iter().map(|k| k.score).collect::<Vec<_>>(),
            vec![0.9, 0.7]
        );
    }

    #[test]
    fn small_faces_are_excluded() {
        assert!(large_enough(&[0.0, 0.0, 40.0, 60.0]));
        assert!(!large_enough(&[0.0, 0.0, 39.0, 60.0]));
    }

    #[test]
    fn alignment_with_template_points_keeps_pixels() {
        let img = RgbImage::from_fn(112, 112, |x, y| image::Rgb([x as u8, y as u8, 0]));
        let aligned = align(&img, &TEMPLATE);
        let (p, q) = (aligned.get_pixel(50, 60), img.get_pixel(50, 60));
        assert!(p[0].abs_diff(q[0]) <= 1 && p[1].abs_diff(q[1]) <= 1);
    }

    #[test]
    fn normalizes_to_unit_length() {
        let e = normalize(&vec![2.0; DIM]).unwrap();
        assert!((e.iter().map(|v| v * v).sum::<f32>() - 1.0).abs() < 1e-5);
        assert!(normalize(&vec![0.0; DIM]).is_err());
        assert!(normalize(&[1.0; 3]).is_err());
    }
}
