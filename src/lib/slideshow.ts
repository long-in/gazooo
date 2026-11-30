/** ギャラリーのスライドショーの送りの規則(docs/37 §11)。画像 ID の並びだけを扱う純関数。 */

import { viewerKeyAction } from "@/lib/viewer-nav";

export const SLIDESHOW_INTERVALS = [3, 5, 10, 15, 30] as const;

export type SlideshowOrder = "sequential" | "shuffle";

export interface SlideshowSettings {
  intervalSec: (typeof SLIDESHOW_INTERVALS)[number];
  order: SlideshowOrder;
  loop: boolean;
}

export const defaultSlideshow: SlideshowSettings = { intervalSec: 5, order: "sequential", loop: true };

/** 残りがこの枚数を下回ったら続きを読み込む。 */
export const LOAD_AHEAD = 5;

/** 保存された値を取り込む。壊れた値は項目ごとに初期値へ戻す。 */
export function parseSlideshow(raw: unknown): SlideshowSettings {
  const v = (typeof raw === "object" && raw !== null ? raw : {}) as Record<string, unknown>;
  return {
    intervalSec: SLIDESHOW_INTERVALS.find((s) => s === v.intervalSec) ?? defaultSlideshow.intervalSec,
    order: v.order === "shuffle" ? "shuffle" : "sequential",
    loop: typeof v.loop === "boolean" ? v.loop : defaultSlideshow.loop,
  };
}

/** シャッフルの状態。`history[pos]` が表示中の画像、`seen` は今の 1 周で表示した画像。 */
export interface ShuffleState {
  history: string[];
  pos: number;
  seen: string[];
}

const HISTORY_LIMIT = 1000;

export const startShuffle = (current: string): ShuffleState => ({ history: [current], pos: 0, seen: [current] });

/** 一覧の増減と、送り以外で変わった表示中の画像を反映する。 */
export function syncShuffle(state: ShuffleState, ids: string[], current: string): ShuffleState {
  const alive = new Set(ids);
  const before = state.history.slice(0, state.pos + 1).filter((id) => alive.has(id));
  const after = state.history.slice(state.pos + 1).filter((id) => alive.has(id));
  if (before[before.length - 1] !== current) before.push(current);
  const history = [...before, ...after].slice(-HISTORY_LIMIT);
  const pos = Math.max(0, history.length - after.length - 1);
  const seen = state.seen.filter((id) => alive.has(id));
  if (!seen.includes(current)) seen.push(current);
  return { history, pos, seen };
}

export interface SlideContext {
  /** 表示順の ID(読み込み済み)。 */
  ids: string[];
  current: string;
  /** 読み込めなかった画像(飛ばす)。 */
  failed: ReadonlySet<string>;
  hasMore: boolean;
  order: SlideshowOrder;
  loop: boolean;
  shuffle: ShuffleState;
  random?: () => number;
}

export type SlideStep =
  | { kind: "go"; id: string; shuffle: ShuffleState }
  /** 続きの読み込みを待つ。 */
  | { kind: "wait" }
  /** 末尾(繰り返し OFF、またはほかに表示できる画像がない)。 */
  | { kind: "end" };

/** 次に表示する画像。 */
export function nextSlide(ctx: SlideContext): SlideStep {
  return ctx.order === "shuffle" ? nextShuffle(ctx) : nextSequential(ctx);
}

function nextSequential({ ids, current, failed, hasMore, loop, shuffle }: SlideContext): SlideStep {
  const index = ids.indexOf(current);
  const ahead = ids.slice(index + 1).find((id) => !failed.has(id));
  if (ahead !== undefined) return { kind: "go", id: ahead, shuffle };
  if (hasMore) return { kind: "wait" };
  const head = loop ? ids.find((id) => id !== current && !failed.has(id)) : undefined;
  return head === undefined ? { kind: "end" } : { kind: "go", id: head, shuffle };
}

function nextShuffle({ ids, current, failed, hasMore, loop, shuffle, random = Math.random }: SlideContext): SlideStep {
  const alive = new Set(ids);
  // 戻ったあとは、表示した順をたどり直す
  for (let i = shuffle.pos + 1; i < shuffle.history.length; i++) {
    const id = shuffle.history[i];
    if (alive.has(id) && !failed.has(id)) return { kind: "go", id, shuffle: { ...shuffle, pos: i } };
  }
  let seen = shuffle.seen;
  const shown = new Set(seen);
  let candidates = ids.filter((id) => id !== current && !shown.has(id) && !failed.has(id));
  if (candidates.length === 0) {
    if (hasMore) return { kind: "wait" };
    if (!loop) return { kind: "end" };
    // 次の周。直前の画像は続けて出さない
    seen = [current];
    candidates = ids.filter((id) => id !== current && !failed.has(id));
    if (candidates.length === 0) return { kind: "end" };
  }
  const id = candidates[Math.min(candidates.length - 1, Math.floor(random() * candidates.length))];
  const history = [...shuffle.history, id].slice(-HISTORY_LIMIT);
  return { kind: "go", id, shuffle: { history, pos: history.length - 1, seen: [...seen, id] } };
}

/** 1 つ前の画像。先頭(履歴の先頭)では null。 */
export function prevSlide({ ids, current, failed, order, shuffle }: SlideContext): { id: string; shuffle: ShuffleState } | null {
  if (order === "shuffle") {
    const alive = new Set(ids);
    for (let i = shuffle.pos - 1; i >= 0; i--) {
      const id = shuffle.history[i];
      if (alive.has(id) && !failed.has(id)) return { id, shuffle: { ...shuffle, pos: i } };
    }
    return null;
  }
  for (let i = ids.indexOf(current) - 1; i >= 0; i--) {
    if (!failed.has(ids[i])) return { id: ids[i], shuffle };
  }
  return null;
}

/** 続きを読み込むべきか(未表示の残りが少ない)。 */
export function needsMore(ids: string[], current: string, order: SlideshowOrder, shuffle: ShuffleState): boolean {
  if (order === "sequential") return ids.length - 1 - ids.indexOf(current) < LOAD_AHEAD;
  const shown = new Set(shuffle.seen);
  return ids.filter((id) => !shown.has(id)).length < LOAD_AHEAD;
}

export type SlideshowKeyAction = "toggle" | "next" | "prev" | "first" | "last" | "favorite" | "favoriteOn" | "favoriteOff";

/** 再生画面のキー操作。削除・詳細は対象外(null)。`Esc` はダイアログが処理する。 */
export function slideshowKeyAction(e: Parameters<typeof viewerKeyAction>[0], isMac = false): SlideshowKeyAction | null {
  if (e.key === " ") return e.isComposing || e.ctrlKey || e.metaKey || e.altKey ? null : "toggle";
  const action = viewerKeyAction(e, isMac);
  return action === "delete" || action === "open" || action === "slideshow" ? null : action;
}
