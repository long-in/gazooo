"use client";

import { useEffect } from "react";
import { toast } from "sonner";

import { ProjectDot } from "@/components/projects/project-dot";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Progress } from "@/components/ui/progress";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { exportItems, selectedItems, toRequest } from "@/lib/projects/export-selection";
import { exportSummary } from "@/lib/projects/export-summary";
import { toAppError } from "@/lib/tauri/errors";
import { projectExportOpenDir } from "@/lib/tauri/project-export";
import { useProjectExportStore } from "@/stores/project-export-store";
import { useProjectStore } from "@/stores/project-store";

/** プロジェクトの一括ダウンロード(docs/56 §2)。選択 → 進捗 → 結果を 1 つのダイアログで切り替える。 */
export function ProjectDownloadDialog() {
  const open = useProjectExportStore((s) => s.open);
  const running = useProjectExportStore((s) => s.run !== null);
  const hasResult = useProjectExportStore((s) => s.result !== null);
  return (
    <Dialog open={open} onOpenChange={(v) => !v && useProjectExportStore.getState().close()}>
      <DialogContent className="sm:max-w-md">
        {running ? <RunningView /> : hasResult ? <ResultView /> : <SelectView />}
      </DialogContent>
    </Dialog>
  );
}

function SelectView() {
  const t = useT();
  const errorMessage = useErrorMessage();
  const projects = useProjectStore((s) => s.projects);
  const unassigned = useProjectStore((s) => s.totals.unassigned);
  const selected = useProjectExportStore((s) => s.selected);
  const dir = useProjectExportStore((s) => s.dir);
  const { setSelected, loadDir, pickDir, start, close } = useProjectExportStore.getState();

  useEffect(() => {
    void loadDir();
  }, [loadDir]);

  const items = exportItems(projects, unassigned);
  const selectable = items.filter((i) => i.count > 0);
  const chosen = selectedItems(items, selected);
  const total = chosen.reduce((n, i) => n + i.count, 0);
  const allChosen = selectable.length > 0 && chosen.length === selectable.length;

  const attempt = async (action: () => Promise<unknown>) => {
    try {
      await action();
    } catch (e) {
      toast.error(errorMessage(toAppError(e)));
    }
  };

  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("projectExport.title")}</DialogTitle>
        <DialogDescription>{t("projectExport.description")}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-2">
        <label className="flex items-center gap-2 px-2">
          <input
            type="checkbox"
            className="size-4 accent-primary"
            checked={allChosen}
            ref={(el) => {
              if (el) el.indeterminate = !allChosen && chosen.length > 0;
            }}
            disabled={selectable.length === 0}
            onChange={() => setSelected(allChosen ? [] : selectable.map((i) => i.key))}
          />
          {t("projectExport.selectAll")}
        </label>
        <ul className="max-h-64 overflow-y-auto rounded-lg border p-1">
          {items.map((i) => {
            const checked = i.count > 0 && selected.includes(i.key);
            return (
              <li key={i.key}>
                <label className="flex items-center gap-2 rounded px-1 py-1 hover:bg-muted has-disabled:opacity-50">
                  <input
                    type="checkbox"
                    className="size-4 shrink-0 accent-primary"
                    checked={checked}
                    disabled={i.count === 0}
                    onChange={() => setSelected(checked ? selected.filter((k) => k !== i.key) : [...selected, i.key])}
                  />
                  {i.project ? <ProjectDot color={i.project.color} /> : null}
                  <span className="min-w-0 flex-1 truncate" title={i.project?.name}>
                    {i.project?.name ?? t("scope.unassigned")}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {i.count.toLocaleString("en-US")} {t("scope.unit")}
                  </span>
                </label>
              </li>
            );
          })}
        </ul>
        <div className="flex items-center gap-2">
          <span className="shrink-0 text-muted-foreground">{t("projectExport.dir")}</span>
          <span className="min-w-0 flex-1 truncate" title={dir ?? undefined}>
            {dir ?? t("projectExport.dirNone")}
          </span>
          <Button type="button" variant="outline" size="sm" onClick={() => void attempt(pickDir)}>
            {t("projectExport.dirChange")}
          </Button>
        </div>
        <p className="text-xs tabular-nums text-muted-foreground" aria-live="polite">
          {t("projectExport.total")
            .replace("{items}", String(chosen.length))
            .replace("{images}", total.toLocaleString("en-US"))}
        </p>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" onClick={close}>
          {t("projectExport.close")}
        </Button>
        <Button
          type="button"
          disabled={chosen.length === 0 || dir === null}
          onClick={() => {
            const req = toRequest(chosen);
            void attempt(() => start(req.projectIds, req.includeUnassigned, total));
          }}
        >
          {t("projectExport.start")}
        </Button>
      </DialogFooter>
    </>
  );
}

function RunningView() {
  const t = useT();
  const run = useProjectExportStore((s) => s.run);
  const { cancel, close } = useProjectExportStore.getState();
  if (!run) return null;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("projectExport.title")}</DialogTitle>
        <DialogDescription>{t("projectExport.runningHint")}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-2">
        <p className="tabular-nums" aria-live="polite">
          {t("projectExport.running")} {run.done} / {run.total}
        </p>
        <Progress value={run.total > 0 ? (run.done / run.total) * 100 : 0} />
        <p className="truncate text-xs text-muted-foreground">
          {run.done > 0 ? (run.projectName ?? t("scope.unassigned")) : " "}
        </p>
      </div>
      <DialogFooter>
        <Button type="button" variant="outline" disabled={run.jobId === null} onClick={cancel}>
          {t("projectExport.cancel")}
        </Button>
        <Button type="button" onClick={close}>
          {t("projectExport.close")}
        </Button>
      </DialogFooter>
    </>
  );
}

function ResultView() {
  const t = useT();
  const errorMessage = useErrorMessage();
  const result = useProjectExportStore((s) => s.result);
  const { close } = useProjectExportStore.getState();
  if (!result) return null;
  const hidden = result.failedCount - result.failed.length;
  return (
    <>
      <DialogHeader>
        <DialogTitle>{t("projectExport.resultTitle")}</DialogTitle>
        <DialogDescription>{exportSummary(result, t)}</DialogDescription>
      </DialogHeader>
      <div className="flex min-w-0 flex-col gap-2">
        {result.error && (
          <p role="alert" className="text-destructive">
            {result.error}
          </p>
        )}
        {result.failed.length > 0 && (
          <ul className="max-h-64 overflow-y-auto rounded-lg border p-2 text-xs">
            {result.failed.map((f, i) => (
              <li key={i} className="py-0.5 break-all">
                {f.projectName ?? t("scope.unassigned")} / {f.fileName}: {f.error}
              </li>
            ))}
          </ul>
        )}
        {hidden > 0 && (
          <p className="text-xs text-muted-foreground">{t("projectExport.moreFailures").replace("{n}", String(hidden))}</p>
        )}
      </div>
      <DialogFooter>
        <Button
          type="button"
          variant="outline"
          onClick={() => void projectExportOpenDir().catch((e) => toast.error(errorMessage(toAppError(e))))}
        >
          {t("gallery.export.openDir")}
        </Button>
        <Button type="button" onClick={close}>
          {t("projectExport.close")}
        </Button>
      </DialogFooter>
    </>
  );
}
