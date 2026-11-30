"use client";

import { Dialog as DialogPrimitive } from "@base-ui/react/dialog";
import { ChevronLeft, ChevronRight, Pause, Play, Star, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { imageSrc } from "@/lib/image-src";
import { detectMac } from "@/lib/shortcuts";
import {
  needsMore,
  nextSlide,
  prevSlide,
  SLIDESHOW_INTERVALS,
  type SlideContext,
  slideshowKeyAction,
  type SlideshowOrder,
  type ShuffleState,
  startShuffle,
  syncShuffle,
} from "@/lib/slideshow";
import type { AppError } from "@/lib/tauri/errors";
import type { ImageItem } from "@/lib/tauri/jobs";
import { holdFullscreen } from "@/lib/tauri/window";
import { cn } from "@/lib/utils";
import { useUiStore } from "@/stores/ui-store";

const HIDE_DELAY_MS = 3000;
const WAIT_POLL_MS = 200;

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 原寸画像の読み込みとデコード。読み込めなければ false。 */
async function preload(path: string): Promise<boolean> {
  const img = new Image();
  img.src = imageSrc(path);
  try {
    await img.decode();
    return true;
  } catch {
    return false;
  }
}

/** 再生中の画面の消灯を防ぐ。使えない環境では何もしない。 */
function useWakeLock(active: boolean) {
  useEffect(() => {
    if (!active || !("wakeLock" in navigator)) return;
    let released = false;
    let lock: WakeLockSentinel | null = null;
    const acquire = () => {
      if (document.visibilityState !== "visible") return;
      navigator.wakeLock
        .request("screen")
        .then((l) => {
          if (released) void l.release();
          else lock = l;
        })
        .catch(() => {});
    };
    acquire();
    // 画面が隠れると解除されるので、戻ったら取り直す
    document.addEventListener("visibilitychange", acquire);
    return () => {
      released = true;
      document.removeEventListener("visibilitychange", acquire);
      void lock?.release().catch(() => {});
    };
  }, [active]);
}

/** ギャラリーのスライドショー(全画面の自動送り。docs/37 §11)。表示中の画像はビューアの選択と同じ。 */
export function Slideshow({
  items,
  currentId,
  hasMore,
  loading,
  loadError,
  onSelect,
  onLoadMore,
  onToggleFavorite,
  onSetFavorite,
  onClose,
}: {
  items: ImageItem[];
  currentId: string;
  hasMore: boolean;
  loading: boolean;
  /** 続きの読み込みの失敗。 */
  loadError: AppError | null;
  onSelect: (id: string) => void;
  onLoadMore: () => void;
  onToggleFavorite: (img: ImageItem) => void;
  onSetFavorite: (img: ImageItem, value: boolean) => void;
  onClose: () => void;
}) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const isMac = detectMac();
  const settings = useUiStore((s) => s.slideshow);
  const { intervalSec, order, loop } = settings;
  const setSlideshow = useUiStore.getState().setSlideshow;

  const popupRef = useRef<HTMLDivElement>(null);
  const [playing, setPlaying] = useState(true);
  /** 末尾で停止した(再生で先頭から)。 */
  const [ended, setEnded] = useState(false);
  const [allFailed, setAllFailed] = useState(false);
  /** 読み込みが終わった(または失敗した)表示中の画像。 */
  const [settled, setSettled] = useState<{ id: string; ok: boolean } | null>(null);
  /** 画面に出している画像と、フェードで消える 1 つ前の画像。 */
  const [layers, setLayers] = useState<{ id: string; path: string }[]>([]);

  const index = Math.max(
    0,
    items.findIndex((i) => i.id === currentId),
  );
  const current: ImageItem | undefined = items[index];

  const failedRef = useRef(new Set<string>());
  const shuffleRef = useRef<ShuffleState>(startShuffle(currentId));
  const latest = useRef({ items, hasMore, onSelect });
  useEffect(() => {
    latest.current = { items, hasMore, onSelect };
  });

  const context = (): SlideContext => ({
    ids: latest.current.items.map((i) => i.id),
    current: currentId,
    failed: failedRef.current,
    hasMore: latest.current.hasMore,
    order,
    loop,
    shuffle: shuffleRef.current,
  });

  useEffect(() => {
    shuffleRef.current = syncShuffle(
      shuffleRef.current,
      items.map((i) => i.id),
      currentId,
    );
  }, [items, currentId]);

  // 表示中の画像の読み込み。揃うまでは前の画像を出し続ける
  const currentPath = current?.filePath;
  useEffect(() => {
    if (!currentPath) return;
    let cancelled = false;
    void preload(currentPath).then((ok) => {
      if (cancelled) return;
      if (ok) {
        failedRef.current.delete(currentId);
        setAllFailed(false);
        setLayers((prev) => [...prev.filter((l) => l.id !== currentId).slice(-1), { id: currentId, path: currentPath }]);
      } else {
        failedRef.current.add(currentId);
        if (latest.current.items.every((i) => failedRef.current.has(i.id)) && !latest.current.hasMore) {
          setAllFailed(true);
          setPlaying(false);
        }
      }
      setSettled({ id: currentId, ok });
    });
    return () => {
      cancelled = true;
    };
  }, [currentId, currentPath]);

  // 自動送り。間隔は読み込みが終わってから数える
  useEffect(() => {
    if (!playing || settled?.id !== currentId) return;
    let cancelled = false;
    const pathOf = (id: string) => latest.current.items.find((i) => i.id === id)?.filePath;
    void (async () => {
      // 次の画像を先に決めて読み込んでおく(読み込めない画像は飛ばす)
      let planned = nextSlide(context());
      const wait = sleep(settled.ok ? intervalSec * 1000 : 0);
      let ready = planned.kind === "go" ? preload(pathOf(planned.id) ?? "") : null;
      await wait;
      while (!cancelled) {
        if (planned.kind === "go") {
          const id = planned.id;
          const ok = await (ready ?? preload(pathOf(id) ?? ""));
          if (cancelled) return;
          if (ok && pathOf(id) !== undefined) {
            shuffleRef.current = planned.shuffle;
            latest.current.onSelect(id);
            return;
          }
          if (!ok) failedRef.current.add(id);
        } else if (planned.kind === "end") {
          setEnded(true);
          setPlaying(false);
          return;
        } else {
          await sleep(WAIT_POLL_MS);
        }
        ready = null;
        planned = nextSlide(context());
      }
    })();
    return () => {
      cancelled = true;
    };
    // 一覧の追加で間隔を数え直さないよう、一覧は ref から読む
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, settled, currentId, intervalSec, order, loop]);

  // 残りが少なくなったら続きを読み込む(失敗したあとは、再生を押すまで繰り返さない)
  useEffect(() => {
    if (!hasMore || loading || loadError) return;
    const list = items.map((i) => i.id);
    if (needsMore(list, currentId, order, shuffleRef.current)) onLoadMore();
  }, [items, currentId, order, hasMore, loading, loadError, onLoadMore]);

  useEffect(() => {
    if (!loadError) return;
    toast.error(errorMessage(loadError));
    // eslint-disable-next-line react-hooks/set-state-in-effect
    setPlaying(false);
  }, [loadError, errorMessage]);

  useEffect(() => holdFullscreen(), []);
  useWakeLock(playing);

  // 操作バーとカーソルは、操作がなければ隠す
  const [idle, setIdle] = useState(false);
  const [barHover, setBarHover] = useState(false);
  const [barFocus, setBarFocus] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [activity, setActivity] = useState(0);
  const poke = () => {
    setIdle(false);
    setActivity((n) => n + 1);
  };
  useEffect(() => {
    const timer = setTimeout(() => setIdle(true), HIDE_DELAY_MS);
    return () => clearTimeout(timer);
  }, [activity]);
  const hidden = idle && playing && !barHover && !barFocus && !menuOpen;

  function togglePlay() {
    if (playing) {
      setPlaying(false);
      return;
    }
    if (loadError) onLoadMore();
    if (allFailed) {
      failedRef.current.clear();
      setAllFailed(false);
    }
    if (ended) {
      setEnded(false);
      const list = items.map((i) => i.id).filter((id) => !failedRef.current.has(id));
      const head = order === "shuffle" ? list[Math.floor(Math.random() * list.length)] : list[0];
      if (head !== undefined) {
        shuffleRef.current = startShuffle(head);
        onSelect(head);
      }
    }
    setPlaying(true);
  }

  function move(action: "next" | "prev" | "first" | "last") {
    let target: { id: string; shuffle: ShuffleState } | null = null;
    if (action === "next") {
      const step = nextSlide(context());
      if (step.kind === "go") target = step;
    } else if (action === "prev") {
      target = prevSlide(context());
    } else if (order === "sequential") {
      const edge = items[action === "first" ? 0 : items.length - 1];
      if (edge) target = { id: edge.id, shuffle: shuffleRef.current };
    }
    if (!target || target.id === currentId) return;
    setEnded(false);
    shuffleRef.current = target.shuffle;
    onSelect(target.id);
  }

  function onKeyDown(e: React.KeyboardEvent) {
    poke();
    const target = e.target as Element;
    // 選択メニューの中のキーは、メニューに任せる
    if (target.closest('[role="listbox"], [role="combobox"]')) return;
    const action = slideshowKeyAction(e.nativeEvent, isMac);
    if (!action || !current) return;
    // ボタンにフォーカスがあるときの Space は、そのボタンを押す
    if (action === "toggle" && target.closest('button, [role="switch"]')) return;
    if (action === "favoriteOff" && (window.getSelection()?.toString() ?? "") !== "") return;
    e.preventDefault();
    if (action === "toggle") {
      if (!e.repeat) togglePlay();
    } else if (action === "favorite") onToggleFavorite(current);
    else if (action === "favoriteOn") {
      if (!current.isFavorite) onSetFavorite(current, true);
    } else if (action === "favoriteOff") {
      if (current.isFavorite) onSetFavorite(current, false);
    } else move(action);
  }

  const intervalLabel = (sec: number) => `${sec} ${t("slideshow.seconds")}`;
  const orderLabel = (o: SlideshowOrder) => t(o === "shuffle" ? "slideshow.shuffle" : "slideshow.sequential");
  const playLabel = t(playing ? "slideshow.pause" : "slideshow.play");

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Popup
          ref={popupRef}
          initialFocus={popupRef}
          tabIndex={-1}
          className={cn("dark fixed inset-0 z-50 overflow-hidden bg-black text-foreground outline-none", hidden && "cursor-none")}
          onKeyDown={onKeyDown}
          onPointerMove={poke}
        >
          <DialogPrimitive.Title className="sr-only">{t("slideshow.title")}</DialogPrimitive.Title>
          <div className="absolute inset-0" onClick={togglePlay}>
            {layers.map((layer, i) => (
              <img
                key={layer.id}
                src={imageSrc(layer.path)}
                alt={i === layers.length - 1 ? `${index + 1} / ${items.length}` : ""}
                className={cn(
                  "absolute inset-0 size-full object-contain duration-300",
                  i === layers.length - 1
                    ? "animate-in fade-in-0 motion-reduce:animate-none"
                    : "animate-out fade-out-0 fill-mode-forwards motion-reduce:hidden",
                )}
              />
            ))}
          </div>

          {(allFailed || (settled?.id === currentId && !settled.ok)) && (
            <p role="alert" className="pointer-events-none absolute inset-x-0 top-1/2 text-center text-sm text-white">
              {t("slideshow.loadFailed")}
            </p>
          )}

          <div
            role="toolbar"
            aria-label={t("slideshow.controls")}
            className={cn(
              "absolute bottom-4 left-1/2 flex w-max max-w-[calc(100%-2rem)] -translate-x-1/2 flex-wrap items-center justify-center gap-2 rounded-lg border bg-popover/90 px-3 py-2 text-sm text-popover-foreground transition-opacity motion-reduce:transition-none",
              hidden && "pointer-events-none opacity-0",
            )}
            onPointerEnter={() => setBarHover(true)}
            onPointerLeave={() => setBarHover(false)}
            // マウスのクリックで残るフォーカスは数えない(キーボードで操作中のときだけ隠さない)
            onFocus={(e) => setBarFocus(e.target.matches(":focus-visible"))}
            onBlur={() => setBarFocus(false)}
          >
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("slideshow.prev")} title={`${t("slideshow.prev")} (←)`} onClick={() => move("prev")}>
              <ChevronLeft />
            </Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={playLabel} title={`${playLabel} (Space)`} onClick={togglePlay}>
              {playing ? <Pause /> : <Play />}
            </Button>
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("slideshow.next")} title={`${t("slideshow.next")} (→)`} onClick={() => move("next")}>
              <ChevronRight />
            </Button>
            <span className="tabular-nums text-muted-foreground">
              {index + 1} / {items.length}
              {hasMore ? "+" : ""}
            </span>
            <Select
              value={String(intervalSec)}
              items={SLIDESHOW_INTERVALS.map((s) => ({ value: String(s), label: intervalLabel(s) }))}
              onOpenChange={setMenuOpen}
              onValueChange={(v) => {
                const next = SLIDESHOW_INTERVALS.find((s) => String(s) === v);
                if (next) setSlideshow({ intervalSec: next });
              }}
            >
              <SelectTrigger size="sm" aria-label={t("slideshow.interval")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {SLIDESHOW_INTERVALS.map((s) => (
                  <SelectItem key={s} value={String(s)}>
                    {intervalLabel(s)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <Select
              value={order}
              items={(["sequential", "shuffle"] as const).map((o) => ({ value: o, label: orderLabel(o) }))}
              onOpenChange={setMenuOpen}
              onValueChange={(v) => {
                if (v !== "sequential" && v !== "shuffle") return;
                shuffleRef.current = startShuffle(currentId);
                setSlideshow({ order: v });
              }}
            >
              <SelectTrigger size="sm" aria-label={t("slideshow.order")}>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {(["sequential", "shuffle"] as const).map((o) => (
                  <SelectItem key={o} value={o}>
                    {orderLabel(o)}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
            <label className="flex items-center gap-1.5">
              <Switch checked={loop} onCheckedChange={(v) => setSlideshow({ loop: v })} />
              {t("slideshow.loop")}
            </label>
            {current && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                aria-label={current.isFavorite ? t("gallery.unfavorite") : t("gallery.favorite")}
                title={`${current.isFavorite ? t("gallery.unfavorite") : t("gallery.favorite")} (F)`}
                aria-pressed={current.isFavorite}
                onClick={() => onToggleFavorite(current)}
              >
                <Star className={cn(current.isFavorite && "fill-amber-400 text-amber-400")} />
              </Button>
            )}
            <Button type="button" variant="ghost" size="icon-sm" aria-label={t("slideshow.exit")} title={`${t("slideshow.exit")} (Esc)`} onClick={onClose}>
              <X />
            </Button>
          </div>
        </DialogPrimitive.Popup>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
