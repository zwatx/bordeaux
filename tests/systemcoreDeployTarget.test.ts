import { execFileSync } from "node:child_process";
import { constants } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { findSystemcoreRoot, iniValue, LOCAL_INI, readDeployTarget, SHARED_INI, withIniValue, writeDeployTarget } from "../src/electron/systemcoreDeployTarget";

const roots: string[] = [];
async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-deploy-"));
  roots.push(root);
  return { root, local: path.join(root, LOCAL_INI), shared: path.join(root, SHARED_INI) };
}
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true })));
});

const target = (ini: string) => iniValue(ini, "robot", "target");
const edit = (ini: string, host = "new.local") => withIniValue(ini, "robot", "target", host);
const writeTarget = (root: string, host = "new.local") => writeDeployTarget(root, host, () => true);

it("reads the first matching mixed-case key, preserving the script's comment and quote rules", () => {
  const ini = '# [robot]\r\ntarget = other\n[RoBoT]\r\n\t# target = nope\n\t; target = nope\r\n[AUTH]\nkey = local\n[ROBOT]\n\tTaRgEt \t=\t"old.local" \t# comment\r\ntarget = duplicate';
  expect(target(ini)).toBe("old.local");
  expect(target("[robot]\ntarget = before#after")).toBe("before#after");
  expect(edit(ini)).toBe(ini.replace('"old.local"', '"new.local"'));
});

it("keeps the target line's spaces, comment and ending when filling an empty value", () => {
  expect(edit("[robot]\r\n  TARGET = \t# private\n[auth]")).toBe("[robot]\r\n  TARGET =new.local \t# private\n[auth]");
  expect(edit("[robot]\ntarget = old.local \t")).toBe("[robot]\ntarget = new.local \t");
});

it("inserts missing keys or sections with the existing newline and preserves mixed endings", () => {
  expect(edit("[robot]\r\n[auth]\nkey = preserved\r\n")).toBe("[robot]\r\ntarget = new.local\r\n[auth]\nkey = preserved\r\n");
  expect(edit("[auth]\nkey = preserved\r\n")).toBe("[auth]\nkey = preserved\r\n\n[robot]\ntarget = new.local\n");
  expect(edit("[robot]")).toBe("[robot]\ntarget = new.local\n");
});

it("leaves BOM and NBSP intact and recognizes only spaces and tabs as INI padding", () => {
  expect(target("\uFEFF[robot]\ntarget = hidden\n")).toBe("");
  expect(target("\u00A0[robot]\ntarget = hidden\n")).toBe("");
  expect(target("[robot]\n\u00A0target = hidden\n")).toBe("");
  expect(target("[robot]\n\uFEFFtarget = hidden\n")).toBe("");
  expect(target("[robot]\ntarget = \t\u00A0host\u00A0 \t")).toBe("\u00A0host\u00A0");
  expect(target("[robot]\ntarget = \uFEFFhost")).toBe("\uFEFFhost");
  expect(edit("\uFEFF[robot]\ntarget = hidden\n")).toBe("\uFEFF[robot]\ntarget = hidden\n\n[robot]\ntarget = new.local\n");
});

it("finds the nearest systemcore root, skips nonfiles and returns null when there is no shared file", async () => {
  const { root, shared } = await fixture();
  const nested = path.join(root, "commands"), file = path.join(nested, "Robot.lvproj");
  await fs.mkdir(nested);
  expect(await findSystemcoreRoot(file)).toBeNull();
  await fs.writeFile(shared, "[robot]\ntarget = team.local");
  expect(await findSystemcoreRoot(file)).toBe(root);
  const closer = path.join(nested, SHARED_INI);
  await fs.mkdir(closer);
  expect(await findSystemcoreRoot(file)).toBe(root);
  await fs.rmdir(closer);
  await fs.writeFile(closer, "");
  expect(await findSystemcoreRoot(file)).toBe(nested);
});

