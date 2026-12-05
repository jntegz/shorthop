// File links: a short link that serves an uploaded file (a PDF, a deck, a menu)
// from R2 instead of redirecting. The rules shared by the Worker and the admin;
// storage and serving are in src/worker/files.ts.

/** A link's file, as links.file holds it (JSON). */
export interface LinkFile {
  /** The upload's random key; the bytes are in R2 under "files/<key>". */
  key: string;
  /** What visitors see and save it as. */
  name: string;
  /** From the uploaded name's extension, never from what the uploader claimed. */
  type: string;
  size: number;
  /** Save it instead of opening it in the browser. Types a browser can't safely show are always saved. */
  download: boolean;
}

/** Where files are served, on every short domain: "/_f/<slug>/<signature>/<name>". Slugs never start with "_". */
export const FILE_PATH = "/_f/";
/** Cloudflare takes request bodies up to 100 MB on its Free and Pro plans (counted in millions of bytes). */
export const FILE_MAX_BYTES = 95 * 1024 * 1024;
export const FILE_NAME_MAX = 120;
export const FILE_KEY_RE = /^[a-z0-9]{24}$/;

/** All files together, until someone changes it: under R2's 10 GB free allowance, with room for weekly backups. */
export const FILES_LIMIT_DEFAULT_GB = 8;
export const FILES_LIMIT_MAX_GB = 1000;
export const GB = 1024 ** 3;

const UNKNOWN_TYPE = "application/octet-stream";

/**
 * Types a browser may open on the short domain, which can also be the admin's:
 * nothing here can run a script there. HTML, SVG and XML aren't in the list on
 * purpose, and neither is anything unknown: those are saved, as plain bytes.
 */
const INLINE: Record<string, string> = {
  pdf: "application/pdf",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  m4a: "audio/mp4",
  wav: "audio/wav",
  ogg: "audio/ogg",
  txt: "text/plain; charset=utf-8",
};

/** Always saved, but named, so phones know which app opens them. */
const SAVED: Record<string, string> = {
  doc: "application/msword",
  docx: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  xls: "application/vnd.ms-excel",
  xlsx: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ppt: "application/vnd.ms-powerpoint",
  pptx: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  odt: "application/vnd.oasis.opendocument.text",
  ods: "application/vnd.oasis.opendocument.spreadsheet",
  odp: "application/vnd.oasis.opendocument.presentation",
  epub: "application/epub+zip",
  zip: "application/zip",
  csv: "text/csv; charset=utf-8",
  ics: "text/calendar; charset=utf-8",
  vcf: "text/vcard; charset=utf-8",
};

const INLINE_TYPES: ReadonlySet<string> = new Set(Object.values(INLINE));

export function fileType(name: string): string {
  const ext = /\.([a-z0-9]{1,8})$/i.exec(name)?.[1]?.toLowerCase() ?? "";
  return (Object.hasOwn(INLINE, ext) && INLINE[ext]) || (Object.hasOwn(SAVED, ext) && SAVED[ext]) || UNKNOWN_TYPE;
}

/** Whether a browser may show this type itself. */
export const opensInBrowser = (type: string): boolean => INLINE_TYPES.has(type);

/**
 * A file name that is safe in a URL, a header and any file system: no path, no
 * control or invisible direction characters ("fdp.exe" must not read as
 * "exe.pdf"), at most FILE_NAME_MAX characters with its extension kept. Null
 * when nothing is left.
 */
export function cleanFileName(raw: string): string | null {
  const name = raw
    .normalize("NFC")
    .split(/[/\x5c]/) // "/" or "\"
    .at(-1)!
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "")
    .replace(/[<>:"|?*]/g, "-")
    .replace(/\s+/g, " ")
    .replace(/^[. ]+|[. ]+$/g, "");
  if (!name) return null;
  const chars = [...name];
  if (chars.length <= FILE_NAME_MAX) return name;
  const ext = /\.[A-Za-z0-9]{1,8}$/.exec(name)?.[0] ?? "";
  return chars.slice(0, FILE_NAME_MAX - ext.length).join("").trimEnd() + ext;
}

/** links.file as stored; null for an ordinary link or a value that can't be read. */
export function parseFile(json: string | null | undefined): LinkFile | null {
  if (!json) return null;
  try {
    const f = JSON.parse(json) as Partial<LinkFile> | null;
    if (!f || typeof f.key !== "string" || !FILE_KEY_RE.test(f.key) || typeof f.name !== "string" || !f.name || typeof f.type !== "string" || !Number.isInteger(f.size) || f.size! < 1) return null;
    return { key: f.key, name: f.name, type: f.type, size: f.size!, download: f.download === true };
  } catch {
    return null;
  }
}

/** "740 KB", "2.4 MB" */
export function fileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} ${bytes === 1 ? "byte" : "bytes"}`;
  for (const [unit, size] of [["GB", GB], ["MB", 1024 ** 2]] as const) {
    if (bytes >= size) return `${(bytes / size).toFixed(bytes / size < 10 ? 1 : 0).replace(/\.0$/, "")} ${unit}`;
  }
  return `${Math.round(bytes / 1024)} KB`;
}
