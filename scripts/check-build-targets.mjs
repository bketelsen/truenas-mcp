#!/usr/bin/env node
// Build-target parity gate (issue #117): the GOOS/GOARCH pairs that the local
// `make ci` recipe cross-builds must equal the pairs in the hosted `build`
// job's `strategy.matrix.include`. The two lists are compared as sets, so
// order does not matter, and 1 pair missing on either side fails the gate and
// is named. The scan fails closed: an unreadable recipe line, a matrix sibling
// that could add targets, or an empty list is reported, never skipped.
//
// Only the `ci` recipe and the `build` job are parsed, so a pair declared
// elsewhere is not a second source of truth. The YAML side reads direct
// children only, so a `matrix:` nested in a step is never the job's own.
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
const mappingLine = /^\s*([A-Za-z0-9_.-]+):(.*)$/;

// oddTrailingBackslashes reports whether a recipe line continues onto the next
// one: an odd trailing backslash count continues, an even one ends the line.
function oddTrailingBackslashes(line) {
  return /[\\]*$/.exec(line)[0].length % 2 === 1;
}

// ciRuleHeads returns every rule header that defines the literal target `ci`,
// as { line, index, targets, doubleColon, inline } entries. Make accepts a
// header indented with spaces (`  ci:`), a header with no space after the colon
// (`ci:verify`, `ci:;@true`) and a multi-target header (`ci extra:`), and a
// later header replaces the earlier recipe, so all of those shapes are found.
// A tab-indented line is a recipe command, never a rule.
function ciRuleHeads(lines) {
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("\t")) continue;
    const header = /^[ ]*([^\t:#=]+(?:[ \t]+[^\t:#=]+)*?)[ \t]*(::?)(.*)$/.exec(line);
    if (!header) continue;
    const rest = header[3].trim();
    if (rest.startsWith("=")) continue; // a `:=` assignment, not a rule
    const targets = header[1].trim().split(/[ \t]+/);
    if (!targets.includes("ci")) continue;
    found.push({ line: i + 1, index: i, targets, rest, doubleColon: header[2] === "::", inline: rest.includes(";") });
  }
  return found;
}

// failContinuation reports a recipe continuation, which the check refuses to
// interpret: make gives the continued text to the command (or the comment)
// above, so a GOOS/GOARCH build on it is not a cross-build of its own.
function failContinuation(file, line) {
  fail(
    file,
    line,
    "unsupported recipe continuation (odd trailing backslash): the continued line belongs to the command or comment above, so a build there is not a separate cross-build",
  );
}

// crossBuildPair returns the GOOS/GOARCH pair of 1 `make ci` cross-build line
// (`GOOS=<os> GOARCH=<arch> $(MAKE) build`, either order), or null otherwise.
function crossBuildPair(text) {
  const trimmed = text.trim().replace(/^@/, "");
  const pair = /^(?:GOOS=(\S+)\s+GOARCH=(\S+)|GOARCH=(\S+)\s+GOOS=(\S+))\s+\$\(MAKE\)\s+build$/.exec(trimmed);
  if (pair) return `${pair[1] ?? pair[4]}/${pair[2] ?? pair[3]}`;
  return null;
}

function mightBeBuild(text) {
  const trimmed = text.trim().replace(/^@/, "");
  return /\$[({]MAKE[)}]/.test(trimmed) || /\bGOOS=|\bGOARCH=/.test(trimmed);
}

