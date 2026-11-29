//! ControlNet の参照画像(入力画像)の取り込みと保管(docs/10-assist-features.md §6)。
//!
//! - 取り込み時に PNG へ再エンコードして `{images_dir}/inputs/<uuid>.png` に保存する
//!   (メタデータを除去し、元ファイルが後で消えても「この設定で生成」で再現できるようにする)。
//! - `params_json` には保存先からの相対パス(`inputs/<uuid>.png`)だけを持つ。
//! - ファイルを読むときは、相対パスが `is_valid_input_path` を満たすものだけを保存先に結合する。

use std::cmp::Ordering;
use std::io::Cursor;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use image::{ImageFormat, ImageReader};
use serde::Serialize;

use crate::AppPaths;
use crate::db::Db;
use crate::domain::params::is_valid_input_path;
use crate::error::{AppError, AppResult};
use crate::services::heic;
use crate::services::images::ImageService;
use crate::services::jobs::join_rel;
use crate::services::settings;

/// 取り込める元ファイルの最大サイズ。
pub const MAX_INPUT_BYTES: u64 = 20 * 1024 * 1024;
/// 取り込める画像の長辺の上限(px)。
pub const MAX_INPUT_SIDE: u32 = 8192;

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct InputImage {
    /// 画像保存先からの相対パス(`GenerationParams.controlnet.units[].image` に入れる)。
    pub path: String,
    /// 絶対パス(フロントが `convertFileSrc` で表示する)。
    pub file_path: String,
    pub width: u32,
    pub height: u32,
}

fn invalid(msg: &str) -> AppError {
    AppError::validation("image", msg)
}

/// 画像を検証し、PNG に再エンコードして `(PNG, 幅, 高さ)` を返す。
fn normalize_to_png(bytes: &[u8]) -> AppResult<(Vec<u8>, u32, u32)> {
    if bytes.len() as u64 > MAX_INPUT_BYTES {
        return Err(invalid("画像のサイズが大きすぎます(20MB まで)"));
    }
    // HEIC は `image` では読めないため、専用のデコーダで PNG に変換する(docs/43 §13.1)
    if heic::is_heic(bytes) {
        let (w, h) = heic::dimensions(bytes).map_err(|_| invalid("HEIC を読み込めません"))?;
        if w == 0 || h == 0 || w.max(h) > MAX_INPUT_SIDE {
            return Err(invalid("画像の長辺は 8192px までです"));
        }
        let img = heic::decode(bytes, u64::from(MAX_INPUT_SIDE) * u64::from(MAX_INPUT_SIDE))
            .map_err(|_| invalid("HEIC を読み込めません"))?;
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .map_err(|e| AppError::Storage(e.to_string()))?;
        return Ok((out, w, h));
    }
    // 先に寸法だけ読み、巨大な画像は展開せずに断る
    let reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| invalid("画像を読み込めません"))?;
    let (w, h) = reader
        .into_dimensions()
        .map_err(|_| invalid("PNG・JPEG・WebP・HEIC のいずれかの画像を選択してください"))?;
    if w == 0 || h == 0 || w.max(h) > MAX_INPUT_SIDE {
        return Err(invalid("画像の長辺は 8192px までです"));
    }
    let img = image::load_from_memory(bytes)
        .map_err(|_| invalid("PNG・JPEG・WebP・HEIC のいずれかの画像を選択してください"))?;
    let mut out = Vec::new();
    img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| AppError::Storage(e.to_string()))?;
    Ok((out, w, h))
}

/// 検証済みの相対パスを絶対パスにする。不正なパスは `VALIDATION`。
pub(crate) fn input_abs(root: &Path, rel: &str) -> AppResult<PathBuf> {
    if !is_valid_input_path(rel) {
        return Err(invalid("参照画像のパスが不正です"));
    }
    Ok(join_rel(root, rel))
}

