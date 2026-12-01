"use strict";

/**
 * Living Notes (活手记) — Zero-dependency reference guard & prompt projector.
 *
 * Included primitives:
 *   1. parseSixSections(markdown)     — Strict `## 1.` .. `## 6.` parser
 *   2. projectForPrompt(markdown, ..) — Whitelist sections 1–5 (isolates section 6)
 *   3. computeLineDiff(before, after) — Deterministic line-level LCS diff
 *   4. validateAutoUpdate(before, rawModelJson, ..) — 5-layer guardrail check
 */

const DEFAULT_MAX_NOTE_CHARS = 1800;
const DEFAULT_MAX_LINE_CHARS = 200;
const DEFAULT_MIN_RETENTION_RATIO = 0.55;

// Detects raw chat log paste lines such as `[11-20 21:35][User] ...` or `- [2026-11-20 21:35] ...`
const DEFAULT_CHAT_PASTE_RE = /^(?:\s*[-*]\s*)?\[\d{2,4}-\d{2}(?:-\d{2})?\s+\d{2}:\d{2}\]/m;

function normalizeNewlines(text) {
  return String(text ?? "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
}

function guardError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

/**
 * Guardrail 1: Strictly parse fixed numbered headings `## 1.` through `## 6.`.
 */
function parseSixSections(markdown) {
  const text = normalizeNewlines(markdown).trim();
  if (!text) {
    return { ok: false, error: "Living notes content cannot be empty", preamble: "", sections: [] };
  }
  const lines = text.split("\n");
  const headings = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (/^##(?:\s|$)/.test(lines[i])) {
      headings.push({ lineIndex: i, raw: lines[i] });
    }
  }
  if (headings.length !== 6) {
    return {
      ok: false,
      error: `Expected exactly 6 second-level headings (## 1. to ## 6.), got ${headings.length}`,
      preamble: "",
      sections: [],
    };
  }

  const sections = [];
  for (let idx = 0; idx < 6; idx += 1) {
    const h = headings[idx];
    const expectedNum = idx + 1;
    const match = h.raw.match(/^##\s+([1-6])\.\s+(.+?)\s*$/);
    if (!match || Number(match[1]) !== expectedNum) {
      return {
        ok: false,
        error: `Invalid heading #${expectedNum}: expected "## ${expectedNum}. <Title>", got "${h.raw.trim()}"`,
        preamble: "",
        sections: [],
      };
    }
    const nextStart = idx + 1 < 6 ? headings[idx + 1].lineIndex : lines.length;
    const bodyLines = lines.slice(h.lineIndex + 1, nextStart);
    const body = bodyLines.join("\n").trim();
    sections.push({
      num: expectedNum,
      heading: h.raw.trim(),
      title: match[2].trim(),
      body,
      block: body ? `${h.raw.trim()}\n${body}` : h.raw.trim(),
    });
  }

  const preamble = lines.slice(0, headings[0].lineIndex).join("\n").trim();
  return { ok: true, error: null, preamble, sections };
}

/**
 * Whitelist prompt projection:
 *   - Only sections 1–5 are projected into the dialogue system prompt.
 *   - Section 6 ("先记着看" observation pool) is physically isolated on disk.
 *   - Fails closed (returns empty text + structureError) if structure is broken.
 */
function projectForPrompt(markdown, {
  userName = "用户",
  maxChars = 1500,
} = {}) {
  const parsed = parseSixSections(markdown);
  if (!parsed.ok) {
    return { text: "", body: "", structureError: parsed.error };
  }

  const blocks = [];
  for (const sec of parsed.sections.slice(0, 5)) {
    if (sec.body) {
      blocks.push(`${sec.heading}\n${sec.body}`);
    }
  }
  let body = blocks.join("\n\n").trim();
  if (!body) {
    return { text: "", body: "", structureError: null };
  }
  if (body.length > maxChars) {
    body = body.slice(0, maxChars).trimEnd() + "…";
  }

  const header = [
    `【关于${userName}：手边观察手记】`,
    `本手记是日常沉淀的长期观察备忘，不是固定指令；遇到冲突时，优先参考${userName}对当前情境更具体、更新的表达。`,
  ].join("\n");

  return {
    text: `\n\n${header}\n\n${body}`,
    body,
    structureError: null,
  };
}

/**
 * Deterministic line-level LCS diff (zero dependencies) for audit & UI review.
 */
function computeLineDiff(beforeText, afterText) {
  const a = normalizeNewlines(beforeText).trim().split("\n");
  const b = normalizeNewlines(afterText).trim().split("\n");
  const n = a.length;
  const m = b.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));

  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      dp[i][j] = a[i] === b[j]
        ? dp[i + 1][j + 1] + 1
        : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }

  const diff = [];
  let added = 0;
  let removed = 0;
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (a[i] === b[j]) {
      diff.push({ type: "same", line: a[i] });
      i += 1;
      j += 1;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      diff.push({ type: "del", line: a[i] });
      removed += 1;
      i += 1;
    } else {
      diff.push({ type: "add", line: b[j] });
      added += 1;
      j += 1;
    }
  }
  while (i < n) {
    diff.push({ type: "del", line: a[i++] });
    removed += 1;
  }
  while (j < m) {
    diff.push({ type: "add", line: b[j++] });
    added += 1;
  }

  return {
    changed: added > 0 || removed > 0,
    addedLines: added,
    removedLines: removed,
    diff,
  };
}

