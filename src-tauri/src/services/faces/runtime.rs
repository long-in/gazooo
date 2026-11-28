//! Visual C++ ランタイムの確認(docs/53 §13.4、Q-461)。ランタイムは同梱しない。
//!
//! ONNX Runtime は、ランタイムを必要とする。無いか古い状態で読み込むと、アプリごと
//! 異常終了することがあるため、読み込む前に版を確認し、足りなければインストールを案内する。

use serde::Serialize;

/// 必要な版。取得する ONNX Runtime のビルドに使われたツールセット(14.44)以上。
const REQUIRED: (u16, u16) = (14, 44);
/// Microsoft の再頒布可能パッケージ(x64)。インストールには管理者権限が必要。
pub const INSTALLER_URL: &str = "https://aka.ms/vs/17/release/vc_redist.x64.exe";

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VcRuntime {
    pub ok: bool,
    /// 入っている版のうち、最も古いもの。足りないファイルがあれば `None`。
    pub found: Option<String>,
    pub required: String,
    pub installer_url: &'static str,
}

/// 各 DLL の版(`None` は、ファイルが無いか、版を読めない)から判定する。
fn judge(versions: &[Option<(u16, u16)>]) -> VcRuntime {
    let oldest = versions
        .iter()
        .copied()
        .collect::<Option<Vec<_>>>()
        .and_then(|v| v.into_iter().min());
    VcRuntime {
        ok: oldest.is_some_and(|v| v >= REQUIRED),
        found: oldest.map(|(major, minor)| format!("{major}.{minor}")),
        required: format!("{}.{}", REQUIRED.0, REQUIRED.1),
        installer_url: INSTALLER_URL,
    }
}

#[cfg(windows)]
pub fn check() -> VcRuntime {
    let versions: Vec<_> = [
        "msvcp140.dll",
        "msvcp140_1.dll",
        "vcruntime140.dll",
        "vcruntime140_1.dll",
    ]
    .iter()
    .map(|name| windows::system_dir().and_then(|dir| windows::file_version(&dir.join(name))))
    .collect();
    judge(&versions)
}

/// Windows 以外では、追加のランタイムは要らない。
#[cfg(not(windows))]
pub fn check() -> VcRuntime {
    VcRuntime {
        ok: true,
        ..judge(&[])
    }
}

#[cfg(windows)]
mod windows {
    use std::ffi::{OsString, c_void};
    use std::os::windows::ffi::{OsStrExt, OsStringExt};
    use std::path::{Path, PathBuf};

    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VS_FIXEDFILEINFO, VerQueryValueW,
    };
    use windows_sys::Win32::System::SystemInformation::GetSystemDirectoryW;

    fn wide(path: &Path) -> Vec<u16> {
        path.as_os_str().encode_wide().chain([0]).collect()
    }

    pub fn system_dir() -> Option<PathBuf> {
        let mut buffer = [0u16; 260];
        // SAFETY: バッファとその長さを渡している
        let len = unsafe { GetSystemDirectoryW(buffer.as_mut_ptr(), buffer.len() as u32) } as usize;
        (len > 0 && len < buffer.len()).then(|| PathBuf::from(OsString::from_wide(&buffer[..len])))
    }

    /// ファイルの版の、上位 2 つ。
    pub fn file_version(path: &Path) -> Option<(u16, u16)> {
        let name = wide(path);
        // SAFETY: `name` は NUL 終端。ハンドルの出力は使わないので null
        let size = unsafe { GetFileVersionInfoSizeW(name.as_ptr(), std::ptr::null_mut()) };
        if size == 0 {
            return None;
        }
        // 構造体として読むので、4 バイト境界にそろえる
        let mut data = vec![0u32; (size as usize).div_ceil(4)];
        // SAFETY: `data` は `size` バイト以上ある
        let read = unsafe {
            GetFileVersionInfoW(name.as_ptr(), 0, size, data.as_mut_ptr().cast::<c_void>())
        };
        if read == 0 {
            return None;
        }
        let root = [u16::from(b'\\'), 0];
        let mut info: *mut c_void = std::ptr::null_mut();
        let mut len = 0u32;
        // SAFETY: `data` は直前に読んだ版の情報。`info` は `data` の中を指す
        let found = unsafe {
            VerQueryValueW(
                data.as_ptr().cast::<c_void>(),
                root.as_ptr(),
                &mut info,
                &mut len,
            )
        };
        if found == 0 || info.is_null() || (len as usize) < size_of::<VS_FIXEDFILEINFO>() {
            return None;
        }
        // SAFETY: 長さを確認した。`data` はまだ生きている
        let fixed = unsafe { &*info.cast::<VS_FIXEDFILEINFO>() };
        Some((
            (fixed.dwFileVersionMS >> 16) as u16,
            (fixed.dwFileVersionMS & 0xffff) as u16,
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn requires_every_dll_to_be_new_enough() {
        assert!(judge(&[Some((14, 44)), Some((14, 50))]).ok);
        assert!(judge(&[Some((15, 0))]).ok);
        let old = judge(&[Some((14, 50)), Some((14, 29))]);
        assert!(!old.ok);
        assert_eq!(old.found.as_deref(), Some("14.29"));
        let missing = judge(&[Some((14, 50)), None]);
        assert!(!missing.ok);
        assert_eq!(missing.found, None);
        assert_eq!(missing.required, "14.44");
    }

    #[cfg(windows)]
    #[test]
    fn reads_the_version_of_a_system_dll() {
        let dir = windows::system_dir().unwrap();
        let (major, _) = windows::file_version(&dir.join("kernel32.dll")).unwrap();
        // 互換性の宣言がないプログラムには、システムの版が実際より小さく返ることがある
        assert!(major >= 6, "{major}");
        println!("vc runtime: {:?}", check().found);
        if let Some(found) = check().found {
            assert!(found.starts_with("14."), "{found}");
        }
        assert_eq!(windows::file_version(&dir.join("gazooo-no-such.dll")), None);
    }
}
