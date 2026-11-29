import { describe, expect, it, vi } from "vitest";
import { Readable } from "node:stream";
import { connectRobotSftp, discoverRobotSshIdentity } from "../src/electron/robotSsh2Session";
import { probeRobotFiles, uploadRobotFiles } from "../src/electron/robotFileTransfer";
import type { RobotRemoteFile } from "../src/electron/robotSftpTransport";

const mock = vi.hoisted(() => ({ sftp: {} as Record<string, unknown>, connect: vi.fn() }));
vi.mock("ssh2", async () => {
  const { EventEmitter } = await import("node:events");
  return { Client: class extends EventEmitter {
    connect(options: { hostVerifier: (key: Buffer) => boolean }) {
      mock.connect(options);
      if (!options.hostVerifier(Buffer.from("host key"))) this.emit("error", new Error("Rejected host"));
      else queueMicrotask(() => this.emit("ready"));
    }
    sftp(callback: (error: null, sftp: unknown) => void) { callback(null, mock.sftp); }
    setNoDelay() {}
    end() {}
    destroy() {}
  } };
});

function setup(entries: Record<string, "dir" | "link" | "file">) {
  const stored = new Map<string, Buffer>();
  const mkdir = vi.fn((target: string, _options: unknown, callback: (error?: Error) => void) => { entries[target] = "dir"; callback(); });
  mock.sftp = {
    lstat: vi.fn((target: string, callback: (error: unknown, stat?: unknown) => void) => {
      const kind = entries[target];
      if (!kind) callback({ code: 2 });
      else callback(null, { size: stored.get(target)?.length ?? 0, isDirectory: () => kind === "dir", isSymbolicLink: () => kind === "link", isFile: () => kind === "file" });
    }),
    stat: vi.fn((target: string, callback: (error: unknown, stat?: unknown) => void) => {
      const kind = entries[target];
      if (!kind) callback({ code: 2 });
      else callback(null, { isDirectory: () => kind === "dir" || kind === "link", isSymbolicLink: () => false, isFile: () => kind === "file" });
    }),
    rename: vi.fn((from: string, to: string, callback: () => void) => {
      entries[to] = "file"; stored.set(to, stored.get(from)!); delete entries[from]; stored.delete(from); callback();
    }),
    unlink: vi.fn((target: string, callback: () => void) => { delete entries[target]; stored.delete(target); callback(); }),
    mkdir,
    open: vi.fn((target: string, _flag: string, _mode: number, callback: (error: null, handle: Buffer) => void) => {
      entries[target] = "file";
      stored.set(target, Buffer.alloc(0));
      callback(null, Buffer.from(target));
    }),
    write: vi.fn((handle: Buffer, bytes: Buffer, offset: number, length: number, position: number, callback: () => void) => {
      const target = handle.toString();
      stored.set(target, Buffer.concat([stored.get(target)!.subarray(0, position), bytes.subarray(offset, offset + length)]));
      callback();
    }),
    close: vi.fn((_handle: Buffer, callback: () => void) => callback()),
    createReadStream: vi.fn((target: string) => Readable.from([stored.get(target)!])),
    ext_openssh_rename: vi.fn((from: string, to: string, callback: () => void) => {
      entries[to] = "file"; stored.set(to, stored.get(from)!); delete entries[from]; stored.delete(from); callback();
    }),
    end: vi.fn(),
  };
  return { mkdir, stored };
}
const signal = new AbortController().signal;
const connect = () => connectRobotSftp({ endpoint: { host: "robot.local", port: 22 }, credentials: { username: "admin", password: "" }, signal, timeoutMs: 2000 });

