import { describe, expect, it } from "vitest";

import type { FaceImage, SimilarGroup } from "@/lib/tauri/faces";

import {
  FIT_VIEW,
  actualSizeZoom,
  buildPlan,
  clearGroup,
  deleteIdsOf,
  differingFields,
  formatLabel,
  groupAfterChange,
  groupStatus,
  isInside,
  keepAll,
  keepOnly,
  keepsAfterChange,
  keyActionFor,
  nextUnselected,
  panView,
  placeImage,
  planEntryDeletes,
  planToKeeps,
  summarize,
  summarizePlan,
  toggleKeep,
  togglePlanKeep,
  zoomView,
} from "./similar";

const group = (imageIds: number[]): SimilarGroup => ({ imageIds, identical: [] });
const image = (id: number, patch: Partial<FaceImage> = {}): FaceImage => ({
  id,
  name: `a/${id}.jpg`,
  width: 100,
  height: 100,
  faceIds: [],
  bytes: 10,
  modifiedAt: 1,
  removed: false,
  sharpness: null,
  projectId: null,
  ...patch,
});

describe("残す画像の選択", () => {
  const g = group([0, 1, 2]);

  it("1 枚も選んでいない組は、何も削除しない", () => {
    expect(deleteIdsOf(g, {})).toEqual([]);
    expect(groupStatus(g, {})).toBe("none");
    // ほかの組の選択は影響しない
    expect(deleteIdsOf(g, { 9: true })).toEqual([]);
  });

  it("1 枚でも選ぶと、選んでいない画像が削除の対象になる", () => {
    const one = toggleKeep(g, {}, 1);
    expect(deleteIdsOf(g, one)).toEqual([0, 2]);
    expect(groupStatus(g, one)).toBe("delete");
    // もう一度で外すと、何もしない状態に戻る
    expect(deleteIdsOf(g, toggleKeep(g, one, 1))).toEqual([]);
    expect(toggleKeep(g, one, 7)).toBe(one);
  });

  it("これだけ残す・全部残す・選択を消す", () => {
    expect(keepOnly(g, { 0: true, 9: true }, 2)).toEqual({ 2: true, 9: true });
    const all = keepAll(g, { 9: true });
    expect(groupStatus(g, all)).toBe("all");
    expect(deleteIdsOf(g, all)).toEqual([]);
    expect(clearGroup(g, all)).toEqual({ 9: true });
  });

  it("どの選び方でも、組の全部は削除にならない", () => {
    for (let mask = 0; mask < 8; mask += 1) {
      const keeps = Object.fromEntries([0, 1, 2].filter((id) => mask & (1 << id)).map((id) => [id, true as const]));
      expect(deleteIdsOf(g, keeps).length).toBeLessThan(3);
    }
  });

  it("集計と、次の未選択の組", () => {
    const groups = [g, group([3, 4]), group([5, 6])];
    const keeps = { 0: true as const, 3: true as const, 4: true as const };
    const images = [0, 1, 2, 3, 4, 5, 6].map((i) => image(i, { bytes: i * 100 }));
    expect(summarize(groups, keeps, images)).toEqual({
      selectedGroups: 2,
      deleteGroups: 1,
      deleteIds: [1, 2],
      deleteBytes: 300,
    });
    expect(nextUnselected(groups, keeps, 0)).toBe(2);
    expect(nextUnselected(groups, keeps, 2)).toBe(2);
    expect(nextUnselected(groups, { ...keeps, 5: true }, 0)).toBeNull();
    expect(nextUnselected([], {}, 0)).toBeNull();
  });
});