/**
 * 5-layer guardrail validator for automated JSON updates.
 * Throws a coded Error on any violation so the caller aborts commit & keeps cursor unchanged.
 */
function validateAutoUpdate(beforeMd, rawModelText, {
  maxNoteChars = DEFAULT_MAX_NOTE_CHARS,
  maxLineChars = DEFAULT_MAX_LINE_CHARS,
  minRetentionRatio = DEFAULT_MIN_RETENTION_RATIO,
  chatPasteRe = DEFAULT_CHAT_PASTE_RE,
} = {}) {
  const cleaned = String(rawModelText ?? "")
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/, "")
    .trim();

  let payload;
  try {
    payload = JSON.parse(cleaned);
  } catch {
    throw guardError("invalid_model_json", "Updater model did not return valid JSON");
  }

  if (typeof payload?.changed !== "boolean") {
    throw guardError("invalid_model_schema", "Missing boolean `changed` field");
  }
  if (!Array.isArray(payload.changes)) {
    throw guardError("invalid_model_schema", "Missing array `changes` field");
  }
  if (typeof payload.updated_markdown !== "string" || !payload.updated_markdown.trim()) {
    throw guardError("invalid_model_schema", "Missing non-empty `updated_markdown` field");
  }

  const nextMd = normalizeNewlines(payload.updated_markdown).trim() + "\n";

  // 1. Six-section structural integrity
  const six = parseSixSections(nextMd);
  if (!six.ok) {
    throw guardError("guard_invalid_structure", six.error);
  }

  const diffRes = computeLineDiff(beforeMd, nextMd);

  // Strict no-change consistency check
  if (payload.changed === false) {
    if (diffRes.changed || payload.changes.length > 0) {
      throw guardError(
        "invalid_model_schema",
        "Contradictory output: changed=false while markdown or changes array was modified"
      );
    }
    return {
      changed: false,
      updatedMarkdown: normalizeNewlines(beforeMd).trim() + "\n",
      summary: [],
      diff: [],
    };
  }

  // 2. Total length & per-bullet length hard caps
  if (nextMd.length > maxNoteChars) {
    throw guardError("guard_too_long", `Output exceeds max length (${nextMd.length} > ${maxNoteChars})`);
  }
  for (const line of nextMd.split("\n")) {
    if (/^\s*-\s+/.test(line) && line.trim().length > maxLineChars) {
      throw guardError("guard_line_too_long", `Bullet line exceeds ${maxLineChars} chars`);
    }
  }

  // 3. Minimum retention ratio (blocks accidental wipe/truncation)
  const beforeCompactLen = normalizeNewlines(beforeMd).replace(/\s+/g, "").length;
  const afterCompactLen = nextMd.replace(/\s+/g, "").length;
  if (beforeCompactLen > 120 && afterCompactLen < Math.floor(beforeCompactLen * minRetentionRatio)) {
    throw guardError(
      "guard_excessive_deletion",
      `Output shrank below retention floor (${afterCompactLen}/${beforeCompactLen} < ${minRetentionRatio})`
    );
  }

  // 4. Raw chat timestamp paste blocker
  if (chatPasteRe && chatPasteRe.test(nextMd)) {
    throw guardError("guard_archive_paste", "Output contains raw timestamped chat transcript lines");
  }

  const summary = payload.changes
    .map(c => `[${c?.op || "update"}] ${c?.section || ""}: ${c?.summary || ""}`.trim())
    .filter(Boolean);

  return {
    changed: diffRes.changed,
    updatedMarkdown: nextMd,
    summary,
    diff: diffRes.diff,
  };
}

module.exports = {
  parseSixSections,
  projectForPrompt,
  computeLineDiff,
  validateAutoUpdate,
};
