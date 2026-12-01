import { create } from "zustand";

import { toAppError } from "@/lib/tauri/errors";
import {
  type ProjectExportDone,
  type ProjectExportProgress,
  projectExportCancel,
  projectExportGetDir,
  projectExportPickDir,
  projectExportStart,
} from "@/lib/tauri/project-export";

export interface ExportRun {
  /** 開始の応答かイベントが届くまでは null。 */
  jobId: string | null;
  done: number;
  total: number;
  projectName: string | null;
}

interface ProjectExportState {
  open: boolean;
  selected: string[];
  dir: string | null;
  run: ExportRun | null;
  /** 直近の結果(ダイアログの結果表示用)。 */
  result: ProjectExportDone | null;

  /** 入口から開く。実行中は進捗を開き直し、選択は変えない(docs/56 §2.3)。 */
  openDialog: (selected: string[]) => void;
  showResult: () => void;
  close: () => void;
  setSelected: (selected: string[]) => void;
  loadDir: () => Promise<void>;
  /** 失敗時は `AppError` を throw する。 */
  pickDir: () => Promise<void>;
  /** 失敗時は `AppError` を throw する。 */
  start: (projectIds: string[], includeUnassigned: boolean, total: number) => Promise<void>;
  cancel: () => void;
  applyProgress: (p: ProjectExportProgress) => void;
  /** 実行中のジョブの結果なら取り込んで true。 */
  applyDone: (d: ProjectExportDone) => boolean;
}

/** 開始の応答より先にイベントが届くことがあるため、ID が未確定の間は受け付ける(同時実行は 1 件)。 */
const matches = (run: ExportRun | null, jobId: string): run is ExportRun =>
  run !== null && (run.jobId === null || run.jobId === jobId);

export const useProjectExportStore = create<ProjectExportState>((set, get) => ({
  open: false,
  selected: [],
  dir: null,
  run: null,
  result: null,

  openDialog: (selected) => set(get().run ? { open: true } : { open: true, selected, result: null }),
  showResult: () => set({ open: true }),
  close: () => set({ open: false }),
  setSelected: (selected) => set({ selected }),

  loadDir: async () => {
    try {
      set({ dir: await projectExportGetDir() });
    } catch {
      set({ dir: null });
    }
  },

  pickDir: async () => {
    try {
      const dir = await projectExportPickDir();
      if (dir !== null) set({ dir });
    } catch (e) {
      throw toAppError(e);
    }
  },

  start: async (projectIds, includeUnassigned, total) => {
    if (get().run) return;
    set({ run: { jobId: null, done: 0, total, projectName: null }, result: null });
    try {
      const started = await projectExportStart(projectIds, includeUnassigned);
      // 結果が先に届いていれば、実行中の表示は戻さない
      set((s) => (s.run ? { run: { ...s.run, jobId: started.jobId, total: started.total } } : {}));
    } catch (e) {
      set({ run: null });
      throw toAppError(e);
    }
  },

  cancel: () => {
    const id = get().run?.jobId;
    if (id) void projectExportCancel(id).catch(() => {});
  },

  applyProgress: (p) => {
    if (!matches(get().run, p.jobId)) return;
    set({ run: { jobId: p.jobId, done: p.done, total: p.total, projectName: p.projectName } });
  },

  applyDone: (d) => {
    if (!matches(get().run, d.jobId)) return false;
    set({ run: null, result: d });
    return true;
  },
}));
