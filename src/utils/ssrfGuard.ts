import dns from 'dns';
import net from 'net';
import { Agent, fetch as undiciFetch } from 'undici';

/** SSRF guard: fetch-image makes the server request arbitrary URLs for admins, so block internal targets (e.g. cloud metadata) in case an account leaks. */

const BLOCKED_IPV4_CIDRS: Array<{ base: string; prefix: number }> = [
  { base: '10.0.0.0', prefix: 8 }, // 私有網段
  { base: '172.16.0.0', prefix: 12 }, // 私有網段
  { base: '192.168.0.0', prefix: 16 }, // 私有網段
  { base: '127.0.0.0', prefix: 8 }, // loopback
  { base: '169.254.0.0', prefix: 16 }, // link-local，含雲端 metadata endpoint 169.254.169.254
  { base: '0.0.0.0', prefix: 8 }, // "this network" / unspecified
];

function ipv4ToLong(ip: string): number {
  return (
    ip
      .split('.')
      .map(Number)
      .reduce((acc, octet) => (acc << 8) + octet, 0) >>> 0
  );
}

function isIpv4InCidr(ip: string, base: string, prefix: number): boolean {
  const mask = prefix === 0 ? 0 : (~0 << (32 - prefix)) >>> 0;
  return (ipv4ToLong(ip) & mask) === (ipv4ToLong(base) & mask);
}

function isPrivateIpv4(ip: string): boolean {
  return BLOCKED_IPV4_CIDRS.some(({ base, prefix }) => isIpv4InCidr(ip, base, prefix));
}

function isPrivateIpv6(ip: string): boolean {
  const normalized = ip.toLowerCase();

  if (normalized === '::1' || normalized === '::') {
    return true; // loopback / unspecified
  }

  // fc00::/7：第一個 byte 是 0xfc 或 0xfd
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) {
    return true;
  }

  // fe80::/10 link-local: first hextet 0xfe80-0xfebf, parsed numerically (a string prefix check missed fea*/feb*)
  const firstHextet = parseInt(normalized.split(':')[0] || '', 16);
  if (!Number.isNaN(firstHextet) && firstHextet >= 0xfe80 && firstHextet <= 0xfebf) {
    return true;
  }

  // IPv4-mapped IPv6 (::ffff:0:0/96): the inner IPv4 may be hex (::ffff:7f00:1 is 127.0.0.1), so extract it and reuse isPrivateIpv4
  const v4MappedPrefix = '(?:::ffff:|(?:0{1,4}:){5}ffff:)';
  const v4MappedDotted = normalized.match(
    new RegExp(`^${v4MappedPrefix}(\\d+\\.\\d+\\.\\d+\\.\\d+)$`)
  );
  if (v4MappedDotted) {
    return isPrivateIpv4(v4MappedDotted[1]);
  }

  const v4MappedHex = normalized.match(
    new RegExp(`^${v4MappedPrefix}([0-9a-f]{1,4}):([0-9a-f]{1,4})$`)
  );
  if (v4MappedHex) {
    const high = parseInt(v4MappedHex[1], 16);
    const low = parseInt(v4MappedHex[2], 16);
    const ipv4 = [(high >> 8) & 0xff, high & 0xff, (low >> 8) & 0xff, low & 0xff].join('.');
    return isPrivateIpv4(ipv4);
  }

  return false;
}

export function isPrivateOrReservedIp(ip: string): boolean {
  const family = net.isIP(ip);
  if (family === 4) return isPrivateIpv4(ip);
  if (family === 6) return isPrivateIpv6(ip);
  return true; // 無法辨識的格式一律視為不安全
}

// 通過安全檢查後，實際應該拿去連線的 IP。用來把 assertSafePublicUrl 檢查當下驗證過的
// IP「釘」在後續真正的連線上，見下方 fetchWithTimeout 對 DNS rebinding TOCTOU 的說明。
interface PinnedAddress {
  ip: string;
  family: 4 | 6;
}

export interface SafeUrlCheckResult {
  ok: boolean;
  error?: string;
  pinnedAddress?: PinnedAddress;
}

