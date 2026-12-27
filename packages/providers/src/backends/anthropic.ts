import { Buffer } from 'node:buffer';
import { DEFAULT_EFFORT, resolveEffort, type EffortChoice } from '@vn/types';
import {
  outputLimit,
  type ChatBackend,
  type ChatConvoReply,
  type ChatConvoRequest,
  type ChatReply,
  type ChatRequest,
  type ChatToolReply,
  type ReplyHalt,
  type TokenUsage,
  type ToolSchema,
} from '../backend.js';
import { captureRequest } from './capture.js';
import { buildConvoRequest, CACHE_TTL_MS } from './convo-request.js';
import { imageMime } from './mime.js';
import { callWithRetry, REQUEST_TIMEOUT_MS } from './transient.js';

// Room for a single-shot answer. Thinking gets more because `max_tokens` caps thinking + text
// together. A conversation call sizes its own from the request's `maxOutput`
const MAX_TOKENS = 10_000;
const MAX_TOKENS_THINKING = 16_000;

/**
 * A lazily-constructed `@anthropic-ai/sdk` client. Injectable because jest's CJS runtime refuses
 * the dynamic `import()` the real one arrives through.
 */
export type AnthropicClient = () => Promise<any>;

/**
 * What the response says it cost. Cache reads and cache writes are billed input, so they are
 * counted in `input` and reported beside it as well, because the total alone cannot say whether
 * the cache is working. A missing field reads as `undefined` rather than zero, so a backend that
 * stopped reporting shows no total instead of a plausible one that never moves.
 */
function usageOf(res: any): TokenUsage | undefined {
  const u = res?.usage;
  if (!u) return undefined;
  const cacheRead = u.cache_read_input_tokens ?? undefined;
  const cacheWrite = u.cache_creation_input_tokens ?? undefined;
  const input = (u.input_tokens ?? 0) + (cacheRead ?? 0) + (cacheWrite ?? 0);
  return {
    input,
    output: u.output_tokens ?? 0,
    ...(cacheRead === undefined ? {} : { cacheRead }),
    ...(cacheWrite === undefined ? {} : { cacheWrite }),
  };
}

/**
 * The halt a `stop_reason` stands for, if any. Read from `stop_reason` alone, because a refusal's
 * `stop_details` and its `explanation` may both be null.
 */
function haltOf(res: any): ReplyHalt | undefined {
  if (res.stop_reason === 'model_context_window_exceeded') return { why: 'contextFull' };
  if (res.stop_reason !== 'refusal') return undefined;
  const detail = res.stop_details?.explanation;
  return { why: 'refused', ...(typeof detail === 'string' && detail ? { detail } : {}) };
}

/** The two projections every caller wants out of an assistant reply, plus the blocks themselves. */
function readBlocks(res: any): {
  text: string;
  toolCalls: { id: string; name: string; args: unknown }[];
  blocks: any[];
} {
  const blocks = res.content ?? [];
  const text = blocks
    .filter((b: any) => b.type === 'text')
    .map((b: any) => b.text)
    .join('\n');
  const toolCalls = blocks
    .filter((b: any) => b.type === 'tool_use')
    .map((b: any) => ({ id: b.id, name: b.name, args: b.input }));
  return { text, toolCalls, blocks };
}

/**
 * Claude vision/text backend (report §8). The SDK is imported lazily so the package is
 * usable (and testable) without the dependency loaded. Untyped at the SDK boundary on
 * purpose — the vendor surface changes faster than our contract.
 *
 * `opts.effort` sets the reasoning: a level adds `output_config.effort` + adaptive thinking,
 * `none` switches thinking off, and an omitted one is {@link DEFAULT_EFFORT} rather than the
 * vendor's — omitting the field runs Opus 4.7/4.8 and Sonnet 4.6 with no thinking at all.
 */
