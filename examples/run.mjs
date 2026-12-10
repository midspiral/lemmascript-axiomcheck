#!/usr/bin/env node
/**
 * Run every showcase example in `examples/` on an isolated temp copy and verify
 * its output matches the checked-in `<name>.out` snapshot (or rewrite snapshots
 * when `--update` is passed).
 *
 * Usage:
 *   node examples/run.mjs                 # check all examples
 *   node examples/run.mjs --update        # regenerate *.out snapshots
 *   node examples/run.mjs lone-surrogate-scalar code-point-edge
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const examplesDir = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(examplesDir, "..");
const cliPath = path.join(repoRoot, "src", "cli.ts");

const update = process.argv.includes("--update");
const selected = process.argv.slice(2).filter(arg => arg !== "--update");

function discoverExamples() {
  const entries = readdirSync(examplesDir).sort();
  const list = [];
  for (const entry of entries) {
    const full = path.join(examplesDir, entry);
    if (entry.endsWith(".ts")) {
      list.push({ name: entry.slice(0, -3), kind: "file", relTarget: `examples/${entry}`, src: full });
    } else if (statSync(full).isDirectory() && existsSync(path.join(full, "parse.ts"))) {
      list.push({ name: entry, kind: "dir", relTarget: `examples/${entry}/parse.ts`, src: full });
    }
  }
  return list;
}

const all = discoverExamples();
for (const name of selected) {
  assert.ok(all.some(e => e.name === name), `Unknown example: ${name}`);
}
const toRun = selected.length > 0 ? all.filter(e => selected.includes(e.name)) : all;

const workRoot = realpathSync(mkdtempSync(path.join(tmpdir(), "axiomcheck-examples-")));

try {
  for (const ex of toRun) {
    const caseDir = path.join(workRoot, ex.name);
    let targetPath;
    let normalizeRoot;
    let displayPrefix;

    if (ex.kind === "file") {
      cpSync(ex.src, path.join(caseDir, path.basename(ex.src)));
      writeFileSync(path.join(caseDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
      targetPath = path.join(caseDir, path.basename(ex.src));
      normalizeRoot = caseDir;
      displayPrefix = "examples";
    } else {
      cpSync(ex.src, caseDir, { recursive: true });
      writeFileSync(path.join(caseDir, "tsconfig.json"), JSON.stringify({ compilerOptions: { strict: true } }));
      targetPath = path.join(caseDir, "parse.ts");
      normalizeRoot = caseDir;
      displayPrefix = `examples/${ex.name}`;
    }

    const res = spawnSync(process.execPath, [cliPath, "--gen", targetPath], {
      cwd: repoRoot,
      encoding: "utf8",
      timeout: 180_000,
    });
    assert.ifError(res.error);
    assert.ok(res.status === 0 || res.status === 1, `Unexpected exit ${res.status}:\n${res.stdout}${res.stderr}`);

    const raw = (res.stdout + res.stderr).replaceAll(normalizeRoot, displayPrefix).trimEnd();
    const rendered = [
      `$ lemmascript-axiomcheck --gen ${ex.relTarget}`,
      `exit ${res.status}`,
      "",
      raw,
      "",
    ].join("\n");

    const outPath = path.join(examplesDir, `${ex.name}.out`);
    if (update) {
      writeFileSync(outPath, rendered);
      console.log(`Updated examples/${ex.name}.out (exit ${res.status})`);
    } else {
      assert.ok(existsSync(outPath), `Missing snapshot: examples/${ex.name}.out (run npm run examples:update)`);
      const expected = readFileSync(outPath, "utf8");
      assert.equal(rendered, expected, `examples/${ex.name}.out changed; inspect before running npm run examples:update`);
      console.log(`Checked examples/${ex.name}.out (exit ${res.status})`);
    }
  }
} finally {
  rmSync(workRoot, { recursive: true, force: true });
}
