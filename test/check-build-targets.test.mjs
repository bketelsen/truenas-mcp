// Guard (issue #117): `make ci` cross-builds and the hosted `build` job's
// strategy.matrix.include must list the same GOOS/GOARCH pairs. Each test
// builds a minimal fixture, runs scripts/check-build-targets.mjs against it
// and asserts the exit status and the named output; the second-to-last test
// runs the checker against this repository and the last asserts the gate is
// wired into `make verify`.
//
// The matrix shape cases come from the owner's review of head e0906722: a
// matrix axis (`goos: [freebsd]`), an `exclude` list, a second `include` and a
// nested `matrix:` are shapes the check does not read, so each must fail
// explicitly instead of passing with the 4 include pairs.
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

function matrixItem(line) {
  const parts = Object.fromEntries(
    line
      .split(" ")
      .filter((token) => token.includes("="))
      .map((token) => token.split("=")),
  );
  return { goos: parts.GOOS, goarch: parts.GOARCH };
}

const defaultItems = buildLines.map(matrixItem);

// includeLines renders the matrix `include:` list at the ci.yml indents.
function includeLines(items = defaultItems) {
  return [
    "        include:",
    ...items.flatMap((item) =>
      Object.entries(item).map(([key, value], index) => `${index === 0 ? "          - " : "            "}${key}: ${value}`),
    ),
  ];
}

// workflowText renders a ci.yml whose `build` job has the given strategy and
// matrix lines (already indented) around the steps.
function workflowText({ strategyLines = ["    strategy:"], matrixLines = includeLines(), steps = [] } = {}) {
  const lines = ["name: CI", "jobs:", "  build:", "    name: Build", "    runs-on: ubuntu-latest", ...strategyLines];
  if (matrixLines !== null) lines.push("      matrix:", ...matrixLines);
  lines.push(
    "    steps:",
    ...(steps.length > 0 ? steps : ["      - name: Build binary", "        run: make build"]),
    "",
  );
  return lines.join("\n");
}

// fixture writes a Makefile (or the given makefile text) whose `ci` recipe
// carries the given cross-build lines, plus a ci.yml, then returns the root.
function fixture({ recipe = buildLines, workflow = workflowText(), makefile = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "build-targets-"));
  temporary.push(root);
  mkdirSync(join(root, ".github", "workflows"), { recursive: true });
  writeFileSync(
    join(root, "Makefile"),
    makefile ??
      ["ci: verify", "\t@echo verify", ...recipe.map((line) => `\t${line}`), "", "verify:", "\t@true", ""].join("\n"),
    "utf8",
  );
  writeFileSync(join(root, ".github", "workflows", "ci.yml"), workflow, "utf8");
  return root;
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
  const result = run(fixture({ workflow: workflowText({ matrixLines: includeLines([...defaultItems].reverse()) }) }));
  assert.equal(result.status, 0, result.output);
});

