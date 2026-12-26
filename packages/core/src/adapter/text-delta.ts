/**
 * SDK `run.stream()` assistant text blocks may be incremental deltas or cumulative
 * snapshots. Emit only the suffix not yet forwarded.
 */
export function normalizeTextDelta(
  previousFull: string,
  segment: string,
): { delta: string; full: string } {
  if (!segment) {
    return { delta: "", full: previousFull };
  }
  if (previousFull.length > 0 && segment.startsWith(previousFull)) {
    return { delta: segment.slice(previousFull.length), full: segment };
  }
  return { delta: segment, full: previousFull + segment };
}
