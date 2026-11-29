"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronLeft, ChevronRight, ListChecks, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import {
  type KeyAction,
  type Mark,
  type Marks,
  applyRecommended,
  clearGroup,
  deleteIdsOf,
  groupKey,
  groupStatus,
  keepOnly,
  keyActionFor,
  nextUndecided,
  setMark,
  summarize,
  toggleMark,
} from "@/lib/faces/similar";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import { toAppError } from "@/lib/tauri/errors";
import { facesPickCleanupDir } from "@/lib/tauri/faces";
import type { FacesResult, SimilarGroup, SimilarLevel } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";
import { useFacesStore } from "@/stores/faces-store";

import { FIT_STATE, SimilarCompare, SimilarLargeDialog, type ViewState } from "./similar-compare";
import { SimilarCleanup } from "./similar-cleanup";
import { SimilarConfirmDialog } from "./similar-confirm-dialog";
import { SimilarThumb } from "./similar-thumb";

const ROW_HEIGHT = 84;

/** 左の組の一覧。組が多いので仮想化する。 */
function GroupList({
  result,
  groups,
  indexes,
  marks,
  active,
  onSelect,
}: {
  result: FacesResult;
  groups: SimilarGroup[];
  /** 表示する組の位置。 */
  indexes: number[];
  marks: Marks;
  active: number;
  onSelect: (index: number) => void;
}) {
  const t = useT();
  const scroller = useRef<HTMLDivElement>(null);
  // useVirtualizer はメモ化できない関数を返す(gallery-grid.tsx と同じ理由)
  // eslint-disable-next-line react-hooks/incompatible-library
  const virtualizer = useVirtualizer({
    count: indexes.length,
    getScrollElement: () => scroller.current,
    estimateSize: () => ROW_HEIGHT,
    overscan: 6,
  });
  const activeRow = indexes.indexOf(active);
  useEffect(() => {
    if (activeRow >= 0) virtualizer.scrollToIndex(activeRow, { align: "auto" });
  }, [activeRow, virtualizer]);

  return (
    <div ref={scroller} className="h-[70vh] min-h-64 w-44 shrink-0 overflow-y-auto rounded-lg border">
      <ul aria-label={t("similar.list")} className="relative" style={{ height: virtualizer.getTotalSize() }}>
        {virtualizer.getVirtualItems().map((row) => {
          const index = indexes[row.index];
          const group = groups[index];
          const status = groupStatus(group, marks);
          const deleted = deleteIdsOf(group, marks).length;
          return (
            <li key={groupKey(group)} className="absolute inset-x-0 p-1" style={{ top: row.start, height: ROW_HEIGHT }}>
              <button
                type="button"
                // 矢印キーは画面全体の操作に使うので、ここに焦点が残っても同じに動く
                aria-current={index === active || undefined}
                onClick={(e) => {
                  onSelect(index);
                  e.currentTarget.blur();
                }}
                className={cn(
                  "flex size-full flex-col gap-1 overflow-hidden rounded-md border p-1.5 text-left outline-none hover:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring/50",
                  index === active ? "border-primary bg-muted" : "border-transparent",
                )}
              >
                <span className="flex gap-1">
                  {group.imageIds.slice(0, 3).map((id) => (
                    <SimilarThumb key={id} runId={result.runId} imageId={id} className="size-10" />
                  ))}
                </span>
                <span className="flex justify-between gap-1 text-xs">
                  <span className="truncate">
                    {index + 1}. {t("similar.count").replace("{n}", String(group.imageIds.length))}
                  </span>
                  <span className={cn("shrink-0", status === "done" ? "text-emerald-500" : "text-muted-foreground")}>
                    {status === "done" && "✓ "}
                    {deleted > 0 ? t("similar.deleteCount").replace("{n}", String(deleted)) : t(`similar.status.${status}`)}
                  </span>
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** 類似画像の確認と、残す・削除の指定(docs/57 §4)。ファイルは変えない。 */
export function SimilarPanel({ result, onDiscard }: { result: FacesResult; onDiscard: () => void }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const fail = useCallback((e: unknown) => toast.error(errorMessage(toAppError(e))), [errorMessage]);
  const marks = useFacesStore((s) => s.marks);
  const activeKey = useFacesStore((s) => s.activeGroup);
  const { setMarks, setActiveGroup, regroupSimilar } = useFacesStore.getState();

  const similar = result.similar;
  const groups = similar?.groups ?? [];
  const found = groups.findIndex((g) => groupKey(g) === activeKey);
  const index = found >= 0 ? found : 0;
  const group: SimilarGroup | undefined = groups[index];

  const [undecidedOnly, setUndecidedOnly] = useState(false);
  const [activeImage, setActiveImage] = useState<number | null>(null);
  const [viewState, setViewState] = useState<ViewState>(FIT_STATE);
  const [large, setLarge] = useState(false);
  const [review, setReview] = useState(false);
  const [confirmApply, setConfirmApply] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingLevel, setPendingLevel] = useState<SimilarLevel | null>(null);
  /** 実行の最後の確認。移動は、先に移動先を選ぶ。 */
  const [pending, setPending] = useState<{ ids: number[]; dir: string | null } | null>(null);
  const cleaning = useFacesStore((s) => s.cleaning !== null);
  const [regrouping, setRegrouping] = useState(false);

  // 表示中の組は、絞り込みで一覧から消えないようにする
  const indexes = groups.flatMap((g, i) => (!undecidedOnly || i === index || groupStatus(g, marks) !== "done" ? [i] : []));
  const current = group && activeImage !== null && group.imageIds.includes(activeImage) ? activeImage : (group?.imageIds[0] ?? -1);
  const summary = summarize(groups, marks, result.images);
  const recommendation = applyRecommended(groups, marks);
  const marked = Object.keys(marks).length > 0;

  function select(next: number) {
    const target = groups[next];
    if (!target) return;
    setActiveGroup(groupKey(target));
    setActiveImage(null);
    setViewState(FIT_STATE);
  }

  /** 表示している一覧の中で、前後の組へ移る。 */
  function step(delta: number) {
    const next = indexes[indexes.indexOf(index) + delta];
    if (next !== undefined) select(next);
  }

  function moveImage(delta: number) {
    if (!group) return;
    const position = group.imageIds.indexOf(current);
    const next = group.imageIds[Math.min(group.imageIds.length - 1, Math.max(0, position + delta))];
    setActiveImage(next);
  }

  const choices = group && {
    group,
    marks,
    onToggle: (id: number, mark: Mark) => setMarks(toggleMark(group, useFacesStore.getState().marks, id, mark)),
    onKeepOnly: (id: number) => setMarks(keepOnly(group, useFacesStore.getState().marks, id)),
  };

  function run(action: KeyAction) {
    if (!group) return;
    const latest = useFacesStore.getState().marks;
    switch (action) {
      case "previousImage":
        return moveImage(-1);
      case "nextImage":
        return moveImage(1);
      case "previousGroup":
        return large ? undefined : step(-1);
      case "nextGroup":
        return large ? undefined : step(1);
      case "keep":
      case "delete":
        return setMarks(setMark(group, latest, current, action));
      case "clear":
        return setMarks(setMark(group, latest, current, null));
      case "keepOnly":
        return setMarks(keepOnly(group, latest, current));
      case "nextUndecided": {
        if (large) return;
        const next = nextUndecided(groups, latest, index);
        return next === null ? undefined : select(next);
      }
      case "toggleLarge":
        return setLarge((open) => !open);
    }
  }

  // 最新の状態を使うため、描画のたびに処理を差し替える
  const handler = useRef<(e: KeyboardEvent) => void>(() => {});
  useEffect(() => {
    handler.current = (e) => {
      const target = e.target instanceof HTMLElement ? e.target : null;
      const action = keyActionFor(e, {
        tag: target?.tagName ?? "",
        role: target?.getAttribute("role") ?? null,
        editable: target?.isContentEditable ?? false,
      });
      if (!action) return;
      // ほかのダイアログ(確認、一覧など)の表示中は、操作しない
      if (review || confirmApply || confirmClear || pendingLevel !== null || pending !== null || cleaning) return;
      if (!large && document.querySelector('[role="dialog"], [role="alertdialog"]')) return;
      e.preventDefault();
      run(action);
    };
  });
  useEffect(() => {
    const listen = (e: KeyboardEvent) => handler.current(e);
    // ダイアログは矢印キーの伝わりを止めるので、先に(キャプチャで)受け取る
    window.addEventListener("keydown", listen, true);
    return () => window.removeEventListener("keydown", listen, true);
  }, []);

  if (!similar) return null;

  async function chooseMove(ids: number[]) {
    try {
      const dir = await facesPickCleanupDir(result.runId);
      if (dir === null) return;
      setReview(false);
      setPending({ ids, dir });
    } catch (e) {
      fail(e);
    }
  }

  async function applyLevel(level: SimilarLevel) {
    setPendingLevel(null);
    setRegrouping(true);
    setActiveImage(null);
    setViewState(FIT_STATE);
    await regroupSimilar(level).catch(fail);
    setRegrouping(false);
  }

  return (
    <section className="flex flex-col gap-3" aria-label={t("faces.kinds.similar")}>
      <div className="flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border p-3 text-sm">
        <span className="font-medium">{t("similar.level")}</span>
        <div role="radiogroup" aria-label={t("similar.level")} className="flex gap-1">
          {(["near", "similar"] as const).map((level) => (
            <Button
              key={level}
              type="button"
              role="radio"
              aria-checked={similar.level === level}
              size="sm"
              variant={similar.level === level ? "default" : "outline"}
              disabled={regrouping}
              onClick={() => {
                if (level === similar.level) return;
                if (marked) setPendingLevel(level);
                else void applyLevel(level);
              }}
            >
              {t(`similar.level.${level}`)}
            </Button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" disabled={recommendation.groups === 0} onClick={() => setConfirmApply(true)}>
            <ListChecks />
            {t("similar.apply")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={!marked} onClick={() => setConfirmClear(true)}>
            {t("similar.clearAll")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onDiscard}>
            <Trash2 />
            {t("faces.discard")}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">{t("similar.scope")}</p>

      <SimilarCleanup result={result} pending={pending} onClosePending={() => setPending(null)} onError={fail} />

      {!result.facesAnalyzed && result.failed.length > 0 && (
        <details className="rounded-xl border p-3 text-sm">
          <summary className="cursor-pointer text-destructive">
            {t("faces.failed").replace("{n}", String(result.failed.length))}
          </summary>
          <ul className="mt-2 flex max-h-48 flex-col gap-1 overflow-y-auto text-xs">
            {result.failed.map((f) => (
              <li key={f.name} className="break-all">
                {f.name}: <span className="text-muted-foreground">{f.error}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {!group || !choices ? (
        <p className="text-sm text-muted-foreground">{t("similar.none")}</p>
      ) : (
        <>
          <label className="flex w-fit items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={undecidedOnly}
              onChange={(e) => {
                setUndecidedOnly(e.target.checked);
                e.target.blur();
              }}
            />
            {t("similar.filter")}
          </label>
          <div className="flex items-start gap-3">
            <GroupList result={result} groups={groups} indexes={indexes} marks={marks} active={index} onSelect={select} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <SimilarCompare
                key={`${result.runId}:${similar.level}:${groupKey(group)}`}
                result={result}
                title={t("similar.set")
                  .replace("{n}", String(index + 1))
                  .replace("{total}", String(groups.length))
                  .replace("{count}", String(group.imageIds.length))}
                active={current}
                onActive={setActiveImage}
                state={viewState}
                onState={setViewState}
                onOpen={(id) => {
                  setActiveImage(id);
                  setLarge(true);
                }}
                {...choices}
              />
              <div className="flex flex-wrap items-center justify-between gap-2">
                <Button type="button" variant="outline" size="sm" disabled={indexes.indexOf(index) <= 0} onClick={() => step(-1)}>
                  <ChevronLeft />
                  {t("similar.previous")}
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  onClick={() => {
                    setMarks(clearGroup(group, marks));
                    step(1);
                  }}
                >
                  {t("similar.group.clear")}
                </Button>
                <Button type="button" variant="outline" size="sm" disabled={indexes.indexOf(index) >= indexes.length - 1} onClick={() => step(1)}>
                  {t("similar.next")}
                  <ChevronRight />
                </Button>
              </div>
              <p className="text-xs text-muted-foreground">{t("similar.keys")}</p>
              {undecidedOnly && summary.decidedGroups === groups.length && (
                <p className="text-sm text-muted-foreground">{t("similar.filter.empty")}</p>
              )}
            </div>
          </div>

          <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 rounded-xl border bg-background p-3 text-sm">
            <span className="tabular-nums" aria-live="polite">
              {t("similar.footer")
                .replace("{decided}", String(summary.decidedGroups))
                .replace("{total}", String(groups.length))
                .replace("{count}", String(summary.deleteIds.length))
                .replace("{size}", formatBytes(summary.deleteBytes))}
            </span>
            <Button type="button" className="ml-auto" disabled={summary.deleteIds.length === 0} onClick={() => setReview(true)}>
              {t("similar.review")}
            </Button>
          </div>

          <SimilarLargeDialog
            result={result}
            imageId={large ? current : null}
            state={viewState}
            onState={setViewState}
            onMove={moveImage}
            onClose={() => setLarge(false)}
            {...choices}
          />
        </>
      )}

      <SimilarConfirmDialog
        open={review}
        result={result}
        groups={groups}
        marks={marks}
        onClose={() => setReview(false)}
        onGoto={(key) => {
          setReview(false);
          select(groups.findIndex((g) => groupKey(g) === key));
        }}
        onTrash={(ids) => {
          setReview(false);
          setPending({ ids, dir: null });
        }}
        onMove={(ids) => void chooseMove(ids)}
      />
      <ConfirmDialog
        open={confirmApply}
        title={t("similar.apply.confirm.title")}
        description={[
          t("similar.apply.confirm.description")
            .replace("{groups}", String(recommendation.groups))
            .replace("{deletes}", String(recommendation.deletes)),
          ...(similar.level === "similar" ? [t("similar.apply.confirm.loose")] : []),
        ].join(" ")}
        confirmLabel={t("similar.apply.ok")}
        cancelLabel={t("faces.dialog.cancel")}
        destructive={false}
        onOpenChange={setConfirmApply}
        onConfirm={() => setMarks(recommendation.marks)}
      />
      <ConfirmDialog
        open={confirmClear}
        title={t("similar.clearAll")}
        description={t("similar.level.confirm.description")}
        confirmLabel={t("similar.clearAll")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirmClear}
        onConfirm={() => setMarks({})}
      />
      <ConfirmDialog
        open={pendingLevel !== null}
        title={t("similar.level.confirm.title")}
        description={t("similar.level.confirm.description")}
        confirmLabel={t("similar.level.confirm.ok")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={(open) => !open && setPendingLevel(null)}
        onConfirm={() => pendingLevel && void applyLevel(pendingLevel)}
      />
    </section>
  );
}
