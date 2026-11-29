import { createHash } from "node:crypto";
import path from "node:path";
import { Client, type Callback, type SFTPWrapper, type Stats, type FileEntryWithStats } from "ssh2";
import type { RobotPathFiles } from "../core/robotFileDelivery";
import { ROBOT_DIRECTORY_ROOTS } from "../core/robotTargets";
import { isCommandsFile } from "../core/export/commandsFile";
import {
  RobotFileKeptError, RobotTransportError,
  type RobotConnectRequest,
  type RobotRemoteFile,
  type RobotSftpSession,
} from "./robotSftpTransport";

// Fit one write in a packet on SFTP servers with the smaller v3 packet limit.
const WRITE_CHUNK_BYTES = 31 * 1024;
const WRITES_IN_FLIGHT = 8;
const UNAVAILABLE_MESSAGE = "The robot SSH/SFTP connection is unavailable.";

function fingerprint(key: Buffer): string {
  return `SHA256:${createHash("sha256").update(key).digest("base64").replace(/=+$/, "")}`;
}

/** Observes a host key without allowing SSH to proceed to authentication. */
export async function discoverRobotSshIdentity(endpoint: { host: string; port: number }, timeoutMs = 60_000): Promise<string> {
  const client = new Client();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await new Promise<string>((resolve, reject) => {
      timer = setTimeout(() => reject(new RobotTransportError("unavailable", UNAVAILABLE_MESSAGE)), timeoutMs);
      timer.unref();
      client.on("error", reject);
      client.once("close", () => reject(new RobotTransportError("unavailable", UNAVAILABLE_MESSAGE)));
      client.connect({ host: endpoint.host, port: endpoint.port, username: "", readyTimeout: timeoutMs,
        hostVerifier: (key: Buffer) => { resolve(fingerprint(key)); return false; },
      });
    });
  } finally { clearTimeout(timer); client.destroy(); }
}

/**
 * Normalizes a remote destination and requires it to sit at or below one of `roots`.
 * Endpoint validation passes the selected target's roots; the session re-checks every
 * remote path against the roots of all targets.
 */
export function validateRobotFileDirectory(directory: unknown, roots: readonly string[] = ROBOT_DIRECTORY_ROOTS): string {
  if (typeof directory === "string") directory = directory.replace(/\/+$/, "");
  const valid = typeof directory === "string" && directory.length <= 512
    && roots.some((root) => directory === root || (directory as string).startsWith(`${root}/`))
    && directory.split("/").slice(1).every((part) => /^[A-Za-z0-9_-][A-Za-z0-9._-]*$/.test(part));
  if (!valid) {
    throw new RobotTransportError("invalid_request", `Robot directory must be inside ${roots.join(" or ")} without traversal`);
  }
  return directory as string;
}

/** A pushed .bdx, .bdr or .robot (core/project/robotFile.ts), or the command list sent to a SystemCore (core/export/commandsFile.ts). */
export function validateRobotFileName(fileName: unknown): string {
  if (typeof fileName !== "string" || !(/^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}\.(?:bdx|bdr|robot)$/.test(fileName) || isCommandsFile(fileName))) {
    throw new RobotTransportError("invalid_request", "Robot filename must be a safe .bdx, .bdr or .robot basename");
  }
  return fileName;
}

export function isDeployedPathName(name: unknown): name is string {
  return typeof name === "string" && /\.bdx$/i.test(name) && name.length > 4
    && !name.startsWith(".") && !/[/\\\x00-\x1f\x7f\ufffd]/.test(name) && Buffer.byteLength(name) <= 255;
}

function remotePath(file: RobotRemoteFile, reading = false): string {
  const directory = validateRobotFileDirectory(file.directory);
  const name = reading && file.kind === "pathFile" && isDeployedPathName(file.fileName)
    ? file.fileName : validateRobotFileName(file.fileName);
  if (file.kind === "pathFile") return `${directory}/${name}`;
  if (!/^[a-f0-9]{32}$/.test(file.token)) throw new RobotTransportError("invalid_request", "Remote path temporary token is invalid");
  return `${directory}/.bordeaux-${name}-${file.token}.tmp`;
}

