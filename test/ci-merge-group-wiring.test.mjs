// A merge queue on `develop` tests each batch as a `merge_group` event and
// waits for the required `CI Required` check on it. A workflow that produces
// that check but never runs on `merge_group` leaves every queued PR waiting
// until the queue times out, and a step that reads PR-only context breaks or
// misbehaves there. These tests keep the wiring in place.

import { test } from "node:test";
import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";

const dir = new URL("../.github/workflows/", import.meta.url);
const workflows = readdirSync(dir)
  .filter((f) => /\.ya?ml$/.test(f))
  .map((f) => ({ file: f, text: readFileSync(new URL(f, dir), "utf8") }));

const REQUIRED_CHECK = "CI Required";
const producers = workflows.filter(({ text }) =>
  new RegExp(`^\\s+name:\\s*["']?${REQUIRED_CHECK}["']?\\s*$`, "m").test(text),
);

// The top-level `on:` block: from `on:` to the next top-level key.
const onBlock = (text) => {
  const m = text.match(/^on:\s*\n([\s\S]*?)(?=^\S)/m);
  assert.ok(m, "workflow has no block-style top-level `on:`");
  return m[1];
};

// Context that only exists, or only means what it says, on a pull_request.
const PR_ONLY = [
  /github\.head_ref/,
  /github\.base_ref/,
  /github\.event\.pull_request/,
  /github\.event\.number/,
];
const GUARD = /github\.event_name\s*!=\s*'merge_group'/;

// Split a workflow into chunks, one per step or job: each chunk starts at a
// list item or a key and runs until the next line at the same indent or
// shallower. Coarse, but enough to tell whether a PR-only reference sits in
// a step that carries the merge_group guard: the innermost chunk holding the
// reference must hold the guard too.
const blocks = (text) => {
  const lines = text.split("\n");
  const starts = [];
  lines.forEach((l, i) => {
    const m = l.match(/^(\s*)(- |[\w-]+:\s*$)/);
    if (m && m[1].length >= 2) starts.push({ i, indent: m[1].length });
  });
  return starts.map(({ i, indent }) => {
    let j = i + 1;
    while (j < lines.length) {
      const l = lines[j];
      const lead = l.match(/^(\s*)/)[1].length;
      if (l.trim() !== "" && lead <= indent) break;
      j++;
    }
    return lines.slice(i, j).join("\n");
  });
};

const unguarded = (text) =>
  blocks(text).filter((b) => PR_ONLY.some((re) => re.test(b)) && !GUARD.test(b));

test("at least one workflow produces the required check", () => {
  assert.ok(producers.length > 0, `no workflow names a job "${REQUIRED_CHECK}"`);
});

for (const { file, text } of producers) {
  test(`${file} runs on merge_group checks_requested`, () => {
    const on = onBlock(text);
    const m = on.match(/^ {2}merge_group:\s*\n((?: {4}.*\n?)*)/m);
    assert.ok(m, `${file}: no merge_group trigger`);
    assert.match(m[1], /types:\s*\[\s*checks_requested\s*\]/);
  });

  test(`${file} still runs on pull_request`, () => {
    assert.match(onBlock(text), /^ {2}pull_request:/m);
  });

  test(`${file} guards every PR-only context read on merge_group`, () => {
    assert.deepEqual(unguarded(text), [], `${file}: PR-only context read without a merge_group guard`);
  });

  test(`${file} has no concurrency group keyed on the PR`, () => {
    for (const m of text.matchAll(/^(\s*)concurrency:([\s\S]*?)(?=^\1\S|$(?![\s\S]))/gm)) {
      for (const re of [/head_ref/, /pull_request\.number/, /event\.number/]) {
        assert.doesNotMatch(m[2], re, `${file}: concurrency keyed on ${re} is unsafe on merge_group`);
      }
    }
  });
}

// Guard the guard test: a PR-only read with no guard is caught, and one with
// the guard passes.
test("the PR-only guard check catches an unguarded step", () => {
  const bad = "jobs:\n  a:\n    steps:\n      - name: x\n        run: echo ${{ github.head_ref }}\n";
  const good = "jobs:\n  a:\n    steps:\n      - name: x\n        if: github.event_name != 'merge_group'\n        run: echo ${{ github.head_ref }}\n";
  assert.ok(unguarded(bad).length > 0);
  assert.deepEqual(unguarded(good), []);
});
