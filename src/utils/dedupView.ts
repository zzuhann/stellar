import { cache } from './cache';

// Counts one view per ip+id per minute; a failed record is not marked as seen
export async function dedupView(
  prefix: string,
  ip: string | undefined,
  id: string,
  record: () => Promise<void>
): Promise<void> {
  const dedupKey = `${prefix}:${ip ?? 'unknown'}:${id}`;
  if (cache.get(dedupKey) !== null) return;
  await record();
  cache.set(dedupKey, true, 60);
}
