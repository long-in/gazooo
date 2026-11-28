import { create } from "zustand";

import { DEFAULT_MIN_IMAGES, type TargetChoice } from "@/lib/faces/assign";
import { onFacesFinished, onFacesModel, onFacesProgress } from "@/lib/tauri/events";
import {
  type FaceGroupPlan,
  type FaceMoveTarget,
  type FacesGalleryOrder,
  type FacesFinished,
  type FacesModelProgress,
  type FacesResult,
  type FacesSource,
  type FacesStatus,
  type FacesUndoOutcome,
  facesAnalyze,
  facesAssign,
  facesAssignUndo,
  facesCancel,
  facesDiscard,
  facesGetResult,
  facesMergeGroups,
  facesModelCancel,
  facesModelDownload,
  facesMoveFaces,
  facesPickInputDir,
  facesRegroup,
  facesRenameGroup,
  facesStatus,
  facesUseGallery,
} from "@/lib/tauri/faces";

/**
 * 顔で分類の状態(docs/53 §7)。結果の本体は Rust 側が持つ。ページを移動しても残り、
 * ユーザーの切り替え(画面の再読み込み)で消える。操作の失敗は `AppError` を throw する。
 */
interface FacesState {
  status: FacesStatus | null;
  result: FacesResult | null;
  /** 直近の解析の終わり方(中止・失敗の表示用)。 */
  finished: FacesFinished | null;
  /** 直近のモデル取得の終わり方(失敗の表示用)。 */
  modelEnded: FacesModelProgress | null;
  /** イベントの購読を始めて(1 回だけ)、現在の状態を読む。 */
  /** 画面で選んでいる対象。 */
  source: FacesSource;
  /** グループごとの、指定した振り分け先(docs/53 §15.3)。 */
  choices: Record<number, TargetChoice>;
  /** この枚数以上のグループは、初期値で新しいプロジェクトにする。 */
  minImages: number;
  /** 直近の取り消しの結果。 */
  undone: FacesUndoOutcome | null;
  setSource: (source: FacesSource) => void;
  setChoice: (number: number, choice: TargetChoice) => void;
  setMinImages: (value: number) => void;
  analyzeGallery: (order: FacesGalleryOrder) => Promise<void>;
  assign: (plan: FaceGroupPlan[]) => Promise<void>;
  undoAssign: () => Promise<void>;
  init: () => Promise<void>;
  refresh: () => Promise<void>;
  downloadModel: () => Promise<void>;
  cancelModel: () => Promise<void>;
  pickInput: () => Promise<void>;
  analyze: () => Promise<void>;
  cancel: () => Promise<void>;
  discard: () => Promise<void>;
  regroup: (strictness: number) => Promise<void>;
  rename: (number: number, name: string) => Promise<void>;
  merge: (numbers: number[]) => Promise<void>;
  move: (faceIds: number[], target: FaceMoveTarget) => Promise<void>;
}

let subscribed: Promise<void> | null = null;
/** 後から始めた読み込みの結果を、先の読み込みで上書きしないための番号。 */
let refreshSequence = 0;

export const useFacesStore = create<FacesState>((set, get) => {
  const revise = async (call: (runId: string) => Promise<FacesResult>) => {
    const runId = get().result?.runId;
    if (!runId) return;
    const result = await call(runId);
    // 待っている間に、結果が破棄・作り直しされていたら使わない
    if (get().result?.runId === runId) set({ result });
  };

  const subscribe = async () => {
    await Promise.all([
      onFacesProgress((progress) => {
        const status = get().status;
        if (status?.running) set({ status: { ...status, running: progress } });
      }),
      onFacesFinished((finished) => {
        set({ finished });
        void get().refresh().catch(() => {});
      }),
      onFacesModel((progress) => {
        if (progress.phase === "downloading" || progress.phase === "verifying") {
          const status = get().status;
          if (status) set({ status: { ...status, modelDownload: progress } });
        } else {
          set({ modelEnded: progress });
          void get().refresh().catch(() => {});
        }
      }),
    ]);
  };

  return {
    source: "folder",
    choices: {},
    minImages: DEFAULT_MIN_IMAGES,
    undone: null,
    setSource: (source) => set({ source }),
    setChoice: (number, choice) => set({ choices: { ...get().choices, [number]: choice } }),
    setMinImages: (value) =>
      set({ minImages: Number.isFinite(value) ? Math.min(10000, Math.max(2, Math.round(value))) : DEFAULT_MIN_IMAGES }),

    analyzeGallery: async (order) => {
      await facesUseGallery(order);
      await get().analyze();
    },
    assign: async (plan) => {
      set({ undone: null });
      await revise((runId) => facesAssign(runId, plan));
    },
    undoAssign: () =>
      revise(async (runId) => {
        const { outcome, result } = await facesAssignUndo(runId);
        set({ undone: outcome });
        return result;
      }),
    status: null,
    result: null,
    finished: null,
    modelEnded: null,

    init: async () => {
      subscribed ??= subscribe();
      await subscribed;
      await get().refresh();
    },

    refresh: async () => {
      const sequence = ++refreshSequence;
      const status = await facesStatus();
      const current = get().result;
      let result: FacesResult | null = null;
      if (status.hasResult) result = current ?? (await facesGetResult());
      if (sequence === refreshSequence) set({ status, result });
    },

    downloadModel: async () => {
      set({ modelEnded: null });
      await facesModelDownload();
      await get().refresh();
    },

    cancelModel: () => facesModelCancel(),

    pickInput: async () => {
      if (await facesPickInputDir()) {
        set({ finished: null });
        await get().refresh();
      }
    },

    analyze: async () => {
      // 前の結果は、Rust 側でも破棄される
      set({ finished: null, result: null, choices: {}, undone: null });
      try {
        await facesAnalyze();
      } finally {
        await get().refresh();
      }
    },

    cancel: async () => {
      const runId = get().status?.running?.runId;
      if (runId) await facesCancel(runId);
    },

    discard: async () => {
      await facesDiscard();
      set({ result: null, finished: null, choices: {}, undone: null });
      await get().refresh();
    },

    regroup: async (strictness) => {
      // 分け直すと番号の意味が変わるので、振り分け先の指定も消す
      const changed = Math.abs((get().result?.strictness ?? strictness) - strictness) > 1e-4;
      await revise(() => facesRegroup(strictness));
      if (changed) set({ choices: {}, undone: null });
    },
    rename: (number, name) => revise((runId) => facesRenameGroup(runId, number, name)),
    merge: (numbers) => revise((runId) => facesMergeGroups(runId, numbers)),
    move: (faceIds, target) => revise((runId) => facesMoveFaces(runId, faceIds, target)),
  };
});