describe("direct file SSH session confinement", () => {
  it("discovers identity without providing authentication credentials", async () => {
    setup({});
    expect(await discoverRobotSshIdentity({ host: "robot.local", port: 22 }, 2000)).toMatch(/^SHA256:/);
    const options = mock.connect.mock.lastCall![0];
    expect(options).not.toHaveProperty("password");
    expect(options).not.toHaveProperty("privateKey");
    expect(options.hostVerifier(Buffer.from("host key"))).toBe(false);
    expect(mock.sftp.lstat).not.toHaveBeenCalled();
  });

  it("rejects a changed pinned host key during a password probe before SSH becomes ready", async () => {
    setup({});
    await expect(probeRobotFiles({ target: "systemcore", host: "robot.local", port: 22, directory: "/home/systemcore/bordeaux/paths" },
      undefined, 2000, "custom", `SHA256:${"a".repeat(43)}`)).rejects.toThrow(/identity|host key/i);
    expect(mock.sftp.lstat).not.toHaveBeenCalled();
  });

  it.each(["admin", "systemcore"] as const)("connects to the specified endpoint with account %s", async (username) => {
    setup({});
    const session = await connectRobotSftp({ endpoint: { host: "10.24.68.2", port: 2222 }, credentials: { username, password: "" }, signal, timeoutMs: 2000 });
    try {
      expect(mock.connect).toHaveBeenLastCalledWith(expect.objectContaining({ host: "10.24.68.2", port: 2222, username, password: "" }));
    } finally { await session.close(); }
  });

  it.each(["/natinst", "/natinst/bin", "/home", "/home/lvuser"])("rejects missing required parent %s during read-only probe and upload", async (missing) => {
    const entries = { "/natinst": "dir", "/natinst/bin": "dir", "/home": "dir", "/home/lvuser": "dir" } as const;
    const f = setup(Object.fromEntries(Object.entries(entries).filter(([name]) => name !== missing)));
    const endpoint = { target: "roborio" as const, host: "robot.local", port: 22, directory: missing.startsWith("/natinst") ? "/natinst/bin/Paths" : "/home/lvuser/natinst/bin/Paths" };
    await expect(probeRobotFiles(endpoint)).rejects.toThrow(`Required robot directory ${missing} is unavailable`);
    const session = await connect();
    const connection = { endpoint, hostKeyFingerprint: session.hostKeyFingerprint };
    await session.close();
    await expect(uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("bdx") }]))
      .rejects.toThrow(`Required robot directory ${missing} is unavailable`);
    expect(f.mkdir).not.toHaveBeenCalled();
    expect(mock.sftp.open).not.toHaveBeenCalled();
  });

  it("finishes a 14-file push that keeps making progress beyond one minute", async () => {
    const directory = "/natinst/bin/Paths";
    const { stored } = setup({ "/natinst": "dir", "/natinst/bin": "dir", [directory]: "dir" });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    const write = mock.sftp.write as Function;
    mock.sftp.write = vi.fn((...args) => { setTimeout(() => write(...args), 5_900); });
    const files = Array.from({ length: 14 }, (_, index) => {
      const fileName = index === 10 ? "FT13b-Short-Join-Out.bdx" : `path-${index + 1}.bdx`;
      return { fileName, contents: Buffer.from(fileName) };
    });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const complete = expect(uploadRobotFiles(connection, files)).resolves.toEqual({ directoryCreated: false });
      await Promise.all([vi.advanceTimersByTimeAsync(85_000), complete]);
      expect(stored).toEqual(new Map(files.map((file) => [`${directory}/${file.fileName}`, file.contents])));
    } finally {
      vi.useRealTimers();
    }
  });

  it("pipelines bounded groups of writes and verifies a file progressing past the timeout", async () => {
    const directory = "/natinst/bin/Paths";
    const { stored } = setup({ "/natinst": "dir", "/natinst/bin": "dir", [directory]: "dir" });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    const contents = Buffer.alloc(31 * 1024 * 16 + 11, 0xa5);
    contents.write("end", contents.length - 3);
    const write = mock.sftp.write as Function;
    mock.sftp.write = vi.fn((handle, data, offset, length, position, callback) => {
      write(handle, data, offset, length, position, () => setTimeout(callback, 25_000));
    });
    mock.sftp.createReadStream = vi.fn((target: string) => Readable.from((async function* () {
      const bytes = stored.get(target)!;
      const chunkSize = Math.ceil(bytes.length / 3);
      for (let offset = 0; offset < bytes.length; offset += chunkSize) {
        await new Promise((resolve) => setTimeout(resolve, 25_000));
        yield bytes.subarray(offset, offset + chunkSize);
      }
    })()));
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const complete = expect(uploadRobotFiles(connection, [{ fileName: "long.bdx", contents }]))
        .resolves.toEqual({ directoryCreated: false });
      await Promise.all([complete, (async () => {
        await vi.advanceTimersByTimeAsync(0);
        expect(mock.sftp.write).toHaveBeenCalledTimes(8);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(mock.sftp.write).toHaveBeenCalledTimes(16);
        await vi.advanceTimersByTimeAsync(25_000);
        expect(mock.sftp.write).toHaveBeenCalledTimes(17);
        expect(mock.sftp.ext_openssh_rename).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(176_000);
      })()]);
      expect(stored.get(`${directory}/long.bdx`)).toEqual(contents);
    } finally {
      vi.useRealTimers();
    }
  });

  it("times out a stalled write, cleans up staging, and reports the verified prefix", async () => {
    const directory = "/natinst/bin/Paths";
    const { stored } = setup({ "/natinst": "dir", "/natinst/bin": "dir", [directory]: "dir", [`${directory}/stalled.bdx`]: "file" });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    const write = mock.sftp.write as Function;
    mock.sftp.write = vi.fn((handle: Buffer, ...args) => {
      if (!handle.toString().includes(".bordeaux-stalled.bdx-")) write(handle, ...args);
    });
    const contents = Buffer.from("reviewed");
    const previous = Buffer.from("previous");
    stored.set(`${directory}/stalled.bdx`, previous);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const failure = expect(uploadRobotFiles(connection, [
        { fileName: "verified.bdx", contents }, { fileName: "stalled.bdx", contents },
      ])).rejects.toMatchObject({
        code: "timed_out",
        message: "Could not upload stalled.bdx: SFTP transfer timed out. 1 of 2 files verified on the robot (verified.bdx).",
      });
      await Promise.all([vi.advanceTimersByTimeAsync(60_001), failure]);
      expect(stored).toEqual(new Map([
        [`${directory}/verified.bdx`, contents], [`${directory}/stalled.bdx`, previous],
      ]));
      expect(mock.sftp.ext_openssh_rename).toHaveBeenCalledOnce();
      expect(mock.sftp.unlink).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it("discards late write acknowledgements after cancelling a push", async () => {
    const directory = "/natinst/bin/Paths";
    const { stored } = setup({ "/natinst": "dir", "/natinst/bin": "dir", [directory]: "dir" });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    const acknowledgements: Array<() => void> = [];
    mock.sftp.write = vi.fn((_handle, _data, _offset, _length, _position, callback) => {
      acknowledgements.push(callback);
    });
    const cancel = new AbortController();
    const failure = expect(uploadRobotFiles(connection, [{ fileName: "large.bdx", contents: Buffer.alloc(400_000) }], cancel.signal))
      .rejects.toMatchObject({ code: "cancelled" });
    await vi.waitFor(() => expect(acknowledgements).toHaveLength(8));
    cancel.abort();
    await failure;
    for (const acknowledge of acknowledgements) acknowledge();
    expect(mock.sftp.write).toHaveBeenCalledTimes(8);
    expect(mock.sftp.ext_openssh_rename).not.toHaveBeenCalled();
    expect(stored.size).toBe(0);
  });

  it("uploads to the LabVIEW runtime directory, creating missing children under lvuser and preserving other files", async () => {
    const directory = "/home/lvuser/natinst/bin/Paths";
    const f = setup({ "/home": "dir", "/home/lvuser": "dir", "/home/lvuser/unrelated.bdx": "file" });
    f.stored.set("/home/lvuser/unrelated.bdx", Buffer.from("preserve"));
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    expect(f.mkdir).not.toHaveBeenCalled();
    const contents = Buffer.from([0, 1, 255, 128]);
    expect(await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents }])).toEqual({ directoryCreated: true });
    expect(f.mkdir.mock.calls.map(([target]) => target)).toEqual([
      "/home/lvuser/natinst", "/home/lvuser/natinst/bin", directory,
    ]);
    expect(f.stored).toEqual(new Map([
      ["/home/lvuser/unrelated.bdx", Buffer.from("preserve")], [`${directory}/one.bdx`, contents],
    ]));
    expect(mock.sftp.createReadStream).toHaveBeenCalledTimes(2);
  });

  it("keeps probe read-only when the Paths directory is absent, then creates it only on upload", async () => {
    const f = setup({ "/natinst": "dir", "/natinst/bin": "dir" });
    const session = await connect();
    try {
      expect(await session.ensureDirectory!("/natinst/bin/Paths", false, signal)).toEqual({ created: false });
      expect(f.mkdir).not.toHaveBeenCalled();
      expect(await session.ensureDirectory!("/natinst/bin/Paths", true, signal)).toEqual({ created: true });
      expect(f.mkdir).toHaveBeenCalledWith("/natinst/bin/Paths", { mode: 0o755 }, expect.any(Function));
      expect(await session.ensureDirectory!("/natinst/bin/Paths", true, signal)).toEqual({ created: false });
      expect(f.mkdir).toHaveBeenCalledOnce();
    } finally { await session.close(); }
  });

  it("accepts a directory created concurrently without claiming it made the folder", async () => {
    const entries = { "/natinst": "dir", "/natinst/bin": "dir" } as Record<string, "dir" | "file">;
    setup(entries);
    mock.sftp.mkdir = vi.fn((target, _options, callback) => {
      entries[target] = "dir";
      callback(Object.assign(new Error("Already exists"), { code: 4 }));
    });
    const session = await connect();
    try { expect(await session.ensureDirectory!("/natinst/bin/Paths", true, signal)).toEqual({ created: false }); }
    finally { await session.close(); }
  });

  it.each(["absent", "file", "denied"])("rejects failed mkdir (%s) before file writes without claiming creation", async (kind) => {
    const entries = { "/natinst": "dir", "/natinst/bin": "dir" } as Record<string, "dir" | "file">;
    setup(entries);
    mock.sftp.mkdir = vi.fn((target, _options, callback) => {
      if (kind === "file") entries[target] = "file";
      callback(Object.assign(new Error(kind === "denied" ? "Permission denied" : "Cannot create"), { code: kind === "denied" ? 3 : 4 }));
    });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory: "/natinst/bin/Paths" });
    const failure = await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("bdx") }]).catch(error => error);
    expect(failure).toBeInstanceOf(Error);
    expect(failure.message).not.toContain("Created robot folder");
    expect(mock.sftp.open).not.toHaveBeenCalled();
  });

  it("does not treat a cancelled mkdir as confirmed creation or continue uploading", async () => {
    setup({ "/natinst": "dir", "/natinst/bin": "dir" });
    const cancel = new AbortController();
    mock.sftp.mkdir = vi.fn((_target, _options, callback) => { cancel.abort(); callback(); });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory: "/natinst/bin/Paths" });
    const failure = await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("bdx") }], cancel.signal).catch(error => error);
    expect(failure.code).toBe("cancelled");
    expect(failure.message).not.toContain("Created robot folder");
    expect(mock.sftp.open).not.toHaveBeenCalled();
  });

  it("rejects an unacknowledged mkdir on timeout without continuing to file writes", async () => {
    setup({ "/natinst": "dir", "/natinst/bin": "dir" });
    mock.sftp.mkdir = vi.fn();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const session = await connect();
    try {
      const failure = expect(session.ensureDirectory!("/natinst/bin/Paths", true, signal)).rejects.toMatchObject({ code: "timed_out" });
      await vi.advanceTimersByTimeAsync(2000);
      await failure;
      expect(mock.sftp.mkdir).toHaveBeenCalledOnce();
      expect(mock.sftp.open).not.toHaveBeenCalled();
    } finally { await session.close(); vi.useRealTimers(); }
  });

  it.each(["file"] as const)("rejects a %s in destination ancestry", async (kind) => {
    setup({ "/natinst": "dir", "/natinst/bin": kind });
    const session = await connect();
    try { await expect(session.ensureDirectory!("/natinst/bin/Paths", true, signal)).rejects.toThrow("non-directory"); }
    finally { await session.close(); }
  });

  it.each(["file"] as const)("rejects a %s below lvuser before creating any descendant", async (kind) => {
    const f = setup({ "/home": "dir", "/home/lvuser": "dir", "/home/lvuser/natinst": kind });
    const session = await connect();
    try {
      for (const create of [false, true]) {
        await expect(session.ensureDirectory!("/home/lvuser/natinst/bin/Paths", create, signal))
          .rejects.toThrow("non-directory");
      }
      expect(f.mkdir).not.toHaveBeenCalled();
      expect(mock.sftp.open).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });

  it("uses exclusive writes and the atomic rename extension within the reviewed directory", async () => {
    setup({});
    const session = await connect();
    const temporary: RobotRemoteFile = { kind: "pathTemporary", directory: "/natinst/bin/Paths", fileName: "one.bdx", token: "a".repeat(32) };
    const destination: RobotRemoteFile = { kind: "pathFile", directory: temporary.directory, fileName: temporary.fileName };
    try {
      await session.write(temporary, Buffer.from("bdx"), signal);
      expect(mock.sftp.open).toHaveBeenCalledWith(`/natinst/bin/Paths/.bordeaux-one.bdx-${"a".repeat(32)}.tmp`, "wx", 0o644, expect.any(Function));
      await session.renameSameDirectory(temporary, destination, signal, Buffer.from("bdx"));
      expect(mock.sftp.ext_openssh_rename).toHaveBeenCalledOnce();
      expect(() => session.renameSameDirectory(temporary, { ...destination, directory: "/home/lvuser" }, signal, Buffer.from("bdx"))).toThrow();
      expect(() => session.write(destination, Buffer.from("bdx"), signal)).toThrow();
    } finally { await session.close(); }
  });

  it("rejects a symlink at the selected filename instead of overwriting it", async () => {
    setup({ "/natinst/bin/Paths/one.bdx": "link" });
    const session = await connect();
    try { await expect(session.exists({ kind: "pathFile", directory: "/natinst/bin/Paths", fileName: "one.bdx" }, signal)).rejects.toThrow("not a regular file"); }
    finally { await session.close(); }
  });
});


