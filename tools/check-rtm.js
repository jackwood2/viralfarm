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

function readRejectedIds(requirementsText) {
  const rejectedHeadingMatch = requirementsText.match(/^## 9\. Rejected requirements[\s\S]*$/m);
  if (!rejectedHeadingMatch) return new Set();
  return new Set(rejectedHeadingMatch[0].match(REQ_ID_PATTERN) || []);
}

function main() {
  const requirementsText = fs.readFileSync(REQUIREMENTS_PATH, "utf8");
  const allReqIds = readReqIds(REQUIREMENTS_PATH);
  const rejectedIds = readRejectedIds(requirementsText);
  const rtmIds = readRejectedIds(requirementsText).size >= 0 ? readReqIds(RTM_PATH) : new Set();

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
