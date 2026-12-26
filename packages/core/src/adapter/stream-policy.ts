/** After whitespace, tool responses are JSON (or fenced JSON) per prompt instructions. */
export function shouldBufferToolStream(accumulated: string): boolean {
  const trimmed = accumulated.trimStart();
  if (!trimmed) {
    return false;
  }
  return trimmed.startsWith("{") || trimmed.startsWith("```");
}
