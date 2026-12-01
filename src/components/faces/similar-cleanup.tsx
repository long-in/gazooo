"use client";

import { Square } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/lib/i18n/use-t";
import { useFacesStore } from "@/stores/faces-store";

/**
 * 整理の進み具合と中止、変えなかった画像の表示(docs/57 §13.4・§13.7)。
 * 全て成功した場合は、ここには何も出さない(通知だけにして、比較欄の位置を動かさない)。
 */
export function SimilarCleanup({ onError }: { onError: (e: unknown) => void }) {
  const t = useT();
  const cleaning = useFacesStore((s) => s.cleaning);
  const cleaned = useFacesStore((s) => s.cleaned);
  const percent = cleaning && cleaning.total > 0 ? (cleaning.done / cleaning.total) * 100 : 0;
  const incomplete = cleaned !== null && (cleaned.skipped.length > 0 || cleaned.cancelled > 0);

  return (
    <>
      {incomplete && (
        <div className="flex flex-col gap-2 rounded-xl border p-3 text-sm">
          <p role="status">{t(`similar.done.${cleaned.kind}`).replace("{n}", String(cleaned.done))}</p>
          {cleaned.cancelled > 0 && (
            <p>{t("similar.cancelled").replace("{n}", String(cleaned.cancelled))}</p>
          )}
          {cleaned.skipped.length > 0 && (
            <details open>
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
          {cleaning && cleaning.kind !== "undo" && (
            <Button
              type="button"
              variant="outline"
              className="justify-self-end"
              disabled={cleaning.cancelling}
              onClick={() => void useFacesStore.getState().cancelCleanup().catch(onError)}
            >
              <Square />
              {t(cleaning.cancelling ? "similar.cancelling" : "faces.cancel")}
            </Button>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}
