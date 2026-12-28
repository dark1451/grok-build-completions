import { type ParsedImage, parseDataImageUrl } from "./images.js";
import { OUTPUT_FORMAT_INSTRUCTIONS } from "./tool-emulator.js";

export type ChatMessage = {
  role: string;
  content?: unknown;
  tool_calls?: unknown;
  tool_call_id?: string;
  name?: string;
};

export interface BuiltPrompt {
  text: string;
  images: ParsedImage[];
}

export interface PromptBuildOptions {
  toolInstructions?: string;
  responseFormatInstructions?: string;
}

export function messagesToPrompt(
  messages: ChatMessage[],
  toolsJson: string | null,
  options?: PromptBuildOptions,
): BuiltPrompt {
  const lines: string[] = [];
  const images: ParsedImage[] = [];

  for (const msg of messages) {
    const role = msg.role ?? "user";
    lines.push(`[${role.toUpperCase()}]`);
    appendContent(msg.content, lines, images);
    if (msg.tool_calls) {
      lines.push(`(tool_calls) ${JSON.stringify(msg.tool_calls)}`);
    }
    if (msg.name) {
      lines.push(`(name) ${msg.name}`);
    }
    if (msg.tool_call_id) {
      lines.push(`(tool_call_id) ${msg.tool_call_id}`);
    }
    lines.push("");
  }

  if (toolsJson) {
    lines.push("Available tools (JSON Schema):");
    lines.push(toolsJson);
    lines.push("");
    lines.push(options?.toolInstructions ?? OUTPUT_FORMAT_INSTRUCTIONS);
  }

  if (options?.responseFormatInstructions) {
    if (toolsJson) {
      lines.push("");
    }
    lines.push(options.responseFormatInstructions);
  }

  return { text: lines.join("\n").trim(), images };
}

function appendContent(content: unknown, lines: string[], images: ParsedImage[]): void {
  if (typeof content === "string") {
    lines.push(content);
    return;
  }
  if (!Array.isArray(content)) {
    if (content != null) {
      lines.push(JSON.stringify(content));
    }
    return;
  }
  for (const part of content) {
    if (typeof part === "string") {
      lines.push(part);
      continue;
    }
    if (part && typeof part === "object") {
      const p = part as Record<string, unknown>;
      if (p.type === "text" && typeof p.text === "string") {
        lines.push(p.text);
      }
      if (p.type === "image_url" && p.image_url && typeof p.image_url === "object") {
        const url = (p.image_url as { url?: string }).url;
        if (typeof url === "string" && url.startsWith("data:")) {
          const parsed = parseDataImageUrl(url);
          if ("data" in parsed) {
            images.push(parsed);
            lines.push(`(attached image ${parsed.mimeType})`);
          }
        }
      }
    }
  }
}
