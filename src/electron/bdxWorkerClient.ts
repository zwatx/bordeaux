import path from "node:path";
import type { BuiltRobotBinary } from "../core/export/robotBinary";
import type { PathExportOutcome } from "../core/export/pathExports";
import type { BdxBatchJob, BdxJob, BdxOutcomesJob } from "./bdxProtocol";
import { runWorkerTask } from "./workerTask";
export function buildBdxOffThread(job: BdxJob, signal?: AbortSignal): Promise<BuiltRobotBinary> {
  return signal ? runWorkerTask(path.join(__dirname, "bdxWorker.js"), job, "BDX export", signal, { waitForTermination: true }) : runWorkerTask(path.join(__dirname, "bdxWorker.js"), job, "BDX export");
}

/** Clone the reviewed project once and build selected paths sequentially in one worker. */
export function buildBdxBatchOffThread(job: BdxBatchJob, signal?: AbortSignal): Promise<BuiltRobotBinary[]> {
  return signal ? runWorkerTask(path.join(__dirname, "bdxWorker.js"), job, "BDX path preparation", signal, { waitForTermination: true }) : runWorkerTask(path.join(__dirname, "bdxWorker.js"), job, "BDX path preparation");
}

/** Save's build: a path that can't be driven comes back with its reason instead of failing the rest. */
export function buildBdxOutcomesOffThread(job: BdxOutcomesJob, signal: AbortSignal): Promise<PathExportOutcome[]> {
  return runWorkerTask(path.join(__dirname, "bdxWorker.js"), job, "BDX export", signal, { waitForTermination: true });
}
