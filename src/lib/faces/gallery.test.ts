import { describe, expect, it } from "vitest";

import type { Face, FaceGroup } from "@/lib/tauri/faces";

import type { EffectiveTarget } from "./assign";
import {
  DEFAULT_SELECTION,
  assignableProjects,
  groupPlaces,
  imageDestinations,
  normalizeSelection,
  selectionOf,
  selectionSize,
  togglePlace,
} from "./gallery";

const projects = [
  { id: "a", imageCount: 10 },
  { id: "b", imageCount: 3 },
];

describe("対象の選択", () => {
  it("初期は未分類だけ。ボタンから開くと、表示中の項目だけになる", () => {
    expect(DEFAULT_SELECTION).toEqual({ unassigned: true, projectIds: [] });
    expect(selectionOf(null)).toEqual(DEFAULT_SELECTION);
    expect(selectionOf("a")).toEqual({ unassigned: false, projectIds: ["a"] });
  });

  it("複数を切り替えて選べる", () => {
    let selection = togglePlace(DEFAULT_SELECTION, "b");
    selection = togglePlace(selection, "a");
    expect(selection).toEqual({ unassigned: true, projectIds: ["b", "a"] });
    expect(togglePlace(togglePlace(selection, null), "b")).toEqual({ unassigned: false, projectIds: ["a"] });
  });

  it("無くなったプロジェクトは外し、一覧の順に並べる", () => {
    expect(normalizeSelection({ unassigned: false, projectIds: ["b", "gone", "a"] }, projects)).toEqual({
      unassigned: false,
      projectIds: ["a", "b"],
    });
  });

  it("選んだ場所の数と、画像の合計を数える", () => {
    expect(selectionSize({ unassigned: true, projectIds: ["a", "b"] }, projects, 5)).toEqual({ places: 3, images: 18 });
    expect(selectionSize({ unassigned: false, projectIds: [] }, projects, 5)).toEqual({ places: 0, images: 0 });
  });
});

describe("振り分け先の選択肢", () => {
  it("対象が 1 つのプロジェクトだけなら、それ自身は除く", () => {
    expect(assignableProjects(projects, ["a"]).map((p) => p.id)).toEqual(["b"]);
  });

  it("対象が 2 つ以上か、未分類だけなら、すべて選べる", () => {
    for (const sources of [["a", "b"], [null, "a"], [null]]) {
      expect(assignableProjects(projects, sources)).toHaveLength(2);
    }
  });
});

describe("元の場所の内訳", () => {
  const face = (id: number, imageId: number, size: number): Face => ({ id, imageId, bbox: [0, 0, size, size] });
  // 画像 0 には、グループ 1 の小さい顔と、グループ 2 の大きい顔がある
  const faces = [face(0, 0, 10), face(1, 0, 90), face(2, 1, 50), face(3, 2, 50)];
  const groups: FaceGroup[] = [
    { number: 1, name: null, faceIds: [0, 2] },
    { number: 2, name: null, faceIds: [1, 3] },
  ];
  const result = {
    faces,
    images: [{ projectId: null }, { projectId: "a" }, { projectId: "a" }],
    sources: [null, "a"],
  };
  const targets = (second: EffectiveTarget["kind"]) =>
    new Map<number, EffectiveTarget>([
      [1, { kind: "new", name: "x" }],
      [2, second === "none" ? { kind: "none" } : { kind: "new", name: "y" }],
    ]);

  it("画像は、振り分けるグループのうち最も大きい顔のグループへ行く", () => {
    expect(Object.fromEntries(imageDestinations(groups, faces, targets("new")))).toEqual({ 0: 2, 1: 1, 2: 2 });
    expect(Object.fromEntries(imageDestinations(groups, faces, targets("none")))).toEqual({ 0: 1, 1: 1 });
  });

  it("振り分けるグループは行く画像で、振り分けないグループはグループ内の画像で数える", () => {
    const both = imageDestinations(groups, faces, targets("new"));
    expect(groupPlaces(groups[0], result, both, true)).toEqual([{ place: "a", count: 1 }]);
    const first = imageDestinations(groups, faces, targets("none"));
    expect(groupPlaces(groups[1], result, first, false)).toEqual([
      { place: null, count: 1 },
      { place: "a", count: 1 },
    ]);
  });
});
