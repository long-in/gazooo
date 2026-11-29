import { create } from "zustand";

import { DEFAULT_MIN_IMAGES, type TargetChoice } from "@/lib/faces/assign";
import { effectiveKinds } from "@/lib/faces/review";
import { type Marks, dropRemoved, groupAfterChange } from "@/lib/faces/similar";
import { onFacesCleanup, onFacesFinished, onFacesModel, onFacesProgress } from "@/lib/tauri/events";
import {
  type FaceGroupPlan,
  type FaceMoveTarget,
  type FacesCleanupOutcome,
  type FacesGalleryOrder,
  type FacesFinished,
  type FacesKinds,
  type FacesModelProgress,
  type FacesResult,
  type FacesSource,
  type FacesStatus,
  type FacesUndoOutcome,
  type SimilarLevel,
  facesAnalyze,
  facesAssign,
  facesAssignUndo,
  facesCancel,
  facesCleanupMove,
  facesCleanupTrash,
  facesCleanupUndo,
  facesDiscard,
  facesGetResult,
  facesMergeGroups,
  facesModelCancel,
  facesModelDownload,
  facesMoveFaces,
  facesPickInputDir,
  facesRegroup,
  facesRenameGroup,
  facesSimilarRegroup,
  facesStatus,
  facesUseGallery,
} from "@/lib/tauri/faces";

export type CleanupKind = "trash" | "move" | "undo";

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
  /** フォルダで調べる内容。アプリを終了するまで保つ(docs/57 §3.0)。 */
  kinds: FacesKinds;
  setKinds: (kinds: FacesKinds) => void;
  /** 結果のどちらのタブを表示しているか。 */
  tab: "people" | "similar";
  setTab: (tab: "people" | "similar") => void;
  /** 類似画像の「残す・削除」の指定。解析結果がある間は保つ(docs/57 §4.1)。 */
  marks: Marks;
  setMarks: (marks: Marks) => void;
  /** 表示している組(組の先頭の画像の id)。 */
  activeGroup: number | null;
  setActiveGroup: (key: number | null) => void;
  /** 整理の実行中なら、その進み具合。 */
  cleaning: { done: number; total: number } | null;
  /** 直近の整理の結果(変えなかった画像の表示用)。 */
  cleaned: (Pick<FacesCleanupOutcome, "done" | "skipped"> & { kind: CleanupKind }) | null;
  /** 指定した画像をゴミ箱へ移すか、選んであるフォルダへ移動する(docs/57 §5)。 */
  cleanup: (kind: "trash" | "move", imageIds: number[]) => Promise<void>;
  undoMove: () => Promise<void>;
  /** 類似画像を分け直す。指定はすべて消える。 */
  regroupSimilar: (level: SimilarLevel) => Promise<void>;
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

  const runCleanup = async (kind: CleanupKind, total: number, call: (runId: string) => Promise<FacesCleanupOutcome>) => {
    const before = get().result;
    if (!before || get().cleaning) return;
    const runId = before.runId;
    set({ cleaning: { done: 0, total }, cleaned: null });
    try {
      const { done, skipped, result } = await call(runId);
      if (get().result?.runId !== runId) return;
      set({
        result,
        cleaned: { kind, done, skipped },
        marks: dropRemoved(get().marks, result.images),
        activeGroup: groupAfterChange(before.similar?.groups ?? [], result.similar?.groups ?? [], get().activeGroup),
      });
    } catch (e) {
      // 途中まで進んでいることがあるので、結果を読み直す
      const result = await facesGetResult().catch(() => null);
      if (result && result.runId === get().result?.runId) {
        set({ result, marks: dropRemoved(get().marks, result.images) });
      }
      throw e;
    } finally {
      set({ cleaning: null });
    }
  };

  const subscribe = async () => {
    await Promise.all([
      onFacesCleanup((progress) => {
        if (get().cleaning && progress.runId === get().result?.runId) {
          set({ cleaning: { done: progress.done, total: progress.total } });
        }
      }),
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
    cleaning: null,
    cleaned: null,
    cleanup: (kind, imageIds) =>
      runCleanup(kind, imageIds.length, (runId) =>
        kind === "trash" ? facesCleanupTrash(runId, imageIds) : facesCleanupMove(runId, imageIds),
      ),
    undoMove: () => runCleanup("undo", get().result?.undoableMoves ?? 0, facesCleanupUndo),
    kinds: { faces: true, similar: true },
    setKinds: (kinds) => set({ kinds }),
    tab: "people",
    setTab: (tab) => set({ tab }),
    marks: {},
    setMarks: (marks) => set({ marks }),
    activeGroup: null,
    setActiveGroup: (activeGroup) => set({ activeGroup }),
    regroupSimilar: async (level) => {
      if (get().result?.similar?.level === level) return;
      await revise((runId) => facesSimilarRegroup(runId, level));
      set({ marks: {}, activeGroup: null });
    },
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
      set({ finished: null, result: null, choices: {}, undone: null, marks: {}, activeGroup: null, tab: "people", cleaned: null });
      try {
        await facesAnalyze(effectiveKinds(get().source, get().kinds));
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
      set({ result: null, finished: null, choices: {}, undone: null, marks: {}, activeGroup: null, tab: "people", cleaned: null });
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
