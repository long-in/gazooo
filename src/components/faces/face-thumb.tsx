"use client";

import { useEffect, useRef, useState } from "react";

import { facesThumbnail } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

/** 切り出し画像の URL。解析をやり直すと、前の分は解放する。顔の画像はメモリ内だけで扱う(docs/53 §7)。 */
let cachedRun = "";
const cache = new Map<number, Promise<string>>();

export function clearThumbnails() {
  for (const url of cache.values()) void url.then((u) => URL.revokeObjectURL(u)).catch(() => {});
  cache.clear();
  cachedRun = "";
}

function thumbnailUrl(runId: string, faceId: number): Promise<string> {
  if (runId !== cachedRun) {
    clearThumbnails();
    cachedRun = runId;
  }
  let url = cache.get(faceId);
  if (!url) {
    url = facesThumbnail(runId, faceId).then((data) => URL.createObjectURL(new Blob([data], { type: "image/jpeg" })));
    // 失敗は残さず、次の表示でもう一度読む
    url.catch(() => cache.delete(faceId));
    cache.set(faceId, url);
  }
  return url;
}

/** 顔の切り出し画像。画面に近づいてから読み込む(数千個になることがある)。 */
export function FaceThumb({ runId, faceId, className }: { runId: string; faceId: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);
  const [loaded, setLoaded] = useState<{ key: string; url: string } | null>(null);
  const key = `${runId}:${faceId}`;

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
    thumbnailUrl(runId, faceId)
      .then((url) => {
        if (alive) setLoaded({ key, url });
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [visible, runId, faceId, key]);

  return (
    <span ref={ref} className={cn("block size-20 shrink-0 overflow-hidden rounded-md bg-muted", className)}>
      {loaded?.key === key && <img src={loaded.url} alt="" className="size-full object-cover" />}
    </span>
  );
}
