"use client";

import { Check, ChevronLeft, ChevronRight, Minus, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef } from "react";

import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import {
  type DifferingField,
  type Mark,
  type Marks,
  type Size,
  type View,
  FIT_VIEW,
  actualSizeZoom,
  canDelete,
  differingFields,
  formatLabel,
  hasIdenticalCopy,
  zoomView,
} from "@/lib/faces/similar";
import { useLanguage, useT } from "@/lib/i18n/use-t";
import { formatBytes } from "@/lib/models/catalog";
import type { FaceImage, FacesResult, SimilarGroup } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

import { SimilarPane } from "./similar-pane";

/** 見比べの表示。`actual` は原寸(すべての画像が同じ位置になる)。 */
export interface ViewState {
  mode: "fit" | "actual";
  view: View;
}

export const FIT_STATE: ViewState = { mode: "fit", view: FIT_VIEW };

interface Choices {
  group: SimilarGroup;
  marks: Marks;
  onToggle: (imageId: number, mark: Mark) => void;
  onKeepOnly: (imageId: number) => void;
}

/** 1 枚分の「残す・削除」。色だけに頼らず、印と文字でも区別する。 */
export function MarkButtons({ group, marks, imageId, onToggle, onKeepOnly }: Choices & { imageId: number }) {
  const t = useT();
  const mark = marks[imageId];
  const blocked = mark !== "delete" && !canDelete(group, marks, imageId);
  return (
    <div className="flex flex-col gap-1">
      <div className="flex gap-1">
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-pressed={mark === "keep"}
          className={cn("flex-1", mark === "keep" && "border-emerald-500 bg-emerald-600 text-white hover:bg-emerald-600/90 hover:text-white")}
          onClick={() => onToggle(imageId, "keep")}
        >
          {mark === "keep" && <Check />}
          {t("similar.keep")}
        </Button>
        <Button
          type="button"
          size="sm"
          variant="outline"
          aria-pressed={mark === "delete"}
          disabled={blocked}
          title={blocked ? t("similar.delete.blocked") : undefined}
          className={cn("flex-1", mark === "delete" && "border-red-500 bg-red-600 text-white hover:bg-red-600/90 hover:text-white")}
          onClick={() => onToggle(imageId, "delete")}
        >
          {mark === "delete" && <Trash2 />}
          {t("similar.delete")}
        </Button>
      </div>
      <Button type="button" size="sm" variant="ghost" onClick={() => onKeepOnly(imageId)}>
        {t("similar.keepOnly")}
      </Button>
      {blocked && <p className="text-xs text-muted-foreground">{t("similar.delete.blocked")}</p>}
    </div>
  );
}

function Details({ image, differing }: { image: FaceImage; differing: Set<DifferingField> }) {
  const language = useLanguage();
  const emphasis = (field: DifferingField) => (differing.has(field) ? "font-semibold text-foreground" : "");
  return (
    <dl className="flex flex-col text-xs text-muted-foreground tabular-nums">
      <dd className={emphasis("dimensions")}>
        {image.width}×{image.height}
      </dd>
      <dd>
        <span className={emphasis("bytes")}>{formatBytes(image.bytes)}</span>{" "}
        <span className={emphasis("format")}>{formatLabel(image.name)}</span>
      </dd>
      <dd className={emphasis("modified")}>
        {image.modifiedAt === null
          ? "—"
          : new Date(image.modifiedAt).toLocaleString(language === "ja" ? "ja-JP" : "en-US")}
      </dd>
      {/* 後ろ(ファイル名)が見えるように、前を省略する */}
      <dd className={cn("truncate text-left [direction:rtl]", emphasis("folder"))} title={image.name}>
        <bdi>{image.name}</bdi>
      </dd>
    </dl>
  );
}

/** 表示の切り替えと、原寸のときの拡大・縮小。 */
function ViewControls({
  state,
  onChange,
  onActual,
}: {
  state: ViewState;
  onChange: (state: ViewState) => void;
  onActual: () => void;
}) {
  const t = useT();
  const zoom = (factor: number) => onChange({ mode: "actual", view: zoomView(state.view, factor) });
  return (
    <div className="flex items-center gap-1">
      <div role="radiogroup" aria-label={t("similar.view")} className="flex gap-1">
        {(["fit", "actual"] as const).map((mode) => (
          <Button
            key={mode}
            type="button"
            role="radio"
            aria-checked={state.mode === mode}
            size="sm"
            variant={state.mode === mode ? "default" : "outline"}
            onClick={() => (mode === "fit" ? onChange(FIT_STATE) : onActual())}
          >
            {t(`similar.view.${mode}`)}
          </Button>
        ))}
      </div>
      {state.mode === "actual" && (
        <>
          <Button type="button" variant="outline" size="icon-sm" aria-label={t("similar.zoomOut")} onClick={() => zoom(0.8)}>
            <Minus />
          </Button>
          <Button type="button" variant="outline" size="icon-sm" aria-label={t("similar.zoomIn")} onClick={() => zoom(1.25)}>
            <Plus />
          </Button>
        </>
      )}
    </div>
  );
}

