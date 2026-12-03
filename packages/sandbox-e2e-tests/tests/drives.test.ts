import type { DriveClient, DriveInfo } from "@basetenlabs/client";
import type { Sandbox } from "@basetenlabs/sandbox";
import { afterAll, beforeAll, describe, expect, inject, it } from "vitest";
import {
  E2E_LABELS,
  E2E_REGION,
  e2eEnabled,
  managementClient,
  sandboxClient,
  uniqueName,
} from "./harness";

describe.runIf(e2eEnabled())("Drives", () => {
  let drives: DriveClient;
  let sandbox: Sandbox;
  const name = uniqueName();
  const firstPath = `/mnt/${name}-a`;
  const secondPath = `/mnt/${name}-b`;
  const started = Date.now();
  let created: DriveInfo;

  beforeAll(async () => {
    drives = managementClient().drives;
    sandbox = await sandboxClient().get({ name: inject("sandboxName") });
    created = await drives.create({
      name,
      region: E2E_REGION,
      labels: { ...E2E_LABELS, step: "create" },
    });
  });

  afterAll(async () => {
    for (const mountPath of [firstPath, secondPath]) {
      await sandbox?.drives.unmount({ mountPath }).catch(() => {});
    }
    await drives?.delete({ name }).catch(() => {});
  });

  it("creates the drive", () => {
    expect(created.name).toBe(name);
    expect(created.region).toBe(E2E_REGION);
    expect(created.createdBy).toBeTruthy();
    expect(created.createdAt!.getTime()).toBeGreaterThan(started - 60_000);
    expect(created.createdAt!.getTime()).toBeLessThan(Date.now() + 60_000);
  });

  it("gets the drive", async () => {
    const info = await drives.getInfo({ name });
    expect(info.labels?.step).toBe("create");
  });

  it("lists the drive", async () => {
    const names: string[] = [];
    for await (const info of drives.list({ query: name })) names.push(info.name);
    expect(names).toContain(name);
  });

  it("updates the drive's labels", async () => {
    const updated = await drives.update({ name, labels: { ...E2E_LABELS, step: "update" } });
    expect(updated.labels?.step).toBe("update");
  });

  it("keeps files across mounts", async () => {
    const mounted = await sandbox.drives.mount({ name, mountPath: firstPath });
    expect(mounted.driveName).toBe(name);
    expect(mounted.mountPath).toBe(firstPath);
    const mounts = await sandbox.drives.listMounts();
    expect(mounts.some((m) => m.driveName === name && m.mountPath === firstPath)).toBe(true);
    await sandbox.fs.write({ path: `${firstPath}/persisted.txt`, content: "persisted" });
    await sandbox.drives.unmount({ mountPath: firstPath });

    await sandbox.drives.mount({ name, mountPath: secondPath });
    expect(await sandbox.fs.read({ path: `${secondPath}/persisted.txt` })).toBe("persisted");
    await sandbox.drives.unmount({ mountPath: secondPath });
  });

  it("deletes the drive", async () => {
    const deleted = await drives.delete({ name });
    expect(deleted.status).toBe("DELETING");
  });
});
