import { randomBytes } from "node:crypto";
import {
  SandboxApiError,
  SandboxWebhookError,
  verifyProcessWebhookEvent,
} from "@basetenlabs/sandbox";
import { describe, expect, inject, it, onTestFinished } from "vitest";
import {
  E2E_LABELS,
  E2E_REGION,
  e2eEnabled,
  newSandboxClient,
  sandboxClient,
  uniqueName,
  waitDeployed,
} from "./harness";

// Stores the last POST's body and signature header under the directory it is
// formatted with, the body last and renamed into place, so a reader that sees
// the body also sees its signature.
const WEBHOOK_RECEIVER = `import http.server, os
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        with open("{directory}/signature", "w") as f:
            f.write(self.headers.get("X-BASETEN-SIGNATURE", ""))
        with open("{directory}/body.tmp", "wb") as f:
            f.write(body)
        os.rename("{directory}/body.tmp", "{directory}/body")
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()
http.server.ThreadingHTTPServer(("0.0.0.0", {port}), Handler).serve_forever()
`;

const WEBHOOK_PORT = 8125;

// Bound on the wait for the webhook to arrive, which has taken a few seconds,
// keeping a stall well inside the test timeout.
const WEBHOOK_DELIVERY_WAIT_MS = 30_000;

describe.runIf(e2eEnabled())("process exit webhooks", () => {
  // A process in one sandbox posts its exit webhook to a receiver in another,
  // through a public preview, so the webhook takes the real network path.
  // Vitest aborts the signal when the test times out, so a create still in
  // flight then cannot finish after the cleanup has run.
  it("delivers a signed exit webhook between sandboxes", async ({ signal }) => {
    const client = sandboxClient();
    const receiver = await client.get({ name: inject("sandboxName") });
    const directory = `/tmp/e2e-webhook/${uniqueName()}`;
    const serverName = uniqueName();
    const previewName = uniqueName();
    const processName = uniqueName();
    const senderName = uniqueName();
    const secret = randomBytes(32).toString("hex");
    console.log(`webhook sender sandbox ${senderName}`);
    let senderLive = false;
    // Runs even when the test times out, and its failure is reported
    // alongside the test's. Deleting uses a client of its own, since the
    // shared one may be mid-request when the test is aborted.
    onTestFinished(async () => {
      await receiver.previews.delete({ name: previewName }).catch(() => {});
      await receiver.process.kill({ identifier: serverName }).catch(() => {});
      if (senderLive) {
        await newSandboxClient()
          .delete({ name: senderName })
          .catch((err: unknown) => {
            if (!(err instanceof SandboxApiError && err.status === 404)) throw err;
          });
      }
    });

    await receiver.fs.mkdir({ path: directory });
    await receiver.fs.write({
      path: `${directory}/server.py`,
      content: WEBHOOK_RECEIVER.replaceAll("{port}", String(WEBHOOK_PORT)).replaceAll(
        "{directory}",
        directory,
      ),
    });
    await receiver.process.exec({
      command: "python3 server.py",
      workingDir: directory,
      name: serverName,
      waitForPorts: [WEBHOOK_PORT],
      callOptions: { signal },
    });
    const { url } = await receiver.previews.create({
      port: WEBHOOK_PORT,
      name: previewName,
      public: true,
      callOptions: { signal },
    });

    senderLive = true;
    const sender = await client.create({
      name: senderName,
      region: E2E_REGION,
      labels: E2E_LABELS,
      callOptions: { signal },
    });
    await waitDeployed(client, senderName);
    const exited = await sender.process.exec({
      command: "exit 3",
      name: processName,
      callbackUrl: url,
      callbackSecret: secret,
      waitForCompletion: true,
      callOptions: { signal },
    });
    expect(exited.exitCode).toBe(3);

    // The sandbox sends the webhook once the process ends, and the preview
    // may take a moment to start serving, which the sandbox retries through.
    const deadline = Date.now() + WEBHOOK_DELIVERY_WAIT_MS;
    let body: Uint8Array;
    for (;;) {
      try {
        body = await receiver.fs.readBytes({ path: `${directory}/body`, callOptions: { signal } });
        break;
      } catch (err) {
        if (!(err instanceof SandboxApiError && err.status === 404)) throw err;
      }
      if (Date.now() > deadline) {
        throw new Error(
          `webhook not delivered to ${url} within ${WEBHOOK_DELIVERY_WAIT_MS}ms of the process exiting`,
        );
      }
      await new Promise((resolve) => setTimeout(resolve, 1000));
    }
    const signature = await receiver.fs.read({
      path: `${directory}/signature`,
      callOptions: { signal },
    });
    expect(signature, "webhook has no X-BASETEN-SIGNATURE header").not.toBe("");

    const event = await verifyProcessWebhookEvent({ body, signature, secret });
    expect(event).toMatchObject({
      type: "process.exited",
      name: processName,
      exitCode: 3,
      status: "failed",
    });
    expect(event).toEqual(JSON.parse(new TextDecoder().decode(body)));
    await expect(
      verifyProcessWebhookEvent({ body, signature, secret: "x".repeat(64) }),
    ).rejects.toBeInstanceOf(SandboxWebhookError);
  });
});
