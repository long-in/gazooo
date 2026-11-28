"use client";

import { Download, ExternalLink, FolderSearch, Play, RefreshCw, Square } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { hasChoices } from "@/lib/faces/assign";
import { MAX_IMAGES, analyzeBlockReason, folderInput } from "@/lib/faces/review";
import type { MessageKey } from "@/lib/i18n";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { formatBytes, formatSpeed } from "@/lib/models/catalog";
import { toAppError } from "@/lib/tauri/errors";
import type { FacesGalleryOrder, FacesStatus } from "@/lib/tauri/faces";
import { openExternal } from "@/lib/tauri/models";
import { useFacesStore } from "@/stores/faces-store";
import { useProjectStore } from "@/stores/project-store";

import { clearThumbnails } from "./face-thumb";
import { ReviewPanel } from "./review-panel";

function ProgressBar({ done, total, label }: { done: number; total: number; label: string }) {
  const percent = total > 0 ? Math.min(100, (done / total) * 100) : 0;
  return (
    <div
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(percent)}
      className="h-1.5 overflow-hidden rounded-full bg-muted"
    >
      <div className="h-full bg-primary transition-[width]" style={{ width: `${percent}%` }} />
    </div>
  );
}

/** 顔で分類のページ(docs/53)。 */
export function FacesView() {
  const t = useT();
  const errorMessage = useErrorMessage();
  const fail = useCallback((e: unknown) => toast.error(errorMessage(toAppError(e))), [errorMessage]);
  const status = useFacesStore((s) => s.status);
  const result = useFacesStore((s) => s.result);

  useEffect(() => {
    void useFacesStore.getState().init().catch(fail);
  }, [fail]);

  // 結果が無くなったら、顔の画像も解放する
  useEffect(() => {
    if (!result) clearThumbnails();
  }, [result]);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 p-6">
      <h1 className="sr-only">{t("faces.title")}</h1>
      {status && (
        <>
          <RuntimeNotice status={status} onError={fail} />
          <ModelPanel status={status} onError={fail} />
          <InputPanel status={status} onError={fail} />
        </>
      )}
      {result && <ReviewPanel key={result.runId} result={result} />}
    </div>
  );
}

