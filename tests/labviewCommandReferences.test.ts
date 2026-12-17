import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { COMMAND_REFERENCES_MANIFEST, COMMAND_REFERENCES_VI, commandReferencesPaths, ensureLabviewCommandReferences } from "../src/electron/labviewCommandReferences";
import { eligibleLabviewLegacySource } from "../src/electron/labviewNiInspection";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => fs.rm(root, { recursive: true, force: true }))); });
async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-references-"))); roots.push(root);
  const project = path.join(root, "Robot.lvproj");
  await fs.mkdir(path.join(root, "Commands"));
  const wrappers = ["Commands/Calibrate_wrapper.vi", "Commands/Intake_wrapper.vi", "Shoot_wrapper.vi"].map(file => path.join(root, file));
  for (const wrapper of wrappers) await fs.writeFile(wrapper, "team wrapper bytes");
  const { vi: references, manifest } = commandReferencesPaths(project);
  const requests: Array<{ wrapperFiles: string[] }> = [];
  const adapter = vi.fn(async (requestFile: string, responseFile: string) => {
    const request = JSON.parse(await fs.readFile(requestFile, "utf8"));
    expect(request).toMatchObject({ schemaVersion: "bordeaux-ni-references/1", projectFile: project, referencesFile: references });
    expect(path.dirname(request.stagedFile)).toBe(root);
    requests.push(request);
    await fs.writeFile(request.stagedFile, "generated references: " + request.wrapperFiles.join("|"));
    await fs.writeFile(responseFile, JSON.stringify({ schemaVersion: request.schemaVersion, stagedFile: request.stagedFile, referenceCount: request.wrapperFiles.length }));
  });
  const guard = vi.fn(), available = async () => true;
  const run = (files: string[], run = adapter) => ensureLabviewCommandReferences(project, files, path.join(root, "cache"), guard, run, available);
  return { root, project, wrappers, references, manifest, adapter, requests, run };
}
const staging = async (root: string) => (await fs.readdir(root)).filter(name => name.startsWith(".bordeaux-references-"));

it("creates the references VI and an ownership manifest beside the project", async () => {
  const f = await fixture();
  expect(await f.run([f.wrappers[0]])).toEqual({ status: "created", file: f.references, references: 1 });
  expect(path.basename(f.references)).toBe(COMMAND_REFERENCES_VI); expect(path.basename(f.manifest)).toBe(COMMAND_REFERENCES_MANIFEST);
  expect(f.requests[0].wrapperFiles).toEqual([f.wrappers[0]]);
  expect(JSON.parse(await fs.readFile(f.manifest, "utf8"))).toMatchObject({ schemaVersion: "bordeaux-command-references/1", wrappers: ["Commands/Calibrate_wrapper.vi"] });
  expect(await staging(f.root)).toEqual([]); expect(await fs.readdir(path.join(f.root, "cache"))).toEqual([]);
});

it("adds new wrappers while keeping earlier references, and skips NI when already current", async () => {
  const f = await fixture();
  await f.run([f.wrappers[0]]);
  expect(await f.run([f.wrappers[2], f.wrappers[1]])).toEqual({ status: "updated", file: f.references, references: 3 });
  expect(f.requests[1].wrapperFiles).toEqual([f.wrappers[0], f.wrappers[1], f.wrappers[2]]);
  expect(await f.run([f.wrappers[1]])).toEqual({ status: "current", file: f.references, references: 3 });
  expect(f.adapter).toHaveBeenCalledTimes(2);
});

it("drops references to wrappers that no longer exist", async () => {
  const f = await fixture();
  await f.run([f.wrappers[0], f.wrappers[1]]);
  await fs.rm(f.wrappers[0]);
  expect(await f.run([f.wrappers[2]])).toMatchObject({ status: "updated", references: 2 });
  expect(JSON.parse(await fs.readFile(f.manifest, "utf8")).wrappers).toEqual(["Commands/Intake_wrapper.vi", "Shoot_wrapper.vi"]);
});

