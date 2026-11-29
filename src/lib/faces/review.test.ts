import { describe, expect, it } from "vitest";

import type { Face, FacesResult, FacesStatus } from "@/lib/tauri/faces";

import {
  analyzeBlockReason,
  faceBoxStyle,
  facesOf,
  groupLabel,
  imageCount,
  keepExisting,
  noFaceImages,
  strictnessAt,
  strictnessPosition,
  toggled,
} from "./review";

const folder = (images: number, tooMany = false) => ({
  source: "folder" as const,
  dir: "D:\\x",
  images,
  subDirs: 0,
  tooMany,
  excluded: 0,
  sources: [],
});

const chosen = (images: number, places = 1) => ({ places, images });

const status = (patch: Partial<FacesStatus> = {}): FacesStatus => ({
  modelInstalled: true,
  vcRuntime: { ok: true, found: "14.50", required: "14.44", installerUrl: "https://example.invalid" },
  downloadBytes: 0,
  modelDownload: null,
  input: folder(3),
  running: null,
  hasResult: false,
  ...patch,
});

const image = (id: number, faceIds: number[], removed: boolean) => ({
  id,
  name: String(id),
  width: 1,
  height: 1,
  faceIds,
  bytes: 1,
  modifiedAt: null,
  removed,
  sharpness: null,
  projectId: null,
});

const face = (id: number, imageId: number): Face => ({ id, imageId, bbox: [0, 0, 10, 10] });

describe("まとめ方", () => {
  it("左端が最も厳しく、往復で同じ位置になる", () => {
    expect(strictnessAt(0)).toBe(0.5);
    expect(strictnessAt(4)).toBe(0.3);
    expect(strictnessPosition(0.4)).toBe(2);
    for (let i = 0; i < 5; i++) expect(strictnessPosition(strictnessAt(i))).toBe(i);
  });

  it("範囲外は端にする", () => {
    expect(strictnessAt(-3)).toBe(0.5);
    expect(strictnessAt(99)).toBe(0.3);
  });
});

describe("グループの表示", () => {
  it("名前が無ければ番号から作り、桁をそろえる", () => {
    expect(groupLabel({ name: null, number: 1 }, "ja", 9)).toBe("人物01");
    expect(groupLabel({ name: null, number: 7 }, "en", 304)).toBe("person-007");
    expect(groupLabel({ name: "山田", number: 1 }, "ja", 9)).toBe("山田");
  });

  it("画像の枚数は、同じ画像の顔をまとめて数える", () => {
    expect(imageCount([0, 1, 2], [face(0, 5), face(1, 5), face(2, 6)])).toBe(2);
  });

  it("顔がない画像を数える", () => {
    expect(
      noFaceImages([
        image(0, [], false),
        image(1, [0], false),
        // 整理した画像は数えない
        image(2, [], true),
      ]),
    ).toBe(1);
  });

  it("類似画像だけなら、モデルとランタイムがなくても解析できる", () => {
    const status = {
      running: null,
      modelInstalled: false,
      vcRuntime: { ok: false },
      input: { source: "folder", images: 3, tooMany: false },
    } as unknown as Parameters<typeof analyzeBlockReason>[0];
    expect(analyzeBlockReason(status, "folder", chosen(0), { faces: false, similar: true })).toBeNull();
    expect(analyzeBlockReason(status, "folder", chosen(0), { faces: true, similar: true })).toBe("model");
    expect(analyzeBlockReason(status, "folder", chosen(0), { faces: false, similar: false })).toBe("noKinds");
    // ギャラリーは、選択にかかわらず人物の分類
    expect(analyzeBlockReason(status, "gallery", chosen(3), { faces: false, similar: true })).toBe("model");
  });

  it("開く対象の顔を返し、消えたグループは null", () => {
    const result = { groups: [{ number: 2, name: null, faceIds: [1, 2] }], unclassified: [3] } as FacesResult;
    expect(facesOf(result, 2)).toEqual([1, 2]);
    expect(facesOf(result, "unclassified")).toEqual([3]);
    expect(facesOf(result, 1)).toBeNull();
  });
});

describe("解析を始められる条件", () => {
  it("そろっていれば始められる", () => {
    expect(analyzeBlockReason(status())).toBeNull();
  });

  it("理由を、先に対処するものから返す", () => {
    const running = { runId: "r", done: 0, total: 1, faces: 0 };
    expect(analyzeBlockReason(status({ running, modelInstalled: false }))).toBe("running");
    expect(analyzeBlockReason(status({ modelInstalled: false, input: null }))).toBe("model");
    const vcRuntime = { ...status().vcRuntime, ok: false };
    expect(analyzeBlockReason(status({ vcRuntime }))).toBe("vcRuntime");
    expect(analyzeBlockReason(status({ input: null }))).toBe("noInput");
    expect(analyzeBlockReason(status({ input: folder(0) }))).toBe("noImages");
    expect(analyzeBlockReason(status({ input: folder(10001, true) }))).toBe("tooMany");
  });

  it("ギャラリーは、フォルダの指定に関係なく、選んだ範囲に画像があれば始められる", () => {
    expect(analyzeBlockReason(status({ input: null }), "gallery", chosen(3))).toBeNull();
    expect(analyzeBlockReason(status(), "gallery", chosen(0, 0))).toBe("noSelection");
    expect(analyzeBlockReason(status(), "gallery", chosen(0))).toBe("noGalleryImages");
    expect(analyzeBlockReason(status({ modelInstalled: false }), "gallery", chosen(3))).toBe("model");
    const gallery = { ...folder(3), source: "gallery" as const };
    expect(analyzeBlockReason(status({ input: gallery }), "folder")).toBe("noInput");
  });
});

describe("選択と枠", () => {
  it("選択を切り替え、無くなったものを外す", () => {
    expect(toggled([1], 2)).toEqual([1, 2]);
    expect(toggled([1, 2], 1)).toEqual([2]);
    expect(keepExisting([1, 2, 3], [3, 1])).toEqual([1, 3]);
  });

  it("顔の枠を割合にし、はみ出しは切る", () => {
    expect(faceBoxStyle([50, 20, 100, 60], 200, 100)).toEqual({
      left: "25%",
      top: "20%",
      width: "25%",
      height: "40%",
    });
    expect(faceBoxStyle([-20, -10, 250, 50], 200, 100)).toEqual({
      left: "0%",
      top: "0%",
      width: "100%",
      height: "50%",
    });
  });
});
