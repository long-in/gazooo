import { invoke } from "./invoke";

/** プロジェクトの一括ダウンロード(docs/56 §5)。保存先は Rust 側で選ぶ。進捗・結果はイベント。 */
export interface ProjectExportProgress {
  jobId: string;
  done: number;
  total: number;
  /** 未分類は null。 */
  projectName: string | null;
}

export interface ProjectExportFailure {
  projectName: string | null;
  fileName: string;
  error: string;
}

export interface ProjectExportDone {
  jobId: string;
  saved: number;
  skipped: number;
  /** 先頭 100 件まで。件数は `failedCount`。 */
  failed: ProjectExportFailure[];
  failedCount: number;
  cancelled: boolean;
  /** 全体を中止した理由。 */
  error: string | null;
}

export const projectExportGetDir = () => invoke<string | null>("project_export_get_dir");
export const projectExportPickDir = () => invoke<string | null>("project_export_pick_dir");
export const projectExportStart = (projectIds: string[], includeUnassigned: boolean) =>
  invoke<{ jobId: string; total: number }>("project_export_start", { projectIds, includeUnassigned });
export const projectExportCancel = (jobId: string) => invoke<void>("project_export_cancel", { jobId });
export const projectExportOpenDir = () => invoke<void>("project_export_open_dir");
