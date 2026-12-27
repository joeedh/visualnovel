/**
 * Replies cut off at the output limit, from the vendor's response through the real adapter and
 * `NativeAgentBackend` to the loop. Each case runs against both transports with no network: the
 * Anthropic adapter takes an injected client and the OpenRouter adapter an injected `fetch`.
 */
import { openGit } from '@vn/git';
import { createAnthropicChat, createOpenRouterChat, type ChatBackend } from '@vn/providers';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import {
  Agent,
  NativeAgentBackend,
  Workspace,
  type AgentEvent,
  type Plan,
  type Tool,
} from '../index.js';

/** One call as the vendor sent it. `json` is the argument text, which a cut-off leaves partial. */
interface Call {
  id: string;
  name: string;
  json: string;
  /** The partial object Anthropic hands back for `json`, when `json` itself does not parse. */
  partial?: Record<string, unknown>;
}

interface Reply {
  cut?: boolean;
  /** An Anthropic `stop_reason` in place of the one the rest of the reply implies. */
  stop?: string;
  /** Why Anthropic says it refused, which it may leave out. */
  explanation?: string;
  reasoning?: string;
  text?: string;
  calls?: Call[];
  output?: number;
}

interface Wire {
  chat: ChatBackend;
  /** The request bodies, as the JSON the vendor would have received. */
  sent: any[];
}

const INPUT = 100;

/** The adapter's answer to running past the script, so a runaway loop fails instead of spinning. */
function nextOf(replies: Reply[], sent: unknown[]): Reply {
  const reply = replies[sent.length - 1];
  if (!reply) throw new Error(`unexpected request ${sent.length}`);
  return reply;
}

function anthropic(replies: Reply[]): Wire {
  const sent: any[] = [];
  const create = (body: unknown): Promise<unknown> => {
    sent.push(JSON.parse(JSON.stringify(body)));
    const r = nextOf(replies, sent);
    const calls = r.calls ?? [];
    return Promise.resolve({
      content: [
        ...(r.reasoning ? [{ type: 'thinking', thinking: r.reasoning, signature: 'sig' }] : []),
        ...(r.text ? [{ type: 'text', text: r.text }] : []),
        ...calls.map((c) => ({
          type : 'tool_use',
          id   : c.id,
          name : c.name,
          input: c.partial ?? JSON.parse(c.json || '{}'),
        })),
      ],
      stop_reason : r.stop ?? (r.cut ? 'max_tokens' : calls.length ? 'tool_use' : 'end_turn'),
      stop_details:
        r.stop === 'refusal' ? { type: 'refusal', explanation: r.explanation ?? null } : null,
      usage       : { input_tokens: INPUT, output_tokens: r.output ?? 10 },
    });
  };
  const client = () => Promise.resolve({ messages: { create } });
  return { chat: createAnthropicChat('k', 'claude-opus-4-8', { record: false, client }), sent };
}

/** A string as the two fragments a stream would split it into. */
const halves = (s: string): [string, string] => {
  const mid = Math.ceil(s.length / 2);
  return [s.slice(0, mid), s.slice(mid)];
};

/** A reply as OpenRouter streams it: reasoning, text and each call's arguments in fragments. */
function streamOf(r: Reply): string {
  const calls = r.calls ?? [];
  const reasoning = (fields: object) => ({
    reasoning_details: [{ type: 'reasoning.text', index: 0, ...fields }],
  });
  const deltas: object[] = [
    ...(r.reasoning ? halves(r.reasoning).map((text) => reasoning({ text })) : []),
    ...(r.reasoning ? [reasoning({ signature: 'sig' })] : []),
    ...(r.text ? halves(r.text).map((content) => ({ content })) : []),
    ...calls.flatMap((c, index) => {
      const [head, tail] = halves(c.json);
      return [
        { id: c.id, type: 'function', function: { name: c.name, arguments: head } },
        { function: { arguments: tail } },
      ].map((call) => ({ tool_calls: [{ index, ...call }] }));
    }),
  ];
  const finish_reason = r.cut ? 'length' : calls.length ? 'tool_calls' : 'stop';
  const usage = { prompt_tokens: INPUT, completion_tokens: r.output ?? 10 };
  const chunks = [
    ...deltas.map((delta) => ({ choices: [{ delta, finish_reason: null }] })),
    { choices: [{ delta: { content: '' }, finish_reason }], usage },
  ];
  return [...chunks.map((c) => JSON.stringify(c)), '[DONE]'].map((d) => `data: ${d}\n\n`).join('');
}

