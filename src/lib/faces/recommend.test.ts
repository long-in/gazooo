import { describe, expect, it } from "vitest";

import type { FaceImage } from "@/lib/tauri/faces";

import { type Criteria, type CriterionId, defaultCriteria, extensionOf, moveItem, parseCriteria, recommend } from "./recommend";

const image = (id: number, patch: Partial<FaceImage> = {}): FaceImage => ({
  id,
  name: `${id}.jpg`,
  width: 100,
  height: 100,
  faceIds: [],
  bytes: 10,
  modifiedAt: 1000,
  removed: false,
  sharpness: 100,
  projectId: null,
  ...patch,
});

/** `ids` の順に、その基準だけを使う。 */
const only = (...ids: CriterionId[]): Criteria => ({
  ...defaultCriteria,
  order: [
    ...ids.map((id) => ({ id, enabled: true })),
    ...defaultCriteria.order.filter((o) => !ids.includes(o.id)).map((o) => ({ id: o.id, enabled: false })),
  ],
});

describe("おすすめ", () => {
  it("初期値は、解像度 → ファイルサイズ → 古い", () => {
    const images = [image(0), image(1, { bytes: 20 }), image(2, { width: 200, bytes: 1 })];
    expect(recommend(images, defaultCriteria)).toEqual({ id: 2, reason: "resolution" });
    expect(recommend(images.slice(0, 2), defaultCriteria)).toEqual({ id: 1, reason: "bytes" });
    expect(recommend([image(0, { modifiedAt: 2000 }), image(1)], defaultCriteria)).toEqual({ id: 1, reason: "modified" });
  });

  it("全て同じなら名前の順にする", () => {
    expect(recommend([image(0, { name: "b.jpg" }), image(1, { name: "a.jpg" })], defaultCriteria)).toEqual({
      id: 1,
      reason: "name",
    });
    expect(recommend([], defaultCriteria)).toBeNull();
  });

  it("優先順位を入れ替えると、結果が変わる", () => {
    const images = [image(0, { width: 200, bytes: 1 }), image(1, { bytes: 99 })];
    expect(recommend(images, only("resolution", "bytes"))?.id).toBe(0);
    expect(recommend(images, only("bytes", "resolution"))?.id).toBe(1);
  });

  it("新しい方を選べる。日時が分からない画像は後にする", () => {
    const images = [image(0, { modifiedAt: null }), image(1, { modifiedAt: 1 }), image(2, { modifiedAt: 2 })];
    expect(recommend(images, only("modified"))?.id).toBe(1);
    expect(recommend(images, { ...only("modified"), modified: "newest" })?.id).toBe(2);
  });

  it("鮮明さは 10% 以内を差がないとし、並び順で結果が変わらない", () => {
    const images = [
      image(0, { sharpness: 100, bytes: 1 }),
      image(1, { sharpness: 95, bytes: 5 }),
      image(2, { sharpness: 88, bytes: 9 }),
      image(3, { sharpness: null, bytes: 99 }),
    ];
    // 100 から 10% 以内は 0 と 1。その中ではファイルサイズ
    const criteria = only("sharpness", "bytes");
    expect(recommend(images, criteria)).toEqual({ id: 1, reason: "bytes" });
    expect(recommend([...images].reverse(), criteria)).toEqual({ id: 1, reason: "bytes" });
    expect(recommend([image(0, { sharpness: 100 }), image(1, { sharpness: 50 })], criteria)).toEqual({
      id: 0,
      reason: "sharpness",
    });
  });

  it("拡張子は指定した順で、表記の違いはそろえ、一覧に無いものは最後にする", () => {
    expect(extensionOf("a/b.JPEG")).toBe("jpg");
    expect(extensionOf("x.Tif")).toBe("tiff");
    expect(extensionOf("x.heif")).toBe("heic");
    expect(extensionOf("a.b\\noext")).toBeNull();
    expect(extensionOf("x.dat")).toBeNull();
    const images = [image(0, { name: "0.dat" }), image(1, { name: "1.jpeg" }), image(2, { name: "2.HEIC" })];
    expect(recommend(images, only("extension"))).toEqual({ id: 2, reason: "extension" });
    const jpegFirst: Criteria = { ...only("extension"), extensions: ["jpg", "png", "tiff", "webp", "heic", "bmp", "gif"] };
    expect(recommend(images, jpegFirst)?.id).toBe(1);
    expect(recommend(images.slice(0, 2), only("extension"))?.id).toBe(1);
  });

  it("使わない基準は無視する", () => {
    const images = [image(0, { width: 200 }), image(1, { bytes: 99 })];
    expect(recommend(images, only("bytes"))?.id).toBe(1);
  });
});

describe("基準の保存値", () => {
  it("正しい値はそのまま取り込む", () => {
    const saved = { ...only("extension", "sharpness"), modified: "newest" as const };
    expect(parseCriteria(JSON.parse(JSON.stringify(saved)))).toEqual(saved);
  });

  it("壊れた項目や知らない項目を除き、足りないものは使わないで足す", () => {
    const parsed = parseCriteria({
      order: [{ id: "bytes", enabled: true }, { id: "bytes", enabled: false }, { id: "color", enabled: true }, 5],
      modified: 3,
      extensions: ["gif", "exe", "gif"],
    });
    expect(parsed.order.map((o) => o.id)).toEqual(["bytes", "resolution", "sharpness", "extension", "modified"]);
    expect(parsed.order.filter((o) => o.enabled).map((o) => o.id)).toEqual(["bytes"]);
    expect(parsed.modified).toBe("oldest");
    expect(parsed.extensions).toEqual(["gif", "png", "tiff", "webp", "heic", "jpg", "bmp"]);
  });

  it("使う基準が 1 つも無い値や、形が違う値は初期値にする", () => {
    expect(parseCriteria(null)).toEqual(defaultCriteria);
    expect(parseCriteria({ order: [] })).toEqual(defaultCriteria);
    expect(parseCriteria({ order: "x" })).toEqual(defaultCriteria);
  });

  it("並べ替えは、端より先に動かない", () => {
    expect(moveItem([1, 2, 3], 0, 1)).toEqual([2, 1, 3]);
    expect(moveItem([1, 2, 3], 2, -1)).toEqual([1, 3, 2]);
    const items = [1, 2];
    expect(moveItem(items, 0, -1)).toBe(items);
    expect(moveItem(items, 5, -1)).toBe(items);
  });
});
