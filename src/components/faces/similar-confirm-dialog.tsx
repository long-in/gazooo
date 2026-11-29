"use client";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { type Marks, deleteIdsOf, groupKey, summarize } from "@/lib/faces/similar";
import { useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import type { FacesResult, SimilarGroup } from "@/lib/tauri/faces";

import { SimilarThumb } from "./similar-thumb";

function Pictures({ result, ids, label }: { result: FacesResult; ids: number[]; label: string }) {
  return (
    <div className="flex gap-2">
      <span className="w-16 shrink-0 text-xs text-muted-foreground">{label}</span>
      <ul className="flex min-w-0 flex-wrap gap-2">
        {ids.map((id) => (
          <li key={id} className="flex w-24 flex-col gap-0.5">
            <SimilarThumb runId={result.runId} imageId={id} className="size-24" />
            <span className="truncate text-left text-[11px] [direction:rtl]" title={result.images[id].name}>
              <bdi>{result.images[id].name}</bdi>
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** 実行前の確認(docs/57 §4.3)。ここで、ゴミ箱へ移すか、別の場所へ移動するかを選ぶ。 */
export function SimilarConfirmDialog({
  open,
  result,
  groups,
  marks,
  onClose,
  onGoto,
  onTrash,
  onMove,
}: {
  open: boolean;
  result: FacesResult;
  groups: SimilarGroup[];
  marks: Marks;
  onClose: () => void;
  onGoto: (key: number) => void;
  onTrash: (imageIds: number[]) => void;
  onMove: (imageIds: number[]) => void;
}) {
  const t = useT();
  const summary = summarize(groups, marks, result.images);
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-3xl">
        <DialogTitle className="pr-8">
          {t("similar.confirm.title")
            .replace("{count}", String(summary.deleteIds.length))
            .replace("{size}", formatBytes(summary.deleteBytes))
            .replace("{groups}", String(summary.deleteGroups))}
        </DialogTitle>
        <DialogDescription>
          {t("similar.confirm.undecided").replace("{n}", String(summary.undecidedImages))}
        </DialogDescription>
        <ul className="flex max-h-[55vh] flex-col gap-3 overflow-y-auto">
          {groups.map((group, index) => {
            const deleted = deleteIdsOf(group, marks);
            if (deleted.length === 0) return null;
            const kept = group.imageIds.filter((id) => marks[id] !== "delete");
            return (
              // 画面の外の行は描かず、多くの組でも重くならないようにする
              <li key={groupKey(group)} className="flex flex-col gap-2 rounded-lg border p-2 [contain-intrinsic-size:auto_16rem] [content-visibility:auto]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-sm font-medium">{t("similar.set.short").replace("{n}", String(index + 1))}</span>
                  <Button type="button" variant="ghost" size="sm" onClick={() => onGoto(groupKey(group))}>
                    {t("similar.confirm.goto").replace("{n}", String(index + 1))}
                  </Button>
                </div>
                <Pictures result={result} ids={kept} label={t("similar.confirm.kept")} />
                <Pictures result={result} ids={deleted} label={t("similar.confirm.deleted")} />
              </li>
            );
          })}
        </ul>
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("similar.confirm.back")}
          </Button>
          <Button type="button" variant="outline" disabled={summary.deleteIds.length === 0} onClick={() => onMove(summary.deleteIds)}>
            {t("similar.confirm.move")}
          </Button>
          <Button type="button" variant="destructive" disabled={summary.deleteIds.length === 0} onClick={() => onTrash(summary.deleteIds)}>
            {t("similar.confirm.trash")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