it("falls back to the shared file while the local file does not set a target", async () => {
  const { root, shared, local } = await fixture();
  const ini = "[robot]\ntarget = team.local\n";
  await fs.writeFile(shared, ini);
  expect(await readDeployTarget(root)).toEqual({ target: "team.local", file: shared });
  await fs.writeFile(local, "[auth]\nkey = secret\n[robot]\ntarget = \"\"\n");
  expect(await readDeployTarget(root)).toEqual({ target: "team.local", file: shared });
  await writeTarget(root);
  expect(await readDeployTarget(root)).toEqual({ target: "new.local", file: local });
  expect(await fs.readFile(local, "utf8")).toBe("[auth]\nkey = secret\n[robot]\ntarget = \"new.local\"\n");
  expect(await fs.readFile(shared, "utf8")).toBe(ini);
});

it("creates a local override from scratch and brackets IPv6 exactly once", async () => {
  const { root, local } = await fixture();
  await writeTarget(root, "fe80::1");
  expect(await fs.readFile(local, "utf8")).toBe("[robot]\ntarget = [fe80::1]\n");
  const rename = vi.spyOn(fs, "rename");
  await writeTarget(root, "fe80::1");
  expect(rename).not.toHaveBeenCalled();
  await writeTarget(root, "[2001:db8::2]");
  expect(await readDeployTarget(root)).toEqual({ target: "[2001:db8::2]", file: local });
});

it("preserves a BOM byte for byte while adding a recognized section", async () => {
  const { root, local } = await fixture();
  const ini = "\uFEFF[robot]\r\ntarget = hidden\r\n";
  await fs.writeFile(local, ini);
  expect(await readDeployTarget(root)).toBeNull();
  await writeTarget(root);
  expect(await fs.readFile(local)).toEqual(Buffer.from(ini + "\r\n[robot]\r\ntarget = new.local\r\n"));
});

it.skipIf(process.platform === "win32")("preserves existing permission bits, including bits masked on creation", async () => {
  const { root, local } = await fixture();
  await fs.writeFile(local, "[auth]\nkey = secret\n", { mode: 0o600 });
  const writeFile = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    expect(options).toMatchObject({ mode: 0o620 });
    await writeFile(file, data, options);
    await fs.chmod(String(file), 0o600);
  });
  await fs.chmod(local, 0o620);
  await writeTarget(root);
  expect((await fs.stat(local)).mode & 0o777).toBe(0o620);
  expect(await fs.readFile(local, "utf8")).toContain("[auth]\nkey = secret\n");
});

it.skipIf(process.platform === "win32")("refuses to replace a read-only local file while still reading it", async () => {
  const { root, local } = await fixture();
  await fs.writeFile(local, "[robot]\ntarget = old.local\n");
  await fs.chmod(local, 0o444);
  await expect(writeTarget(root)).rejects.toThrow("read-only");
  expect(await readDeployTarget(root)).toEqual({ target: "old.local", file: local });
});

it("checks whether the local override is writable", async () => {
  const { root, local } = await fixture();
  await fs.writeFile(local, "[robot]\ntarget = old.local\n");
  vi.spyOn(fs, "access").mockRejectedValue(Object.assign(new Error("denied"), { code: "EACCES" }));
  await expect(writeTarget(root)).rejects.toMatchObject({ code: "EACCES" });
  expect(await readDeployTarget(root)).toEqual({ target: "old.local", file: local });
});

it.skipIf(process.platform === "win32")("reads but refuses to replace a symlink, including a dangling one", async () => {
  const { root, local, shared } = await fixture();
  await fs.writeFile(shared, "[robot]\ntarget = linked.local\n");
  await fs.symlink(shared, local);
  expect(await readDeployTarget(root)).toEqual({ target: "linked.local", file: local });
  await expect(writeTarget(root)).rejects.toThrow(/^The file is a symbolic link\.$/);
  await fs.unlink(shared);
  await expect(writeTarget(root)).rejects.toThrow(/^The file is a symbolic link\.$/);
  expect(await fs.readlink(local)).toBe(shared);
});

it.skipIf(process.platform === "win32")("never blocks on a FIFO while finding, reading or writing the INI", async () => {
  const { root, local, shared } = await fixture();
  execFileSync("mkfifo", [shared, local]);
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementation((file, flags, mode) => {
    if (!(Number(flags) & constants.O_NONBLOCK)) throw new Error("Opening a FIFO must use O_NONBLOCK.");
    return open(file, flags, mode);
  });
  expect(await findSystemcoreRoot(path.join(root, "Robot.lvproj"))).toBeNull();
  expect(await readDeployTarget(root)).toEqual({ problem: "Couldn’t read systemcore.local.ini. The file must be a regular file." });
  await expect(writeTarget(root)).rejects.toThrow("regular file");
});