function openrouter(replies: Reply[]): Wire {
  const sent: any[] = [];
  const fetchImpl = ((_url: string, init: RequestInit) => {
    sent.push(JSON.parse(String(init.body)));
    return Promise.resolve(new Response(streamOf(nextOf(replies, sent))));
  }) as unknown as typeof fetch;
  const route = {
    modelId  : 'claude-opus-4-8',
    native   : 'anthropic',
    transport: 'openrouter',
    wireId   : 'anthropic/claude-opus-4.8',
  } as const;
  return { chat: createOpenRouterChat('k', route, { record: false, fetchImpl }), sent };
}

/** Every call and every answer in a request, after checking that the vendor could parse it. */
function paired(body: any): { calls: string[]; answers: string[]; text: string } {
  const calls: string[] = [];
  const answers: string[] = [];
  for (const m of body.messages) {
    for (const c of m.tool_calls ?? []) {
      expect(() => JSON.parse(c.function.arguments)).not.toThrow();
      calls.push(c.id);
    }
    if (m.role === 'tool') answers.push(m.tool_call_id);
    for (const b of Array.isArray(m.content) ? m.content : []) {
      if (b.type === 'tool_use') calls.push(b.id);
      if (b.type === 'tool_result') answers.push(b.tool_use_id);
    }
  }
  return { calls, answers, text: JSON.stringify(body.messages) };
}

/**
 * Two mutating tools that record what reached them. `save` has an optional field, as
 * `edit_branches` does, so arguments cut after `path` still satisfy the schema.
 */
function recorder(): { ran: unknown[]; registry: Map<string, Tool> } {
  const ran: unknown[] = [];
  const tool = (name: string, args: z.ZodTypeAny): [string, Tool] => [
    name,
    {
      name,
      description: name,
      mutating   : true,
      args,
      run: (a) => {
        ran.push({ [name]: a });
        return Promise.resolve({ ok: true, output: `${name} ran` });
      },
    },
  ];
  return {
    ran,
    registry: new Map([
      tool('save', z.object({ path: z.string(), text: z.string().optional() })),
      tool('approve_all', z.object({})),
    ]),
  };
}

let root: string;
beforeEach(async () => {
  root = await fs.mkdtemp(join(tmpdir(), 'vn-cutoff-'));
});
afterEach(() => fs.rm(root, { recursive: true, force: true }));

function agentOver(wire: Wire, opts: { registry?: Map<string, Tool>; budget?: '50k' } = {}) {
  const plans: Plan[] = [];
  const agent = new Agent({
    backend   : new NativeAgentBackend(wire.chat),
    ctx       : { workspace: new Workspace(root), git: openGit(root) },
    system    : 'SYS',
    mode      : 'execute',
    deferTools: false,
    permission: {
      approvePlan: (plan) => {
        plans.push(plan);
        return Promise.resolve({ approved: true });
      },
      confirmAction: () => Promise.resolve(true),
      ask          : (form) => Promise.resolve(form.map(() => 'ok')),
    },
    ...opts,
  });
  return { agent, plans };
}

const outputs = (events: AgentEvent[]): number[] =>
  events.flatMap((e) => (e.type === 'usage' ? [e.output] : []));
const blocked = (events: AgentEvent[]): string[] =>
  events.flatMap((e) => (e.type === 'blocked' ? [e.tool] : []));

const DONE: Reply = { text: 'done' };

