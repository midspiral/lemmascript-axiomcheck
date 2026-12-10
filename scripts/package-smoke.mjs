#!/usr/bin/env node
/**
 * Package tarball smoke test:
 *   1. Packs `lemmascript-axiomcheck` into a real `.tgz` via `npm pack`.
 *   2. Checks that `dist/cli.js`, `dist/index.js`, `dist/index.d.ts`, `LICENSE`,
 *      and `README.md` are packed, and no `test/` files leaked in.
 *   3. Installs the tarball offline into an isolated temp consumer directory
 *      (creating the real `node_modules/.bin/lemmascript-axiomcheck` symlink).
 *   4. Runs `--version` and `--help` through the npm bin symlink.
 *   5. Imports `"lemmascript-axiomcheck"` and `"lemmascript-axiomcheck/cli"` as ESM
 *      and verifies `resolveLsc()` finds a project-local `node_modules/lemmascript`
 *      from `cwd` even when installed in a separate location.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const pkgRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const pkgJson = JSON.parse(readFileSync(path.join(pkgRoot, "package.json"), "utf8"));

const workDir = mkdtempSync(path.join(os.tmpdir(), "lemmascript-axiomcheck-pkg-"));
const cacheDir = path.join(workDir, "npm-cache");
const packDir = path.join(workDir, "pack");
const appDir = path.join(workDir, "consumer");
const localProjectDir = path.join(workDir, "local-project");

mkdirSync(cacheDir, { recursive: true });
mkdirSync(packDir, { recursive: true });
mkdirSync(appDir, { recursive: true });
mkdirSync(localProjectDir, { recursive: true });

const childEnv = { ...process.env };
delete childEnv.npm_config_dry_run;
delete childEnv.NPM_CONFIG_DRY_RUN;

try {
  // 1. Pack tarball (explicitly disable dry-run in case invoked from `npm publish --dry-run`)
  const packOut = execFileSync(
    "npm",
    ["pack", "--dry-run=false", "--pack-destination", packDir, "--cache", cacheDir, "--silent"],
    { cwd: pkgRoot, encoding: "utf8", env: childEnv },
  ).trim();
  const tgzName = packOut.split(/\r?\n/).pop();
  assert.ok(tgzName && tgzName.endsWith(".tgz"), `Expected .tgz filename from npm pack, got: ${packOut}`);
  const tgzPath = path.join(packDir, tgzName);

  // 2. Verify tarball contents
  const entries = execFileSync("tar", ["-tf", tgzPath], { encoding: "utf8" })
    .split(/\r?\n/)
    .filter(Boolean);
  for (const required of [
    "package/dist/cli.js",
    "package/dist/index.js",
    "package/dist/index.d.ts",
    "package/LICENSE",
    "package/README.md",
  ]) {
    assert.ok(entries.includes(required), `Missing ${required} in packed tarball:\n${entries.join("\n")}`);
  }
  assert.ok(
    !entries.some(e => e.startsWith("package/test/") || e.startsWith("package/dist/test/") || e.startsWith("package/examples/")),
    `Test or example files leaked into packed tarball:\n${entries.join("\n")}`,
  );

  // 3. Install tarball into fresh consumer project (offline; package has 0 runtime deps)
  writeFileSync(
    path.join(appDir, "package.json"),
    JSON.stringify({ name: "smoke-consumer", private: true, type: "module" }, null, 2) + "\n",
  );
  execFileSync(
    "npm",
    [
      "install",
      "--dry-run=false",
      "--offline",
      "--no-audit",
      "--no-fund",
      "--ignore-scripts",
      "--cache",
      cacheDir,
      tgzPath,
    ],
    { cwd: appDir, stdio: "pipe", env: childEnv },
  );

  // 4. Execute CLI through the real npm symlink
  const binPath = path.join(appDir, "node_modules/.bin/lemmascript-axiomcheck");
  const versionOut = execFileSync(binPath, ["--version"], { cwd: appDir, encoding: "utf8" }).trim();
  assert.equal(versionOut, pkgJson.version, `Expected --version to print ${pkgJson.version}, got: ${versionOut}`);

  const helpOut = execFileSync(binPath, ["--help"], { cwd: appDir, encoding: "utf8" });
  assert.match(helpOut, /^Usage: lemmascript-axiomcheck/, "Expected --help to print CLI usage on stdout");

  // 5. Verify ESM exports and cwd-based resolveLsc
  const fakeLsc = path.join(localProjectDir, "node_modules/lemmascript/tools/dist/lsc.js");
  mkdirSync(path.dirname(fakeLsc), { recursive: true });
  writeFileSync(
    path.join(localProjectDir, "node_modules/lemmascript/package.json"),
    JSON.stringify({ name: "lemmascript", version: "0.6.20" }) + "\n",
  );
  writeFileSync(fakeLsc, "// stub lsc\n");

  const probeScript = path.join(appDir, "probe.mjs");
  writeFileSync(
    probeScript,
    `import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import * as root from "lemmascript-axiomcheck";
import * as cli from "lemmascript-axiomcheck/cli";

assert.equal(typeof root.checkFile, "function");
assert.equal(typeof root.resolveLsc, "function");
assert.equal(typeof root.generateProbes, "function");
assert.equal(typeof root.renderProbeFile, "function");
assert.equal(typeof root.parseDafnyTextLog, "function");
assert.equal(typeof cli.runCli, "function");

const inv = root.resolveLsc(undefined, ${JSON.stringify(localProjectDir)});
assert.equal(realpathSync(inv.prefixArgs[0]), realpathSync(${JSON.stringify(fakeLsc)}));
console.log("ESM imports + resolveLsc OK");
`,
  );

  const probeOut = execFileSync(process.execPath, [probeScript], {
    cwd: appDir,
    encoding: "utf8",
    env: { ...process.env, LSC_BIN: "", LEMMASCRIPT: "", LEMMASCRIPT_ROOT: "" },
  }).trim();
  assert.equal(probeOut, "ESM imports + resolveLsc OK");

  console.log(`Package smoke test passed (${tgzName}): symlink CLI, exports, and resolveLsc verified.`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
