"use strict";

const assert = require("assert");
const fs = require("fs");
const path = require("path");
const {
  parseSixSections,
  projectForPrompt,
  computeLineDiff,
  validateAutoUpdate,
} = require("./living_notes_guard");

const TEMPLATE = fs.readFileSync(path.join(__dirname, "..", "TEMPLATE.md"), "utf8");

// 1. Valid 6-section parsing & section-6 isolation
const parsed = parseSixSections(TEMPLATE);
assert.strictEqual(parsed.ok, true, "TEMPLATE.md must pass 6-section parsing");
assert.strictEqual(parsed.sections.length, 6);

const projected = projectForPrompt(TEMPLATE, { userName: "小夏" });
assert.strictEqual(projected.structureError, null);
assert(projected.text.includes("## 1. 性格与情绪节奏"));
assert(projected.text.includes("## 5. 长期生活节律"));
assert(!projected.text.includes("## 6."), "Section 6 heading must never enter prompt projection");
assert(!projected.text.includes("[11-20]"), "Section 6 body must never enter prompt projection");

// 2. Valid no-change response
const noChange = validateAutoUpdate(
  TEMPLATE,
  JSON.stringify({ changed: false, changes: [], updated_markdown: TEMPLATE })
);
assert.strictEqual(noChange.changed, false);

// 3. Contradictory changed=false with modified body must be rejected
const modified = TEMPLATE.replace("偏夜猫子作息", "典型早起型作息");
assert.throws(
  () => validateAutoUpdate(TEMPLATE, JSON.stringify({ changed: false, changes: [], updated_markdown: modified })),
  err => err.code === "invalid_model_schema"
);

// 4. Broken heading structure must be rejected & fail-closed in projection
const broken = TEMPLATE.replace("## 6. 先记着看", "## 六、先记着看");
assert.strictEqual(projectForPrompt(broken).text, "");
assert.throws(
  () => validateAutoUpdate(TEMPLATE, JSON.stringify({ changed: true, changes: [], updated_markdown: broken })),
  err => err.code === "guard_invalid_structure"
);

// 5. Excessive deletion (< 55% retention) must be blocked
const wiped = [
  "# About [用户称呼]",
  "## 1. A\n- x",
  "## 2. B\n- x",
  "## 3. C\n- x",
  "## 4. D\n- x",
  "## 5. E\n- x",
  "## 6. F\n- x",
].join("\n\n");
assert.throws(
  () => validateAutoUpdate(TEMPLATE, JSON.stringify({ changed: true, changes: [], updated_markdown: wiped })),
  err => err.code === "guard_excessive_deletion"
);

// 6. Raw timestamped chat paste must be blocked
const pasted = TEMPLATE + "\n- [11-20 21:35][User] 原句直接粘贴\n";
assert.throws(
  () => validateAutoUpdate(TEMPLATE, JSON.stringify({ changed: true, changes: [], updated_markdown: pasted })),
  err => err.code === "guard_archive_paste"
);

// 7. Clean valid update passes & computes line diff
const validRes = validateAutoUpdate(
  TEMPLATE,
  JSON.stringify({
    changed: true,
    changes: [{ op: "update", section: "5. 长期生活节律", summary: "更新作息描述" }],
    updated_markdown: modified,
  })
);
assert.strictEqual(validRes.changed, true);
assert(computeLineDiff(TEMPLATE, validRes.updatedMarkdown).changed);

console.log("ALL REFERENCE GUARD TESTS PASSED (7/7)");
