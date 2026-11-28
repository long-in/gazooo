/** ギャラリーの未分類をプロジェクトに整理するときの、振り分け先(docs/53 §15.3)。DOM に依存しない。 */

import type { Face, FaceGroup, FaceGroupPlan } from "@/lib/tauri/faces";
import type { Language } from "@/lib/tauri/settings";

import { groupLabel, imageCount, maxGroupNumber } from "./review";

/** この枚数以上のグループは、初期値で新しいプロジェクトにする。 */
export const DEFAULT_MIN_IMAGES = 5;

/** ユーザーが指定した振り分け先。指定がないグループは、枚数で初期値が決まる。 */
export type TargetChoice =
  /** `name` が無ければ、自動で付ける。 */
  { kind: "new"; name?: string } | { kind: "existing"; projectId: string } | { kind: "none" };

export type EffectiveTarget =
  | { kind: "new"; name: string }
  | { kind: "existing"; projectId: string }
  | { kind: "none" };

export interface AssignContext {
  groups: FaceGroup[];
  faces: Face[];
  choices: Record<number, TargetChoice>;
  minImages: number;
  projects: { id: string; name: string }[];
  language: Language;
}

/**
 * 各グループの振り分け先を決める。自動の名前は、`人物01` からの連番で、
 * 既存のプロジェクトとも、ほかの指定とも重ならない番号を使う。名前を付けたグループは、その名前を使う。
 */
export function effectiveTargets(context: AssignContext): Map<number, EffectiveTarget> {
  const { groups, faces, choices, minImages, projects, language } = context;
  const projectIds = new Set(projects.map((p) => p.id));
  const choiceOf = (group: FaceGroup): TargetChoice => {
    const choice = choices[group.number];
    // 選んだプロジェクトが削除されていたら、初期値に戻す
    if (choice && !(choice.kind === "existing" && !projectIds.has(choice.projectId))) return choice;
    return imageCount(group.faceIds, faces) >= minImages ? { kind: "new" } : { kind: "none" };
  };

  const taken = new Set(projects.map((p) => p.name));
  for (const group of groups) {
    const choice = choiceOf(group);
    if (choice.kind !== "new") continue;
    const fixed = choice.name ?? group.name;
    if (fixed) taken.add(fixed.trim());
  }

  const maxNumber = maxGroupNumber(groups);
  let next = 1;
  const automatic = () => {
    for (;;) {
      const name = groupLabel({ name: null, number: next++ }, language, maxNumber);
      if (!taken.has(name)) return name;
    }
  };

  const result = new Map<number, EffectiveTarget>();
  for (const group of [...groups].sort((a, b) => a.number - b.number)) {
    const choice = choiceOf(group);
    result.set(
      group.number,
      choice.kind === "new" ? { kind: "new", name: choice.name ?? group.name ?? automatic() } : choice,
    );
  }
  return result;
}

export function toPlan(targets: Map<number, EffectiveTarget>): FaceGroupPlan[] {
  return [...targets].map(([number, target]) => ({ number, target }));
}

/** 振り分け先を指定したグループがあるか(分け直しで消えるため、確認する)。 */
export const hasChoices = (choices: Record<number, TargetChoice>) => Object.keys(choices).length > 0;