it("keeps text in any encoding byte for byte", async () => {
  const { root, local } = await fixture();
  // "José" in Windows-1252, after the target and in another setting.
  const ini = (host: string) => Buffer.from(`[robot]\ntarget = ${host} ; Jos\xe9\n[auth]\nkey = C:\\Jos\xe9\\id\n`, "latin1");
  await fs.writeFile(local, ini("old.local"));
  expect(await readDeployTarget(root)).toEqual({ target: "old.local", file: local });
  await writeTarget(root);
  expect(await fs.readFile(local)).toEqual(ini("new.local"));
});

it("does not fall back to the shared target when the local file cannot be read", async () => {
  const { root, local, shared } = await fixture();
  await fs.writeFile(shared, "[robot]\ntarget = team.local\n");
  await fs.writeFile(local, "[robot]\ntarget = actual.local\n#".padEnd(64 * 1024 + 1, "a"));
  expect(await readDeployTarget(root)).toEqual({ problem: "Couldn’t read systemcore.local.ini. The file exceeds 64 KiB." });
});

it("accepts the same target written by another request meanwhile", async () => {
  const { root, local } = await fixture();
  await Promise.all([writeTarget(root), writeTarget(root)]);
  expect(await fs.readFile(local, "utf8")).toBe("[robot]\ntarget = new.local\n");
  expect(await fs.readdir(root)).toEqual([LOCAL_INI]);
});

it("caps both read and update size at 64 KiB", async () => {
  const { root, local } = await fixture();
  const prefix = "[robot]\ntarget = a\n#";
  await fs.writeFile(local, prefix.padEnd(64 * 1024, "a"));
  expect(await readDeployTarget(root)).toEqual({ target: "a", file: local });
  await expect(writeTarget(root)).rejects.toThrow("updated file would exceed 64 KiB");
  await fs.writeFile(local, prefix.padEnd(64 * 1024 + 1, "a"));
  expect(await readDeployTarget(root)).toEqual({ problem: "Couldn’t read systemcore.local.ini. The file exceeds 64 KiB." });
  await expect(writeTarget(root)).rejects.toThrow("file exceeds 64 KiB");
});

it.each(["edit", "create", "remove"] as const)("keeps a concurrent %s of the local file before replacement", async (change) => {
  const { root, local } = await fixture();
  const concurrent = "[robot]\ntarget = edited.local\n";
  if (change !== "create") await fs.writeFile(local, "[robot]\ntarget = before.local\n");
  const writeFile = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
    await writeFile(...args);
    if (change === "remove") await fs.unlink(local);
    else await writeFile(local, concurrent);
  });
  await expect(writeTarget(root)).rejects.toThrow("changed while Bordeaux was updating");
  expect(await fs.readdir(root)).toEqual(change === "remove" ? [] : [LOCAL_INI]);
  if (change !== "remove") expect(await fs.readFile(local, "utf8")).toBe(concurrent);
});

it.skipIf(process.platform === "win32")("will not open a symlink substituted between lstat and open", async () => {
  const { root, local, shared } = await fixture();
  await fs.writeFile(local, "");
  await fs.writeFile(shared, "");
  const open = fs.open;
  vi.spyOn(fs, "open").mockImplementationOnce(async (...args) => {
    await fs.unlink(local);
    await fs.symlink(shared, local);
    return open(...args);
  });
  await expect(writeTarget(root)).rejects.toMatchObject({ code: "ELOOP" });
  expect(await fs.readlink(local)).toBe(shared);
});

it.skipIf(process.platform === "win32")("keeps a permission change made while preparing the override", async () => {
  const { root, local } = await fixture();
  await fs.writeFile(local, "[robot]\ntarget = old.local\n", { mode: 0o600 });
  const writeFile = fs.writeFile;
  vi.spyOn(fs, "writeFile").mockImplementation(async (...args) => {
    await writeFile(...args);
    await fs.chmod(local, 0o640);
  });
  await expect(writeTarget(root)).rejects.toThrow("changed while Bordeaux was updating");
  expect((await fs.stat(local)).mode & 0o777).toBe(0o640);
});
