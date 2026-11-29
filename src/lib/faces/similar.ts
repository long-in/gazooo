/** 類似画像の「残す・削除」の指定と、見比べの表示位置(docs/57 §4)。DOM に依存しない純粋関数。 */

import type { FaceImage, SimilarGroup } from "@/lib/tauri/faces";

export type Mark = "keep" | "delete";
/** 画像の id ごとの指定。無ければ未判定(何もしない)。 */
export type Marks = Record<number, Mark>;

/** 組を見分ける値。1 枚は 1 つの組にしか入らないので、先頭の画像で決まる。 */
export const groupKey = (group: SimilarGroup) => group.imageIds[0];

/** 組の全部は削除にできないので、ほかに削除でない画像がある場合だけ削除にできる。 */
export function canDelete(group: SimilarGroup, marks: Marks, imageId: number): boolean {
  return group.imageIds.some((id) => id !== imageId && marks[id] !== "delete");
}

function without(marks: Marks, ids: number[]): Marks {
  const next = { ...marks };
  for (const id of ids) delete next[id];
  return next;
}

/** `mark` を指定する。`null` は未判定に戻す。削除にできない場合は変えない。 */
export function setMark(group: SimilarGroup, marks: Marks, imageId: number, mark: Mark | null): Marks {
  if (!group.imageIds.includes(imageId)) return marks;
  if (mark === null) return without(marks, [imageId]);
  if (mark === "delete" && !canDelete(group, marks, imageId)) return marks;
  return { ...marks, [imageId]: mark };
}

/** ボタン用。選んでいる方をもう一度押すと、未判定に戻る。 */
export function toggleMark(group: SimilarGroup, marks: Marks, imageId: number, mark: Mark): Marks {
  return setMark(group, marks, imageId, marks[imageId] === mark ? null : mark);
}

/** この画像を残し、同じ組の他の画像をすべて削除にする。 */
export function keepOnly(group: SimilarGroup, marks: Marks, imageId: number): Marks {
  if (!group.imageIds.includes(imageId)) return marks;
  const next = { ...marks };
  for (const id of group.imageIds) next[id] = id === imageId ? "keep" : "delete";
  return next;
}

export const clearGroup = (group: SimilarGroup, marks: Marks): Marks => without(marks, group.imageIds);

export type GroupStatus = "none" | "partial" | "done";

export function groupStatus(group: SimilarGroup, marks: Marks): GroupStatus {
  const marked = group.imageIds.filter((id) => marks[id]).length;
  if (marked === 0) return "none";
  return marked === group.imageIds.length ? "done" : "partial";
}

export const deleteIdsOf = (group: SimilarGroup, marks: Marks) =>
  group.imageIds.filter((id) => marks[id] === "delete");

export function summarize(groups: SimilarGroup[], marks: Marks, images: FaceImage[]) {
  const deleteIds = groups.flatMap((g) => deleteIdsOf(g, marks));
  return {
    decidedGroups: groups.filter((g) => groupStatus(g, marks) === "done").length,
    deleteGroups: groups.filter((g) => deleteIdsOf(g, marks).length > 0).length,
    deleteIds,
    deleteBytes: deleteIds.reduce((sum, id) => sum + (images[id]?.bytes ?? 0), 0),
    /** 指定していない画像の数(組に入っているものだけ)。 */
    undecidedImages: groups.reduce((sum, g) => sum + g.imageIds.filter((id) => !marks[id]).length, 0),
  };
}

/** すべての画像が未判定の組だけに、おすすめを適用する。手で指定した組は変えない。 */
export function applyRecommended(groups: SimilarGroup[], marks: Marks) {
  let next = marks;
  let applied = 0;
  let deletes = 0;
  for (const group of groups) {
    if (groupStatus(group, marks) !== "none") continue;
    next = keepOnly(group, next, group.keepId);
    applied += 1;
    deletes += group.imageIds.length - 1;
  }
  return { marks: next, groups: applied, deletes };
}

/** 整理した画像の指定を消す。変えなかった画像の指定は残す。 */
export function dropRemoved(marks: Marks, images: FaceImage[]): Marks {
  return Object.fromEntries(Object.entries(marks).filter(([id]) => !images[Number(id)]?.removed));
}

/** 整理や取り消しの後に表示する組。同じ画像を含む組が残っていればそれ、無ければ同じ位置の組。 */
export function groupAfterChange(before: SimilarGroup[], after: SimilarGroup[], activeKey: number | null): number | null {
  const index = Math.max(0, before.findIndex((g) => groupKey(g) === activeKey));
  const shown = new Set(before[index]?.imageIds);
  const same = after.find((g) => g.imageIds.some((id) => shown.has(id)));
  const next = same ?? after[Math.min(index, after.length - 1)];
  return next ? groupKey(next) : null;
}

/** `dir` が `parent` の中(同じ場所を含む)か。表示の注意にだけ使う(大文字・小文字は区別しない)。 */
export function isInside(dir: string, parent: string): boolean {
  const normalize = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase() + "/";
  return normalize(dir).startsWith(normalize(parent));
}

/** `from` の次にある、判定の終わっていない組の位置(末尾の次は先頭)。無ければ null。 */
export function nextUndecided(groups: SimilarGroup[], marks: Marks, from: number): number | null {
  for (let step = 1; step <= groups.length; step += 1) {
    const index = (from + step) % groups.length;
    if (groupStatus(groups[index], marks) !== "done") return index;
  }
  return null;
}

