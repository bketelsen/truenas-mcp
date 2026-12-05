// Guard (issue #117): `make ci` cross-builds and the hosted `build` job's
// strategy.matrix.include must list the same GOOS/GOARCH pairs. Each test
// builds a minimal fixture, runs scripts/check-build-targets.mjs against it
// and asserts the exit status and the exact pairs named in the output; the
// last test runs the checker against this repository.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const checker = join(repo, "scripts", "check-build-targets.mjs");
const temporary = [];

after(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

const buildLines = [
  "GOOS=linux GOARCH=amd64 $(MAKE) build",
  "GOOS=linux GOARCH=arm64 $(MAKE) build",
  "GOOS=darwin GOARCH=arm64 $(MAKE) build",
  "GOOS=windows GOARCH=amd64 $(MAKE) build",
];

// fixture writes a Makefile whose `ci` recipe carries the given cross-build
// lines and a ci.yml whose `build` job carries the given matrix items, then
// returns the fixture root.
function fixture({ recipe = buildLines, items = buildLines.map(matrixItem), extraRecipe = [] } = {}) {
  const root = mkdtempSync(join(tmpdir(), "build-targets-"));
  temporary.push(root);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(root, "Makefile"),
    ["ci: verify", "\t@echo verify", ...[...recipe, ...extraRecipe].map((line) => `\t${line}`), "", "verify:", "\t@true", ""].join("\n"),
    "utf8",
  );
  writeFileSync(
    join(root, ".github", "workflows", "ci.yml"),
    [
      "name: CI",
      "jobs:",
      "  build:",
      "    name: Build",
      "    runs-on: ubuntu-latest",
      "    strategy:",
      "      matrix:",
      "        include:",
      ...items.flatMap((item) =>
        Object.entries(item).map(([key, value], index) => `${index === 0 ? "          - " : "            "}${key}: ${value}`),
      ),
      "    steps:",
      "      - name: Build binary",
      "        run: make build",
      "",
    ].join("\n"),
    "utf8",
  );
  return root;
}

function matrixItem(line) {
  const parts = Object.fromEntries(
    line
      .split(" ")
      .filter((token) => token.includes("="))
      .map((token) => token.split("=")),
  );
  return { goos: parts.GOOS, goarch: parts.GOARCH };
}

function run(root) {
  const result = spawnSync(process.execPath, [checker, "--root", root], { encoding: "utf8" });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("the checker accepts the repository's four pairs", () => {
  const result = run(repo);
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /4 GOOS\/GOARCH pairs match/);
  for (const pair of ["darwin/arm64", "linux/amd64", "linux/arm64", "windows/amd64"]) {
    assert.ok(result.output.includes(pair), `output names ${pair}: ${result.output}`);
  }
});

test("the checker compares pairs as sets, so order does not matter", () => {
  const items = [...buildLines].reverse().map(matrixItem);
  const result = run(fixture({ items }));
  assert.equal(result.status, 0, result.output);
});

test("a pair removed from the hosted matrix fails with that exact pair named", () => {
  const items = buildLines.filter((line) => !line.includes("darwin")).map(matrixItem);
  const result = run(fixture({ items }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the build matrix is missing darwin\/arm64/);
  assert.doesNotMatch(result.output, /missing linux\//);
  assert.doesNotMatch(result.output, /is missing windows/);
  assert.match(result.output, /checked 4 local and 3 hosted pair/);
});

test("a pair removed from the ci recipe fails with that exact pair named", () => {
  const recipe = buildLines.filter((line) => !line.includes("windows"));
  const result = run(fixture({ recipe }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the `ci` recipe is missing windows\/amd64/);
  assert.doesNotMatch(result.output, /missing darwin/);
  assert.match(result.output, /checked 3 local and 4 hosted pair/);
});

test("a different pair on each side reports both directions", () => {
  const recipe = buildLines.filter((line) => !line.includes("windows"));
  const items = buildLines.filter((line) => !line.includes("darwin")).map(matrixItem);
  const result = run(fixture({ recipe, items }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the `ci` recipe is missing windows\/amd64/);
  assert.match(result.output, /the build matrix is missing darwin\/arm64/);
});

test("an empty ci recipe fails instead of passing silently", () => {
  const result = run(fixture({ recipe: [] }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /declares no GOOS\/GOARCH build pair/);
});

test("a ci cross-build line without a pair fails as unsupported", () => {
  const result = run(fixture({ recipe: ["GOOS=linux $(MAKE) build"] }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported cross-build line/);
});

test("an empty matrix include list fails instead of passing silently", () => {
  const result = run(fixture({ items: [] }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /matrix include list is empty/);
});

test("a matrix item without goarch fails as incomplete", () => {
  const items = [{ goos: "linux" }];
  const result = run(fixture({ items }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /matrix item has no goarch/);
});

test("a matrix item with an unknown key fails as unsupported", () => {
  const items = [{ goos: "linux", goarch: "amd64", extra: "x" }];
  const result = run(fixture({ items }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported matrix item key "extra"/);
});

test("a workflow without a build job fails instead of passing silently", () => {
  const root = fixture();
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), "name: CI\njobs:\n  lint:\n    runs-on: ubuntu-latest\n", "utf8");
  const result = run(root);
  assert.notEqual(result.status, 0);
  assert.match(result.output, /no `build` job/);
});

// The parity check only guards anything while `make verify` (the hosted
// Verify job's command) runs it, so the wiring is asserted here: a Makefile
// revert removes the call and this test fails with the missing wiring named.
test("make verify-static runs the build-target parity check", () => {
  const makefileText = readFileSync(join(repo, "Makefile"), "utf8");
  const lines = makefileText.split("\n");
  const start = lines.findIndex((line) => /^verify-static:/.test(line));
  assert.notEqual(start, -1, "Makefile has no verify-static target");
  const recipe = [];
  for (let i = start + 1; i < lines.length && lines[i].startsWith("\t"); i++) recipe.push(lines[i].trim());
  assert.ok(
    recipe.some((line) => /\$\(MAKE\)\s+check-build-targets$/.test(line)),
    `the verify-static recipe calls check-build-targets (recipe: ${JSON.stringify(recipe)})`,
  );
});
