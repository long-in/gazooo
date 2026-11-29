"use client";

import { Download, ExternalLink, FolderSearch, Play, RefreshCw, Square } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { hasChoices } from "@/lib/faces/assign";
import { normalizeSelection, selectionSize } from "@/lib/faces/gallery";
import { MAX_IMAGES, analyzeBlockReason, effectiveKinds, folderInput } from "@/lib/faces/review";
import type { MessageKey } from "@/lib/i18n";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { formatBytes, formatSpeed } from "@/lib/models/catalog";
import { toAppError } from "@/lib/tauri/errors";
import type { FacesGalleryOrder, FacesResult, FacesStatus } from "@/lib/tauri/faces";
import { openExternal } from "@/lib/tauri/models";
import { useFacesStore } from "@/stores/faces-store";
import { useProjectStore } from "@/stores/project-store";

import { clearThumbnails } from "./face-thumb";
import { GallerySourcePicker } from "./gallery-source-picker";
import { ReviewPanel } from "./review-panel";
import { SimilarPanel } from "./similar-panel";
import { clearImageThumbnails } from "./similar-thumb";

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

  // 顔の分類に必要なファイルの案内は、人物の分類を調べる場合だけ表示する
  const needsFaces = useFacesStore((s) => effectiveKinds(s.source, s.kinds).faces);

  // 結果が無くなったら、読み込んだ画像も解放する
  useEffect(() => {
    if (result) return;
    clearThumbnails();
    clearImageThumbnails();
  }, [result]);

  return (
    <div className="mx-auto flex max-w-6xl flex-col gap-4 p-6">
      <h1 className="sr-only">{t("faces.title")}</h1>
      {status && (
        <>
          {needsFaces && <RuntimeNotice status={status} onError={fail} />}
          {/* 取得中は、内容の選択を変えても進捗を表示する */}
          {(needsFaces || status.modelDownload) && <ModelPanel status={status} onError={fail} />}
          <InputPanel status={status} onError={fail} />
        </>
      )}
      {result && <Results key={result.runId} result={result} />}
    </div>
  );
}

/** 調べた内容に応じた結果。両方を調べた場合は、タブで切り替える(docs/57 §4)。 */
function Results({ result }: { result: FacesResult }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const tab = useFacesStore((s) => s.tab);
  const setTab = useFacesStore((s) => s.setTab);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const similar = result.similar && <SimilarPanel result={result} onDiscard={() => setConfirmDiscard(true)} />;
  return (
    <>
      {result.facesAnalyzed && result.similar ? (
        <Tabs value={tab} onValueChange={(v) => setTab(v === "similar" ? "similar" : "people")} className="gap-4">
          <TabsList>
            <TabsTrigger value="people">{t("faces.tab.people")}</TabsTrigger>
            <TabsTrigger value="similar">
              {t("faces.tab.similar").replace("{n}", String(result.similar.groups.length))}
            </TabsTrigger>
          </TabsList>
          <TabsContent value="people" className="gap-4">
            <ReviewPanel result={result} />
          </TabsContent>
          <TabsContent value="similar" className="gap-4">
            {similar}
          </TabsContent>
        </Tabs>
      ) : result.facesAnalyzed ? (
        <ReviewPanel result={result} />
      ) : (
        similar
      )}
      <ConfirmDialog
        open={confirmDiscard}
        title={t("faces.discard.confirm.title")}
        description={t("similar.discard.description")}
        confirmLabel={t("faces.discard")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirmDiscard}
        onConfirm={() =>
          void useFacesStore
            .getState()
            .discard()
            .catch((e) => toast.error(errorMessage(toAppError(e))))
        }
      />
    </>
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
  const marked = useFacesStore((s) => Object.keys(s.keeps).length > 0);
  const cleaning = useFacesStore((s) => s.cleaning !== null);
  const kinds = useFacesStore((s) => s.kinds);
  const setKinds = useFacesStore((s) => s.setKinds);
  const source = useFacesStore((s) => s.source);
  const setSource = useFacesStore((s) => s.setSource);
  const unassigned = useProjectStore((s) => s.totals.unassigned);
  const projects = useProjectStore((s) => s.projects);
  const projectsLoaded = useProjectStore((s) => s.loaded);
  const stored = useFacesStore((s) => s.gallery);
  const setGallery = useFacesStore((s) => s.setGallery);
  // 無くなったプロジェクトは、選択から外して扱う(一覧を読み込む前は、そのまま)
  const selection = projectsLoaded ? normalizeSelection(stored, projects) : stored;
  const chosen = selectionSize(selection, projects, unassigned);
  const [order, setOrder] = useState<FacesGalleryOrder>("newest");
  const [confirm, setConfirm] = useState(false);
  const [picking, setPicking] = useState(false);
  const { pickInput, analyze, analyzeGallery, cancel } = useFacesStore.getState();
  const block = analyzeBlockReason(status, source, chosen, kinds);
  const wanted = effectiveKinds(source, kinds);
  const running = status.running;
  const input = folderInput(status);
  const over = chosen.images - MAX_IMAGES;

  async function pick() {
    setPicking(true);
    await pickInput().catch(onError);
    setPicking(false);
  }

  const start = () => void (source === "gallery" ? analyzeGallery(order, selection) : analyze()).catch(onError);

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
          <fieldset className="flex flex-wrap items-center gap-x-4 gap-y-1" disabled={running !== null}>
            <legend className="sr-only">{t("faces.kinds")}</legend>
            <span aria-hidden className="w-24 shrink-0 font-medium">
              {t("faces.kinds")}
            </span>
            {(["faces", "similar"] as const).map((kind) => (
              <label key={kind} className="flex items-center gap-2">
                <input
                  type="checkbox"
                  className="size-4 accent-primary"
                  checked={kinds[kind]}
                  onChange={(e) => setKinds({ ...kinds, [kind]: e.target.checked })}
                />
                {t(`faces.kinds.${kind}`)}
              </label>
            ))}
            <span className="text-xs text-muted-foreground">{t("faces.kinds.note")}</span>
          </fieldset>
        </>
      ) : (
        <>
          <div className="flex items-center gap-3">
            <span className="w-24 shrink-0 font-medium">{t("faces.gallery.select")}</span>
            <GallerySourcePicker selection={selection} disabled={running !== null} onChange={setGallery} />
          </div>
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
          <Button type="button" disabled={block !== null || picking || cleaning} onClick={() => (edited || marked ? setConfirm(true) : start())}>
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
              : t(wanted.faces ? "faces.progress" : "faces.progress.images")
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
        description={t(
          assigned
            ? "faces.reanalyze.confirm.assigned"
            : marked
              ? "faces.reanalyze.confirm.marks"
              : "faces.regroup.confirm.description",
        )}
        confirmLabel={t("faces.analyze")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirm}
        onConfirm={start}
      />
    </section>
  );
}