export function createAnthropicChat(
  apiKey: string,
  modelId: string,
  opts: { effort?: EffortChoice; record?: boolean; client?: AnthropicClient } = {},
): ChatBackend {
  // Extra request fields for reasoning. `budget_tokens` is removed on current Claude models
  // (400) — the supported path is output_config.effort + adaptive thinking.
  const tuning = (limit?: number): Record<string, unknown> => {
    const choice = resolveEffort(modelId, opts.effort ?? DEFAULT_EFFORT);
    if (!choice) return { max_tokens: limit ?? MAX_TOKENS };
    // Opus 5 refuses disabled thinking above `high` and the API's own effort default is `high`,
    // so `output_config` is left off when thinking is disabled
    if (choice === 'none') {
      return { max_tokens: limit ?? MAX_TOKENS, thinking: { type: 'disabled' } };
    }
    return {
      max_tokens   : limit ?? MAX_TOKENS_THINKING,
      output_config: { effort: choice },
      thinking     : { type: 'adaptive' },
    };
  };
  let clientPromise: Promise<any> | undefined;
  const client = async (): Promise<any> => {
    if (opts.client) return opts.client();
    if (!clientPromise) {
      clientPromise = import('@anthropic-ai/sdk').then((mod) => {
        const Anthropic = (mod as any).default ?? mod;
        return new Anthropic({ apiKey, maxRetries: 0, timeout: REQUEST_TIMEOUT_MS });
      });
    }
    return clientPromise;
  };

  const messageWithUsage = async (req: ChatRequest): Promise<ChatReply> => {
    const anthropic = await client();
    const content: any[] = [];
    for (const img of req.images ?? []) {
      content.push({
        type  : 'image',
        source: {
          type      : 'base64',
          media_type: imageMime(img),
          data      : Buffer.from(img.bytes).toString('base64'),
        },
      });
    }
    content.push({ type: 'text', text: req.prompt });
    const body = {
      model   : modelId,
      system  : req.system,
      messages: [{ role: 'user', content }],
      ...tuning(),
    };
    const capture = await captureRequest('claude', body, { record: opts.record });
    try {
      return await callWithRetry(`Claude request failed (${modelId})`, async () => {
        const res = await anthropic.messages.create(body);
        const text = (res.content ?? [])
          .filter((b: any) => b.type === 'text')
          .map((b: any) => b.text)
          .join('\n') as string;
        const usage = usageOf(res);
        return usage ? { text, usage } : { text };
      });
    } catch (err) {
      await capture.failed(err);
      throw err;
    }
  };

  return {
    modelId,
    // Every call reports `cache_read_input_tokens` and `cache_creation_input_tokens` as billing
    // facts, so a zero read here is a real zero rather than a backend with no accounting
    cacheReporting: 'billed',
    cacheTtlMs    : CACHE_TTL_MS,
    // The text path drops the usage `messageWithUsage` returns, so there is one request builder
    // and one retry policy rather than two that drift
    message       : async (req: ChatRequest) => (await messageWithUsage(req)).text,
    messageWithUsage,
    async chatWithTools(req: ChatRequest, tools: ToolSchema[]): Promise<ChatToolReply> {
      const anthropic = await client();
      const content: any[] = [];
      for (const img of req.images ?? []) {
        content.push({
          type  : 'image',
          source: {
            type      : 'base64',
            media_type: imageMime(img),
            data      : Buffer.from(img.bytes).toString('base64'),
          },
        });
      }
      content.push({ type: 'text', text: req.prompt });
      const body = {
        model   : modelId,
        system  : req.system,
        tools: tools.map((t) => ({
          name        : t.name,
          description : t.description,
          input_schema: t.parameters,
        })),
        messages: [{ role: 'user', content }],
        ...tuning(),
      };
      const capture = await captureRequest('claude-tools', body, { record: opts.record });
      try {
        return await callWithRetry(`Claude tool request failed (${modelId})`, async () => {
          const res = await anthropic.messages.create(body);
          const { text, toolCalls } = readBlocks(res);
          return { text: text || undefined, toolCalls, usage: usageOf(res) } as ChatToolReply;
        });
      } catch (err) {
        await capture.failed(err);
        throw err;
      }
    },
    /**
     * The cached, multi-turn path. The body is built by {@link buildConvoRequest}; this method is
     * the round trip and `raw`, the assistant's blocks exactly as received, because thinking
     * blocks must come back complete and unmodified and rebuilding one from `text` + `toolCalls`
     * gets a 400.
     */
    async chatConversation(req: ChatConvoRequest, tools: ToolSchema[]): Promise<ChatConvoReply> {
      const anthropic = await client();
      const limit = outputLimit(req.maxOutput);
      const body = buildConvoRequest(modelId, req, tools, tuning(limit));
      // This body is assembled rather than written out at the call site, so the capture is the
      // only place a positional 400 against it can be read
      const capture = await captureRequest('convo', body, { record: opts.record });
      try {
        return await callWithRetry(`Claude conversation failed (${modelId})`, async () => {
          const res = await anthropic.messages.create(body);
          const { text, toolCalls, blocks } = readBlocks(res);
          const halt = haltOf(res);
          return {
            text: text || undefined,
            toolCalls,
            usage: usageOf(res),
            raw  : blocks,
            ...(res.stop_reason === 'max_tokens' ? { cutOffAt: limit } : {}),
            ...(halt ? { halt } : {}),
          };
        });
      } catch (err) {
        await capture.failed(err);
        throw err;
      }
    },
  };
}
