#!/usr/bin/env node
// Mechanically verifies every REQ-ID declared in docs/REQUIREMENTS.md has a row in
// docs/RTM.md. Does not judge whether the referenced test is good — only that one is named.

const fs = require("fs");
const path = require("path");

const ROOT = path.join(__dirname, "..");
const REQUIREMENTS_PATH = path.join(ROOT, "docs", "REQUIREMENTS.md");
const RTM_PATH = path.join(ROOT, "docs", "RTM.md");

const REQ_ID_PATTERN = /REQ-[A-Z]+-\d+/g;

function readReqIds(filePath) {
  const text = fs.readFileSync(filePath, "utf8");
  return new Set(text.match(REQ_ID_PATTERN) || []);
}

function extractSection(text, headingPattern) {
  // Bounded to one section only (from its heading to the next "## " heading, or end of file) -
  // a plain-string-indexOf approach because lookaheads combined with /m "$" match too eagerly
  // at the first blank line, silently truncating the section to nothing.
  const headingMatch = text.match(headingPattern);
  if (!headingMatch) return "";
  const start = headingMatch.index + headingMatch[0].length;
  const nextHeadingIndex = text.indexOf("\n## ", start);
  return nextHeadingIndex === -1 ? text.slice(start) : text.slice(start, nextHeadingIndex);
}

function readRejectedIds(requirementsText) {
  // A requirement is "rejected" only if ITS OWN ID is the first cell of a table row in §9,
  // never if it's merely mentioned inside another row's explanation text.
  const section = extractSection(requirementsText, /^## 9\. Rejected requirements\n/m);
  // IDs are written in backticks throughout REQUIREMENTS.md, so the first cell may be `REQ-X-NN`.
  const rowIdPattern = /^\|\s*`?(REQ-[A-Z]+-\d+)`?\s*\|/gm;
  const ids = new Set();
  let match;
  while ((match = rowIdPattern.exec(section)) !== null) {
    ids.add(match[1]);
  }
  return ids;
}

function main() {
  const requirementsText = fs.readFileSync(REQUIREMENTS_PATH, "utf8");
  const allReqIds = readReqIds(REQUIREMENTS_PATH);
  const rejectedIds = readRejectedIds(requirementsText);
  const rtmIds = readReqIds(RTM_PATH);

  const liveReqIds = [...allReqIds].filter((id) => !rejectedIds.has(id));
  const missing = liveReqIds.filter((id) => !rtmIds.has(id));

  if (missing.length > 0) {
    console.error("Missing RTM rows for:");
    missing.forEach((id) => console.error(`  - ${id}`));
    console.error(`\n${missing.length} of ${liveReqIds.length} live requirements untraced.`);
    process.exit(1);
  }

  console.log(`All ${liveReqIds.length} live requirements have an RTM row.`);
  process.exit(0);
}

main();
