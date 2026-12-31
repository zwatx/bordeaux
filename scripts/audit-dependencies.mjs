import { spawnSync } from "node:child_process";
import { auditFailures, verifyPicomatch } from "./picomatch-security.mjs";
import { buildOnlyTar, TAR_VERSION } from "./build-only-tar.mjs";

// Fail closed if install scripts were skipped, a copy changed, or audit failed.
const copies = verifyPicomatch();
const result = spawnSync("npm audit --json", { shell: true, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
if (result.error || ![0, 1].includes(result.status)) throw result.error ?? new Error(result.stderr || "npm audit failed");
const report = JSON.parse(result.stdout);
const tarCopies = buildOnlyTar();
const failures = auditFailures(report, copies, tarCopies);
console.log(JSON.stringify(report, null, 2));
console.log("GHSA-fc5q-39xc-vjpf: installed parser matches the verified Bordeaux patch.");
console.log(tarCopies.length ? `tar ${TAR_VERSION}: reviewed build-only advisories excepted on ${tarCopies.join(", ")}.` : "tar: no exception (a locked copy is not the reviewed build-only version).");
if (failures.length) throw new Error(`Unpatched high/critical audit findings: ${failures.join(", ")}`);
console.log("Dependency audit passed: no unpatched high/critical findings.");
