/**
 * 画像の指定欄へのドラッグ&ドロップ(docs/55 §3.2)。欄の登録・受け付けの開始と終了・
 * 座標からの欄の判定・取り込みを 1 か所にまとめる。Rust からはパスを受け取らず、座標と `dropId` だけが届く。
 */
import type { DropImport, InputImage } from "@/lib/tauri/inputs";

/** 欄の要素に付ける属性。 */
export const DROP_ZONE_ATTRIBUTE = "data-drop-zone";

export interface DropZoneConfig {
  /** 複数枚を足せる欄か(1 枚の欄は置き換える)。 */
  multiple: boolean;
  /** いま受け付けられる枚数(ドロップした時点で調べる)。1 枚の欄は常に 1。 */
  room: () => number;
  onImages: (images: InputImage[]) => void;
}

export type DropNotice =
  | { kind: "full" }
  | { kind: "failed"; failed: DropImport["failed"] }
  | { kind: "folders"; count: number }
  | { kind: "overflow"; count: number; multiple: boolean }
  | { kind: "error"; error: unknown };

export interface DropDeps {
  setAccepting: (on: boolean) => Promise<void>;
  importDrop: (dropId: string, max: number) => Promise<DropImport>;
  /** CSS ピクセルの位置にある、いちばん手前の要素。 */
  elementAt: (x: number, y: number) => Element | null;
  pixelRatio: () => number;
  notify: (notice: DropNotice) => void;
  /** 強調の状態(ドラッグ中か・どの欄の上か)が変わった。 */
  onHighlight: (dragging: boolean, hover: string | null) => void;
}

export function createDropController(deps: DropDeps) {
  const zones = new Map<string, () => DropZoneConfig>();
  let accepting = false;
  let scheduled = false;

  // 欄の入れ替え(外して別の欄を足す)で受け付けが往復しないように、まとめてから知らせる
  function syncAccepting() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(() => {
      scheduled = false;
      const next = zones.size > 0;
      if (next === accepting) return;
      accepting = next;
      if (!next) deps.onHighlight(false, null);
      deps.setAccepting(next).catch((error) => deps.notify({ kind: "error", error }));
    });
  }

  /** 物理ピクセルの座標にある欄。ダイアログなどが手前にあれば、後ろの欄は選ばれない。 */
  function zoneAt(x: number, y: number): string | null {
    const ratio = deps.pixelRatio() || 1;
    const el = deps.elementAt(x / ratio, y / ratio)?.closest(`[${DROP_ZONE_ATTRIBUTE}]`);
    const id = el?.getAttribute(DROP_ZONE_ATTRIBUTE) ?? null;
    return id !== null && zones.has(id) ? id : null;
  }

  return {
    /** 欄を登録する。戻り値で登録を外す。 */
    register(id: string, config: () => DropZoneConfig): () => void {
      zones.set(id, config);
      syncAccepting();
      return () => {
        zones.delete(id);
        syncAccepting();
      };
    },

    drag(phase: "over" | "leave", x: number, y: number) {
      if (phase === "leave") deps.onHighlight(false, null);
      else deps.onHighlight(true, zoneAt(x, y));
    },

    async drop(dropId: string, x: number, y: number): Promise<void> {
      deps.onHighlight(false, null);
      const id = zoneAt(x, y);
      const config = id === null ? undefined : zones.get(id)?.();
      if (!config) return; // 欄の外
      const room = config.multiple ? config.room() : 1;
      if (room < 1) {
        deps.notify({ kind: "full" });
        return;
      }
      try {
        const result = await deps.importDrop(dropId, room);
        if (result.images.length > 0) config.onImages(result.images);
        if (result.failed.length > 0) deps.notify({ kind: "failed", failed: result.failed });
        if (result.folders > 0) deps.notify({ kind: "folders", count: result.folders });
        if (result.overflow > 0) {
          deps.notify({ kind: "overflow", count: result.overflow, multiple: config.multiple });
        }
      } catch (error) {
        deps.notify({ kind: "error", error });
      }
    },
  };
}
