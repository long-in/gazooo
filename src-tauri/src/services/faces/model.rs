//! 顔の分類で使うファイルの取得(docs/53 §2.2・§13.1)。ONNX Runtime とモデル。
//!
//! どちらも配布が ZIP(NuGet のパッケージも ZIP)なので、取得して照合し、使うファイルだけを
//! 展開して、残りと ZIP は削除する。

use std::io::{Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tokio::sync::watch;

use crate::error::{AppError, AppResult};
use crate::services::models::download::{
    self, CancelMode, DownloadPolicy, Outcome, Phase, Progress, Request,
};

/// 空き容量の確認で、必要量に足す余裕。
const SPACE_MARGIN: u64 = 100 * 1024 * 1024;

#[derive(Debug, Clone)]
pub struct FileSpec {
    /// ZIP 内の場所。
    pub entry: String,
    /// 置くときの名前。
    pub name: String,
    pub size: u64,
    /// 小文字 16 進。
    pub sha256: String,
}

impl FileSpec {
    fn new(entry: &str, size: u64, sha256: &str) -> Self {
        Self {
            entry: entry.into(),
            name: entry.rsplit('/').next().unwrap_or(entry).into(),
            size,
            sha256: sha256.into(),
        }
    }
}

/// 取得する 1 つの ZIP と、そこから使うファイル。
#[derive(Debug, Clone)]
pub struct Archive {
    /// 取得中に置く名前。
    pub name: String,
    pub url: String,
    pub size: u64,
    pub sha256: String,
    pub files: Vec<FileSpec>,
}

impl Archive {
    /// ファイルがそろっているか(サイズだけを見る。内容は展開のときに照合済み)。
    pub fn installed(&self, dir: &Path) -> bool {
        self.files.iter().all(|f| {
            std::fs::metadata(dir.join(&f.name)).is_ok_and(|m| m.is_file() && m.len() == f.size)
        })
    }
}

/// 顔の分類に必要なもの一式。
#[derive(Debug, Clone)]
pub struct AssetSet {
    /// ONNX Runtime。`files[0]` がライブラリ。
    pub runtime: Archive,
    /// `files[0]` が検出、`files[1]` が認識のモデル。
    pub models: Archive,
}

impl AssetSet {
    /// ONNX Runtime は Microsoft の NuGet パッケージ、モデルは InsightFace `buffalo_l`。
    pub fn production() -> Self {
        let library = if cfg!(target_os = "macos") {
            FileSpec::new(
                "runtimes/osx-arm64/native/libonnxruntime.dylib",
                44_830_288,
                "83973572676032b4ba9418afed0b51f45599d35bb4e4628ca8ae1954c8362e31",
            )
        } else {
            FileSpec::new(
                "runtimes/win-x64/native/onnxruntime.dll",
                17_253_176,
                "0c42dc4e278f0968fdf9ebf1b1e54a74c657a9942e70803e453c91993451cf4c",
            )
        };
        Self {
            runtime: Archive {
                name: "onnxruntime.nupkg".into(),
                url: "https://api.nuget.org/v3-flatcontainer/microsoft.ml.onnxruntime/1.31.0/microsoft.ml.onnxruntime.1.31.0.nupkg"
                    .into(),
                size: 159_626_085,
                sha256: "7e35fdb4f5adb62f01e60798e2e5ed05108f5fbbe1cca03fbcc37903cf7c5e3b".into(),
                files: vec![library],
            },
            models: Archive {
                name: "buffalo_l.zip".into(),
                url: "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip"
                    .into(),
                size: 288_621_354,
                sha256: "80ffe37d8a5940d59a7384c201a2a38d4741f2f3c51eef46ebb28218a7b0ca2f".into(),
                files: vec![
                    FileSpec::new(
                        "det_10g.onnx",
                        16_923_827,
                        "5838f7fe053675b1c7a08b633df49e7af5495cee0493c7dcf6697200b85b5b91",
                    ),
                    FileSpec::new(
                        "w600k_r50.onnx",
                        174_383_860,
                        "4c06341c33c2ca1f86781dab0e829f88ad5b64be9fba56e56bc9ebdefc619e43",
                    ),
                ],
            },
        }
    }

    /// 取得元。NuGet と、GitHub のリリース(実体は `githubusercontent.com` へ転送される)。
    pub fn policy() -> DownloadPolicy {
        DownloadPolicy::with_hosts(vec![
            "api.nuget.org".into(),
            "github.com".into(),
            "githubusercontent.com".into(),
        ])
    }

    fn archives(&self) -> [&Archive; 2] {
        [&self.runtime, &self.models]
    }

    pub fn installed(&self, dir: &Path) -> bool {
        self.archives().iter().all(|a| a.installed(dir))
    }

    /// これから取得する量。
    pub fn pending_bytes(&self, dir: &Path) -> u64 {
        self.archives()
            .iter()
            .filter(|a| !a.installed(dir))
            .map(|a| a.size)
            .sum()
    }

    fn path(dir: &Path, archive: &Archive, index: usize) -> PathBuf {
        // ファイルの並びは、この型の定義で決まっている
        dir.join(archive.files.get(index).map_or("", |f| f.name.as_str()))
    }

    pub fn library_path(&self, dir: &Path) -> PathBuf {
        Self::path(dir, &self.runtime, 0)
    }

    pub fn detector_path(&self, dir: &Path) -> PathBuf {
        Self::path(dir, &self.models, 0)
    }

    pub fn recognizer_path(&self, dir: &Path) -> PathBuf {
        Self::path(dir, &self.models, 1)
    }
}

fn io_error(e: std::io::Error) -> AppError {
    if e.kind() == std::io::ErrorKind::StorageFull {
        AppError::models("MODELS_DISK_FULL", "ディスクの空き容量が足りません")
    } else {
        AppError::Storage(e.to_string())
    }
}

/// 足りないものを `dir` に置く。中止した場合、途中の ZIP は次の再開のために残す。
/// 進捗の `received` は、足りないもの全体に対する受信量。
pub async fn install(
    set: &AssetSet,
    policy: &DownloadPolicy,
    dir: &Path,
    cancel: &mut watch::Receiver<CancelMode>,
    on_progress: &mut (dyn FnMut(Progress) + Send),
) -> AppResult<Outcome> {
    tokio::fs::create_dir_all(dir).await.map_err(io_error)?;
    let missing: Vec<&Archive> = set
        .archives()
        .into_iter()
        .filter(|a| !a.installed(dir))
        .collect();
    let needed = missing
        .iter()
        .map(|a| a.size + a.files.iter().map(|f| f.size).sum::<u64>())
        .sum::<u64>()
        + SPACE_MARGIN;
    if fs4::available_space(dir).is_ok_and(|free| free < needed) {
        return Err(AppError::models(
            "MODELS_DISK_FULL",
            "ディスクの空き容量が足りません",
        ));
    }
    let mut before = 0;
    for archive in missing {
        let mut report = |p: Progress| {
            on_progress(Progress {
                received: before + p.received,
                ..p
            })
        };
        if let Outcome::Cancelled(mode) =
            install_archive(archive, policy, dir, cancel, &mut report).await?
        {
            return Ok(Outcome::Cancelled(mode));
        }
        before += archive.size;
    }
    Ok(Outcome::Done)
}

async fn install_archive(
    archive: &Archive,
    policy: &DownloadPolicy,
    dir: &Path,
    cancel: &mut watch::Receiver<CancelMode>,
    on_progress: &mut (dyn FnMut(Progress) + Send),
) -> AppResult<Outcome> {
    let file = dir.join(&archive.name);
    let part = dir.join(format!("{}.part", archive.name));

    // 前回、展開に失敗して ZIP が残っていれば、内容が正しいときだけ使う
    let mut have_archive = false;
    if file.is_file() {
        if download::sha256_file(&file).await? == archive.sha256 {
            have_archive = true;
        } else {
            tokio::fs::remove_file(&file).await.map_err(io_error)?;
        }
    }

    if !have_archive {
        let client = download::build_client(policy)?;
        let request = Request {
            url: &archive.url,
            part_path: &part,
            final_path: &file,
            size_bytes: archive.size,
            sha256: &archive.sha256,
        };
        if let Outcome::Cancelled(mode) =
            download::download(&client, policy, &request, cancel, on_progress).await?
        {
            if mode == CancelMode::Discard {
                let _ = tokio::fs::remove_file(&part).await;
            }
            return Ok(Outcome::Cancelled(mode));
        }
    }

    on_progress(Progress {
        phase: Phase::Verifying,
        received: archive.size,
        bytes_per_sec: None,
    });
    let (owned, dir_owned, file_owned) = (archive.clone(), dir.to_path_buf(), file.clone());
    tokio::task::spawn_blocking(move || extract(&owned, &file_owned, &dir_owned))
        .await
        .map_err(|e| AppError::internal(e.to_string()))??;
    let _ = tokio::fs::remove_file(&file).await;
    Ok(Outcome::Done)
}

/// ZIP から必要なファイルを展開する。照合に通ったものだけを、正式な名前で置く。
fn extract(archive: &Archive, file: &Path, dir: &Path) -> AppResult<()> {
    let broken = |e: String| {
        AppError::models(
            "MODELS_DOWNLOAD_FAILED",
            format!("取得した ZIP を展開できません: {e}"),
        )
    };
    let file = std::fs::File::open(file).map_err(io_error)?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| broken(e.to_string()))?;
    for spec in &archive.files {
        // 展開先の名前は固定値を使う(ZIP 内のパスは信用しない)
        let mut entry = zip
            .by_name(&spec.entry)
            .map_err(|e| broken(e.to_string()))?;
        let tmp: PathBuf = dir.join(format!("{}.tmp", spec.name));
        let result = write_verified(&mut entry, &tmp, spec)
            .and_then(|()| std::fs::rename(&tmp, dir.join(&spec.name)).map_err(io_error));
        if result.is_err() {
            let _ = std::fs::remove_file(&tmp);
        }
        result?;
    }
    Ok(())
}

