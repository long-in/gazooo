/** 類似画像の「残す画像」の選択と、見比べの表示位置(docs/57 §4・§13)。DOM に依存しない純粋関数。 */

import type { FaceImage, SimilarGroup } from "@/lib/tauri/faces";

/**
 * 「残す」を選んだ画像の id。組の中で 1 枚でも選ぶと、選んでいない画像が削除の対象になる。
 * 1 枚も選んでいない組は、何もしない(docs/57 §13.2)。
 */
export type Keeps = Record<number, true>;

/** 組を見分ける値。1 枚は 1 つの組にしか入らないので、先頭の画像で決まる。 */
export const groupKey = (group: SimilarGroup) => group.imageIds[0];

function without(keeps: Keeps, ids: Iterable<number>): Keeps {
  const next = { ...keeps };
  for (const id of ids) delete next[id];
  return next;
}

export function toggleKeep(group: SimilarGroup, keeps: Keeps, imageId: number): Keeps {
  if (!group.imageIds.includes(imageId)) return keeps;
  return keeps[imageId] ? without(keeps, [imageId]) : { ...keeps, [imageId]: true };
}

export function keepOnly(group: SimilarGroup, keeps: Keeps, imageId: number): Keeps {
  if (!group.imageIds.includes(imageId)) return keeps;
  return { ...without(keeps, group.imageIds), [imageId]: true };
}

export function keepAll(group: SimilarGroup, keeps: Keeps): Keeps {
  const next = { ...keeps };
  for (const id of group.imageIds) next[id] = true;
  return next;
}

export const clearGroup = (group: SimilarGroup, keeps: Keeps): Keeps => without(keeps, group.imageIds);

/** 削除の対象。1 枚も選んでいない組では、空になる。 */
export function deleteIdsOf(group: SimilarGroup, keeps: Keeps): number[] {
  return group.imageIds.some((id) => keeps[id]) ? group.imageIds.filter((id) => !keeps[id]) : [];
}

/** `none` = 未選択(何もしない)、`delete` = 削除する画像がある、`all` = 全部残す。 */
export type GroupStatus = "none" | "delete" | "all";

export function groupStatus(group: SimilarGroup, keeps: Keeps): GroupStatus {
  if (!group.imageIds.some((id) => keeps[id])) return "none";
  return group.imageIds.every((id) => keeps[id]) ? "all" : "delete";
}

const bytesOf = (ids: number[], images: FaceImage[]) => ids.reduce((sum, id) => sum + (images[id]?.bytes ?? 0), 0);

export function summarize(groups: SimilarGroup[], keeps: Keeps, images: FaceImage[]) {
  const deleteIds = groups.flatMap((g) => deleteIdsOf(g, keeps));
  return {
    selectedGroups: groups.filter((g) => groupStatus(g, keeps) !== "none").length,
    deleteGroups: groups.filter((g) => groupStatus(g, keeps) === "delete").length,
    deleteIds,
    deleteBytes: bytesOf(deleteIds, images),
  };
}

/** `from` の次にある、1 枚も選んでいない組の位置(末尾の次は先頭)。無ければ null。 */
export function nextUnselected(groups: SimilarGroup[], keeps: Keeps, from: number): number | null {
  for (let step = 1; step <= groups.length; step += 1) {
    const index = (from + step) % groups.length;
    if (groupStatus(groups[index], keeps) === "none") return index;
  }
  return null;
}

/**
 * 整理や取り消しの後の選択。
 * - 整理した画像と、組に入らなくなった画像の選択は消す。
 * - **戻ってきた画像がある組は、選択をすべて消す。** 前の「残す」が残っていると、
 *   戻った画像が、そのまま削除の対象になってしまうため。
 * - 変えなかった画像のある組は、選択を保つ。
 */
export function keepsAfterChange(
  keeps: Keeps,
  before: FaceImage[],
  after: { images: FaceImage[]; groups: SimilarGroup[] },
): Keeps {
  const grouped = new Set<number>();
  for (const group of after.groups) {
    const restored = group.imageIds.some((id) => before[id]?.removed && !after.images[id]?.removed);
    if (!restored) for (const id of group.imageIds) grouped.add(id);
  }
  return Object.fromEntries(
    Object.entries(keeps).filter(([id]) => grouped.has(Number(id)) && !after.images[Number(id)]?.removed),
  ) as Keeps;
}

