import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/*
 * Temporary exception for tar advisories that only tar 8 fixes. tar 8 is a new API (no Node streams, no `sync`, a new
 * `create()`), and node-gyp and app-builder-lib still require tar@^7: node-gyp pipes the Node headers download through
 * tar.extract() as a stream, and app-builder-lib calls the v7 create(options, files). So tar can't be overridden to 8.
 *
 * Here tar only unpacks build-time downloads (Node headers, Electron) fetched over HTTPS and checked against their
 * checksums, and creates archives of our own build. It is never in the production tree. The exception holds only while
 * every locked tar is TAR_VERSION and dev-only; any other tar advisory, version or production use fails the audit.
 * Remove it once node-gyp and app-builder-lib accept tar 8.
 */
export const TAR_VERSION = "7.5.24";
export const tarAdvisories = new Set([
  "https://github.com/advisories/GHSA-25mm-r35j-6hgm", // node-tar UnpackSync never completes sync-stream extraction after any failing entry (PEND/UNPEND imba
  "https://github.com/advisories/GHSA-3wwj-8j6r-q339", // node-tar: Symlink containment bypass via chained symlinks lets tar.x() create links that resolve out
  "https://github.com/advisories/GHSA-4pf9-5fpx-xmr6", // node-tar: Symlink target escapes the extraction directory through an in-archive symlink chain
  "https://github.com/advisories/GHSA-6wwr-g865-f46r", // node-tar: Nested symlink target can escape node-tar extraction root
  "https://github.com/advisories/GHSA-72fp-85cc-g945", // node-tar crashes the process with an uncaught exception on a 4-byte zstd magic header when the Node
  "https://github.com/advisories/GHSA-7c32-79xj-j3jp", // node-tar: A small archive exhausts memory or CPU through path-reservation bookkeeping
  "https://github.com/advisories/GHSA-98v3-7xjr-fg83", // node-tar async extraction deadlocks permanently when an entry's linkpath is a hierarchical relative
  "https://github.com/advisories/GHSA-9hmx-4f52-v64x", // node-tar: Decompression within the ratio limit is buffered in memory without backpressure, and zero-
  "https://github.com/advisories/GHSA-ffhw-4r4q-5cwv", // node-tar: Global PAX extended header injects attacker-controlled linkpath into tar.Parser entries, b
  "https://github.com/advisories/GHSA-gvrf-jx37-rjv5", // node-tar: Symlink linkpath escape check is lexical: '..' after an in-archive symlink creates symlink
  "https://github.com/advisories/GHSA-hqgx-p3r3-2cfg", // node-tar: SymbolicLink extraction escapes the extraction directory on non-Windows hosts via a backsl
  "https://github.com/advisories/GHSA-jmj2-9c5q-vw73", // node-tar: Symlink linkpath containment bypass via entry paths ending in '/.'
  "https://github.com/advisories/GHSA-mhqm-9wj8-w7r4", // node-tar: Symlink containment bypass via nested symlink + '..' (lexical linkpath check)
  "https://github.com/advisories/GHSA-mpg7-vg3p-wc3m", // node-tar: Newline injection in PAX extended-header records enables entry-attribute forgery (path ove
  "https://github.com/advisories/GHSA-qv2w-fc3h-pm27", // node-tar: Archive framing differential from PAX size still being applied to GNU/PAX meta entries via
  "https://github.com/advisories/GHSA-rgjp-p5j7-w36x", // node-tar parses PAX extended headers by newline-splitting instead of length-delimiting, causing reco
  "https://github.com/advisories/GHSA-wpwg-r92p-fjjh", // node-tar: Incomplete NUL-byte truncation in ustar, GNU, and PAX names causes name differentials and
  "https://github.com/advisories/GHSA-xm6h-2993-3ch9", // node-tar PathReservations.getDirs() quadratic memory amplification via unbounded symlink linkpath de
]);

/** The locked tar copies the exception covers: all of them when each is TAR_VERSION and dev-only, else none. */
export function buildOnlyTar(base = root) {
  const lock = JSON.parse(fs.readFileSync(path.join(base, "package-lock.json"), "utf8"));
  const copies = Object.entries(lock.packages).filter(([name]) => name.endsWith("node_modules/tar"));
  return copies.length && copies.every(([, entry]) => entry.version === TAR_VERSION && entry.dev === true) ? copies.map(([name]) => name) : [];
}
