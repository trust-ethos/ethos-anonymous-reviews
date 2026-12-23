// Server-side reputation gate for review and slash submissions.
// The 1600 threshold itself lives in score_levels.ts, which the browser reads
// too; server code keeps importing it from here.

import { MIN_SCORE } from "./score_levels.ts";

export { MIN_SCORE };
export const EXEMPLARY_SCORE = 2000;

const ETHOS_USERS_BY_X_URL = "https://api.ethos.network/api/v2/users/by/x";
const REQUEST_TIMEOUT_MS = 5000;

export type ReputationLevel = "reputable" | "exemplary";

export type ReviewerReputation =
  | {
    ok: true;
    score: number;
    level: ReputationLevel;
    userId: number; // the reviewer's Ethos user id
    profileId: number | null;
    xAccountIds: string[];
  }
  | { ok: false; reason: string };

export function levelForScore(score: number): ReputationLevel | null {
  if (score >= EXEMPLARY_SCORE) return "exemplary";
  if (score >= MIN_SCORE) return "reputable";
  return null;
}

// Looks up the reviewer's Ethos score by X user id (never by username, so a
// rename cannot point at another profile) and fails closed on any problem.
export async function getReviewerReputation(
  xUserId: string,
): Promise<ReviewerReputation> {
  if (!xUserId) {
    return { ok: false, reason: "Missing reviewer id" };
  }

  let response: Response;
  try {
    response = await fetch(ETHOS_USERS_BY_X_URL, {
      method: "POST",
      headers: {
        "accept": "application/json",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ accountIdsOrUsernames: [xUserId] }),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { ok: false, reason: `Reputation lookup failed: ${message}` };
  }

  if (!response.ok) {
    return {
      ok: false,
      reason: `Reputation lookup returned HTTP ${response.status}`,
    };
  }

  let data: unknown;
  try {
    data = await response.json();
  } catch {
    return { ok: false, reason: "Reputation lookup returned invalid JSON" };
  }

  if (!Array.isArray(data) || data.length === 0) {
    return { ok: false, reason: "No Ethos profile found" };
  }

  const score = (data[0] as { score?: unknown })?.score;
  if (typeof score !== "number" || !Number.isFinite(score)) {
    return { ok: false, reason: "Ethos profile has no score" };
  }

  const level = levelForScore(score);
  if (!level) {
    return { ok: false, reason: `Score is below ${MIN_SCORE}` };
  }

  // Without the reviewer's own Ethos user id there is nothing to compare a
  // review target against, so the reviewer is refused.
  const userId = toEthosId((data[0] as { id?: unknown })?.id);
  if (userId === null) {
    return { ok: false, reason: "Ethos record has no user id" };
  }

  return {
    ok: true,
    score,
    level,
    userId,
    profileId: toProfileId((data[0] as { profileId?: unknown })?.profileId),
    xAccountIds: linkedXAccountIds(
      (data[0] as { userkeys?: unknown })?.userkeys,
    ),
  };
}

const X_USERKEY_PREFIX = "service:x.com:";

// An id from an Ethos API user record, or null when the record has none.
export function toEthosId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

// An Ethos profile id from an Ethos API user record, or null when the record
// has none (an X account that has not joined Ethos).
export const toProfileId = toEthosId;

// The X account ids listed in an Ethos API user record's userkeys.
export function linkedXAccountIds(userkeys: unknown): string[] {
  if (!Array.isArray(userkeys)) return [];
  return userkeys
    .filter((key): key is string =>
      typeof key === "string" && key.startsWith(X_USERKEY_PREFIX)
    )
    .map((key) => key.slice(X_USERKEY_PREFIX.length));
}

export interface ReviewParty {
  xAccountId: string; // the signed-in reviewer's X id, or the target's
  userId: number | null; // Ethos user id, from the server's own lookup
  profileId: number | null; // from the server's own Ethos API lookup
  xAccountIds: string[]; // every X id on the same Ethos record
}

export const SELF_REVIEW_ERROR = "You cannot leave a review for yourself.";

// An X id as text, so 123 and "123" are the same account. Anything that is
// not an id becomes "", which never matches.
function xIdText(id: unknown): string {
  return typeof id === "string" || typeof id === "number" ? String(id) : "";
}

// True when the target is the reviewer: the same X account, any X account
// linked to the same Ethos record, the same Ethos user or the same Ethos
// profile. A missing id on either side is never a match, so two people
// without a profile are different people unless another id says otherwise.
export function isSelfReview(
  reviewer: ReviewParty,
  target: ReviewParty,
): boolean {
  const reviewerIds = new Set(
    [reviewer.xAccountId, ...reviewer.xAccountIds].map(xIdText),
  );
  const targetIds = [target.xAccountId, ...target.xAccountIds].map(xIdText);
  if (targetIds.some((id) => id !== "" && reviewerIds.has(id))) {
    return true;
  }
  if (reviewer.userId !== null && reviewer.userId === target.userId) {
    return true;
  }
  return reviewer.profileId !== null && reviewer.profileId === target.profileId;
}
