// DNS for sandbox hostnames on Node.
//
// Every sandbox has its own hostname, so the first request to each one needs
// a DNS lookup. Node's sockets look hostnames up with dns.lookup, which calls
// the system's getaddrinfo on libuv's thread pool, 4 threads by default. Work
// with many sandboxes at once therefore queues their lookups 4 at a time: in
// a burst of 100, a sandbox's lookup waited 0.4 to 1.9 s.
//
// So the HTTP/2 Agent this SDK creates on Node resolves sandbox hostnames with
// node:dns's Resolver instead, which sends queries itself (c-ares) without the
// thread pool. Only the hostnames of sandbox URLs the API returned are
// resolved this way. Nothing is cached: every lookup asks the DNS servers, as
// getaddrinfo does. Every other hostname, such as the management API's, still
// goes through dns.lookup, so /etc/hosts, nsswitch and the OS resolver's own
// rules keep applying to them. A sandbox hostname falls back to dns.lookup as
// well whenever the Resolver cannot give an answer, so the worst case is the
// default behavior plus the failed query.
// SandboxClientOptions.nodeUndiciDefaultHostResolve turns this off.
//
// Linux only. There, getaddrinfo asks the servers in /etc/resolv.conf, the
// same ones the Resolver reads, so only the queueing changes. On macOS and
// Windows, the system resolver does more than resolv.conf says, such as
// per-domain servers for VPNs and racing several servers, which the Resolver
// would skip: on a Mac on Tailscale, a 100-hostname burst resolved slower
// through the Resolver than through dns.lookup.
//
// node:dns is reached through process.getBuiltinModule, like node:module in
// transport.ts, so bundlers and browser builds never see it.

/** The parts of node:dns used here, declared locally like undici's. */
export interface NodeDns {
  Resolver: new (options: { timeout: number; tries: number }) => DnsResolver;
  lookup: LookupFunction;
}

type ResolveFunction = (
  hostname: string,
  callback: (error: NodeJS.ErrnoException | null, addresses: string[]) => void,
) => void;

interface DnsResolver {
  resolve4: ResolveFunction;
  resolve6: ResolveFunction;
}

/** An address as dns.lookup reports it with `all: true`. */
export interface LookupAddress {
  address: string;
  family: 4 | 6;
}

interface LookupOptions {
  family?: number | string;
  all?: boolean;
}

/** The signature of dns.lookup that net and tls call as their `lookup` option. */
type LookupFunction = (
  hostname: string,
  options: LookupOptions,
  callback: (
    error: NodeJS.ErrnoException | null,
    address: string | LookupAddress[],
    family?: number,
  ) => void,
) => void;

// Sandbox hostnames are unique per sandbox, so the set is capped. Beyond the
// cap, the oldest hostnames go back to dns.lookup, which is only slower.
const MAX_SANDBOX_HOSTS = 10_000;

// A query that gets no reply is sent twice, 1 s apart, then dns.lookup takes
// over. Node's default of 4 tries with a growing timeout would stall a
// connection for many seconds where UDP DNS is blocked.
const RESOLVER_OPTIONS = { timeout: 1_000, tries: 2 };

// Answers that mean a name has no records of one family.
const NO_RECORDS = new Set(["ENODATA", "ENOTFOUND"]);

/** Resolves sandbox hostnames without Node's thread pool, see above. */
export class SandboxHostLookup {
  private readonly dns: NodeDns;
  private resolver?: DnsResolver;
  // Insertion-ordered, so the first key is the oldest.
  private readonly sandboxHosts = new Set<string>();

  constructor(dns: NodeDns) {
    this.dns = dns;
  }

  /** Marks a sandbox URL's hostname as one to resolve here. */
  addSandboxUrl(url: string): void {
    let hostname: string;
    try {
      hostname = new URL(url).hostname;
    } catch {
      return;
    }
    if (this.sandboxHosts.has(hostname)) return;
    if (this.sandboxHosts.size >= MAX_SANDBOX_HOSTS) {
      this.sandboxHosts.delete(this.sandboxHosts.values().next().value!);
    }
    this.sandboxHosts.add(hostname);
  }

  /**
   * A drop-in for dns.lookup, given to the Agent's sockets. Family 4 or 6
   * asks for that family only. Any other family with `all: true`, which is
   * what Node's happy eyeballs (autoSelectFamily, on by default) asks for,
   * asks for both in parallel, IPv4 first. A single address of any family
   * is left to dns.lookup: that only happens when the app turned happy
   * eyeballs off, and then dns.lookup's own choice between IPv4 and IPv6
   * (dnsResultOrder, getaddrinfo's address sorting) must decide.
   */
  readonly lookup: LookupFunction = (hostname, options, callback) => {
    const family = familyNumber(options.family);
    if (!this.sandboxHosts.has(hostname) || (family === 0 && options.all !== true)) {
      this.dns.lookup(hostname, options, callback);
      return;
    }
    this.resolve(hostname, family)
      .then(
        (addresses) => {
          if (addresses === undefined) {
            this.dns.lookup(hostname, options, callback);
          } else if (options.all === true) {
            callback(null, addresses);
          } else {
            callback(null, addresses[0]!.address, addresses[0]!.family);
          }
        },
        () => this.dns.lookup(hostname, options, callback),
      )
      .catch(rethrow);
  };

  /**
   * Addresses of the family asked for, or undefined for dns.lookup to answer.
   * Rejects as soon as either query fails with anything but "no records", so
   * dns.lookup takes over without waiting for the other query.
   */
  private async resolve(hostname: string, family: 0 | 4 | 6): Promise<LookupAddress[] | undefined> {
    this.resolver ??= new this.dns.Resolver(RESOLVER_OPTIONS);
    const resolver = this.resolver;
    const [v4, v6] = await Promise.all([
      family === 6 ? [] : query(resolver.resolve4.bind(resolver), hostname),
      family === 4 ? [] : query(resolver.resolve6.bind(resolver), hostname),
    ]);
    const addresses: LookupAddress[] = [
      ...v4.map((address) => ({ address, family: 4 as const })),
      ...v6.map((address) => ({ address, family: 6 as const })),
    ];
    return addresses.length === 0 ? undefined : addresses;
  }
}

/** Addresses of one family, [] when there are none; rejects on any other failure. */
function query(resolve: ResolveFunction, hostname: string): Promise<string[]> {
  return new Promise((done, fail) => {
    resolve(hostname, (error, addresses) => {
      if (error === null) done(addresses);
      else if (NO_RECORDS.has(error.code ?? "")) done([]);
      else fail(error);
    });
  });
}

// Anything the callback or dns.lookup throws above would otherwise end up as
// an unhandled rejection of a promise nobody holds. Thrown again outside the
// promise, it is an uncaught exception, as when dns.lookup's own callback
// throws.
function rethrow(error: unknown): void {
  process.nextTick(() => {
    throw error;
  });
}

function familyNumber(family: number | string | undefined): 0 | 4 | 6 {
  if (family === 4 || family === "IPv4") return 4;
  if (family === 6 || family === "IPv6") return 6;
  return 0;
}

/**
 * Returns a lookup for sandbox hostnames, or undefined off Linux or where
 * node:dns is not available. Only called on the Node path that creates an
 * undici Agent.
 */
export function sandboxHostLookup(): SandboxHostLookup | undefined {
  if (process.platform !== "linux") return undefined;
  const dns = process.getBuiltinModule?.("node:dns") as NodeDns | undefined;
  return dns === undefined ? undefined : new SandboxHostLookup(dns);
}
