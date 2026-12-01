"use client";

import { ArrowLeft, Combine, Expand, Pencil, Trash2 } from "lucide-react";
import { useCallback, useState } from "react";
import { toast } from "sonner";

import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogFooter, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectTrigger } from "@/components/ui/select";
import { Slider } from "@/components/ui/slider";
import { effectiveTargets, hasChoices } from "@/lib/faces/assign";
import { assignableProjects, groupPlaces, imageDestinations } from "@/lib/faces/gallery";
import {
  type OpenTarget,
  facesOf,
  groupLabel,
  imageCount,
  keepExisting,
  maxGroupNumber,
  noFaceImages,
  strictnessAt,
  strictnessPosition,
  toggled,
} from "@/lib/faces/review";
import { useErrorMessage, useLanguage, useT } from "@/lib/i18n/use-t";
import { toAppError } from "@/lib/tauri/errors";
import type { FaceGroup, FacesResult } from "@/lib/tauri/faces";
import { cn } from "@/lib/utils";
import { useFacesStore } from "@/stores/faces-store";
import { useProjectStore } from "@/stores/project-store";

import { AssignPanel, TargetRow } from "./assign-panel";
import { FaceThumb } from "./face-thumb";
import { usePlaceList } from "./place-names";
import { PreviewDialog } from "./preview-dialog";

/** 一覧のカードに並べる顔の数。 */
const CARD_FACES = 12;

