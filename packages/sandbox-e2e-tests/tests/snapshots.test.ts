import { type Sandbox, SandboxApiError, type SnapshotInfo } from "@basetenlabs/sandbox";
import { describe, expect, it, onTestFinished } from "vitest";
import {
  E2E_LABELS,
  E2E_REGION,
  e2eEnabled,
  sandboxClient,
  uniqueName,
  waitDeployed,
} from "./harness";

// Bound on a snapshot becoming ready, and on a restored sandbox serving the
// snapshot's files. Neither has run on staging yet; Blaxel's native snapshots,
// which these wrap, take a few seconds for a small sandbox.
const SNAPSHOT_WAIT_MS = 120_000;
const SNAPSHOT_POLL_MS = 1000;

const FILE = "/tmp/e2e-snapshot.txt";

// The source, two forks, and a restore, each waiting for a deploy.
const TEST_TIMEOUT_MS = 600_000;

describe.runIf(e2eEnabled())("snapshots and forks", () => {
  // Uses its own sandbox, since a restore replaces the sandbox's state.
  // Vitest aborts the signal when the test times out, so a create still in
  // flight then cannot finish after the cleanup has run.
  it(
    "snapshots a sandbox, forks it live and from the snapshot, and restores it",
    { timeout: TEST_TIMEOUT_MS },
    async ({ signal }) => {
      const client = sandboxClient();
      const started = Date.now();
      const sourceName = uniqueName();
      const liveForkName = uniqueName();
      const snapshotForkName = uniqueName();
      const snapshotName = `snap-${uniqueName()}`;
      console.log(`sandbox ${sourceName}, forks ${liveForkName} and ${snapshotForkName}`);
      // Every name is registered before its create, so even a create whose
      // response is lost is removed. Snapshots outlive their source, so they
      // are deleted first, by name through the source. Every deletion is
      // attempted even when another fails, so a failed one leaves no sandbox
      // running.
      const sandboxNames: string[] = [];
      const snapshotNames: string[] = [];
      let createdSource: Sandbox | undefined;
      onTestFinished(async () => {
        const ignoreNotFound = (err: unknown) => {
          if (!(err instanceof SandboxApiError && err.status === 404)) throw err;
        };
        const snapshotsOf = createdSource;
        const results: PromiseSettledResult<unknown>[] = await Promise.allSettled(
          snapshotsOf === undefined
            ? []
            : snapshotNames.map((id) => snapshotsOf.snapshots.delete({ id }).catch(ignoreNotFound)),
        );
        results.push(
          ...(await Promise.allSettled(
            sandboxNames.map((name) => client.delete({ name }).catch(ignoreNotFound)),
          )),
        );
        const errors = results.flatMap((r) => (r.status === "rejected" ? [r.reason] : []));
        if (errors.length > 0) throw new AggregateError(errors, "e2e cleanup failed");
      });

      sandboxNames.push(sourceName);
      const source = await client.create({
        name: sourceName,
        region: E2E_REGION,
        labels: E2E_LABELS,
        callOptions: { signal },
      });
      createdSource = source;
      await waitDeployed(client, sourceName);
      await source.fs.write({ path: FILE, content: "before" });

      snapshotNames.push(snapshotName);
      const created = await source.snapshots.create({
        name: snapshotName,
        callOptions: { signal },
      });
      expect([created.name, created.sandboxName]).toEqual([snapshotName, sourceName]);
      expect(created.sandboxDeleted).toBe(false);
      expectWithinRun(started, created.createdAt);
      let snapshot: SnapshotInfo | undefined;
      const elapsed = await eventually("snapshot ready", async () => {
        snapshot = await client.snapshots.getInfo({ id: created.id });
        expect(snapshot.status).not.toBe("FAILED");
        return snapshot.status === "READY";
      });
      console.log(`snapshot ready ${elapsed}ms after create`);
      expect(snapshot?.region).toBe(E2E_REGION);

      const ofSandbox: SnapshotInfo[] = [];
      for await (const listed of source.snapshots.list({ callOptions: { signal } })) {
        ofSandbox.push(listed);
      }
      expect(ofSandbox.map((s) => s.id)).toEqual([created.id]);
      // The team list is newest first, so the new snapshot comes early.
      let inTeam = false;
      for await (const listed of client.snapshots.list({ callOptions: { signal } })) {
        if (listed.id === created.id) {
          inTeam = true;
          break;
        }
      }
      expect(inTeam).toBe(true);

      // Changed after the snapshot, so each fork shows which state it copied.
      await source.fs.write({ path: FILE, content: "after" });

      sandboxNames.push(liveForkName);
      const liveFork = await client.fork({
        sourceName,
        name: liveForkName,
        labels: { ...E2E_LABELS, fork: "live" },
        envs: { E2E_FORK: { value: "live", secret: false } },
        callOptions: { signal },
      });
      expect(liveFork.name).toBe(liveForkName);
      expect(liveFork.info.labels).toEqual({ ...E2E_LABELS, fork: "live" });
      await waitDeployed(client, liveForkName);
      expect(await liveFork.fs.read({ path: FILE })).toBe("after");
      expect(await envValue(liveFork, "E2E_FORK")).toBe("live");

      sandboxNames.push(snapshotForkName);
      const snapshotFork = await client.fork({
        snapshotId: created.id,
        name: snapshotForkName,
        labels: E2E_LABELS,
        callOptions: { signal },
      });
      expect(snapshotFork.name).toBe(snapshotForkName);
      await waitDeployed(client, snapshotForkName);
      expect(await snapshotFork.fs.read({ path: FILE })).toBe("before");

      // By name; the server answers with the snapshot, resolved to its id.
      const restored = await source.snapshots.restore({
        id: snapshotName,
        callOptions: { signal },
      });
      expect(restored.id).toBe(created.id);
      expect(restored.name).toBe(snapshotName);
      expect(restored.sandboxName).toBe(sourceName);
      await eventually("restored sandbox serves the snapshot's file", async () => {
        try {
          return (await source.fs.read({ path: FILE })) === "before";
        } catch {
          // The sandbox is unreachable while its instance is replaced.
          return false;
        }
      });
      expect((await waitDeployed(client, sourceName)).name).toBe(sourceName);

      // Forks keep running without the snapshot.
      await source.snapshots.delete({ id: snapshotName, callOptions: { signal } });
      const gone = await client.snapshots.getInfo({ id: created.id }).catch((err) => err);
      expect(gone).toBeInstanceOf(SandboxApiError);
      expect((gone as SandboxApiError).status).toBe(404);
      expect(await snapshotFork.fs.read({ path: FILE })).toBe("before");
    },
  );
});

// Polls until check passes, within SNAPSHOT_WAIT_MS; any error check throws
// ends the wait. Returns how long it took in milliseconds.
async function eventually(what: string, check: () => Promise<boolean>): Promise<number> {
  const begun = Date.now();
  while (!(await check())) {
    if (Date.now() - begun > SNAPSHOT_WAIT_MS) {
      throw new Error(`${what}: not within ${SNAPSHOT_WAIT_MS}ms`);
    }
    await new Promise((resolve) => setTimeout(resolve, SNAPSHOT_POLL_MS));
  }
  return Date.now() - begun;
}

async function envValue(sandbox: Sandbox, name: string): Promise<string> {
  const process = await sandbox.process.exec({
    command: `printenv ${name}`,
    waitForCompletion: true,
  });
  expect(process.exitCode).toBe(0);
  return process.stdout.trim();
}

// Catches timestamp format and zone mistakes, allowing for clock skew.
function expectWithinRun(since: number, timestamp: Date | undefined): void {
  const skew = 5 * 60_000;
  expect(timestamp).toBeDefined();
  expect(timestamp!.getTime()).toBeGreaterThanOrEqual(since - skew);
  expect(timestamp!.getTime()).toBeLessThanOrEqual(Date.now() + skew);
}
