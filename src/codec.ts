// The disk naming of Studio's Script Sync, and the rules for names that can round-trip through it.
import crypto from "node:crypto";

export type Kind = "Folder" | "Module" | "Server" | "Client" | "Legacy" | "Plugin" | "Local";
export type ScriptKind = Exclude<Kind, "Folder">;

export const KINDS: readonly Kind[] = ["Folder", "Module", "Server", "Client", "Legacy", "Plugin", "Local"];

const SUFFIX: Record<ScriptKind, string> = {
  Module: "",
  Server: ".server",
  Client: ".client",
  Legacy: ".legacy",
  Plugin: ".plugin",
  Local: ".local",
};
const BY_SUFFIX: Record<string, ScriptKind> = {
  ".server": "Server",
  ".client": "Client",
  ".legacy": "Legacy",
  ".plugin": "Plugin",
  ".local": "Local",
};

export const TEMP_PREFIX = "~tether-";

export function isKind(value: unknown): value is Kind {
  return typeof value === "string" && (KINDS as readonly string[]).includes(value);
}

export function isScript(kind: Kind): kind is ScriptKind {
  return kind !== "Folder";
}

/** `PartyManager.luau` → Module "PartyManager"; null for anything that is not a script file. */
export function decodeFileName(fileName: string): { name: string; kind: ScriptKind } | null {
  const match = /^(.*)\.luau?$/.exec(fileName);
  if (!match) return null;
  let base = match[1];
  let kind: ScriptKind = "Module";
  const dot = base.lastIndexOf(".");
  if (dot > 0) {
    const suffixKind = BY_SUFFIX[base.slice(dot)];
    if (suffixKind) {
      kind = suffixKind;
      base = base.slice(0, dot);
    }
  }
  if (base === "") return null;
  return { name: base, kind };
}

export function encodeFileName(name: string, kind: ScriptKind): string {
  return `${name}${SUFFIX[kind]}.luau`;
}

export function initFileName(kind: ScriptKind): string {
  return encodeFileName("init", kind);
}

/** The init file's kind when `fileName` is one (`init.luau`, `init.server.luau`, ...). */
export function initKind(fileName: string): ScriptKind | null {
  const decoded = decodeFileName(fileName);
  return decoded && decoded.name.toLowerCase() === "init" ? decoded.kind : null;
}

const INVALID_CHARS = /[<>:"/\\|?*\u0000-\u001f\u007f]/;
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Why `name` cannot sync as `kind`, or null when it round-trips through the disk unchanged. */
export function nameProblem(name: string, kind: Kind): string | null {
  if (typeof name !== "string" || name === "") return "empty name";
  if (Buffer.byteLength(name, "utf8") > 100) return "name longer than 100 characters"; // bytes, as Luau's # counts
  if (INVALID_CHARS.test(name)) return "a character Windows does not allow in file names";
  if (/[. ]$/.test(name)) return "ends with a dot or a space";
  if (name.startsWith(".")) return "starts with a dot";
  if (name.startsWith(TEMP_PREFIX)) return `starts with ${TEMP_PREFIX}`;
  if (RESERVED.test(name)) return "a name Windows reserves";
  if (name.toLowerCase() === "init") return "init is the name of a script's own file";
  if (isScript(kind)) {
    const back = decodeFileName(encodeFileName(name, kind));
    if (!back || back.name !== name || back.kind !== kind) return "ends with a suffix that would read back as another kind";
  }
  return null;
}

export function normalizeSource(text: string): string {
  return (text.charCodeAt(0) === 0xfeff ? text.slice(1) : text).replace(/\r\n/g, "\n");
}

export function detectEol(text: string): "lf" | "crlf" {
  return text.includes("\r\n") ? "crlf" : "lf";
}

export function toDisk(source: string, eol: "lf" | "crlf"): string {
  return eol === "crlf" ? source.replace(/\n/g, "\r\n") : source;
}

/** The hash both sides agree on: sha1 of the LF-normalised source, 16 hex characters. */
export function hashSource(source: string): string {
  return crypto.createHash("sha1").update(source, "utf8").digest("hex").slice(0, 16);
}

/** Script Sync's class and RunContext for a kind, as the plugin applies it. */
export function classOf(kind: Kind): { className: string; runContext?: string } {
  switch (kind) {
    case "Folder":
      return { className: "Folder" };
    case "Module":
      return { className: "ModuleScript" };
    case "Local":
      return { className: "LocalScript" };
    default:
      return { className: "Script", runContext: kind };
  }
}
