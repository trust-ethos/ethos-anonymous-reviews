// Ethos's ten score levels, and who can post here, in words. Pure and
// browser-safe: islands import it, so nothing in it may touch Deno or the
// network. The source of truth for the ranges is trust-ethos/ethos
// packages/score/src/score.constant.ts.

// The lowest score that can post an anonymous review or slash request.
export const MIN_SCORE = 1600;

// Lowest level first; each level runs from its `min` to the next level's.
export const SCORE_LEVELS = [
  { name: "untrusted", min: 0 },
  { name: "questionable", min: 800 },
  { name: "neutral", min: 1200 },
  { name: "known", min: 1400 },
  { name: "established", min: 1600 },
  { name: "reputable", min: 1800 },
  { name: "exemplary", min: 2000 },
  { name: "distinguished", min: 2200 },
  { name: "revered", min: 2400 },
  { name: "renowned", min: 2600 },
] as const;

export type ScoreLevelName = typeof SCORE_LEVELS[number]["name"];

// The level a score falls in. Anything that is not a number counts as the
// lowest level.
export function scoreLevelName(score: number): ScoreLevelName {
  let name: ScoreLevelName = SCORE_LEVELS[0].name;
  for (const level of SCORE_LEVELS) {
    if (score >= level.min) name = level.name;
  }
  return name;
}

// The level's name as people read it: "Established".
export function scoreLabel(score: number): string {
  const name = scoreLevelName(score);
  return name.charAt(0).toUpperCase() + name.slice(1);
}

// The level's colour, as a design system token (static/ds/tokens/ethos.css).
export function scoreColor(score: number): string {
  return `var(--ethos-level-${scoreLevelName(score)})`;
}

// Who can post, said the same way everywhere:
// "Ethos score of 1600 or higher (Established and up)".
export const MIN_SCORE_PHRASE = `Ethos score of ${MIN_SCORE} or higher (${
  scoreLabel(MIN_SCORE)
} and up)`;

// Why a signed-in person below the minimum cannot post. It leads with their
// own score, because it is shown right under a button that states the rule.
export function belowMinScoreReason(score: number): string {
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return `You need an ${MIN_SCORE_PHRASE} to post here.`;
  }
  const short = MIN_SCORE - score;
  return `Your score is ${score} (${scoreLabel(score)}), ${short} ${
    short === 1 ? "point" : "points"
  } short of the ${MIN_SCORE_PHRASE} needed to post here.`;
}
