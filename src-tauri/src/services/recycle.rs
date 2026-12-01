//! Windows のゴミ箱へ移す。**ゴミ箱に入らない場合は、削除せずに失敗にする。**
//!
//! `trash` クレートは、削除の直前にゴミ箱へ入るかを確かめない。そのため、パスが長いファイルなどが、
//! 成功のまま完全に削除されることがある(docs/57 §12.2)。ここでは、削除の直前の通知で
//! `TSF_DELETE_RECYCLE_IF_POSSIBLE` がなければ中止する。

use std::cell::Cell;
use std::io;
use std::os::windows::ffi::OsStrExt;
use std::path::Path;
use std::rc::Rc;

use windows::Win32::Foundation::{E_ABORT, RPC_E_CHANGED_MODE};
use windows::Win32::System::Com::{
    CLSCTX_ALL, COINIT_APARTMENTTHREADED, COINIT_DISABLE_OLE1DDE, CoCreateInstance, CoInitializeEx,
    CoUninitialize,
};
use windows::Win32::UI::Shell::{
    FOF_ALLOWUNDO, FOF_NO_UI, FOF_WANTNUKEWARNING, FileOperation, IFileOperation,
    IFileOperationProgressSink, IFileOperationProgressSink_Impl, IShellItem,
    SHCreateItemFromParsingName, TSF_DELETE_RECYCLE_IF_POSSIBLE,
};
use windows::core::{HRESULT, PCWSTR, Ref, implement};

/// 削除の通知で分かったこと。
#[derive(Default)]
struct Seen {
    /// ゴミ箱に入らないため、中止した。
    refused: Cell<bool>,
    /// 削除が終わり、ゴミ箱の中の項目が通知された。
    recycled: Cell<bool>,
    failure: Cell<Option<HRESULT>>,
}

#[implement(IFileOperationProgressSink)]
struct Sink(Rc<Seen>);

#[allow(non_snake_case)] // COM のメソッド名
impl IFileOperationProgressSink_Impl for Sink_Impl {
    fn StartOperations(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn FinishOperations(&self, _: HRESULT) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreRenameItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostRenameItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreMoveItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostMoveItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreCopyItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostCopyItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
        _: HRESULT,
        _: Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn PreDeleteItem(&self, flags: u32, _: Ref<'_, IShellItem>) -> windows::core::Result<()> {
        if flags & TSF_DELETE_RECYCLE_IF_POSSIBLE.0 as u32 == 0 {
            self.0.refused.set(true);
            return Err(E_ABORT.into());
        }
        Ok(())
    }
    fn PostDeleteItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        result: HRESULT,
        created: Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        if result.is_err() {
            self.0.failure.set(Some(result));
        } else if created.is_some() {
            self.0.recycled.set(true);
        }
        Ok(())
    }
    fn PreNewItem(&self, _: u32, _: Ref<'_, IShellItem>, _: &PCWSTR) -> windows::core::Result<()> {
        Ok(())
    }
    fn PostNewItem(
        &self,
        _: u32,
        _: Ref<'_, IShellItem>,
        _: &PCWSTR,
        _: &PCWSTR,
        _: u32,
        _: HRESULT,
        _: Ref<'_, IShellItem>,
    ) -> windows::core::Result<()> {
        Ok(())
    }
    fn UpdateProgress(&self, _: u32, _: u32) -> windows::core::Result<()> {
        Ok(())
    }
    fn ResetTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn PauseTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
    fn ResumeTimer(&self) -> windows::core::Result<()> {
        Ok(())
    }
}

/// このスレッドの COM の初期化。自分で初期化した場合だけ、終了時に解放する。
struct Com(bool);

impl Com {
    fn init() -> io::Result<Self> {
        // SAFETY: 引数は固定。成功した呼び出しは Drop で対にする
        let result =
            unsafe { CoInitializeEx(None, COINIT_APARTMENTTHREADED | COINIT_DISABLE_OLE1DDE) };
        if result.is_ok() {
            Ok(Self(true))
        } else if result == RPC_E_CHANGED_MODE {
            // 別の方式で初期化済み。そのまま使える
            Ok(Self(false))
        } else {
            Err(io::Error::other(windows::core::Error::from(result)))
        }
    }
}

impl Drop for Com {
    fn drop(&mut self) {
        if self.0 {
            // SAFETY: init で成功した CoInitializeEx と対になる
            unsafe { CoUninitialize() };
        }
    }
}

