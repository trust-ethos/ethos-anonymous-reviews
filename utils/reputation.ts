// Server-side reputation gate for review and slash submissions.
// The only place the 1600 threshold should live on the server.

export const MIN_SCORE = 1600;
export const EXEMPLARY_SCORE = 2000;

const ETHOS_USERS_BY_X_URL = "https://api.ethos.network/api/v2/users/by/x";
const REQUEST_TIMEOUT_MS = 5000;

export type ReputationLevel = "reputable" | "exemplary";

export type ReviewerReputation =
  | {
    ok: true;
    score: number;
    level: ReputationLevel;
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

  return {
    ok: true,
    score,
    level,
    profileId: toProfileId((data[0] as { profileId?: unknown })?.profileId),
    xAccountIds: linkedXAccountIds(
      (data[0] as { userkeys?: unknown })?.userkeys,
    ),
  };
}

const X_USERKEY_PREFIX = "service:x.com:";

// An Ethos profile id from an Ethos API user record, or null when the record
// has none (an X account that has not joined Ethos).
export function toProfileId(value: unknown): number | null {
  return typeof value === "number" && Number.isInteger(value) && value > 0
    ? value
    : null;
}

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
  profileId: number | null; // from the server's own Ethos API lookup
  xAccountIds: string[]; // other X ids on the same Ethos record
}

export const SELF_REVIEW_ERROR = "You cannot leave a review for yourself.";

// True when the target is the reviewer's own X account or sits on the
// reviewer's own Ethos profile. Two records without a profile are different
// people unless their X ids say otherwise.
export function isSelfReview(
  reviewer: ReviewParty,
  target: ReviewParty,
): boolean {
  const reviewerIds = new Set([reviewer.xAccountId, ...reviewer.xAccountIds]);
  const targetIds = [target.xAccountId, ...target.xAccountIds];
  if (targetIds.some((id) => id !== "" && reviewerIds.has(id))) {
    return true;
  }
  return reviewer.profileId !== null && reviewer.profileId === target.profileId;
}
