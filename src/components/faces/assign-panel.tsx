"use client";

import { FolderInput, Undo2 } from "lucide-react";
import { useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { type EffectiveTarget, toPlan } from "@/lib/faces/assign";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import { type FacesAssignPreview, type FacesResult, facesPreviewAssign } from "@/lib/tauri/faces";
import type { Project } from "@/lib/tauri/projects";
import { useFacesStore } from "@/stores/faces-store";

import { usePlaceList } from "./place-names";

/** 入力が止まってから、見積もりを取り直すまでの時間。 */
const PREVIEW_DELAY_MS = 250;

/** グループ 1 つの振り分け先(docs/53 §15.3)。 */
export function TargetRow({
  number,
  label,
  target,
  projects,
}: {
  number: number;
  label: string;
  target: EffectiveTarget;
  projects: Project[];
}) {
  const t = useT();
  const setChoice = useFacesStore((s) => s.setChoice);
  const value = target.kind === "existing" ? `p:${target.projectId}` : target.kind;
  const selected =
    target.kind === "existing"
      ? (projects.find((p) => p.id === target.projectId)?.name ?? "")
      : t(`faces.assign.target.${target.kind}`);

  function choose(next: string) {
    if (next === "new") setChoice(number, { kind: "new" });
    else if (next === "none") setChoice(number, { kind: "none" });
    else setChoice(number, { kind: "existing", projectId: next.slice(2) });
  }

  return (
    <div className="flex flex-wrap items-center gap-2 border-t pt-2 text-sm">
      <span className="shrink-0 text-xs text-muted-foreground">{t("faces.assign.target")}</span>
      <Select value={value} onValueChange={(v) => v && choose(String(v))}>
        <SelectTrigger size="sm" className="max-w-56" aria-label={`${t("faces.assign.target")}: ${label}`}>
          <span className="truncate">{selected}</span>
        </SelectTrigger>
        <SelectContent alignItemWithTrigger={false} align="start" className="w-auto max-w-80">
          <SelectItem value="new">{t("faces.assign.target.new")}</SelectItem>
          <SelectItem value="none">{t("faces.assign.target.none")}</SelectItem>
          {projects.map((p) => (
            <SelectItem key={p.id} value={`p:${p.id}`}>
              {p.name}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
      {target.kind === "new" && (
        <Input
          className="h-(--ctl-h-sm) min-w-32 flex-1"
          aria-label={`${t("faces.assign.name")}: ${label}`}
          maxLength={60}
          value={target.name}
          onChange={(e) => setChoice(number, { kind: "new", name: e.target.value })}
        />
      )}
    </div>
  );
}

/** 見積もりと実行・取り消し(docs/53 §15.5)。 */
export function AssignPanel({ result, targets }: { result: FacesResult; targets: Map<number, EffectiveTarget> }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const minImages = useFacesStore((s) => s.minImages);
  const setMinImages = useFacesStore((s) => s.setMinImages);
  const undone = useFacesStore((s) => s.undone);
  const placeList = usePlaceList();
  const { assign, undoAssign } = useFacesStore.getState();
  const [confirm, setConfirm] = useState(false);
  /** 枚数の入力中の文字。途中の値(空や 1)を丸めると、続きが打てなくなる。 */
  const [minDraft, setMinDraft] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [estimate, setEstimate] = useState<{ key: string; preview?: FacesAssignPreview; error?: string } | null>(null);
  const plan = toPlan(targets);
  // グループの中身が変わった場合も、取り直す
  const key = JSON.stringify([plan, result.groups.map((g) => g.faceIds)]);
  const assigned = result.assigned;

  useEffect(() => {
    if (assigned) return;
    let alive = true;
    const timer = setTimeout(() => {
      facesPreviewAssign(result.runId, JSON.parse(key)[0])
        .then((preview) => alive && setEstimate({ key, preview }))
        .catch((e) => alive && setEstimate({ key, error: errorMessage(toAppError(e)) }));
    }, PREVIEW_DELAY_MS);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [key, result.runId, assigned, errorMessage]);

  async function run(action: () => Promise<void>) {
    setBusy(true);
    try {
      await action();
    } catch (e) {
      toast.error(errorMessage(toAppError(e)));
    }
    setBusy(false);
  }

  // 古い内容の見積もりでは実行させない
  const current = estimate?.key === key ? estimate : null;
  const preview = current?.preview;
  const fill = (text: string, values: Record<string, number>) =>
    Object.entries(values).reduce((s, [k, v]) => s.replace(`{${k}}`, String(v)), text);
  const summary = preview
    ? fill(t("faces.assign.summary"), {
        newProjects: preview.newProjects,
        existing: preview.existingProjects,
        moving: preview.moving,
        remaining: preview.remaining,
      })
    : "";
  // 確認では、どこから何枚移るかを示す。プロジェクトから移す場合は、戻せる期限も伝える
  const confirmText = preview
    ? [
        summary,
        t("faces.assign.moves").replace(
          "{list}",
          placeList(preview.moves.map((m) => ({ place: m.projectId, count: m.moving }))),
        ),
        preview.moves.some((m) => m.projectId !== null) ? t("faces.assign.undoLimit") : "",
        t("faces.assign.note"),
      ]
        .filter(Boolean)
        .join(" ")
    : "";

  if (assigned) {
    return (
      <div role="status" className="flex flex-wrap items-center gap-3 rounded-xl border border-primary p-3 text-sm">
        <span>
          {fill(t("faces.assign.done"), {
            created: assigned.createdProjects,
            existing: assigned.existingProjects,
            moved: assigned.moved,
          })}
          {assigned.unchanged > 0 && ` ${fill(t("faces.assign.unchanged"), { n: assigned.unchanged })}`}
        </span>
        <Button type="button" variant="outline" size="sm" className="ml-auto" disabled={busy} onClick={() => void run(undoAssign)}>
          <Undo2 />
          {t("faces.assign.undo")}
        </Button>
        <span className="w-full text-xs text-muted-foreground">{t("faces.assign.doneNote")}</span>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-2 rounded-xl border p-3 text-sm">
      {undone && (
        <p role="status" className="text-muted-foreground">
          {fill(t("faces.assign.undone"), { restored: undone.restored, deleted: undone.deletedProjects })}
          {undone.orphaned > 0 && ` ${fill(t("faces.assign.orphaned"), { n: undone.orphaned })}`}
          {undone.keptProjects > 0 && ` ${fill(t("faces.assign.kept"), { n: undone.keptProjects })}`}
        </p>
      )}
      <label className="flex flex-wrap items-center gap-2">
        {t("faces.assign.min.before")}
        <Input
          type="number"
          className="h-(--ctl-h-sm) w-20"
          min={2}
          max={10000}
          value={minDraft ?? String(minImages)}
          onChange={(e) => {
            setMinDraft(e.target.value);
            const value = Number(e.target.value);
            if (Number.isInteger(value) && value >= 2) setMinImages(value);
          }}
          onBlur={() => setMinDraft(null)}
        />
        {t("faces.assign.min.after")}
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <Button type="button" disabled={busy || !preview || preview.moving === 0} onClick={() => setConfirm(true)}>
          <FolderInput />
          {t("faces.assign.run")}
        </Button>
        {current?.error ? (
          <span role="alert" className="text-destructive">
            {current.error}
          </span>
        ) : (
          <span className="tabular-nums" aria-live="polite">
            {preview ? summary : t("faces.assign.estimating")}
          </span>
        )}
      </div>
      <p className="text-xs text-muted-foreground">{t("faces.assign.note")}</p>
      <ConfirmDialog
        open={confirm}
        destructive={false}
        title={t("faces.assign.confirm.title")}
        description={confirmText}
        confirmLabel={t("faces.assign.run")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirm}
        onConfirm={() => {
          setConfirm(false);
          void run(() => assign(plan));
        }}
      />
    </div>
  );
}
