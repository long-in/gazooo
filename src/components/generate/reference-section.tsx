"use client";

import { ArrowLeft, ArrowRight, Plus, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  canMoveReferenceImage,
  defaultReference,
  estimateOutputSize,
  imageTag,
  insertImageTag,
  MAX_REFERENCE_IMAGES,
  MAX_REFERENCE_TARGETS,
  REFERENCE_RESOLUTIONS,
  type ReferenceSize,
  referenceTargets,
  sizeOf,
  supportsReference,
} from "@/lib/generation/reference";
import { imageSrc } from "@/lib/image-src";
import type { MessageKey } from "@/lib/i18n";
import { useErrorMessage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import { type InputImage, inputImageGet, inputImagePick, inputImagePickMany } from "@/lib/tauri/inputs";
import { useEngineStore } from "@/stores/engine-store";
import { useFormStore } from "@/stores/form-store";

import { Field } from "./fields";
import { ImageDropZone } from "./image-drop-zone";

const SIZES = Object.keys(REFERENCE_RESOLUTIONS) as ReferenceSize[];

/**
 * 参照画像(F-19。docs/24 §3・§6.2)。Qwen-Image 2.1 で、参照画像を 1〜4 枚与えて編集・合成する。
 * 1 枚目が編集される画像で、出力サイズも 1 枚目で決まる。プロンプトでは `<image1>` のように番号で指す。
 * `<image1>` は複数指定でき、1 枚につき 1 ジョブになる(投入は generation-form。docs/54)。
 */
export function ReferenceSection({ error }: { error: (field: string) => string | null }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const kind = useFormStore((s) => s.params.model.kind);
  const stored = useFormStore((s) => s.params.reference);
  const status = useEngineStore((s) => s.status);
  const extraTargets = useFormStore((s) => s.referenceExtraTargets);
  const count = useFormStore((s) => s.count);
  const form = useFormStore.getState();

  const ref = stored ?? defaultReference();
  const targets = referenceTargets(ref, extraTargets);
  const shared = ref.images.slice(1);
  const connected = status?.connected === true;
  let reason: MessageKey | null = null;
  if (!supportsReference(kind)) reason = "generate.reference.unsupported";
  else if (connected && !status.features.referenceEdit) reason = "generate.reference.nodeMissing";
  const on = ref.enabled && reason === null;

  // 画像の情報(表示用)。復元(プリセット・再現)で画像が消えていたら、その画像を外して知らせる
  const [infos, setInfos] = useState<Record<string, InputImage>>({});
  const imagesKey = [...ref.images, ...extraTargets].join("\n");
  useEffect(() => {
    let cancelled = false;
    for (const path of imagesKey === "" ? [] : imagesKey.split("\n")) {
      inputImageGet(path)
        .then((img) => !cancelled && setInfos((m) => (m[path] ? m : { ...m, [path]: img })))
        .catch((e) => {
          if (cancelled || toAppError(e).code !== "IMAGE_NOT_FOUND") return;
          const s = useFormStore.getState();
          const at = (s.params.reference?.images ?? []).indexOf(path);
          if (at >= 0) s.removeReferenceImage(at);
          else {
            const extra = s.referenceExtraTargets.indexOf(path);
            if (extra >= 0) s.removeReferenceTarget(extra + 1);
          }
          if ((useFormStore.getState().params.reference?.images ?? []).length === 0) s.setReferenceEnabled(false);
          toast.warning(t("generate.reference.imageMissing"));
        });
    }
    return () => {
      cancelled = true;
    };
  }, [imagesKey, t]);

  const first = ref.images[0] ? infos[ref.images[0]] : undefined;
  const estimate = useMemo(
    () => (first ? estimateOutputSize(first.width, first.height, ref.resolution) : null),
    [first, ref.resolution],
  );

  async function pick(): Promise<InputImage | null> {
    try {
      const img = await inputImagePick();
      if (!img) return null; // キャンセル
      setInfos((m) => ({ ...m, [img.path]: img }));
      return img;
    } catch (e) {
      toast.error(errorMessage(toAppError(e)));
      return null;
    }
  }

  async function add() {
    const img = await pick();
    if (img) useFormStore.getState().addReferenceImage(img.path, img.width, img.height);
  }

  /** 取り込んだ画像を `<image1>` に足す(ファイル選択・ドロップで共通)。 */
  function registerTargets(imgs: InputImage[]) {
    setInfos((m) => ({ ...m, ...Object.fromEntries(imgs.map((i) => [i.path, i])) }));
    if (useFormStore.getState().addReferenceTargets(imgs) > 0) {
      toast.warning(t("generate.reference.targets.limit").replace("{max}", String(MAX_REFERENCE_TARGETS)));
    }
  }

  /** `<image1>` にする画像をまとめて選んで足す。 */
  async function addTargets() {
    try {
      const imgs = await inputImagePickMany();
      if (imgs.length === 0) return; // キャンセル
      registerTargets(imgs);
    } catch (e) {
      toast.error(errorMessage(toAppError(e)));
    }
  }

  /** サムネイル(右上に「外す」)。 */
  function thumbnail(path: string, alt: string, onRemove: () => void) {
    const info = infos[path];
    return (
      <div className="relative">
        {info ? (
          <img src={imageSrc(info.filePath)} alt={alt} className="size-24 rounded-md border bg-muted/30 object-contain" />
        ) : (
          <div className="size-24 rounded-md border border-dashed" />
        )}
        <Button
          type="button"
          size="icon-xs"
          variant="secondary"
          className="absolute -right-2 -top-2 rounded-full"
          aria-label={t("generate.reference.remove")}
          title={t("generate.reference.remove")}
          onClick={onRemove}
        >
          <X />
        </Button>
      </div>
    );
  }

  /** `<imageN>` をプロンプトのカーソル位置へ入れる。 */
  function insertTag(n: number) {
    const el = document.getElementById("prompt");
    const area = el instanceof HTMLTextAreaElement ? el : null;
    const s = useFormStore.getState();
    const next = insertImageTag(
      s.params.prompt,
      n,
      area ? { start: area.selectionStart, end: area.selectionEnd } : null,
    );
    s.patch({ prompt: next.prompt });
    requestAnimationFrame(() => {
      area?.focus();
      area?.setSelectionRange(next.caret, next.caret);
    });
  }

  const size = sizeOf(ref.resolution);

  return (
    <section className="rounded-lg border p-3" aria-labelledby="reference-title">
      <div className="flex items-start justify-between gap-3">
        <div>
          <h3 id="reference-title" className="text-sm font-medium">
            {t("generate.reference.title")}
          </h3>
          <p className="mt-0.5 text-xs text-muted-foreground">{t("generate.reference.desc")}</p>
        </div>
        <Switch
          aria-labelledby="reference-title"
          checked={on}
          disabled={reason !== null || !connected}
          onCheckedChange={(v) => form.setReferenceEnabled(v)}
        />
      </div>

      {reason && (
        <div className="mt-2 rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">
          <p>{t(reason)}</p>
        </div>
      )}

      {on && (
        <div className="mt-3 flex flex-col gap-3">
          <p className="rounded-md bg-muted/50 p-2 text-xs text-muted-foreground">{t("generate.reference.promptHint")}</p>

          <ImageDropZone
            multiple
            room={() => {
              const s = useFormStore.getState();
              return MAX_REFERENCE_TARGETS - referenceTargets(s.params.reference, s.referenceExtraTargets).length;
            }}
            onImages={registerTargets}
          >
            <Field
              label={`${t("generate.reference.targets")}(${targets.length})`}
              error={error("reference.images")}
              hint={t("generate.reference.targets.hint").replace("{max}", String(MAX_REFERENCE_TARGETS))}
            >
              <ul className="flex flex-wrap gap-3">
                {targets.map((target, i) => (
                  <li key={target} className="flex w-24 flex-col items-center">
                    {thumbnail(target, `${imageTag(1)} ${i + 1}`, () => form.removeReferenceTarget(i))}
                  </li>
                ))}
                {targets.length < MAX_REFERENCE_TARGETS && (
                  <li className="flex w-24 flex-col items-center">
                    <Button type="button" variant="outline" className="size-24 flex-col gap-1" onClick={() => void addTargets()}>
                      <Plus />
                      <span className="text-xs">{t("generate.reference.add")}</span>
                    </Button>
                  </li>
                )}
              </ul>
              {targets.length > 0 && (
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    type="button"
                    size="xs"
                    variant="outline"
                    title={t("generate.reference.insertTag")}
                    onClick={() => insertTag(1)}
                  >
                    {imageTag(1)}
                  </Button>
                  {targets.length > 1 && (
                    <Button type="button" variant="ghost" size="xs" onClick={() => form.keepFirstReferenceTarget()}>
                      {t("generate.reference.targets.keepFirst")}
                    </Button>
                  )}
                </div>
              )}
              {targets.length > 1 && (
                <p className="text-xs text-muted-foreground">
                  {t("generate.reference.targets.jobs")
                    .replace("{targets}", String(targets.length))
                    .replace("{count}", String(count))
                    .replace("{jobs}", String(targets.length * count))}
                </p>
              )}
              <p className="text-xs text-muted-foreground">{t("generate.reference.targets.galleryHint")}</p>
            </Field>
          </ImageDropZone>

          {targets.length > 0 && (
            <ImageDropZone
              multiple
              room={() => MAX_REFERENCE_IMAGES - (useFormStore.getState().params.reference?.images.length ?? 0)}
              onImages={(imgs) => {
                setInfos((m) => ({ ...m, ...Object.fromEntries(imgs.map((i) => [i.path, i])) }));
                for (const i of imgs) useFormStore.getState().addReferenceImage(i.path, i.width, i.height);
              }}
            >
              <Field
                label={t("generate.reference.images")}
                hint={t("generate.reference.images.hint").replace("{max}", String(MAX_REFERENCE_IMAGES - 1))}
              >
                <ul className="flex flex-wrap gap-3">
                  {shared.map((path, k) => {
                    const i = k + 1; // `reference.images` の中の位置(<image{i + 1}>)
                    const movable = (delta: -1 | 1) =>
                      canMoveReferenceImage(ref.images.length, extraTargets.length, i, delta);
                    return (
                      <li key={path} className="flex w-24 flex-col items-center gap-1">
                        {thumbnail(path, imageTag(i + 1), () => form.removeReferenceImage(i))}
                        <Button
                          type="button"
                          size="xs"
                          variant="outline"
                          title={t("generate.reference.insertTag")}
                          onClick={() => insertTag(i + 1)}
                        >
                          {imageTag(i + 1)}
                        </Button>
                        <div className="flex items-center gap-1">
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={!movable(-1)}
                            aria-label={t("generate.reference.moveEarlier")}
                            onClick={() => form.moveReferenceImage(i, -1)}
                          >
                            <ArrowLeft />
                          </Button>
                          <Button
                            type="button"
                            size="icon-xs"
                            variant="ghost"
                            disabled={!movable(1)}
                            aria-label={t("generate.reference.moveLater")}
                            onClick={() => form.moveReferenceImage(i, 1)}
                          >
                            <ArrowRight />
                          </Button>
                        </div>
                      </li>
                    );
                  })}
                  {ref.images.length < MAX_REFERENCE_IMAGES && (
                    <li className="flex w-24 flex-col items-center">
                      <Button type="button" variant="outline" className="size-24 flex-col gap-1" onClick={() => void add()}>
                        <Plus />
                        <span className="text-xs">{t("generate.reference.add")}</span>
                      </Button>
                    </li>
                  )}
                </ul>
              </Field>
            </ImageDropZone>
          )}

          <Field
            label={t("generate.reference.size")}
            hint={t("generate.reference.size.hint")}
            error={error("reference.resolution")}
          >
            <div className="flex flex-wrap gap-1.5" role="group" aria-label={t("generate.reference.size")}>
              {SIZES.map((k) => (
                <Button
                  key={k}
                  type="button"
                  size="sm"
                  variant={size === k ? "default" : "outline"}
                  aria-pressed={size === k}
                  onClick={() => form.setReferenceResolution(REFERENCE_RESOLUTIONS[k])}
                >
                  {t(`generate.reference.size.${k}` as MessageKey)} {REFERENCE_RESOLUTIONS[k]}
                </Button>
              ))}
            </div>
            {estimate && (
              <p className="text-xs text-muted-foreground">
                {t("generate.reference.estimate").replace("{w}", String(estimate.width)).replace("{h}", String(estimate.height))}
                {targets.length > 1 && t("generate.reference.estimate.varies")}
              </p>
            )}
          </Field>
        </div>
      )}
    </section>
  );
}
