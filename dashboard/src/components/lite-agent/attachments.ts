import type { MessageAttachment } from "./types";

export const MAX_ATTACHMENTS_PER_MESSAGE = 4;
export const MAX_TOTAL_ATTACHMENTS_CHARS = 1_450_000;
const MAX_AVATAR_PX = 192;
const MAX_AVATAR_DATA_URL_CHARS = 96_000;
const MAX_IMAGE_EDGE_PX = 1280;
const MAX_IMAGE_DATA_URL_CHARS = 400_000;
const MAX_TEXT_FILE_CHARS = 44_000;
const MAX_RAW_UPLOAD_BYTES = 12 * 1024 * 1024;
const IMAGE_EXTENSIONS = new Set(["png", "jpg", "jpeg", "webp", "gif"]);

const TEXT_EXTENSIONS = new Set([
  "txt", "md", "markdown", "json", "csv", "tsv", "xml", "yaml", "yml",
  "toml", "ini", "env", "log", "sql", "sh", "bash", "zsh",
  "js", "jsx", "ts", "tsx", "mjs", "cjs", "py", "rb", "go", "rs",
  "java", "kt", "swift", "c", "h", "cpp", "hpp", "cs", "php",
  "html", "htm", "css", "scss", "svg", "graphql", "dockerfile",
]);

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () =>
      typeof reader.result === "string" ? resolve(reader.result) : reject(new Error("Could not read file."));
    reader.onerror = () => reject(new Error("Could not read file."));
    reader.readAsDataURL(file);
  });
}

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("Could not decode image."));
    img.src = src;
  });
}

function flattenForJpeg(source: HTMLCanvasElement): HTMLCanvasElement {
  const flat = document.createElement("canvas");
  flat.width = source.width;
  flat.height = source.height;
  const ctx = flat.getContext("2d");
  if (!ctx) return source;
  ctx.fillStyle = "#ffffff";
  ctx.fillRect(0, 0, flat.width, flat.height);
  ctx.drawImage(source, 0, 0);
  return flat;
}

function encodeCanvas(canvas: HTMLCanvasElement, maxChars: number): string {
  let jpegCanvas: HTMLCanvasElement | null = null;
  for (const quality of [0.82, 0.7, 0.56, 0.42]) {
    const webp = canvas.toDataURL("image/webp", quality);
    if (webp.startsWith("data:image/webp;") && webp.length <= maxChars) return webp;
    jpegCanvas ??= flattenForJpeg(canvas);
    const jpeg = jpegCanvas.toDataURL("image/jpeg", quality);
    if (jpeg.startsWith("data:image/jpeg;") && jpeg.length <= maxChars) return jpeg;
  }
  jpegCanvas ??= flattenForJpeg(canvas);
  return jpegCanvas.toDataURL("image/jpeg", 0.34);
}

export async function prepareAvatarDataUrl(file: File): Promise<string> {
  if (!file.type.startsWith("image/")) {
    throw new Error("Please pick an image file (PNG, JPG, WebP, or GIF).");
  }
  if (file.size > MAX_RAW_UPLOAD_BYTES) {
    throw new Error("Image is too large (max 12 MB).");
  }
  const raw = await readFileAsDataUrl(file);
  if (typeof document === "undefined") {
    return raw;
  }
  try {
    const img = await loadImage(raw);
    const size = Math.min(img.naturalWidth || MAX_AVATAR_PX, img.naturalHeight || MAX_AVATAR_PX);
    const sx = Math.max(0, Math.floor(((img.naturalWidth || size) - size) / 2));
    const sy = Math.max(0, Math.floor(((img.naturalHeight || size) - size) / 2));
    const canvas = document.createElement("canvas");
    canvas.width = MAX_AVATAR_PX;
    canvas.height = MAX_AVATAR_PX;
    const ctx = canvas.getContext("2d");
    if (!ctx) return raw;
    ctx.drawImage(img, sx, sy, size, size, 0, 0, MAX_AVATAR_PX, MAX_AVATAR_PX);
    const encoded = encodeCanvas(canvas, MAX_AVATAR_DATA_URL_CHARS);
    if (encoded.length > MAX_AVATAR_DATA_URL_CHARS) {
      throw new Error("Could not compress this image small enough for an avatar.");
    }
    return encoded;
  } catch (err) {
    if (raw.length <= MAX_AVATAR_DATA_URL_CHARS && /^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(raw)) {
      return raw;
    }
    throw err instanceof Error ? err : new Error("Could not process this image.");
  }
}

export function isSupportedTextFile(file: File): boolean {
  if (file.type.startsWith("text/")) return true;
  if (
    file.type === "application/json" ||
    file.type === "application/xml" ||
    file.type === "application/javascript" ||
    file.type === "application/typescript" ||
    file.type === "application/x-yaml"
  ) {
    return true;
  }
  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  return TEXT_EXTENSIONS.has(ext);
}

export async function prepareChatAttachment(file: File): Promise<MessageAttachment> {
  if (file.size > MAX_RAW_UPLOAD_BYTES) {
    throw new Error(`"${file.name}" is too large (max 12 MB).`);
  }

  const ext = file.name.split(".").pop()?.toLowerCase() ?? "";
  const isImage =
    (file.type.startsWith("image/") && file.type !== "image/svg+xml") ||
    (!file.type && IMAGE_EXTENSIONS.has(ext));
  if (isImage) {
    const raw = await readFileAsDataUrl(file);
    let finalUrl = raw;
    if (typeof document !== "undefined") {
      try {
        const img = await loadImage(raw);
        const w = img.naturalWidth || MAX_IMAGE_EDGE_PX;
        const h = img.naturalHeight || MAX_IMAGE_EDGE_PX;
        const scale = Math.min(1, MAX_IMAGE_EDGE_PX / Math.max(w, h));
        const targetW = Math.max(1, Math.round(w * scale));
        const targetH = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement("canvas");
        canvas.width = targetW;
        canvas.height = targetH;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(img, 0, 0, targetW, targetH);
          finalUrl = encodeCanvas(canvas, MAX_IMAGE_DATA_URL_CHARS);
        }
      } catch {
        finalUrl = raw;
      }
    }
    if (
      finalUrl.length > MAX_IMAGE_DATA_URL_CHARS ||
      !/^data:image\/(?:jpeg|jpg|png|webp|gif);base64,/i.test(finalUrl)
    ) {
      throw new Error(`"${file.name}" could not be prepared. Try a PNG, JPG, or WebP image.`);
    }
    const mimeMatch = /^data:([^;]+);base64,/i.exec(finalUrl);
    return {
      kind: "image",
      name: file.name || "image.jpg",
      mimeType: mimeMatch?.[1] || file.type || "image/jpeg",
      dataUrl: finalUrl,
      sizeBytes: file.size,
    };
  }

  if (isSupportedTextFile(file)) {
    const rawText = await file.text();
    const truncated = rawText.length > MAX_TEXT_FILE_CHARS;
    const textContent = truncated
      ? `${rawText.slice(0, MAX_TEXT_FILE_CHARS)}\n\n[...truncated at 44 KB]`
      : rawText;
    return {
      kind: "text",
      name: file.name || "file.txt",
      mimeType: file.type || "text/plain",
      textContent,
      sizeBytes: file.size,
    };
  }

  throw new Error(
    `"${file.name}" isn't supported yet. Attach photos (PNG, JPG, WebP) or text/code/CSV/JSON/Markdown files.`,
  );
}

export function attachmentPayloadSize(att: MessageAttachment): number {
  return att.kind === "image" ? att.dataUrl.length : att.textContent.length;
}

export function formatBytes(bytes?: number): string {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}
