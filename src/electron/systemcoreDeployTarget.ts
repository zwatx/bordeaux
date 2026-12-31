import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import { isIPv6 } from "node:net";
import path from "node:path";
import type { SystemcoreDeployTarget } from "../hosts/contract";

/*
 * LabVIEW's Tools > Systemcore deploy finds the nearest systemcore.ini above the .lvproj and reads its robot target
 * from systemcore.local.ini first, then systemcore.ini. The readers here follow the script's ini_get.
 */

export const SHARED_INI = "systemcore.ini";
export const LOCAL_INI = "systemcore.local.ini";
const MAX_BYTES = 64 * 1024;

const lines = (text: string) => text ? text.split(/(?<=\n)/).map((line) => {
  const ending = line.match(/\r?\n$/)?.[0] ?? "";
  return { text: line.slice(0, line.length - ending.length), ending };
}) : [];
// The deploy script trims only spaces and tabs. A BOM before a section header stays unrecognized.
const trimIni = (text: string) => text.replace(/^[ \t]+|[ \t]+$/g, "");
const sectionName = (line: string) => /^[ \t]*\[/.test(line) ? line.replace(/^[ \t]*\[|\][ \t]*$/g, "").toLowerCase() : null;
const isComment = (line: string) => /^[ \t]*[;#]/.test(line);
const keyOf = (line: string) => isComment(line) || !line.includes("=") ? null : trimIni(line.slice(0, line.indexOf("="))).toLowerCase();
const inlineComment = /[ \t]+[;#].*$/s;

/** Index of the line holding the first matching key across sections of the same name. */
function keyLine(all: ReturnType<typeof lines>, section: string, key: string): number {
  let inSection = false;
  for (const [index, { text }] of all.entries()) {
    if (isComment(text)) continue;
    const name = sectionName(text);
    if (name !== null) { inSection = name === section; continue; }
    if (inSection && keyOf(text) === key) return index;
  }
  return -1;
}

export function iniValue(text: string, section: string, key: string): string {
  const all = lines(text), index = keyLine(all, section.toLowerCase(), key.toLowerCase());
  if (index < 0) return "";
  const line = all[index].text;
  return trimIni(line.slice(line.indexOf("=") + 1).replace(inlineComment, "")).replace(/^"|"$/g, "");
}

export function withIniValue(text: string, section: string, key: string, value: string): string {
  const all = lines(text), newline = all.find(line => line.ending)?.ending ?? "\n";
  const existing = keyLine(all, section.toLowerCase(), key.toLowerCase());
  if (existing >= 0) {
    const line = all[existing], equals = line.text.indexOf("=") + 1;
    const previous = line.text.slice(equals), comment = previous.match(inlineComment);
    const [, leading, oldValue, trailing] = /^([ \t]*)(.*?)([ \t]*)$/s.exec(previous.replace(inlineComment, ""))!;
    const quoted = oldValue.startsWith('"') && oldValue.endsWith('"');
    line.text = line.text.slice(0, equals) + leading + (quoted ? `"${value}"` : value) + trailing + (comment?.[0] ?? "");
  } else {
    const entry = { text: `${key} = ${value}`, ending: newline };
    const header = all.findIndex(line => sectionName(line.text) === section.toLowerCase());
    const before = all[header >= 0 ? header : all.length - 1];
    if (before && !before.ending) before.ending = newline;
    if (header >= 0) all.splice(header + 1, 0, entry);
    else {
      if (before?.text) all.push({ text: "", ending: newline });
      all.push({ text: `[${section}]`, ending: newline }, entry);
    }
  }
  return all.map(line => line.text + line.ending).join("");
}

/** The closest ancestor with a regular systemcore.ini. Stat never opens a special file. */
export async function findSystemcoreRoot(projectFile: string): Promise<string | null> {
  for (let folder = path.dirname(path.resolve(projectFile)); ; folder = path.dirname(folder)) {
    try {
      if ((await fs.stat(path.join(folder, SHARED_INI))).isFile()) return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (path.dirname(folder) === folder) return null;
  }
}

async function readIni(file: string, writing = false): Promise<{ bytes: Buffer; mode: number } | null> {
  try {
    if (writing && (await fs.lstat(file)).isSymbolicLink()) throw new Error("The file is a symbolic link.");
    const handle = await fs.open(file, constants.O_RDONLY | constants.O_NONBLOCK | (writing ? constants.O_NOFOLLOW ?? 0 : 0));
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) throw new Error("The file must be a regular file.");
      const mode = stat.mode & 0o7777;
      if (writing) {
        if (!(mode & 0o222)) throw new Error("The file is read-only.");
        await fs.access(file, constants.W_OK);
      }
      const bytes = Buffer.alloc(MAX_BYTES + 1);
      let length = 0;
      while (length < bytes.length) {
        const { bytesRead } = await handle.read(bytes, length, bytes.length - length, length);
        if (!bytesRead) break;
        length += bytesRead;
      }
      if (length > MAX_BYTES) throw new Error("The file exceeds 64 KiB.");
      return { bytes: bytes.subarray(0, length), mode };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

/** One character per byte, so text in any encoding is written back exactly as it was. */
const iniText = (bytes: Buffer) => bytes.toString("latin1");

export function deployTargetProblem(action: "read" | "update", name: string, error: unknown): string {
  const code = (error as NodeJS.ErrnoException)?.code;
  const detail = code === "EACCES" || code === "EPERM" || code === "EROFS" ? " Check its permissions."
    : error instanceof Error && !code ? ` ${error.message}` : "";
  return `Couldn’t ${action} ${name}.${detail}`;
}

export async function readDeployTarget(root: string): Promise<SystemcoreDeployTarget | null> {
  for (const name of [LOCAL_INI, SHARED_INI]) {
    const file = path.join(root, name);
    try {
      const ini = await readIni(file);
      const target = ini ? iniValue(iniText(ini.bytes), "robot", "target") : "";
      if (target) return { target, file };
    } catch (error) {
      // An unreadable local file may set the target, so the shared file's target could be wrong.
      return { problem: deployTargetProblem("read", name, error) };
    }
  }
  return null;
}

/** Updates the computer's local override after confirming the file and the caller's selection are still current. */
export async function writeDeployTarget(root: string, host: string, isCurrent: () => boolean): Promise<void> {
  const file = path.join(root, LOCAL_INI), original = await readIni(file, true);
  const current = original ? iniText(original.bytes) : "";
  const target = isIPv6(host) ? `[${host}]` : host;
  if (iniValue(current, "robot", "target") === target) return;
  const edited = Buffer.from(withIniValue(current, "robot", "target", target), "latin1");
  if (edited.length > MAX_BYTES) throw new Error("The updated file would exceed 64 KiB.");
  const temporary = path.join(root, `.${LOCAL_INI}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, edited, { flag: "wx", mode: original?.mode });
    if (original) await fs.chmod(temporary, original.mode);
    const latest = await readIni(file, true);
    if (latest && iniValue(iniText(latest.bytes), "robot", "target") === target) return;
    if (latest?.mode !== original?.mode || (latest && original && !latest.bytes.equals(original.bytes))) {
      throw new Error("The file changed while Bordeaux was updating it.");
    }
    if (isCurrent()) await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
}
