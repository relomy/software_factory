// Idempotency by hidden marker: the report, the review comment, and the pull request are each found by
// the marker embedded in their body before anything is created.
export function findByMarker(items, marker) {
  return (items ?? []).find((item) => item?.body?.includes(marker));
}

// Untrusted text placed in a comment body must not contain a factory marker, or `findByMarker` would find
// that comment for a marker it does not own. Every marker opens with `<!--`, so breaking that opener
// breaks them all. The replacement cannot itself form a new `<!--`, whatever text surrounds it.
export function neutralizeMarkers(text) {
  return text.replaceAll("<!--", "<\\!--");
}
