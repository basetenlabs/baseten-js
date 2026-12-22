import { describe, expect, it, vi } from "vitest";
import { type LookupAddress, type NodeDns, SandboxHostLookup } from "../src/lookup";

type Answer = string[] | string;

const HANG = "HANG";

// A node:dns stand-in: answers per family come from the given tables, an
// error code string fails the query, HANG never answers, and dns.lookup
// always answers 10.0.0.1.
function fakeDns(v4: Record<string, Answer>, v6: Record<string, Answer> = {}) {
  const queries: string[] = [];
  const answer =
    (family: string, table: Record<string, Answer>) =>
    (
      hostname: string,
      callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
    ) => {
      queries.push(`${family} ${hostname}`);
      const result = table[hostname] ?? "ENODATA";
      if (result === HANG) return;
      if (typeof result === "string") {
        callback(Object.assign(new Error(result), { code: result }), []);
      } else {
        callback(null, result);
      }
    };
  const lookup = vi.fn((_hostname: string, options: { all?: boolean }, callback: Function) => {
    if (options.all) callback(null, [{ address: "10.0.0.1", family: 4 }]);
    else callback(null, "10.0.0.1", 4);
  });
  const dns = {
    Resolver: class {
      resolve4 = answer("A", v4);
      resolve6 = answer("AAAA", v6);
    },
    lookup,
  } as unknown as NodeDns;
  return { dns, queries, lookup };
}

function lookupWith(
  lookup: SandboxHostLookup,
  hostname: string,
  options: object = { all: true },
): Promise<{ address: LookupAddress[] | string; family?: number }> {
  return new Promise((resolve, reject) =>
    lookup.lookup(hostname, options, (error, address, family) =>
      error ? reject(error) : resolve({ address, family }),
    ),
  );
}

async function lookupAll(lookup: SandboxHostLookup, hostname: string, options?: object) {
  return (await lookupWith(lookup, hostname, options)).address;
}

const SBX = "sbx-1-team.us-was-1.b10.co";

function sandboxLookup(fake: ReturnType<typeof fakeDns>, host = SBX) {
  const lookup = new SandboxHostLookup(fake.dns);
  lookup.addSandboxUrl(`https://${host}/`);
  return lookup;
}

