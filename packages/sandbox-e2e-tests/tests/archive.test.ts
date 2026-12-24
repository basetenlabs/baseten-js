import { SandboxApiError, type SandboxClient, type SandboxInfo } from "@basetenlabs/sandbox";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  E2E_LABELS,
  E2E_REGION,
  e2eEnabled,
  sandboxClient,
  uniqueName,
  waitDeployed,
} from "./harness";

// Bound on archiving or unarchiving finishing. Each took under 10 seconds for
// a small sandbox on Blaxel dev.
const ARCHIVE_WAIT_MS = 180_000;
const ARCHIVE_POLL_MS = 2000;

// Outside /tmp, which an archive does not keep.
const FILE = "/root/e2e-archive.txt";

// A create, an archive, and an unarchive, each waiting for the sandbox.
const TEST_TIMEOUT_MS = 600_000;

describe.runIf(e2eEnabled())("archive", () => {
  it(
    "archives a sandbox and brings it back with its files",
    { timeout: TEST_TIMEOUT_MS },
    async ({ signal }) => {
      const client = sandboxClient();
      const name = uniqueName();
      console.log(`sandbox ${name}`);
      onTestFinished(async () => {
        await client.delete({ name }).catch((err: unknown) => {
          if (!(err instanceof SandboxApiError && err.status === 404)) throw err;
        });
      });

      const sandbox = await client.create({
        name,
        region: E2E_REGION,
        labels: E2E_LABELS,
        callOptions: { signal },
      });
      await waitDeployed(client, name);
      await sandbox.fs.write({ path: FILE, content: "kept" });

      const archiving = await client.archive({ name, callOptions: { signal } });
      expect(archiving.name).toBe(name);
      expect(archiving.status).toBe("ARCHIVING");
      await waitStatus(client, name, "ARCHIVED");

      // Archiving twice is refused while the sandbox is archived.
      const again = await client.archive({ name }).catch((err) => err);
      expect(again).toBeInstanceOf(SandboxApiError);
      expect((again as SandboxApiError).status).toBe(409);

      const unarchiving = await client.unarchive({ name, callOptions: { signal } });
      expect(unarchiving.status).toBe("UNARCHIVING");
      await waitStatus(client, name, "DEPLOYED");
      expect(await sandbox.fs.read({ path: FILE })).toBe("kept");
    },
  );
});

// Polls until the sandbox has the status, within ARCHIVE_WAIT_MS. Reading the
// sandbox is what moves an unarchive along, so this client's key must be able
// to write sandboxes.
async function waitStatus(
  client: SandboxClient,
  name: string,
  status: string,
): Promise<SandboxInfo> {
  const begun = Date.now();
  for (;;) {
    const info = await client.getInfo({ name });
    expect(info.status).not.toBe("FAILED");
    if (info.status === status) {
      console.log(`${status} ${Date.now() - begun}ms after the call`);
      return info;
    }
    if (Date.now() - begun > ARCHIVE_WAIT_MS) {
      throw new Error(`${name}: not ${status} within ${ARCHIVE_WAIT_MS}ms (last ${info.status})`);
    }
    await new Promise((resolve) => setTimeout(resolve, ARCHIVE_POLL_MS));
  }
}
