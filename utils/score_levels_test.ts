import { assertEquals } from "$std/assert/mod.ts";
import {
  belowMinScoreReason,
  MIN_SCORE,
  MIN_SCORE_PHRASE,
  SCORE_LEVELS,
  scoreColor,
  scoreLabel,
  scoreLevelName,
} from "./score_levels.ts";
import { MIN_SCORE as REPUTATION_MIN_SCORE } from "./reputation.ts";

// Both edges of every level: the last score below it and the first score in it.
const EDGES: [number, string][] = [
  [0, "Untrusted"],
  [799, "Untrusted"],
  [800, "Questionable"],
  [1199, "Questionable"],
  [1200, "Neutral"],
  [1399, "Neutral"],
  [1400, "Known"],
  [1599, "Known"],
  [1600, "Established"],
  [1799, "Established"],
  [1800, "Reputable"],
  [1999, "Reputable"],
  [2000, "Exemplary"],
  [2199, "Exemplary"],
  [2200, "Distinguished"],
  [2399, "Distinguished"],
  [2400, "Revered"],
  [2599, "Revered"],
  [2600, "Renowned"],
  [2800, "Renowned"],
];

for (const [score, label] of EDGES) {
  Deno.test(`score ${score} is ${label}`, () => {
    assertEquals(scoreLabel(score), label);
    assertEquals(scoreLevelName(score), label.toLowerCase());
    assertEquals(
      scoreColor(score),
      `var(--ethos-level-${label.toLowerCase()})`,
    );
  });
}

Deno.test("score 1517 is Known and 1650 is Established", () => {
  assertEquals(scoreLabel(1517), "Known");
  assertEquals(scoreLabel(1650), "Established");
});

Deno.test("there are ten levels, lowest first", () => {
  assertEquals(SCORE_LEVELS.map((level) => [level.name, level.min]), [
    ["untrusted", 0],
    ["questionable", 800],
    ["neutral", 1200],
    ["known", 1400],
    ["established", 1600],
    ["reputable", 1800],
    ["exemplary", 2000],
    ["distinguished", 2200],
    ["revered", 2400],
    ["renowned", 2600],
  ]);
});

Deno.test("every level has a colour token in the design system", async () => {
  const css = await Deno.readTextFile(
    new URL("../static/ds/tokens/ethos.css", import.meta.url),
  );
  for (const level of SCORE_LEVELS) {
    assertEquals(
      css.includes(`--ethos-level-${level.name}:`),
      true,
      level.name,
    );
  }
});

Deno.test("a score that is not a real score is the lowest level", () => {
  assertEquals(scoreLabel(-5), "Untrusted");
  assertEquals(scoreLabel(NaN), "Untrusted");
});

Deno.test("the minimum to post is 1600, the same one the server enforces", () => {
  assertEquals(MIN_SCORE, 1600);
  assertEquals(REPUTATION_MIN_SCORE, MIN_SCORE);
});

Deno.test("the shared phrase names the minimum and its level", () => {
  assertEquals(
    MIN_SCORE_PHRASE,
    "Ethos score of 1600 or higher (Established and up)",
  );
});

Deno.test("the refusal reason keeps the person's score and the shared phrase", () => {
  assertEquals(
    belowMinScoreReason(1599),
    "Your score is 1599 (Known), 1 point short of the Ethos score of 1600 or higher (Established and up) needed to post here.",
  );
  assertEquals(
    belowMinScoreReason(1517),
    "Your score is 1517 (Known), 83 points short of the Ethos score of 1600 or higher (Established and up) needed to post here.",
  );
  // An Ethos record without a usable score still gets a sentence, not "null".
  assertEquals(
    belowMinScoreReason(null as unknown as number),
    "You need an Ethos score of 1600 or higher (Established and up) to post here.",
  );
});
