import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { blankPath, createDemoProject } from "../src/core/project/defaults";
import { MAX_WORKSPACE_FILE_BYTES, autosaveProjectFolder, openProjectFolder, openProjectFolderSource, ownProjectSource, writeProjectFolderBdx } from "../src/electron/projectFiles";
import { encodeProjectFile } from "../src/core/project/fileFormat";
import { binaryFileName } from "../src/core/export/robotBinary";

const directories: string[] = [];
async function folder() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-bdx-folder-"));
  directories.push(directory);
  await autosaveProjectFolder(directory, createDemoProject(), null);
  return directory;
}
const output = (fileName = "Test.bdx", content = "first") => ({ fileName, bytes: Buffer.from(content) });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(directories.splice(0).map((directory) => fs.rm(directory, { recursive: true, force: true })));
});

describe("folder BDX generation", () => {
  it("writes exact binary bytes only on explicit generation and preserves ownership across autosaves", async () => {
    const directory = await folder();
    expect((await fs.readdir(path.join(directory, "Paths"))).filter((name) => name.endsWith(".bdx"))).toEqual([]);
    const bytes = Buffer.from([0, 255, 128, 10]);
    await writeProjectFolderBdx(directory, [{ fileName: "Test.bdx", bytes }]);
    expect(await fs.readFile(path.join(directory, "Paths/Test.bdx"))).toEqual(bytes);
    await autosaveProjectFolder(directory, createDemoProject(), null);
    await writeProjectFolderBdx(directory, [output("Test.bdx", "new")]);
    expect(await fs.readFile(path.join(directory, "Paths/Test.bdx"), "utf8")).toBe("new");
  });

  it("preserves unrelated and externally changed outputs, including identical unrelated bytes", async () => {
    const directory = await folder();
    const destination = path.join(directory, "Paths/Test.bdx");
    await fs.writeFile(destination, "first");
    await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("unrelated or changed outside");
    await fs.rm(destination);
    await writeProjectFolderBdx(directory, [output()]);
    await fs.writeFile(destination, "external");
    await expect(writeProjectFolderBdx(directory, [output("Test.bdx", "new")])).rejects.toThrow("changed outside");
    expect(await fs.readFile(destination, "utf8")).toBe("external");
  });

  it("preflights every output before writing and retains saved source after a conflict", async () => {
    const directory = await folder();
    await fs.writeFile(path.join(directory, "Paths/Other.bdx"), "unrelated");
    const project = createDemoProject(); project.paths[0].name = "Latest edit";
    await autosaveProjectFolder(directory, project, null);
    await expect(writeProjectFolderBdx(directory, [output(), output("Other.bdx")])).rejects.toThrow("unrelated");
    await expect(fs.stat(path.join(directory, "Paths/Test.bdx"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await openProjectFolder(directory)).project?.paths[0].name).toBe("Latest edit");
  });

  it("rejects path traversal, duplicate names, and linked output files or directories", async () => {
    const directory = await folder(); const outside = await folder();
    await expect(writeProjectFolderBdx(directory, [output("../Escape.bdx")])).rejects.toThrow("plain .bdx filename");
    await expect(writeProjectFolderBdx(directory, [output(), output("test.BDX")])).rejects.toThrow("Duplicate");
    await fs.writeFile(path.join(outside, "Test.bdx"), "outside");
    await fs.symlink(path.join(outside, "Test.bdx"), path.join(directory, "Paths/Test.bdx"));
    await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("regular file");
    await fs.rm(path.join(directory, "Paths"), { recursive: true });
    await fs.symlink(outside, path.join(directory, "Paths"));
    await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("regular directory");
    expect(await fs.readFile(path.join(outside, "Test.bdx"), "utf8")).toBe("outside");
  });

  it("recovers interrupted output writes even after autosaving another source edit", async () => {
    const directory = await folder();
    await writeProjectFolderBdx(directory, [output(), output("Other.bdx")]);
    const rename = fs.rename.bind(fs); let fail = true;
    vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
      if (String(to).endsWith("Other.bdx") && fail) { fail = false; throw new Error("disk interrupted"); }
      return rename(from, to);
    });
    await expect(writeProjectFolderBdx(directory, [output("Test.bdx", "second"), output("Other.bdx", "second")])).rejects.toThrow("disk interrupted");
    await autosaveProjectFolder(directory, createDemoProject(), null);
    await writeProjectFolderBdx(directory, [output("Test.bdx", "third"), output("Other.bdx", "third")]);
    expect(await fs.readFile(path.join(directory, "Paths/Test.bdx"), "utf8")).toBe("third");
    expect(await fs.readFile(path.join(directory, "Paths/Other.bdx"), "utf8")).toBe("third");
    const manifest = JSON.parse(await fs.readFile(path.join(directory, ".bordeaux-workspace.json"), "utf8"));
    expect(manifest.pendingGeneratedFiles).toBeUndefined();
  });

  it("removes an old binary only after its replacement succeeds and preserves unrelated files", async () => {
    const directory = await folder();
    await writeProjectFolderBdx(directory, [output("Before.bdx")]);
    await fs.writeFile(path.join(directory, "Paths/Unrelated.bdx"), "keep");
    const link = fs.link.bind(fs); let fail = true;
    vi.spyOn(fs, "link").mockImplementation(async (from, to) => {
      if (String(to).endsWith("After.bdx") && fail) { fail = false; throw new Error("disk interrupted"); }
      return link(from, to);
    });
    await expect(writeProjectFolderBdx(directory, [output("After.bdx", "new")])).rejects.toThrow("disk interrupted");
    expect(await fs.readFile(path.join(directory, "Paths/Before.bdx"), "utf8")).toBe("first");
    await writeProjectFolderBdx(directory, [output("After.bdx", "new")]);
    await expect(fs.stat(path.join(directory, "Paths/Before.bdx"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await fs.readFile(path.join(directory, "Paths/After.bdx"), "utf8")).toBe("new");
    expect(await fs.readFile(path.join(directory, "Paths/Unrelated.bdx"), "utf8")).toBe("keep");
  });

  it("replaces case-only renamed outputs without removing the new binary", async () => {
    const directory = await folder();
    await writeProjectFolderBdx(directory, [output("CaseTest.bdx")]);
    await writeProjectFolderBdx(directory, [output("casetest.bdx", "new")]);
    expect((await fs.readdir(path.join(directory, "Paths"))).filter((file) => file.endsWith(".bdx"))).toEqual(["casetest.bdx"]);
    expect(await fs.readFile(path.join(directory, "Paths/casetest.bdx"), "utf8")).toBe("new");
  });

  it("serializes outputs with source autosaves and removes obsolete managed outputs", async () => {
    const directory = await folder(); const project = createDemoProject(); project.paths[0].name = "Next edit";
    await Promise.all([
      writeProjectFolderBdx(directory, [output()]),
      autosaveProjectFolder(directory, project, null),
      writeProjectFolderBdx(directory, [output("Test.bdx", "latest")]),
    ]);
    expect((await openProjectFolder(directory)).project?.paths[0].name).toBe("Next edit");
    await writeProjectFolderBdx(directory, []);
    await expect(fs.stat(path.join(directory, "Paths/Test.bdx"))).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("generates nothing when its ownership records would overfill a near-limit workspace", async () => {
    const directory = await folder(), workspace = path.join(directory, ".bordeaux-workspace.json");
    const project = createDemoProject();
    project.paths = [blankPath("One"), blankPath("Two"), blankPath("Three")];
    project.editor = { ...project.editor, activePathId: project.paths[0].id };
    const withPayload = (lengths: readonly number[]) => {
      const next = structuredClone(project);
      lengths.forEach((length, index) => { next.paths[index].markers = [{ id: `payload-${index}`, f: 0.5, name: "Payload", invocation: { commandId: "Payload", arguments: { blob: "x".repeat(length) } } }]; });
      return next;
    };
    await autosaveProjectFolder(directory, withPayload([0, 0, 0]), null);
    // Leave 8 KiB: enough for a few ownership records, not for hundreds.
    const total = MAX_WORKSPACE_FILE_BYTES - 8 * 1024 - (await fs.stat(workspace)).size, share = Math.floor(total / 3);
    await autosaveProjectFolder(directory, withPayload([total - 2 * share, share, share]), null);
    expect((await fs.stat(workspace)).size).toBe(MAX_WORKSPACE_FILE_BYTES - 8 * 1024);
    const saved = await fs.readFile(workspace);

    const many = Array.from({ length: 200 }, (_, index) => output(`Output ${index}.bdx`));
    await expect(writeProjectFolderBdx(directory, many)).rejects.toThrow(/^The project workspace would be 32\.\d MiB, over the 32 MiB limit/);
    expect((await fs.readFile(workspace)).equals(saved)).toBe(true);
    expect((await fs.readdir(path.join(directory, "Paths"))).filter((file) => file.endsWith(".bdx"))).toEqual([]);
    // A missing Paths folder is created only after the workspace records fit.
    await fs.rm(path.join(directory, "Paths"), { recursive: true });
    await expect(writeProjectFolderBdx(directory, many)).rejects.toThrow(/^The project workspace would be 32\.\d MiB/);
    await expect(fs.lstat(path.join(directory, "Paths"))).rejects.toMatchObject({ code: "ENOENT" });
    expect((await fs.readFile(workspace)).equals(saved)).toBe(true);

    await writeProjectFolderBdx(directory, [output()]);
    expect(await fs.readFile(path.join(directory, "Paths/Test.bdx"), "utf8")).toBe("first");
    expect((await openProjectFolder(directory)).project?.paths.map((item) => item.name)).toEqual(["One", "Two", "Three"]);
  }, 60_000);

  it("saves device-named paths under portable names next to their source mirrors", async () => {
    const directory = await folder(), project = createDemoProject();
    project.paths = [blankPath("CON"), blankPath("nul.txt"), blankPath("Console")];
    project.editor = { ...project.editor, activePathId: project.paths[0].id };
    await autosaveProjectFolder(directory, project, null);
    const names = project.paths.map((item) => binaryFileName(item.name));
    expect(names).toEqual(["_CON.bdx", "_nul.txt.bdx", "Console.bdx"]);
    await writeProjectFolderBdx(directory, names.map((name) => output(name, name)));
    expect((await fs.readdir(path.join(directory, "Paths"))).sort())
      .toEqual(["Console.bdx", "Console.path", "_CON.bdx", "_CON.path", "_nul.txt.bdx", "_nul.txt.path"]);
    expect(await fs.readFile(path.join(directory, "Paths/_CON.bdx"), "utf8")).toBe("_CON.bdx");
    expect((await openProjectFolder(directory)).project?.paths.map((item) => item.name)).toEqual(["CON", "nul.txt", "Console"]);

    // Device names are refused even from a caller that bypasses binaryFileName.
    for (const name of ["CON.bdx", "con.bdx", "COM1.bdx", "nul.txt.bdx", "LPT1 .bdx"]) {
      await expect(writeProjectFolderBdx(directory, [output(name)])).rejects.toThrow("plain .bdx filename");
    }
    await expect(writeProjectFolderBdx(directory, [output(`${"b".repeat(252)}.bdx`)])).rejects.toThrow("plain .bdx filename");
    expect((await fs.readdir(path.join(directory, "Paths"))).filter((file) => file.endsWith(".bdx")).sort()).toEqual(["Console.bdx", "_CON.bdx", "_nul.txt.bdx"]);
  });

  it("rejects device-name collisions and unrelated prefixed files instead of overwriting them", async () => {
    const directory = await folder(), project = createDemoProject();
    project.paths = [blankPath("CON"), blankPath("_CON"), blankPath("con")];
    project.editor = { ...project.editor, activePathId: project.paths[0].id };
    await autosaveProjectFolder(directory, project, null);
    const sources = (await fs.readdir(path.join(directory, "Paths"))).sort();
    expect(sources).toEqual(["_CON (2).path", "_CON.path", "_con (3).path"]);

    const names = project.paths.map((item) => binaryFileName(item.name));
    expect(names).toEqual(["_CON.bdx", "_CON.bdx", "_con.bdx"]);
    await expect(writeProjectFolderBdx(directory, names.slice(0, 2).map((name) => output(name)))).rejects.toThrow("Duplicate BDX output filename: _CON.bdx");
    await expect(writeProjectFolderBdx(directory, [output(names[0]), output(names[2])])).rejects.toThrow("Duplicate BDX output filename: _con.bdx");
    expect((await fs.readdir(path.join(directory, "Paths"))).sort()).toEqual(sources);

    const unrelated = path.join(directory, "Paths/_CON.bdx");
    await fs.writeFile(unrelated, "made by hand");
    await expect(writeProjectFolderBdx(directory, [output(names[0])])).rejects.toThrow("unrelated or changed outside");
    expect(await fs.readFile(unrelated, "utf8")).toBe("made by hand");
  });
});

it("journals selected exports without removing sibling outputs or their pending ownership", async () => {
  const directory = await folder();
  await writeProjectFolderBdx(directory, [output("Selected.bdx", "old"), output("Sibling.bdx", "sibling")]);
  const workspace = path.join(directory, ".bordeaux-workspace.json"), state = JSON.parse(await fs.readFile(workspace, "utf8"));
  state.pendingGeneratedFiles = { "Paths/Pending.bdx": "a".repeat(64) }; await fs.writeFile(workspace, JSON.stringify(state));
  await writeProjectFolderBdx(directory, [output("Selected.bdx", "explicit")], { mode: "selected" });
  expect(await fs.readFile(path.join(directory, "Paths/Sibling.bdx"), "utf8")).toBe("sibling");
  const updated = JSON.parse(await fs.readFile(workspace, "utf8"));
  expect(updated.generatedFiles["Paths/Sibling.bdx"]).toBe(state.generatedFiles["Paths/Sibling.bdx"]);
  expect(updated.pendingGeneratedFiles).toEqual(state.pendingGeneratedFiles);
  await writeProjectFolderBdx(directory, [output("Selected.bdx", "next save"), output("Sibling.bdx", "sibling")]);
  expect(await fs.readFile(path.join(directory, "Paths/Selected.bdx"), "utf8")).toBe("next save");
});

it("leaves a newer legacy file for the next save instead of generating over it", async () => {
  const directory = await folder(), legacy = path.join(directory, "Old.bordeaux"), workspace = path.join(directory, ".bordeaux-workspace.json");
  const newer = createDemoProject(); newer.paths[0].name = "Newer";
  await fs.writeFile(legacy, encodeProjectFile(newer).contents);
  await fs.writeFile(workspace, JSON.stringify({ ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy }));
  await fs.utimes(workspace, new Date(1_000_000), new Date(1_000_000));
  expect((await openProjectFolder(directory)).project?.paths[0].name).toBe("Newer");
  await expect(writeProjectFolderBdx(directory, [output()], { mode: "selected" })).rejects.toThrow("Old.bordeaux has newer changes");
  expect((await openProjectFolder(directory)).project?.paths[0].name).toBe("Newer");
});

it("never deletes a legacy file whose edits the saved project did not come from", async () => {
  const directory = await folder(), legacy = path.join(directory, "Old.bordeaux"), workspace = path.join(directory, ".bordeaux-workspace.json");
  const newer = createDemoProject(); newer.paths[0].name = "Newer";
  await fs.writeFile(legacy, encodeProjectFile(newer).contents);
  await fs.writeFile(workspace, JSON.stringify({ ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy }));
  await fs.utimes(workspace, new Date(1_000_000), new Date(1_000_000));
  await openProjectFolder(directory);
  // A checkout or sync touches the workspace, so the folder now opens its contents instead.
  await fs.utimes(workspace, new Date(Date.now() + 60_000), new Date(Date.now() + 60_000));
  const opened = await openProjectFolderSource(directory);
  expect(opened.project?.paths[0].name).not.toBe("Newer");
  await autosaveProjectFolder(opened.sourceEvidence.identity.folderPath, opened.project, opened.projectPath && path.join(opened.sourceEvidence.identity.folderPath, path.basename(opened.projectPath)),
    { folderIdentity: opened.sourceEvidence.identity, sourceOwner: ownProjectSource(opened.sourceEvidence) });
  expect(await fs.readFile(legacy, "utf8")).toBe(encodeProjectFile(newer).contents);
});

it("keeps a workspace edited outside Bordeaux while BDX files are written", async () => {
  const directory = await folder(), workspace = path.join(directory, ".bordeaux-workspace.json"), rename = fs.rename.bind(fs);
  await writeProjectFolderBdx(directory, [output("Test.bdx", "before")]);
  let edited = "";
  vi.spyOn(fs, "rename").mockImplementation(async (from, to) => {
    await rename(from, to);
    if (edited || !String(to).endsWith("Test.bdx")) return;
    const raw = JSON.parse(await fs.readFile(workspace, "utf8")); raw.project.paths[0].name = "Outside";
    edited = JSON.stringify(raw); await fs.writeFile(workspace, edited);
  });
  await expect(writeProjectFolderBdx(directory, [output("Test.bdx", "after")])).rejects.toThrow("source changed while writing");
  expect(edited).not.toBe("");
  expect(await fs.readFile(workspace, "utf8")).toBe(edited);
});

/** Runs `edit` as soon as the temporary file for the `nth` workspace replacement is written, just before it is renamed. */
function editDuringWorkspaceWrite(nth: number, edit: () => Promise<void>) {
  const write = fs.writeFile.bind(fs) as typeof fs.writeFile; let seen = 0;
  vi.spyOn(fs, "writeFile").mockImplementation(async (file, data, options) => {
    await write(file, data, options);
    if (/^\.\.bordeaux-workspace\.json\..+\.tmp$/.test(path.basename(String(file))) && ++seen === nth) await edit();
  });
  return () => seen;
}

it.each([["journal", 1], ["final", 2]])("keeps a workspace edited outside Bordeaux during the %s write", async (_name, nth) => {
  const directory = await folder(), workspace = path.join(directory, ".bordeaux-workspace.json");
  const raw = JSON.parse(await fs.readFile(workspace, "utf8")); raw.project.paths[0].name = "Outside";
  const seen = editDuringWorkspaceWrite(nth, async () => { await fs.rm(workspace); await fs.appendFile(workspace, JSON.stringify(raw)); });
  await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("source changed while writing");
  expect(seen()).toBe(nth);
  expect(await fs.readFile(workspace, "utf8")).toBe(JSON.stringify(raw));
});

it.each([["journal", 1], ["final", 2]])("still opens a legacy file edited during the %s write", async (_name, nth) => {
  const directory = await folder(), legacy = path.join(directory, "Old.bordeaux"), workspace = path.join(directory, ".bordeaux-workspace.json");
  const newer = createDemoProject(); newer.paths[0].name = "Newer";
  await fs.appendFile(legacy, encodeProjectFile(createDemoProject()).contents);
  await fs.utimes(legacy, new Date(1_000_000), new Date(1_000_000));
  await fs.writeFile(workspace, JSON.stringify({ ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy }));
  const seen = editDuringWorkspaceWrite(nth, async () => {
    await fs.rm(legacy); await fs.appendFile(legacy, encodeProjectFile(newer).contents);
    await fs.utimes(legacy, new Date(Date.now() + 1_000), new Date(Date.now() + 1_000));
  });
  await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("Old.bordeaux has newer changes");
  expect(seen()).toBe(nth);
  expect((await openProjectFolder(directory)).project?.paths[0].name).toBe("Newer");
});

it("keeps a legacy file that differs from the saved project only by its title", async () => {
  const directory = await folder(), legacy = path.join(directory, "Old.bordeaux"), workspace = path.join(directory, ".bordeaux-workspace.json");
  const raw = JSON.parse(await fs.readFile(workspace, "utf8")), titled = encodeProjectFile({ ...raw.project, name: "Its own title" }).contents;
  await fs.writeFile(legacy, titled);
  await fs.writeFile(workspace, JSON.stringify({ ...raw, projectPath: legacy }));
  await fs.utimes(legacy, new Date(1_000_000), new Date(1_000_000));
  const opened = await openProjectFolderSource(directory), root = opened.sourceEvidence.identity.folderPath;
  expect(opened.projectPath && path.basename(opened.projectPath)).toBe(".bordeaux-workspace.json");
  await autosaveProjectFolder(root, opened.project, path.join(root, path.basename(opened.projectPath!)), { folderIdentity: opened.sourceEvidence.identity, sourceOwner: ownProjectSource(opened.sourceEvidence) });
  expect(await fs.readFile(legacy, "utf8")).toBe(titled);
});

it.each([["journal", 1], ["final", 2]])("keeps an outside workspace edit during the %s legacy identity check", async (_name, nth) => {
  const directory = await fs.realpath(await folder()), legacy = path.join(directory, "Old.bordeaux");
  const workspace = path.join(directory, ".bordeaux-workspace.json");
  await fs.writeFile(legacy, encodeProjectFile(createDemoProject()).contents);
  await fs.utimes(legacy, new Date(1_000_000), new Date(1_000_000));
  const raw = { ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy };
  await fs.writeFile(workspace, JSON.stringify(raw));
  raw.project.paths[0].name = "Outside";
  const edited = JSON.stringify(raw);
  let writing = false;
  editDuringWorkspaceWrite(nth, async () => { writing = true; });
  const realpath = fs.realpath.bind(fs);
  vi.spyOn(fs, "realpath").mockImplementation(async (...args: Parameters<typeof fs.realpath>) => {
    const result = await realpath(...args);
    if (writing && args[0] === directory) { writing = false; await fs.writeFile(workspace, edited); }
    return result;
  });
  await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("source changed while writing");
  expect(await fs.readFile(workspace, "utf8")).toBe(edited);
});

it.each([["journal", 1, true], ["final", 2, true], ["journal", 1, false], ["final", 2, false]] as const)(
  "keeps an outside workspace edit during autosave %s (%i), with source owner=%s", async (_name, nth, owned) => {
    const directory = await fs.realpath(await folder()), workspace = path.join(directory, ".bordeaux-workspace.json");
    const opened = await openProjectFolderSource(directory);
    const raw = JSON.parse(await fs.readFile(workspace, "utf8")); raw.project.paths[0].name = "Outside";
    const edited = JSON.stringify(raw);
    editDuringWorkspaceWrite(nth, () => fs.writeFile(workspace, edited));
    const options = owned ? { sourceOwner: ownProjectSource(opened.sourceEvidence) } : {};
    await expect(autosaveProjectFolder(directory, opened.project, null, options)).rejects.toThrow("Project source changed on disk");
    expect(await fs.readFile(workspace, "utf8")).toBe(edited);
  });

it("checks the opened legacy file again just before writing the autosave journal", async () => {
  const directory = await fs.realpath(await folder()), workspace = path.join(directory, ".bordeaux-workspace.json");
  const legacy = path.join(directory, "Old.bordeaux");
  await fs.unlink(workspace);
  await fs.rm(path.join(directory, "Paths"), { recursive: true });
  await fs.rm(path.join(directory, "Routines"), { recursive: true });
  await fs.rm(path.join(directory, "Robots"), { recursive: true });
  await fs.writeFile(legacy, encodeProjectFile(createDemoProject()).contents);
  const opened = await openProjectFolderSource(directory);
  const outside = createDemoProject(); outside.paths[0].name = "Outside";
  const edited = encodeProjectFile(outside).contents;
  editDuringWorkspaceWrite(1, () => fs.writeFile(legacy, edited));
  await expect(autosaveProjectFolder(directory, opened.project, legacy, { sourceOwner: ownProjectSource(opened.sourceEvidence), legacyFile: legacy }))
    .rejects.toThrow("Project source changed on disk");
  expect(await fs.readFile(legacy, "utf8")).toBe(edited);
  await expect(fs.stat(workspace)).rejects.toMatchObject({ code: "ENOENT" });
});

it("compares later legacy edits to the workspace before the BDX journal", async () => {
  const directory = await folder(), workspace = path.join(directory, ".bordeaux-workspace.json"), legacy = path.join(directory, "Old.bordeaux");
  const edited = createDemoProject(); edited.paths[0].name = "Newer legacy";
  await fs.writeFile(legacy, encodeProjectFile(createDemoProject()).contents);
  await fs.utimes(legacy, new Date(1_000_000), new Date(1_000_000));
  await fs.writeFile(workspace, JSON.stringify({ ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy }));
  await fs.utimes(workspace, new Date(2_000_000), new Date(2_000_000));
  editDuringWorkspaceWrite(2, async () => {
    await fs.writeFile(legacy, encodeProjectFile(edited).contents);
    await fs.utimes(legacy, new Date(3_000_000), new Date(3_000_000));
  });
  await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("Old.bordeaux has newer changes");
});

it("does not create Paths when the legacy project is newer", async () => {
  const directory = await folder(), workspace = path.join(directory, ".bordeaux-workspace.json"), legacy = path.join(directory, "Old.bordeaux");
  await fs.writeFile(legacy, encodeProjectFile(createDemoProject()).contents);
  await fs.writeFile(workspace, JSON.stringify({ ...JSON.parse(await fs.readFile(workspace, "utf8")), projectPath: legacy }));
  await fs.utimes(workspace, new Date(1_000_000), new Date(1_000_000));
  const paths = path.join(directory, "Paths");
  await fs.rm(paths, { recursive: true });
  await expect(writeProjectFolderBdx(directory, [output()])).rejects.toThrow("Old.bordeaux has newer changes");
  await expect(fs.stat(paths)).rejects.toMatchObject({ code: "ENOENT" });
});