/// Inpaint の画像とマスクが使えるか確認する(投入時。docs/13 §3.2)。
/// 存在、縦横の一致、描き直す範囲(白)が 1 画素以上あること。
pub(crate) async fn check_inpaint(root: PathBuf, image: &str, mask: &str) -> AppResult<()> {
    let (image_abs, mask_abs) = (input_abs(&root, image)?, input_abs(&root, mask)?);
    let (image_rel, mask_rel) = (image.to_owned(), mask.to_owned());
    tokio::task::spawn_blocking(move || {
        let dims = ImageReader::open(&image_abs)
            .map_err(|_| AppError::ImageNotFound(format!("参照画像がありません: {image_rel}")))?
            .with_guessed_format()
            .map_err(|e| AppError::Storage(e.to_string()))?
            .into_dimensions()
            .map_err(|e| AppError::Storage(e.to_string()))?;
        let m = ImageReader::open(&mask_abs)
            .map_err(|_| AppError::ImageNotFound(format!("マスクがありません: {mask_rel}")))?
            .with_guessed_format()
            .map_err(|e| AppError::Storage(e.to_string()))?
            .decode()
            .map_err(|e| AppError::Storage(e.to_string()))?
            .to_luma8();
        if m.dimensions() != dims {
            return Err(AppError::validation(
                "inpaint.mask",
                "マスクと参照画像の大きさが違います。マスクを描き直してください",
            ));
        }
        if m.pixels().all(|p| p.0[0] == 0) {
            return Err(AppError::validation(
                "inpaint.mask",
                "描き直す範囲がありません。マスクを塗ってください",
            ));
        }
        Ok(())
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
}

/// 参照画像のバイト列を読む。無ければ `IMAGE_NOT_FOUND`。
pub(crate) async fn read_input(root: PathBuf, rel: String) -> AppResult<Vec<u8>> {
    let path = input_abs(&root, &rel)?;
    tokio::task::spawn_blocking(move || {
        std::fs::read(&path).map_err(|e| {
            if e.kind() == std::io::ErrorKind::NotFound {
                AppError::ImageNotFound(format!("参照画像がありません: {rel}"))
            } else {
                AppError::Storage(format!("{}: {e}", path.display()))
            }
        })
    })
    .await
    .map_err(|e| AppError::internal(e.to_string()))?
}

/// マスク画像を検証し、グレースケール PNG にして `(PNG, 幅, 高さ)` を返す。
fn normalize_mask(bytes: &[u8]) -> AppResult<(Vec<u8>, u32, u32)> {
    if bytes.len() as u64 > MAX_INPUT_BYTES {
        return Err(invalid("マスクのサイズが大きすぎます(20MB まで)"));
    }
    let (w, h) = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|_| invalid("マスクを読み込めません"))?
        .into_dimensions()
        .map_err(|_| invalid("マスクを読み込めません"))?;
    if w == 0 || h == 0 || w.max(h) > MAX_INPUT_SIDE {
        return Err(invalid("画像の長辺は 8192px までです"));
    }
    let gray = image::load_from_memory(bytes)
        .map_err(|_| invalid("マスクを読み込めません"))?
        .to_luma8();
    let mut out = Vec::new();
    gray.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
        .map_err(|e| AppError::Storage(e.to_string()))?;
    Ok((out, w, h))
}

/// 正規化した PNG を `inputs/` に保存する(同期)。
fn store(root: &Path, bytes: &[u8]) -> AppResult<InputImage> {
    let (png, width, height) = normalize_to_png(bytes)?;
    store_png(root, png, width, height)
}

fn store_png(root: &Path, png: Vec<u8>, width: u32, height: u32) -> AppResult<InputImage> {
    let rel = format!("inputs/{}.png", uuid::Uuid::now_v7());
    let abs = join_rel(root, &rel);
    if let Some(parent) = abs.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| AppError::Storage(format!("{}: {e}", parent.display())))?;
    }
    std::fs::write(&abs, &png).map_err(|e| AppError::Storage(format!("{}: {e}", abs.display())))?;
    Ok(InputImage {
        path: rel,
        file_path: abs.to_string_lossy().into_owned(),
        width,
        height,
    })
}

/// 1 回のドロップで取り込む枚数の上限(docs/55 §3.3)。
pub const MAX_DROP_IMAGES: usize = 100;

/// ドロップされたファイルの一時保持(docs/55 §3.2)。メモリのみ・直近の 1 回分だけ。
/// パスはここから外(フロントエンド)へ出さない。
#[derive(Default)]
pub struct DropHolder {
    state: Mutex<DropState>,
}

#[derive(Default)]
struct DropState {
    accepting: bool,
    pending: Option<(String, Vec<PathBuf>)>,
}

