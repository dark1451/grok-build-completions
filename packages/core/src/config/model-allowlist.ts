export function isModelAllowed(
  name: string,
  allowedModels: readonly string[] | undefined,
): boolean {
  if (!allowedModels || allowedModels.length === 0) {
    return true;
  }
  return allowedModels.some((pattern) => matchesPattern(name, pattern));
}

export function modelNotAllowedMessage(name: string): string {
  return `Model "${name}" is not allowed by allowedModels`;
}

/** Case-sensitive match. Only "*" is special and matches any sequence, including "/". */
function matchesPattern(name: string, pattern: string): boolean {
  if (!pattern.includes("*")) {
    return name === pattern;
  }
  const source = pattern
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${source}$`).test(name);
}
