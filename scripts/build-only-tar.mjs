import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/*
 * Temporary exception for tar advisories that only tar 8 fixes. tar 8 is a new API (no Node streams, no `sync`, a new
 * `create()`), and node-gyp and app-builder-lib still require tar@^7: node-gyp pipes the Node headers download through
 * tar.extract() as a stream, and app-builder-lib calls the v7 create(options, files). So tar can't be overridden to 8.
 *
 * Here tar only unpacks build-time downloads fetched over HTTPS, and creates archives of our own build. It is never in
 * the production tree. node-gyp extracts the Node headers into a temporary folder before it compares their checksum, so
 * that step trusts nodejs.org over HTTPS. The exception holds only while every locked tar is TAR_VERSION and dev-only;
 * any other tar advisory, version or production use fails the audit.
 * Remove it once node-gyp and app-builder-lib accept tar 8.
 */
export const TAR_VERSION = "7.5.24";
export const tarAdvisories = new Set([
  "https://github.com/advisories/GHSA-25mm-r35j-6hgm", // sync extraction never completes after a failed entry
  "https://github.com/advisories/GHSA-343g-5v7x-x325", // a long link target exhausts memory in path reservation
  "https://github.com/advisories/GHSA-3wwj-8j6r-q339", // chained symlinks escape the extraction folder
  "https://github.com/advisories/GHSA-4pf9-5fpx-xmr6", // a symlink chain in the archive escapes the extraction folder
  "https://github.com/advisories/GHSA-5qxq-cgm8-6j7r", // a deep symlink target exhausts memory in path reservation
  "https://github.com/advisories/GHSA-6wwr-g865-f46r", // a nested symlink target escapes the extraction folder
  "https://github.com/advisories/GHSA-72fp-85cc-g945", // a zstd header crashes Node without native zstd
  "https://github.com/advisories/GHSA-7c32-79xj-j3jp", // a small archive exhausts memory or CPU in path reservation
  "https://github.com/advisories/GHSA-9239-v992-p74f", // the decompression ratio limit is checked after memory is allocated
  "https://github.com/advisories/GHSA-98v3-7xjr-fg83", // async extraction deadlocks on a link to a relative of its own path
  "https://github.com/advisories/GHSA-9hmx-4f52-v64x", // decompressed data is buffered without backpressure
  "https://github.com/advisories/GHSA-ffhw-4r4q-5cwv", // a global PAX header injects link targets past strict mode
  "https://github.com/advisories/GHSA-gvrf-jx37-rjv5", // '..' after a symlink in the archive escapes the extraction folder
  "https://github.com/advisories/GHSA-hqgx-p3r3-2cfg", // a backslash in a symlink target escapes the extraction folder
  "https://github.com/advisories/GHSA-jmj2-9c5q-vw73", // entry paths ending in '/.' escape the extraction folder
  "https://github.com/advisories/GHSA-mhqm-9wj8-w7r4", // a nested symlink with '..' escapes the extraction folder
  "https://github.com/advisories/GHSA-mpg7-vg3p-wc3m", // newlines in PAX records forge entry attributes
  "https://github.com/advisories/GHSA-qv2w-fc3h-pm27", // PAX sizes applied to meta entries misframe the archive
  "https://github.com/advisories/GHSA-rgjp-p5j7-w36x", // PAX headers split on newlines drop or forge records
  "https://github.com/advisories/GHSA-wpwg-r92p-fjjh", // names cut at NUL bytes differ from other readers
  "https://github.com/advisories/GHSA-xm6h-2993-3ch9", // deep symlink targets use quadratic memory in path reservation
]);

/** The locked tar copies the exception covers: all of them when each is TAR_VERSION and dev-only, else none. */
export function buildOnlyTar(base = root) {
  const lock = JSON.parse(fs.readFileSync(path.join(base, "package-lock.json"), "utf8"));
  const copies = Object.entries(lock.packages).filter(([name]) => /(^|\/)node_modules\/tar$/.test(name));
  return copies.length && copies.every(([, entry]) => entry.version === TAR_VERSION && entry.dev === true && !entry.link) ? copies.map(([name]) => name) : [];
}
