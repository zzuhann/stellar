// Coordinate query params (lat/lng) must not reach third-party records (Cloud Run log, Sentry) even rounded: ~100m is still personal data.
// Shared by src/app.ts (morgan :url) and sentryRedaction.ts; add new keys to COORD_QUERY_KEYS.

const COORD_QUERY_KEYS = new Set(['lat', 'lng']);

// 大小寫、percent-encoding 皆需視為同一個 key（例如 ?LAT=25、?%4Cat=25 都要遮蔽）。
const isCoordKey = (key: string): boolean => COORD_QUERY_KEYS.has(key.toLowerCase());

/** Splits the raw query itself because URLSearchParams tolerates malformed encodings (`la%74%=`) and would miss them; returns null (fail closed) when a key can't be decoded */
const redactRawQuery = (rawQuery: string): string | null => {
  if (rawQuery === '') return '';

  const segments = rawQuery.split('&');
  const result: string[] = [];

  for (const segment of segments) {
    if (segment === '') {
      result.push(segment);
      continue;
    }

    const eqIndex = segment.indexOf('=');
    const rawKey = eqIndex === -1 ? segment : segment.slice(0, eqIndex);

    let decodedKey: string;
    try {
      decodedKey = decodeURIComponent(rawKey.replace(/\+/g, ' '));
    } catch {
      return null;
    }

    if (isCoordKey(decodedKey)) {
      result.push(`${rawKey}=REDACTED`);
    } else {
      result.push(segment);
    }
  }

  return result.join('&');
};

// 給相對路徑（如 morgan 的 req.originalUrl，永遠不含 scheme/host）用的佔位 base，
// 只是讓 new URL() 能夠解析——不代表任何真實網域。
const RELATIVE_URL_BASE = 'http://internal';

/** Redacts coordinate params in an absolute URL or a relative path+query; fails closed by dropping the whole query when it can't be parsed */
export function redactCoordsFromUrl(urlOrPath: string): string {
  try {
    const url = new URL(urlOrPath, RELATIVE_URL_BASE);
    const isRelativeInput = url.origin === RELATIVE_URL_BASE;
    const base = (isRelativeInput ? '' : url.origin) + url.pathname;
    if (!url.search) return base;

    const redactedQuery = redactRawQuery(url.search.slice(1));
    // redactedQuery === null：某個 key decode 失敗，fail closed 捨棄整段 query。
    return redactedQuery === null ? base : `${base}?${redactedQuery}`;
  } catch {
    return urlOrPath.split('?')[0];
  }
}

/** Redacts a bare query string (with or without `?`); fails closed with an empty string */
export function redactCoordsFromQueryString(queryString: string): string {
  const hasLeadingMark = queryString.startsWith('?');
  const raw = hasLeadingMark ? queryString.slice(1) : queryString;
  const redacted = redactRawQuery(raw);
  // redacted === null：某個 key decode 失敗，fail closed 回傳空字串。
  if (redacted === null || redacted === '') return '';
  return hasLeadingMark ? `?${redacted}` : redacted;
}

/** Query part (with `?`) of a redactCoordsFromUrl result; request.query_string is re-cut from it because the parser's half-decoded record can't be re-verified */
export function extractQueryFromUrl(url: string): string {
  try {
    return new URL(url, RELATIVE_URL_BASE).search;
  } catch {
    return '';
  }
}

// No raw string to re-verify here, so match any key starting with lat/lng: over-redacting beats leaking coordinates
const isSuspiciousCoordKey = (key: string): boolean => {
  const lower = key.toLowerCase();
  return lower.startsWith('lat') || lower.startsWith('lng');
};

/** Object-shaped query_string; only reached when request.url is absent */
export function redactCoordsFromQueryRecord(
  record: Record<string, string>
): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    result[key] = isSuspiciousCoordKey(key) ? 'REDACTED' : value;
  }
  return result;
}

/** Array-shaped query_string; only reached when request.url is absent */
export function redactCoordsFromQueryPairs(
  pairs: Array<[string, string]>
): Array<[string, string]> {
  return pairs.map(([key, value]): [string, string] => [
    key,
    isSuspiciousCoordKey(key) ? 'REDACTED' : value,
  ]);
}