/** 解析結果の確認と修正(docs/53 §3 手順 3)。 */
export function ReviewPanel({ result }: { result: FacesResult }) {
  const t = useT();
  const language = useLanguage();
  const errorMessage = useErrorMessage();
  const fail = useCallback((e: unknown) => toast.error(errorMessage(toAppError(e))), [errorMessage]);
  const { regroup, merge, discard } = useFacesStore.getState();

  const [open, setOpen] = useState<OpenTarget | null>(null);
  const [checked, setChecked] = useState<number[]>([]);
  const [renaming, setRenaming] = useState<FaceGroup | null>(null);
  /** スライダーを動かしている間・確認している間の位置。 */
  const [position, setPosition] = useState<number | null>(null);
  const [pendingStrictness, setPendingStrictness] = useState<number | null>(null);
  const [confirmDiscard, setConfirmDiscard] = useState(false);

  const choices = useFacesStore((s) => s.choices);
  const minImages = useFacesStore((s) => s.minImages);
  const projects = useProjectStore((s) => s.projects);
  const placeList = usePlaceList();
  const gallery = result.source === "gallery";
  // 振り分けた後は、元に戻すまで修正できない
  const locked = result.assigned !== null;
  const targets = gallery
    ? effectiveTargets({ groups: result.groups, faces: result.faces, choices, minImages, projects, language })
    : null;
  const destinations = targets ? imageDestinations(result.groups, result.faces, targets) : null;
  // 対象が 2 か所以上なら、グループの画像が今どこにあるかを示す(docs/53 §18.2)
  const showPlaces = destinations !== null && result.sources.length > 1;

  const maxNumber = maxGroupNumber(result.groups);
  const label = (g: FaceGroup) => groupLabel(g, language, maxNumber);
  // 開いていたグループが統合や移動で無くなったら、一覧に戻る
  const openFaces = open === null ? null : facesOf(result, open);
  const mergeTargets = keepExisting(
    checked,
    result.groups.map((g) => g.number),
  );

  async function applyStrictness(value: number) {
    setPendingStrictness(null);
    setChecked([]);
    setOpen(null);
    await regroup(value).catch(fail);
    setPosition(null);
  }

  function commitStrictness(next: number) {
    const value = strictnessAt(next);
    if (Math.abs(value - result.strictness) < 1e-4) setPosition(null);
    else if (result.edited || hasChoices(choices)) setPendingStrictness(value);
    else void applyStrictness(value);
  }

  return (
    <section className="flex flex-col gap-4" aria-label={t("faces.review.title")}>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-2 rounded-xl border p-3 text-sm">
        <div className="flex shrink-0 items-center gap-2 whitespace-nowrap">
          <span className="font-medium">{t("faces.strictness")}</span>
          <span className="text-xs text-muted-foreground">{t("faces.strictness.strict")}</span>
          {/* スライダーは親の幅いっぱいに広がるので、幅は囲みで決める */}
          <div className="w-40">
            <Slider
              aria-label={t("faces.strictness")}
              disabled={locked}
              min={0}
              max={4}
              step={1}
              value={[position ?? strictnessPosition(result.strictness)]}
              onValueChange={(v) => setPosition(Array.isArray(v) ? v[0] : v)}
              onValueCommitted={(v) => commitStrictness(Array.isArray(v) ? v[0] : v)}
            />
          </div>
          <span className="text-xs text-muted-foreground">{t("faces.strictness.loose")}</span>
        </div>
        <span className="tabular-nums" aria-live="polite">
          {t("faces.summary")
            .replace("{groups}", String(result.groups.length))
            .replace("{noFace}", String(noFaceImages(result.images)))
            .replace("{unclassified}", String(result.unclassified.length))}
        </span>
        <Button type="button" variant="ghost" size="sm" className="ml-auto" onClick={() => setConfirmDiscard(true)}>
          <Trash2 />
          {t("faces.discard")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">
        {t("faces.strictness.hint")} {t("faces.review.note")}
      </p>

      {targets && <AssignPanel result={result} targets={targets} />}

      {result.failed.length > 0 && (
        <details className="rounded-xl border p-3 text-sm">
          <summary className="cursor-pointer text-destructive">
            {t("faces.failed").replace("{n}", String(result.failed.length))}
          </summary>
          <ul className="mt-2 flex max-h-48 flex-col gap-1 overflow-y-auto text-xs">
            {result.failed.map((f) => (
              <li key={f.name} className="break-all">
                {f.name}: <span className="text-muted-foreground">{f.error}</span>
              </li>
            ))}
          </ul>
        </details>
      )}

      {open !== null && openFaces ? (
        <GroupDetail
          key={`${result.runId}:${open}`}
          result={result}
          target={open}
          faceIds={openFaces}
          label={label}
          onBack={() => setOpen(null)}
          onRename={setRenaming}
          onError={fail}
          locked={locked}
        />
      ) : (
        <>
          <div className="flex items-center gap-3">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={locked || mergeTargets.length < 2}
              onClick={() => {
                void merge(mergeTargets)
                  .then(() => setChecked([]))
                  .catch(fail);
              }}
            >
              <Combine />
              {t("faces.merge").replace("{n}", String(mergeTargets.length))}
            </Button>
            <span className="text-xs text-muted-foreground">{t("faces.merge.hint")}</span>
          </div>

          {result.groups.length === 0 && <p className="text-sm text-muted-foreground">{t("faces.noGroups")}</p>}
          <ul className="grid gap-3 xl:grid-cols-2">
            {result.groups.map((group) => (
              <li
                key={group.number}
                className={cn(
                  "flex flex-col gap-2 rounded-xl border p-3",
                  mergeTargets.includes(group.number) && "border-primary",
                )}
              >
                <div className="flex items-center gap-2 text-sm">
                  <input
                    type="checkbox"
                    className="size-4 accent-primary"
                    aria-label={t("faces.group.select").replace("{name}", label(group))}
                    checked={mergeTargets.includes(group.number)}
                    disabled={locked}
                    onChange={() => setChecked((cur) => toggled(cur, group.number))}
                  />
                  <span className="min-w-0 truncate font-medium" title={label(group)}>
                    {label(group)}
                  </span>
                  <span className="shrink-0 text-xs text-muted-foreground">
                    {t("faces.group.count").replace("{n}", String(imageCount(group.faceIds, result.faces)))}
                  </span>
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon-sm"
                    aria-label={t("faces.rename")}
                    title={t("faces.rename")}
                    disabled={locked}
                    onClick={() => setRenaming(group)}
                  >
                    <Pencil />
                  </Button>
                  <Button type="button" variant="outline" size="sm" className="ml-auto" onClick={() => setOpen(group.number)}>
                    {t("faces.group.open")}
                  </Button>
                </div>
                <button
                  type="button"
                  className="flex flex-wrap gap-1 rounded-md text-left outline-none focus-visible:ring-1 focus-visible:ring-ring"
                  aria-label={`${t("faces.group.open")}: ${label(group)}`}
                  onClick={() => setOpen(group.number)}
                >
                  {group.faceIds.slice(0, CARD_FACES).map((id) => (
                    <FaceThumb key={id} runId={result.runId} faceId={id} className="size-16" />
                  ))}
                  {group.faceIds.length > CARD_FACES && (
                    <span className="flex size-16 items-center justify-center text-xs text-muted-foreground">
                      +{group.faceIds.length - CARD_FACES}
                    </span>
                  )}
                </button>
                {showPlaces && !locked && (
                  <p className="text-xs text-muted-foreground">
                    {t("faces.group.places").replace(
                      "{list}",
                      placeList(
                        groupPlaces(
                          group,
                          result,
                          destinations,
                          (targets?.get(group.number)?.kind ?? "none") !== "none",
                        ),
                      ),
                    )}
                  </p>
                )}
                {targets && !locked && (
                  <TargetRow
                    number={group.number}
                    label={label(group)}
                    target={targets.get(group.number) ?? { kind: "none" }}
                    projects={assignableProjects(projects, result.sources)}
                  />
                )}
              </li>
            ))}
          </ul>

          {result.unclassified.length > 0 && (
            <Button type="button" variant="outline" size="sm" className="self-start" onClick={() => setOpen("unclassified")}>
              {t("faces.unclassified.open").replace("{n}", String(result.unclassified.length))}
            </Button>
          )}
        </>
      )}

      {renaming && (
        <RenameDialog
          group={renaming}
          placeholder={label({ ...renaming, name: null })}
          onClose={() => setRenaming(null)}
        />
      )}
      <ConfirmDialog
        open={pendingStrictness !== null}
        title={t("faces.regroup.confirm.title")}
        description={t("faces.regroup.confirm.description")}
        confirmLabel={t("faces.regroup.confirm.ok")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={(o) => {
          if (!o) {
            setPendingStrictness(null);
            setPosition(null);
          }
        }}
        onConfirm={() => {
          if (pendingStrictness !== null) void applyStrictness(pendingStrictness);
        }}
      />
      <ConfirmDialog
        open={confirmDiscard}
        title={t("faces.discard.confirm.title")}
        description={t("faces.discard.confirm.description")}
        confirmLabel={t("faces.discard")}
        cancelLabel={t("faces.dialog.cancel")}
        onOpenChange={setConfirmDiscard}
        onConfirm={() => void discard().catch(fail)}
      />
    </section>
  );
}

/** グループ(または未分類)の中の顔。選んで、別のグループか未分類へ移す。 */
function GroupDetail({
  result,
  target,
  faceIds,
  label,
  onBack,
  onRename,
  onError,
  locked,
}: {
  result: FacesResult;
  target: OpenTarget;
  faceIds: number[];
  label: (g: FaceGroup) => string;
  onBack: () => void;
  onRename: (g: FaceGroup) => void;
  onError: (e: unknown) => void;
  locked: boolean;
}) {
  const t = useT();
  const move = useFacesStore((s) => s.move);
  const [selected, setSelected] = useState<number[]>([]);
  const [previewFace, setPreviewFace] = useState<number | null>(null);
  const group = target === "unclassified" ? null : (result.groups.find((g) => g.number === target) ?? null);
  const title = group ? label(group) : t("faces.unclassified");
  const active = keepExisting(selected, faceIds);
  const others = result.groups.filter((g) => g.number !== target);

  function moveTo(value: string) {
    const destination =
      value === "unclassified"
        ? ({ kind: "unclassified" } as const)
        : ({ kind: "group", number: Number(value) } as const);
    void move(active, destination)
      .then(() => setSelected([]))
      .catch(onError);
  }

  return (
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <Button type="button" variant="ghost" size="sm" onClick={onBack}>
          <ArrowLeft />
          {t("faces.group.back")}
        </Button>
        <h2 className="min-w-0 truncate font-medium">{title}</h2>
        <span className="text-xs text-muted-foreground">
          {t("faces.group.count").replace("{n}", String(imageCount(faceIds, result.faces)))}
        </span>
        {group && !locked && (
          <Button type="button" variant="ghost" size="icon-sm" aria-label={t("faces.rename")} title={t("faces.rename")} onClick={() => onRename(group)}>
            <Pencil />
          </Button>
        )}
      </div>

      {/* 画面の上に固定する(顔が多いと、下へスクロールして選ぶため) */}
      <div className="sticky top-0 z-10 flex flex-wrap items-center gap-2 rounded-xl border bg-canvas p-2 text-sm">
        <span className="tabular-nums" aria-live="polite">
          {t("faces.selected").replace("{n}", String(active.length))}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          onClick={() => setSelected(active.length === faceIds.length ? [] : faceIds)}
        >
          {active.length === faceIds.length ? t("faces.selectNone") : t("faces.selectAll")}
        </Button>
        <Select value={null} onValueChange={(v) => v && moveTo(String(v))} disabled={locked || active.length === 0 || others.length === 0}>
          <SelectTrigger size="sm" aria-label={t("faces.moveToGroup")}>
            {t("faces.moveToGroup")}
          </SelectTrigger>
          <SelectContent alignItemWithTrigger={false} align="start" className="w-auto max-w-80">
            {others.map((g) => (
              <SelectItem key={g.number} value={String(g.number)}>
                {label(g)}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        {target !== "unclassified" && (
          <Button type="button" variant="outline" size="sm" disabled={locked || active.length === 0} onClick={() => moveTo("unclassified")}>
            {t("faces.moveToUnclassified")}
          </Button>
        )}
        <span className="text-xs text-muted-foreground">{t("faces.group.hint")}</span>
      </div>

      <ul className="flex flex-wrap gap-2">
        {faceIds.map((id) => {
          const name = result.images[result.faces[id].imageId].name;
          const isSelected = active.includes(id);
          return (
            <li key={id} className="relative">
              <button
                type="button"
                aria-pressed={isSelected}
                aria-label={name}
                title={name}
                className={cn(
                  "block rounded-md border-2 border-transparent p-0.5 outline-none focus-visible:ring-1 focus-visible:ring-ring",
                  isSelected && "border-primary bg-primary/10",
                )}
                onClick={() => setSelected((cur) => toggled(cur, id))}
              >
                <FaceThumb runId={result.runId} faceId={id} className="size-24" />
              </button>
              <Button
                type="button"
                variant="secondary"
                size="icon-sm"
                className="absolute right-1 bottom-1 opacity-80"
                aria-label={`${t("faces.preview.open")}: ${name}`}
                title={t("faces.preview.open")}
                onClick={() => setPreviewFace(id)}
              >
                <Expand />
              </Button>
            </li>
          );
        })}
      </ul>

      <PreviewDialog result={result} faceId={previewFace} onClose={() => setPreviewFace(null)} />
    </div>
  );
}

function RenameDialog({ group, placeholder, onClose }: { group: FaceGroup; placeholder: string; onClose: () => void }) {
  const t = useT();
  const errorMessage = useErrorMessage();
  const rename = useFacesStore((s) => s.rename);
  const [name, setName] = useState(group.name ?? "");
  const [error, setError] = useState<string | null>(null);

  async function submit() {
    try {
      await rename(group.number, name);
      onClose();
    } catch (e) {
      setError(errorMessage(toAppError(e)));
    }
  }

  return (
    <Dialog open onOpenChange={(o) => !o && onClose()}>
      <DialogContent>
        <DialogTitle>{t("faces.rename")}</DialogTitle>
        <form
          className="flex flex-col gap-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Input
            autoFocus
            aria-label={t("faces.rename")}
            aria-invalid={error !== null}
            value={name}
            maxLength={60}
            placeholder={placeholder}
            onChange={(e) => {
              setName(e.target.value);
              setError(null);
            }}
          />
          <p className={cn("text-xs", error ? "text-destructive" : "text-muted-foreground")}>
            {error ?? t("faces.rename.hint")}
          </p>
          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("faces.dialog.cancel")}
            </Button>
            <Button type="submit">{t("faces.rename.ok")}</Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
