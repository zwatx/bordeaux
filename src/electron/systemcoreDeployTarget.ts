import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { SystemcoreDeployTarget } from "../hosts/contract";

/*
 * LabVIEW's Tools > Systemcore deploy runs NI's systemcore-deploy script (ni/wpilib-labview). On every run it finds
 * the project root, the nearest folder at or above the .lvproj holding systemcore.ini, and deploys to `[robot] target`
 * from systemcore.local.ini (this computer's, ignored by git), else from systemcore.ini (the team's). Bordeaux writes
 * the local file so LabVIEW deploys to the robot Bordeaux pushes to. The readers here follow that script's ini_get.
 */

export const SHARED_INI = "systemcore.ini";
export const LOCAL_INI = "systemcore.local.ini";


const lines = (text: string) => text.split("\n").map((line) => line.replace(/\r$/, ""));
/** A header's section name, lowercased; null for other lines. Any line starting with `[` is a header, as in the script. */
const sectionName = (line: string) => /^[ \t]*\[/.test(line) ? line.replace(/^[ \t]*\[|\][ \t]*$/g, "").toLowerCase() : null;
const isComment = (line: string) => /^[ \t]*[;#]/.test(line);
/** The key of a `key = value` line, lowercased; null for anything else. */
const keyOf = (line: string) => isComment(line) || !line.includes("=") ? null : line.slice(0, line.indexOf("=")).trim().toLowerCase();

/** Index of the line holding `key` in the first `[section]` that has it, as systemcore-deploy reads it. -1 for none. */
function keyLine(all: string[], section: string, key: string): number {
  let inSection = false;
  for (const [index, line] of all.entries()) {
    if (isComment(line)) continue;
    const name = sectionName(line);
    if (name !== null) { inSection = name === section; continue; }
    if (inSection && keyOf(line) === key) return index;
  }
  return -1;
}

/** `key` from `[section]` of ini text, without inline comment or quotes. Empty when unset, as the script treats it. */
export function iniValue(text: string, section: string, key: string): string {
  const all = lines(text), index = keyLine(all, section.toLowerCase(), key.toLowerCase());
  if (index < 0) return "";
  const line = all[index];
  return line.slice(line.indexOf("=") + 1).replace(/[ \t]+[;#].*$/, "").trim().replace(/^"|"$/g, "");
}

/**
 * Ini text with `key = value` in `[section]`. It replaces the line the script would read, or adds the key under the
 * first `[section]` header, or appends the section. Every other line, comment and line ending stays as it was.
 */
export function withIniValue(text: string, section: string, key: string, value: string): string {
  const newline = text.includes("\r\n") ? "\r\n" : "\n";
  const all = text ? text.split("\n").map((line) => line.replace(/\r$/, "")) : [];
  const entry = `${key} = ${value}`;
  const existing = keyLine(all, section.toLowerCase(), key.toLowerCase());
  if (existing >= 0) all[existing] = entry;
  else {
    const header = all.findIndex((line) => !isComment(line) && sectionName(line) === section.toLowerCase());
    if (header >= 0) all.splice(header + 1, 0, entry);
    else {
      if (all.length && all.at(-1) === "") all.pop();
      all.push(...(all.length ? [""] : []), `[${section}]`, entry, "");
    }
  }
  return all.join(newline);
}

/** The systemcore-deploy project root for a linked .lvproj: the nearest folder at or above it with systemcore.ini. */
export async function findSystemcoreRoot(projectFile: string): Promise<string | null> {
  for (let folder = path.dirname(path.resolve(projectFile)); ; folder = path.dirname(folder)) {
    if (await fs.stat(path.join(folder, SHARED_INI)).then((stat) => stat.isFile(), () => false)) return folder;
    if (path.dirname(folder) === folder) return null;
  }
}

const readText = (file: string) => fs.readFile(file, "utf8").catch((error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return null;
  throw error;
});

/** The robot LabVIEW deploys `root` to: the local file's target, else the shared one's. Null when neither sets one. */
export async function readDeployTarget(root: string): Promise<SystemcoreDeployTarget | null> {
  for (const name of [LOCAL_INI, SHARED_INI]) {
    const file = path.join(root, name), text = await readText(file);
    const target = text === null ? "" : iniValue(text, "robot", "target");
    if (target) return { target, file };
  }
  return null;
}

/**
 * Makes LabVIEW deploy `root` to `host` by setting `[robot] target` in systemcore.local.ini, creating the file when
 * missing. Other settings there, such as `[auth] key`, stay. Returns whether the file changed.
 */
export async function writeDeployTarget(root: string, host: string): Promise<boolean> {
  const file = path.join(root, LOCAL_INI), current = await readText(file) ?? "";
  if (iniValue(current, "robot", "target") === host) return false;
  const temporary = path.join(root, `.${LOCAL_INI}.${randomUUID()}.tmp`);
  try {
    await fs.writeFile(temporary, withIniValue(current, "robot", "target", host), { encoding: "utf8", flag: "wx" });
    await fs.rename(temporary, file);
  } finally {
    await fs.rm(temporary, { force: true }).catch(() => undefined);
  }
  return true;
}
