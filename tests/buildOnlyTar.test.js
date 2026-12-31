import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { auditFailures } from "../scripts/picomatch-security.mjs";
import { TAR_VERSION, buildOnlyTar, tarAdvisories } from "../scripts/build-only-tar.mjs";

const tarNodes = ["node_modules/tar"];
const reviewed = [...tarAdvisories].slice(0, 2).map((url) => ({ url, severity: "high" }));
const audit = (tar, others = {}) => ({ auditReportVersion: 2, metadata: {}, vulnerabilities: {
  tar: { severity: "high", nodes: tarNodes, via: tar },
  "node-gyp": { severity: "high", nodes: ["node_modules/node-gyp"], via: ["tar"] },
  ...others,
} });

it("passes reviewed tar advisories, and packages flagged only through them, on the covered copy", () => {
  expect(auditFailures(audit(reviewed), [], tarNodes)).toEqual([]);
});

it("fails a tar advisory nobody reviewed, a critical one included", () => {
  const unreviewed = { url: "https://github.com/advisories/GHSA-new", severity: "high" };
  expect(auditFailures(audit([...reviewed, unreviewed]), [], tarNodes)).toEqual(["tar", "node-gyp"]);
  expect(auditFailures(audit([{ ...unreviewed, severity: "critical" }]), [], tarNodes)).toEqual(["tar", "node-gyp"]);
  // The review covered high findings, so a reviewed advisory that becomes critical fails too.
  expect(auditFailures(audit([{ ...reviewed[0], severity: "critical" }]), [], tarNodes)).toEqual(["tar", "node-gyp"]);
  const critical = audit(reviewed);
  critical.vulnerabilities.tar.severity = "critical";
  expect(auditFailures(critical, [], tarNodes)).toEqual(["tar", "node-gyp"]);
  // Reviewed advisories never excuse another package, even one reported on the covered copy.
  for (const nodes of [["node_modules/other"], tarNodes]) {
    expect(auditFailures({ ...audit(reviewed), vulnerabilities: { other: { severity: "high", nodes, via: reviewed } } }, [], tarNodes)).toEqual(["other"]);
  }
});

it("fails every tar advisory when the exception does not cover the copies npm reports", () => {
  expect(auditFailures(audit(reviewed), [])).toEqual(["tar", "node-gyp"]);
  expect(auditFailures(audit(reviewed), [], ["node_modules/elsewhere/tar"])).toEqual(["tar", "node-gyp"]);
  const unplaced = audit(reviewed);
  unplaced.vulnerabilities.tar.nodes = [];
  expect(auditFailures(unplaced, [], tarNodes)).toEqual(["tar", "node-gyp"]);
});

it("covers tar only while every locked copy is the reviewed version and dev-only", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "bordeaux-tar-"));
  const lock = (packages) => { fs.writeFileSync(path.join(folder, "package-lock.json"), JSON.stringify({ packages })); return buildOnlyTar(folder); };
  try {
    expect(lock({ "node_modules/tar": { version: TAR_VERSION, dev: true } })).toEqual(tarNodes);
    expect(lock({ "node_modules/tar": { version: "7.5.25", dev: true } })).toEqual([]);
    expect(lock({ "node_modules/tar": { version: TAR_VERSION } })).toEqual([]);
    expect(lock({ "node_modules/tar": { version: TAR_VERSION, dev: true }, "node_modules/x/node_modules/tar": { version: "7.4.3", dev: true } })).toEqual([]);
    expect(lock({ "node_modules/tar": { version: TAR_VERSION, dev: true }, "node_modules/x/node_modules/tar": { version: TAR_VERSION } })).toEqual([]);
    expect(lock({ "node_modules/tar": { link: true, version: TAR_VERSION, dev: true } })).toEqual([]);
    expect(lock({ "node_modules/tar-stream": { version: "3.1.7", dev: true }, "other_node_modules/tar": { version: TAR_VERSION, dev: true } })).toEqual([]);
  } finally { fs.rmSync(folder, { recursive: true, force: true }); }
  expect(buildOnlyTar()).toEqual(tarNodes);
});
