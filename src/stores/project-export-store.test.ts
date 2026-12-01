import { beforeEach, describe, expect, it, vi } from "vitest";

import type { ProjectExportDone } from "@/lib/tauri/project-export";

const projectExportStart = vi.fn<(ids: string[], unassigned: boolean) => Promise<{ jobId: string; total: number }>>();
const projectExportCancel = vi.fn<(id: string) => Promise<void>>();
vi.mock("@/lib/tauri/project-export", () => ({
  projectExportStart: (i: string[], u: boolean) => projectExportStart(i, u),
  projectExportCancel: (id: string) => projectExportCancel(id),
  projectExportGetDir: vi.fn(),
  projectExportPickDir: vi.fn(),
}));

import { useProjectExportStore } from "./project-export-store";

const st = () => useProjectExportStore.getState();
const done = (jobId: string): ProjectExportDone => ({
  jobId,
  saved: 2,
  skipped: 0,
  failed: [],
  failedCount: 0,
  cancelled: false,
  error: null,
});

describe("project export store", () => {
  beforeEach(() => {
    useProjectExportStore.setState({ open: false, selected: [], run: null, result: null });
    projectExportStart.mockReset().mockResolvedValue({ jobId: "j1", total: 5 });
    projectExportCancel.mockReset().mockResolvedValue(undefined);
  });

  it("keeps the progress when the dialog is closed and reopened", async () => {
    st().openDialog(["a"]);
    await st().start(["a"], false, 4);
    st().applyProgress({ jobId: "j1", done: 3, total: 5, projectName: "A" });
    st().close();
    st().openDialog(["b"]);
    expect(st().open).toBe(true);
    expect(st().selected).toEqual(["a"]);
    expect(st().run).toEqual({ jobId: "j1", done: 3, total: 5, projectName: "A" });
    st().cancel();
    expect(projectExportCancel).toHaveBeenCalledWith("j1");
  });

  it("ignores events of other jobs and keeps the result until the next open", async () => {
    await st().start(["a"], false, 5);
    st().applyProgress({ jobId: "old", done: 1, total: 9, projectName: null });
    expect(st().run?.done).toBe(0);
    expect(st().applyDone(done("old"))).toBe(false);
    expect(st().applyDone(done("j1"))).toBe(true);
    expect(st().run).toBeNull();
    st().showResult();
    expect(st().result?.saved).toBe(2);
    st().openDialog([]);
    expect(st().result).toBeNull();
  });

  it("does not revive the run when the result arrives before the start response", async () => {
    projectExportStart.mockImplementation(async () => {
      st().applyDone(done("j1"));
      return { jobId: "j1", total: 2 };
    });
    await st().start(["a"], false, 2);
    expect(st().run).toBeNull();
    expect(st().result?.jobId).toBe("j1");
  });

  it("clears the run when starting fails", async () => {
    projectExportStart.mockRejectedValue({ code: "VALIDATION", message: "no" });
    await expect(st().start(["a"], false, 2)).rejects.toMatchObject({ code: "VALIDATION" });
    expect(st().run).toBeNull();
  });
});
