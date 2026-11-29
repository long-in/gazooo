"use client";

import type { Place } from "@/lib/faces/gallery";
import { useT } from "@/lib/i18n/use-t";
import { useProjectStore } from "@/stores/project-store";

/** 場所ごとの枚数を「未分類 12 枚、キャラA 30 枚」の形にする(docs/53 §18)。 */
export function usePlaceList() {
  const t = useT();
  const projects = useProjectStore((s) => s.projects);
  const name = (place: Place) =>
    place === null ? t("scope.unassigned") : (projects.find((p) => p.id === place)?.name ?? t("faces.place.deleted"));
  return (entries: { place: Place; count: number }[]) =>
    entries
      .map((e) => t("faces.place.count").replace("{name}", name(e.place)).replace("{n}", String(e.count)))
      .join(t("faces.list.separator"));
}
