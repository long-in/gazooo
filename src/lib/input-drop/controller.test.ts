import { describe, expect, it, vi } from "vitest";

import type { DropImport, InputImage } from "@/lib/tauri/inputs";

import { createDropController, type DropDeps, type DropZoneConfig } from "./controller";

const image = (name: string): InputImage => ({ path: `inputs/${name}.png`, filePath: name, width: 8, height: 8 });
const result = (patch: Partial<DropImport> = {}): DropImport => ({
  images: [image("a")],
  failed: [],
  folders: 0,
  overflow: 0,
  ...patch,
});
const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** 座標が (100, 100) より手前なら欄 "left"、それ以外は欄の外、という画面。 */
function setup(overrides: Partial<DropDeps> = {}) {
  const at = vi.fn((x: number, y: number) => {
    const id = x < 100 && y < 100 ? "left" : null;
    return { closest: () => (id ? { getAttribute: () => id } : null) } as unknown as Element;
  });
  const deps = {
    setAccepting: vi.fn(async () => {}),
    importDrop: vi.fn(async () => result()),
    elementAt: at,
    pixelRatio: () => 1.5,
    notify: vi.fn(),
    onHighlight: vi.fn(),
    ...overrides,
  } satisfies DropDeps;
  const zone = { multiple: true, room: () => 3, onImages: vi.fn() } satisfies DropZoneConfig;
  return { deps, zone, controller: createDropController(deps) };
}

describe("drop controller", () => {
  it("accepts only while a zone exists, without flapping when zones are swapped", async () => {
    const { deps, zone, controller } = setup();
    const first = controller.register("left", () => zone);
    await flush();
    expect(vi.mocked(deps.setAccepting).mock.calls).toEqual([[true]]);

    first();
    const second = controller.register("other", () => zone);
    await flush();
    expect(vi.mocked(deps.setAccepting).mock.calls).toEqual([[true]]);

    second();
    await flush();
    expect(vi.mocked(deps.setAccepting).mock.calls).toEqual([[true], [false]]);
  });

  it("converts physical pixels to CSS pixels to find the zone", () => {
    const { deps, zone, controller } = setup();
    controller.register("left", () => zone);
    controller.drag("over", 120, 90);
    expect(deps.elementAt).toHaveBeenLastCalledWith(80, 60);
    expect(deps.onHighlight).toHaveBeenLastCalledWith(true, "left");
    controller.drag("over", 300, 90);
    expect(deps.onHighlight).toHaveBeenLastCalledWith(true, null);
    controller.drag("leave", 0, 0);
    expect(deps.onHighlight).toHaveBeenLastCalledWith(false, null);
  });

  it("imports into the zone under the cursor and ignores drops outside any zone", async () => {
    const { deps, zone, controller } = setup();
    controller.register("left", () => zone);
    await controller.drop("d1", 600, 600);
    expect(deps.importDrop).not.toHaveBeenCalled();
    await controller.drop("d2", 30, 30);
    expect(deps.importDrop).toHaveBeenCalledWith("d2", 3);
    expect(zone.onImages).toHaveBeenCalledWith([image("a")]);
    expect(deps.notify).not.toHaveBeenCalled();
  });

  it("asks for one image for a single zone and reports what was not added", async () => {
    const failed = [{ name: "x.txt", message: "ng" }];
    const { deps, zone, controller } = setup({
      importDrop: vi.fn(async () => result({ failed, folders: 1, overflow: 2 })),
    });
    controller.register("left", () => ({ ...zone, multiple: false, room: () => 0 }));
    await controller.drop("d", 0, 0);
    expect(deps.importDrop).toHaveBeenCalledWith("d", 1);
    expect(vi.mocked(deps.notify).mock.calls.map(([n]) => n)).toEqual([
      { kind: "failed", failed },
      { kind: "folders", count: 1 },
      { kind: "overflow", count: 2, multiple: false },
    ]);
  });

  it("does not import into a full zone, and reports import errors", async () => {
    const error = new Error("boom");
    const { deps, zone, controller } = setup({ importDrop: vi.fn(async () => Promise.reject(error)) });
    let room = 0;
    controller.register("left", () => ({ ...zone, room: () => room }));
    await controller.drop("d", 0, 0);
    expect(deps.importDrop).not.toHaveBeenCalled();
    expect(deps.notify).toHaveBeenLastCalledWith({ kind: "full" });
    room = 1;
    await controller.drop("d", 0, 0);
    expect(deps.notify).toHaveBeenLastCalledWith({ kind: "error", error });
    expect(zone.onImages).not.toHaveBeenCalled();
  });
});
