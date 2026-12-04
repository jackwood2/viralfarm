// The only request shape a runner can send to the model (REQ-TECH-53, REQ-PROD-44).
//
// The worst case bounds tokens at the standard, global prices of evidence 1.1. Some things a provider can be asked
// for cost more than that, or cost something that is not tokens:
//   fast mode                      dearer per token than the table (evidence 1.3: Opus 5.5 $8 / $40)
//   US-only inference              1.1x on every token kind (evidence 1.3, `inference_geo: "us"`)
//   web search                     $10 per 1,000 searches (evidence 1.4)
//   code execution (Anthropic's)   $0.05 an hour per container past the free hours (evidence 1.4)
//   Managed Agents session time    $0.08 per running hour (evidence 1.5)
// None of them can be bounded by a token ceiling, so none can be expressed here. A request has exactly the fields
// below, and `assertBoundableRequest` refuses at run time any other field at any level (TypeScript alone lets an
// object with extra fields through). A real runner maps this shape to the provider's wire format field for field
// and adds nothing: no `speed`, no `inference_geo`, no `service_tier`, no server tool (a tool here has no `type`,
// so it is always sent as a client tool that runs in the job's container), no `container`, no `mcp_servers`.
// The output limit is not the runner's to choose: `gatedModelCall` sets it (./budget.ts).

/** The image types a request may carry (the Messages API's base64 image source). */
export const IMAGE_MEDIA_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export type ImageMediaType = (typeof IMAGE_MEDIA_TYPES)[number];

/**
 * A block of a message. `cache` asks for the prefix up to it to be cached for that long (both are inside the bound).
 *
 * `image` (phase-3 verification, I1: the check stage's agent must be able to look at a frame) is allowed in a user
 * message only, and only with the image itself in the request (base64). That keeps it inside the bound: an image is
 * prompt tokens, and the counting call counts a base64 image (verification report, quoting the token-counting page:
 * "Send images and PDFs as base64 to count them"), while it "returns an `invalid_request_error` for ... `image` or
 * `document` blocks with a `url` or `file` source", so those sources could not be counted and are refused. A real
 * runner sends it as `{ type: 'image', source: { type: 'base64', media_type, data } }`. Documents are not allowed.
 */
export type ContentBlock =
  | { type: 'text'; text: string; cache?: '5m' | '1h' }
  | { type: 'image'; source: { type: 'base64'; mediaType: ImageMediaType; data: string }; cache?: '5m' | '1h' }
  | { type: 'tool_use'; id: string; name: string; input: unknown }
  | { type: 'tool_result'; toolUseId: string; content: string | ToolResultBlock[]; isError?: boolean; cache?: '5m' | '1h' };

/**
 * What a tool's result may hold besides plain text (phase-4 G7): text and base64 images only, checked exactly like the
 * same blocks in a user message (no `url` or `file` source, no document, no other field), since a tool_result is
 * part of the prompt the count must cover.
 */
export type ToolResultBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; source: { type: 'base64'; mediaType: ImageMediaType; data: string } };

export interface ModelMessage {
  role: 'user' | 'assistant';
  content: ContentBlock[];
}

/** A tool the model may call; it is run by the control plane in the job's container (./tools.ts). */
export interface ClientTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** What a runner asks for. */
export interface ModelCallRequest {
  model: string;
  system: string;
  messages: ModelMessage[];
  tools: ClientTool[];
}

/** What is sent: the request plus the output limit the gate gave it. */
export interface SentModelCall extends ModelCallRequest {
  maxOutputTokens: number;
}

const TOP = ['model', 'system', 'messages', 'tools'];
const SENT = [...TOP, 'maxOutputTokens'];
const MESSAGE = ['role', 'content'];
const TOOL = ['name', 'description', 'inputSchema'];
const BLOCK: Record<string, string[]> = {
  text: ['type', 'text', 'cache'],
  image: ['type', 'source', 'cache'],
  tool_use: ['type', 'id', 'name', 'input'],
  tool_result: ['type', 'toolUseId', 'content', 'isError', 'cache'],
};

function only(o: unknown, allowed: string[], where: string): asserts o is Record<string, unknown> {
  if (typeof o !== 'object' || o === null || Array.isArray(o)) throw new TypeError(`${where} must be an object`);
  for (const k of Object.keys(o)) {
    if (!allowed.includes(k)) throw new TypeError(`${where} has a field "${k}" the worst case cannot bound; a request may hold only ${allowed.join(', ')}`);
  }
}

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