/// シェルが受け付ける形(`\\?\` なし)の、終端付き UTF-16 にする。リンクの先は辿らない。
fn shell_name(path: &Path) -> io::Result<Vec<u16>> {
    let wide: Vec<u16> = std::path::absolute(path)?
        .as_os_str()
        .encode_wide()
        .collect();
    let utf16 = |s: &str| s.encode_utf16().collect::<Vec<u16>>();
    let mut out = if let Some(rest) = wide.strip_prefix(utf16(r"\\?\UNC\").as_slice()) {
        [utf16(r"\\").as_slice(), rest].concat()
    } else {
        wide.strip_prefix(utf16(r"\\?\").as_slice())
            .unwrap_or(&wide)
            .to_vec()
    };
    out.push(0);
    Ok(out)
}

fn refused() -> io::Error {
    io::Error::other(
        "ゴミ箱に入れられないため、削除しませんでした(パスが長い、またはゴミ箱を使えない場所です)",
    )
}

/// ファイルをゴミ箱へ移す。ゴミ箱に入らない場合は、ファイルを残してエラーを返す。
pub fn recycle(path: &Path) -> io::Result<()> {
    // フォルダの中の項目までは確かめられないため、ファイルだけを受け付ける
    if std::fs::symlink_metadata(path)?.is_dir() {
        return Err(io::Error::other("フォルダは削除できません"));
    }
    let name = shell_name(path)?;
    let _com = Com::init()?;
    let seen = Rc::new(Seen::default());
    let sink: IFileOperationProgressSink = Sink(Rc::clone(&seen)).into();
    // SAFETY: `name` は終端付きで、呼び出しの間は生きている。COM は `_com` で初期化済み
    let performed = unsafe {
        (|| -> windows::core::Result<bool> {
            let operation: IFileOperation = CoCreateInstance(&FileOperation, None, CLSCTX_ALL)?;
            operation.SetOperationFlags(FOF_NO_UI | FOF_ALLOWUNDO | FOF_WANTNUKEWARNING)?;
            let item: IShellItem = SHCreateItemFromParsingName(PCWSTR(name.as_ptr()), None)?;
            operation.DeleteItem(&item, &sink)?;
            operation.PerformOperations()?;
            Ok(operation.GetAnyOperationsAborted()?.as_bool())
        })()
    };
    if seen.refused.get() {
        return Err(refused());
    }
    if let Some(code) = seen.failure.get() {
        return Err(io::Error::other(windows::core::Error::from(code)));
    }
    if performed.map_err(io::Error::other)? {
        return Err(io::Error::other("削除が中止されました"));
    }
    if !seen.recycled.get() {
        return Err(io::Error::other("ゴミ箱に入ったことを確認できませんでした"));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn name_of(path: &str) -> String {
        let wide = shell_name(Path::new(path)).unwrap();
        assert_eq!(wide.last(), Some(&0));
        String::from_utf16(&wide[..wide.len() - 1]).unwrap()
    }

    #[test]
    fn shell_names_drop_the_verbatim_prefix() {
        assert_eq!(name_of(r"C:\a\画像.png"), r"C:\a\画像.png");
        assert_eq!(name_of(r"\\?\C:\a\b.png"), r"C:\a\b.png");
        assert_eq!(name_of(r"\\?\UNC\host\share\b.png"), r"\\host\share\b.png");
    }

    #[test]
    fn refuses_folders_and_missing_files() {
        assert!(recycle(&std::env::temp_dir()).is_err());
        assert!(recycle(&std::env::temp_dir().join("gazooo-no-such-file")).is_err());
    }

    /// 実機: ゴミ箱に入らないファイルが、消えずに残ること(通常は実行しない)。
    /// `GAZOOO_TRASH_DIR` に試すドライブの作業フォルダを指定して、`cargo test -- --ignored recycle_never` で実行する。
    /// 成功したファイルは、ユーザーのゴミ箱に入る。
    #[test]
    #[ignore]
    fn recycle_never_destroys_a_file_it_cannot_recycle() {
        let base =
            std::path::PathBuf::from(std::env::var("GAZOOO_TRASH_DIR").expect("作業フォルダ"));
        let root = base.join(format!("gazooo-recycle-test-{}", uuid::Uuid::now_v7()));
        let mut deep = root.clone();
        while deep.as_os_str().len() < 300 {
            deep.push("d".repeat(30));
        }
        // 長いパスは `\\?\` を付けて作る
        let verbatim = |p: &Path| std::path::PathBuf::from(format!(r"\\?\{}", p.display()));
        std::fs::create_dir_all(verbatim(&deep)).unwrap();
        // ゴミ箱の中で見分けられる名前にする
        let name = format!("gzchk-{}.txt", uuid::Uuid::now_v7().simple());
        println!("name={name}");
        for dir in [&root, &deep] {
            let file = verbatim(&dir.join(&name));
            std::fs::write(&file, b"gazooo").unwrap();
            let result = recycle(&file);
            println!("len={} result={result:?}", file.as_os_str().len());
            // 成功ならゴミ箱へ移った(`recycle` が確認する)。失敗ならファイルは残る
            assert_eq!(file.exists(), result.is_err());
        }
    }
}
