import { create } from "zustand";

import { DEFAULT_MIN_IMAGES, type TargetChoice } from "@/lib/faces/assign";
import { DEFAULT_SELECTION, type GallerySelection } from "@/lib/faces/gallery";
import { effectiveKinds } from "@/lib/faces/review";
import { type Keeps, groupAfterChange, keepsAfterChange } from "@/lib/faces/similar";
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
  facesCleanupCancel,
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
  facesPickCleanupDir,
  facesRenameGroup,
  facesSimilarRegroup,
  facesStatus,
  facesUseGallery,
} from "@/lib/tauri/faces";

export type CleanupKind = "trash" | "move" | "undo";

/** 解析し直し・結果の破棄で初期値に戻す、類似画像の状態。 */
const freshSimilar = { keeps: {}, activeGroup: null, cleaned: null, skipConfirm: false, moveDir: null };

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
  /** ギャラリーで解析する範囲。アプリを終了するまで保つ(docs/53 §18.1)。 */
  gallery: GallerySelection;
  setGallery: (selection: GallerySelection) => void;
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
  /** 類似画像で「残す」を選んだ画像。解析結果がある間は保つ(docs/57 §13.2)。 */
  keeps: Keeps;
  setKeeps: (keeps: Keeps) => void;
  /** 組ごとのゴミ箱への移動で、確認を省く。保存せず、解析し直すと戻る(§13.4)。 */
  skipConfirm: boolean;
  setSkipConfirm: (value: boolean) => void;
  /** 使い続ける移動先。最初に選んだ場所(§13.4)。 */
  moveDir: string | null;
  /** 移動先を選ぶ。選ばなければ null で、前の移動先は変えない。 */
  chooseMoveDir: () => Promise<string | null>;
  /** 実行中の整理を中止する。 */
  cancelCleanup: () => Promise<void>;
  /** 表示している組(組の先頭の画像の id)。 */
  activeGroup: number | null;
  setActiveGroup: (key: number | null) => void;
  /** 整理の実行中なら、その進み具合。 */
  cleaning: { done: number; total: number; kind: CleanupKind; cancelling: boolean } | null;
  /** 直近の整理の結果。 */
  cleaned: (Pick<FacesCleanupOutcome, "done" | "skipped" | "cancelled"> & { kind: CleanupKind }) | null;
  /** 指定した画像をゴミ箱へ移すか、選んであるフォルダへ移動する(docs/57 §5)。 */
  cleanup: (kind: "trash" | "move", imageIds: number[]) => Promise<void>;
  undoMove: () => Promise<void>;
  /** 類似画像を分け直す。選択はすべて消える。 */
  regroupSimilar: (level: SimilarLevel) => Promise<void>;
  setSource: (source: FacesSource) => void;
  setChoice: (number: number, choice: TargetChoice) => void;
  setMinImages: (value: number) => void;
  analyzeGallery: (order: FacesGalleryOrder, selection: GallerySelection) => Promise<void>;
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
    set({ cleaning: { done: 0, total, kind, cancelling: false }, cleaned: null });
    try {
      const { done, cancelled, skipped, result } = await call(runId);
      if (get().result?.runId !== runId) return;
      set({
        result,
        cleaned: { kind, done, cancelled, skipped },
        keeps: keepsAfterChange(get().keeps, before.images, { images: result.images, groups: result.similar?.groups ?? [] }),
        activeGroup: groupAfterChange(before.similar?.groups ?? [], result.similar?.groups ?? [], get().activeGroup),
      });
    } catch (e) {
      // 途中まで進んでいることがあるので、結果を読み直す
      const result = await facesGetResult().catch(() => null);
      if (result && result.runId === get().result?.runId) {
        const groups = result.similar?.groups ?? [];
        set({ result, keeps: keepsAfterChange(get().keeps, before.images, { images: result.images, groups }) });
      }
      throw e;
    } finally {
      set({ cleaning: null });
    }
  };

  const subscribe = async () => {
    await Promise.all([
      onFacesCleanup((progress) => {
        const cleaning = get().cleaning;
        if (cleaning && progress.runId === get().result?.runId) {
          set({ cleaning: { ...cleaning, done: progress.done, total: progress.total } });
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
    keeps: {},
    setKeeps: (keeps) => set({ keeps }),
    skipConfirm: false,
    setSkipConfirm: (skipConfirm) => set({ skipConfirm }),
    moveDir: null,
    chooseMoveDir: async () => {
      const runId = get().result?.runId;
      if (!runId) return null;
      const dir = await facesPickCleanupDir(runId);
      if (dir !== null && get().result?.runId === runId) set({ moveDir: dir });
      return dir;
    },
    cancelCleanup: async () => {
      const { cleaning, result } = get();
      if (!cleaning || !result || cleaning.kind === "undo") return;
      set({ cleaning: { ...cleaning, cancelling: true } });
      await facesCleanupCancel(result.runId);
    },
    activeGroup: null,
    setActiveGroup: (activeGroup) => set({ activeGroup }),
    regroupSimilar: async (level) => {
      if (get().result?.similar?.level === level) return;
      await revise((runId) => facesSimilarRegroup(runId, level));
      set({ keeps: {}, activeGroup: null });
    },
    source: "folder",
    gallery: DEFAULT_SELECTION,
    setGallery: (gallery) => set({ gallery }),
    choices: {},
    minImages: DEFAULT_MIN_IMAGES,
    undone: null,
    setSource: (source) => set({ source }),
    setChoice: (number, choice) => set({ choices: { ...get().choices, [number]: choice } }),
    setMinImages: (value) =>
      set({ minImages: Number.isFinite(value) ? Math.min(10000, Math.max(2, Math.round(value))) : DEFAULT_MIN_IMAGES }),

    analyzeGallery: async (order, selection) => {
      await facesUseGallery(order, selection.unassigned, selection.projectIds);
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
      set({ finished: null, result: null, choices: {}, undone: null, tab: "people", ...freshSimilar });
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
      set({ result: null, finished: null, choices: {}, undone: null, tab: "people", ...freshSimilar });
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