describe.each([
  ['Anthropic', anthropic],
  ['OpenRouter', openrouter],
])('a reply cut off at its output limit, through %s', (_name, wireOf) => {
  it('does not run a call whose arguments are incomplete, and answers it', async () => {
    const { ran, registry } = recorder();
    const wire = wireOf([
      {
        cut      : true,
        reasoning: 'hmm',
        calls: [
          {
            id     : 'c1',
            name   : 'save',
            json   : '{"path":"a.md","text":"half a sen',
            partial: { path: 'a.md', text: 'half a sen' },
          },
        ],
        output   : 500,
      },
      DONE,
    ]);
    const { agent } = agentOver(wire, { registry });
    const res = await agent.run('go');

    expect(ran).toEqual([]);
    expect(blocked(res.events)).toEqual(['save']);
    expect(res.final).toBe('done');
    const { calls, answers, text } = paired(wire.sent[1]);
    expect(calls).toEqual(['c1']);
    expect(answers).toEqual(['c1']);
    expect(text).toContain('cut off');
    // The reasoning that led to the call goes back with its signature
    expect(text).toContain('"signature":"sig"');
    expect(outputs(res.events)).toEqual([500, 10]);
  });

  it('does not overwrite a file with half its content', async () => {
    const wire = wireOf([
      {
        cut  : true,
        calls: [
          {
            id     : 'c1',
            name   : 'write_file',
            json   : '{"path":"notes.md","content":"# Act one\\n\\nThe tra',
            partial: { path: 'notes.md', content: '# Act one\n\nThe tra' },
          },
        ],
      },
      DONE,
    ]);
    await agentOver(wire).agent.run('go');
    await expect(fs.access(join(root, 'notes.md'))).rejects.toThrow();
  });

  it('does not run a call cut before its first argument, which reads as a call with none', async () => {
    const { ran, registry } = recorder();
    const wire = wireOf([
      { cut: true, calls: [{ id: 'c1', name: 'approve_all', json: '' }] },
      DONE,
    ]);
    await agentOver(wire, { registry }).agent.run('go');
    expect(ran).toEqual([]);
  });

  it('runs the complete calls ahead of the incomplete one, and answers them all', async () => {
    const { ran, registry } = recorder();
    const wire = wireOf([
      {
        cut  : true,
        text : 'Saving both.',
        calls: [
          { id: 'c1', name: 'save', json: '{"path":"a.md","text":"whole"}' },
          { id: 'c2', name: 'save', json: '{"path":"b.md","te', partial: { path: 'b.md' } },
        ],
      },
      DONE,
    ]);
    const { agent } = agentOver(wire, { registry });
    const res = await agent.run('go');

    expect(ran).toEqual([{ save: { path: 'a.md', text: 'whole' } }]);
    expect(res.events).toContainEqual({ type: 'message', text: 'Saving both.' });
    const { calls, answers } = paired(wire.sent[1]);
    expect(calls).toEqual(['c1', 'c2']);
    expect(answers).toEqual(['c1', 'c2']);
  });

  it('does not put a half-written plan to the author', async () => {
    const wire = wireOf([
      {
        cut  : true,
        calls: [
          {
            id     : 'c1',
            name   : 'propose_plan',
            json   : '{"summary":"Rewrite act one","steps":["Cut the ope',
            partial: { summary: 'Rewrite act one', steps: ['Cut the ope'] },
          },
        ],
      },
      DONE,
    ]);
    const { agent, plans } = agentOver(wire);
    await agent.run('go');
    expect(plans).toEqual([]);
  });

  it('charges a cut-off call to the turn budget', async () => {
    const { registry } = recorder();
    const wire = wireOf([
      {
        cut   : true,
        calls : [{ id: 'c1', name: 'save', json: '{"path":"a', partial: { path: 'a' } }],
        output: 50_000,
      },
    ]);
    const res = await agentOver(wire, { registry, budget: '50k' }).agent.run('go');
    expect(wire.sent).toHaveLength(1);
    expect(outputs(res.events)).toEqual([50_000]);
    expect(res.final).toContain('Out of budget');
  });

  it('keeps partial text, reports the cut, and leaves a transcript the next turn can send', async () => {
    const wire = wireOf([
      { cut: true, reasoning: 'hmm', text: 'Here is the first half', output: 700 },
      DONE,
    ]);
    const { agent } = agentOver(wire);
    const res = await agent.run('go');
    expect(res.final).toMatch(/^Here is the first half\n\nThe model's reply was cut off/);
    expect(outputs(res.events)).toEqual([700]);
    expect(agent.transcript.at(-1)).toEqual({ role: 'assistant', content: res.final });

    expect((await agent.run('continue')).final).toBe('done');
    expect(paired(wire.sent[1]).text).toContain('Here is the first half');
  });

  it('reports a reply that was all reasoning, charges it, and does not echo the reasoning', async () => {
    const wire = wireOf([{ cut: true, reasoning: 'endless', output: 900 }, DONE]);
    const { agent } = agentOver(wire);
    const res = await agent.run('go');
    expect(res.final).toContain('before it wrote anything');
    expect(outputs(res.events)).toEqual([900]);

    expect((await agent.run('continue')).final).toBe('done');
    expect(paired(wire.sent[1]).text).not.toContain('endless');
  });

  it('runs every call of a reply that was not cut off', async () => {
    const { ran, registry } = recorder();
    const wire = wireOf([{ calls: [{ id: 'c1', name: 'save', json: '{"path":"a.md"}' }] }, DONE]);
    const res = await agentOver(wire, { registry }).agent.run('go');
    expect(ran).toEqual([{ save: { path: 'a.md' } }]);
    expect(blocked(res.events)).toEqual([]);
  });
});

describe('a reply Anthropic stopped for another reason', () => {
  const CALLS: Call[] = [
    { id: 'c1', name: 'save', json: '{"path":"a.md","text":"whole"}' },
    { id: 'c2', name: 'save', json: '{"path":"b.md","te', partial: { path: 'b.md' } },
  ];

  it.each(['model_context_window_exceeded', 'refusal'])(
    'runs none of its calls, charges it, and can be followed by another turn (%s)',
    async (stop) => {
      const { ran, registry } = recorder();
      const wire = anthropic([{ stop, reasoning: 'hmm', calls: CALLS, output: 300 }, DONE]);
      const { agent } = agentOver(wire, { registry });
      const res = await agent.run('go');

      expect(ran).toEqual([]);
      expect(blocked(res.events)).toEqual(['save', 'save']);
      expect(outputs(res.events)).toEqual([300]);
      expect(wire.sent).toHaveLength(1);
      // Neither is fixed by asking for more
      expect(res.final).not.toContain('continue');

      expect((await agent.run('next')).final).toBe('done');
      const { calls, answers, text } = paired(wire.sent[1]);
      expect([calls, answers]).toEqual([[], []]);
      expect(text).not.toContain('hmm');
    },
  );

  it('keeps the text of a reply that filled the context window, and says what to do', async () => {
    const wire = anthropic([{ stop: 'model_context_window_exceeded', text: 'The first half' }]);
    const res = await agentOver(wire).agent.run('go');
    expect(res.final).toMatch(/^The first half\n\nThe conversation has filled/);
    expect(res.final).toContain('Compact the conversation');
  });

  it('discards the text of a refused reply, and gives the reason when there is one', async () => {
    const explanation = 'This request was declined under a usage policy.';
    const wire = anthropic([
      { stop: 'refusal', text: 'Half an answer', explanation },
      { stop: 'refusal' },
    ]);
    const { agent } = agentOver(wire);
    const res = await agent.run('go');
    expect(res.final).not.toContain('Half an answer');
    expect(res.final).toContain(explanation);
    expect(res.events.some((e) => e.type === 'message')).toBe(false);

    expect((await agent.run('again')).final).toContain('declined');
    expect(paired(wire.sent[1]).text).not.toContain('Half an answer');
  });
});