describe("おすすめ以外のまとめての削除", () => {
  const groups = [group([0, 1, 2]), group([3, 4]), group([5, 6])];
  const images = [0, 1, 2, 3, 4, 5, 6].map((i) => image(i));
  const recommended = (g: SimilarGroup) => g.imageIds[0];

  it("未選択の組はおすすめを残し、自分の選択を優先し、全部残す組は含めない", () => {
    const plan = buildPlan(groups, { 4: true, 5: true, 6: true }, recommended);
    expect(plan.map((e) => [e.keep, e.manual])).toEqual([
      [[0], false],
      [[4], true],
    ]);
    expect(summarizePlan(plan, images)).toEqual({ deleteIds: [1, 2, 3], deleteBytes: 30, groups: 2, manualGroups: 1 });
  });

  it("おすすめが決められない組は、削除しない", () => {
    expect(buildPlan(groups, {}, () => null)).toEqual([]);
    expect(buildPlan(groups, {}, () => 99)).toEqual([]);
  });

  it("最後の 1 枚は外せず、対象から外した組は削除しない", () => {
    const [entry] = buildPlan(groups, {}, recommended);
    expect(togglePlanKeep(entry, 0)).toBe(entry);
    const two = togglePlanKeep(entry, 2);
    expect(two.keep).toEqual([0, 2]);
    expect(planEntryDeletes(two)).toEqual([1]);
    expect(togglePlanKeep(two, 0).keep).toEqual([2]);
    expect(planEntryDeletes({ ...entry, included: false })).toEqual([]);
    expect(planEntryDeletes({ ...entry, keep: [] })).toEqual([]);
  });

  it("反映すると各組の選択になり、対象から外した組は元の選択のまま", () => {
    const plan = buildPlan(groups, {}, recommended);
    const next = planToKeeps({}, [plan[0], { ...plan[1], included: false }, plan[2]]);
    expect(next).toEqual({ 0: true, 5: true });
  });
});

describe("整理の後", () => {
  const images = (removed: number[]) => [0, 1, 2, 3, 4].map((i) => image(i, { removed: removed.includes(i) }));

  it("整理した画像と、組に入らなくなった画像の選択は消し、変えなかった組の選択は保つ", () => {
    // 0-1-2 の組で 0 を残して 1・2 を削除 → 組は消える。3-4 の組は 4 の削除に失敗した
    const next = keepsAfterChange({ 0: true, 3: true }, images([]), { images: images([1, 2]), groups: [group([3, 4])] });
    expect(next).toEqual({ 3: true });
  });

  it("全部残した画像が複数ある組は、選択を保つ", () => {
    const next = keepsAfterChange({ 0: true, 1: true }, images([]), { images: images([2]), groups: [group([0, 1])] });
    expect(next).toEqual({ 0: true, 1: true });
  });

  it("戻ってきた画像がある組は、選択を消す(戻った画像が削除の対象にならない)", () => {
    const after = { images: images([]), groups: [group([0, 1, 2]), group([3, 4])] };
    const next = keepsAfterChange({ 0: true, 1: true, 3: true }, images([2]), after);
    expect(next).toEqual({ 3: true });
    expect(deleteIdsOf(after.groups[0], next)).toEqual([]);
  });

  it("同じ組が残っていれば表示を保ち、消えたら同じ位置の組にする", () => {
    const before = [group([0, 1]), group([2, 3, 4]), group([5, 6])];
    expect(groupAfterChange(before, [group([0, 1]), group([3, 4]), group([5, 6])], 2)).toBe(3);
    expect(groupAfterChange(before, [group([0, 1]), group([5, 6])], 2)).toBe(5);
    expect(groupAfterChange(before, [group([0, 1])], 5)).toBe(0);
    expect(groupAfterChange(before, [], 5)).toBeNull();
  });

  it("移動先が対象フォルダの中かを見分ける", () => {
    expect(isInside("D:\\Photos\\old", "d:\\photos\\")).toBe(true);
    expect(isInside("/a/b", "/a/b")).toBe(true);
    expect(isInside("D:\\Photos-old", "D:\\Photos")).toBe(false);
  });
});

describe("比べる情報", () => {
  it("形式は拡張子から作る", () => {
    expect(formatLabel("a.b/photo.heic")).toBe("HEIC");
    expect(formatLabel("a.b\\noext")).toBe("—");
  });

  it("違う項目だけを返す", () => {
    expect(differingFields([image(0, { name: "a/x.jpg" }), image(1, { name: "a/y.jpg" })])).toEqual(new Set());
    expect(
      differingFields([image(0, { name: "a/x.jpg" }), image(1, { name: "b\\x.png", width: 50, modifiedAt: null })]),
    ).toEqual(new Set(["dimensions", "format", "modified", "folder"]));
  });
});