function operationError(cause?: unknown): RobotTransportError {
  const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
  const detail = cause instanceof Error ? cause.message : "";
  const diagnostic = [detail, code !== undefined ? `code ${String(code)}` : ""].filter(Boolean).join("; ");
  if (code === 3 || code === "EACCES") {
    return new RobotTransportError("transfer_failed", "SFTP permission denied. The robot's SSH account needs access to the selected destination directory" + (diagnostic ? ` (${diagnostic})` : ""), { cause });
  }
  return new RobotTransportError("unavailable", diagnostic ? `Robot SSH/SFTP failed: ${diagnostic}` : UNAVAILABLE_MESSAGE, { cause });
}

function unsupportedRename(error: unknown): boolean {
  const cause = error instanceof RobotTransportError ? error.cause : error;
  return Boolean(cause && typeof cause === "object" && "code" in cause && cause.code === 8)
    || (cause instanceof Error && !("code" in cause) && cause.message === "Server does not support this extended request");
}

function timeoutError(): RobotTransportError {
  return new RobotTransportError("timed_out", "SFTP transfer timed out");
}

function abortedOperation(signal: AbortSignal): RobotTransportError {
  if (signal.reason instanceof RobotTransportError) return signal.reason;
  if (signal.reason?.name === "TimeoutError") return timeoutError();
  return new RobotTransportError("cancelled", "SFTP to the robot was cancelled");
}

function guarded<T>(
  signal: AbortSignal,
  timeoutMs: number,
  start: (resolve: (value: T) => void, reject: (reason: unknown) => void, progress: () => void) => void,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    if (signal.aborted) {
      reject(abortedOperation(signal));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => finish(() => reject(timeoutError())), timeoutMs);
    timer.unref();
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", onAbort);
      callback();
    };
    const onAbort = () => finish(() => reject(abortedOperation(signal)));
    signal.addEventListener("abort", onAbort, { once: true });
    try {
      start(
        (value) => finish(() => resolve(value)),
        (error) => finish(() => reject(error)),
        () => { if (!settled) timer.refresh(); },
      );
    } catch (error) {
      finish(() => reject(error));
    }
  });
}

class Ssh2RobotSession implements RobotSftpSession {
  constructor(
    private readonly client: Client,
    private readonly sftp: SFTPWrapper,
    readonly hostKeyFingerprint: string,
    private readonly sessionSignal: AbortSignal,
    private readonly timeoutMs: number,
    private readonly cleanup: () => void,
  ) {}

  private command(signal: AbortSignal, start: (callback: Callback) => void): Promise<void> {
    return guarded(AbortSignal.any([signal, this.sessionSignal]), this.timeoutMs, (resolve, reject) => {
      start((error) => error ? reject(operationError(error)) : resolve());
    });
  }

  private async directoryStat(target: string, signal: AbortSignal): Promise<Stats | null> {
    let stat = await guarded<Stats | null>(signal, this.timeoutMs, (resolve, reject) => {
      this.sftp.lstat(target, (error, value) => {
        if (!error) resolve(value);
        else if ((error as Error & { code?: number }).code === 2) resolve(null);
        else reject(operationError(error));
      });
    });
    // LabVIEW's runtime directory may be linked into the lvuser home. Follow
    // directories only; read/exists still reject links at selected file names.
    if (stat?.isSymbolicLink()) {
      stat = await guarded<Stats>(signal, this.timeoutMs, (resolve, reject) => {
        this.sftp.stat(target, (error, value) => error ? reject(operationError(error)) : resolve(value));
      });
    }
    return stat;
  }

