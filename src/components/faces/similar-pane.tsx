"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { type Size, type View, FIT_VIEW, panView, placeImage, zoomView } from "@/lib/faces/similar";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import { type FaceImage, facesImagePreview } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

type Loaded = { key: string } & ({ url: string } | { error: string });

/** 表示用の画像を読み込む。表示をやめたら破棄する(ディスクには書かれない)。 */
function usePhoto(runId: string, imageId: number, full: boolean, wanted: boolean) {
  const errorMessage = useErrorMessage();
  const [loaded, setLoaded] = useState<Loaded | null>(null);
  const key = `${runId}:${imageId}:${full}`;

  useEffect(() => {
    if (!wanted) return;
    let alive = true;
    let url: string | null = null;
    facesImagePreview(runId, imageId, full)
      .then((data) => {
        if (!alive) return;
        url = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
        setLoaded({ key, url });
      })
      .catch((e) => {
        if (alive) setLoaded({ key, error: errorMessage(toAppError(e)) });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [runId, imageId, full, wanted, key, errorMessage]);

  return loaded?.key === key ? loaded : null;
}

/**
 * 見比べの 1 枚分の枠。`zoomable` のときは、ドラッグとホイールで共通の表示位置(`view`)を動かす。
 * 押して離すと `onClick`(動かした場合は呼ばない)。キーとボタンの操作は、呼び出し側に用意する。
 * 画面に近づいてから読み込む(組の枚数が多いことがある)。
 */
export function SimilarPane({
  runId,
  image,
  zoomable,
  view,
  onView,
  onSize,
  onClick,
  className,
}: {
  runId: string;
  image: FaceImage;
  zoomable: boolean;
  view: View;
  onView: (update: (view: View) => View) => void;
  onSize?: (size: Size) => void;
  onClick?: () => void;
  className?: string;
}) {
  const t = useT();
  const ref = useRef<HTMLDivElement>(null);
  const [size, setSize] = useState<Size>({ width: 0, height: 0 });
  const [visible, setVisible] = useState(false);
  /** 押している間の位置。`moved` は、押してから動いた距離。 */
  const drag = useRef<{ x: number; y: number; moved: number } | null>(null);
  const photo = usePhoto(runId, image.id, zoomable, visible);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const resize = new ResizeObserver(() => {
      const next = { width: el.clientWidth, height: el.clientHeight };
      setSize(next);
      onSize?.(next);
    });
    resize.observe(el);
    return () => resize.disconnect();
  }, [onSize]);

  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisible(true);
      },
      { rootMargin: "100px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  // ページのスクロールを止めるため、React の onWheel ではなく自分で登録する
  useEffect(() => {
    const el = ref.current;
    if (!el || !zoomable) return;
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.25 : 0.8;
      onView((v) => zoomView(v, factor));
    };
    el.addEventListener("wheel", wheel, { passive: false });
    return () => el.removeEventListener("wheel", wheel);
  }, [zoomable, onView]);

  const placed = size.width > 0 ? placeImage(zoomable ? view : FIT_VIEW, image, size) : null;

  return (
    <div
      ref={ref}
      onPointerDown={(e) => {
        if (e.button !== 0) return;
        drag.current = { x: e.clientX, y: e.clientY, moved: 0 };
        if (zoomable) e.currentTarget.setPointerCapture(e.pointerId);
      }}
      onPointerMove={(e) => {
        const from = drag.current;
        if (!from) return;
        const dx = e.clientX - from.x;
        const dy = e.clientY - from.y;
        drag.current = { x: e.clientX, y: e.clientY, moved: from.moved + Math.abs(dx) + Math.abs(dy) };
        if (zoomable) onView((v) => panView(v, dx, dy, image, size));
      }}
      onPointerUp={() => {
        const from = drag.current;
        drag.current = null;
        // 手ぶれ程度の動きは、クリックとして扱う
        if (from && from.moved < 5) onClick?.();
      }}
      onPointerCancel={() => {
        drag.current = null;
      }}
      className={cn(
        "relative overflow-hidden rounded-md bg-black/40 select-none",
        zoomable ? "cursor-grab touch-none active:cursor-grabbing" : onClick && "cursor-pointer",
        className,
      )}
    >
      {photo && "url" in photo && placed && (
        <img
          src={photo.url}
          alt={image.name}
          draggable={false}
          className="absolute max-w-none"
          style={{ left: placed.left, top: placed.top, width: placed.width, height: placed.height }}
        />
      )}
      {!photo && (
        <span className="absolute inset-0 flex items-center justify-center">
          <Loader2 className="size-6 animate-spin text-muted-foreground" aria-label={t("faces.preview.loading")} />
        </span>
      )}
      {photo && "error" in photo && (
        <span role="alert" className="absolute inset-0 flex items-center justify-center p-3 text-center text-xs text-destructive">
          {photo.error}
        </span>
      )}
    </div>
  );
}
