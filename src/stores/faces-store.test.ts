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
  facesSimilarRegroup: vi.fn(),
  facesCleanupTrash: vi.fn(),
  facesCleanupMove: vi.fn(),
  facesCleanupUndo: vi.fn(),
  facesCleanupCancel: vi.fn(),
  facesPickCleanupDir: vi.fn(),
}));
const handlers = vi.hoisted(() => ({ finished: null as ((f: FacesFinished) => void) | null }));

vi.mock("@/lib/tauri/faces", () => api);
vi.mock("@/lib/tauri/events", () => ({
  onFacesProgress: vi.fn(async () => () => {}),
  onFacesCleanup: vi.fn(async () => () => {}),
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
    source: "folder",
    kinds: { faces: true, similar: true },
    keeps: {},
    skipConfirm: false,
    moveDir: null,
    activeGroup: null,
    cleaning: null,
    cleaned: null,
  });
});

describe("faces-store", () => {
  it("選んだ内容で解析し、ギャラリーは人物の分類だけにする", async () => {
    api.facesStatus.mockResolvedValue(status());
    useFacesStore.setState({ kinds: { faces: false, similar: true }, keeps: { 1: true }, skipConfirm: true, moveDir: "x" });
    await useFacesStore.getState().analyze();
    expect(api.facesAnalyze).toHaveBeenLastCalledWith({ faces: false, similar: true });
    expect(useFacesStore.getState()).toMatchObject({ keeps: {}, skipConfirm: false, moveDir: null });

    useFacesStore.setState({ source: "gallery" });
    await useFacesStore.getState().analyze();
    expect(api.facesAnalyze).toHaveBeenLastCalledWith({ faces: true, similar: false });
  });

  const similarView = (removed: number[], groups: number[][], runId = "a") =>
    ({
      runId,
      images: [0, 1, 2].map((id) => ({ id, removed: removed.includes(id) })),
      similar: { level: "near", groups: groups.map((imageIds) => ({ imageIds, identical: [] })) },
    }) as unknown as FacesResult;

  it("整理の間は重ねて実行せず、残った組の選択を合わせる", async () => {
    useFacesStore.setState({ result: similarView([], [[0, 1, 2]]), keeps: { 0: true }, activeGroup: 0 });
    let finish: (v: unknown) => void = () => {};
    api.facesCleanupTrash.mockReturnValue(new Promise((r) => (finish = r)));
    const running = useFacesStore.getState().cleanup("trash", [1, 2]);
    expect(useFacesStore.getState().cleaning).toEqual({ done: 0, total: 2, kind: "trash", cancelling: false });
    await useFacesStore.getState().cleanup("trash", [1]);
    expect(api.facesCleanupTrash).toHaveBeenCalledTimes(1);
    finish({ done: 1, cancelled: 0, skipped: [{ name: "c", reason: "x" }], result: similarView([1], [[0, 2]]) });
    await running;
    const state = useFacesStore.getState();
    // 残った画像 2 は、引き続き削除の対象
    expect(state.keeps).toEqual({ 0: true });
    expect(state.cleaned).toMatchObject({ kind: "trash", done: 1, cancelled: 0 });
    expect(state.cleaning).toBeNull();
  });

  it("移動を元に戻した組は未選択になり、戻った画像が削除の対象にならない", async () => {
    useFacesStore.setState({ result: similarView([1, 2], []), keeps: { 0: true } });
    api.facesCleanupUndo.mockResolvedValue({ done: 2, cancelled: 0, skipped: [], result: similarView([], [[0, 1, 2]]) });
    await useFacesStore.getState().undoMove();
    expect(useFacesStore.getState().keeps).toEqual({});
  });

  it("中止は実行中だけ送り、取り消しは中止できない", async () => {
    await useFacesStore.getState().cancelCleanup();
    expect(api.facesCleanupCancel).not.toHaveBeenCalled();
    useFacesStore.setState({ result: similarView([], [[0, 1]]), cleaning: { done: 0, total: 1, kind: "undo", cancelling: false } });
    await useFacesStore.getState().cancelCleanup();
    expect(api.facesCleanupCancel).not.toHaveBeenCalled();
    useFacesStore.setState({ cleaning: { done: 0, total: 2, kind: "trash", cancelling: false } });
    await useFacesStore.getState().cancelCleanup();
    expect(api.facesCleanupCancel).toHaveBeenCalledWith("a");
    expect(useFacesStore.getState().cleaning?.cancelling).toBe(true);
  });

  it("移動先は選んだものを覚え、選ばなければ変えない", async () => {
    useFacesStore.setState({ result: similarView([], []) });
    api.facesPickCleanupDir.mockResolvedValueOnce("E:/keep").mockResolvedValueOnce(null);
    expect(await useFacesStore.getState().chooseMoveDir()).toBe("E:/keep");
    expect(await useFacesStore.getState().chooseMoveDir()).toBeNull();
    expect(useFacesStore.getState().moveDir).toBe("E:/keep");
  });

  it("整理が失敗したら、結果を読み直して選択を合わせる", async () => {
    useFacesStore.setState({ result: similarView([], [[0, 1, 2]]), keeps: { 0: true, 1: true } });
    api.facesCleanupMove.mockRejectedValue({ code: "VALIDATION", message: "x" });
    api.facesGetResult.mockResolvedValue(similarView([1], [[0, 2]]));
    await expect(useFacesStore.getState().cleanup("move", [1])).rejects.toBeDefined();
    expect(useFacesStore.getState().keeps).toEqual({ 0: true });
    expect(useFacesStore.getState().cleaning).toBeNull();
  });

  it("類似画像の分け直しは選択を消し、同じ基準なら何もしない", async () => {
    const similar = (level: "near" | "similar") => ({ runId: "a", similar: { level, groups: [] } }) as unknown as FacesResult;
    useFacesStore.setState({ result: similar("near"), keeps: { 1: true }, activeGroup: 1 });
    await useFacesStore.getState().regroupSimilar("near");
    expect(api.facesSimilarRegroup).not.toHaveBeenCalled();
    expect(useFacesStore.getState().keeps).toEqual({ 1: true });

    api.facesSimilarRegroup.mockRejectedValueOnce({ code: "VALIDATION", message: "x" });
    await expect(useFacesStore.getState().regroupSimilar("similar")).rejects.toBeDefined();
    expect(useFacesStore.getState().keeps).toEqual({ 1: true });

    api.facesSimilarRegroup.mockResolvedValue(similar("similar"));
    await useFacesStore.getState().regroupSimilar("similar");
    expect(useFacesStore.getState().keeps).toEqual({});
    expect(useFacesStore.getState().activeGroup).toBeNull();
  });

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
    await useFacesStore.getState().analyzeGallery("newest", { unassigned: true, projectIds: ["p"] });
    expect(order).toEqual(["use", "analyze"]);
    expect(api.facesUseGallery).toHaveBeenLastCalledWith("newest", true, ["p"]);
  });

  it("取り消すと、結果と取り消しの内容を反映する", async () => {
    useFacesStore.setState({ result: result("a") });
    const outcome = { restored: 2, orphaned: 0, deletedProjects: 1, keptProjects: 0 };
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