// localPairs returns the set of GOOS/GOARCH pairs the `ci` recipe builds.
function localPairs(file, text) {
  const lines = text.split(/\r?\n/);
  const rules = ciRuleHeads(lines);
  if (rules.length === 0) {
    fail(file, null, "no `ci:` target: the local cross-build list cannot be read");
    return new Map();
  }
  if (rules.length > 1) {
    fail(
      file,
      rules[1].line,
      `duplicate \`ci\` rule ${JSON.stringify(rules[1].targets.join(" "))} (also at line ${rules[0].line}): make runs the last recipe, so the local pair list is ambiguous`,
    );
    return new Map();
  }
  const rule = rules[0];
  if (rule.doubleColon) {
    fail(file, rule.line, "unsupported `ci::` rule: a double-colon target keeps its own recipe set, so it cannot be compared");
    return new Map();
  }
  if (rule.inline) {
    fail(file, rule.line, "unsupported inline `ci` recipe (after `;`): the recipe is not an indented block, so its builds cannot be read");
    return new Map();
  }
  if (rule.targets.length !== 1) {
    fail(
      file,
      rule.line,
      `unsupported multi-target \`ci\` rule ${JSON.stringify(rule.targets.join(" "))}: the recipe would build for other targets too`,
    );
    return new Map();
  }
  const extraPrerequisites = rule.rest
    .replace(/\s+#.*$/, "")
    .trim()
    .split(/[ \t]+/)
    .filter((word) => word !== "" && word !== "verify");
  if (extraPrerequisites.length > 0) {
    fail(
      file,
      rule.line,
      `unsupported \`ci\` prerequisite(s) ${JSON.stringify(extraPrerequisites.join(" "))}: only verify is read, and another prerequisite could build a pair`,
    );
    return new Map();
  }
  // Physical recipe lines only: a continuation is reported, never joined.
  const recipe = [];
  for (let i = rule.index + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.startsWith("\t")) {
      recipe.push({ line: i + 1, text: line.slice(1) });
      continue;
    }
    if (line.trim() === "") continue;
    if (commentOnly.test(line)) {
      if (oddTrailingBackslashes(line)) failContinuation(file, i + 1);
      continue;
    }
    if (/^[ \t]*(?:ifeq|ifneq|ifdef|ifndef|else|endif)\b/.test(line)) {
      fail(
        file,
        i + 1,
        `unsupported Make conditional inside the \`ci\` recipe ${JSON.stringify(line.trim())}: a conditional branch can add a build the hosted matrix does not list`,
      );
      continue;
    }
    break;
  }
  const pairs = new Map();
  for (const { line, text: recipeLine } of recipe) {
    if (oddTrailingBackslashes(recipeLine)) {
      failContinuation(file, line);
      continue;
    }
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
        `unsupported cross-build line ${JSON.stringify(recipeLine.trim())}: expected \`GOOS=<os> GOARCH=<arch> $(MAKE) build\`; a recursive make call or another target could add a pair`,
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

// blockRange returns the exclusive end index of the block under the key line
// at `index`: the index of the first later line that is neither blank nor a
// comment and is indented at most `parentIndent`.
function blockRange(types, index, limit, parentIndent) {
  for (let i = index + 1; i < limit; i++) {
    const line = types[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    if (indentOf(line) <= parentIndent) return i;
  }
  return limit;
}

// directChildren returns the direct children of the block under the key line
// at `index` as { end, indent, entries }, plus a problem for every line that is
// not a direct child mapping key. An entry is { key, line, index, raw } in file
// order. A line deeper than the block's key indent belongs to the entry above
// it; a line between the parent's indent and that key indent is reported. A
// nested `matrix:` therefore can never stand in for the job's own key.
function directChildren(types, index, limit, parentIndent) {
  const end = blockRange(types, index, limit, parentIndent);
  const entries = [];
  const found = [];
  let indent = null;
  for (let i = index + 1; i < end; i++) {
    const line = types[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    const at = indentOf(line);
    if (indent === null) indent = at;
    if (at === indent) {
      const entry = mappingLine.exec(line);
      if (!entry) {
        found.push({ line: i + 1, message: `unsupported line at the block's key indent ${indent}: ${JSON.stringify(line.trim())}` });
        continue;
      }
      entries.push({ key: entry[1], line: i + 1, index: i, raw: entry[2] });
    } else if (at < indent) {
      found.push({ line: i + 1, message: `unexpected indent ${at}: the block's keys are at indent ${indent}` });
    } else if (entries.length === 0) {
      found.push({ line: i + 1, message: `indented content before the block's first key: ${JSON.stringify(line.trim())}` });
    }
  }
  return { end, indent, entries, problems: found };
}

function reportProblems(file, found) {
  for (const problem of found) fail(file, problem.line, problem.message);
}

// onlyKeys reports every direct child of `children` whose key is not in
// `allowed`, so a sibling that the check cannot read fails instead of being
// silently ignored.
function onlyKeys(file, children, allowed, where, why) {
  for (const entry of children.entries) {
    if (!allowed.includes(entry.key)) {
      fail(file, entry.line, `unsupported key ${JSON.stringify(entry.key)} in ${where}: ${why}`);
    }
  }
}

// singleKey returns the only direct child named `key`, or null after reporting a
// missing or duplicate key. A non-empty inline value is reported too: the check
// reads a block, and an inline flow value is a shape it does not interpret.
function singleKey(file, children, key, where, ownerLine) {
  const matches = children.entries.filter((entry) => entry.key === key);
  if (matches.length === 0) {
    fail(file, ownerLine, `${where} has no \`${key}:\` block`);
    return null;
  }
  if (matches.length > 1) {
    fail(file, matches[1].line, `duplicate \`${key}\` in ${where}: ${matches.length} blocks`);
    return null;
  }
  const entry = matches[0];
  if (yamlScalar(entry.raw) !== "") {
    fail(file, entry.line, `\`${key}\` in ${where} must be an indented block, not ${JSON.stringify(yamlScalar(entry.raw))}`);
    return null;
  }
  return entry;
}

// hostedPairs returns the set of GOOS/GOARCH pairs of the `build` job's
// strategy.matrix.include list.
function hostedPairs(file, text) {
  const types = text.split("\n");
  const jobs = types.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobs === -1) {
    fail(file, null, "no top-level `jobs:` block: the hosted build matrix cannot be read");
    return new Map();
  }
  const top = directChildren(types, jobs, types.length, 0);
  reportProblems(file, top.problems);

  const builds = top.entries.filter((entry) => entry.key === "build");
  if (builds.length === 0) {
    fail(file, null, "no `build` job under `jobs:`: the hosted build matrix cannot be read");
    return new Map();
  }
  if (builds.length > 1) {
    fail(file, builds[1].line, `duplicate \`build\` job under \`jobs:\`: ${builds.length} blocks`);
    return new Map();
  }
  const job = builds[0];

  const jobChildren = directChildren(types, job.index, top.end, top.indent);
  reportProblems(file, jobChildren.problems);
  const strategy = singleKey(file, jobChildren, "strategy", "the `build` job", job.line);
  if (strategy === null) return new Map();

  const strategyChildren = directChildren(types, strategy.index, jobChildren.end, jobChildren.indent);
  reportProblems(file, strategyChildren.problems);
  onlyKeys(
    file,
    strategyChildren,
    ["matrix"],
    "the `build` job's `strategy:`",
    "only `matrix` is read, so another key could hide a target list the check never sees",
  );
  const matrix = singleKey(file, strategyChildren, "matrix", "the `build` job's `strategy:`", strategy.line);
  if (matrix === null) return new Map();

  const matrixChildren = directChildren(types, matrix.index, strategyChildren.end, strategyChildren.indent);
  reportProblems(file, matrixChildren.problems);
  onlyKeys(
    file,
    matrixChildren,
    ["include"],
    "the `build` job's `matrix:`",
    "an axis, `exclude` or a second `include` changes the hosted targets, and only `include` is read",
  );
  const include = singleKey(file, matrixChildren, "include", "the `build` job's `matrix:`", matrix.line);
  if (include === null) return new Map();

  // Every line of the include list is a `- ` item at 1 consistent indent, and
  // each item's keys are deeper than the item itself.
  const includeEnd = blockRange(types, include.index, matrixChildren.end, matrixChildren.indent);
  const items = [];
  let itemIndent = null;
  for (let i = include.index + 1; i < includeEnd; i++) {
    const line = types[i];
    if (line.trim() === "" || commentOnly.test(line)) continue;
    const indent = indentOf(line);
    if (indent <= matrixChildren.indent) continue; // a matrix key: reported above
    const isItem = /^\s*-(?:\s|$)/.test(line);
    if (isItem) {
      if (itemIndent === null) itemIndent = indent;
      if (indent !== itemIndent) {
        fail(file, i + 1, `unsupported matrix item indent ${indent}, expected ${itemIndent}`);
        continue;
      }
      const item = { line: i + 1, keys: [] };
      items.push(item);
      const inline = line.slice(indent + 1);
      if (inline.trim() !== "") item.keys.push({ line: i + 1, text: inline });
      continue;
    }
    if (items.length === 0 || itemIndent === null) {
      fail(file, i + 1, `unsupported line before the matrix include list's first item: ${JSON.stringify(line.trim())}`);
      continue;
    }
    if (indent <= itemIndent) {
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
      const entry = mappingLine.exec(key.text);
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
