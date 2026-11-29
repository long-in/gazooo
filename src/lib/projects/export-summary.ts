import type { MessageKey } from "@/lib/i18n";
import type { ProjectExportDone } from "@/lib/tauri/project-export";

/** 一括ダウンロードの結果の 1 行(toast とダイアログで共通。docs/56 §2.3)。 */
export function exportSummary(done: ProjectExportDone, t: (key: MessageKey) => string): string {
  const n = (value: number) => value.toLocaleString("en-US");
  const head = done.cancelled || done.error ? "projectExport.stopped" : "projectExport.saved";
  const parts = [t(head).replace("{n}", n(done.saved))];
  if (done.skipped > 0) parts.push(t("projectExport.skipped").replace("{n}", n(done.skipped)));
  if (done.failedCount > 0) parts.push(t("projectExport.failed").replace("{n}", n(done.failedCount)));
  return parts.join(" / ");
}
