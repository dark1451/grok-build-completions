/**
 * SDK `run.stream()` assistant messages carry `text-delta` pieces, which the SDK
 * appends to the accumulated assistant text. Every segment is therefore an
 * incremental delta: append it, even when it repeats earlier text.
 */
export function normalizeTextDelta(
  previousFull: string,
  segment: string,
): { delta: string; full: string } {
  return { delta: segment, full: previousFull + segment };
}
