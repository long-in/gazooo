"use client";

import { useVirtualizer } from "@tanstack/react-virtual";
import { ChevronLeft, ChevronRight, FolderInput, ListChecks, SlidersHorizontal, Trash2, Undo2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { type Criteria, recommend } from "@/lib/faces/recommend";
import {
  type KeyAction,
  type Keeps,
  buildPlan,
  clearGroup,
  deleteIdsOf,
  groupKey,
  groupStatus,
  keepAll,
  keepOnly,
  keyActionFor,
  nextUnselected,
  planToKeeps,
  summarize,
  toggleKeep,
} from "@/lib/faces/similar";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import { toAppError } from "@/lib/tauri/errors";
import type { FacesResult, SimilarGroup, SimilarLevel } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";
import { useFacesStore } from "@/stores/faces-store";
import { useUiStore } from "@/stores/ui-store";

import { FIT_STATE, SimilarCompare, SimilarLargeDialog, type ViewState } from "./similar-compare";
import { SimilarCleanup } from "./similar-cleanup";
import { type Bulk, MoveDestination, SimilarBulkDialog, SimilarGroupDialog } from "./similar-confirm-dialog";
import { SimilarCriteriaDialog, describeCriteria } from "./similar-criteria-dialog";
import { SimilarThumb } from "./similar-thumb";

const ROW_HEIGHT = 84;

/** 左の組の一覧。組が多いので仮想化する。 */
function GroupList({
  result,
  groups,
  indexes,
  keeps,
  active,
  onSelect,
}: {
  result: FacesResult;
  groups: SimilarGroup[];
  /** 表示する組の位置。 */
  indexes: number[];
  keeps: Keeps;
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
          const status = groupStatus(group, keeps);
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
                  <span
                    className={cn(
                      "shrink-0",
                      status === "delete" ? "text-red-500" : status === "all" ? "text-emerald-500" : "text-muted-foreground",
                    )}
                  >
                    {status === "delete"
                      ? t("similar.deleteCount").replace("{n}", String(deleteIdsOf(group, keeps).length))
                      : t(`similar.status.${status}`)}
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

/**
 * 類似画像の確認と整理(docs/57 §4・§13): 残す画像を選び、選んでいない画像を削除する。
 * ファイルを変えるのは、実行のボタン(と確認)か、[元に戻す] を押したときだけ。
 */
export function SimilarPanel({ result, onDiscard }: { result: FacesResult; onDiscard: () => void }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const fail = useCallback((e: unknown) => toast.error(errorMessage(toAppError(e))), [errorMessage]);
  const keeps = useFacesStore((s) => s.keeps);
  const activeKey = useFacesStore((s) => s.activeGroup);
  const moveDir = useFacesStore((s) => s.moveDir);
  const cleaning = useFacesStore((s) => s.cleaning !== null);
  const { setKeeps, setActiveGroup, regroupSimilar } = useFacesStore.getState();
  const criteria = useUiStore((s) => s.similarCriteria);

  const similar = result.similar;
  const groups = similar?.groups ?? [];
  const found = groups.findIndex((g) => groupKey(g) === activeKey);
  const index = found >= 0 ? found : 0;
  const group: SimilarGroup | undefined = groups[index];

  const [unselectedOnly, setUnselectedOnly] = useState(false);
  const [activeImage, setActiveImage] = useState<number | null>(null);
  const [viewState, setViewState] = useState<ViewState>(FIT_STATE);
  const [large, setLarge] = useState(false);
  /** 1 組分の、確認中の操作。 */
  const [pending, setPending] = useState<{ ids: number[]; dir: string | null } | null>(null);
  const [bulk, setBulk] = useState<Bulk | null>(null);
  /** 一覧を開くたびに、確認のチェックなどを初期値に戻すための番号。 */
  const [bulkKey, setBulkKey] = useState(0);
  const [criteriaOpen, setCriteriaOpen] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const [pendingLevel, setPendingLevel] = useState<SimilarLevel | null>(null);
  const [regrouping, setRegrouping] = useState(false);

  const recommendationOf = (target: SimilarGroup, rule: Criteria = criteria) =>
    recommend(
      target.imageIds.map((id) => result.images[id]),
      rule,
    );

  // 表示中の組は、絞り込みで一覧から消えないようにする
  const indexes = groups.flatMap((g, i) => (!unselectedOnly || i === index || groupStatus(g, keeps) === "none" ? [i] : []));
  const current = group && activeImage !== null && group.imageIds.includes(activeImage) ? activeImage : (group?.imageIds[0] ?? -1);
  const summary = summarize(groups, keeps, result.images);
  const recommendedPlan = buildPlan(groups, keeps, (g) => recommendationOf(g)?.id ?? null);
  const selected = Object.keys(keeps).length > 0;
  const deletes = group ? deleteIdsOf(group, keeps) : [];
  const deleteSize = formatBytes(deletes.reduce((sum, id) => sum + (result.images[id]?.bytes ?? 0), 0));

  function resetView() {
    setActiveImage(null);
    setViewState(FIT_STATE);
  }

  function select(next: number) {
    const target = groups[next];
    if (!target) return;
    setActiveGroup(groupKey(target));
    resetView();
  }

  /** 表示している一覧の中で、前後の組へ移る。 */
  function step(delta: number) {
    const next = indexes[indexes.indexOf(index) + delta];
    if (next !== undefined) select(next);
  }

  function moveImage(delta: number) {
    if (!group) return;
    const position = group.imageIds.indexOf(current);
    setActiveImage(group.imageIds[Math.min(group.imageIds.length - 1, Math.max(0, position + delta))]);
  }

  /** 実行する。全て成功したら通知する。`from` の組が片付いたら、次の未選択の組へ進む。 */
  async function execute(kind: "trash" | "move", ids: number[], from: SimilarGroup | null) {
    const before = groups;
    try {
      await useFacesStore.getState().cleanup(kind, ids);
    } catch (e) {
      fail(e);
      return;
    }
    const state = useFacesStore.getState();
    const cleaned = state.cleaned;
    if (!cleaned) return;
    if (cleaned.skipped.length === 0 && cleaned.cancelled === 0) {
      toast.success(t(`similar.done.${cleaned.kind}`).replace("{n}", String(cleaned.done)));
    }
    resetView();
    const after = state.result?.similar?.groups ?? [];
    const containing = (g: SimilarGroup) => after.find((a) => a.imageIds.some((id) => g.imageIds.includes(id)));
    const rest = from && containing(from);
    // 削除する画像が残っている組には、とどまる
    if (!from || (rest && deleteIdsOf(rest, state.keeps).length > 0)) return;
    const start = before.findIndex((g) => groupKey(g) === groupKey(from));
    for (let offset = 1; offset < before.length; offset += 1) {
      const next = containing(before[(start + offset) % before.length]);
      if (next && groupStatus(next, state.keeps) === "none") {
        setActiveGroup(groupKey(next));
        return;
      }
    }
  }

  /** この組の、選んでいない画像をゴミ箱へ移す。確認を省く設定なら、すぐ実行する。 */
  function trashRest() {
    if (!group || deletes.length === 0) return;
    if (useFacesStore.getState().skipConfirm) void execute("trash", deletes, group);
    else setPending({ ids: deletes, dir: null });
  }

  async function chooseDir() {
    try {
      return await useFacesStore.getState().chooseMoveDir();
    } catch (e) {
      fail(e);
      return null;
    }
  }

  async function moveRest() {
    if (!group || deletes.length === 0) return;
    const ids = deletes;
    const dir = useFacesStore.getState().moveDir ?? (await chooseDir());
    if (dir !== null) setPending({ ids, dir });
  }

  async function changeDir() {
    await chooseDir();
  }

  function openBulk(next: Bulk) {
    setBulkKey((k) => k + 1);
    setBulk(next);
  }

  const selection = group && {
    group,
    keeps,
    onToggle: (id: number) => setKeeps(toggleKeep(group, useFacesStore.getState().keeps, id)),
  };

  function run(action: KeyAction) {
    if (!group) return;
    const latest = useFacesStore.getState().keeps;
    switch (action.type) {
      case "previousImage":
        return moveImage(-1);
      case "nextImage":
        return moveImage(1);
      case "previousGroup":
        return large ? undefined : step(-1);
      case "nextGroup":
        return large ? undefined : step(1);
      case "toggleNumber": {
        const id = group.imageIds[action.index ?? -1];
        if (id === undefined) return;
        setActiveImage(id);
        return setKeeps(toggleKeep(group, latest, id));
      }
      case "toggleKeep":
        return setKeeps(toggleKeep(group, latest, current));
      case "keepOnly":
        return setKeeps(keepOnly(group, latest, current));
      case "keepAll":
        return setKeeps(keepAll(group, latest));
      case "clear":
        return setKeeps(clearGroup(group, latest));
      case "trashRest":
        return large ? undefined : trashRest();
      case "nextUnselected": {
        if (large) return;
        const next = nextUnselected(groups, latest, index);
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
      if (pending || bulk || criteriaOpen || confirmClear || pendingLevel !== null || cleaning) return;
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

  async function applyLevel(level: SimilarLevel) {
    setPendingLevel(null);
    setRegrouping(true);
    resetView();
    await regroupSimilar(level).catch(fail);
    setRegrouping(false);
  }

  const actions = group && (
    <div className="flex flex-col gap-1">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" variant="destructive" size="sm" disabled={deletes.length === 0} onClick={trashRest}>
          <Trash2 />
          {deletes.length === 0
            ? t("similar.run.none")
            : t("similar.run.trash").replace("{count}", String(deletes.length)).replace("{size}", deleteSize)}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={deletes.length === 0} onClick={() => void moveRest()}>
          <FolderInput />
          {t("similar.run.move")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => setKeeps(keepAll(group, keeps))}>
          {t("similar.run.keepAll")}
        </Button>
        <Button type="button" variant="ghost" size="sm" disabled={groupStatus(group, keeps) === "none"} onClick={() => setKeeps(clearGroup(group, keeps))}>
          {t("similar.group.clear")}
        </Button>
        <Button type="button" variant="outline" size="sm" className="ml-auto" disabled={indexes.indexOf(index) >= indexes.length - 1} onClick={() => step(1)}>
          {t("similar.next")}
          <ChevronRight />
        </Button>
      </div>
      {moveDir !== null && <MoveDestination dir={moveDir} onChange={() => void changeDir()} />}
    </div>
  );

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
                if (selected) setPendingLevel(level);
                else void applyLevel(level);
              }}
            >
              {t(`similar.level.${level}`)}
            </Button>
          ))}
        </div>
        <div className="ml-auto flex flex-wrap gap-2">
          <Button type="button" variant="outline" size="sm" onClick={() => setCriteriaOpen(true)}>
            <SlidersHorizontal />
            {t("similar.criteria.open")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={recommendedPlan.length === 0}
            onClick={() => openBulk({ mode: "recommended", plan: recommendedPlan })}
          >
            <ListChecks />
            {t("similar.bulk.recommended")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={!selected} onClick={() => setConfirmClear(true)}>
            {t("similar.clearAll")}
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={onDiscard}>
            <Trash2 />
            {t("faces.discard")}
          </Button>
        </div>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("similar.scope")} {t("similar.criteria.current").replace("{criteria}", describeCriteria(criteria, t))}
      </p>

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

      <SimilarCleanup onError={fail} />

      {/* 取り消しは、いつも同じ場所に置く。高さをそろえて、比較欄がずれないようにする */}
      <div className="flex min-h-8 flex-wrap items-center gap-3 text-sm">
        {group && (
          <label className="flex w-fit items-center gap-2">
            <input
              type="checkbox"
              className="size-4 accent-primary"
              checked={unselectedOnly}
              onChange={(e) => {
                setUnselectedOnly(e.target.checked);
                e.target.blur();
              }}
            />
            {t("similar.filter")}
          </label>
        )}
        {result.undoableMoves > 0 && (
          <span className="ml-auto flex flex-wrap items-center gap-2">
            <span className="text-xs text-muted-foreground">{t("similar.undo.note")}</span>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={cleaning}
              onClick={() => {
                void useFacesStore
                  .getState()
                  .undoMove()
                  .then(() => {
                    const cleaned = useFacesStore.getState().cleaned;
                    if (cleaned && cleaned.skipped.length === 0) {
                      toast.success(t("similar.done.undo").replace("{n}", String(cleaned.done)));
                    }
                    resetView();
                  })
                  .catch(fail);
              }}
            >
              <Undo2 />
              {t("similar.undo").replace("{n}", String(result.undoableMoves))}
            </Button>
          </span>
        )}
      </div>

      {!group || !selection ? (
        <p className="text-sm text-muted-foreground">{t("similar.none")}</p>
      ) : (
        <>
          <div className="flex items-start gap-3">
            <GroupList result={result} groups={groups} indexes={indexes} keeps={keeps} active={index} onSelect={select} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <SimilarCompare
                key={`${result.runId}:${similar.level}:${groupKey(group)}`}
                result={result}
                title={t("similar.set")
                  .replace("{n}", String(index + 1))
                  .replace("{total}", String(groups.length))
                  .replace("{count}", String(group.imageIds.length))}
                recommendation={recommendationOf(group)}
                actions={actions}
                active={current}
                onActive={setActiveImage}
                state={viewState}
                onState={setViewState}
                onOpen={(id) => {
                  setActiveImage(id);
                  setLarge(true);
                }}
                {...selection}
              />
              <Button type="button" variant="outline" size="sm" className="self-start" disabled={indexes.indexOf(index) <= 0} onClick={() => step(-1)}>
                <ChevronLeft />
                {t("similar.previous")}
              </Button>
              <p className="text-xs text-muted-foreground">{t("similar.keys")}</p>
              {unselectedOnly && summary.selectedGroups === groups.length && (
                <p className="text-sm text-muted-foreground">{t("similar.filter.empty")}</p>
              )}
            </div>
          </div>

          <div className="sticky bottom-0 z-10 flex flex-wrap items-center gap-3 rounded-xl border bg-background p-3 text-sm">
            <span className="tabular-nums" aria-live="polite">
              {t("similar.footer")
                .replace("{selected}", String(summary.selectedGroups))
                .replace("{total}", String(groups.length))
                .replace("{count}", String(summary.deleteIds.length))
                .replace("{size}", formatBytes(summary.deleteBytes))}
            </span>
            <Button
              type="button"
              className="ml-auto"
              disabled={summary.deleteIds.length === 0}
              onClick={() =>
                openBulk({
                  mode: "selected",
                  plan: groups
                    .filter((g) => deleteIdsOf(g, keeps).length > 0)
                    .map((g) => ({ group: g, keep: g.imageIds.filter((id) => keeps[id]), manual: true, included: true })),
                })
              }
            >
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
            {...selection}
          />
        </>
      )}

      <SimilarGroupDialog
        result={result}
        pending={pending}
        onClose={() => setPending(null)}
        onConfirm={(skipNext) => {
          if (!pending) return;
          const { ids, dir } = pending;
          setPending(null);
          if (skipNext) useFacesStore.getState().setSkipConfirm(true);
          void execute(dir === null ? "trash" : "move", ids, group ?? null);
        }}
      />
      {bulk && (
        <SimilarBulkDialog
          key={bulkKey}
          result={result}
          bulk={bulk}
          loose={similar.level === "similar"}
          criteria={describeCriteria(criteria, t)}
          moveDir={moveDir}
          onChange={(plan) => setBulk({ ...bulk, plan })}
          onClose={() => setBulk(null)}
          onGoto={(key) => {
            setBulk(null);
            select(groups.findIndex((g) => groupKey(g) === key));
          }}
          onReflect={() => {
            setKeeps(planToKeeps(useFacesStore.getState().keeps, bulk.plan));
            setBulk(null);
          }}
          onCriteria={() => {
            setBulk(null);
            setCriteriaOpen(true);
          }}
          onChooseDir={() => void changeDir()}
          onTrash={(ids) => {
            // 実行する内容を選択にする。変えなかった画像が、そのまま残るようにする
            setKeeps(planToKeeps(useFacesStore.getState().keeps, bulk.plan));
            setBulk(null);
            void execute("trash", ids, null);
          }}
          onMove={(ids) => {
            setKeeps(planToKeeps(useFacesStore.getState().keeps, bulk.plan));
            setBulk(null);
            void execute("move", ids, null);
          }}
        />
      )}
      <SimilarCriteriaDialog
        open={criteriaOpen}
        criteria={criteria}
        onApply={(next) => useUiStore.getState().setSimilarCriteria(next)}
        onClose={() => setCriteriaOpen(false)}
      />
      <ConfirmDialog
        open={confirmClear}
        title={t("similar.clearAll")}
        description={t("similar.level.confirm.description")}
        confirmLabel={t("similar.clearAll")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirmClear}
        onConfirm={() => setKeeps({})}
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
