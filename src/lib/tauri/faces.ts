import { invoke } from "./invoke";

/** 顔で分類(docs/53、docs/04-ipc-api.md)。パスは Rust 側が持ち、フロントは `id` だけを扱う。 */

export type FacesSource = "folder" | "gallery";

/** 上限を超える場合に、どちら側を解析するか。 */
export type FacesGalleryOrder = "newest" | "oldest";

export interface FacesInput {
  source: FacesSource;
  /** 対象フォルダ。ギャラリーの場合は画像の保存先。 */
  dir: string;
  images: number;
  subDirs: number;
  /** 上限を超えていて、解析できない。 */
  tooMany: boolean;
  /** ギャラリーで、上限を超えて対象外になる枚数。 */
  excluded: number;
  /** ギャラリーで、対象に選んだ場所(null = 未分類)。フォルダでは空。 */
  sources: (string | null)[];
}

export interface FacesProgress {
  runId: string;
  done: number;
  total: number;
  faces: number;
}

export interface FacesFinished {
  runId: string;
  outcome: "done" | "cancelled" | "failed";
  error: string | null;
}

export interface FacesModelProgress {
  phase: "downloading" | "verifying" | "done" | "cancelled" | "failed";
  received: number;
  total: number;
  bytesPerSec: number | null;
  error: { code: string; message: string } | null;
}

export interface VcRuntime {
  ok: boolean;
  found: string | null;
  required: string;
  installerUrl: string;
}

export interface FacesStatus {
  /** ONNX Runtime とモデルがそろっている。 */
  modelInstalled: boolean;
  vcRuntime: VcRuntime;
  downloadBytes: number;
  modelDownload: FacesModelProgress | null;
  input: FacesInput | null;
  running: FacesProgress | null;
  hasResult: boolean;
}

export interface FaceGroup {
  /** 分けた直後の、枚数の多い順の番号。 */
  number: number;
  /** 手で付けた名前。無ければ番号から作る。 */
  name: string | null;
  faceIds: number[];
}

export interface FaceImage {
  id: number;
  /** 対象フォルダからの相対パス。 */
  name: string;
  /** EXIF の向きを反映した大きさ。 */
  width: number;
  height: number;
  faceIds: number[];
  /** ファイルのバイト数。 */
  bytes: number;
  /** 更新日時(Unix ミリ秒)。 */
  modifiedAt: number | null;
  /** 整理(削除・移動)して、無いものとして扱う。 */
  removed: boolean;
  /** 鮮明さ(ぼけの少なさの目安。画質の総合的な判定ではない)。類似画像を調べていなければ null。 */
  sharpness: number | null;
  /** ギャラリーの画像の、解析した時点の所属。未分類とフォルダの画像は null。 */
  projectId: string | null;
}

/** 調べる内容(docs/57 §3.0)。どちらかは true にする。 */
export interface FacesKinds {
  faces: boolean;
  similar: boolean;
}

export type SimilarLevel = "near" | "similar";

export interface SimilarGroup {
  imageIds: number[];
  /** 中身が全く同じファイルの集まり(2 枚以上のものだけ)。 */
  identical: number[][];
}

export interface Face {
  id: number;
  imageId: number;
  /** 元の画像の px(左・上・右・下)。 */
  bbox: [number, number, number, number];
}

export type FaceGroupPlan = {
  number: number;
  target: { kind: "new"; name: string } | { kind: "existing"; projectId: string } | { kind: "none" };
};

export interface FacesAssignPreview {
  newProjects: number;
  existingProjects: number;
  moving: number;
  /** 解析した画像のうち、元の場所に残る枚数。 */
  remaining: number;
  /** `moving` の、元の場所ごとの内訳(0 枚の場所は含めない)。 */
  moves: { projectId: string | null; moving: number }[];
}

export interface FacesAssignOutcome {
  createdProjects: number;
  existingProjects: number;
  moved: number;
  /** 解析の後に削除・移動されていて、変えなかった枚数。 */
  unchanged: number;
}

export interface FacesUndoOutcome {
  /** 元の場所(元のプロジェクトが無ければ未分類)へ戻した枚数。 */
  restored: number;
  /** `restored` のうち、元のプロジェクトが無く、未分類へ戻した枚数。 */
  orphaned: number;
  deletedProjects: number;
  keptProjects: number;
}

export interface FacesResult {
  runId: string;
  source: FacesSource;
  /** ギャラリーで、対象に選んだ場所(null = 未分類)。フォルダでは空。 */
  sources: (string | null)[];
  /** 振り分け済みなら、その結果。取り消すまで修正と再実行はできない。 */
  assigned: FacesAssignOutcome | null;
  inputDir: string;
  strictness: number;
  groups: FaceGroup[];
  unclassified: number[];
  edited: boolean;
  /** 人物の分類を調べた。 */
  facesAnalyzed: boolean;
  /** 類似画像を調べていなければ null。 */
  similar: { level: SimilarLevel; groups: SimilarGroup[] } | null;
  /** [元に戻す] で戻せる、直前の移動の枚数。 */
  undoableMoves: number;
  images: FaceImage[];
  faces: Face[];
  failed: { name: string; error: string }[];
}

