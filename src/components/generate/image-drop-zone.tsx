"use client";

import { type ReactNode, useEffect, useId, useRef } from "react";
import { toast } from "sonner";
import { create } from "zustand";

import { createDropController, DROP_ZONE_ATTRIBUTE, type DropNotice, type DropZoneConfig } from "@/lib/input-drop/controller";
import type { MessageKey } from "@/lib/i18n";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import { onInputDrag, onInputDrop } from "@/lib/tauri/events";
import { inputImageImportDrop, inputImageSetDropAccepting } from "@/lib/tauri/inputs";
import { cn } from "@/lib/utils";

const useHighlight = create<{ dragging: boolean; hover: string | null }>(() => ({ dragging: false, hover: null }));

/** 知らせの表示。言語はコンポーネント側にあるので、表示中の欄が差し替える。 */
let notify: (notice: DropNotice) => void = () => {};

const controller = createDropController({
  setAccepting: inputImageSetDropAccepting,
  importDrop: inputImageImportDrop,
  elementAt: (x, y) => document.elementFromPoint(x, y),
  pixelRatio: () => window.devicePixelRatio,
  notify: (notice) => notify(notice),
  // ドラッグ中は何度も届くので、変わったときだけ更新する
  onHighlight: (dragging, hover) => {
    const s = useHighlight.getState();
    if (s.dragging !== dragging || s.hover !== hover) useHighlight.setState({ dragging, hover });
  },
});

let listening = false;
function listenOnce() {
  if (listening) return;
  listening = true;
  void onInputDrag((p) => controller.drag(p.phase, p.x, p.y));
  void onInputDrop((p) => void controller.drop(p.dropId, p.x, p.y));
}

/** 一度に名前を出す失敗の件数。 */
const MAX_NAMED_FAILURES = 3;

/**
 * ファイルのドロップで画像を登録できる範囲(docs/55 §2)。ドラッグ中は破線の枠を出し、
 * カーソルが乗っている間は強調する。`disabled` の間は欄として扱わない。
 */
export function ImageDropZone({
  children,
  disabled = false,
  ...config
}: DropZoneConfig & { children: ReactNode; disabled?: boolean }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const id = useId();
  const latest = useRef<DropZoneConfig>(config);
  const dragging = useHighlight((s) => s.dragging);
  const hover = useHighlight((s) => s.hover === id);

  useEffect(() => {
    latest.current = config;
  });

  useEffect(() => {
    notify = (n) => {
      const fill = (key: MessageKey, count: number) => t(key).replace("{n}", String(count));
      if (n.kind === "full") toast.warning(t("drop.full"));
      else if (n.kind === "folders") toast.warning(fill("drop.folders", n.count));
      else if (n.kind === "overflow") {
        toast.warning(fill(n.multiple ? "drop.overflow" : "drop.overflowSingle", n.count));
      } else if (n.kind === "error") toast.error(errorMessage(toAppError(n.error)));
      else {
        const named = n.failed.slice(0, MAX_NAMED_FAILURES).map((f) => `${f.name}: ${f.message}`);
        const rest = n.failed.length - named.length;
        if (rest > 0) named.push(fill("drop.failedMore", rest));
        toast.error(fill("drop.failed", n.failed.length), {
          description: <span className="whitespace-pre-line">{named.join("\n")}</span>,
        });
      }
    };
  }, [t, errorMessage]);

  useEffect(() => {
    if (disabled) return;
    listenOnce();
    return controller.register(id, () => latest.current);
  }, [id, disabled]);

  const active = dragging && !disabled;
  return (
    <div
      {...(!disabled && { [DROP_ZONE_ATTRIBUTE]: id })}
      className={cn(
        "relative rounded-md outline-2 outline-offset-4 outline-transparent",
        active && "outline-dashed outline-muted-foreground/60",
        active && hover && "bg-primary/10 outline-primary",
      )}
    >
      {children}
      {active && hover && (
        <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
          <span className="rounded-md bg-primary px-3 py-1.5 text-sm font-medium text-primary-foreground shadow">
            {t("drop.here")}
          </span>
        </div>
      )}
    </div>
  );
}
