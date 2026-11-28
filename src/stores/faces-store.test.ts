import { beforeEach, describe, expect, it, vi } from "vitest";

import type { FacesFinished, FacesResult, FacesStatus } from "@/lib/tauri/faces";

const api = vi.hoisted(() => ({
  facesStatus: vi.fn(),
  facesGetResult: vi.fn(),
  facesAnalyze: vi.fn(),
  facesRegroup: vi.fn(),
  facesDiscard: vi.fn(),
  facesUseGallery: vi.fn(),
  facesAssignUndo: vi.fn(),
}));
const handlers = vi.hoisted(() => ({ finished: null as ((f: FacesFinished) => void) | null }));

vi.mock("@/lib/tauri/faces", () => api);
vi.mock("@/lib/tauri/events", () => ({
  onFacesProgress: vi.fn(async () => () => {}),
  onFacesModel: vi.fn(async () => () => {}),
  onFacesFinished: vi.fn(async (h: (f: FacesFinished) => void) => {
    handlers.finished = h;
    return () => {};
  }),
}));

const { useFacesStore } = await import("./faces-store");

const status = (patch: Partial<FacesStatus> = {}) => ({ running: null, hasResult: false, ...patch }) as FacesStatus;
const result = (runId: string) => ({ runId }) as FacesResult;

beforeEach(() => {
  vi.clearAllMocks();
  useFacesStore.setState({
    status: null,
    result: null,
    finished: null,
    modelEnded: null,
    choices: {},
    minImages: 5,
    undone: null,
  });
});

describe("faces-store", () => {
  it("完了の通知で、結果を読み込む", async () => {
    api.facesStatus.mockResolvedValue(status());
    await useFacesStore.getState().init();
    expect(useFacesStore.getState().result).toBeNull();

    api.facesStatus.mockResolvedValue(status({ hasResult: true }));
    api.facesGetResult.mockResolvedValue(result("a"));
    handlers.finished?.({ runId: "a", outcome: "done", error: null });
    await vi.waitFor(() => expect(useFacesStore.getState().result?.runId).toBe("a"));
  });

  it("解析を始めると前の結果を消し、開始に失敗しても状態を読み直す", async () => {
    useFacesStore.setState({ result: result("old") });
    api.facesAnalyze.mockRejectedValue({ code: "VALIDATION", message: "x" });
    api.facesStatus.mockResolvedValue(status());
    await expect(useFacesStore.getState().analyze()).rejects.toMatchObject({ code: "VALIDATION" });
    expect(useFacesStore.getState().result).toBeNull();
    expect(api.facesStatus).toHaveBeenCalled();
  });

  it("待っている間に破棄された結果への修正は反映しない", async () => {
    useFacesStore.setState({ result: result("a") });
    let resolve: (r: FacesResult) => void = () => {};
    api.facesRegroup.mockReturnValue(new Promise<FacesResult>((r) => (resolve = r)));
    const pending = useFacesStore.getState().regroup(0.35);
    useFacesStore.setState({ result: null });
    resolve(result("a"));
    await pending;
    expect(useFacesStore.getState().result).toBeNull();
  });

  it("まとめ方を変えると振り分け先の指定が消え、同じ値なら残る", async () => {
    useFacesStore.setState({ result: { runId: "a", strictness: 0.4 } as FacesResult });
    useFacesStore.getState().setChoice(1, { kind: "none" });
    api.facesRegroup.mockResolvedValue({ runId: "a", strictness: 0.4 });
    await useFacesStore.getState().regroup(0.4);
    expect(useFacesStore.getState().choices).toEqual({ 1: { kind: "none" } });
    api.facesRegroup.mockResolvedValue({ runId: "a", strictness: 0.35 });
    await useFacesStore.getState().regroup(0.35);
    expect(useFacesStore.getState().choices).toEqual({});
  });

  it("ギャラリーは、対象を選んでから解析する", async () => {
    const order: string[] = [];
    api.facesUseGallery.mockImplementation(async () => void order.push("use"));
    api.facesAnalyze.mockImplementation(async () => void order.push("analyze"));
    api.facesStatus.mockResolvedValue(status());
    await useFacesStore.getState().analyzeGallery("newest");
    expect(order).toEqual(["use", "analyze"]);
  });

  it("取り消すと、結果と取り消しの内容を反映する", async () => {
    useFacesStore.setState({ result: result("a") });
    const outcome = { restored: 2, deletedProjects: 1, keptProjects: 0 };
    api.facesAssignUndo.mockResolvedValue({ outcome, result: result("a") });
    await useFacesStore.getState().undoAssign();
    expect(useFacesStore.getState().undone).toEqual(outcome);
  });

  it("枚数の指定は範囲に収める", () => {
    useFacesStore.getState().setMinImages(0);
    expect(useFacesStore.getState().minImages).toBe(2);
    useFacesStore.getState().setMinImages(Number.NaN);
    expect(useFacesStore.getState().minImages).toBe(5);
  });

  it("結果が無ければ、修正は何もしない", async () => {
    await useFacesStore.getState().regroup(0.35);
    expect(api.facesRegroup).not.toHaveBeenCalled();
  });
});
