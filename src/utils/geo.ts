// Pure helpers for sort=distance (see specs/features/venue-distance-sort/design-backend.md)

const EARTH_RADIUS_METERS = 6371000;

export interface Coordinates {
  lat: number;
  lng: number;
}

/** 兩點間的直線距離（公尺），Haversine 公式。輸入為合法緯經度時必為有限非負數。 */
export function haversineDistanceMeters(a: Coordinates, b: Coordinates): number {
  const toRad = (deg: number) => (deg * Math.PI) / 180;
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const lat1 = toRad(a.lat);
  const lat2 = toRad(b.lat);

  const h = Math.sin(dLat / 2) ** 2 + Math.cos(lat1) * Math.cos(lat2) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_METERS * Math.asin(Math.sqrt(h));
}

/** Missing = null/undefined/non-finite, or both 0 (null island placeholder); a single 0 is a valid coordinate */
export function isMissingVenueCoords(
  lat: number | null | undefined,
  lng: number | null | undefined
): boolean {
  if (lat == null || lng == null) return true;
  if (!Number.isFinite(lat) || !Number.isFinite(lng)) return true;
  return lat === 0 && lng === 0;
}

/** Normalizes raw lat/lng to two valid numbers or both 0: zeroing only the bad side would pass isMissingVenueCoords as a half-valid coordinate */
export function toValidVenueCoords(lat: unknown, lng: unknown): { lat: number; lng: number } {
  const hasValidLat = typeof lat === 'number' && Number.isFinite(lat);
  const hasValidLng = typeof lng === 'number' && Number.isFinite(lng);
  if (hasValidLat && hasValidLng) {
    return { lat: lat as number, lng: lng as number };
  }
  return { lat: 0, lng: 0 };
}
