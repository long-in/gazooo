import { describe, expect, it } from "vitest";

import type { Project } from "@/lib/tauri/projects";

import { exportItems, initialSelection, selectedItems, toRequest, UNASSIGNED_KEY } from "./export-selection";

const proj = (id: string, imageCount: number): Project => ({
  id,
  name: id,
  color: null,
  sortOrder: 0,
  imageCount,
  coverImageId: null,
  hasLastParams: false,
  createdAt: 0,
  updatedAt: 0,
});

describe("export selection", () => {
  const items = exportItems([proj("a", 2), proj("empty", 0)], 3);

  it("lists projects in order and unassigned last", () => {
    expect(items.map((i) => i.key)).toEqual(["a", "empty", UNASSIGNED_KEY]);
  });

  it("preselects only the project or unassigned scope", () => {
    expect(initialSelection({ projectId: "a" })).toEqual(["a"]);
    expect(initialSelection("unassigned")).toEqual([UNASSIGNED_KEY]);
    expect(initialSelection("all")).toEqual([]);
    expect(initialSelection("favorites")).toEqual([]);
  });

  it("drops empty and unknown entries and builds the request", () => {
    const chosen = selectedItems(items, ["a", "empty", "gone", UNASSIGNED_KEY]);
    expect(chosen.map((i) => i.key)).toEqual(["a", UNASSIGNED_KEY]);
    expect(toRequest(chosen)).toEqual({ projectIds: ["a"], includeUnassigned: true });
    expect(toRequest(selectedItems(items, ["a"]))).toEqual({ projectIds: ["a"], includeUnassigned: false });
  });
});