test("a pair removed from the hosted matrix fails with that exact pair named", () => {
  const items = defaultItems.filter((item) => item.goos !== "darwin");
  const result = run(fixture({ workflow: workflowText({ matrixLines: includeLines(items) }) }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the build matrix is missing darwin\/arm64/);
  assert.doesNotMatch(result.output, /is missing linux/);
  assert.doesNotMatch(result.output, /is missing windows/);
  assert.match(result.output, /checked 4 local and 3 hosted pair/);
});

test("a pair removed from the ci recipe fails with that exact pair named", () => {
  const result = run(fixture({ recipe: buildLines.filter((line) => !line.includes("windows")) }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the `ci` recipe is missing windows\/amd64/);
  assert.doesNotMatch(result.output, /missing darwin/);
  assert.match(result.output, /checked 3 local and 4 hosted pair/);
});

test("a different pair on each side reports both directions", () => {
  const items = defaultItems.filter((item) => item.goos !== "darwin");
  const result = run(fixture({ recipe: buildLines.filter((line) => !line.includes("windows")), workflow: workflowText({ matrixLines: includeLines(items) }) }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the `ci` recipe is missing windows\/amd64/);
  assert.match(result.output, /the build matrix is missing darwin\/arm64/);
});

test("a matrix axis fails instead of ignoring the extra hosted pair", () => {
  const result = run(
    fixture({
      workflow: workflowText({
        matrixLines: ["        goos: [freebsd]", "        goarch: [amd64]", ...includeLines()],
      }),
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported key "goos" in the `build` job's `matrix:`/);
  assert.match(result.output, /unsupported key "goarch" in the `build` job's `matrix:`/);
  assert.doesNotMatch(result.output, /4 GOOS\/GOARCH pairs match/);
});

test("a matrix exclude list fails instead of ignoring the removed pair", () => {
  const result = run(
    fixture({
      workflow: workflowText({
        matrixLines: ["        exclude:", "          - goos: linux", "            goarch: arm64", ...includeLines()],
      }),
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported key "exclude" in the `build` job's `matrix:`/);
  assert.doesNotMatch(result.output, /4 GOOS\/GOARCH pairs match/);
});

test("a second include list fails instead of reading only the first", () => {
  const result = run(
    fixture({
      workflow: workflowText({
        matrixLines: ["        include:", ...includeLines().slice(1), "        include:", "          - goos: freebsd", "            goarch: amd64"],
      }),
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /duplicate `include` in the `build` job's `matrix:`/);
});

test("a matrix nested in the strategy block fails and is not read as the matrix", () => {
  const result = run(
    fixture({
      workflow: workflowText({
        strategyLines: [
          "    strategy:",
          "      nested:",
          "        matrix:",
          "          include:",
          "            - goos: freebsd",
          "              goarch: amd64",
        ],
        matrixLines: includeLines(),
      }),
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported key "nested" in the `build` job's `strategy:`/);
  assert.doesNotMatch(result.output, /freebsd\/amd64/);
});

test("a matrix nested in a step is not read when the job has no strategy", () => {
  const result = run(
    fixture({
      workflow: workflowText({
        strategyLines: [],
        matrixLines: null,
        steps: [
          "      - name: Build binary",
          "        matrix:",
          "          include:",
          "            - goos: freebsd",
          "              goarch: amd64",
          "        run: make build",
        ],
      }),
    }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /the `build` job has no `strategy:` block/);
  assert.doesNotMatch(result.output, /4 GOOS\/GOARCH pairs match/);
});

test("an inline include value fails as an unsupported shape", () => {
  const result = run(
    fixture({ workflow: workflowText({ matrixLines: ["        include: [{goos: linux, goarch: amd64}]"] }) }),
  );
  assert.notEqual(result.status, 0);
  assert.match(result.output, /`include` in the `build` job's `matrix:` must be an indented block/);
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
  const result = run(fixture({ workflow: workflowText({ matrixLines: ["        include:"] }) }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /matrix include list is empty/);
});

test("a matrix item without goarch fails as incomplete", () => {
  const result = run(fixture({ workflow: workflowText({ matrixLines: includeLines([{ goos: "linux" }]) }) }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /matrix item has no goarch/);
});

test("a matrix item with an unknown key fails as unsupported", () => {
  const items = [{ goos: "linux", goarch: "amd64", extra: "x" }];
  const result = run(fixture({ workflow: workflowText({ matrixLines: includeLines(items) }) }));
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

// The recipe-shape cases come from the blind review round 1 of head 13d9b5e:
// make runs a tab-indented line continued by a trailing backslash as part of
// the command above, and it runs the last of 2 `ci` rules, so counting either
// physical line as a build pair passes while the hosted pairs are not built.
test("a build line continued from an echo is not counted", () => {
  const makefile = [
    "ci: verify",
    "\t@echo verify",
    '\t@echo "skipping cross-builds" \\',
    "\tGOOS=linux GOARCH=amd64 $(MAKE) build",
    ...buildLines.slice(1).map((line) => `\t${line}`),
    "",
    "verify:",
    "\t@true",
    "",
  ].join("\n");
  const result = run(fixture({ makefile }));
  assert.notEqual(result.status, 0);
  assert.match(result.output, /unsupported cross-build line/);
  assert.doesNotMatch(result.output, /4 GOOS\/GOARCH pairs match/);
});

test("an even number of trailing backslashes does not continue the line", () => {
  const makefile = [
    "ci: verify",
    "\t@echo verify",
    "\t@echo a\\\\",
    ...buildLines.map((line) => `\t${line}`),
    "",
    "verify:",
    "\t@true",
    "",
  ].join("\n");
  const result = run(fixture({ makefile }));
  assert.equal(result.status, 0, result.output);
  assert.match(result.output, /4 GOOS\/GOARCH pairs match/);
});

// GNU Make warns and keeps the last recipe for `ci`, so every header shape it
// accepts that replaces the earlier rule must fail here: an indented header
// (`  ci:`) and a multi-target header (`ci extra:`) included. A header it does
// not read (a multi-target rule alone, `ci::`) fails too, and the leading-space
// form alone is still read correctly.
test("a second or unsupported ci rule header fails instead of reading the first recipe", () => {
  const firstRule = ["ci: verify", ...buildLines.map((line) => `\t${line}`), "", "verify:", "\t@true", ""];
  const cases = [
    { name: "exact duplicate", second: "ci: verify", expect: /duplicate `ci` rule "ci" \(also at line 1\)/ },
    { name: "space before the colon", second: "ci : verify", expect: /duplicate `ci` rule/ },
    { name: "leading spaces", second: "  ci: verify", expect: /duplicate `ci` rule/ },
    { name: "multi-target rule", second: "ci extra: verify", expect: /duplicate `ci` rule "ci extra" \(also at line 1\)/ },
    { name: "double-colon rule", first: "ci:: verify", expect: /unsupported `ci::` rule/ },
    { name: "multi-target rule alone", first: "ci extra: verify", expect: /unsupported multi-target `ci` rule/ },
    {
      name: "leading spaces alone",
      first: "  ci: verify",
      expectOk: true,
    },
  ];
  for (const item of cases) {
    const makefile = [
      ...(item.first === undefined ? firstRule : [item.first, ...buildLines.map((line) => `\t${line}`), ""]),
      "verify:",
      "\t@true",
      "",
      ...(item.second === undefined ? [] : [item.second, "\tGOOS=linux GOARCH=amd64 $(MAKE) build", ""]),
    ].join("\n");
    const result = run(fixture({ makefile }));
    if (item.expectOk) {
      assert.equal(result.status, 0, `${item.name}: ${result.output}`);
      assert.match(result.output, /4 GOOS\/GOARCH pairs match/, `${item.name}: ${result.output}`);
      continue;
    }
    assert.notEqual(result.status, 0, `${item.name} must fail: ${result.output}`);
    assert.match(result.output, item.expect, item.name);
    assert.doesNotMatch(result.output, /4 GOOS\/GOARCH pairs match/, item.name);
  }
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
