import type { ProcessExitedEvent, ProcessWebhookEvent } from "@basetenlabs/client/sandboxapi";
import { SandboxWebhookError } from "./errors";

/**
 * Header holding a sandbox webhook's signature, as Baseten async inference
 * webhooks do.
 */
export const SANDBOX_WEBHOOK_SIGNATURE_HEADER = "X-BASETEN-SIGNATURE";

const SIGNATURE_SCHEME = "v1=";

const DEFAULT_MAX_AGE_MS = 5 * 60_000;

/** Request for {@link verifyProcessWebhookEvent}. */
export interface VerifyProcessWebhookEventRequest {
  /**
   * Raw request body, exactly as received and before any JSON parsing, since
   * the signature covers its bytes. A string is taken as UTF-8.
   */
  body: string | Uint8Array;

  /**
   * Value of the {@link SANDBOX_WEBHOOK_SIGNATURE_HEADER} header, `null` or
   * `undefined` when the request has none. Several comma separated `v1=`
   * signatures are accepted if any one matches.
   */
  signature: string | null | undefined;

  /** The `callbackSecret` the process was started with. */
  secret: string;

  /**
   * Reject a webhook whose timestamp is further than this many milliseconds
   * from now, in either direction, so a captured request cannot be replayed
   * later. `Infinity` skips the check. Defaults to 5 minutes. Any other
   * value that is not a non-negative number, such as `NaN`, throws a
   * `RangeError`.
   */
  maxAgeMs?: number;
}

/** Request for {@link signProcessWebhookEvent}. */
export interface SignProcessWebhookEventRequest {
  /** Body to sign. A string is taken as UTF-8. */
  body: string | Uint8Array;

  /** Key to sign with, as a process's `callbackSecret`. */
  secret: string;
}

/**
 * Checks a sandbox process webhook's signature and age, then parses it.
 *
 * The result is the generated event union, narrowed on `type`, such as a
 * `ProcessExitedEvent` for `process.exited`. Being plain JSON, it serializes
 * back with `JSON.stringify`.
 *
 * An event type this version of the SDK does not know yet, added to the API
 * later, is returned as received, without field checks: give a `switch` on
 * `type` a `default` branch for it.
 *
 * Throws {@link SandboxWebhookError} when the signature is missing or does not
 * match, the webhook is too old, or the body is not a JSON object with a string
 * `type`, or not a valid event of a type this SDK knows. Answer the request
 * with an error status then, and do not act on it.
 */
export async function verifyProcessWebhookEvent(
  request: VerifyProcessWebhookEventRequest,
): Promise<ProcessWebhookEvent> {
  // Checked first, so a bad value can never turn off replay protection.
  const maxAgeMs = request.maxAgeMs ?? DEFAULT_MAX_AGE_MS;
  if (!(maxAgeMs >= 0)) {
    throw new RangeError(
      `maxAgeMs must be a non-negative number or Infinity, got ${String(maxAgeMs)}`,
    );
  }
  const raw = toBytes(request.body);
  if (!(await signatureMatches(raw, request.signature, request.secret))) {
    throw new SandboxWebhookError("webhook signature does not match");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(raw));
  } catch (err) {
    throw new SandboxWebhookError(`webhook body is not JSON: ${String(err)}`, { cause: err });
  }
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    throw new SandboxWebhookError("webhook body is not a JSON object");
  }
  const fields = payload as Record<string, unknown>;
  // Only the signed timestamp is read first, so an old or replayed webhook is
  // rejected before it is parsed.
  checkAge(fields, maxAgeMs);
  const kind = fields.type;
  if (typeof kind !== "string") throw new SandboxWebhookError("webhook has no event type");
  // Event types added after this SDK was released still parse, as in the Go
  // and Python SDKs: there are no field checks for them, so they are
  // returned as received.
  if (!Object.hasOwn(EVENT_CHECKS, kind)) return fields as unknown as ProcessWebhookEvent;
  const problem = EVENT_CHECKS[kind as ProcessWebhookEvent["type"]](fields);
  if (problem !== undefined) {
    throw new SandboxWebhookError(`webhook is not a valid ${kind} event: ${problem}`);
  }
  return fields as unknown as ProcessWebhookEvent;
}

/**
 * Returns the signature header value a sandbox sends for a body. For tests of
 * a webhook receiver.
 */
