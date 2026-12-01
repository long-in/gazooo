import type { Project } from "@/lib/tauri/projects";

import type { ScopeEntry } from "./scope";

/** 一括ダウンロード(docs/56)の選択で、未分類を表すキー(プロジェクト ID は UUID なので衝突しない)。 */
export const UNASSIGNED_KEY = "unassigned";

export interface ExportItem {
  key: string;
  /** 未分類は null。 */
  project: Project | null;
  count: number;
}

/** 一覧の並びはスコープパネルと同じで、未分類は末尾(§2.2)。 */
export const exportItems = (projects: Project[], unassigned: number): ExportItem[] => [
  ...projects.map((p) => ({ key: p.id, project: p, count: p.imageCount })),
  { key: UNASSIGNED_KEY, project: null, count: unassigned },
];

/** 下端のボタンから開いたときの初期選択(§2.1)。「すべて」「お気に入り」では何も選ばない。 */
export function initialSelection(active: ScopeEntry): string[] {
  if (active === "unassigned") return [UNASSIGNED_KEY];
  return typeof active === "object" ? [active.projectId] : [];
}

/** 画像のある項目だけが選べる。選んだあとに 0 枚・削除になった項目は外す。 */
export const selectedItems = (items: ExportItem[], selected: string[]) =>
  items.filter((i) => i.count > 0 && selected.includes(i.key));

export const toRequest = (items: ExportItem[]) => ({
  projectIds: items.flatMap((i) => (i.project ? [i.project.id] : [])),
  includeUnassigned: items.some((i) => i.project === null),
});

