#!/usr/bin/env node
// Build-target parity gate (issue #117): the GOOS/GOARCH pairs that the local
// `make ci` recipe cross-builds must equal the pairs in the hosted `build`
// job's `strategy.matrix.include`. The two lists are compared as sets, so
// order does not matter, and 1 pair missing on either side fails the gate and
// is named. The scan fails closed: an unreadable recipe line, a missing
// matrix item key or an empty list is reported, never skipped.
//
// The scan is deliberately narrow: only the `ci` recipe of the Makefile and
// only the `build` job of .github/workflows/ci.yml are parsed, so a pair
// declared anywhere else (a release config, a test fixture) is not a second
// source of truth for this check.
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const scriptRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const usage = "Usage: node scripts/check-build-targets.mjs [--root DIR]";
const MAKE_DEFAULT = "Makefile";
const WORKFLOW_DEFAULT = join(".github", "workflows", "ci.yml");

let root = scriptRoot;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  if (args[i] === "--root") {
    if (i + 1 >= args.length || !args[i + 1] || args[i + 1].startsWith("--")) {
      console.error(usage);
      process.exit(2);
    }
    root = resolve(args[++i]);
  } else {
    console.error(usage);
    process.exit(2);
  }
}

const problems = [];

function fail(file, line, message) {
  problems.push(line === null ? `${file}: ${message}` : `${file}:${line}: ${message}`);
}

const commentOnly = /^\s*#/;

// makeRecipe returns the recipe lines of the first `<target>:` rule as
// { line, text } entries, or null when the target is not defined. A line that
// is neither blank, a comment nor tab-indented ends the recipe.
function makeRecipe(text, target) {
  const lines = text.split("\n");
  const header = new RegExp(`^${target}:`);
  const start = lines.findIndex((line) => header.test(line));
  if (start === -1) return null;
  const recipe = [];
  for (let i = start + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("\t")) {
      recipe.push({ line: i + 1, text: line.slice(1) });
      continue;
    }
    if (line.trim() === "" || commentOnly.test(line)) continue;
    break;
  }
  return recipe;
}

// crossBuildPair returns the GOOS/GOARCH pair of 1 `make ci` cross-build line,
// or null when the line is not a cross-build. The only supported form is
// `GOOS=<os> GOARCH=<arch> $(MAKE) build` in either assignment order; any
// other build invocation that carries a target variable is reported instead
// of being guessed at.
function crossBuildPair(text) {
  const trimmed = text.trim().replace(/^@/, "");
  const pair = /^(?:GOOS=(\S+)\s+GOARCH=(\S+)|GOARCH=(\S+)\s+GOOS=(\S+))\s+\$\(MAKE\)\s+build$/.exec(trimmed);
  if (pair) return `${pair[1] ?? pair[4]}/${pair[2] ?? pair[3]}`;
  return null;
}

function mightBeBuild(text) {
  const trimmed = text.trim().replace(/^@/, "");
  return /\$\(MAKE\)\s+build\b/.test(trimmed) || /\bGOOS=|\bGOARCH=/.test(trimmed);
}

// localPairs returns the set of GOOS/GOARCH pairs the `ci` recipe builds.
function localPairs(file, text) {
  const recipe = makeRecipe(text, "ci");
  if (recipe === null) {
    fail(file, null, "no `ci:` target: the local cross-build list cannot be read");
    return new Map();
  }
  const pairs = new Map();
  for (const { line, text: recipeLine } of recipe) {
    if (commentOnly.test(recipeLine.trim()) || recipeLine.trim() === "") continue;
    const pair = crossBuildPair(recipeLine);
    if (pair !== null) {
      pairs.set(pair, line);
      continue;
    }
    if (mightBeBuild(recipeLine)) {
      fail(
        file,
        line,
        `unsupported cross-build line ${JSON.stringify(recipeLine.trim())}: expected \`GOOS=<os> GOARCH=<arch> $(MAKE) build\``,
      );
    }
  }
  if (pairs.size === 0) {
    fail(file, null, "the `ci` recipe declares no GOOS/GOARCH build pair, so there is nothing to compare");
  }
  return pairs;
}