export async function signProcessWebhookEvent(
  request: SignProcessWebhookEventRequest,
): Promise<string> {
  const key = await hmacKey(request.secret, "sign");
  const mac = await crypto.subtle.sign("HMAC", key, toBytes(request.body));
  return SIGNATURE_SCHEME + toHex(new Uint8Array(mac));
}

// Field checks for each event type, keyed so that a type added to the
// generated union does not compile until it has its own, and each typed by
// the generated event so that a field added to the spec does not compile
// until it is checked. Each returns what is wrong, or undefined when the event
// is valid.
const EVENT_CHECKS: {
  [K in ProcessWebhookEvent["type"]]: (event: Record<string, unknown>) => string | undefined;
} = {
  "process.exited": (event) =>
    firstProblem<ProcessExitedEvent>(event, {
      type: (value) => value === "process.exited",
      sandbox: optional(isString),
      pid: isString,
      name: isString,
      command: isString,
      exitCode: Number.isInteger,
      status: (value) => typeof value === "string" && Object.hasOwn(EXIT_STATUSES, value),
      startedAt: isString,
      completedAt: (value) => value === null || isString(value),
      timestamp: Number.isInteger,
    }),
};

// The final statuses the generated event type allows, keyed so that a status
// added to the spec does not compile until it is listed here.
const EXIT_STATUSES: Record<ProcessExitedEvent["status"], true> = {
  completed: true,
  failed: true,
  killed: true,
  stopped: true,
};

function firstProblem<Event>(
  event: Record<string, unknown>,
  checks: { [K in keyof Event]-?: (value: unknown) => boolean },
): string | undefined {
  for (const [field, check] of Object.entries<(value: unknown) => boolean>(checks)) {
    if (!check(event[field])) return `${field} is ${JSON.stringify(event[field]) ?? "missing"}`;
  }
  return undefined;
}

function isString(value: unknown): boolean {
  return typeof value === "string";
}

function optional(check: (value: unknown) => boolean): (value: unknown) => boolean {
  return (value) => value === undefined || check(value);
}

function checkAge(fields: Record<string, unknown>, maxAgeMs: number): void {
  if (maxAgeMs === Infinity) return;
  const timestamp = fields.timestamp;
  if (typeof timestamp !== "number" || !Number.isInteger(timestamp)) {
    throw new SandboxWebhookError("webhook has no integer timestamp");
  }
  const ageMs = Math.abs(Date.now() - timestamp * 1000);
  if (ageMs > maxAgeMs) {
    throw new SandboxWebhookError(
      `webhook timestamp is ${Math.round(ageMs / 1000)}s from now, over the ` +
        `${Math.round(maxAgeMs / 1000)}s allowed`,
    );
  }
}

async function signatureMatches(
  body: Uint8Array<ArrayBuffer>,
  signature: string | null | undefined,
  secret: string,
): Promise<boolean> {
  if (!signature || !secret) return false;
  const key = await hmacKey(secret, "verify");
  let matched = false;
  for (const part of signature.split(",")) {
    const candidate = part.trim();
    if (!candidate.startsWith(SIGNATURE_SCHEME)) continue;
    const mac = fromHex(candidate.slice(SIGNATURE_SCHEME.length));
    if (mac === undefined) continue;
    // Every candidate is checked, and verify compares in constant time, so
    // timing reveals neither which one matched nor how much of it.
    if (await crypto.subtle.verify("HMAC", key, mac, body)) matched = true;
  }
  return matched;
}

function hmacKey(secret: string, usage: "sign" | "verify"): Promise<CryptoKey> {
  return crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    [usage],
  );
}

function toBytes(body: string | Uint8Array): Uint8Array<ArrayBuffer> {
  if (typeof body === "string") return new TextEncoder().encode(body);
  // Web Crypto takes no view of a SharedArrayBuffer, so only that is copied.
  return body.buffer instanceof ArrayBuffer
    ? (body as Uint8Array<ArrayBuffer>)
    : new Uint8Array(body);
}

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function fromHex(hex: string): Uint8Array<ArrayBuffer> | undefined {
  if (hex.length === 0 || hex.length % 2 !== 0 || !/^[0-9a-f]+$/.test(hex)) return undefined;
  const bytes = new Uint8Array(hex.length / 2);
  for (let i = 0; i < bytes.length; i++) bytes[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  return bytes;
}
