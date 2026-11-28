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
  /** 解析した画像のうち、未分類に残る枚数。 */
  remaining: number;
}

export interface FacesAssignOutcome {
  createdProjects: number;
  existingProjects: number;
  moved: number;
  /** 解析の後に削除・移動されていて、変えなかった枚数。 */
  unchanged: number;
}

export interface FacesUndoOutcome {
  restored: number;
  deletedProjects: number;
  keptProjects: number;
}

export interface FacesResult {
  runId: string;
  source: FacesSource;
  /** 振り分け済みなら、その結果。取り消すまで修正と再実行はできない。 */
  assigned: FacesAssignOutcome | null;
  inputDir: string;
  strictness: number;
  groups: FaceGroup[];
  unclassified: number[];
  edited: boolean;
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

export const facesAnalyze = () => invoke<string>("faces_analyze");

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

/** 確認用の写真(JPEG。長辺 1600px 以下)。 */
export const facesImagePreview = (runId: string, imageId: number) =>
  invoke<ArrayBuffer>("faces_image_preview", { runId, imageId });

/** ギャラリーの未分類の画像を、解析の対象にする(対象は Rust 側が DB から選ぶ)。 */
export const facesUseGallery = (order: FacesGalleryOrder) => invoke<FacesInput>("faces_use_gallery", { order });

export const facesPreviewAssign = (runId: string, plan: FaceGroupPlan[]) =>
  invoke<FacesAssignPreview>("faces_preview_assign", { runId, plan });

export const facesAssign = (runId: string, plan: FaceGroupPlan[]) =>
  invoke<FacesResult>("faces_assign", { runId, plan });

export const facesAssignUndo = (runId: string) =>
  invoke<{ outcome: FacesUndoOutcome; result: FacesResult }>("faces_assign_undo", { runId });
