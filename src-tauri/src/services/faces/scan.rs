//! 対象フォルダの走査(docs/53 §4)。形式は拡張子ではなく中身で判定する。

use std::collections::HashSet;
use std::io::Read;
use std::path::{Path, PathBuf};

use image::ImageFormat;

use crate::error::{AppError, AppResult};
use crate::services::convert;
use crate::services::heic;

/// 解析できる画像の上限(§4)。
pub const MAX_IMAGES: usize = 10_000;
/// 走査するファイルの上限(画像以外を含む)。超えるフォルダは、一部を省略せずに断る。
const MAX_FILES: usize = 200_000;

#[derive(Debug)]
pub struct Scanned {
    pub dir: PathBuf,
    /// 画像と判定したファイル。上限を超える場合は、全てを数えるが、解析はできない。
    pub images: Vec<PathBuf>,
    /// 画像があるサブフォルダの数。
    pub sub_dirs: usize,
}

impl Scanned {
    pub fn too_many(&self) -> bool {
        self.images.len() > MAX_IMAGES
    }
}

/// 先頭のバイト列が、対応する画像の形式か。
fn is_image(head: &[u8]) -> bool {
    heic::is_heic(head)
        || matches!(
            image::guess_format(head),
            Ok(ImageFormat::WebP
                | ImageFormat::Png
                | ImageFormat::Jpeg
                | ImageFormat::Gif
                | ImageFormat::Bmp
                | ImageFormat::Tiff)
        )
}

fn head_is_image(path: &Path) -> bool {
    let mut head = [0u8; 64];
    std::fs::File::open(path)
        .and_then(|mut f| f.read(&mut head))
        .is_ok_and(|n| is_image(&head[..n]))
}

/// 再帰的に走査する。隠しフォルダとシンボリックリンクの先は辿らない。
pub fn scan(dir: &Path) -> AppResult<Scanned> {
    if !dir.is_absolute() || !dir.is_dir() {
        return Err(AppError::validation("inputDir", "対象のフォルダが不正です"));
    }
    let mut files = Vec::new();
    convert::walk(dir, 0, &mut files, MAX_FILES + 1);
    if files.len() > MAX_FILES {
        return Err(AppError::validation(
            "inputDir",
            "フォルダ内のファイルが多すぎます(20 万個まで)",
        ));
    }
    let images: Vec<PathBuf> = files.into_iter().filter(|p| head_is_image(p)).collect();
    let sub_dirs = images
        .iter()
        .filter_map(|p| p.parent())
        .filter(|parent| *parent != dir)
        .collect::<HashSet<_>>()
        .len();
    Ok(Scanned {
        dir: dir.to_path_buf(),
        images,
        sub_dirs,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG_HEAD: &[u8] = b"\x89PNG\r\n\x1a\n";

    #[test]
    fn finds_images_by_content_recursively() {
        let dir = std::env::temp_dir().join(format!("gazooo-faces-scan-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(dir.join("a/b")).unwrap();
        std::fs::create_dir_all(dir.join(".hidden")).unwrap();
        std::fs::write(dir.join("top.png"), PNG_HEAD).unwrap();
        std::fs::write(dir.join("a/b/renamed.dat"), b"\xff\xd8\xff\xe0").unwrap();
        std::fs::write(dir.join("a/not-an-image.jpg"), b"text").unwrap();
        // MP4 は HEIC と同じ ftyp の構造だが、画像にしない
        std::fs::write(
            dir.join("a/movie.mp4"),
            b"\0\0\0\x18ftypisom\0\0\x02\0isommp41",
        )
        .unwrap();
        std::fs::write(dir.join(".hidden/secret.png"), PNG_HEAD).unwrap();
        let found = scan(&dir).unwrap();
        let mut names: Vec<_> = found
            .images
            .iter()
            .map(|p| p.file_name().unwrap().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert_eq!(names, ["renamed.dat", "top.png"]);
        assert_eq!(found.sub_dirs, 1);
        assert!(!found.too_many());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_relative_or_missing_folders() {
        assert!(scan(Path::new("relative")).is_err());
        assert!(scan(&std::env::temp_dir().join("gazooo-no-such-folder")).is_err());
    }
}
