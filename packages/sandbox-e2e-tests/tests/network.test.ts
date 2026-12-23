import { randomBytes } from "node:crypto";
import { SandboxApiError } from "@basetenlabs/sandbox";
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

// Writes the X-E2E-Injected header of the last GET under the directory it is
// formatted with, renamed into place so a reader never sees a partial write.
const HEADER_RECORDER = `import http.server, os
class Handler(http.server.BaseHTTPRequestHandler):
    def do_GET(self):
        with open("{directory}/header.tmp", "w") as f:
            f.write(self.headers.get("X-E2E-Injected", ""))
        os.rename("{directory}/header.tmp", "{directory}/header")
        self.send_response(200)
        self.send_header("Content-Length", "0")
        self.end_headers()
http.server.ThreadingHTTPServer(("0.0.0.0", {port}), Handler).serve_forever()
`;

// GETs the URL it is given through the sandbox's proxy, retrying while a new
// preview starts serving, and prints the final status.
const PROXY_FETCH = `import sys, time, urllib.error, urllib.request
for attempt in range(20):
    try:
        print(urllib.request.urlopen(sys.argv[1], timeout=10).status)
        break
    except (urllib.error.URLError, OSError) as error:
        print(error, file=sys.stderr)
        time.sleep(1)
`;

const RECEIVER_PORT = 8126;

describe.runIf(e2eEnabled())("sandbox network", () => {
  // A sandbox whose firewall sends all egress through the proxy calls a server
  // in another sandbox, through a public preview, and the proxy injects a
  // secret header the calling sandbox never holds. Vitest aborts the signal
  // when the test times out, so a create still in flight then cannot finish
  // after the cleanup has run.
  it("injects a secret header through the proxy", async ({ signal }) => {
    const client = sandboxClient();
    const receiver = await client.get({ name: inject("sandboxName") });
    const directory = `/tmp/e2e-proxy/${uniqueName()}`;
    const serverName = uniqueName();
    const previewName = uniqueName();
    const senderName = uniqueName();
    const secret = randomBytes(16).toString("hex");
    console.log(`proxied sender sandbox ${senderName}`);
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
      content: HEADER_RECORDER.replaceAll("{port}", String(RECEIVER_PORT)).replaceAll(
        "{directory}",
        directory,
      ),
    });
    await receiver.process.exec({
      command: "python3 server.py",
      workingDir: directory,
      name: serverName,
      waitForPorts: [RECEIVER_PORT],
      callOptions: { signal },
    });
    const { url } = await receiver.previews.create({
      port: RECEIVER_PORT,
      name: previewName,
      public: true,
      callOptions: { signal },
    });
    const host = new URL(url).hostname;
    const headers = { "X-E2E-Injected": "{{SECRET:e2e}}" };

    senderLive = true;
    const sender = await client.create({
      name: senderName,
      region: E2E_REGION,
      labels: E2E_LABELS,
      network: {
        firewall: { rulesets: ["proxy"] },
        proxy: {
          allowedDomains: [host],
          routing: [{ destinations: [host], headers, secrets: { e2e: secret } }],
        },
      },
      callOptions: { signal },
    });
    const info = await waitDeployed(client, senderName);
    const routing = info.network?.proxy?.routing;
    expect(routing).toHaveLength(1);
    expect(routing![0]!.headers).toEqual(headers);
    expect(JSON.stringify(info)).not.toContain(secret);

    const fetched = await sender.process.exec({
      command: `python3 -c '${PROXY_FETCH}' ${url}`,
      waitForCompletion: true,
      callOptions: { signal },
    });
    expect(fetched.stdout.trim(), fetched.stderr).toBe("200");
    const header = await receiver.fs.read({
      path: `${directory}/header`,
      callOptions: { signal },
    });
    expect(header).toBe(secret);
  });
});