function assertImage(b: Record<string, unknown>, role: unknown, where: string): void {
  if (role !== 'user') throw new TypeError(`${where} is an image in a ${String(role)} message; only a user message may carry one`);
  const src = b.source;
  only(src, ['type', 'mediaType', 'data'], `${where}'s source`);
  if (src.type !== 'base64') throw new TypeError(`${where}'s source is "${String(src.type)}"; only base64 can be counted before sending`);
  if (!(IMAGE_MEDIA_TYPES as readonly unknown[]).includes(src.mediaType)) throw new TypeError(`${where} has media type "${String(src.mediaType)}"; only ${IMAGE_MEDIA_TYPES.join(', ')}`);
  const d = src.data;
  if (typeof d !== 'string' || d.length === 0 || d.length % 4 !== 0 || !BASE64.test(d)) throw new TypeError(`${where}'s data is not base64`);
}

/** A tool_result's content: text, or a list of text and base64 image blocks (each checked as in a message). */
function assertToolResultContent(content: unknown, role: unknown, where: string): void {
  if (typeof content === 'string') return;
  if (!Array.isArray(content)) throw new TypeError(`${where}'s content must be text or a list of text and image blocks`);
  content.forEach((b: unknown, k: number) => {
    const at = `${where}'s content block ${k}`;
    const type = (b as { type?: unknown })?.type;
    if (type === 'text') {
      only(b, ['type', 'text'], at);
      if (typeof b.text !== 'string') throw new TypeError(`${at}'s text must be text`);
    } else if (type === 'image') {
      only(b, ['type', 'source'], at);
      assertImage(b, role, at);
    } else {
      throw new TypeError(`${at} has type "${String(type)}"; a tool's result may hold only text and base64 images`);
    }
  });
}

/** Throws unless `req` has exactly the shape above (with `sent`, also the output limit). */
export function assertBoundableRequest(req: unknown, sent = false): asserts req is ModelCallRequest {
  only(req, sent ? SENT : TOP, 'the request');
  if (typeof req.model !== 'string' || !req.model) throw new TypeError('the request needs a model');
  if (typeof req.system !== 'string') throw new TypeError('the request\'s system prompt must be text');
  if (!Array.isArray(req.messages)) throw new TypeError('the request\'s messages must be a list');
  if (!Array.isArray(req.tools)) throw new TypeError('the request\'s tools must be a list');
  req.messages.forEach((m: unknown, i: number) => {
    only(m, MESSAGE, `message ${i}`);
    if (m.role !== 'user' && m.role !== 'assistant') throw new TypeError(`message ${i} has role "${String(m.role)}"`);
    if (!Array.isArray(m.content)) throw new TypeError(`message ${i}'s content must be a list`);
    m.content.forEach((b: unknown, j: number) => {
      const type = (b as { type?: unknown })?.type;
      const allowed = typeof type === 'string' ? BLOCK[type] : undefined;
      if (!allowed) throw new TypeError(`message ${i} block ${j} has type "${String(type)}"; only text, image, tool_use and tool_result can be sent`);
      only(b, allowed, `message ${i} block ${j}`);
      if (type === 'image') assertImage(b, m.role, `message ${i} block ${j}`);
      if (type === 'text' && typeof (b as { text?: unknown }).text !== 'string') throw new TypeError(`message ${i} block ${j}'s text must be text`);
      if (type === 'tool_result') assertToolResultContent((b as { content?: unknown }).content, m.role, `message ${i} block ${j}`);
      const cache = (b as { cache?: unknown }).cache;
      if (cache !== undefined && cache !== '5m' && cache !== '1h') throw new TypeError(`message ${i} block ${j} asks for a cache of "${String(cache)}"`);
    });
  });
  req.tools.forEach((t: unknown, i: number) => {
    only(t, TOOL, `tool ${i}`);
    if (typeof t.name !== 'string' || !t.name) throw new TypeError(`tool ${i} needs a name`);
  });
  if (sent) {
    const n = (req as { maxOutputTokens?: unknown }).maxOutputTokens;
    if (!Number.isSafeInteger(n) || (n as number) < 1) throw new TypeError('the output limit must be a whole number of at least 1');
  }
}