impl DropHolder {
    fn lock(&self) -> MutexGuard<'_, DropState> {
        // 保持するのは単純な値だけで、途中で壊れる状態は無いので、毒化していても使い続ける
        self.state.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// 受け付けの開始・終了。終了すると、保持しているパスを破棄する。
    pub fn set_accepting(&self, on: bool) {
        let mut s = self.lock();
        s.accepting = on;
        if !on {
            s.pending = None;
        }
    }

    pub fn accepting(&self) -> bool {
        self.lock().accepting
    }

    /// ドロップされたパスを保持して `dropId` を返す。受け付けていないとき・空のときは保持しない。
    pub fn hold(&self, paths: Vec<PathBuf>) -> Option<String> {
        let mut s = self.lock();
        if !s.accepting || paths.is_empty() {
            return None;
        }
        let id = uuid::Uuid::now_v7().to_string();
        s.pending = Some((id.clone(), paths));
        Some(id)
    }

    /// 保持しているパスを取り出す(1 回限り)。古い・不明な `dropId` は `VALIDATION`。
    pub fn take(&self, drop_id: &str) -> AppResult<Vec<PathBuf>> {
        let mut s = self.lock();
        match s.pending.take() {
            Some((id, paths)) if id == drop_id => Ok(paths),
            other => {
                s.pending = other;
                Err(AppError::validation(
                    "dropId",
                    "ドロップした内容が見つかりません。もう一度ドロップしてください",
                ))
            }
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropFailure {
    /// ファイル名だけ(フォルダのパスは含めない)。
    pub name: String,
    pub message: String,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DropImport {
    pub images: Vec<InputImage>,
    pub failed: Vec<DropFailure>,
    /// 飛ばしたフォルダの数。
    pub folders: usize,
    /// 上限のため取り込まなかったファイルの数。
    pub overflow: usize,
}

/// 数字の並びを数の大きさで比べる、大文字・小文字を区別しない比較(`2.png` < `10.png`)。
fn natural_cmp(a: &str, b: &str) -> Ordering {
    fn digits(s: &mut std::iter::Peekable<std::str::Chars<'_>>) -> String {
        let mut out = String::new();
        while let Some(c) = s.next_if(char::is_ascii_digit) {
            out.push(c);
        }
        out
    }
    let (mut x, mut y) = (a.chars().peekable(), b.chars().peekable());
    loop {
        let (Some(&c), Some(&d)) = (x.peek(), y.peek()) else {
            return x.peek().is_some().cmp(&y.peek().is_some()).then(a.cmp(b));
        };
        let ord = if c.is_ascii_digit() && d.is_ascii_digit() {
            let (m, n) = (digits(&mut x), digits(&mut y));
            let (m, n) = (m.trim_start_matches('0'), n.trim_start_matches('0'));
            m.len().cmp(&n.len()).then_with(|| m.cmp(n))
        } else {
            x.next();
            y.next();
            c.to_lowercase().cmp(d.to_lowercase())
        };
        if ord != Ordering::Equal {
            return ord;
        }
    }
}

fn file_name(path: &Path) -> String {
    path.file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 取り込み元のファイルを読む(大きすぎるものは読まずに断る)。
fn read_source(src: &Path) -> AppResult<Vec<u8>> {
    let storage = |e: std::io::Error| AppError::Storage(format!("{}: {e}", src.display()));
    if std::fs::metadata(src).map_err(storage)?.len() > MAX_INPUT_BYTES {
        return Err(invalid("画像のサイズが大きすぎます(20MB まで)"));
    }
    std::fs::read(src).map_err(storage)
}

/// ドロップされたパスを、ファイル名の順に `max` 枚まで取り込む(同期)。
/// 1 件の失敗では止めない。失敗とフォルダは枚数に数えない。
fn import_dropped(root: &Path, mut paths: Vec<PathBuf>, max: usize) -> DropImport {
    paths.sort_by(|a, b| natural_cmp(&file_name(a), &file_name(b)));
    let max = max.clamp(1, MAX_DROP_IMAGES);
    let mut out = DropImport::default();
    for path in paths {
        if path.is_dir() {
            out.folders += 1;
        } else if out.images.len() >= max {
            out.overflow += 1;
        } else {
            match read_source(&path).and_then(|bytes| store(root, &bytes)) {
                Ok(img) => out.images.push(img),
                Err(e) => out.failed.push(DropFailure {
                    name: file_name(&path),
                    // 保存・読み込みのエラーはパスを含むので、そのまま返さない
                    message: match e {
                        AppError::Validation { message, .. } => message,
                        _ => "ファイルを読み込めないか、保存できません".to_owned(),
                    },
                }),
            }
        }
    }
    out
}

pub struct InputService {
    db: Db,
    paths: AppPaths,
    images: Arc<ImageService>,
    pub drops: DropHolder,
}

impl InputService {
    pub fn new(db: Db, paths: AppPaths, images: Arc<ImageService>) -> Arc<Self> {
        Arc::new(Self {
            db,
            paths,
            images,
            drops: DropHolder::default(),
        })
    }

    /// 保持しているドロップを取り込む(docs/55 §3.3)。
    pub async fn import_drop(&self, drop_id: &str, max: usize) -> AppResult<DropImport> {
        let root = self.root().await?;
        let paths = self.drops.take(drop_id)?;
        tokio::task::spawn_blocking(move || import_dropped(&root, paths, max))
            .await
            .map_err(|e| AppError::internal(e.to_string()))
    }

    async fn root(&self) -> AppResult<PathBuf> {
        let s = self.db.call(|c| settings::load(c)).await?;
        Ok(self.paths.resolve_images_dir(&s))
    }

    async fn import_bytes(&self, bytes: Vec<u8>) -> AppResult<InputImage> {
        let root = self.root().await?;
        tokio::task::spawn_blocking(move || store(&root, &bytes))
            .await
            .map_err(|e| AppError::internal(e.to_string()))?
    }

    /// ファイル選択ダイアログで選ばれたファイルを取り込む(パスは Rust 側のダイアログ由来)。
    pub async fn import_file(&self, src: PathBuf) -> AppResult<InputImage> {
        let bytes = tokio::task::spawn_blocking(move || read_source(&src))
            .await
            .map_err(|e| AppError::internal(e.to_string()))??;
        self.import_bytes(bytes).await
    }

    /// マスクエディタが描いた PNG を、グレースケールに正規化して保存する(docs/13 §3.4)。
    pub async fn save_mask(&self, bytes: Vec<u8>) -> AppResult<InputImage> {
        let root = self.root().await?;
        tokio::task::spawn_blocking(move || {
            let (png, w, h) = normalize_mask(&bytes)?;
            store_png(&root, png, w, h)
        })
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
    }

    /// ギャラリーの画像を参照画像として取り込む。
    pub async fn import_gallery(&self, image_id: &str) -> AppResult<InputImage> {
        let path = self.images.original_path(image_id).await?;
        self.import_file(path).await
    }

    /// 参照画像のバイト列を読む(画像のタグ付けなど。無ければ `IMAGE_NOT_FOUND`)。
    pub async fn read(&self, rel: &str) -> AppResult<Vec<u8>> {
        let root = self.root().await?;
        read_input(root, rel.to_owned()).await
    }

    /// 既存の参照画像の情報(存在確認を兼ねる)。
    pub async fn get(&self, rel: &str) -> AppResult<InputImage> {
        let root = self.root().await?;
        let abs = input_abs(&root, rel)?;
        let rel_owned = rel.to_owned();
        tokio::task::spawn_blocking(move || {
            let (width, height) = ImageReader::open(&abs)
                .map_err(|_| AppError::ImageNotFound(format!("参照画像がありません: {rel_owned}")))?
                .with_guessed_format()
                .map_err(|e| AppError::Storage(e.to_string()))?
                .into_dimensions()
                .map_err(|e| AppError::Storage(e.to_string()))?;
            Ok(InputImage {
                path: rel_owned,
                file_path: abs.to_string_lossy().into_owned(),
                width,
                height,
            })
        })
        .await
        .map_err(|e| AppError::internal(e.to_string()))?
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::services::thumbs::png_bytes;

    fn temp_root() -> PathBuf {
        std::env::temp_dir().join(format!("gazooo-inputs-{}", uuid::Uuid::now_v7()))
    }

    fn jpeg_bytes(w: u32, h: u32) -> Vec<u8> {
        let img = image::DynamicImage::new_rgb8(w, h);
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Jpeg)
            .unwrap();
        out
    }

    #[test]
    fn webp_reference_is_normalized_to_png() {
        // docs/43 §9: WebP も取り込め、保存は PNG にそろう(拡張子ではなく中身で判定)
        let webp = webp::Encoder::from_rgb(&[200u8; 16 * 8 * 3], 16, 8).encode(80.0);
        let (png, w, h) = normalize_to_png(&webp).unwrap();
        assert_eq!((w, h), (16, 8));
        assert_eq!(&png[1..4], b"PNG");
    }

    #[test]
    fn stores_png_under_inputs_with_relative_path() {
        let root = temp_root();
        let img = store(&root, &png_bytes(300, 200)).unwrap();
        assert!(is_valid_input_path(&img.path), "{}", img.path);
        assert_eq!((img.width, img.height), (300, 200));
        let saved = std::fs::read(join_rel(&root, &img.path)).unwrap();
        assert_eq!(&saved[..4], b"\x89PNG");
        assert_eq!(img.file_path, join_rel(&root, &img.path).to_string_lossy());
        let _ = std::fs::remove_dir_all(&root);
    }

    fn mask_png(w: u32, h: u32, white: &[(u32, u32)]) -> Vec<u8> {
        let mut img = image::GrayImage::new(w, h);
        for &(x, y) in white {
            img.put_pixel(x, y, image::Luma([255]));
        }
        let mut out = Vec::new();
        img.write_to(&mut Cursor::new(&mut out), ImageFormat::Png)
            .unwrap();
        out
    }

    #[test]
    fn mask_is_normalized_to_grayscale_png() {
        // RGBA(エディタの出力を想定)でも、グレースケール PNG として保存される
        let mut rgba = image::RgbaImage::new(8, 4);
        rgba.put_pixel(1, 1, image::Rgba([255, 255, 255, 255]));
        let mut bytes = Vec::new();
        rgba.write_to(&mut Cursor::new(&mut bytes), ImageFormat::Png)
            .unwrap();
        let (png, w, h) = normalize_mask(&bytes).unwrap();
        assert_eq!((w, h), (8, 4));
        let back = image::load_from_memory(&png).unwrap();
        assert_eq!(back.color(), image::ColorType::L8);
        assert_eq!(back.to_luma8().get_pixel(1, 1).0[0], 255);
        assert_eq!(normalize_mask(b"nope").unwrap_err().code(), "VALIDATION");
    }

    #[tokio::test]
    async fn check_inpaint_requires_matching_size_and_a_painted_area() {
        let root = temp_root();
        let img = store(&root, &png_bytes(16, 16)).unwrap();
        let ok = store_mask(&root, &mask_png(16, 16, &[(3, 3)]));
        check_inpaint(root.clone(), &img.path, &ok).await.unwrap();

        let blank = store_mask(&root, &mask_png(16, 16, &[]));
        let e = check_inpaint(root.clone(), &img.path, &blank)
            .await
            .unwrap_err();
        assert_eq!(e.code(), "VALIDATION");

        let wrong = store_mask(&root, &mask_png(8, 16, &[(1, 1)]));
        let e = check_inpaint(root.clone(), &img.path, &wrong)
            .await
            .unwrap_err();
        assert_eq!(e.code(), "VALIDATION");

        let e = check_inpaint(root.clone(), &img.path, "inputs/missing.png")
            .await
            .unwrap_err();
        assert_eq!(e.code(), "IMAGE_NOT_FOUND");
        let _ = std::fs::remove_dir_all(&root);
    }

    fn store_mask(root: &Path, bytes: &[u8]) -> String {
        let (png, w, h) = normalize_mask(bytes).unwrap();
        store_png(root, png, w, h).unwrap().path
    }

    #[test]
    fn jpeg_is_reencoded_as_png() {
        let root = temp_root();
        let img = store(&root, &jpeg_bytes(64, 48)).unwrap();
        let saved = std::fs::read(join_rel(&root, &img.path)).unwrap();
        assert_eq!(&saved[..4], b"\x89PNG");
        assert_eq!((img.width, img.height), (64, 48));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn rejects_non_images_and_oversized_input() {
        for bad in [
            &b"not an image"[..],
            &[][..],
            &b"GIF89a\x01\x00\x01\x00"[..],
        ] {
            let e = normalize_to_png(bad).unwrap_err();
            assert_eq!(e.code(), "VALIDATION");
        }
        let huge = vec![0u8; (MAX_INPUT_BYTES + 1) as usize];
        assert_eq!(normalize_to_png(&huge).unwrap_err().code(), "VALIDATION");
    }

    #[test]
    fn rejects_images_with_too_long_side() {
        // 長辺が上限を超える正当な PNG(1 行だけなのでデータは小さい)
        let e = normalize_to_png(&png_bytes(MAX_INPUT_SIDE + 8, 1)).unwrap_err();
        assert_eq!(e.code(), "VALIDATION");
        assert!(e.to_string().contains("8192"), "{e}");
        // 上限ちょうどは通る
        assert!(normalize_to_png(&png_bytes(MAX_INPUT_SIDE, 1)).is_ok());
    }

    #[test]
    fn invalid_paths_never_reach_the_filesystem() {
        let root = temp_root();
        for bad in ["../x.png", "inputs/../x.png", "x.png", "inputs\\a.png"] {
            assert_eq!(
                input_abs(&root, bad).unwrap_err().code(),
                "VALIDATION",
                "{bad}"
            );
        }
        assert!(input_abs(&root, "inputs/a.png").unwrap().starts_with(&root));
    }

    #[test]
    fn natural_order_compares_numbers_by_value() {
        let mut names = vec![
            "b.png",
            "10.png",
            "2.png",
            "A.png",
            "img10.png",
            "img9.png",
            "02.png",
        ];
        names.sort_by(|a, b| natural_cmp(a, b));
        assert_eq!(
            names,
            [
                "02.png",
                "2.png",
                "10.png",
                "A.png",
                "b.png",
                "img9.png",
                "img10.png"
            ]
        );
    }

    #[test]
    fn drop_holder_keeps_only_the_latest_drop_and_hands_it_out_once() {
        let holder = DropHolder::default();
        let paths = || vec![PathBuf::from("a.png")];
        assert!(
            holder.hold(paths()).is_none(),
            "受け付けていないときは保持しない"
        );
        holder.set_accepting(true);
        assert!(holder.hold(Vec::new()).is_none());
        let old = holder.hold(paths()).unwrap();
        let new = holder.hold(paths()).unwrap();
        assert_eq!(holder.take(&old).unwrap_err().code(), "VALIDATION");
        // 古い ID を断っても、直近の分は残る
        assert_eq!(holder.take(&new).unwrap(), paths());
        assert!(holder.take(&new).is_err(), "1 回限り");
        let id = holder.hold(paths()).unwrap();
        holder.set_accepting(false);
        assert!(holder.take(&id).is_err(), "受け付けの終了で破棄する");
    }

    #[test]
    fn dropped_files_are_imported_in_name_order_up_to_the_limit() {
        let root = temp_root();
        let src = temp_root();
        std::fs::create_dir_all(src.join("folder")).unwrap();
        let write = |name: &str, bytes: &[u8]| {
            std::fs::write(src.join(name), bytes).unwrap();
            src.join(name)
        };
        let paths = vec![
            write("10.png", &png_bytes(30, 10)),
            write("3.png", &png_bytes(20, 10)),
            write("1.txt", b"not an image"),
            write("2.png", &png_bytes(10, 10)),
            src.join("folder"),
            src.join("missing.png"),
        ];
        let r = import_dropped(&root, paths.clone(), 2);
        assert_eq!(
            r.images.iter().map(|i| i.width).collect::<Vec<_>>(),
            [10, 20]
        );
        assert_eq!((r.folders, r.overflow), (1, 2)); // 10.png と missing.png は上限の後
        assert_eq!(r.failed.len(), 1);
        assert_eq!(r.failed[0].name, "1.txt");

        let r = import_dropped(&root, paths, usize::MAX);
        assert_eq!((r.images.len(), r.overflow), (3, 0));
        let missing = r.failed.iter().find(|f| f.name == "missing.png").unwrap();
        assert!(
            !missing.message.contains(src.to_string_lossy().as_ref()),
            "パスを返さない: {}",
            missing.message
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&src);
    }

    #[tokio::test]
    async fn read_input_reports_missing_file() {
        let root = temp_root();
        let img = store(&root, &png_bytes(8, 8)).unwrap();
        assert!(
            !read_input(root.clone(), img.path.clone())
                .await
                .unwrap()
                .is_empty()
        );
        let e = read_input(root.clone(), "inputs/missing.png".into())
            .await
            .unwrap_err();
        assert_eq!(e.code(), "IMAGE_NOT_FOUND");
        let _ = std::fs::remove_dir_all(&root);
    }
}
