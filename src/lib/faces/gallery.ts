/** ギャラリーを顔で分類するときの、対象の選択と元の場所の内訳(docs/53 §18)。DOM に依存しない。 */

import type { Face, FaceGroup, FaceImage } from "@/lib/tauri/faces";

import type { EffectiveTarget } from "./assign";

/** 画面で選んでいる対象(未分類と、プロジェクト)。 */
export interface GallerySelection {
  unassigned: boolean;
  projectIds: string[];
}

export const DEFAULT_SELECTION: GallerySelection = { unassigned: true, projectIds: [] };

/** ギャラリーの 1 つの場所。null は未分類。 */
export type Place = string | null;

/** 表示中の項目だけを選んだ状態(ギャラリーのボタンから開く場合)。 */
export const selectionOf = (place: Place): GallerySelection =>
  place === null ? { unassigned: true, projectIds: [] } : { unassigned: false, projectIds: [place] };

/** 無くなったプロジェクトを外し、プロジェクトの一覧の順に並べる。 */
export function normalizeSelection(selection: GallerySelection, projects: { id: string }[]): GallerySelection {
  const chosen = new Set(selection.projectIds);
  return { unassigned: selection.unassigned, projectIds: projects.filter((p) => chosen.has(p.id)).map((p) => p.id) };
}

export const isChosen = (selection: GallerySelection, place: Place) =>
  place === null ? selection.unassigned : selection.projectIds.includes(place);

export function togglePlace(selection: GallerySelection, place: Place): GallerySelection {
  if (place === null) return { ...selection, unassigned: !selection.unassigned };
  const projectIds = selection.projectIds.includes(place)
    ? selection.projectIds.filter((id) => id !== place)
    : [...selection.projectIds, place];
  return { ...selection, projectIds };
}

/** 選んだ場所の数と、画像の合計。 */
export function selectionSize(
  selection: GallerySelection,
  projects: { id: string; imageCount: number }[],
  unassigned: number,
): { places: number; images: number } {
  const chosen = projects.filter((p) => selection.projectIds.includes(p.id));
  return {
    places: chosen.length + (selection.unassigned ? 1 : 0),
    images: chosen.reduce((sum, p) => sum + p.imageCount, selection.unassigned ? unassigned : 0),
  };
}

/** 振り分け先に選べるプロジェクト。対象が 1 つのプロジェクトだけなら、それ自身は除く。 */
export function assignableProjects<T extends { id: string }>(projects: T[], sources: Place[]): T[] {
  const only = sources.length === 1 ? sources[0] : null;
  return only === null ? projects : projects.filter((p) => p.id !== only);
}

const area = ([left, top, right, bottom]: Face["bbox"]) => Math.max(0, right - left) * Math.max(0, bottom - top);

/**
 * 画像ごとの行き先のグループ(Rust 側と同じ規則。§15.4)。振り分けるグループの顔のうち、
 * 画像内で最も大きい顔のグループ。同じ大きさなら番号の小さいグループ。
 */
export function imageDestinations(
  groups: FaceGroup[],
  faces: Face[],
  targets: Map<number, EffectiveTarget>,
): Map<number, number> {
  const best = new Map<number, { size: number; number: number }>();
  for (const group of groups) {
    if ((targets.get(group.number)?.kind ?? "none") === "none") continue;
    for (const id of group.faceIds) {
      const face = faces[id];
      if (!face) continue;
      const size = area(face.bbox);
      const current = best.get(face.imageId);
      if (!current || size > current.size || (size === current.size && group.number < current.number)) {
        best.set(face.imageId, { size, number: group.number });
      }
    }
  }
  return new Map([...best].map(([image, { number }]) => [image, number]));
}

/**
 * グループの画像の、元の場所ごとの枚数(対象に選んだ順。0 枚は除く)。振り分けるグループは
 * そのグループに行く画像で、振り分けないグループはグループ内の画像で数える。
 */
export function groupPlaces(
  group: FaceGroup,
  result: { faces: Face[]; images: Pick<FaceImage, "projectId">[]; sources: Place[] },
  destinations: Map<number, number>,
  moving: boolean,
): { place: Place; count: number }[] {
  const ids = new Set(group.faceIds.flatMap((id) => result.faces[id]?.imageId ?? []));
  const counted = [...ids].filter((id) => !moving || destinations.get(id) === group.number);
  return result.sources.flatMap((place) => {
    const count = counted.filter((id) => result.images[id]?.projectId === place).length;
    return count > 0 ? [{ place, count }] : [];
  });
}
