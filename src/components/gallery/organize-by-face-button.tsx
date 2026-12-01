"use client";

import { ScanFace } from "lucide-react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { type Place, selectionOf } from "@/lib/faces/gallery";
import { useT } from "@/lib/i18n/use-t";
import { useFacesStore } from "@/stores/faces-store";

/**
 * ギャラリーの [未分類] か各プロジェクトから、表示中の項目だけを選んで顔で整理する画面を開く
 * (開くだけで、解析は始めない。docs/53 §18.4)。
 */
export function OrganizeByFaceButton({ place }: { place: Place }) {
  const t = useT();
  const router = useRouter();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        useFacesStore.getState().setSource("gallery");
        useFacesStore.getState().setGallery(selectionOf(place));
        router.push("/faces/");
      }}
    >
      <ScanFace />
      {t("faces.gallery.organize")}
    </Button>
  );
}