/** 組の画像を横に並べて見比べる(docs/57 §4.2)。 */
export function SimilarCompare({
  result,
  title,
  active,
  onActive,
  state,
  onState,
  onOpen,
  ...choices
}: Choices & {
  result: FacesResult;
  title: string;
  /** キー操作の対象の画像。 */
  active: number;
  onActive: (imageId: number) => void;
  state: ViewState;
  onState: React.Dispatch<React.SetStateAction<ViewState>>;
  onOpen: (imageId: number) => void;
}) {
  const t = useT();
  const { group, marks } = choices;
  const images = group.imageIds.map((id) => result.images[id]);
  const differing = differingFields(images);
  const paneSize = useRef<Size>({ width: 0, height: 0 });
  const cards = useRef(new Map<number, HTMLLIElement>());

  const onSize = useCallback((size: Size) => {
    paneSize.current = size;
  }, []);
  const onView = useCallback(
    (update: (view: View) => View) => onState((s) => ({ mode: s.mode, view: update(s.view) })),
    [onState],
  );
  const showActual = () => {
    const zoom = actualSizeZoom(images, paneSize.current, window.devicePixelRatio);
    onState({ mode: "actual", view: { zoom, x: 0.5, y: 0.5 } });
  };

  useEffect(() => {
    cards.current.get(active)?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [active]);

  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="font-medium">{title}</h2>
        <ViewControls state={state} onChange={onState} onActual={showActual} />
      </div>
      {state.mode === "actual" && <p className="text-xs text-muted-foreground">{t("similar.view.hint")}</p>}
      <ul className="flex gap-2 overflow-x-auto pb-2">
        {images.map((image) => {
          const mark = marks[image.id];
          return (
            <li
              key={image.id}
              ref={(el) => {
                if (el) cards.current.set(image.id, el);
                else cards.current.delete(image.id);
              }}
              aria-current={active === image.id || undefined}
              onPointerDownCapture={() => onActive(image.id)}
              onFocusCapture={() => onActive(image.id)}
              className={cn(
                "flex w-0 min-w-52 flex-1 flex-col gap-1.5 rounded-lg border-2 p-1.5",
                mark === "keep" && "border-emerald-500",
                mark === "delete" && "border-red-500",
                active === image.id && "ring-2 ring-primary ring-offset-1 ring-offset-background",
              )}
            >
              <SimilarPane
                runId={result.runId}
                image={image}
                zoomable={state.mode === "actual"}
                view={state.view}
                onView={onView}
                onSize={onSize}
                onOpen={() => onOpen(image.id)}
                openLabel={t("similar.open").replace("{name}", image.name)}
                className={cn("h-[min(36vh,26rem)] min-h-36", mark === "delete" && "opacity-60")}
              />
              <div className="flex min-h-5 flex-wrap items-center gap-1 text-xs">
                {group.keepId === image.id && (
                  <span className="rounded bg-primary/20 px-1.5" title={t("similar.recommended.hint")}>
                    {t("similar.recommended")}
                  </span>
                )}
                {hasIdenticalCopy(group, image.id) && (
                  <span className="rounded bg-muted px-1.5">{t("similar.identical")}</span>
                )}
              </div>
              {/* 狭い画面でもスクロールせずに指定できるよう、画像のすぐ下に置く */}
              <MarkButtons {...choices} imageId={image.id} />
              <Details image={image} differing={differing} />
            </li>
          );
        })}
      </ul>
      <p className="text-xs text-muted-foreground">{t("similar.recommended.hint")}</p>
    </div>
  );
}

/** 1 枚を画面いっぱいに表示する。切り替えても、表示位置は変わらない。 */
export function SimilarLargeDialog({
  result,
  imageId,
  state,
  onState,
  onMove,
  onClose,
  ...choices
}: Choices & {
  result: FacesResult;
  /** 表示する画像。null なら閉じる。 */
  imageId: number | null;
  state: ViewState;
  onState: React.Dispatch<React.SetStateAction<ViewState>>;
  onMove: (step: number) => void;
  onClose: () => void;
}) {
  const t = useT();
  const image = imageId === null ? undefined : result.images[imageId];
  const size = useRef<Size>({ width: 0, height: 0 });
  const onSize = useCallback((next: Size) => {
    size.current = next;
  }, []);
  const onView = useCallback(
    (update: (view: View) => View) => onState((s) => ({ mode: s.mode, view: update(s.view) })),
    [onState],
  );
  const position = image ? choices.group.imageIds.indexOf(image.id) + 1 : 0;
  const mark = image ? choices.marks[image.id] : undefined;
  const showActual = () => {
    const images = choices.group.imageIds.map((id) => result.images[id]);
    const zoom = actualSizeZoom(images, size.current, window.devicePixelRatio);
    onState({ mode: "actual", view: { zoom, x: 0.5, y: 0.5 } });
  };

  return (
    <Dialog open={image !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="flex h-[94vh] flex-col sm:max-w-[96vw]">
        <DialogTitle className="truncate pr-8" title={image?.name}>
          {position} / {choices.group.imageIds.length} {image?.name}
        </DialogTitle>
        <DialogDescription>{t("similar.large.hint")}</DialogDescription>
        {image && (
          <>
            <SimilarPane
              key={image.id}
              runId={result.runId}
              image={image}
              zoomable={state.mode === "actual"}
              view={state.view}
              onView={onView}
              onSize={onSize}
              openLabel=""
              className={cn("min-h-0 flex-1 border-4 border-transparent", mark === "keep" && "border-emerald-500", mark === "delete" && "border-red-500")}
            />
            <div className="flex flex-wrap items-start gap-3">
              <Button type="button" variant="outline" size="icon-sm" aria-label={t("similar.image.previous")} onClick={() => onMove(-1)}>
                <ChevronLeft />
              </Button>
              <Button type="button" variant="outline" size="icon-sm" aria-label={t("similar.image.next")} onClick={() => onMove(1)}>
                <ChevronRight />
              </Button>
              <ViewControls state={state} onChange={onState} onActual={showActual} />
              <div className="ml-auto w-56">
                <MarkButtons {...choices} imageId={image.id} />
              </div>
            </div>
          </>
        )}
      </DialogContent>
    </Dialog>
  );
}