// ---------------------------------------------------------------- おすすめ以外のまとめての削除(§13.7)

export interface PlanEntry {
  group: SimilarGroup;
  /** この組で残す画像。必ず 1 枚以上。 */
  keep: number[];
  /** 自分で選んだ組(おすすめより優先する)。 */
  manual: boolean;
  /** 対象にする。外した組は削除しない。 */
  included: boolean;
}

/** 未選択の組はおすすめを、自分で選んだ組はその選択を残す。全部残す組は含めない。 */
export function buildPlan(
  groups: SimilarGroup[],
  keeps: Keeps,
  recommended: (group: SimilarGroup) => number | null,
): PlanEntry[] {
  return groups.flatMap<PlanEntry>((group) => {
    const chosen = group.imageIds.filter((id) => keeps[id]);
    if (chosen.length === group.imageIds.length) return [];
    if (chosen.length > 0) return [{ group, keep: chosen, manual: true, included: true }];
    const id = recommended(group);
    // おすすめが決められない組は、削除しない
    return id === null || !group.imageIds.includes(id) ? [] : [{ group, keep: [id], manual: false, included: true }];
  });
}

/** 残す画像を切り替える。最後の 1 枚は外せない。 */
export function togglePlanKeep(entry: PlanEntry, imageId: number): PlanEntry {
  if (!entry.group.imageIds.includes(imageId)) return entry;
  if (!entry.keep.includes(imageId)) {
    return { ...entry, keep: entry.group.imageIds.filter((id) => id === imageId || entry.keep.includes(id)) };
  }
  return entry.keep.length === 1 ? entry : { ...entry, keep: entry.keep.filter((id) => id !== imageId) };
}

export const planEntryDeletes = (entry: PlanEntry) =>
  entry.included && entry.keep.length > 0 ? entry.group.imageIds.filter((id) => !entry.keep.includes(id)) : [];

export function summarizePlan(plan: PlanEntry[], images: FaceImage[]) {
  const active = plan.filter((e) => planEntryDeletes(e).length > 0);
  const deleteIds = active.flatMap(planEntryDeletes);
  return {
    deleteIds,
    deleteBytes: bytesOf(deleteIds, images),
    groups: active.length,
    manualGroups: active.filter((e) => e.manual).length,
  };
}

/** 計画の内容を、各組の選択にする。対象から外した組の選択は変えない。 */
export function planToKeeps(keeps: Keeps, plan: PlanEntry[]): Keeps {
  return plan.reduce((next, entry) => {
    if (!entry.included) return next;
    const cleared = clearGroup(entry.group, next);
    for (const id of entry.keep) cleared[id] = true;
    return cleared;
  }, keeps);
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

export type KeyActionType =
  | "previousImage"
  | "nextImage"
  | "previousGroup"
  | "nextGroup"
  | "toggleNumber"
  | "toggleKeep"
  | "keepOnly"
  | "keepAll"
  | "clear"
  | "trashRest"
  | "nextUnselected"
  | "toggleLarge";

export interface KeyAction {
  type: KeyActionType;
  /** `toggleNumber` の、左から何枚目か(0 始まり)。 */
  index?: number;
}

const KEY_ACTIONS: Record<string, KeyActionType> = {
  arrowleft: "previousImage",
  arrowright: "nextImage",
  arrowup: "previousGroup",
  arrowdown: "nextGroup",
  k: "toggleKeep",
  s: "keepOnly",
  a: "keepAll",
  u: "clear",
  delete: "trashRest",
  backspace: "trashRest",
  enter: "nextUnselected",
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
  const key = e.key.toLowerCase();
  const action: KeyAction | null = /^[1-9]$/.test(key)
    ? { type: "toggleNumber", index: Number(key) - 1 }
    : KEY_ACTIONS[key]
      ? { type: KEY_ACTIONS[key] }
      : null;
  if (!action) return null;
  // 押したままで、選択や削除が次々に進まないようにする
  if (e.repeat && !/^(previous|next)(Image|Group)$/.test(action.type)) return null;
  // ボタンの上では、そのボタンが押される
  if (
    (action.type === "nextUnselected" || action.type === "toggleLarge") &&
    (target.tag === "BUTTON" || target.role === "button")
  ) {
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
