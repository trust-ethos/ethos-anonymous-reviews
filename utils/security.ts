import { crypto } from "https://deno.land/std@0.208.0/crypto/mod.ts";

// Session management with cryptographic signatures
const encoder = new TextEncoder();

const SESSION_SECRET_ERROR = "SESSION_SECRET is not set or is too weak";
const MIN_SESSION_SECRET_LENGTH = 32;
// The value this file used to fall back to when SESSION_SECRET was unset.
// It is public, so it is refused as a key rather than used as one.
const PLACEHOLDER_SESSION_SECRET = "your-super-secret-key-change-this";
// The value env.example shipped for SESSION_SECRET. It is public too, and long
// enough to pass the length check, so a copied env.example must not work.
const EXAMPLE_SESSION_SECRET =
  "your_super_secret_session_key_change_this_in_production_use_at_least_32_characters";
// A long secret is still guessable when it is one character repeated.
const MIN_SESSION_SECRET_DISTINCT_CHARACTERS = 8;
// SHA-256 of a SESSION_SECRET that was once printed in this public repository.
// Only the hash is kept, so the value is refused without being published again.
// It is a digest, not a secret; it is written in four pieces because a run of
// 64 hex characters reads as a key to secret scanners.
const LEAKED_SESSION_SECRET_SHA256 = [
  "3db7d3fda86598b0",
  "70b86cd6107ad6e2",
  "587bb9c404c50cbc",
  "e386cbd4d4409dfc",
].join("");

export interface SecureSession {
  user: {
    id: string;
    name: string;
    username: string;
    profileImageUrl?: string;
  };
  expiresAt: number;
  nonce: string; // Prevent replay attacks
  signature: string; // Cryptographic signature
}

function toHex(buffer: ArrayBuffer): string {
  return Array.from(new Uint8Array(buffer))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

// Read SESSION_SECRET when it is needed, not at module load, and fail closed:
// null means there is no key that sessions may be signed or verified with.
async function getSessionSecret(): Promise<string | null> {
  let secret: string | undefined;
  try {
    secret = Deno.env.get("SESSION_SECRET");
  } catch {
    return null; // no permission to read the environment
  }

  if (
    !secret ||
    secret.length < MIN_SESSION_SECRET_LENGTH ||
    secret === PLACEHOLDER_SESSION_SECRET ||
    secret === EXAMPLE_SESSION_SECRET ||
    secret.trim() === "" ||
    new Set(secret).size < MIN_SESSION_SECRET_DISTINCT_CHARACTERS
  ) {
    return null;
  }

  const digest = await crypto.subtle.digest("SHA-256", encoder.encode(secret));
  if (toHex(digest) === LEAKED_SESSION_SECRET_SHA256) {
    return null;
  }

  return secret;
}

function importSessionKey(
  secret: string,
  usage: "sign" | "verify",
): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    encoder.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

// Generate HMAC signature for session data
async function generateSignature(
  data: string,
  secret: string,
): Promise<string> {
  const key = await importSessionKey(secret, "sign");
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(data));
  return toHex(signature);
}

// Verify HMAC signature. crypto.subtle.verify compares in constant time, so
// the response time does not reveal how much of a forged signature matched.
async function verifySignature(
  data: string,
  signature: unknown,
  secret: string,
): Promise<boolean> {
  if (typeof signature !== "string" || !/^[0-9a-f]{64}$/.test(signature)) {
    return false;
  }

  const signatureBytes = new Uint8Array(32);
  for (let i = 0; i < signatureBytes.length; i++) {
    signatureBytes[i] = parseInt(signature.slice(i * 2, i * 2 + 2), 16);
  }

  const key = await importSessionKey(secret, "verify");
  return await crypto.subtle.verify(
    "HMAC",
    key,
    signatureBytes,
    encoder.encode(data),
  );
}

// Create secure session cookie
export async function createSecureSession(
  sessionData: Omit<SecureSession, "nonce" | "signature">,
): Promise<string> {
  const secret = await getSessionSecret();
  if (!secret) {
    throw new Error(SESSION_SECRET_ERROR);
  }

  const nonce = crypto.randomUUID();
  const sessionWithNonce = { ...sessionData, nonce };
  const dataToSign = JSON.stringify(sessionWithNonce);
  const signature = await generateSignature(dataToSign, secret);

  const secureSession: SecureSession = { ...sessionWithNonce, signature };
  // Use TextEncoder to handle Unicode characters safely
  const sessionBytes = encoder.encode(JSON.stringify(secureSession));
  return btoa(String.fromCharCode(...sessionBytes));
}

