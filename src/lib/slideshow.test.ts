import { describe, expect, it } from "vitest";

import {
  defaultSlideshow,
  needsMore,
  nextSlide,
  parseSlideshow,
  prevSlide,
  type SlideContext,
  slideshowKeyAction,
  startShuffle,
  syncShuffle,
} from "./slideshow";

const ids = ["a", "b", "c"];

const ctx = (over: Partial<SlideContext> = {}): SlideContext => ({
  ids,
  current: "a",
  failed: new Set(),
  hasMore: false,
  order: "sequential",
  loop: true,
  shuffle: startShuffle(over.current ?? "a"),
  random: () => 0,
  ...over,
});

const idOf = (step: ReturnType<typeof nextSlide>) => (step.kind === "go" ? step.id : step.kind);

describe("表示順", () => {
  it("次へ進み、末尾は繰り返しの設定に従う", () => {
    expect(idOf(nextSlide(ctx()))).toBe("b");
    expect(idOf(nextSlide(ctx({ current: "c" })))).toBe("a");
    expect(idOf(nextSlide(ctx({ current: "c", loop: false })))).toBe("end");
  });
  it("続きがある間は、末尾で戻らず待つ", () => {
    expect(idOf(nextSlide(ctx({ current: "c", hasMore: true })))).toBe("wait");
  });
  it("読み込めない画像は飛ばし、ほかになければ終わる", () => {
    expect(idOf(nextSlide(ctx({ failed: new Set(["b"]) })))).toBe("c");
    expect(idOf(nextSlide(ctx({ failed: new Set(["a", "b", "c"]) })))).toBe("end");
    expect(idOf(nextSlide(ctx({ ids: ["a"] })))).toBe("end");
  });
  it("前へは先頭で止まる", () => {
    expect(prevSlide(ctx({ current: "b" }))?.id).toBe("a");
    expect(prevSlide(ctx())).toBeNull();
  });
});

describe("シャッフル", () => {
  const play = (loop: boolean, steps: number) => {
    let current = "a";
    let shuffle = startShuffle(current);
    const shown = [current];
    for (let i = 0; i < steps; i++) {
      const step = nextSlide(ctx({ order: "shuffle", loop, current, shuffle, random: Math.random }));
      if (step.kind !== "go") return { shown, last: step.kind, current, shuffle };
      expect(step.id).not.toBe(current);
      current = step.id;
      shuffle = syncShuffle(step.shuffle, ids, current);
      shown.push(current);
    }
    return { shown, last: "go", current, shuffle };
  };

  it("1 周で重複せず、繰り返し OFF では終わる", () => {
    const r = play(false, 10);
    expect([...r.shown].sort()).toEqual(ids);
    expect(r.last).toBe("end");
  });
  it("繰り返し ON では続き、同じ画像を連続で出さない", () => {
    expect(play(true, 30).shown).toHaveLength(31);
  });
  it("履歴で戻り、同じ順をたどり直せる", () => {
    const r = play(false, 2);
    const back = prevSlide(ctx({ order: "shuffle", current: r.current, shuffle: r.shuffle }));
    expect(back?.id).toBe(r.shown[1]);
    const again = nextSlide(ctx({ order: "shuffle", current: r.shown[1], shuffle: back!.shuffle }));
    expect(idOf(again)).toBe(r.shown[2]);
  });
  it("増えた画像は候補に入り、消えた画像は履歴から除く", () => {
    const state = { history: ["a", "b", "c"], pos: 2, seen: ["a", "b", "c"] };
    const step = nextSlide(ctx({ ids: [...ids, "d"], order: "shuffle", current: "c", shuffle: state }));
    expect(idOf(step)).toBe("d");
    expect(syncShuffle(state, ["a", "c"], "c")).toEqual({ history: ["a", "c"], pos: 1, seen: ["a", "c"] });
  });
  it("候補がなく続きがあれば待つ", () => {
    const state = { history: ["a", "b", "c"], pos: 2, seen: ["a", "b", "c"] };
    expect(idOf(nextSlide(ctx({ order: "shuffle", current: "c", shuffle: state, hasMore: true })))).toBe("wait");
  });
});

describe("needsMore", () => {
  const many = Array.from({ length: 20 }, (_, i) => String(i));
  it("残りが少ないときだけ true", () => {
    expect(needsMore(many, "0", "sequential", startShuffle("0"))).toBe(false);
    expect(needsMore(many, "18", "sequential", startShuffle("18"))).toBe(true);
    expect(needsMore(many, "18", "shuffle", startShuffle("18"))).toBe(false);
    expect(needsMore(many, "0", "shuffle", { history: ["0"], pos: 0, seen: many.slice(0, 17) })).toBe(true);
  });
});

describe("parseSlideshow", () => {
  it("初期値と、壊れた値の補正", () => {
    expect(parseSlideshow(undefined)).toEqual(defaultSlideshow);
    expect(parseSlideshow({ intervalSec: 7, order: "x", loop: "no" })).toEqual(defaultSlideshow);
    expect(parseSlideshow({ intervalSec: 30, order: "shuffle", loop: false })).toEqual({
      intervalSec: 30,
      order: "shuffle",
      loop: false,
    });
  });
});

describe("slideshowKeyAction", () => {
  it("Space は一時停止 / 再生。矢印とお気に入りは使える", () => {
    expect(slideshowKeyAction({ key: " " })).toBe("toggle");
    expect(slideshowKeyAction({ key: " ", isComposing: true })).toBeNull();
    expect(slideshowKeyAction({ key: "ArrowRight" })).toBe("next");
    expect(slideshowKeyAction({ key: "g", ctrlKey: true }, false)).toBe("favoriteOn");
  });
  it("削除・詳細・開始は使えない。Esc はダイアログに任せる", () => {
    expect(slideshowKeyAction({ key: "Delete" })).toBeNull();
    expect(slideshowKeyAction({ key: "Backspace", ctrlKey: true }, false)).toBeNull();
    expect(slideshowKeyAction({ key: "Enter" })).toBeNull();
    expect(slideshowKeyAction({ key: "s" })).toBeNull();
    expect(slideshowKeyAction({ key: "Escape" })).toBeNull();
  });
});
