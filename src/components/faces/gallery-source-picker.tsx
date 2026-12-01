"use client";

import { ChevronDown } from "lucide-react";

import { ProjectDot } from "@/components/projects/project-dot";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { type GallerySelection, type Place, isChosen, selectionSize, togglePlace } from "@/lib/faces/gallery";
import { useT } from "@/lib/i18n/use-t";
import type { ProjectColor } from "@/lib/tauri/projects";
import { useProjectStore } from "@/stores/project-store";

/** 閉じた状態で、名前を並べる数の上限。超える場合は件数にする。 */
const MAX_NAMES = 3;

/** 解析するギャラリーの範囲を、チェックで複数選ぶ(docs/53 §18.1)。全部をまとめて選ぶ操作は置かない。 */
export function GallerySourcePicker({
  selection,
  disabled,
  onChange,
}: {
  selection: GallerySelection;
  disabled: boolean;
  onChange: (selection: GallerySelection) => void;
}) {
  const t = useT();
  const projects = useProjectStore((s) => s.projects);
  const unassigned = useProjectStore((s) => s.totals.unassigned);
  const items: { place: Place; name: string; color: ProjectColor | null; count: number }[] = [
    { place: null, name: t("scope.unassigned"), color: null, count: unassigned },
    ...projects.map((p) => ({ place: p.id, name: p.name, color: p.color, count: p.imageCount })),
  ];
  const chosen = items.filter((i) => isChosen(selection, i.place));
  const size = selectionSize(selection, projects, unassigned);
  const label =
    chosen.length === 0
      ? t("faces.gallery.none")
      : chosen.length > MAX_NAMES
        ? t("faces.gallery.places").replace("{n}", String(chosen.length))
        : chosen.map((i) => i.name).join(t("faces.list.separator"));

  return (
    <Popover>
      <PopoverTrigger
        render={
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="max-w-md min-w-48 justify-between"
            disabled={disabled}
            aria-label={`${t("faces.gallery.select")}: ${label}`}
          />
        }
      >
        <span className="min-w-0 truncate">{label}</span>
        <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
          {t("faces.group.count").replace("{n}", String(size.images))}
        </span>
        <ChevronDown />
      </PopoverTrigger>
      <PopoverContent className="text-sm">
        <fieldset className="flex max-h-64 flex-col gap-1 overflow-y-auto">
          <legend className="sr-only">{t("faces.gallery.select")}</legend>
          {items.map((item) => {
            const checked = isChosen(selection, item.place);
            return (
              <label
                key={item.place ?? ""}
                className="flex items-center gap-2 rounded-md px-1 py-1 hover:bg-accent has-disabled:opacity-50"
              >
                <input
                  type="checkbox"
                  className="size-4 shrink-0 accent-primary"
                  checked={checked}
                  // 0 枚の項目は選べない。選択済みなら、外すことはできる
                  disabled={item.count === 0 && !checked}
                  onChange={() => onChange(togglePlace(selection, item.place))}
                />
                <ProjectDot color={item.color} />
                <span className="min-w-0 flex-1 truncate" title={item.name}>
                  {item.name}
                </span>
                <span className="shrink-0 text-xs text-muted-foreground tabular-nums">
                  {t("faces.group.count").replace("{n}", String(item.count))}
                </span>
              </label>
            );
          })}
        </fieldset>
      </PopoverContent>
    </Popover>
  );
}
