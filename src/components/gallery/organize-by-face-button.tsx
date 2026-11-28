"use client";

import { ScanFace } from "lucide-react";
import { useRouter } from "next/navigation";

import { Button } from "@/components/ui/button";
import { useT } from "@/lib/i18n/use-t";
import { useFacesStore } from "@/stores/faces-store";

/** ギャラリーの [未分類] から、顔で整理する画面を開く(開くだけで、解析は始めない。docs/53 §15.1)。 */
export function OrganizeByFaceButton() {
  const t = useT();
  const router = useRouter();
  return (
    <Button
      type="button"
      variant="outline"
      size="sm"
      onClick={() => {
        useFacesStore.getState().setSource("gallery");
        router.push("/faces/");
      }}
    >
      <ScanFace />
      {t("faces.gallery.organize")}
    </Button>
  );
}
