"use client";

import { useEffect, useRef, useState } from "react";

import { facesImageThumbnail } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

/** 画像の縮小版の URL。解析をやり直すと、前の分は解放する。メモリ内だけで扱う(docs/57 §7)。 */
let cachedRun = "";
const cache = new Map<number, Promise<string>>();

export function clearImageThumbnails() {
  for (const url of cache.values()) void url.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  cache.clear();
  cachedRun = "";
}

function thumbnailUrl(runId: string, imageId: number): Promise<string> {
  if (runId !== cachedRun) {
    clearImageThumbnails();
    cachedRun = runId;
  }
  let url = cache.get(imageId);
  if (!url) {
    url = facesImageThumbnail(runId, imageId).then((data) =>
      URL.createObjectURL(new Blob([data], { type: "image/jpeg" })),
    );
    // 失敗は残さず、次の表示でもう一度読む
    url.catch(() => cache.delete(imageId));
    cache.set(imageId, url);
  }
  return url;
}

/** 画面に近づいてから読み込む(数千枚になることがある)。 */
export function SimilarThumb({ runId, imageId, className }: { runId: string; imageId: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; url: string } | null>(null);
  const key = `${runId}:${imageId}`;

  useEffect(() => {
    const el = ref.current;
    if (!el || visible) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) setVisible(true);
      },
      { rootMargin: "200px" },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [visible]);

  useEffect(() => {
    if (!visible) return;
    let alive = true;
    thumbnailUrl(runId, imageId)
      .then((url) => {
        if (alive) setLoaded({ key, url });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [visible, runId, imageId, key]);

  return (
    <span ref={ref} className={cn("block size-12 shrink-0 overflow-hidden rounded bg-muted", className)}>
      {loaded?.key === key && <img src={loaded.url} alt="" className="size-full object-cover" />}
    </span>
  );
}
