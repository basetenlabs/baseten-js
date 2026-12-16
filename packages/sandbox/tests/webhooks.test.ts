import { describe, expect, it } from "vitest";
import {
  type ProcessWebhookEvent,
  SANDBOX_WEBHOOK_SIGNATURE_HEADER,
  SandboxWebhookError,
  signProcessWebhookEvent,
  verifyProcessWebhookEvent,
} from "../src/index";

const SECRET = "s".repeat(32);

const now = () => Math.floor(Date.now() / 1000);

// Shaped and serialized as sandbox-api sends it.
function body(fields: Record<string, unknown> = {}): string {
  return JSON.stringify({
    type: "process.exited",
    sandbox: "my-sandbox",
    pid: "42",
    name: "job",
    command: "exit 3",
    exitCode: 3,
    status: "failed",
    startedAt: "2026-12-14T10:00:00.123456789Z",
    completedAt: "2026-12-14T10:00:01Z",
    timestamp: now(),
    ...fields,
  });
}

async function verifySigned(
  raw: string | Uint8Array,
  options: { maxAgeMs?: number } = {},
): Promise<ProcessWebhookEvent> {
  return verifyProcessWebhookEvent({
    body: raw,
    signature: await signProcessWebhookEvent({ body: raw, secret: SECRET }),
    secret: SECRET,
    ...options,
  });
}