describe("direct file compatibility", () => {
  const directory = "/home/lvuser/natinst/bin/Paths";
  const entries = () => ({ "/home": "dir", "/home/lvuser": "dir", "/home/lvuser/natinst": "link", "/home/lvuser/natinst/bin": "dir", [directory]: "dir" } as const);
  it("follows a linked LabVIEW directory without creating anything during probe", async () => {
    const f = setup(entries());
    await expect(probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory })).resolves.toMatchObject({ endpoint: { directory } });
    expect(mock.sftp.stat).toHaveBeenCalledWith("/home/lvuser/natinst", expect.any(Function));
    expect(f.mkdir).not.toHaveBeenCalled();
  });
  it.each([false, true])("publishes without the OpenSSH extension (destination exists: %s)", async (exists) => {
    const f = setup({ ...entries(), ...(exists ? { [`${directory}/one.bdx`]: "file" as const } : {}), [`${directory}/other.bdx`]: "file" });
    f.stored.set(`${directory}/other.bdx`, Buffer.from("keep"));
    if (exists) f.stored.set(`${directory}/one.bdx`, Buffer.from("old"));
    mock.sftp.ext_openssh_rename = vi.fn(() => { throw new Error("Server does not support this extended request"); });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("new") }]);
    expect(f.stored).toEqual(new Map([[`${directory}/other.bdx`, Buffer.from("keep")], [`${directory}/one.bdx`, Buffer.from("new")]]));
    expect(mock.sftp.rename).toHaveBeenCalledTimes(exists ? 0 : 1);
    const writes = vi.mocked(mock.sftp.open as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.filter(([name]) => name === `${directory}/one.bdx`)).toHaveLength(exists ? 1 : 0);
    expect(vi.mocked(mock.sftp.unlink as ReturnType<typeof vi.fn>).mock.calls.every(([name]) => name.includes(".bordeaux-"))).toBe(true);
  });
  it("never overwrites an existing .robot without an atomic rename, and leaves it as it was", async () => {
    const f = setup({ ...entries(), [`${directory}/Comp-bot.robot`]: "file" });
    f.stored.set(`${directory}/Comp-bot.robot`, Buffer.from("old details"));
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => callback(Object.assign(new Error("Unsupported"), { code: 8 })));
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    const error = await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("new") }, { fileName: "Comp-bot.robot", contents: Buffer.from("new details") }]).catch((caught) => caught);
    expect(error.message).toMatch(/Comp-bot\.robot on the robot was left as it was/);
    expect(error.message).not.toMatch(/may have been replaced/);
    expect(error.message).toMatch(/1 of 2 files verified on the robot \(one\.bdx\)/);
    expect(f.stored.get(`${directory}/Comp-bot.robot`)).toEqual(Buffer.from("old details"));
    const writes = vi.mocked(mock.sftp.open as ReturnType<typeof vi.fn>).mock.calls;
    expect(writes.filter(([name]) => name === `${directory}/Comp-bot.robot`)).toHaveLength(0);
    expect([...f.stored.keys()].some((name) => name.includes(".bordeaux-Comp-bot"))).toBe(false);
  });
  it("publishes a new .robot with a plain rename when the robot has none yet", async () => {
    const f = setup(entries());
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => callback(Object.assign(new Error("Unsupported"), { code: 8 })));
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    await uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("new") }, { fileName: "Comp-bot.robot", contents: Buffer.from("details") }]);
    expect(f.stored.get(`${directory}/Comp-bot.robot`)).toEqual(Buffer.from("details"));
  });
  it.each([3, 4, 7, "ECONNRESET", "AUTH_FAILED"])("does not fall back on SFTP error %s", async (code) => {
    setup(entries());
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => callback(Object.assign(new Error(code === 3 ? "Server does not support this extended request" : "Denied operation"), { code })));
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    await expect(uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("new") }])).rejects.toThrow();
    expect(mock.sftp.rename).not.toHaveBeenCalled();
    expect(vi.mocked(mock.sftp.open as ReturnType<typeof vi.fn>).mock.calls).toHaveLength(1);
  });
  it("reports uncertainty when a compatibility overwrite fails, without deleting the destination", async () => {
    setup({ ...entries(), [`${directory}/one.bdx`]: "file" });
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => callback(Object.assign(new Error("Unsupported"), { code: 8 })));
    const open = mock.sftp.open as Function;
    mock.sftp.open = vi.fn((name, flag, mode, callback) => {
      if (name === `${directory}/one.bdx`) callback(Object.assign(new Error("Disk full"), { code: 4 }));
      else open(name, flag, mode, callback);
    });
    const connection = await probeRobotFiles({ target: "roborio", host: "robot.local", port: 22, directory });
    await expect(uploadRobotFiles(connection, [{ fileName: "one.bdx", contents: Buffer.from("new") }])).rejects.toThrow(/Disk full.*may have been replaced/);
    expect(vi.mocked(mock.sftp.unlink as ReturnType<typeof vi.fn>).mock.calls.every(([name]) => name.includes(".bordeaux-"))).toBe(true);
  });
});