/** 形式の表示。拡張子から作る(中身の形式とは違うことがある)。 */
export function formatLabel(name: string): string {
  const file = name.split(/[\\/]/).pop() ?? name;
  const dot = file.lastIndexOf(".");
  return dot > 0 ? file.slice(dot + 1).toUpperCase() : "—";
}

export type DifferingField = "dimensions" | "bytes" | "format" | "modified" | "folder";

const folderOf = (name: string) => name.slice(0, Math.max(0, name.search(/[\\/][^\\/]*$/)));

/** 組の中で値が違う項目(画面で強調する)。 */
export function differingFields(images: FaceImage[]): Set<DifferingField> {
  const values: Record<DifferingField, (i: FaceImage) => string> = {
    dimensions: (i) => `${i.width}x${i.height}`,
    bytes: (i) => String(i.bytes),
    format: (i) => formatLabel(i.name),
    modified: (i) => String(i.modifiedAt),
    folder: (i) => folderOf(i.name),
  };
  return new Set(
    (Object.keys(values) as DifferingField[]).filter((field) => new Set(images.map(values[field])).size > 1),
  );
}

/** 同じ組の中で、この画像と中身が全く同じ画像があるか。 */
export const hasIdenticalCopy = (group: SimilarGroup, imageId: number) =>
  group.identical.some((set) => set.includes(imageId));

export type KeyAction =
  | "previousImage"
  | "nextImage"
  | "previousGroup"
  | "nextGroup"
  | "keep"
  | "delete"
  | "clear"
  | "keepOnly"
  | "nextUndecided"
  | "toggleLarge";

const KEY_ACTIONS: Record<string, KeyAction> = {
  arrowleft: "previousImage",
  arrowright: "nextImage",
  arrowup: "previousGroup",
  arrowdown: "nextGroup",
  k: "keep",
  d: "delete",
  u: "clear",
  s: "keepOnly",
  enter: "nextUndecided",
  " ": "toggleLarge",
};

export interface KeyInput {
  key: string;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
  isComposing?: boolean;
  repeat?: boolean;
}

/** キーに対応する操作。修飾キー付き、文字の入力中、ボタンの上の Enter・Space は扱わない。 */
export function keyActionFor(e: KeyInput, target: { tag: string; role: string | null; editable: boolean }): KeyAction | null {
  if (e.ctrlKey || e.metaKey || e.altKey || e.shiftKey || e.isComposing) return null;
  if (target.editable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tag)) return null;
  // つまみやタブは、矢印キーを自分で使う
  if (target.role === "slider" || target.role === "tab") return null;
  const action = KEY_ACTIONS[e.key.toLowerCase()] ?? null;
  // 押したままで、指定が次々に変わらないようにする
  if (e.repeat && action !== null && !/^(previous|next)(Image|Group)$/.test(action)) return null;
  // ボタンの上では、そのボタンが押される
  if ((action === "nextUndecided" || action === "toggleLarge") && (target.tag === "BUTTON" || target.role === "button")) {
    return null;
  }
  return action;
}

// ---------------------------------------------------------------- 見比べの表示位置

/** 全ての画像で共通の表示位置。`zoom` は枠に収めた大きさの何倍か、`x`・`y` は枠の中央に置く点(0〜1)。 */
export interface View {
  zoom: number;
  x: number;
  y: number;
}

export interface Size {
  width: number;
  height: number;
}

export const FIT_VIEW: View = { zoom: 1, x: 0.5, y: 0.5 };
export const MAX_ZOOM = 64;

const clamp = (v: number, low: number, high: number) => Math.min(high, Math.max(low, v));

/** 画像を枠に収めたときの大きさ。 */
export function fittedSize(image: Size, pane: Size): Size {
  const scale = Math.min(pane.width / image.width, pane.height / image.height);
  return { width: image.width * scale, height: image.height * scale };
}

/** 枠の中での、画像の位置と大きさ(px)。画像が枠より小さい向きは、中央に置く。 */
export function placeImage(view: View, image: Size, pane: Size) {
  const fitted = fittedSize(image, pane);
  const width = fitted.width * view.zoom;
  const height = fitted.height * view.zoom;
  const offset = (size: number, frame: number, center: number) =>
    size <= frame ? (frame - size) / 2 : clamp(frame / 2 - size * center, frame - size, 0);
  return { width, height, left: offset(width, pane.width, view.x), top: offset(height, pane.height, view.y) };
}

/** 画面の上で `dx`・`dy` だけ動かす。画像の端より先には進まない。 */
export function panView(view: View, dx: number, dy: number, image: Size, pane: Size): View {
  const { width, height } = placeImage(view, image, pane);
  const move = (center: number, delta: number, size: number, frame: number) => {
    if (size <= frame) return center;
    const margin = frame / 2 / size;
    return clamp(clamp(center, margin, 1 - margin) - delta / size, margin, 1 - margin);
  };
  return { zoom: view.zoom, x: move(view.x, dx, width, pane.width), y: move(view.y, dy, height, pane.height) };
}

export function zoomView(view: View, factor: number): View {
  const zoom = clamp(view.zoom * factor, 1, MAX_ZOOM);
  return zoom === 1 ? FIT_VIEW : { ...view, zoom };
}

/** 組で最も大きい画像が、原寸(画像の 1 画素 = 画面の 1 画素)になる倍率。 */
export function actualSizeZoom(images: Size[], pane: Size, pixelRatio: number): number {
  if (pane.width <= 0 || pane.height <= 0) return 1;
  const zooms = images.map((i) => i.width / (fittedSize(i, pane).width * Math.max(1, pixelRatio)));
  return clamp(Math.max(1, ...zooms), 1, MAX_ZOOM);
}