// Verify and parse secure session
export async function verifySecureSession(
  sessionCookie: string,
): Promise<SecureSession | null> {
  try {
    const secret = await getSessionSecret();
    if (!secret) {
      console.error(`❌ ${SESSION_SECRET_ERROR}; no sign-in can be verified`);
      return null;
    }

    // Decode Unicode-safe base64
    const decodedBytes = atob(sessionCookie);
    const uint8Array = new Uint8Array(decodedBytes.length);
    for (let i = 0; i < decodedBytes.length; i++) {
      uint8Array[i] = decodedBytes.charCodeAt(i);
    }
    const sessionJson = new TextDecoder().decode(uint8Array);
    const session: SecureSession = JSON.parse(sessionJson);

    // Check expiration
    if (Date.now() > session.expiresAt) {
      console.log("❌ Session expired");
      return null;
    }

    // Verify signature
    const { signature, ...sessionData } = session;
    const dataToVerify = JSON.stringify(sessionData);
    const isValid = await verifySignature(dataToVerify, signature, secret);

    if (!isValid) {
      console.log("❌ Invalid session signature");
      return null;
    }

    return session;
  } catch (error) {
    // Never the error itself: JSON.parse quotes the cookie's text in it.
    console.log("❌ Session parsing error:", { code: safeErrorCode(error) });
    return null;
  }
}

// Rate limiting store (in production, use Redis or similar)
const rateLimitStore = new Map<string, { count: number; resetTime: number }>();

export function checkRateLimit(
  identifier: string,
  maxRequests = 5,
  windowMs = 60000,
): boolean {
  const now = Date.now();
  const key = identifier;
  const current = rateLimitStore.get(key);

  if (!current || now > current.resetTime) {
    rateLimitStore.set(key, { count: 1, resetTime: now + windowMs });
    return true;
  }

  if (current.count >= maxRequests) {
    return false;
  }

  current.count++;
  return true;
}

// CSRF token generation and validation
const csrfTokens = new Set<string>();

export function generateCSRFToken(): string {
  const token = crypto.randomUUID();
  csrfTokens.add(token);
  // Clean up old tokens after 1 hour
  setTimeout(() => csrfTokens.delete(token), 3600000);
  return token;
}

export function validateCSRFToken(token: string): boolean {
  return csrfTokens.has(token);
}

// Request origin validation
export function validateOrigin(request: Request): boolean {
  const origin = request.headers.get("origin");
  const referer = request.headers.get("referer");

  // Allow requests from same origin
  const allowedOrigins = [
    "http://localhost:8000",
    "http://localhost:8001",
    "http://localhost:3000", // Next.js dev server
    "https://anon.ethos.network", // Production domain
    "https://ethos-anon-reviews.deno.dev", // Backup deployment domain
  ];

  if (origin && allowedOrigins.includes(origin)) {
    return true;
  }

  if (referer) {
    const refererUrl = new URL(referer);
    const refererOrigin = `${refererUrl.protocol}//${refererUrl.host}`;
    return allowedOrigins.includes(refererOrigin);
  }

  return false;
}

// Nonce tracking to prevent replay attacks
const usedNonces = new Set<string>();

// What crypto.randomUUID() gives, which is what the form sends. Nothing else
// is kept: a nonce of any other shape or length is refused before the store
// is touched, so each stored value is 36 characters.
const UUID_LENGTH = 36;
const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function validateAndConsumeNonce(nonce: unknown): boolean {
  // The length is checked first, so an oversized string is never copied.
  if (typeof nonce !== "string" || nonce.length !== UUID_LENGTH) {
    return false;
  }

  // One letter case, so the same UUID in capitals is still a replay.
  const key = nonce.toLowerCase();
  if (!UUID.test(key)) {
    return false;
  }

  if (usedNonces.has(key)) {
    return false; // Replay attack detected
  }

  usedNonces.add(key);
  // Clean up old nonces after 1 hour
  setTimeout(() => usedNonces.delete(key), 3600000);
  return true;
}

// Content validation
export const MAX_TITLE_CHARS = 200;
export const MAX_DESCRIPTION_CHARS = 2000;
// UTF-8 needs at most 3 bytes per character counted by .length, so these caps
// accept every title and description within the character limits, in any
// script and with emoji. They bound what a review can put onchain; the same
// check runs again in submitReview (utils/blockchain.ts) before anything is
// sent.
export const MAX_TITLE_BYTES = MAX_TITLE_CHARS * 3;
export const MAX_DESCRIPTION_BYTES = MAX_DESCRIPTION_CHARS * 3;