describe("rename fallback boundaries", () => {
  const directory = "/home/lvuser/natinst/bin/Paths";
  const temporary: RobotRemoteFile = { kind: "pathTemporary", directory, fileName: "one.bdx", token: "a".repeat(32) };
  const destination: RobotRemoteFile = { kind: "pathFile", directory, fileName: "one.bdx" };
  it("rejects final symlinks before compatibility copy", async () => {
    setup({ [`${directory}/one.bdx`]: "link" });
    mock.sftp.ext_openssh_rename = vi.fn(() => { throw new Error("Server does not support this extended request"); });
    const session = await connect();
    try {
      await expect(session.renameSameDirectory(temporary, destination, signal, Buffer.from("bdx"))).rejects.toThrow("not a regular file");
      expect(mock.sftp.rename).not.toHaveBeenCalled();
      expect(mock.sftp.open).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });
  it("retains actual server diagnostics instead of suggesting an unrelated network", async () => {
    setup({});
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => callback(Object.assign(new Error("Disk full"), { code: 4 })));
    const session = await connect();
    try {
      await expect(session.renameSameDirectory(temporary, destination, signal, Buffer.from("bdx"))).rejects.toThrow("Disk full; code 4");
      expect(mock.sftp.rename).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });
  it("gives cancellation priority over an unsupported-extension reply", async () => {
    setup({});
    const cancel = new AbortController();
    mock.sftp.ext_openssh_rename = vi.fn((_from, _to, callback) => { cancel.abort(); callback(Object.assign(new Error("Unsupported"), { code: 8 })); });
    const session = await connect();
    try {
      await expect(session.renameSameDirectory(temporary, destination, cancel.signal, Buffer.from("bdx"))).rejects.toMatchObject({ code: "cancelled" });
      expect(mock.sftp.rename).not.toHaveBeenCalled();
      expect(mock.sftp.open).not.toHaveBeenCalled();
    } finally { await session.close(); }
  });
});