/** Visual C++ ランタイムが足りない場合の案内(docs/53 §13.4)。 */
function RuntimeNotice({ status, onError }: { status: FacesStatus; onError: (e: unknown) => void }) {
  const t = useT();
  const vc = status.vcRuntime;
  if (vc.ok) return null;
  return (
    <div role="alert" className="flex flex-col gap-2 rounded-xl border border-destructive/60 p-4 text-sm">
      <p className="font-medium">{t("faces.vc.title")}</p>
      <p>{t("faces.vc.description").replace("{required}", vc.required)}</p>
      <p className="text-xs text-muted-foreground">
        {vc.found ? t("faces.vc.found").replace("{found}", vc.found) : t("faces.vc.missing")}
      </p>
      <div className="flex gap-2">
        <Button type="button" size="sm" onClick={() => void openExternal(vc.installerUrl).catch(onError)}>
          <ExternalLink />
          {t("faces.vc.download")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={() => void useFacesStore.getState().refresh().catch(onError)}>
          <RefreshCw />
          {t("faces.vc.recheck")}
        </Button>
      </div>
    </div>
  );
}

/** ONNX Runtime とモデルの取得。そろっていれば表示しない。 */
function ModelPanel({ status, onError }: { status: FacesStatus; onError: (e: unknown) => void }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const ended = useFacesStore((s) => s.modelEnded);
  if (status.modelInstalled) return null;
  const download = status.modelDownload;
  const { downloadModel, cancelModel } = useFacesStore.getState();
  return (
    <section className="flex flex-col gap-3 rounded-xl border p-4 text-sm">
      <h2 className="font-medium">{t("faces.model.title")}</h2>
      <p className="text-muted-foreground">
        {t("faces.model.description").replace("{size}", formatBytes(status.downloadBytes))}
      </p>
      {download ? (
        <div className="flex flex-col gap-2" aria-live="polite">
          <ProgressBar done={download.received} total={download.total} label={t("faces.model.title")} />
          <div className="flex items-center gap-3">
            <span className="text-xs text-muted-foreground tabular-nums">
              {download.phase === "verifying"
                ? t("faces.model.verifying")
                : `${formatBytes(download.received)} / ${formatBytes(download.total)}${
                    download.bytesPerSec ? ` (${formatSpeed(download.bytesPerSec)})` : ""
                  }`}
            </span>
            <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={() => void cancelModel().catch(onError)}>
              <Square />
              {t("faces.cancel")}
            </Button>
          </div>
        </div>
      ) : (
        <Button type="button" className="self-start" onClick={() => void downloadModel().catch(onError)}>
          <Download />
          {t("faces.model.download")}
        </Button>
      )}
      {!download && ended?.error && (
        <p role="alert" className="text-destructive">
          {errorMessage(ended.error)}
        </p>
      )}
    </section>
  );
}

/** 対象の選択と、解析の開始・進捗・中止(手順 1・2)。 */
function InputPanel({ status, onError }: { status: FacesStatus; onError: (e: unknown) => void }) {
  const t = useT();
  const finished = useFacesStore((s) => s.finished);
  // 分け直し・解析し直しで消える内容があるか
  const edited = useFacesStore(
    (s) => (s.result?.edited ?? false) || hasChoices(s.choices) || (s.result?.assigned ?? null) !== null,
  );
  const assigned = useFacesStore((s) => (s.result?.assigned ?? null) !== null);
  const source = useFacesStore((s) => s.source);
  const setSource = useFacesStore((s) => s.setSource);
  const unassigned = useProjectStore((s) => s.totals.unassigned);
  const [order, setOrder] = useState<FacesGalleryOrder>("newest");
  const [confirm, setConfirm] = useState(false);
  const [picking, setPicking] = useState(false);
  const { pickInput, analyze, analyzeGallery, cancel } = useFacesStore.getState();
  const block = analyzeBlockReason(status, source, unassigned);
  const running = status.running;
  const input = folderInput(status);
  const over = unassigned - MAX_IMAGES;

  async function pick() {
    setPicking(true);
    await pickInput().catch(onError);
    setPicking(false);
  }

  const start = () => void (source === "gallery" ? analyzeGallery(order) : analyze()).catch(onError);

  return (
    <section className="flex flex-col gap-3 rounded-xl border p-4 text-sm">
      <div className="flex items-center gap-3">
        <span className="w-24 shrink-0 font-medium">{t("faces.source")}</span>
        <div role="radiogroup" aria-label={t("faces.source")} className="flex gap-1">
          {(["folder", "gallery"] as const).map((value) => (
            <Button
              key={value}
              type="button"
              role="radio"
              aria-checked={source === value}
              size="sm"
              variant={source === value ? "default" : "outline"}
              disabled={running !== null}
              onClick={() => setSource(value)}
            >
              {t(`faces.source.${value}`)}
            </Button>
          ))}
        </div>
      </div>

      {source === "folder" ? (
        <>
          <div className="flex items-center gap-3">
            <span className="w-24 shrink-0 font-medium">{t("faces.input")}</span>
            <code className="min-w-0 flex-1 truncate rounded bg-muted px-2 py-1 text-xs" title={input?.dir}>
              {input?.dir ?? t("faces.input.none")}
            </code>
            <Button type="button" variant="outline" size="sm" disabled={running !== null || picking} onClick={() => void pick()}>
              <FolderSearch />
              {t("faces.input.pick")}
            </Button>
          </div>
          {input && (
            <p className="text-xs text-muted-foreground">
              {t("faces.input.summary").replace("{images}", String(input.images)).replace("{dirs}", String(input.subDirs))}
            </p>
          )}
        </>
      ) : (
        <>
          <p>{t("faces.gallery.count").replace("{n}", String(unassigned))}</p>
          {over > 0 && (
            <div className="flex flex-wrap items-center gap-2">
              <span>{t("faces.gallery.over").replace("{n}", String(over))}</span>
              <div role="radiogroup" aria-label={t("faces.gallery.order")} className="flex gap-1">
                {(["newest", "oldest"] as const).map((value) => (
                  <Button
                    key={value}
                    type="button"
                    role="radio"
                    aria-checked={order === value}
                    size="sm"
                    variant={order === value ? "default" : "outline"}
                    disabled={running !== null}
                    onClick={() => setOrder(value)}
                  >
                    {t(`faces.gallery.order.${value}`)}
                  </Button>
                ))}
              </div>
            </div>
          )}
          <p className="text-xs text-muted-foreground">{t("faces.gallery.note")}</p>
        </>
      )}

      <div className="flex flex-wrap items-center gap-3">
        {running ? (
          <Button type="button" variant="outline" onClick={() => void cancel().catch(onError)}>
            <Square />
            {t("faces.cancel")}
          </Button>
        ) : (
          <Button type="button" disabled={block !== null || picking} onClick={() => (edited ? setConfirm(true) : start())}>
            <Play />
            {t("faces.analyze")}
          </Button>
        )}
        {block && block !== "running" && (
          <span className="text-xs text-muted-foreground">{t(`faces.block.${block}` as MessageKey)}</span>
        )}
      </div>

      {running && (
        <div className="flex flex-col gap-1" aria-live="polite">
          <ProgressBar done={running.done} total={running.total} label={t("faces.analyze")} />
          <span className="text-xs text-muted-foreground tabular-nums">
            {running.done >= running.total
              ? t("faces.grouping")
              : t("faces.progress")
                  .replace("{done}", String(running.done))
                  .replace("{total}", String(running.total))
                  .replace("{faces}", String(running.faces))}
          </span>
          <span className="text-xs text-muted-foreground">{t("faces.progress.note")}</span>
        </div>
      )}

      {!running && finished?.outcome === "cancelled" && (
        <p className="text-muted-foreground">{t("faces.cancelled")}</p>
      )}
      {!running && finished?.outcome === "failed" && (
        <p role="alert" className="text-destructive">
          {finished.error}
        </p>
      )}
      <p className="text-xs text-muted-foreground">{t("faces.privacy")}</p>

      <ConfirmDialog
        open={confirm}
        title={t("faces.reanalyze.confirm.title")}
        description={t(assigned ? "faces.reanalyze.confirm.assigned" : "faces.regroup.confirm.description")}
        confirmLabel={t("faces.analyze")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirm}
        onConfirm={start}
      />
    </section>
  );
}
