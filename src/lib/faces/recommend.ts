/** 類似画像の「おすすめ」を決める基準(docs/57 §13.8)。DOM に依存しない純粋関数。 */

import type { FaceImage } from "@/lib/tauri/faces";

export const CRITERION_IDS = ["resolution", "sharpness", "bytes", "extension", "modified"] as const;
export type CriterionId = (typeof CRITERION_IDS)[number];

export const EXTENSIONS = ["png", "tiff", "webp", "heic", "jpg", "bmp", "gif"] as const;
export type Extension = (typeof EXTENSIONS)[number];

export interface Criteria {
  /** 優先する順。すべての基準を 1 回ずつ含む。 */
  order: { id: CriterionId; enabled: boolean }[];
  modified: "oldest" | "newest";
  /** 優先する順。すべての拡張子を 1 回ずつ含む。 */
  extensions: Extension[];
}

/** 解像度 → ファイルサイズ → 古い。 */
export const defaultCriteria: Criteria = {
  order: [
    { id: "resolution", enabled: true },
    { id: "sharpness", enabled: false },
    { id: "bytes", enabled: true },
    { id: "extension", enabled: false },
    { id: "modified", enabled: true },
  ],
  modified: "oldest",
  // 仮の順で、画質の順ではない
  extensions: [...EXTENSIONS],
};

/** 鮮明さは、最も高い値との差がこの割合以内なら、差がないとする。 */
export const SHARPNESS_TIE = 0.1;

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** `allowed` の値だけを重複なく取り出し、足りないものを後ろに足す。 */
function complete<T extends string>(values: unknown[], allowed: readonly T[]): T[] {
  const found = values.filter((v): v is T => allowed.includes(v as T));
  return [...new Set([...found, ...allowed])];
}

/** 保存された値を確かめて取り込む。壊れていれば初期値にする。 */
export function parseCriteria(raw: unknown): Criteria {
  if (!isRecord(raw) || !Array.isArray(raw.order)) return defaultCriteria;
  const saved = raw.order.filter(isRecord);
  const order = complete(
    saved.map((s) => s.id),
    CRITERION_IDS,
  ).map((id) => ({ id, enabled: saved.find((s) => s.id === id)?.enabled === true }));
  if (!order.some((o) => o.enabled)) return defaultCriteria;
  return {
    order,
    modified: raw.modified === "newest" ? "newest" : "oldest",
    extensions: complete(Array.isArray(raw.extensions) ? raw.extensions : [], EXTENSIONS),
  };
}

const ALIASES: Record<string, Extension> = { jpeg: "jpg", tif: "tiff", heif: "heic" };

/** ファイル名の拡張子(表記の違いはそろえる)。一覧に無ければ null。 */
export function extensionOf(name: string): Extension | null {
  const file = name.split(/[\\/]/).pop() ?? name;
  const dot = file.lastIndexOf(".");
  if (dot <= 0) return null;
  const raw = file.slice(dot + 1).toLowerCase();
  const normalized = ALIASES[raw] ?? raw;
  return (EXTENSIONS as readonly string[]).includes(normalized) ? (normalized as Extension) : null;
}

/** 大きいほどよい値。分からないものは最も低くする。 */
function score(image: FaceImage, id: CriterionId, criteria: Criteria): number {
  switch (id) {
    case "resolution":
      return image.width * image.height;
    case "sharpness":
      return image.sharpness ?? -1;
    case "bytes":
      return image.bytes;
    case "extension": {
      const extension = extensionOf(image.name);
      return extension === null ? -criteria.extensions.length : -criteria.extensions.indexOf(extension);
    }
    case "modified":
      if (image.modifiedAt === null) return -Infinity;
      return criteria.modified === "oldest" ? -image.modifiedAt : image.modifiedAt;
  }
}

export interface Recommendation {
  id: number;
  /** 決め手になった基準。`name` は、基準で差がつかず、名前の順で決めた。 */
  reason: CriterionId | "name";
}

/**
 * 残すおすすめを 1 枚選ぶ。上の基準から順に、最もよいものだけに候補を絞る。
 * (「差がない」の幅があっても、並び順によって結果が変わらないようにする)
 */
export function recommend(images: FaceImage[], criteria: Criteria): Recommendation | null {
  if (images.length === 0) return null;
  let candidates = images;
  let reason: Recommendation["reason"] = "name";
  for (const { id, enabled } of criteria.order) {
    if (!enabled || candidates.length === 1) continue;
    const values = candidates.map((i) => score(i, id, criteria));
    const best = Math.max(...values);
    const slack = id === "sharpness" && best > 0 ? best * SHARPNESS_TIE : 0;
    const next = candidates.filter((_, index) => values[index] >= best - slack);
    if (next.length < candidates.length) reason = id;
    candidates = next;
  }
  if (candidates.length > 1) reason = "name";
  const chosen = candidates.reduce((a, b) => (b.name < a.name || (b.name === a.name && b.id < a.id) ? b : a));
  return { id: chosen.id, reason };
}

/** `index` の項目を `delta` だけ動かした配列を返す。端より先には動かない。 */
export function moveItem<T>(items: T[], index: number, delta: number): T[] {
  const to = Math.min(items.length - 1, Math.max(0, index + delta));
  if (index < 0 || index >= items.length || to === index) return items;
  const next = [...items];
  next.splice(to, 0, ...next.splice(index, 1));
  return next;
}