// yamlScalar returns the value of a YAML mapping line: a quoted value's inner
// text, or an unquoted value without a trailing comment.
function yamlScalar(raw) {
  const value = raw.trim();
  const quote = value[0];
  if (quote === '"' || quote === "'") {
    const end = value.indexOf(quote, 1);
    if (end > 0) return value.slice(1, end);
    return value;
  }
  return value.replace(/\s+#.*$/, "").trim();
}

function indentOf(line) {
  return /^ */.exec(line)[0].length;
}

// findBlock returns the indices of the lines of the block under the first
// `<key>:` line at or after `from`, deeper than `parentIndent`, or null.
function findKey(texts, from, to, key, parentIndent) {
  for (let i = from; i < to; i++) {
    const line = texts[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    if (indentOf(line) <= parentIndent) continue;
    if (new RegExp(`^\\s*${key}:\\s*(?:#.*)?$`).test(line)) return i;
  }
  return null;
}

function blockEnd(texts, start, to, parentIndent) {
  let end = start + 1;
  for (let i = start + 1; i < to; i++) {
    const line = texts[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    if (indentOf(line) <= parentIndent) break;
    end = i + 1;
  }
  return end;
}

// hostedPairs returns the set of GOOS/GOARCH pairs of the `build` job's
// strategy.matrix.include list.
function hostedPairs(file, text) {
  const types = text.split("\n");
  let jobs = null;
  for (let i = 0; i < types.length; i++) {
    if (/^jobs:\s*(?:#.*)?$/.test(types[i])) {
      jobs = i;
      break;
    }
  }
  if (jobs === null) {
    fail(file, null, "no top-level `jobs:` block: the hosted build matrix cannot be read");
    return new Map();
  }
  const jobsEnd = blockEnd(types, jobs, types.length, 0);
  let job = null;
  for (let i = jobs + 1; i < jobsEnd; i++) {
    const line = types[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    if (/^\s{2}(?:"build"|'build'|build):\s*(?:#.*)?$/.test(line)) {
      job = i;
      break;
    }
  }
  if (job === null) {
    fail(file, null, "no `build` job under `jobs:`: the hosted build matrix cannot be read");
    return new Map();
  }
  const jobEnd = blockEnd(types, job, jobsEnd, 2);
  const strategy = findKey(types, job + 1, jobEnd, "strategy", 2);
  if (strategy === null) {
    fail(file, job + 1, "the `build` job has no `strategy:` block");
    return new Map();
  }
  const strategyEnd = blockEnd(types, strategy, jobEnd, indentOf(types[strategy]));
  const matrix = findKey(types, strategy + 1, strategyEnd, "matrix", indentOf(types[strategy]));
  if (matrix === null) {
    fail(file, strategy + 1, "the `build` job's `strategy:` has no `matrix:` block");
    return new Map();
  }
  const matrixEnd = blockEnd(types, matrix, strategyEnd, indentOf(types[matrix]));
  const include = findKey(types, matrix + 1, matrixEnd, "include", indentOf(types[matrix]));
  if (include === null) {
    fail(file, matrix + 1, "the `build` job's `matrix:` has no `include:` list");
    return new Map();
  }
  const includeEnd = blockEnd(types, include, matrixEnd, indentOf(types[include]));

  // Every non-blank, non-comment line of the include block must be a list
  // item at 1 consistent indent, so an unsupported shape is reported.
  const items = [];
  let itemIndent = null;
  for (let i = include + 1; i < includeEnd; i++) {
    const line = types[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    const indent = indentOf(line);
    const isItem = /^\s*-(?:\s|$)/.test(line);
    if (isItem) {
      if (itemIndent === null) itemIndent = indent;
      if (indent !== itemIndent) {
        fail(file, i + 1, `unsupported matrix item indent ${indent}, expected ${itemIndent}`);
        continue;
      }
      items.push({ line: i + 1, keys: [] });
      const inline = line.slice(indent + 1);
      if (inline.trim() !== "") items[items.length - 1].keys.push({ line: i + 1, text: inline });
      continue;
    }
    if (items.length === 0 || indent <= itemIndent) {
      fail(file, i + 1, `unsupported line in the matrix include list: ${JSON.stringify(line.trim())}`);
      continue;
    }
    items[items.length - 1].keys.push({ line: i + 1, text: line });
  }
  if (items.length === 0) {
    fail(file, null, "the `build` job's matrix include list is empty, so there is nothing to compare");
    return new Map();
  }

  const pairs = new Map();
  for (const item of items) {
    const values = new Map();
    for (const key of item.keys) {
      const entry = /^\s*([A-Za-z0-9_.-]+):\s*(.*)$/.exec(key.text);
      if (!entry) {
        fail(file, key.line, `unsupported matrix item line ${JSON.stringify(key.text.trim())}`);
        continue;
      }
      const name = entry[1];
      if (name !== "goos" && name !== "goarch") {
        fail(file, key.line, `unsupported matrix item key ${JSON.stringify(name)}: only goos and goarch are read`);
        continue;
      }
      const value = yamlScalar(entry[2]);
      if (value === "") {
        fail(file, key.line, `matrix item key ${JSON.stringify(name)} has no value`);
        continue;
      }
      values.set(name, { value, line: key.line });
    }
    for (const name of ["goos", "goarch"]) {
      if (!values.has(name)) fail(file, item.line, `matrix item has no ${name}`);
    }
    if (values.has("goos") && values.has("goarch")) {
      pairs.set(`${values.get("goos").value}/${values.get("goarch").value}`, item.line);
    }
  }
  return pairs;
}

function read(file) {
  try {
    return readFileSync(join(root, file), "utf8");
  } catch (error) {
    fail(file, null, `cannot read the file: ${error.code ?? error.message}`);
    return null;
  }
}

const makeText = read(MAKE_DEFAULT);
const workflowText = read(WORKFLOW_DEFAULT);
const local = makeText === null ? new Map() : localPairs(MAKE_DEFAULT, makeText);
const hosted = workflowText === null ? new Map() : hostedPairs(WORKFLOW_DEFAULT, workflowText);

if (problems.length > 0) {
  for (const problem of problems) console.log(`FAIL build-targets: ${problem}`);
  console.log(`FAIL build-targets: ${problems.length} problem(s)`);
  process.exit(1);
}

const missingLocally = [...hosted.keys()].filter((pair) => !local.has(pair)).sort();
const missingHosted = [...local.keys()].filter((pair) => !hosted.has(pair)).sort();

if (missingLocally.length > 0 || missingHosted.length > 0) {
  for (const pair of missingLocally) {
    console.log(`FAIL build-targets: the \`ci\` recipe is missing ${pair} (hosted build matrix line ${hosted.get(pair)})`);
  }
  for (const pair of missingHosted) {
    console.log(`FAIL build-targets: the build matrix is missing ${pair} (\`ci\` recipe line ${local.get(pair)})`);
  }
  console.log(
    `FAIL build-targets: checked ${local.size} local and ${hosted.size} hosted pair(s); ${missingLocally.length} missing locally, ${missingHosted.length} missing hosted`,
  );
  process.exit(1);
}

const sorted = [...local.keys()].sort();
console.log(`ok   build-targets: ${sorted.length} GOOS/GOARCH pairs match: ${sorted.join(", ")}`);
