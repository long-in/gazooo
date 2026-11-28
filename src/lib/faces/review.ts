/** 顔で分類の確認画面のロジック(docs/53 §3)。DOM に依存しない純粋関数。 */

import type { Face, FaceGroup, FaceImage, FacesResult, FacesSource, FacesStatus } from "@/lib/tauri/faces";
import type { Language } from "@/lib/tauri/settings";

/** 一度に解析できる画像の上限(Rust 側と同じ。docs/53 §4)。 */
export const MAX_IMAGES = 10_000;

/** 「まとめ方」の段階。左ほど厳しい(しきい値が大きい)。 */
export const STRICTNESS_STEPS = [0.5, 0.45, 0.4, 0.35, 0.3] as const;

export function strictnessPosition(strictness: number): number {
  let best = 0;
  STRICTNESS_STEPS.forEach((value, i) => {
    if (Math.abs(value - strictness) < Math.abs(STRICTNESS_STEPS[best] - strictness)) best = i;
  });
  return best;
}

export function strictnessAt(position: number): number {
  const index = Math.min(STRICTNESS_STEPS.length - 1, Math.max(0, Math.round(position)));
  return STRICTNESS_STEPS[index];
}

/** グループの表示名。名前が無ければ `人物01`(英語は `person-01`)。 */
export function groupLabel(group: Pick<FaceGroup, "name" | "number">, language: Language, maxNumber: number): string {
  if (group.name) return group.name;
  const digits = Math.max(2, String(maxNumber).length);
  const number = String(group.number).padStart(digits, "0");
  return language === "ja" ? `人物${number}` : `person-${number}`;
}

export const maxGroupNumber = (groups: FaceGroup[]) => groups.reduce((max, g) => Math.max(max, g.number), 0);

/** グループに含まれる画像の枚数(手で移すと、同じ画像の顔が 2 つ入ることがある)。 */
export function imageCount(faceIds: number[], faces: Face[]): number {
  return new Set(faceIds.map((id) => faces[id]?.imageId)).size;
}

export const noFaceImages = (images: FaceImage[]) => images.filter((i) => i.faceIds.length === 0).length;

/** 開いて中を見る対象。 */
export type OpenTarget = number | "unclassified";

export function facesOf(result: FacesResult, target: OpenTarget): number[] | null {
  if (target === "unclassified") return result.unclassified;
  return result.groups.find((g) => g.number === target)?.faceIds ?? null;
}

export type AnalyzeBlock = "running" | "vcRuntime" | "model" | "noInput" | "noImages" | "tooMany" | "noUnassigned";

/** 解析を始められない理由。始められるなら null。`unassigned` はギャラリーの未分類の枚数。 */
export function analyzeBlockReason(
  status: FacesStatus,
  source: FacesSource = "folder",
  unassigned = 0,
): AnalyzeBlock | null {
  if (status.running) return "running";
  if (!status.modelInstalled) return "model";
  if (!status.vcRuntime.ok) return "vcRuntime";
  // ギャラリーの対象は、解析を始めるときに選ぶ
  if (source === "gallery") return unassigned === 0 ? "noUnassigned" : null;
  const input = folderInput(status);
  if (!input) return "noInput";
  if (input.images === 0) return "noImages";
  if (input.tooMany) return "tooMany";
  return null;
}

/** 選んであるフォルダ。 */
export const folderInput = (status: FacesStatus) => (status.input?.source === "folder" ? status.input : null);

/** 選択を切り替える(新しい配列を返す)。 */
export function toggled(selected: number[], id: number): number[] {
  return selected.includes(id) ? selected.filter((s) => s !== id) : [...selected, id];
}

/** 結果が変わった後も存在するものだけを、選択に残す。 */
export function keepExisting(selected: number[], existing: number[]): number[] {
  const set = new Set(existing);
  return selected.filter((s) => set.has(s));
}

/** 顔の枠を、写真の大きさに対する割合(%)にする。画像の外にはみ出す分は切る。 */
export function faceBoxStyle(bbox: Face["bbox"], width: number, height: number) {
  const clamp = (v: number) => Math.min(100, Math.max(0, v));
  const left = clamp((bbox[0] / width) * 100);
  const top = clamp((bbox[1] / height) * 100);
  return {
    left: `${left}%`,
    top: `${top}%`,
    width: `${clamp((bbox[2] / width) * 100) - left}%`,
    height: `${clamp((bbox[3] / height) * 100) - top}%`,
  };
}
