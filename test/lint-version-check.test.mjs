// Guard (core ADR-0043): `make lint-version-check` is the pin-and-language-floor
// gate in front of `make lint`. It must accept the exact mise.toml linter pin
// when the binary was built with a Go on go.mod's language line (major.minor)
// or newer — a patch release below the go line on the same line included — and
// fail closed on an older language line, a wrong linter pin, malformed or
// unverifiable build metadata, a missing linter, and an unreadable go line.
// Each test runs the real Makefile target in a throwaway fixture directory
// with a stubbed golangci-lint; the committed pins are never modified.
import assert from "node:assert/strict";
import { after, test } from "node:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const makefile = readFileSync(join(repo, "Makefile"), "utf8");
const committedMiseToml = readFileSync(join(repo, "mise.toml"), "utf8");
const committedGoMod = readFileSync(join(repo, "go.mod"), "utf8");
const committedLintPin = committedMiseToml.match(/^golangci-lint = "([^"]+)"/m)[1];
const committedGoLine = committedGoMod.match(/^go (\S+)/m)[1];
const temporary = [];

after(() => {
  for (const directory of temporary) rmSync(directory, { recursive: true, force: true });
});

// longLine renders the `golangci-lint version` output for a given release and
// build compiler, in the shape the gate parses.
function longLine(version, builtWith) {
  return `golangci-lint has version ${version} built with go${builtWith} from 01234567 on 2026-12-09T12:11:09Z`;
}

// fixture writes the repository Makefile plus a go.mod and mise.toml with the
// given go line and linter pin (the committed texts when omitted), and a stub
// golangci-lint whose answers the environment of run() controls. It returns
// the fixture root and the stub bin directory.
function fixture({ goLine = null, lintPin = null, miseToml = null, goMod = null } = {}) {
  const root = mkdtempSync(join(tmpdir(), "lint-version-check-"));
  temporary.push(root);
  const bin = join(root, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(root, "Makefile"), makefile, "utf8");
  writeFileSync(
    join(root, "go.mod"),
    goMod ?? `module truenas-mcp\n\ngo ${goLine}\n`,
    "utf8",
  );
  writeFileSync(
    join(root, "mise.toml"),
    miseToml ?? `[tools]\ngolangci-lint = "${lintPin}"\n`,
    "utf8",
  );
  writeFileSync(
    join(bin, "golangci-lint"),
    [
      "#!/usr/bin/env bash",
      'if [[ " $* " == *" --short "* ]]; then',
      '  printf "%s\\n" "$STUB_SHORT"',
      "  exit 0",
      "fi",
      '[ "${STUB_FAIL:-}" = 1 ] && exit 1',
      'printf "%s\\n" "${STUB_LONG-}"',
      "",
    ].join("\n"),
    "utf8",
  );
  chmodSync(join(bin, "golangci-lint"), 0o755);
  return { root, bin };
}

// run executes `make lint-version-check` in the fixture with the stubbed
// golangci-lint first on PATH (or with no golangci-lint at all when the stub
// directory is left out).
function run({ root, bin }, { short = "", long = "", fail = false, withStub = true } = {}) {
  const env = { ...process.env };
  env.PATH = withStub ? `${bin}:${env.PATH}` : "/usr/bin:/bin";
  env.STUB_SHORT = short;
  env.STUB_LONG = long;
  if (fail) env.STUB_FAIL = "1";
  const result = spawnSync("make", ["-C", root, "lint-version-check"], { encoding: "utf8", env });
  return { status: result.status, output: `${result.stdout}${result.stderr}` };
}

test("accepts the committed pins with a linter built on the go line", () => {
  const fixtureDir = fixture({ miseToml: committedMiseToml, goMod: committedGoMod });
  const result = run(fixtureDir, {
    short: committedLintPin,
    long: longLine(committedLintPin, committedGoLine),
  });
  assert.equal(result.status, 0, result.output);
});

test("accepts the previous Go 1.26 pairing: 2.13.1 built with go1.27.0 against go 1.26.1", () => {
  const fixtureDir = fixture({ goLine: "1.26.1", lintPin: "2.13.1" });
  const result = run(fixtureDir, { short: "2.13.1", long: longLine("2.13.1", "1.27.0") });
  assert.equal(result.status, 0, result.output);
});

test("accepts the current pin pair: 2.16.0 built with go1.27.4 against go 1.27.5", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.27.4") });
  assert.equal(result.status, 0, result.output);
});

test("accepts a linter built with a newer language line", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.28.1") });
  assert.equal(result.status, 0, result.output);
});

test("rejects a linter built with an older language line", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.26.9") });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /older than go\.mod's language line go1\.27/);
});

test("rejects an installed linter that is not the exact mise.toml pin", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.15.0", long: longLine("2.15.0", "1.27.4") });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /expected golangci-lint 2\.16\.0, found 2\.15\.0/);
});

test("rejects version output without build metadata", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, {
    short: "2.16.0",
    long: "golangci-lint has version 2.16.0 from 01234567 on 2026-12-09T12:11:09Z",
  });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /malformed or unverifiable/);
});

test("rejects malformed build metadata", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.") });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /malformed or unverifiable/);
});

test("rejects an unverifiable version command", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { short: "2.16.0", fail: true });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /malformed or unverifiable/);
});

test("refuses when no golangci-lint is installed", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", lintPin: "2.16.0" });
  const result = run(fixtureDir, { withStub: false });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /golangci-lint 2\.16\.0 is required/);
});

test("refuses a go.mod with no readable go line", () => {
  const fixtureDir = fixture({ goMod: "module truenas-mcp\n\ngo oldgo\n" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.27.4") });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /no readable go line/);
});

test("refuses a mise.toml that pins no golangci-lint", () => {
  const fixtureDir = fixture({ goLine: "1.27.5", miseToml: "[tools]\nnode = \"24.22.2\"\n" });
  const result = run(fixtureDir, { short: "2.16.0", long: longLine("2.16.0", "1.27.4") });
  assert.notEqual(result.status, 0);
  assert.match(result.output, /pins no golangci-lint/);
});
