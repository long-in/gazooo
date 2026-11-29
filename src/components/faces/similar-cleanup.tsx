"use client";

import { Undo2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { isInside } from "@/lib/faces/similar";
import { useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import type { FacesResult } from "@/lib/tauri/faces";
import { useFacesStore } from "@/stores/faces-store";

/**
 * 整理の実行(docs/57 §5): 最後の確認、進み具合、結果の表示、移動の取り消し。
 * ファイルを変えるのは、確認で実行を選んだときと、[元に戻す] を押したときだけ。
 */
export function SimilarCleanup({
  result,
  pending,
  onClosePending,
  onError,
}: {
  result: FacesResult;
  /** 確認中の操作。`dir` があれば移動、null ならゴミ箱。 */
  pending: { ids: number[]; dir: string | null } | null;
  onClosePending: () => void;
  onError: (e: unknown) => void;
}) {
  const t = useT();
  const cleaning = useFacesStore((s) => s.cleaning);
  const cleaned = useFacesStore((s) => s.cleaned);
  const { cleanup, undoMove } = useFacesStore.getState();

  const count = pending?.ids.length ?? 0;
  const size = formatBytes(pending?.ids.reduce((sum, id) => sum + (result.images[id]?.bytes ?? 0), 0) ?? 0);
  const dir = pending?.dir ?? null;
  const describe = () =>
    dir === null
      ? t("similar.trash.description").replace("{size}", size)
      : [
          t("similar.move.description").replace("{size}", size).replace("{dir}", () => dir),
          ...(isInside(dir, result.inputDir) ? [t("similar.move.inside")] : []),
        ].join(" ");
  const percent = cleaning && cleaning.total > 0 ? (cleaning.done / cleaning.total) * 100 : 0;

  return (
    <>
      {(cleaned || result.undoableMoves > 0) && (
        <div className="flex flex-col gap-2 rounded-xl border p-3 text-sm">
          <div className="flex flex-wrap items-center gap-3">
            {cleaned && (
              <p role="status">{t(`similar.done.${cleaned.kind}`).replace("{n}", String(cleaned.done))}</p>
            )}
            {result.undoableMoves > 0 && (
              <div className="ml-auto flex flex-wrap items-center gap-2">
                <span className="text-xs text-muted-foreground">{t("similar.undo.note")}</span>
                <Button type="button" variant="outline" size="sm" disabled={cleaning !== null} onClick={() => void undoMove().catch(onError)}>
                  <Undo2 />
                  {t("similar.undo").replace("{n}", String(result.undoableMoves))}
                </Button>
              </div>
            )}
          </div>
          {cleaned && cleaned.skipped.length > 0 && (
            <details open className="text-sm">
              <summary role="alert" className="cursor-pointer text-destructive">
                {t("similar.skipped").replace("{n}", String(cleaned.skipped.length))}
              </summary>
              <ul className="mt-1 flex max-h-48 flex-col gap-1 overflow-y-auto text-xs">
                {cleaned.skipped.map((s) => (
                  <li key={s.name} className="break-all">
                    {s.name}: <span className="text-muted-foreground">{s.reason}</span>
                  </li>
                ))}
              </ul>
              {cleaned.kind === "trash" && (
                <p className="mt-1 text-xs text-muted-foreground">{t("similar.skipped.hint")}</p>
              )}
            </details>
          )}
        </div>
      )}

      <ConfirmDialog
        open={pending !== null}
        title={t(dir === null ? "similar.trash.title" : "similar.move.title").replace("{count}", String(count))}
        description={describe()}
        confirmLabel={t(dir === null ? "similar.confirm.trash" : "similar.move.ok")}
        cancelLabel={t("faces.dialog.cancel")}
        destructive={dir === null}
        onOpenChange={(open) => !open && onClosePending()}
        onConfirm={() => {
          if (pending) void cleanup(pending.dir === null ? "trash" : "move", pending.ids).catch(onError);
        }}
      />

      {/* 終わるまで閉じられない。ほかの操作が重ならないようにする */}
      <Dialog open={cleaning !== null}>
        <DialogContent showCloseButton={false}>
          <DialogTitle>{t("similar.working")}</DialogTitle>
          <DialogDescription>
            {t("similar.working.count")
              .replace("{done}", String(cleaning?.done ?? 0))
              .replace("{total}", String(cleaning?.total ?? 0))}
          </DialogDescription>
          <div
            role="progressbar"
            aria-label={t("similar.working")}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-valuenow={Math.round(percent)}
            className="h-1.5 overflow-hidden rounded-full bg-muted"
          >
            <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
