// Idempotency by hidden marker: the report, the review comment, and the pull request are each found by
// the marker embedded in their body before anything is created.
export function findByMarker(items, marker) {
  return (items ?? []).find((item) => item?.body?.includes(marker));
}
