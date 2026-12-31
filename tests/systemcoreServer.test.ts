// The SystemCore server (src/hosts/systemcore/server.py) run on a temporary home and called over HTTP.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs/promises";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { binaryWriterFixture } from "./fixtures/binaryWriterFixture";
import { createSystemcoreHost } from "../src/hosts/systemcore/webHost";

const python = spawnSync("python3", ["--version"]).status === 0;
const sha256 = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");
const b64 = (data: string) => Buffer.from(data).toString("base64");

describe.skipIf(!python)("SystemCore server", () => {
  let server: ChildProcess, home: string, base: string, host: string;

  beforeAll(async () => {
    home = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-server-")));
    const port = await new Promise<number>((resolve) => {
      const probe = net.createServer().listen(0, "127.0.0.1", () => { const { port } = probe.address() as net.AddressInfo; probe.close(() => resolve(port)); });
    });
    host = `127.0.0.1:${port}`;
    base = `http://${host}`;
    await fs.mkdir(path.join(home, "static"));
    await fs.writeFile(path.join(home, "static", "index.html"), "<!doctype html>");
    server = spawn("python3", ["src/hosts/systemcore/server.py", "--host", "127.0.0.1", "--port", String(port), "--home", path.join(home, "robot"), "--static", path.join(home, "static")], { stdio: "ignore" });
    for (let attempt = 0; attempt < 100; attempt++) {
      if (await fetch(base + "/api/info").then((response) => response.ok, () => false)) return;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("server.py did not start");
  });
  afterAll(async () => {
    server?.kill();
    await fs.rm(home, { recursive: true, force: true });
  });

  const post = (route: string, body: unknown, headers: Record<string, string> = {}) => fetch(base + route, {
    method: "POST", body: JSON.stringify(body), headers: { "Content-Type": "application/json", Origin: base, ...headers } });
  const json = async (response: Response) => ({ status: response.status, body: await response.json() });

  it("refuses writes from another origin, without an origin, or as a form", async () => {
    expect((await post("/api/settings", { lastProject: "x" }, { Origin: "http://attacker.example" })).status).toBe(403);
    expect((await fetch(base + "/api/settings", { method: "POST", body: "{}", headers: { "Content-Type": "application/json" } })).status).toBe(403);
    expect((await post("/api/settings", {}, { "Content-Type": "text/plain" })).status).toBe(403);
  });

  it("refuses API requests addressed to a rebound name", async () => {
    const rebound = await new Promise<number>((resolve, reject) => {
      // fetch() won't override Host, so send the request by hand.
      const socket = net.connect(Number(host.split(":")[1]), "127.0.0.1", () => socket.write("GET /api/projects HTTP/1.1\r\nHost: attacker.example\r\nConnection: close\r\n\r\n"));
      let reply = "";
      socket.on("data", (chunk) => { reply += chunk; }).on("end", () => resolve(Number(reply.split(" ")[1]))).on("error", reject);
    });
    expect(rebound).toBe(403);
    expect((await fetch(base + "/api/projects")).status).toBe(200);
  });

  it("refuses a save that would overwrite a source file changed on the robot", async () => {
    const first = await json(await post("/api/commit", { name: "Team", create: true, expectedWorkspaceSha256: null, workspace: "{}",
      writes: [{ file: "Paths/Auto.path", base64: b64("v1"), expectedSha256: null }], removes: [] }));
    expect(first.status).toBe(200);
    const file = path.join(home, "robot", "projects", "Team", "Paths", "Auto.path");
    await fs.writeFile(file, "edited over ssh");
    const second = await json(await post("/api/commit", { name: "Team", create: false, expectedWorkspaceSha256: first.body.workspaceSha256, workspace: "{\"next\":1}",
      writes: [{ file: "Paths/Auto.path", base64: b64("v2"), expectedSha256: sha256("v1") }], removes: [] }));
    expect(second).toMatchObject({ status: 409, body: { error: expect.stringContaining("Paths/Auto.path changed on the robot") } });
    expect(second.body.error).toContain("Save copy");
    expect(await fs.readFile(file, "utf8")).toBe("edited over ssh");
    expect(await fs.readFile(path.join(home, "robot", "projects", "Team", ".bordeaux-workspace.json"), "utf8")).toBe("{}");
    // The remedy the message names: Save copy writes this version to a new project and leaves the robot's file alone.
    const copy = await post("/api/commit", { name: "Team copy", create: true, expectedWorkspaceSha256: null, workspace: "{\"next\":1}",
      writes: [{ file: "Paths/Auto.path", base64: b64("v2"), expectedSha256: null }], removes: [] });
    expect(copy.status).toBe(200);
    expect(await fs.readFile(file, "utf8")).toBe("edited over ssh");
  });

  it.each(["connection", "body", "different workspace", "conflict"])("handles an uncertain save (%s) using only the exact sent workspace", async kind => {
    const realFetch = fetch;
    const requested = vi.fn(async (route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers); headers.set("Origin", base);
      const response = await realFetch(base + route, { ...init, headers });
      if (route === "/api/commit" && drop) {
        drop = false;
        if (kind === "connection" || kind === "different workspace") {
          await response.arrayBuffer();
          if (kind === "different workspace") await fs.writeFile(workspace, original);
          throw new TypeError("Connection lost");
        }
        if (kind === "body") return { ok: true, json: async () => { throw new TypeError("Reply body lost"); } };
      }
      return response;
    });
    let drop = false, original: string;
    const name = "Lost response " + kind, workspace = path.join(home, "robot", "projects", name, ".bordeaux-workspace.json");
    vi.stubGlobal("fetch", requested);
    try {
      const browser = createSystemcoreHost();
      const { project } = await browser.createNamedProject({ name, parentDirectory: path.join(home, "robot", "projects") });
      original = await fs.readFile(workspace, "utf8");
      project.paths[0].name = "Edited";
      if (kind === "conflict") {
        // A matching workspace still does not clear an HTTP conflict, even if the GET would confirm the hash.
        await browser.autosaveProject(project);
        await fs.writeFile(path.join(home, "robot", "projects", name, "Paths", "Edited.path"), "outside edit");
      }
      requested.mockClear(); drop = true;
      const result = await browser.autosaveProject(project);
      if (kind === "conflict") {
        expect(result).toMatchObject({ saved: false, error: expect.stringContaining("changed on the robot") });
        expect(requested.mock.calls.map(([route]) => route)).toEqual(["/api/commit"]);
      } else if (kind === "different workspace") {
        expect(result).toMatchObject({ saved: false, error: "Connection lost" });
        expect(await fs.readFile(workspace, "utf8")).toBe(original);
        const confirmation = requested.mock.calls.find(([route]) => route === `/api/projects/${encodeURIComponent(name)}/workspace`);
        expect(confirmation?.[1]?.signal).toBeInstanceOf(AbortSignal);
      } else {
        expect(result.saved).toBe(true);
        project.paths[0].waypoints[0].x += 0.1;
        expect((await browser.autosaveProject(project)).saved).toBe(true);
        expect((await browser.openRecentProjectById(name)).project.paths[0]).toEqual(project.paths[0]);
      }
    } finally { vi.unstubAllGlobals(); }
  });

  it.each([["reached the robot", true], ["never arrived", false]])("saves again once the robot is back, when a lost save %s", async (_name, arrived) => {
    const realFetch = fetch;
    let down = false;
    vi.stubGlobal("fetch", async (route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers); headers.set("Origin", base);
      if (down && !(arrived && route === "/api/commit")) throw new TypeError("Connection lost");
      const response = await realFetch(base + route, { ...init, headers });
      if (down) { await response.arrayBuffer(); throw new TypeError("Connection lost"); }
      return response;
    });
    try {
      const browser = createSystemcoreHost(), name = arrived ? "Lost and stored" : "Lost and gone";
      const { project } = await browser.createNamedProject({ name, parentDirectory: path.join(home, "robot", "projects") });
      project.paths[0].waypoints[0].x += 0.1;
      down = true;
      await expect(browser.autosaveProject(project)).resolves.toMatchObject({ saved: false, error: "Connection lost" });
      await expect(browser.autosaveProject(project)).resolves.toMatchObject({ saved: false, error: "Connection lost" });
      down = false;
      project.paths[0].waypoints[0].x += 0.1;
      await expect(browser.autosaveProject(project)).resolves.toMatchObject({ saved: true });
      expect((await browser.openRecentProjectById(name)).project.paths[0]).toEqual(project.paths[0]);
    } finally { vi.unstubAllGlobals(); }
  });

  it("still reports and preserves a conflicting BDX after losing the save reply", async () => {
    const realFetch = fetch;
    let drop = false;
    vi.stubGlobal("fetch", async (route: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers); headers.set("Origin", base);
      const response = await realFetch(base + route, { ...init, headers });
      if (route === "/api/commit" && drop) {
        drop = false;
        await response.arrayBuffer();
        throw new TypeError("Connection lost");
      }
      return response;
    });
    try {
      const browser = createSystemcoreHost();
      await browser.createNamedProject({ name: "Lost BDX response", parentDirectory: path.join(home, "robot", "projects") });
      const { project: draft } = binaryWriterFixture(false, false);
      await expect(browser.saveProject(draft, false)).resolves.toMatchObject({ bdxCount: 1 });
      const dir = path.join(home, "robot", "projects", "Lost BDX response", "Paths");
      const file = path.join(dir, (await fs.readdir(dir)).find(item => item.endsWith(".bdx"))!);
      const previous = await fs.readFile(file);
      await fs.writeFile(file, "outside copy");
      drop = true;
      await expect(browser.saveProject(draft, false)).resolves.toMatchObject({ saved: true, bdxCount: 0, exportError: expect.stringContaining("Bordeaux left") });
      expect(await fs.readFile(file, "utf8")).toBe("outside copy");
      await fs.writeFile(file, previous);
      draft.paths[0].waypoints[1].x += 0.25;
      await expect(browser.saveProject(draft, false)).resolves.toMatchObject({ saved: true, bdxCount: 1 });
      expect(await fs.readFile(file)).not.toEqual(previous);
    } finally { vi.unstubAllGlobals(); }
  });

  it("publishes only a reviewed batch, and a bad destination replaces nothing", async () => {
    const files = (a: string, b: string) => [{ fileName: "A.bdx", sha256: sha256(a), base64: b64(a) }, { fileName: "B.bdx", sha256: sha256(b), base64: b64(b) }];
    const paths = path.join(home, "robot", "paths");
    expect((await post("/api/push/confirm", { operationId: "never-reviewed" })).status).toBe(409);

    const ok = await json(await post("/api/push/prepare", { files: files("a1", "b1") }));
    expect(await fs.readdir(paths)).toEqual([]);
    expect(await json(await post("/api/push/confirm", { operationId: ok.body.operationId }))).toMatchObject({ status: 200, body: { files: ["A.bdx", "B.bdx"] } });
    expect((await post("/api/push/confirm", { operationId: ok.body.operationId })).status).toBe(409);

    const bad = await json(await post("/api/push/prepare", { files: files("a2", "b2") }));
    await fs.rm(path.join(paths, "B.bdx"));
    await fs.mkdir(path.join(paths, "B.bdx"));
    expect(await json(await post("/api/push/confirm", { operationId: bad.body.operationId })))
      .toMatchObject({ status: 500, body: { error: expect.stringContaining("No robot files were replaced") } });
    expect(await fs.readFile(path.join(paths, "A.bdx"), "utf8")).toBe("a1");
    expect((await fs.readdir(paths)).sort()).toEqual(["A.bdx", "B.bdx"]);
  });

  it("refuses a damaged or duplicate batch at review", async () => {
    expect((await post("/api/push/prepare", { files: [{ fileName: "A.bdx", sha256: sha256("x"), base64: b64("y") }] })).status).toBe(400);
    expect((await post("/api/push/prepare", { files: [{ fileName: "A.bdx", sha256: sha256("x"), base64: b64("x") }, { fileName: "a.bdx", sha256: sha256("x"), base64: b64("x") }] })).status).toBe(400);
  });
  const create = (name: string, writes: Array<Record<string, unknown>> = [], workspace = "{}") =>
    post("/api/commit", { name, create: true, expectedWorkspaceSha256: null, workspace, writes, removes: [] });

  it("keeps a generated BDX that isn't the one Bordeaux wrote, and still saves the sources", async () => {
    const first = await json(await create("Outputs", [{ file: "Paths/Auto.bdx", base64: b64("bdx1"), expectedSha256: null }]));
    const folder = path.join(home, "robot", "projects", "Outputs"), bdx = path.join(folder, "Paths", "Auto.bdx");
    await fs.writeFile(bdx, "placed by hand");
    const second = await json(await post("/api/commit", { name: "Outputs", create: false, expectedWorkspaceSha256: first.body.workspaceSha256, workspace: "{\"next\":1}",
      writes: [{ file: "Paths/Auto.path", base64: b64("source"), expectedSha256: null }, { file: "Paths/Auto.bdx", base64: b64("bdx2"), expectedSha256: sha256("bdx1") }], removes: [] }));
    expect(second).toMatchObject({ status: 200, body: { keptBinaries: ["Paths/Auto.bdx"] } });
    expect(await fs.readFile(bdx, "utf8")).toBe("placed by hand");
    expect(await fs.readFile(path.join(folder, "Paths", "Auto.path"), "utf8")).toBe("source");
    expect((await create("No hash", [{ file: "Paths/Auto.bdx", base64: b64("bdx1") }])).status).toBe(400);
    // A source file Bordeaux never wrote stops the save, and says so.
    await fs.mkdir(path.join(folder, "Routines"), { recursive: true });
    await fs.writeFile(path.join(folder, "Routines", "Hand.routine"), "by hand");
    const foreign = await json(await post("/api/commit", { name: "Outputs", create: false, expectedWorkspaceSha256: second.body.workspaceSha256, workspace: "{}",
      writes: [{ file: "Routines/Hand.routine", base64: b64("r"), expectedSha256: null }], removes: [] }));
    expect(foreign).toMatchObject({ status: 409, body: { error: expect.stringContaining("Bordeaux didn't write it") } });
    // A tracked file deleted over SSH is written again, as on the desktop.
    await fs.rm(bdx);
    const third = await post("/api/commit", { name: "Outputs", create: false, expectedWorkspaceSha256: second.body.workspaceSha256, workspace: "{}",
      writes: [{ file: "Paths/Auto.bdx", base64: b64("bdx2"), expectedSha256: sha256("bdx2") }], removes: [] });
    expect(third.status).toBe(200);
    expect(await fs.readFile(bdx, "utf8")).toBe("bdx2");
  });

  it("answers malformed requests with 400 and never lets a stalled upload hold up others", async () => {
    const raw = (request: string) => new Promise<string>((resolve) => {
      const socket = net.connect(Number(host.split(":")[1]), "127.0.0.1", () => socket.write(request));
      let reply = ""; socket.on("data", (chunk) => { reply += chunk; socket.end(); }).on("close", () => resolve(reply.split("\r\n")[0]));
    });
    const headers = (length: string) => `Host: ${host}\r\nOrigin: ${base}\r\nContent-Type: application/json\r\nContent-Length: ${length}\r\nConnection: close\r\n\r\n`;
    expect(await raw(`POST /api/settings HTTP/1.1\r\n${headers("-1")}{}`)).toContain("400");
    expect(await raw(`POST /api/settings HTTP/1.1\r\n${headers("2")}[]`)).toContain("400");
    expect((await post("/api/commit", { name: "Shapes", create: true, workspace: "{}", writes: "abc", removes: [] })).status).toBe(400);
    expect((await post("/api/commit", { name: "Shapes", create: true, workspace: "{}", writes: [1], removes: [] })).status).toBe(400);
    // One browser's save stalls halfway through its upload; another browser saves at once.
    const stalled = net.connect(Number(host.split(":")[1]), "127.0.0.1", () => stalled.write(`POST /api/commit HTTP/1.1\r\n${headers("1000")}{"name":"Slow",`));
    await new Promise((resolve) => setTimeout(resolve, 200));
    const started = Date.now();
    expect((await create("Not held up")).status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2000);
    stalled.destroy();
  });

  it("never reads or writes through a linked folder", async () => {
    const robot = path.join(home, "robot"), paths = path.join(robot, "paths");
    const before = (await fs.readdir(paths)).sort();
    // A project whose Paths folder leads into the robot code's folder.
    const team = await json(await create("Linked", [{ file: "Routines/Auto.routine", base64: b64("r"), expectedSha256: null }]));
    await fs.symlink(paths, path.join(robot, "projects", "Linked", "Paths"));
    const through = await post("/api/commit", { name: "Linked", create: false, expectedWorkspaceSha256: team.body.workspaceSha256, workspace: "{}",
      writes: [{ file: "Paths/Evil.bdx", base64: b64("x"), expectedSha256: null }], removes: [] });
    expect(through.status).toBe(400);
    expect((await fs.readdir(paths)).sort()).toEqual(before);
    // A project folder that is itself a link, and a push folder under a linked parent.
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), "bordeaux-outside-"));
    await fs.mkdir(path.join(outside, "Elsewhere"));
    await fs.writeFile(path.join(outside, "Elsewhere", ".bordeaux-workspace.json"), "{}");
    await fs.symlink(path.join(outside, "Elsewhere"), path.join(robot, "projects", "Elsewhere"));
    expect((await fetch(base + "/api/projects/Elsewhere/workspace")).status).toBe(400);
    await fs.symlink(outside, path.join(robot, "mounted"));
    expect((await post("/api/settings", { pushDirectory: path.join(robot, "mounted", "paths") })).status).toBe(400);
    expect((await post("/api/push/prepare", { directory: path.join(robot, "mounted", "paths"), files: [{ fileName: "A.bdx", sha256: sha256("a"), base64: b64("a") }] })).status).toBe(400);
    expect(await fs.readdir(outside)).toEqual(["Elsewhere"]);
    await fs.rm(outside, { recursive: true, force: true });
  });

  it("accepts only project names the desktop accepts", async () => {
    for (const name of ["CON", "nul .txt", "Trailing.", "x".repeat(121), "😀".repeat(64), ".hidden", "Tab\there"]) {
      expect((await create(name)).status, name).toBe(400);
    }
    expect((await create("Week 3 autos")).status).toBe(200);
    // Only ASCII letters fold when matching device names, as in the browser: a dotless ı is not an i.
    expect((await create("con\u0131n$")).status).toBe(200);
    // A project saved under an older rule still opens, and its save points to Save copy.
    await fs.mkdir(path.join(home, "robot", "projects", "Aux"));
    await fs.writeFile(path.join(home, "robot", "projects", "Aux", ".bordeaux-workspace.json"), "{}");
    expect((await fetch(base + "/api/projects/Aux/workspace")).status).toBe(200);
    expect((await post("/api/settings", { lastProject: "Aux" })).status).toBe(200);
    const save = await json(await post("/api/commit", { name: "Aux", create: false, expectedWorkspaceSha256: sha256("{}"), workspace: "{}", writes: [], removes: [] }));
    expect(save).toMatchObject({ status: 400, body: { error: expect.stringContaining("Save copy") } });
  });

  it.skipIf(process.getuid?.() === 0)("fails a save that can't write its workspace with nothing replaced", async () => {
    const first = await json(await create("Full", [{ file: "Paths/Auto.path", base64: b64("v1"), expectedSha256: null }]));
    const folder = path.join(home, "robot", "projects", "Full");
    // The workspace's folder refuses new files, as a full disk would; Paths/ still accepts them.
    await fs.chmod(folder, 0o555);
    try {
      const failed = await post("/api/commit", { name: "Full", create: false, expectedWorkspaceSha256: first.body.workspaceSha256, workspace: "{\"next\":1}",
        writes: [{ file: "Paths/Auto.path", base64: b64("v2"), expectedSha256: sha256("v1") }], removes: [] });
      expect(failed.status).toBe(500);
    } finally { await fs.chmod(folder, 0o755); }
    expect(await fs.readFile(path.join(folder, "Paths", "Auto.path"), "utf8")).toBe("v1");
    expect(await fs.readFile(path.join(folder, ".bordeaux-workspace.json"), "utf8")).toBe("{}");
    expect((await fs.readdir(path.join(folder, "Paths"))).filter((name) => name.startsWith("."))).toEqual([]);
  });
  // Ways reading pushed files can fail: it returns other bytes than the disk holds; a missing file or folder is an
  // error instead of absent; it reads a name or folder outside the push folder, or through a link; it changes the disk.
  it("reads pushed files back by name from the push folder the page names, and changes nothing", async () => {
    const robot = path.join(home, "robot"), folder = path.join(robot, "read-paths"), bytes = Buffer.from([0, 255, 128, 10, 0, 7]);
    const read = (names: string[], directory: string | null = folder) => fetch(`${base}/api/push/files?${new URLSearchParams([
      ...(directory === null ? [] : [["directory", directory]]), ...names.map((name) => ["name", name])])}`).then(json);
    // A folder the robot does not have yet holds nothing, and reading does not make it.
    expect(await read(["Opening.bdx"])).toEqual({ status: 200, body: { directory: folder, files: [{ fileName: "Opening.bdx", base64: null }] } });
    await expect(fs.stat(folder)).rejects.toThrow();

    await fs.mkdir(path.join(folder, "Folder.bdx"), { recursive: true });
    await fs.writeFile(path.join(folder, "Opening.bdx"), bytes);
    await fs.writeFile(path.join(folder, "Opening.bdr"), "{}");
    await fs.writeFile(path.join(robot, "secret.bdx"), "outside the push folder");
    await fs.symlink(path.join(robot, "secret.bdx"), path.join(folder, "Linked.bdx"));
    const before = (await fs.readdir(folder)).sort();
    expect(await read(["Opening.bdx", "Absent.bdx", "Opening.bdr"])).toEqual({ status: 200, body: { directory: folder, files: [
      { fileName: "Opening.bdx", base64: bytes.toString("base64") }, { fileName: "Absent.bdx", base64: null }, { fileName: "Opening.bdr", base64: Buffer.from("{}").toString("base64") }] } });
    // Without a named folder it reads the shared push folder.
    expect((await read(["Opening.bdx"], null)).body).toMatchObject({ directory: path.join(robot, "paths"), files: [{ fileName: "Opening.bdx", base64: null }] });

    for (const names of [["Linked.bdx"], ["Folder.bdx"], ["../secret.bdx"], ["settings.json"], ["bordeaux-commands.json"], [], ["Opening.bdx", "Opening.bdx"],
      Array.from({ length: 65 }, (_, index) => `path-${index}.bdx`)]) {
      const refused = await read(names);
      expect(refused.status, names.join()).toBe(400);
      expect(JSON.stringify(refused.body)).not.toContain(Buffer.from("outside the push folder").toString("base64"));
    }
    expect((await read(["Opening.bdx"], "/etc")).status).toBe(400);
    expect((await read(["Opening.bdx"], path.join(robot, "projects", "Team", "Paths"))).status).toBe(400);
    expect((await fs.readdir(folder)).sort()).toEqual(before);
    expect(await fs.readFile(path.join(folder, "Opening.bdx"))).toEqual(bytes);
  });

  it("saves robot files with a project, pushes a reviewed .robot file and reads it back without changing anything", async () => {
    const robot = path.join(home, "robot"), project = path.join(robot, "projects", "Robots team"), folder = path.join(robot, "robot-push");
    const commit = (file: string, data: string, create = true, expected: string | null = null, workspace = "{}") => post("/api/commit", { name: "Robots team", create,
      expectedWorkspaceSha256: create ? null : sha256("{}"), workspace, writes: [{ file, base64: b64(data), expectedSha256: expected }], removes: [] }).then(json);
    expect((await commit("Robots/Comp bot.robot", "r1")).status).toBe(200);
    expect(await fs.readFile(path.join(project, "Robots", "Comp bot.robot"), "utf8")).toBe("r1");
    for (const file of ["Robots/nested/Comp.robot", "Robots/Comp.json", "Paths/Comp.robot", "Robots/../Comp.robot"]) {
      expect((await post("/api/commit", { name: "Other robots", create: true, expectedWorkspaceSha256: null, workspace: "{}",
        writes: [{ file, base64: b64("x"), expectedSha256: null }], removes: [] })).status, file).toBe(400);
    }
    await fs.writeFile(path.join(project, "Robots", "Comp bot.robot"), "edited over ssh");
    expect(await commit("Robots/Comp bot.robot", "r2", false, sha256("r1"), "{\"next\":1}"))
      .toMatchObject({ status: 409, body: { error: expect.stringContaining("Robots/Comp bot.robot changed on the robot") } });
    expect(await fs.readFile(path.join(project, "Robots", "Comp bot.robot"), "utf8")).toBe("edited over ssh");

    const files = [{ fileName: "A.bdx", sha256: sha256("a"), base64: b64("a") }, { fileName: "Comp-bot.robot", sha256: sha256("{}\n"), base64: b64("{}\n") }];
    const review = await json(await post("/api/push/prepare", { directory: folder, files }));
    expect(review.body.files.map((file: { fileName: string }) => file.fileName)).toEqual(["A.bdx", "Comp-bot.robot"]);
    expect(await json(await post("/api/push/confirm", { operationId: review.body.operationId }))).toMatchObject({ status: 200, body: { files: ["A.bdx", "Comp-bot.robot"] } });
    expect(await fs.readFile(path.join(folder, "Comp-bot.robot"), "utf8")).toBe("{}\n");
    expect((await post("/api/push/prepare", { directory: folder, files: [{ fileName: "../x.robot", sha256: sha256("x"), base64: b64("x") }] })).status).toBe(400);

    const read = (names: string[]) => fetch(`${base}/api/push/files?${new URLSearchParams([["directory", folder], ...names.map((name) => ["name", name])])}`).then(json);
    const before = (await fs.readdir(folder)).sort();
    expect(await read(["Comp-bot.robot"])).toEqual({ status: 200, body: { directory: folder, files: [{ fileName: "Comp-bot.robot", base64: b64("{}\n") }] } });
    await fs.writeFile(path.join(folder, "Practice.robot"), "{}");
    await fs.symlink(path.join(project, "Robots", "Comp bot.robot"), path.join(folder, "Linked.robot"));
    expect(await read(["Missing.robot"])).toEqual({ status: 200, body: { directory: folder, files: [{ fileName: "Missing.robot", base64: null }],
      robotConfigs: ["Comp-bot.robot", "Practice.robot"] } });
    expect((await read(["Missing.bdx"])).body).not.toHaveProperty("robotConfigs");
    expect((await fs.readdir(folder)).sort()).toEqual([...before, "Linked.robot", "Practice.robot"].sort());
  });

  it("counts 1 to 64 paths and routines per push, with at most one robot details file beside them", async () => {
    const folder = path.join(home, "robot", "robot-push"), file = (name: string) => ({ fileName: name, sha256: sha256(name), base64: b64(name) });
    const paths = Array.from({ length: 64 }, (_, index) => file(`P${index}.bdx`));
    const full = await json(await post("/api/push/prepare", { directory: folder, files: [...paths, file("Comp-bot.robot")] }));
    expect(full).toMatchObject({ status: 200 });
    expect(full.body.files).toHaveLength(65);
    await post("/api/push/cancel", { operationId: full.body.operationId });
    for (const files of [[file("Comp-bot.robot")], [file("A.bdx"), file("One.robot"), file("Two.robot")], [...paths, file("P64.bdr")]]) {
      const refused = await json(await post("/api/push/prepare", { directory: folder, files }));
      expect(refused.status).toBe(400);
    }
  });

  it("reads the command list from the push folder the page names", async () => {
    const robot = path.join(home, "robot"), other = path.join(robot, "other-paths");
    await fs.mkdir(other, { recursive: true });
    await fs.writeFile(path.join(robot, "paths", "bordeaux-commands.json"), "default list");
    await fs.writeFile(path.join(other, "bordeaux-commands.json"), "other list");
    // Another browser moves the shared push folder; this page still reads the folder it pushes to.
    expect((await post("/api/settings", { pushDirectory: other })).status).toBe(200);
    const named = await json(await fetch(`${base}/api/commands?directory=${encodeURIComponent(path.join(robot, "paths"))}`));
    expect(named.body).toMatchObject({ contents: "default list", directory: path.join(robot, "paths") });
    expect((await json(await fetch(base + "/api/commands"))).body.contents).toBe("other list");
    expect((await fetch(`${base}/api/commands?directory=${encodeURIComponent("/etc")}`)).status).toBe(400);
    expect((await post("/api/settings", { pushDirectory: path.join(robot, "paths") })).status).toBe(200);
  });
});