fn write_verified(from: &mut impl Read, to: &Path, spec: &FileSpec) -> AppResult<()> {
    let mismatch = || {
        AppError::models(
            "MODELS_HASH_MISMATCH",
            "展開したファイルが想定と一致しないため、破棄しました",
        )
    };
    let mut out = std::fs::File::create(to).map_err(io_error)?;
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; 1024 * 1024];
    let mut written = 0u64;
    loop {
        let n = from.read(&mut buffer).map_err(io_error)?;
        if n == 0 {
            break;
        }
        written += n as u64;
        if written > spec.size {
            return Err(mismatch());
        }
        hasher.update(&buffer[..n]);
        out.write_all(&buffer[..n]).map_err(io_error)?;
    }
    out.sync_all().map_err(io_error)?;
    let hash: String = hasher
        .finalize()
        .as_slice()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    if written != spec.size || hash != spec.sha256 {
        return Err(mismatch());
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sha(data: &[u8]) -> String {
        Sha256::digest(data)
            .as_slice()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    }

    /// `entries` の ZIP を作り、`expected` を取り出す指定を返す。
    fn zipped(
        dir: &Path,
        name: &str,
        entries: &[(&str, &[u8])],
        expected: &[(&str, &[u8])],
    ) -> Archive {
        let path = dir.join(name);
        let mut zip = zip::ZipWriter::new(std::fs::File::create(&path).unwrap());
        for (entry, data) in entries {
            zip.start_file(*entry, zip::write::SimpleFileOptions::default())
                .unwrap();
            zip.write_all(data).unwrap();
        }
        zip.finish().unwrap();
        let bytes = std::fs::read(&path).unwrap();
        Archive {
            name: name.into(),
            url: "https://example.invalid/x.zip".into(),
            size: bytes.len() as u64,
            sha256: sha(&bytes),
            files: expected
                .iter()
                .map(|(entry, data)| FileSpec::new(entry, data.len() as u64, &sha(data)))
                .collect(),
        }
    }

    fn fixture(detector: &[u8]) -> (PathBuf, AssetSet) {
        let dir = std::env::temp_dir().join(format!("gazooo-faces-{}", uuid::Uuid::now_v7()));
        std::fs::create_dir_all(&dir).unwrap();
        let runtime = zipped(
            &dir,
            "runtime.nupkg",
            &[
                ("runtimes/x/native/lib.bin", b"library"),
                ("LICENSE", b"unused"),
            ],
            &[("runtimes/x/native/lib.bin", b"library")],
        );
        let models = zipped(
            &dir,
            "models.zip",
            &[
                ("det.onnx", detector),
                ("rec.onnx", b"recognizer"),
                ("genderage.onnx", b"unused"),
            ],
            &[("det.onnx", b"detector"), ("rec.onnx", b"recognizer")],
        );
        (dir, AssetSet { runtime, models })
    }

    #[test]
    fn extracts_only_the_listed_files_under_fixed_names() {
        let (dir, set) = fixture(b"detector");
        assert!(!set.installed(&dir));
        extract(&set.runtime, &dir.join("runtime.nupkg"), &dir).unwrap();
        assert_eq!(set.pending_bytes(&dir), set.models.size);
        extract(&set.models, &dir.join("models.zip"), &dir).unwrap();
        assert!(set.installed(&dir));
        assert_eq!(set.pending_bytes(&dir), 0);
        assert_eq!(set.library_path(&dir), dir.join("lib.bin"));
        assert_eq!(std::fs::read(set.library_path(&dir)).unwrap(), b"library");
        assert_eq!(
            std::fs::read(set.recognizer_path(&dir)).unwrap(),
            b"recognizer"
        );
        assert!(!dir.join("genderage.onnx").exists());
        assert!(!dir.join("LICENSE").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_a_file_with_different_content() {
        let (dir, set) = fixture(b"tampered");
        let err = extract(&set.models, &dir.join("models.zip"), &dir).unwrap_err();
        assert_eq!(err.code(), "MODELS_HASH_MISMATCH");
        assert!(!dir.join("det.onnx").exists());
        assert!(!dir.join("det.onnx.tmp").exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn reuses_verified_archives_without_downloading_and_removes_them() {
        let (dir, set) = fixture(b"detector");
        let (_tx, mut rx) = watch::channel(CancelMode::Run);
        let mut received = Vec::new();
        let outcome = install(&set, &AssetSet::policy(), &dir, &mut rx, &mut |p| {
            received.push(p.received)
        })
        .await
        .unwrap();
        assert_eq!(outcome, Outcome::Done);
        assert!(set.installed(&dir));
        assert!(!dir.join("runtime.nupkg").exists() && !dir.join("models.zip").exists());
        // 受信量は、2 つを通した合計
        assert_eq!(
            received,
            [set.runtime.size, set.runtime.size + set.models.size]
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn production_urls_are_allowed_by_the_policy() {
        let set = AssetSet::production();
        for archive in set.archives() {
            let url = reqwest::Url::parse(&archive.url).unwrap();
            assert!(AssetSet::policy().url_allowed(&url), "{url}");
            assert_eq!(archive.sha256.len(), 64);
            assert!(archive.files.iter().all(|f| f.sha256.len() == 64));
        }
    }

    /// 実際の配布元から取得する(約 450MB)。`cargo test -- --ignored` で手動実行する。
    #[tokio::test]
    #[ignore]
    async fn downloads_the_real_assets() {
        let dir = PathBuf::from(
            std::env::var("GAZOOO_FACE_MODELS").expect("GAZOOO_FACE_MODELS に置き場を指定"),
        );
        let set = AssetSet::production();
        let (_tx, mut rx) = watch::channel(CancelMode::Run);
        let outcome = install(&set, &AssetSet::policy(), &dir, &mut rx, &mut |_| {})
            .await
            .unwrap();
        assert_eq!(outcome, Outcome::Done);
        assert!(set.installed(&dir));
    }
}