describe("process webhooks", () => {
  it("names the header the sandbox sends", () => {
    expect(SANDBOX_WEBHOOK_SIGNATURE_HEADER).toBe("X-BASETEN-SIGNATURE");
  });

  it("signs in the sandbox's format", async () => {
    // HMAC-SHA256 of the raw body, hex, with the v1= prefix, as sandbox-api
    // computes it. Well-known test vector.
    expect(
      await signProcessWebhookEvent({
        body: "The quick brown fox jumps over the lazy dog",
        secret: "key",
      }),
    ).toBe("v1=f7bc83f430538424b13298e6aa6fb143ef4d59a14946175997479dbc2d1a3cd8");
  });

  it("verifies and parses an exit event", async () => {
    const raw = body({ timestamp: 1_800_000_000 });
    const event = await verifySigned(raw, { maxAgeMs: Infinity });
    expect(event).toEqual({
      type: "process.exited",
      sandbox: "my-sandbox",
      pid: "42",
      name: "job",
      command: "exit 3",
      exitCode: 3,
      status: "failed",
      startedAt: "2026-12-14T10:00:00.123456789Z",
      completedAt: "2026-12-14T10:00:01Z",
      timestamp: 1_800_000_000,
    });
    // The event is plain JSON, so it serializes back to what it came from.
    expect(JSON.parse(JSON.stringify(event))).toEqual(JSON.parse(raw));
  });

  it("accepts a byte body and a null completion", async () => {
    const event = await verifySigned(new TextEncoder().encode(body({ completedAt: null })));
    expect(event.type).toBe("process.exited");
    expect(event.completedAt).toBeNull();
  });

  it("accepts any matching signature of several", async () => {
    const raw = body();
    const signature = await signProcessWebhookEvent({ body: raw, secret: SECRET });
    const event = await verifyProcessWebhookEvent({
      body: raw,
      signature: `v1=${"0".repeat(64)}, ${signature}`,
      secret: SECRET,
    });
    expect(event.pid).toBe("42");
  });

  it.each<[string, (raw: string, signature: string) => [string, string | null | undefined]]>([
    ["body", (raw, sig) => [raw.replace('"exitCode":3', '"exitCode":0'), sig]],
    ["signature", (raw, sig) => [raw, sig.slice(0, -1) + (sig.endsWith("0") ? "1" : "0")]],
    ["uppercase signature", (raw, sig) => [raw, `v1=${sig.slice(3).toUpperCase()}`]],
    ["no scheme", (raw, sig) => [raw, sig.slice("v1=".length)]],
    ["missing", (raw) => [raw, undefined]],
    ["null", (raw) => [raw, null]],
    ["empty", (raw) => [raw, ""]],
  ])("rejects a tampered webhook: %s", async (_, tamper) => {
    const raw = body();
    const [tamperedBody, signature] = tamper(
      raw,
      await signProcessWebhookEvent({ body: raw, secret: SECRET }),
    );
    const err = await verifyProcessWebhookEvent({
      body: tamperedBody,
      signature,
      secret: SECRET,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SandboxWebhookError);
    expect((err as Error).message).toMatch(/signature/);
  });

  it("rejects a wrong or empty secret", async () => {
    const raw = body();
    await expect(
      verifyProcessWebhookEvent({
        body: raw,
        signature: await signProcessWebhookEvent({ body: raw, secret: "t".repeat(32) }),
        secret: SECRET,
      }),
    ).rejects.toThrow(/signature/);
    await expect(
      verifyProcessWebhookEvent({
        body: raw,
        signature: await signProcessWebhookEvent({ body: raw, secret: SECRET }),
        secret: "",
      }),
    ).rejects.toThrow(/signature/);
  });

  it.each([-600, 600])("rejects a timestamp %is from now", async (offset) => {
    const raw = body({ timestamp: now() + offset });
    await expect(verifySigned(raw)).rejects.toThrow(/timestamp/);
    // A wider window, or none, accepts it.
    await verifySigned(raw, { maxAgeMs: 15 * 60_000 });
    await verifySigned(raw, { maxAgeMs: Infinity });
  });

  it.each([
    ["not JSON", "not json"],
    ["an array", "[]"],
    ["no timestamp", JSON.stringify({ type: "process.exited" })],
    ["a string timestamp", body({ timestamp: "1800000000" })],
    ["a boolean timestamp", body({ timestamp: true })],
    ["a fractional timestamp", body({ timestamp: 1.5 })],
  ])("rejects a signed body with %s", async (_, raw) => {
    await expect(verifySigned(raw)).rejects.toBeInstanceOf(SandboxWebhookError);
  });

  it.each([NaN, -1, -Infinity])("refuses a maxAgeMs of %s", async (maxAgeMs) => {
    // Even for a valid webhook, so a bad value cannot turn off the age check.
    await expect(verifySigned(body(), { maxAgeMs })).rejects.toBeInstanceOf(RangeError);
  });

  it("checks the age before parsing", async () => {
    // Too old and malformed: the age check answers first, so a replayed body
    // is never parsed.
    const raw = body({ timestamp: now() - 600, exitCode: "x" });
    await expect(verifySigned(raw)).rejects.toThrow(/timestamp/);
  });

  it("parses an event type this SDK does not know", async () => {
    // A newer sandbox may send event types this SDK does not model yet.
    const raw = JSON.stringify({ type: "process.started", pid: 42, timestamp: now() });
    const event = await verifySigned(raw);
    expect(event.type).toBe("process.started");
    expect(JSON.stringify(event)).toBe(raw);
  });

  it.each([
    ["an array", "[]"],
    ["a string exitCode", body({ exitCode: "x" })],
    // Fractional, so not truncated to another exit code.
    ["a fractional exitCode", body({ exitCode: 3.7 })],
    ["a boolean exitCode", body({ exitCode: true })],
    ["an object sandbox", body({ sandbox: { name: "x" } })],
    ["a numeric pid", body({ pid: 42 })],
    // Not a final status, so outside the event type.
    ["a running status", body({ status: "running" })],
    ["an unknown status", body({ status: "paused" })],
    ["a numeric completedAt", body({ completedAt: 1 })],
    ["a missing startedAt", body({ startedAt: undefined })],
    ["a string timestamp", body({ timestamp: "1800000000" })],
    ["only a type", JSON.stringify({ type: "process.exited" })],
    ["no type", JSON.stringify({ timestamp: 1 })],
    ["a numeric type", JSON.stringify({ type: 1, timestamp: 1 })],
  ])("rejects a signed body that is not a valid event: %s", async (_, raw) => {
    await expect(verifySigned(raw, { maxAgeMs: Infinity })).rejects.toBeInstanceOf(
      SandboxWebhookError,
    );
  });
});