describe("キー操作", () => {
  const press = (key: string, patch = {}) => ({
    key,
    ctrlKey: false,
    metaKey: false,
    altKey: false,
    shiftKey: false,
    ...patch,
  });
  const body = { tag: "BODY", role: null, editable: false };

  it("割り当てた操作を返し、数字は左から何枚目かになる", () => {
    expect(keyActionFor(press("K"), body)).toEqual({ type: "toggleKeep" });
    expect(keyActionFor(press("1"), body)).toEqual({ type: "toggleNumber", index: 0 });
    expect(keyActionFor(press("9"), body)).toEqual({ type: "toggleNumber", index: 8 });
    expect(keyActionFor(press("s"), body)).toEqual({ type: "keepOnly" });
    expect(keyActionFor(press("a"), body)).toEqual({ type: "keepAll" });
    expect(keyActionFor(press("Delete"), body)).toEqual({ type: "trashRest" });
    expect(keyActionFor(press("Backspace"), body)).toEqual({ type: "trashRest" });
    expect(keyActionFor(press("ArrowDown"), body)).toEqual({ type: "nextGroup" });
    expect(keyActionFor(press("Enter"), body)).toEqual({ type: "nextUnselected" });
    // 削除の指定は無くした
    expect(keyActionFor(press("d"), body)).toBeNull();
    expect(keyActionFor(press("0"), body)).toBeNull();
  });

  it("修飾キー、文字の入力中、ボタン上の Enter と Space は扱わない", () => {
    expect(keyActionFor(press("Delete", { ctrlKey: true }), body)).toBeNull();
    expect(keyActionFor(press("k", { metaKey: true }), body)).toBeNull();
    expect(keyActionFor(press("Backspace"), { tag: "INPUT", role: null, editable: false })).toBeNull();
    expect(keyActionFor(press("ArrowLeft"), { tag: "SPAN", role: "slider", editable: false })).toBeNull();
    const button = { tag: "BUTTON", role: null, editable: false };
    expect(keyActionFor(press("Enter"), button)).toBeNull();
    expect(keyActionFor(press(" "), button)).toBeNull();
    expect(keyActionFor(press("Delete"), button)).toEqual({ type: "trashRest" });
  });

  it("押したままでは、移動だけを繰り返す(削除は繰り返さない)", () => {
    expect(keyActionFor(press("Delete", { repeat: true }), body)).toBeNull();
    expect(keyActionFor(press("1", { repeat: true }), body)).toBeNull();
    expect(keyActionFor(press("Enter", { repeat: true }), body)).toBeNull();
    expect(keyActionFor(press("ArrowRight", { repeat: true }), body)).toEqual({ type: "nextImage" });
  });
});

describe("見比べの表示位置", () => {
  const pane = { width: 200, height: 200 };
  const large = { width: 4000, height: 2000 };
  const small = { width: 1000, height: 500 };

  it("解像度が違っても、同じ範囲を表示する", () => {
    const view = { zoom: 4, x: 0.25, y: 0.5 };
    expect(placeImage(view, large, pane)).toEqual(placeImage(view, small, pane));
    expect(placeImage(view, large, pane)).toEqual({ width: 800, height: 400, left: -100, top: -100 });
  });

  it("枠より小さい向きは中央に置き、端より先には動かない", () => {
    expect(placeImage(FIT_VIEW, large, pane)).toEqual({ width: 200, height: 100, left: 0, top: 50 });
    const moved = panView({ zoom: 4, x: 0.5, y: 0.5 }, 10_000, -10_000, large, pane);
    expect(placeImage(moved, large, pane)).toMatchObject({ left: 0, top: -200 });
    // 端まで動かした後、すぐに逆へ動く
    expect(placeImage(panView(moved, -10, 0, large, pane), large, pane).left).toBeCloseTo(-10);
  });

  it("拡大は 1 倍より小さくならず、原寸の倍率は最も大きい画像で決まる", () => {
    expect(zoomView({ zoom: 2, x: 0.1, y: 0.9 }, 0.1)).toEqual(FIT_VIEW);
    expect(zoomView(FIT_VIEW, 1000).zoom).toBe(64);
    expect(actualSizeZoom([small, large], pane, 1)).toBe(20);
    expect(actualSizeZoom([small, large], pane, 2)).toBe(10);
    expect(actualSizeZoom([{ width: 50, height: 50 }], pane, 1)).toBe(1);
    expect(actualSizeZoom([large], { width: 0, height: 0 }, 1)).toBe(1);
  });
});