  async ensureDirectory(directory: string, create: boolean, signal: AbortSignal): Promise<{ created: boolean }> {
    directory = validateRobotFileDirectory(directory);
    let created = false;
    const parts = directory.split("/").filter(Boolean);
    for (let index = 1; index <= parts.length; index += 1) {
      const target = `/${parts.slice(0, index).join("/")}`;
      const combined = AbortSignal.any([signal, this.sessionSignal]);
      let stat = await this.directoryStat(target, combined);
      if (!stat) {
        // Required system/account roots cannot be created by an upload. Detect
        // them during the read-only probe too, before presenting a usable target.
        if (index <= 2) {
          const hint = parts[0] === "natinst"
            ? " LabVIEW's runtime path directory is normally /home/lvuser/natinst/bin/Paths; check the selected destination."
            : " Check the robot filesystem and selected destination.";
          throw new RobotTransportError("transfer_failed", `Required robot directory ${target} is unavailable.${hint}`);
        }
        // Probe tolerates missing upload directories, but never creates anything.
        if (!create) return { created: false };
        try {
          await this.command(combined, (callback) => this.sftp.mkdir(target, { mode: 0o755 }, callback));
          if (index === parts.length) created = true;
        } catch (error) {
          const cause = error instanceof RobotTransportError ? error.cause : error;
          const code = cause && typeof cause === "object" && "code" in cause ? cause.code : undefined;
          // SFTP v3 reports an existing-directory race as generic FAILURE (4).
          // Confirm it became a directory, without claiming this upload created it.
          if (combined.aborted || (code !== 4 && code !== 11 && code !== "EEXIST")) throw error;
          stat = await this.directoryStat(target, combined);
          if (!stat) throw error;
          if (!stat.isDirectory() || stat.isSymbolicLink()) {
            throw new RobotTransportError("transfer_failed", "Robot destination contains a non-directory");
          }
        }
      } else if (!stat.isDirectory() || stat.isSymbolicLink()) {
        throw new RobotTransportError("transfer_failed", "Robot destination contains a non-directory");
      }
    }
    return { created };
  }

