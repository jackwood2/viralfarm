// `--dry`: the model is tests/helpers/runner-upstream.ts' scripted stand-in on a local upstream, so nothing is spent.
// Its replies are chosen from each request by the small rules below, so the page can be driven by hand:
//
//   screening request (the `verdict` tool)  -> allowed; refused if the creator's text holds the word HARMFUL
//   a new creator message holding ASK       -> ask_creator
//   a creator message wanting a plan first  -> show_plan
//   a creator message wanting the video     -> write_file film/film.js, make_voice, render_final, deliver_video
//   (a resume carries on with what the last message before it wanted)
//   a creator message holding EXPENSIVE     -> the first reply reports 100,000 output tokens (to run out of credits)
//
// Token counts are made up by the stand-in (1,200 in, 60 out per request): the gateway prices them as usual and the
// credits go down as they would, but no provider is called.
import { startUpstream, type Upstream } from '../../tests/helpers/gateway';
import { scriptModel, type ModelRequest, type ReplyStep, type ScriptedModel } from '../../tests/helpers/runner-upstream';

export const EXPENSIVE_OUTPUT_TOKENS = 100_000;

interface Block { type?: string; text?: string; name?: string; content?: unknown; is_error?: boolean }

function blocks(content: unknown): Block[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return Array.isArray(content) ? (content as Block[]) : [];
}

const textOf = (bs: Block[]) => bs.filter((b) => b.type === 'text' && typeof b.text === 'string').map((b) => b.text!).join('\n');

function toolResultText(b: Block): string {
  return blocks(b.content).filter((x) => x.type === 'text').map((x) => String(x.text ?? '')).join('\n');
}

const CREATOR = /The creator's (idea|answer|notes on the video):|Credits were added|This project's earlier conversation/;

/** Decides the stand-in model's reply to one request. */
export function dryReply(req: ModelRequest): ReplyStep {
  // The screener's request: one tool named verdict, sent as is.
  if ((req.body.tools ?? []).some((t) => t.name === 'verdict')) {
    const text = req.body.messages.map((m) => textOf(blocks(m.content))).join('\n');
    const refused = /\bHARMFUL\b/.test(text);
    return { tools: [{ name: 'verdict', raw: true, input: refused ? { verdict: 'refused', reason: 'Dry run: the text holds the word HARMFUL.' } : { verdict: 'allowed', reason: 'Dry run: nothing harmful.' } }] };
  }

  const messages = req.body.messages;
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const lastBlocks = blocks(lastUser?.content);
  const said = textOf(lastBlocks);

  if (CREATOR.test(said)) {
    const isResume = /Credits were added/.test(said) && !/The creator's (idea|answer|notes)/.test(said);
    if (!isResume && /\bASK\b/.test(said)) return { tools: [{ name: 'ask_creator', input: { question: 'Dry run: should the sea be calm or wild?' } }] };
    // What is wanted: this message's, or for a resume the last one said before it.
    const all = messages.filter((m) => m.role === 'user').map((m) => textOf(blocks(m.content))).join('\n');
    const wants = [...all.matchAll(/The creator wants back: (an intermediate result|the full video)/g)].pop()?.[1];
    if (wants === 'an intermediate result') {
      return { tools: [{ name: 'show_plan', input: { title: 'Dry-run plan', markdown: '# Plan\n\n1. **Hook**: the first second.\n2. The middle.\n3. The end, with the title.\n\n_Stand-in text: no model was asked._' } }] };
    }
    const film = `// Dry-run film, written by the stand-in model.\nexport default function film(t) { return { t }; }\n`;
    return {
      tools: [{ name: 'write_file', input: { path: 'film/film.js', content: film } }],
      ...(/\bEXPENSIVE\b/.test(said) ? { usage: { output: EXPENSIVE_OUTPUT_TOKENS } } : {}),
    };
  }

  // Carrying on after a tool's result: the tool the model called last decides the next step.
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  const called = blocks(lastAssistant?.content).filter((b) => b.type === 'tool_use').map((b) => String(b.name ?? '').replace(/^mcp__viralfarm__/, '')).pop();
  const result = lastBlocks.filter((b) => b.type === 'tool_result').map(toolResultText).join('\n');
  switch (called) {
    case 'write_file':
      return { tools: [{ name: 'make_voice', input: { text: 'A dry run. No voice was really made.' } }] };
    case 'make_voice':
      if (!/Voice made/.test(result)) return ask(`the voice was not made: ${result.slice(0, 200)}`);
      return { tools: [{ name: 'render_final', input: { beats: [{ shot: 'main', word: 0 }] } }] };
    case 'render_final':
      if (!/Final rendered/.test(result)) return ask(`the render did not work: ${result.slice(0, 200)}`);
      return { tools: [{ name: 'deliver_video', input: { summary: 'Dry run: a stand-in video.' } }] };
    default:
      return ask(`I do not know what to do next (last tool: ${called ?? 'none'}).`);
  }
}

const ask = (why: string): ReplyStep => ({ tools: [{ name: 'ask_creator', input: { question: `Dry run: ${why}` } }] });

/** Starts the scripted model on a local upstream; it answers every request by `dryReply`, forever. */
export async function startDryModel(model: string): Promise<{ upstream: Upstream; model: ScriptedModel }> {
  const upstream = await startUpstream();
  const scripted = scriptModel(upstream, model);
  const step = (req: ModelRequest): ReplyStep => {
    scripted.push(step); // one step is always waiting
    scripted.requests.splice(0, scripted.requests.length - 1); // the stand-in keeps every request; keep only this one
    return dryReply(req);
  };
  scripted.push(step);
  return { upstream, model: scripted };
}