export function utf8ByteLength(text: string): number {
  return encoder.encode(text).length;
}

// Bytes a description takes inside the review's metadata JSON, where quotes,
// backslashes, line breaks and control characters are written as escapes.
export function storedDescriptionBytes(description: string): number {
  return utf8ByteLength(JSON.stringify(description)) - 2;
}

// The first listed field of a parsed request body that is present but is not
// text. Missing fields are left to each route's own required-field check.
export function nonTextField(
  body: Record<string, unknown>,
  fields: string[],
): string | null {
  for (const field of fields) {
    const value = body[field];
    if (value !== undefined && value !== null && typeof value !== "string") {
      return field;
    }
  }
  return null;
}

// An X handle as the profile search returns it: letters, digits and
// underscores, 20 at most. X states 15, but Ethos stores usernames of up to
// 20 and the form sends the stored one, so this is Ethos's own rule
// (isTwitterUsernameValid in trust-ethos/ethos). Nothing else may be used as
// a review or slash target, since the handle is put into URLs, logs and
// Discord messages.
const X_HANDLE = /^[A-Za-z0-9_]{1,20}$/;

export function isXHandle(value: unknown): value is string {
  return typeof value === "string" && X_HANDLE.test(value);
}

export function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function validateReviewContent(
  title: unknown,
  description: unknown,
): { valid: boolean; error?: string } {
  if (typeof title !== "string" || typeof description !== "string") {
    return { valid: false, error: "Title and description must be text" };
  }

  if (!title.isWellFormed() || !description.isWellFormed()) {
    return {
      valid: false,
      error: "Title or description contains invalid characters",
    };
  }

  // Length limits
  if (
    title.length > MAX_TITLE_CHARS ||
    utf8ByteLength(title) > MAX_TITLE_BYTES
  ) {
    return {
      valid: false,
      error: `Title too long (max ${MAX_TITLE_CHARS} characters)`,
    };
  }

  if (
    description.length > MAX_DESCRIPTION_CHARS ||
    storedDescriptionBytes(description) > MAX_DESCRIPTION_BYTES
  ) {
    return {
      valid: false,
      error: `Description too long (max ${MAX_DESCRIPTION_CHARS} characters)`,
    };
  }

  // Basic content filtering (extend as needed)
  const suspiciousPatterns = [
    /<script/i,
    /javascript:/i,
    /on\w+\s*=/i, // Event handlers
    /data:text\/html/i,
  ];

  const content = title + " " + description;
  for (const pattern of suspiciousPatterns) {
    if (pattern.test(content)) {
      return { valid: false, error: "Content contains suspicious patterns" };
    }
  }

  return { valid: true };
}

// What ethers 6 puts in `error.code`, and the names of JavaScript's own
// errors. Nothing else about an unexpected error is safe to log: an ethers
// send error carries the raw signed transaction in its message, its stack
// and its properties, and an RPC error can carry the provider URL.
const KNOWN_ERROR_CODES = new Set([
  "UNKNOWN_ERROR",
  "NOT_IMPLEMENTED",
  "UNSUPPORTED_OPERATION",
  "NETWORK_ERROR",
  "SERVER_ERROR",
  "TIMEOUT",
  "BAD_DATA",
  "CANCELLED",
  "BUFFER_OVERRUN",
  "NUMERIC_FAULT",
  "INVALID_ARGUMENT",
  "MISSING_ARGUMENT",
  "UNEXPECTED_ARGUMENT",
  "VALUE_MISMATCH",
  "CALL_EXCEPTION",
  "INSUFFICIENT_FUNDS",
  "NONCE_EXPIRED",
  "REPLACEMENT_UNDERPRICED",
  "TRANSACTION_REPLACED",
  "UNCONFIGURED_NAME",
  "OFFCHAIN_FAULT",
  "ACTION_REJECTED",
  "TypeError",
  "RangeError",
  "ReferenceError",
  "SyntaxError",
  "URIError",
  "AbortError",
  "TimeoutError",
]);

/**
 * A word for an unexpected error that is safe to log: its ethers code or its
 * JavaScript error name when that is one of the known ones, otherwise
 * "OTHER". Never any of the error's own text.
 */
export function safeErrorCode(error: unknown): string {
  try {
    const { code, name } = (error ?? {}) as { code?: unknown; name?: unknown };
    if (typeof code === "string" && KNOWN_ERROR_CODES.has(code)) return code;
    if (typeof name === "string" && KNOWN_ERROR_CODES.has(name)) return name;
  } catch {
    // An error that cannot even be read.
  }
  return "OTHER";
}
