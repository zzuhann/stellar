// Same as the frontend "my submissions" list: rejected first, then newest first
// createdMs is injected because events tolerate a non-Timestamp createdAt while artists do not
export function paginateMySubmissions<T extends { status: string }>(
  items: T[],
  page: number,
  limit: number,
  createdMs: (item: T) => number
) {
  const safePage = Math.max(1, page);
  const safeLimit = Math.min(Math.max(1, limit), 100);

  const sorted = [...items].sort((a, b) => {
    const ar = a.status === 'rejected' ? 0 : 1;
    const br = b.status === 'rejected' ? 0 : 1;
    if (ar !== br) return ar - br;
    return createdMs(b) - createdMs(a);
  });

  const pending = sorted.filter(i => i.status === 'pending').length;
  const approved = sorted.filter(i => i.status === 'approved').length;
  const total = sorted.length;
  const totalPages = total === 0 ? 0 : Math.ceil(total / safeLimit);
  const clampedPage = total === 0 ? 1 : Math.min(safePage, Math.max(1, totalPages));
  const skip = (clampedPage - 1) * safeLimit;

  return {
    items: sorted.slice(skip, skip + safeLimit),
    summary: { total, pending, approved },
    pagination: { page: clampedPage, limit: safeLimit, total, totalPages },
  };
}
