"use client";

import { ArrowDown, ArrowUp } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { type Criteria, defaultCriteria, moveItem } from "@/lib/faces/recommend";
import type { MessageKey } from "@/lib/i18n";
import { useT } from "@/lib/i18n/use-t";
import { cn } from "@/lib/utils";

/** 使っている基準を、優先する順に並べた説明。 */
export function describeCriteria(criteria: Criteria, t: (key: MessageKey) => string): string {
  return criteria.order
    .filter((o) => o.enabled)
    .map((o) =>
      o.id === "modified" ? t(`similar.modified.${criteria.modified}`) : t(`similar.criterion.${o.id}`),
    )
    .join(" → ");
}

/** 上下に動かすボタン。 */
function MoveButtons({ index, count, name, onMove }: { index: number; count: number; name: string; onMove: (delta: number) => void }) {
  const t = useT();
  return (
    <span className="ml-auto flex gap-1">
      <Button type="button" variant="outline" size="icon-sm" disabled={index === 0} aria-label={t("similar.criteria.up").replace("{name}", name)} onClick={() => onMove(-1)}>
        <ArrowUp />
      </Button>
      <Button type="button" variant="outline" size="icon-sm" disabled={index === count - 1} aria-label={t("similar.criteria.down").replace("{name}", name)} onClick={() => onMove(1)}>
        <ArrowDown />
      </Button>
    </span>
  );
}

function Editor({ initial, onApply, onClose }: { initial: Criteria; onApply: (criteria: Criteria) => void; onClose: () => void }) {
  const t = useT();
  const [draft, setDraft] = useState(initial);
  const usable = draft.order.some((o) => o.enabled);
  const usesExtension = draft.order.some((o) => o.id === "extension" && o.enabled);

  return (
    <>
      <ol aria-label={t("similar.criteria.title")} className="flex max-h-[55vh] flex-col gap-2 overflow-y-auto">
        {draft.order.map((entry, index) => {
          const name = t(`similar.criterion.${entry.id}`);
          return (
            <li key={entry.id} className="flex flex-col gap-1 rounded-lg border p-2">
              <div className="flex items-center gap-2">
                <label className="flex items-center gap-2 text-sm font-medium">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    checked={entry.enabled}
                    onChange={(e) =>
                      setDraft((d) => ({ ...d, order: d.order.map((o) => (o.id === entry.id ? { ...o, enabled: e.target.checked } : o)) }))
                    }
                  />
                  {name}
                </label>
                <MoveButtons
                  index={index}
                  count={draft.order.length}
                  name={name}
                  onMove={(delta) => setDraft((d) => ({ ...d, order: moveItem(d.order, index, delta) }))}
                />
              </div>
              <p className="text-xs text-muted-foreground">{t(`similar.criteria.hint.${entry.id}`)}</p>
              {entry.id === "modified" && (
                <div role="radiogroup" aria-label={name} className="flex gap-1">
                  {(["oldest", "newest"] as const).map((value) => (
                    <Button
                      key={value}
                      type="button"
                      role="radio"
                      aria-checked={draft.modified === value}
                      size="sm"
                      variant={draft.modified === value ? "default" : "outline"}
                      disabled={!entry.enabled}
                      onClick={() => setDraft((d) => ({ ...d, modified: value }))}
                    >
                      {t(`similar.modified.${value}`)}
                    </Button>
                  ))}
                </div>
              )}
              {entry.id === "extension" && (
                <ol aria-label={t("similar.criteria.extensions")} className={cn("flex flex-col gap-1", !usesExtension && "opacity-50")}>
                  {draft.extensions.map((extension, position) => (
                    <li key={extension} className="flex items-center gap-2 rounded bg-muted/50 px-2 py-0.5 text-xs">
                      <span className="tabular-nums">{position + 1}.</span>
                      <span className="font-medium">{extension.toUpperCase()}</span>
                      <MoveButtons
                        index={position}
                        count={draft.extensions.length}
                        name={extension.toUpperCase()}
                        onMove={(delta) => setDraft((d) => ({ ...d, extensions: moveItem(d.extensions, position, delta) }))}
                      />
                    </li>
                  ))}
                </ol>
              )}
            </li>
          );
        })}
      </ol>
      <p className="text-sm" aria-live="polite">
        {usable ? t("similar.criteria.current").replace("{criteria}", describeCriteria(draft, t)) : t("similar.criteria.empty")}
      </p>
      <DialogFooter>
        <Button type="button" variant="ghost" className="mr-auto" onClick={() => setDraft(defaultCriteria)}>
          {t("similar.criteria.reset")}
        </Button>
        <Button type="button" variant="outline" onClick={onClose}>
          {t("faces.dialog.cancel")}
        </Button>
        <Button
          type="button"
          disabled={!usable}
          onClick={() => {
            onApply(draft);
            onClose();
          }}
        >
          {t("similar.apply.ok")}
        </Button>
      </DialogFooter>
    </>
  );
}

/** おすすめの基準の設定(docs/57 §13.8)。[適用] するまで変えない。 */
export function SimilarCriteriaDialog({
  open,
  criteria,
  onApply,
  onClose,
}: {
  open: boolean;
  criteria: Criteria;
  onApply: (criteria: Criteria) => void;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-lg">
        <DialogTitle className="pr-8">{t("similar.criteria.title")}</DialogTitle>
        <DialogDescription>{t("similar.criteria.description")}</DialogDescription>
        <Editor initial={criteria} onApply={onApply} onClose={onClose} />
      </DialogContent>
    </Dialog>
  );
}
