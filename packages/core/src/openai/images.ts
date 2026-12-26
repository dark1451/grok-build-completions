export interface ParsedImage {
  data: string;
  mimeType: string;
}

export function parseDataImageUrl(url: string): ParsedImage | { error: string } {
  const m = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=]+)$/.exec(url);
  if (!m) {
    return { error: "image_url must be a data URL (base64)" };
  }
  return { data: m[2], mimeType: m[1] };
}

export function isHttpImageUrl(url: string): boolean {
  return /^https?:\/\//i.test(url);
}