describe("SandboxHostLookup", () => {
  it("returns both families, IPv4 first, for family 0 with all", async () => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1", "[REDACTED-IP-ec8a6b78]"] }, { [SBX]: ["::1"] });
    const lookup = sandboxLookup(fake);
    expect(await lookupAll(lookup, SBX)).toEqual([
      { address: "1.1.1.1", family: 4 },
      { address: "[REDACTED-IP-ec8a6b78]", family: 4 },
      { address: "::1", family: 6 },
    ]);
    expect(fake.queries).toEqual([`A ${SBX}`, `AAAA ${SBX}`]);
    expect(fake.lookup).not.toHaveBeenCalled();
  });

  it("leaves a single address of any family to dns.lookup", async () => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1"] }, { [SBX]: ["::1"] });
    expect(await lookupWith(sandboxLookup(fake), SBX, {})).toEqual({
      address: "10.0.0.1",
      family: 4,
    });
    expect(fake.queries).toEqual([]);
    expect(fake.lookup).toHaveBeenCalledOnce();
  });

  it("returns an IPv4 address alone for family 4 without all", async () => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1"] }, { [SBX]: ["::1"] });
    expect(await lookupWith(sandboxLookup(fake), SBX, { family: 4 })).toEqual({
      address: "1.1.1.1",
      family: 4,
    });
    expect(fake.lookup).not.toHaveBeenCalled();
  });

  it.each([
    [4, { all: true, family: 4 }, [{ address: "1.1.1.1", family: 4 }], "A"],
    ["IPv4", { all: true, family: "IPv4" }, [{ address: "1.1.1.1", family: 4 }], "A"],
    [6, { all: true, family: 6 }, [{ address: "::1", family: 6 }], "AAAA"],
    ["IPv6", { all: true, family: "IPv6" }, [{ address: "::1", family: 6 }], "AAAA"],
  ])("asks only for family %s when given", async (_, options, expected, record) => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1"] }, { [SBX]: ["::1"] });
    expect(await lookupAll(sandboxLookup(fake), SBX, options)).toEqual(expected);
    expect(fake.queries).toEqual([`${record} ${SBX}`]);
  });

  it("returns an IPv6 address alone for family 6 without all", async () => {
    const fake = fakeDns({}, { [SBX]: ["::1"] });
    expect(await lookupWith(sandboxLookup(fake), SBX, { family: 6 })).toEqual({
      address: "::1",
      family: 6,
    });
  });

  it("does not cache: every lookup sends its own queries", async () => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1"] });
    const lookup = sandboxLookup(fake);
    await lookupAll(lookup, SBX);
    await lookupAll(lookup, SBX);
    expect(fake.queries).toEqual([`A ${SBX}`, `AAAA ${SBX}`, `A ${SBX}`, `AAAA ${SBX}`]);
  });

  it("leaves hostnames that are not sandboxes to dns.lookup", async () => {
    const fake = fakeDns({ "api.baseten.co": ["1.1.1.1"], "sbx-2.b10.co": ["1.1.1.1"] });
    const lookup = sandboxLookup(fake);
    for (const host of ["api.baseten.co", "sbx-2.b10.co"]) {
      expect(await lookupAll(lookup, host)).toEqual([{ address: "10.0.0.1", family: 4 }]);
    }
    expect(fake.queries).toEqual([]);
    expect(fake.lookup).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["a query fails", { [SBX]: "ETIMEOUT" }, { [SBX]: ["::1"] }, { all: true }],
    ["the name does not exist", { [SBX]: "ENOTFOUND" }, { [SBX]: "ENOTFOUND" }, { all: true }],
    ["the name has no addresses", {}, {}, { all: true }],
    ["the family asked for has no addresses", {}, { [SBX]: ["::1"] }, { all: true, family: 4 }],
  ])(
    "falls back to dns.lookup when %s",
    async (_, v4: Record<string, Answer>, v6: Record<string, Answer>, options) => {
      const fake = fakeDns(v4, v6);
      expect(await lookupAll(sandboxLookup(fake), SBX, options)).toEqual([
        { address: "10.0.0.1", family: 4 },
      ]);
      expect(fake.lookup).toHaveBeenCalledOnce();
      expect(fake.lookup.mock.calls[0]![1]).toEqual(options);
    },
  );

  it("falls back at once when one query fails while the other has no reply yet", async () => {
    const fake = fakeDns({ [SBX]: "ESERVFAIL" }, { [SBX]: HANG });
    expect(await lookupAll(sandboxLookup(fake), SBX)).toEqual([{ address: "10.0.0.1", family: 4 }]);
    expect(fake.lookup).toHaveBeenCalledOnce();
  });

  it("throws what the callback throws outside the promise", async () => {
    const fake = fakeDns({ [SBX]: ["1.1.1.1"] });
    const ticks: Array<() => void> = [];
    const nextTick = vi.spyOn(process, "nextTick").mockImplementation(((fn: () => void) => {
      ticks.push(fn);
    }) as typeof process.nextTick);
    try {
      sandboxLookup(fake).lookup(SBX, { all: true }, () => {
        throw new Error("from the callback");
      });
      await new Promise((resolve) => setTimeout(resolve, 0));
    } finally {
      nextTick.mockRestore();
    }
    const errors = ticks.flatMap((tick) => {
      try {
        tick();
        return [];
      } catch (error) {
        return [error];
      }
    });
    expect(errors).toEqual([new Error("from the callback")]);
  });

  it("uses an IPv6-only answer", async () => {
    const fake = fakeDns({}, { [SBX]: ["::1"] });
    expect(await lookupAll(sandboxLookup(fake), SBX)).toEqual([{ address: "::1", family: 6 }]);
  });

  it("ignores URLs that do not parse", () => {
    const lookup = new SandboxHostLookup(fakeDns({}).dns);
    expect(() => lookup.addSandboxUrl("not a url")).not.toThrow();
  });

  it("caps how many hostnames it knows, dropping the oldest", async () => {
    const fake = fakeDns({});
    const lookup = new SandboxHostLookup(fake.dns);
    for (let i = 0; i <= 10_000; i++) lookup.addSandboxUrl(`https://sbx-${i}.b10.co/`);
    await lookupAll(lookup, "sbx-0.b10.co");
    expect(fake.queries).toEqual([]);
    await lookupAll(lookup, "sbx-1.b10.co");
    expect(fake.queries).toEqual(["A sbx-1.b10.co", "AAAA sbx-1.b10.co"]);
  });
});