/** Checks one URL (protocol allowlist + resolved IPs); redirects are handled per hop by fetchWithSsrfGuard. pinnedAddress must be the connect target, or DNS rebinding could swap in an internal IP after the check. */
export async function assertSafePublicUrl(rawUrl: string): Promise<SafeUrlCheckResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return { ok: false, error: '圖片網址格式不正確' };
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return { ok: false, error: '不支援的網址協定' };
  }

  const hostname = url.hostname;

  // hostname 本身就是 IP 字面值：沒有 DNS 解析這一步，不存在 rebinding 問題，
  // 直接把這個 IP 當作 pinnedAddress。
  if (net.isIP(hostname)) {
    if (isPrivateOrReservedIp(hostname)) {
      return { ok: false, error: '不允許存取內部網路位址' };
    }
    return { ok: true, pinnedAddress: { ip: hostname, family: net.isIP(hostname) as 4 | 6 } };
  }

  // hostname 是網域名稱，DNS 解析後逐一檢查每個回傳的 IP
  try {
    const addresses = await dns.promises.lookup(hostname, { all: true });
    if (addresses.length === 0) {
      return { ok: false, error: '無法解析網址主機' };
    }
    if (addresses.some(addr => isPrivateOrReservedIp(addr.address))) {
      return { ok: false, error: '不允許存取內部網路位址' };
    }
    // 挑其中一筆（第一筆）已驗證過的位址釘住，後續連線不再重新查 DNS
    const [{ address, family }] = addresses;
    return { ok: true, pinnedAddress: { ip: address, family: family as 4 | 6 } };
  } catch {
    return { ok: false, error: '無法解析網址主機' };
  }
}

const MAX_REDIRECTS = 5;

type GuardedFetchFailureReason = 'blocked_host' | 'fetch_failed';

// Flat optional fields instead of a discriminated union: tsconfig is `strict: false`, where `if (!result.ok)` doesn't narrow
export interface GuardedFetchResult {
  ok: boolean;
  response?: globalThis.Response;
  reason?: GuardedFetchFailureReason;
  error?: string;
}

// Node 20+ connect uses Happy Eyeballs and calls lookup with `{ all: true }` expecting an address array; support both signatures
type NodeLookupCallback = (
  err: NodeJS.ErrnoException | null,
  address: string | { address: string; family: number }[],
  family?: number
) => void;
type NodeLookupOptions = { all?: boolean };

/** lookup that returns the already-validated pinned IP, replacing the connect-time DNS resolution that DNS rebinding could poison */
function createPinnedLookup(pinnedAddress: PinnedAddress) {
  return (_hostname: string, options: NodeLookupOptions, callback: NodeLookupCallback): void => {
    if (options?.all) {
      callback(null, [{ address: pinnedAddress.ip, family: pinnedAddress.family }]);
    } else {
      callback(null, pinnedAddress.ip, pinnedAddress.family);
    }
  };
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutMs: number,
  pinnedAddress: PinnedAddress
): Promise<globalThis.Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  // The dispatcher serves one pinned connection; no agent.close() because the caller may still be streaming the body (undici's keepAliveTimeout reclaims it)
  const agent = new Agent({
    connect: {
      lookup: createPinnedLookup(pinnedAddress),
      // TLS 憑證／SNI 仍然驗證原始 hostname（來自 url 本身，不受這裡影響），
      // 只有「連去哪個 IP」被釘住，不影響憑證主機名稱驗證的正確性。
    } as ConstructorParameters<typeof Agent>[0]['connect'],
  });

  try {
    // Use undici's own fetch: a global fetch rejects an installed undici Agent (version mismatch, `invalid onRequestStart method`); the casts bridge Response typings
    const response = await undiciFetch(url, {
      ...init,
      signal: controller.signal,
      dispatcher: agent,
    } as Parameters<typeof undiciFetch>[1]);
    return response as unknown as globalThis.Response;
  } finally {
    clearTimeout(timer);
  }
}

/** Fetch with every hop (including redirects) checked first; redirects are handled manually because `follow` connects before we can check */
export async function fetchWithSsrfGuard(
  startUrl: string,
  options: { timeoutMs?: number } = {}
): Promise<GuardedFetchResult> {
  const { timeoutMs = 8000 } = options;
  let currentUrl = startUrl;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const guard = await assertSafePublicUrl(currentUrl);
    if (!guard.ok || !guard.pinnedAddress) {
      return { ok: false, reason: 'blocked_host', error: guard.error ?? '不允許存取的網址' };
    }

    let response: globalThis.Response;
    try {
      response = await fetchWithTimeout(
        currentUrl,
        { redirect: 'manual' },
        timeoutMs,
        guard.pinnedAddress
      );
    } catch {
      return { ok: false, reason: 'fetch_failed', error: '來源圖片無法取得，網址可能已失效' };
    }

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        return { ok: false, reason: 'fetch_failed', error: '來源圖片無法取得，網址可能已失效' };
      }
      try {
        currentUrl = new URL(location, currentUrl).toString();
      } catch {
        return { ok: false, reason: 'fetch_failed', error: '來源圖片無法取得，網址可能已失效' };
      }
      continue;
    }

    return { ok: true, response };
  }

  return { ok: false, reason: 'fetch_failed', error: '重新導向次數過多' };
}