it("never replaces a references VI changed outside Bordeaux", async () => {
  const f = await fixture();
  await f.run([f.wrappers[0]]);
  await fs.writeFile(f.references, "team edited references");
  await expect(f.run([f.wrappers[1]])).rejects.toThrow("changed outside Bordeaux");
  expect(await fs.readFile(f.references, "utf8")).toBe("team edited references"); expect(f.adapter).toHaveBeenCalledOnce();
});

it("treats a references VI without a manifest as team-owned", async () => {
  const f = await fixture(); await fs.writeFile(f.references, "team references");
  await expect(f.run([f.wrappers[0]])).rejects.toThrow("changed outside Bordeaux");
  expect(await fs.readFile(f.references, "utf8")).toBe("team references"); expect(f.adapter).not.toHaveBeenCalled();
});

it("does not replace a references VI edited while NI was scripting", async () => {
  const f = await fixture(); await f.run([f.wrappers[0]]);
  const adapter = async (request: string, response: string) => { await f.adapter(request, response); await fs.writeFile(f.references, "edited during scripting"); };
  await expect(f.run([f.wrappers[1]], adapter)).rejects.toThrow("changed during update");
  expect(await fs.readFile(f.references, "utf8")).toBe("edited during scripting"); expect(await staging(f.root)).toEqual([]);
});

it("never replaces a references VI that appeared during creation", async () => {
  const f = await fixture();
  const adapter = async (request: string, response: string) => { await f.adapter(request, response); await fs.writeFile(f.references, "new team references"); };
  await expect(f.run([f.wrappers[0]], adapter)).rejects.toThrow("appeared during creation");
  expect(await fs.readFile(f.references, "utf8")).toBe("new team references");
  await expect(fs.stat(f.manifest)).rejects.toMatchObject({ code: "ENOENT" });
});

it("refuses an incomplete NI response and publishes nothing", async () => {
  const f = await fixture();
  const adapter = async (request: string, response: string) => { await f.adapter(request, response); const report = JSON.parse(await fs.readFile(response, "utf8")); report.referenceCount--; await fs.writeFile(response, JSON.stringify(report)); };
  await expect(f.run([f.wrappers[0], f.wrappers[1]], adapter)).rejects.toThrow("confirm every wrapper");
  await expect(fs.stat(f.references)).rejects.toMatchObject({ code: "ENOENT" }); expect(await staging(f.root)).toEqual([]);
});

it("does not publish after the linked project changes", async () => {
  const f = await fixture(); let current = true;
  const adapter = async (request: string, response: string) => { await f.adapter(request, response); current = false; };
  await expect(ensureLabviewCommandReferences(f.project, [f.wrappers[0]], path.join(f.root, "cache"), () => { if (!current) throw Error("stale context"); }, adapter, async () => true)).rejects.toThrow("stale context");
  await expect(fs.stat(f.references)).rejects.toMatchObject({ code: "ENOENT" });
});

it("skips without touching files when the native helper is not shipped or nothing is requested", async () => {
  const f = await fixture();
  expect(await ensureLabviewCommandReferences(f.project, [f.wrappers[0]], path.join(f.root, "cache"), vi.fn(), f.adapter, async () => false)).toEqual({ status: "skipped", reason: "helper" });
  expect(await f.run([])).toEqual({ status: "skipped", reason: "empty" });
  expect(f.adapter).not.toHaveBeenCalled(); await expect(fs.stat(f.references)).rejects.toMatchObject({ code: "ENOENT" });
});

it("requires every requested wrapper to exist and be a wrapper VI", async () => {
  const f = await fixture();
  await expect(f.run([path.join(f.root, "Missing_wrapper.vi")])).rejects.toThrow("wrapper is missing");
  await fs.writeFile(path.join(f.root, "Calibrate.vi"), "command");
  await expect(f.run([path.join(f.root, "Calibrate.vi")])).rejects.toThrow("must be VI files");
  expect(f.adapter).not.toHaveBeenCalled();
});

it("keeps the references VI out of command discovery", () => {
  const item = { name: COMMAND_REFERENCES_VI, type: "VI", target: "Robot", projectPath: `Robot/${COMMAND_REFERENCES_VI}`, file: COMMAND_REFERENCES_VI, status: "present" as const, origin: "autoFolder" as const };
  expect(eligibleLabviewLegacySource(item)).toBe(false);
});
