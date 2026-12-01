import { describe, expect, it } from "vitest";

import type { Face, FaceGroup } from "@/lib/tauri/faces";

import { type AssignContext, effectiveTargets, toPlan } from "./assign";

/** 指定した枚数の顔を持つグループを作る。1 つの顔が 1 枚の画像。 */
function context(sizes: number[], patch: Partial<AssignContext> = {}): AssignContext {
  const faces: Face[] = [];
  const groups: FaceGroup[] = sizes.map((size, i) => ({
    number: i + 1,
    name: null,
    faceIds: Array.from({ length: size }, () => {
      const id = faces.length;
      faces.push({ id, imageId: id, bbox: [0, 0, 1, 1] });
      return id;
    }),
  }));
  return { groups, faces, choices: {}, minImages: 5, projects: [], language: "ja", ...patch };
}

const names = (c: AssignContext) =>
  [...effectiveTargets(c).values()].map((t) => (t.kind === "new" ? t.name : t.kind));

describe("振り分け先の初期値", () => {
  it("指定の枚数以上は新しいプロジェクト、未満は振り分けない", () => {
    expect(names(context([9, 5, 4]))).toEqual(["人物01", "人物02", "none"]);
    expect(names(context([9, 5, 4], { minImages: 4 }))).toEqual(["人物01", "人物02", "人物03"]);
  });

  it("枚数は、画像の数で数える", () => {
    const c = context([5]);
    // 2 つの顔が同じ画像
    c.faces[1] = { ...c.faces[1], imageId: 0 };
    expect(names(c)).toEqual(["none"]);
  });

  it("自動の名前は、既存のプロジェクトと重ならない連番にする", () => {
    const projects = [
      { id: "a", name: "人物01" },
      { id: "b", name: "人物03" },
    ];
    expect(names(context([9, 9, 9], { projects }))).toEqual(["人物02", "人物04", "人物05"]);
    expect(names(context([9], { language: "en" }))).toEqual(["person-01"]);
  });

  it("手で付けた名前と、指定した名前を使い、自動の名前はそれを避ける", () => {
    const c = context([9, 9, 9], { choices: { 3: { kind: "new", name: "人物01" } } });
    c.groups[1].name = "山田";
    expect(names(c)).toEqual(["人物02", "山田", "人物01"]);
  });

  it("入力中の空の名前は、そのままにする(確認でエラーになる)", () => {
    expect(names(context([9], { choices: { 1: { kind: "new", name: "" } } }))).toEqual([""]);
  });

  it("指定を優先し、削除されたプロジェクトの指定は初期値に戻す", () => {
    const projects = [{ id: "a", name: "A" }];
    const choices = {
      1: { kind: "none" as const },
      2: { kind: "existing" as const, projectId: "a" },
      3: { kind: "existing" as const, projectId: "gone" },
    };
    expect(names(context([9, 1, 9], { choices, projects }))).toEqual(["none", "existing", "人物01"]);
  });

  it("IPC の形にする", () => {
    expect(toPlan(effectiveTargets(context([9])))).toEqual([{ number: 1, target: { kind: "new", name: "人物01" } }]);
  });
});