  /** Deployed `.bdx` files, or with `robotFiles` the folder's safely named `.robot` files. */
  async listPathFiles(directory: string, signal: AbortSignal, robotFiles = false): Promise<RobotPathFiles> {
    const target = validateRobotFileDirectory(directory);
    const combined = AbortSignal.any([signal, this.sessionSignal]);
    const handle = await guarded<Buffer | null>(combined, this.timeoutMs, (resolve, reject) => {
      this.sftp.opendir(target, (error, value) => {
        if (!error) resolve(value);
        else if ((error as Error & { code?: number }).code === 2) resolve(null);
        else reject(operationError(error));
      });
    });
    if (!handle) return { files: [], missing: true, truncated: false };

    const files = new Map<string, RobotPathFiles["files"][number]>();
    let inspected = 0, batches = 0;
    try {
      for (;;) {
        if (++batches > 1024) throw new RobotTransportError("transfer_failed", "The robot folder has too many batches to inspect");
        const entries = await guarded<FileEntryWithStats[] | null>(combined, this.timeoutMs, (resolve, reject) => {
          this.sftp.readdir(handle, (error, values) => {
            if (!error) resolve(values);
            else if ((error as Error & { code?: number }).code === 1) resolve(null);
            else reject(operationError(error));
          });
        });
        if (!entries) return { files: [...files.values()], missing: false, truncated: false };
        for (const { filename, attrs } of entries) {
          if (++inspected > 10_000) throw new RobotTransportError("transfer_failed", "The robot folder has too many entries to inspect");
          const listed = robotFiles ? /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,119}\.robot$/.test(filename) : isDeployedPathName(filename);
          if (!listed || !attrs.isFile() || attrs.isSymbolicLink() || files.has(filename)) continue;
          if (files.size === 256) return { files: [...files.values()], missing: false, truncated: true };
          files.set(filename, { fileName: filename, size: attrs.size ?? 0, mtime: (attrs.mtime ?? 0) * 1000 });
        }
      }
    } finally {
      // The caller closes the SSH session even when the operation is cancelled.
      if (!combined.aborted) await this.command(combined, (done) => this.sftp.close(handle, done));
    }
  }

  async read(file: RobotRemoteFile, maxBytes: number, signal: AbortSignal): Promise<Buffer> {
    if (!Number.isInteger(maxBytes) || maxBytes < 1 || maxBytes > 24 * 1024 * 1024) {
      throw new RobotTransportError("invalid_request", "Remote Bordeaux read limit is invalid");
    }
    const target = remotePath(file, true);
    const stat = await guarded<Stats>(AbortSignal.any([signal, this.sessionSignal]), this.timeoutMs, (resolve, reject) => {
      this.sftp.lstat(target, (error, value) => error ? reject(operationError(error)) : resolve(value));
    });
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size < 0 || stat.size > maxBytes) {
      throw new RobotTransportError("transfer_failed", "Remote Bordeaux file is not a bounded regular file");
    }
    let stream: ReturnType<SFTPWrapper["createReadStream"]> | undefined;
    try {
      return await guarded<Buffer>(AbortSignal.any([signal, this.sessionSignal]), this.timeoutMs, (resolve, reject, progress) => {
        const chunks: Buffer[] = [];
        let total = 0;
        stream = this.sftp.createReadStream(target);
        stream.on("data", (chunk: Buffer) => {
          total += chunk.length;
          if (total > maxBytes) {
            reject(new RobotTransportError("transfer_failed", "Remote Bordeaux file exceeded its read limit"));
          } else {
            chunks.push(Buffer.from(chunk));
            progress();
          }
        });
        stream.on("error", (error: Error) => reject(operationError(error)));
        stream.once("end", () => resolve(Buffer.concat(chunks, total)));
      });
    } finally {
      if (stream && !stream.readableEnded) stream.destroy();
    }
  }

  private async writeBytes(target: string, contents: Buffer, flag: "w" | "wx", signal: AbortSignal): Promise<void> {
    const handle = await guarded<Buffer>(AbortSignal.any([signal, this.sessionSignal]), this.timeoutMs, (resolve, reject) => {
      // Admin uploads must remain readable by LabVIEW running as lvuser.
      this.sftp.open(target, flag, 0o644, (error, value) => error ? reject(operationError(error)) : resolve(value));
    });
    const close = (operation: AbortSignal) => this.command(operation, (done) => this.sftp.close(handle, done));
    try {
      let offset = 0;
      while (offset < contents.length) {
        const writes: Promise<void>[] = [];
        for (let index = 0; index < WRITES_IN_FLIGHT && offset < contents.length; index += 1) {
          const start = offset;
          const length = Math.min(WRITE_CHUNK_BYTES, contents.length - start);
          writes.push(this.command(signal, (done) => this.sftp.write(handle, contents, start, length, start, done)));
          offset += length;
        }
        // Drain this group before closing the handle or writing the next group.
        const results = await Promise.allSettled(writes);
        const failure = results.find((result) => result.status === "rejected");
        if (failure) throw failure.reason;
      }
      if (signal.aborted) throw abortedOperation(signal);
    } catch (error) {
      try { await close(AbortSignal.timeout(2_000)); } catch { /* Preserve the write failure. */ }
      throw error;
    }
    await close(signal);
  }

  write(file: RobotRemoteFile, contents: Buffer, signal: AbortSignal): Promise<void> {
    if (file.kind !== "pathTemporary") {
      throw new RobotTransportError("invalid_request", "Bordeaux can write only a temporary path file");
    }
    return this.writeBytes(remotePath(file), contents, "wx", signal);
  }

  async exists(file: RobotRemoteFile, signal: AbortSignal): Promise<boolean> {
    const target = remotePath(file, true);
    return guarded<boolean>(AbortSignal.any([signal, this.sessionSignal]), this.timeoutMs, (resolve, reject) => {
      this.sftp.lstat(target, (error, stat) => {
        if (!error) {
          if (stat.isSymbolicLink() || !stat.isFile()) reject(new RobotTransportError("transfer_failed", "Remote Bordeaux path is not a regular file"));
          else resolve(true);
          return;
        }
        const code = (error as Error & { code?: number | string }).code;
        if (code === 2 || code === "ENOENT" || code === "NO_SUCH_FILE") resolve(false);
        else reject(operationError(error));
      });
    });
  }

  renameSameDirectory(from: RobotRemoteFile, to: RobotRemoteFile, signal: AbortSignal, verifiedContents: Buffer): Promise<void> {
    if (from.kind !== "pathTemporary" || to.kind !== "pathFile" || from.directory !== to.directory || from.fileName !== to.fileName) {
      throw new RobotTransportError("invalid_request", "Bordeaux atomic rename must move one temporary path file onto its final name");
    }
    const source = remotePath(from);
    const destination = remotePath(to);
    if (path.posix.dirname(source) !== path.posix.dirname(destination)) {
      throw new RobotTransportError("invalid_request", "Bordeaux atomic rename must remain in one remote directory");
    }
    const combined = AbortSignal.any([signal, this.sessionSignal]);
    return this.command(combined, (callback) => {
      this.sftp.ext_openssh_rename(source, destination, callback);
    }).catch(async (error: unknown) => {
      // Servers without OpenSSH's optional POSIX rename extension get a plain rename, or a verified overwrite.
      if (combined.aborted || !unsupportedRename(error)) throw error;
      if (!await this.exists(to, combined)) {
        await this.command(combined, (callback) => this.sftp.rename(source, destination, callback));
        return;
      }
      // A robot's details are replaced only in one step: an overwrite cut short would leave a truncated file that
      // Pull can't read, in place of details that may exist nowhere else. Paths and routines keep the verified
      // overwrite below; a failure there is reported as possibly replaced, and the next Push sends them again.
      if (/\.robot$/i.test(to.fileName)) {
        throw new RobotFileKeptError(to.fileName, `The robot’s SFTP server can’t replace a file in one step (it lacks the posix-rename extension), so ${to.fileName} on the robot was left as it was. Delete it on the robot to push new details`);
      }
      await this.writeBytes(destination, verifiedContents, "w", combined);
      await this.remove(from, combined);
      // uploadRobotFiles verifies the final bytes; a failed copy is reported as
      // potentially replaced, never rolled back by deleting the user's file.
    });
  }

  remove(file: RobotRemoteFile, signal: AbortSignal): Promise<void> {
    if (file.kind !== "pathTemporary") {
      throw new RobotTransportError("invalid_request", "Bordeaux cleanup can remove only a temporary path file");
    }
    return this.command(signal, (callback) => this.sftp.unlink(remotePath(file), callback));
  }

  async close(): Promise<void> {
    this.cleanup();
    this.sftp.end();
    this.client.end();
  }
}

