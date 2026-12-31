import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStarterProject } from "../src/core/project/defaults";
import { createSystemcoreHost } from "../src/hosts/systemcore/webHost";

const reply = (value: unknown, status = 200) => ({ ok: status < 400, status, json: async () => value });
const info = { projectsRoot: "/robot/projects", pushDirectory: "/robot/push", defaultPushDirectory: "/robot/push", lastProject: null };

/** A robot holding the projects committed to it. `fail` names requests that lose the connection, `cut` those that lose it partway through the answer. */
function robotServer() {
  const workspaces = new Map<string, string>(), fail = new Set<string>(), cut = new Set<string>(), commits: string[] = [];
  const fetch = vi.fn(async (url: string, init?: { body?: string }) => {
    const path = url.split("?")[0];
    if (fail.has(path)) throw new TypeError("Failed to fetch");
    if (cut.has(path)) return { ok: true, status: 200, json: async () => { throw new TypeError("Failed to fetch"); } };
    const body = init?.body ? JSON.parse(init.body) : null;
    if (path === "/api/info") return reply(info);
    if (path === "/api/projects") return reply([...workspaces.keys()].map((name) => ({ name })));
    if (path === "/api/commands") return reply({}, 404);
    if (path === "/api/settings") return reply({});
    if (path === "/api/commit") { workspaces.set(body.name, body.workspace); commits.push(body.name); return reply({ workspaceSha256: "saved" }); }
    const name = decodeURIComponent(path.match(/^\/api\/projects\/(.+)\/workspace$/)?.[1] ?? "");
    return workspaces.has(name) ? reply({ contents: workspaces.get(name), sha256: "saved" }) : reply({ error: "No such project" }, 404);
  });
  return { fetch, fail, cut, commits };
}

describe("SystemCore web host", () => {
  let server: ReturnType<typeof robotServer>, host: ReturnType<typeof createSystemcoreHost>;
  beforeEach(() => {
    server = robotServer();
    vi.stubGlobal("fetch", server.fetch); vi.stubGlobal("window", { location: { hostname: "robot.local" } });
    host = createSystemcoreHost();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("keeps saving to the project on screen after opening another one fails", async () => {
    await host.createNamedProject({ name: "Other", parentDirectory: info.projectsRoot });
    const mine = await host.createNamedProject({ name: "Mine", parentDirectory: info.projectsRoot });
    server.fail.add("/api/settings");
    await expect(host.openRecentProjectById("Other")).rejects.toThrow();
    server.fail.clear();
    await host.autosaveProject(mine.project);
    expect(server.commits).toEqual(["Other", "Mine", "Mine"]);
    await host.openRecentProjectById("Other");
    await host.autosaveProject(mine.project);
    expect(server.commits.at(-1)).toBe("Other");
  });

  it("asks the robot again after a dropped connection", async () => {
    server.fail.add("/api/info");
    await expect(host.getProjectCreationDefaults()).rejects.toThrow();
    await expect(host.restoreProjectRobotCode()).rejects.toThrow();
    server.fail.clear(); server.cut.add("/api/info");
    await expect(host.getProjectCreationDefaults()).rejects.toThrow();
    server.cut.clear();
    await expect(host.getProjectCreationDefaults()).resolves.toEqual({ parentDirectory: info.projectsRoot });
    await host.createNamedProject({ name: "Mine", parentDirectory: info.projectsRoot });
    await expect(host.saveProject(createStarterProject(), false)).resolves.not.toHaveProperty("exportError", expect.any(String));
  });

  it("uses one bounded request even when the page has no cached robot info", async () => {
    const fetch = vi.fn(async (_path: string, init?: RequestInit) => {
      if (!init?.signal) throw new Error("Connection check made an unbounded request");
      return reply(info);
    });
    vi.stubGlobal("fetch", fetch);
    await expect(host.checkRobotFileConnection()).resolves.toMatchObject({ endpoint: { directory: info.pushDirectory } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("keeps the page's confirmed directory when a connection check sees a different shared setting", async () => {
    await host.getRobotFileConnection();
    const fetch = vi.fn(async () => reply({ ...info, pushDirectory: "/robot/other" }));
    vi.stubGlobal("fetch", fetch);
    await expect(host.checkRobotFileConnection()).resolves.toMatchObject({ endpoint: { directory: info.pushDirectory } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it("reports an HTTP command-list failure even when the robot sends an HTML error page", async () => {
    vi.stubGlobal("fetch", vi.fn(async (path: string) => path === "/api/info" ? reply(info)
      : new Response("<html>Service unavailable</html>", { status: 503 })));
    await expect(host.restoreProjectRobotCode()).resolves.toEqual({ status: "error", error: "The robot answered 503" });
  });

  it("leaves the server's last project alone if the opening project has no resolved location", async () => {
    await host.createNamedProject({ name: "There", parentDirectory: info.projectsRoot });
    const opening = createSystemcoreHost();
    server.fail.add("/api/info"); server.fetch.mockClear();
    await expect(opening.openRecentProjectById("There")).rejects.toThrow("Failed to fetch");
    expect(server.fetch.mock.calls.map(([route]) => route)).not.toContain("/api/settings");
  });

  it("checks the connection with the robot, not its own memory", async () => {
    await expect(host.checkRobotFileConnection()).resolves.toMatchObject({ endpoint: { directory: info.pushDirectory } });
    server.cut.add("/api/info");
    await expect(host.checkRobotFileConnection()).rejects.toThrow();
    server.fail.add("/api/info");
    await expect(host.checkRobotFileConnection()).rejects.toThrow();
    server.fail.clear(); server.cut.clear();
    await expect(host.checkRobotFileConnection()).resolves.toMatchObject({ endpoint: { host: "robot.local" } });
  });
});
