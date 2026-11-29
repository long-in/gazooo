import { describe, expect, it } from "vitest";

import type { FaceImage, SimilarGroup } from "@/lib/tauri/faces";

import {
  FIT_VIEW,
  actualSizeZoom,
  applyRecommended,
  canDelete,
  clearGroup,
  differingFields,
  dropRemoved,
  groupAfterChange,
  isInside,
  formatLabel,
  groupStatus,
  keepOnly,
  keyActionFor,
  nextUndecided,
  panView,
  placeImage,
  setMark,
  summarize,
  toggleMark,
  zoomView,
} from "./similar";

const group = (imageIds: number[], keepId = imageIds[0]): SimilarGroup => ({ imageIds, keepId, identical: [] });
const image = (id: number, patch: Partial<FaceImage> = {}): FaceImage => ({
  id,
  name: `a/${id}.jpg`,
  width: 100,
  height: 100,
  faceIds: [],
  bytes: 10,
  modifiedAt: 1,
  removed: false,
  ...patch,
});

describe("残す・削除の指定", () => {
  const g = group([0, 1, 2]);

  it("選んでいる方をもう一度押すと、未判定に戻る", () => {
    const marked = toggleMark(g, {}, 1, "delete");
    expect(marked).toEqual({ 1: "delete" });
    expect(toggleMark(g, marked, 1, "delete")).toEqual({});
    expect(toggleMark(g, marked, 1, "keep")).toEqual({ 1: "keep" });
  });

  it("組の全部は削除にできない", () => {
    const two = setMark(g, setMark(g, {}, 0, "delete"), 1, "delete");
    expect(canDelete(g, two, 2)).toBe(false);
    expect(setMark(g, two, 2, "delete")).toBe(two);
    expect(setMark(g, two, 2, "keep")).toEqual({ 0: "delete", 1: "delete", 2: "keep" });
    // 指定済みの画像は、そのまま削除にしておける
    expect(canDelete(g, two, 1)).toBe(true);
  });

  it("これだけ残すと、この組を何もしない", () => {
    const only = keepOnly(g, { 0: "keep", 9: "delete" }, 1);
    expect(only).toEqual({ 0: "delete", 1: "keep", 2: "delete", 9: "delete" });
    expect(clearGroup(g, only)).toEqual({ 9: "delete" });
    expect(keepOnly(g, {}, 5)).toEqual({});
  });

  it("組の状態と、集計", () => {
    const groups = [g, group([3, 4])];
    expect(groupStatus(g, {})).toBe("none");
    expect(groupStatus(g, { 0: "keep" })).toBe("partial");
    const marks = keepOnly(g, { 3: "keep" }, 0);
    expect(groupStatus(g, marks)).toBe("done");
    const images = [0, 1, 2, 3, 4].map((i) => image(i, { bytes: i * 100 }));
    expect(summarize(groups, marks, images)).toEqual({
      decidedGroups: 1,
      deleteGroups: 1,
      deleteIds: [1, 2],
      deleteBytes: 300,
      undecidedImages: 1,
    });
  });

  it("おすすめの適用は、手で指定した組を変えない", () => {
    const groups = [group([0, 1, 2], 2), group([3, 4], 4)];
    const applied = applyRecommended(groups, { 3: "keep" });
    expect(applied).toEqual({ marks: { 0: "delete", 1: "delete", 2: "keep", 3: "keep" }, groups: 1, deletes: 2 });
  });

  it("次の未判定の組へ進み、末尾の次は先頭へ戻る", () => {
    const groups = [group([0, 1]), group([2, 3]), group([4, 5])];
    const done = keepOnly(groups[1], keepOnly(groups[2], {}, 4), 2);
    expect(nextUndecided(groups, done, 0)).toBe(0);
    expect(nextUndecided(groups, {}, 2)).toBe(0);
    expect(nextUndecided(groups, keepOnly(groups[0], done, 0), 0)).toBeNull();
    expect(nextUndecided([], {}, 0)).toBeNull();
  });
});

describe("整理の後", () => {
  it("整理した画像の指定だけを消す", () => {
    const images = [image(0, { removed: true }), image(1), image(2)];
    expect(dropRemoved({ 0: "delete", 1: "delete", 2: "keep" }, images)).toEqual({ 1: "delete", 2: "keep" });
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

  it("割り当てた操作を返す", () => {
    expect(keyActionFor(press("K"), body)).toBe("keep");
    expect(keyActionFor(press("d"), body)).toBe("delete");
    expect(keyActionFor(press("s"), body)).toBe("keepOnly");
    expect(keyActionFor(press("ArrowDown"), body)).toBe("nextGroup");
    expect(keyActionFor(press("Enter"), body)).toBe("nextUndecided");
    expect(keyActionFor(press("x"), body)).toBeNull();
  });

  it("修飾キー、文字の入力中、ボタン上の Enter と Space は扱わない", () => {
    expect(keyActionFor(press("d", { ctrlKey: true }), body)).toBeNull();
    expect(keyActionFor(press("k", { metaKey: true }), body)).toBeNull();
    expect(keyActionFor(press("d"), { tag: "INPUT", role: null, editable: false })).toBeNull();
    expect(keyActionFor(press("ArrowLeft"), { tag: "SPAN", role: "slider", editable: false })).toBeNull();
    const button = { tag: "BUTTON", role: null, editable: false };
    expect(keyActionFor(press("Enter"), button)).toBeNull();
    expect(keyActionFor(press(" "), button)).toBeNull();
    expect(keyActionFor(press("d"), button)).toBe("delete");
  });

  it("押したままでは、移動だけを繰り返す", () => {
    expect(keyActionFor(press("d", { repeat: true }), body)).toBeNull();
    expect(keyActionFor(press("ArrowRight", { repeat: true }), body)).toBe("nextImage");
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
