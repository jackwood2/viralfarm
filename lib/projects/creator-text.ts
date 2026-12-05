// The creator's words as the agent receives them (prompt injection, docs/verification/projects-runner-render-2026-12-04.md
// section 4.2): everything a creator wrote (an idea, an answer, notes, mark notes, the texts quoted in a recap) reaches the
// model inside ONE clearly delimited block that the instructions name as untrusted data. Inside it, anything shaped like
// a tag (the block's own delimiter, the SDK's <system-reminder>, a forged <tool_result>) is neutralised: its angle
// brackets become ‹ and ›, so the creator cannot close the block or open one that looks like the software's.
//
// Part of the runner contract: lib/runner (message.ts) wraps the creator's input with it, lib/projects (the recap) wraps
// each earlier creator text it quotes.

/** The block's tag name. The instructions (lib/runner/instructions.md) name it. */
export const CREATOR_TAG = 'creator_input';

/**
 * A tag-shaped run: `<`, an optional `/`, a letter, anything but brackets, `>` (spaces allowed before and after the
 * `/`). The same strings as the earlier `<\s*\/?\s*[A-Za-z][\w:.-]*[^<>]*>` (a name's characters are already in
 * `[^<>]`, and `\s*\/?\s*` is `\s*(?:\/\s*)?`), but with no two adjacent runs that can trade characters, so it does
 * not backtrack: each `<` is scanned at most to the next `<` or `>`, linear in the text's length (F-REDOS of
 * docs/verification/fix-rounds-2026-12-04.md: the earlier one took seconds on 65,000 characters).
 */
const TAG_SHAPED = /<\s*(?:\/\s*)?[A-Za-z][^<>]*>/g;

/** The creator's text with every tag-shaped run neutralised (‹ › for < >). Plain "a < b" is left as written. */
export function escapeCreatorText(s: string): string {
  return String(s).replace(TAG_SHAPED, (m) => m.replace(/</g, '‹').replace(/>/g, '›'));
}

/** The creator's text inside the delimited block (escaped first). */
export function creatorBlock(s: string): string {
  return `<${CREATOR_TAG}>\n${escapeCreatorText(s)}\n</${CREATOR_TAG}>`;
}