export async function connectRobotSftp(request: RobotConnectRequest): Promise<RobotSftpSession> {
  if (request.signal.aborted) throw new RobotTransportError("cancelled", "SFTP to the robot was cancelled");
  if (!Number.isInteger(request.timeoutMs) || request.timeoutMs < 1 || request.timeoutMs > 120_000) {
    throw new RobotTransportError("invalid_request", "Robot SFTP timeout must be between 1 and 120000 milliseconds");
  }
  const username = request.credentials.username;
  const client = new Client();
  const controller = new AbortController();
  let rejectedHostKey = false;
  let observedFingerprint = "";
  const cancel = () => {
    controller.abort(abortedOperation(request.signal));
    client.destroy();
  };
  request.signal.addEventListener("abort", cancel, { once: true });
  const cleanup = () => request.signal.removeEventListener("abort", cancel);

  try {
    const sftp = await guarded<SFTPWrapper>(controller.signal, request.timeoutMs, (resolve, reject) => {
      client.once("ready", () => {
        client.sftp((error, channel) => error ? reject(error) : resolve(channel));
      });
      client.on("error", reject);
      client.once("close", () => controller.abort(new RobotTransportError("unavailable", UNAVAILABLE_MESSAGE)));
      client.connect({
        host: request.endpoint.host,
        port: request.endpoint.port,
        username,
        readyTimeout: request.timeoutMs,
        keepaliveInterval: Math.min(2_000, Math.max(250, Math.floor(request.timeoutMs / 3))),
        keepaliveCountMax: 2,
        password: request.credentials.password,
        hostVerifier: (key: Buffer) => {
          observedFingerprint = fingerprint(key);
          if (request.expectedHostKeyFingerprint && observedFingerprint !== request.expectedHostKeyFingerprint) {
            rejectedHostKey = true;
            return false;
          }
          return true;
        },
      });
      client.setNoDelay(true);
    });
    if (!observedFingerprint) throw new RobotTransportError("unavailable", UNAVAILABLE_MESSAGE);
    return new Ssh2RobotSession(client, sftp, observedFingerprint, controller.signal, request.timeoutMs, cleanup);
  } catch (error) {
    cleanup();
    client.destroy();
    if (rejectedHostKey) {
      throw new RobotTransportError("re_pair_required", "The robot SSH host key changed; explicitly re-pair this robot before transferring data");
    }
    if (error instanceof RobotTransportError) throw error;
    // ssh2 marks a refused login (wrong account or password) with this level.
    if (error && typeof error === "object" && "level" in error && error.level === "client-authentication") {
      throw new RobotTransportError("auth_rejected", `The robot rejected SSH login for ${username}`, { cause: error });
    }
    throw operationError(error);
  }
}