export type FaceMoveTarget = { kind: "group"; number: number } | { kind: "unclassified" };

export const facesStatus = () => invoke<FacesStatus>("faces_status");

export const facesModelDownload = () => invoke<void>("faces_model_download");

export const facesModelCancel = () => invoke<void>("faces_model_cancel");

/** 対象フォルダをダイアログで選んで走査する(Rust 側)。キャンセルなら null。 */
export const facesPickInputDir = () => invoke<FacesInput | null>("faces_pick_input_dir");

export const facesAnalyze = (kinds: FacesKinds) => invoke<string>("faces_analyze", { ...kinds });

export const facesSimilarRegroup = (runId: string, level: SimilarLevel) =>
  invoke<FacesResult>("faces_similar_regroup", { runId, level });

export interface FacesCleanupProgress {
  runId: string;
  done: number;
  total: number;
}

export interface FacesCleanupOutcome {
  /** 整理できた(取り消しでは、戻せた)枚数。 */
  done: number;
  /** 中止して、処理しなかった枚数。 */
  cancelled: number;
  skipped: { name: string; reason: string }[];
  result: FacesResult;
}

/** 移動先をダイアログで選ぶ(Rust 側)。キャンセルなら null。 */
export const facesPickCleanupDir = (runId: string) => invoke<string | null>("faces_pick_cleanup_dir", { runId });

export const facesCleanupTrash = (runId: string, imageIds: number[]) =>
  invoke<FacesCleanupOutcome>("faces_cleanup_trash", { runId, imageIds });

/** 直前に選んだフォルダへ移動する。 */
export const facesCleanupMove = (runId: string, imageIds: number[]) =>
  invoke<FacesCleanupOutcome>("faces_cleanup_move", { runId, imageIds });

/** 実行中のゴミ箱への移動・移動を中止する。処理中の 1 ファイルは最後まで行う。 */
export const facesCleanupCancel = (runId: string) => invoke<void>("faces_cleanup_cancel", { runId });

export const facesCleanupUndo = (runId: string) => invoke<FacesCleanupOutcome>("faces_cleanup_undo", { runId });

/** 類似画像の一覧に出す縮小画像(JPEG)。 */
export const facesImageThumbnail = (runId: string, imageId: number) =>
  invoke<ArrayBuffer>("faces_image_thumbnail", { runId, imageId });

export const facesCancel = (runId: string) => invoke<void>("faces_cancel", { runId });

export const facesDiscard = () => invoke<void>("faces_discard");

export const facesGetResult = () => invoke<FacesResult | null>("faces_get_result");

export const facesRegroup = (strictness: number) => invoke<FacesResult>("faces_regroup", { strictness });

export const facesRenameGroup = (runId: string, number: number, name: string) =>
  invoke<FacesResult>("faces_rename_group", { runId, number, name });

export const facesMergeGroups = (runId: string, numbers: number[]) =>
  invoke<FacesResult>("faces_merge_groups", { runId, numbers });

export const facesMoveFaces = (runId: string, faceIds: number[], target: FaceMoveTarget) =>
  invoke<FacesResult>("faces_move_faces", { runId, faceIds, target });

/** 顔の切り出し画像(JPEG)。 */
export const facesThumbnail = (runId: string, faceId: number) =>
  invoke<ArrayBuffer>("faces_thumbnail", { runId, faceId });

/** 確認用の写真(JPEG。長辺 1600px 以下。`full` なら元の解像度)。 */
export const facesImagePreview = (runId: string, imageId: number, full = false) =>
  invoke<ArrayBuffer>("faces_image_preview", { runId, imageId, full });

/** ギャラリーの、指定した範囲の画像を解析の対象にする(画像は Rust 側が DB から選ぶ)。 */
export const facesUseGallery = (order: FacesGalleryOrder, unassigned: boolean, projectIds: string[]) =>
  invoke<FacesInput>("faces_use_gallery", { order, unassigned, projectIds });

export const facesPreviewAssign = (runId: string, plan: FaceGroupPlan[]) =>
  invoke<FacesAssignPreview>("faces_preview_assign", { runId, plan });

export const facesAssign = (runId: string, plan: FaceGroupPlan[]) =>
  invoke<FacesResult>("faces_assign", { runId, plan });

export const facesAssignUndo = (runId: string) =>
  invoke<{ outcome: FacesUndoOutcome; result: FacesResult }>("faces_assign_undo", { runId });
