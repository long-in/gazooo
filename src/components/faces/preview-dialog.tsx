"use client";

import { Loader2 } from "lucide-react";
import { useEffect, useState } from "react";

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { faceBoxStyle } from "@/lib/faces/review";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import { type FacesResult, facesImagePreview } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";

/** 写真全体を表示し、選んだ顔を枠で示す(docs/53 §3.1)。閉じたら画像は破棄する。 */
export function PreviewDialog({
  result,
  faceId,
  onClose,
}: {
  result: FacesResult;
  /** 表示する顔。null なら閉じる。 */
  faceId: number | null;
  onClose: () => void;
}) {
  const t = useT();
  const face = faceId === null ? undefined : result.faces[faceId];
  const image = face ? result.images[face.imageId] : undefined;
  return (
    <Dialog open={image !== undefined} onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="sm:max-w-[min(92vw,80rem)]">
        <DialogTitle className="truncate pr-8" title={image?.name}>
          {image?.name}
        </DialogTitle>
        <DialogDescription>{t("faces.preview.hint")}</DialogDescription>
        {face && image && <Photo key={`${result.runId}:${image.id}`} result={result} imageId={image.id} faceId={face.id} />}
      </DialogContent>
    </Dialog>
  );
}

function Photo({ result, imageId, faceId }: { result: FacesResult; imageId: number; faceId: number }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const [state, setState] = useState<{ url: string } | { error: string } | null>(null);
  const image = result.images[imageId];

  useEffect(() => {
    let alive = true;
    let url: string | null = null;
    facesImagePreview(result.runId, imageId)
      .then((data) => {
        if (!alive) return;
        url = URL.createObjectURL(new Blob([data], { type: "image/jpeg" }));
        setState({ url });
      })
      .catch((e) => {
        if (alive) setState({ error: errorMessage(toAppError(e)) });
      });
    return () => {
      alive = false;
      if (url) URL.revokeObjectURL(url);
    };
  }, [result.runId, imageId, errorMessage]);

  if (!state) {
    return (
      <div className="flex h-64 items-center justify-center">
        <Loader2 className="size-6 animate-spin text-muted-foreground" aria-label={t("faces.preview.loading")} />
      </div>
    );
  }
  if ("error" in state) return <p className="py-8 text-center text-sm text-destructive">{state.error}</p>;

  return (
    <div className="flex justify-center">
      {/* 枠を写真に重ねるため、囲みは写真と同じ大きさにする */}
      <div className="relative w-fit">
        <img src={state.url} alt={image.name} className="block max-h-[75vh] max-w-full" />
        {image.faceIds.map((id) => (
          <span
            key={id}
            aria-hidden
            className={cn(
              "absolute rounded-sm border-2",
              id === faceId ? "border-primary ring-1 ring-black/60" : "border-white/60",
            )}
            style={faceBoxStyle(result.faces[id].bbox, image.width, image.height)}
          />
        ))}
      </div>
    </div>
  );
}
