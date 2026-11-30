import { getCurrentWindow } from "@tauri-apps/api/window";

// 開始と解除が重なっても順番どおりに処理する
let queue: Promise<unknown> = Promise.resolve();

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const result = queue.then(task);
  queue = result.catch(() => {});
  return result;
}

/**
 * ウィンドウを全画面にし、開始前の状態へ戻す関数を返す(docs/37 §11.2)。
 * 開始前から全画面なら、戻すときも全画面のまま。全画面にできない場合は何もしない。
 */
export function holdFullscreen(): () => void {
  const changed = enqueue(async () => {
    const win = getCurrentWindow();
    if (await win.isFullscreen()) return false;
    await win.setFullscreen(true);
    return true;
  }).catch(() => false);
  return () => {
    void enqueue(async () => {
      if (await changed) await getCurrentWindow().setFullscreen(false);
    }).catch(() => {});
  };
}
