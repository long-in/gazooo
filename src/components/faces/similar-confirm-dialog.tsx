"use client";

import { Check } from "lucide-react";
import { useRef, useState } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import {
  type PlanEntry,
  groupKey,
  isInside,
  planEntryDeletes,
  summarizePlan,
  togglePlanKeep,
} from "@/lib/faces/similar";
import { useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import type { FacesResult } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

import { SimilarThumb } from "./similar-thumb";

/** 残る画像と削除される画像の縮小画像の列。`onToggle` があれば、押して残すかどうかを切り替える。 */
function Pictures({
  result,
  ids,
  label,
  kept,
  onToggle,
}: {
  result: FacesResult;
  ids: number[];
  label: string;
  kept: boolean;
  onToggle?: (id: number) => void;
}) {
  const t = useT();
  return (
    <div className="flex gap-2">
      <span className="w-20 shrink-0 text-xs text-muted-foreground">{label}</span>
      <ul className="flex min-w-0 flex-wrap gap-2">
        {ids.map((id) => {
          const name = result.images[id].name;
          const picture = (
            <span className={cn("relative block rounded border-2", kept ? "border-emerald-500" : "border-red-500")}>
              <SimilarThumb runId={result.runId} imageId={id} className="size-20" />
              {kept && <Check aria-hidden className="absolute left-0.5 top-0.5 size-4 rounded bg-emerald-600 text-white" />}
            </span>
          );
          return (
            <li key={id} className="flex w-[5.25rem] flex-col gap-0.5">
              {onToggle ? (
                <button
                  type="button"
                  aria-pressed={kept}
                  aria-label={t("similar.plan.toggle").replace("{name}", name)}
                  className="cursor-pointer rounded outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
                  onClick={() => onToggle(id)}
                >
                  {picture}
                </button>
              ) : (
                picture
              )}
              <span className="truncate text-left text-[11px] [direction:rtl]" title={name}>
                <bdi>{name}</bdi>
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 移動先の表示と、選び直し。 */
export function MoveDestination({ dir, onChange }: { dir: string; onChange: () => void }) {
  const t = useT();
  return (
    <span className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
      <span className="shrink-0">{t("similar.moveDir")}</span>
      <code className="min-w-0 truncate rounded bg-muted px-1.5 py-0.5 text-left [direction:rtl]" title={dir}>
        <bdi>{dir}</bdi>
      </code>
      <Button type="button" variant="ghost" size="sm" onClick={onChange}>
        {t("similar.moveDir.change")}
      </Button>
    </span>
  );
}

/** 1 組分の実行の確認(docs/57 §13.4)。最初の焦点は、実行のボタンに置く。 */
export function SimilarGroupDialog({
  result,
  pending,
  onClose,
  onConfirm,
}: {
  result: FacesResult;
  /** 確認中の操作。`dir` があれば移動、null ならゴミ箱。 */
  pending: { ids: number[]; dir: string | null } | null;
  onClose: () => void;
  onConfirm: (skipNext: boolean) => void;
}) {
  const t = useT();
  const confirmButton = useRef<HTMLButtonElement>(null);
  const [skipNext, setSkipNext] = useState(false);
  const ids = pending?.ids ?? [];
  const dir = pending?.dir ?? null;
  const size = formatBytes(ids.reduce((sum, id) => sum + (result.images[id]?.bytes ?? 0), 0));
  const description =
    dir === null
      ? t("similar.trash.description").replace("{size}", size)
      : [
          t("similar.move.description").replace("{size}", size).replace("{dir}", () => dir),
          ...(isInside(dir, result.inputDir) ? [t("similar.move.inside")] : []),
        ].join(" ");

  return (
    <Dialog open={pending !== null} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-lg" initialFocus={confirmButton}>
        <DialogTitle className="pr-8">
          {t(dir === null ? "similar.trash.title" : "similar.move.title").replace("{count}", String(ids.length))}
        </DialogTitle>
        <DialogDescription>{description}</DialogDescription>
        <ul className="flex max-h-48 flex-wrap gap-2 overflow-y-auto">
          {ids.map((id) => (
            <li key={id} title={result.images[id]?.name}>
              <SimilarThumb runId={result.runId} imageId={id} className="size-20" />
            </li>
          ))}
        </ul>
        {dir === null && (
          <label className="flex items-center gap-2 text-sm">
            <input type="checkbox" className="size-4 accent-primary" checked={skipNext} onChange={(e) => setSkipNext(e.target.checked)} />
            {t("similar.trash.skip")}
          </label>
        )}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose}>
            {t("faces.dialog.cancel")}
          </Button>
          <Button
            ref={confirmButton}
            type="button"
            variant={dir === null ? "destructive" : "default"}
            // 押したままのキーで、実行されないようにする
            onKeyDown={(e) => e.repeat && e.preventDefault()}
            onClick={() => {
              onConfirm(dir === null && skipNext);
              setSkipNext(false);
            }}
          >
            {t(dir === null ? "similar.confirm.trash" : "similar.move.ok")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** まとめての実行の内容。`recommended` はおすすめ以外の削除(中で直せる)、`selected` は選んだ組の整理。 */
export interface Bulk {
  mode: "recommended" | "selected";
  plan: PlanEntry[];
}

/**
 * まとめての実行の一覧(docs/57 §13.4・§13.7)。この一覧が最後の確認を兼ねる。
 * 最初の焦点は [戻る] に置く。
 */
export function SimilarBulkDialog({
  result,
  bulk,
  loose,
  criteria,
  moveDir,
  onChange,
  onClose,
  onGoto,
  onReflect,
  onCriteria,
  onChooseDir,
  onTrash,
  onMove,
}: {
  result: FacesResult;
  bulk: Bulk;
  /** 「よく似ている」の組。違う画像が混ざりやすいので、確認を求める。 */
  loose: boolean;
  /** 使っているおすすめの基準の説明。 */
  criteria: string;
  moveDir: string | null;
  onChange: (plan: PlanEntry[]) => void;
  onClose: () => void;
  onGoto: (key: number) => void;
  onReflect: () => void;
  onCriteria: () => void;
  onChooseDir: () => void;
  onTrash: (imageIds: number[]) => void;
  onMove: (imageIds: number[]) => void;
}) {
  const t = useT();
  const back = useRef<HTMLButtonElement>(null);
  const [checked, setChecked] = useState(false);
  const editable = bulk.mode === "recommended";
  const summary = summarizePlan(bulk.plan, result.images);
  const needsCheck = editable && loose;
  const blocked = summary.deleteIds.length === 0 || (needsCheck && !checked);
  const update = (index: number, entry: PlanEntry) => onChange(bulk.plan.map((e, i) => (i === index ? entry : e)));

  return (
    <Dialog open onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-3xl" initialFocus={back}>
        <DialogTitle className="pr-8">
          {t(editable ? "similar.plan.title" : "similar.confirm.title")
            .replace("{count}", String(summary.deleteIds.length))
            .replace("{size}", formatBytes(summary.deleteBytes))
            .replace("{groups}", String(summary.groups))}
        </DialogTitle>
        <DialogDescription>
          {editable
            ? t("similar.plan.description")
                .replace("{auto}", String(summary.groups - summary.manualGroups))
                .replace("{manual}", String(summary.manualGroups))
            : t("similar.confirm.description")}
        </DialogDescription>
        {editable && (
          <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
            <span>{t("similar.plan.criteria").replace("{criteria}", criteria)}</span>
            <Button type="button" variant="outline" size="sm" onClick={onCriteria}>
              {t("similar.plan.changeCriteria")}
            </Button>
          </div>
        )}
        {needsCheck && (
          <div role="alert" className="flex flex-col gap-1 rounded-lg border border-destructive/60 p-2 text-sm">
            <p>{t("similar.apply.confirm.loose")}</p>
            <label className="flex items-center gap-2">
              <input type="checkbox" className="size-4 accent-primary" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
              {t("similar.plan.checked")}
            </label>
          </div>
        )}
        <ul className="flex max-h-[45vh] flex-col gap-3 overflow-y-auto">
          {bulk.plan.map((entry, index) => {
            const deletes = planEntryDeletes(entry);
            const kept = entry.included ? entry.group.imageIds.filter((id) => !deletes.includes(id)) : entry.group.imageIds;
            return (
              // 画面の外の行は描かず、多くの組でも重くならないようにする
              <li key={groupKey(entry.group)} className="flex flex-col gap-2 rounded-lg border p-2 [contain-intrinsic-size:auto_16rem] [content-visibility:auto]">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-sm font-medium">{t("similar.set.short").replace("{n}", String(index + 1))}</span>
                  {editable && (
                    <label className="flex items-center gap-1.5 text-sm">
                      <input
                        type="checkbox"
                        className="size-4 accent-primary"
                        checked={entry.included}
                        onChange={(e) => update(index, { ...entry, included: e.target.checked })}
                      />
                      {t("similar.plan.include")}
                    </label>
                  )}
                  {editable && entry.manual && <span className="text-xs text-muted-foreground">{t("similar.plan.manual")}</span>}
                  <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={() => onGoto(groupKey(entry.group))}>
                    {t("similar.confirm.goto")}
                  </Button>
                </div>
                <Pictures
                  result={result}
                  ids={kept}
                  label={t("similar.confirm.kept")}
                  kept
                  onToggle={editable && entry.included ? (id) => update(index, togglePlanKeep(entry, id)) : undefined}
                />
                {deletes.length > 0 && (
                  <Pictures
                    result={result}
                    ids={deletes}
                    label={t("similar.confirm.deleted")}
                    kept={false}
                    onToggle={editable ? (id) => update(index, togglePlanKeep(entry, id)) : undefined}
                  />
                )}
              </li>
            );
          })}
        </ul>
        {moveDir !== null && (
          <>
            <MoveDestination dir={moveDir} onChange={onChooseDir} />
            {isInside(moveDir, result.inputDir) && <p className="text-xs text-muted-foreground">{t("similar.move.inside")}</p>}
          </>
        )}
        <DialogFooter>
          <Button ref={back} type="button" variant="outline" onClick={onClose}>
            {t("similar.confirm.back")}
          </Button>
          {editable && (
            <Button type="button" variant="outline" onClick={onReflect}>
              {t("similar.plan.reflect")}
            </Button>
          )}
          {/* 移動先が決まるまでは、選ぶだけにする。移動先を見てから、もう一度押して実行する */}
          {moveDir === null ? (
            <Button type="button" variant="outline" disabled={summary.deleteIds.length === 0} onClick={onChooseDir}>
              {t("similar.confirm.chooseDir")}
            </Button>
          ) : (
            <Button type="button" variant="outline" disabled={blocked} onClick={() => onMove(summary.deleteIds)}>
              {t("similar.confirm.move").replace("{count}", String(summary.deleteIds.length))}
            </Button>
          )}
          <Button type="button" variant="destructive" disabled={blocked} onClick={() => onTrash(summary.deleteIds)}>
            {t("similar.confirm.trashCount").replace("{count}", String(summary.deleteIds.length))}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
