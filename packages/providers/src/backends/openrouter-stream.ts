/**
 * A Chat Completions reply asked for as a stream and read as a whole. Nothing shows the fragments:
 * the request streams because Node's `fetch` gives up on a response whose headers take five
 * minutes, which a long reply sent in one piece can exceed. A stream's headers come at once, and
 * OpenRouter sends comments while the model is quiet.
 */
import { ProviderError, RetryableProviderError } from '@vn/util';
import { causeMessage, REQUEST_TIMEOUT_MS } from './transient.js';
import { ERROR_CHARS, openResponse, refusal, type FetchImpl } from './openrouter-common.js';

type Fields = Record<string, unknown>;

interface CallDelta {
  index?: number;
  id?: string | null;
  type?: string;
  function?: { name?: string | null; arguments?: string | null };
}

interface Delta {
  content?: string | null;
  reasoning?: string | null;
  reasoning_details?: Fields[] | null;
  tool_calls?: CallDelta[] | null;
}

interface Chunk {
  error?: { code?: unknown; message?: unknown };
  choices?: { delta?: Delta | null; finish_reason?: string | null }[];
  usage?: Fields | null;
}

/** A tool call as a whole reply carries it. */
interface Call {
  id?: string;
  type: string;
  function: { name: string; arguments: string };
}

/** The field each kind of reasoning detail is streamed through. Encrypted details arrive whole. */
const STREAMED: Record<string, string> = {
  'reasoning.text'   : 'text',
  'reasoning.summary': 'summary',
};

/**
 * Adds a fragment to the details so far. Fragments of one block are consecutive and share a type;
 * `index` does not identify a block, because some vendors send the same one throughout. A
 * signature closes its block, so text after it opens the next.
 */
function addDetail(details: Fields[], fragment: Fields): void {
  const last = details[details.length - 1];
  const field = STREAMED[String(fragment.type)];
  if (!last || !field || last.type !== fragment.type || last.signature) {
    details.push({ ...fragment });
    return;
  }
  const joined = `${(last[field] as string | null) ?? ''}${(fragment[field] as string | null) ?? ''}`;
  for (const [key, value] of Object.entries(fragment)) last[key] ??= value;
  last[field] = joined;
}

/** Adds a fragment to the call at its index, or opens a call when the index or the id is new. */
function addCall(calls: Call[], at: Map<number, Call>, fragment: CallDelta): void {
  const index = fragment.index ?? 0;
  let call = at.get(index);
  if (!call || (fragment.id && call.id && fragment.id !== call.id)) {
    call = { type: fragment.type ?? 'function', function: { name: '', arguments: '' } };
    at.set(index, call);
    calls.push(call);
  }
  if (fragment.id) call.id = fragment.id;
  if (fragment.function?.name) call.function.name = fragment.function.name;
  call.function.arguments += fragment.function?.arguments ?? '';
}

/** The events of a stream, without its comments and its `[DONE]`. */
function chunksOf(body: string): Chunk[] {
  const chunks: Chunk[] = [];
  for (const line of body.split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice('data:'.length).trim();
    if (data === '[DONE]') continue;
    try {
      chunks.push(JSON.parse(data) as Chunk);
    } catch {
      throw new ProviderError(
        `OpenRouter streamed something that is not JSON: ${data.slice(0, ERROR_CHARS)}`,
      );
    }
  }
  return chunks;
}

/**
 * The stream as the response an unstreamed request would have been answered with. An error the
 * stream carries is thrown as the same status would have been. A stream that stops before a
 * `finish_reason` was dropped, and is refused because its last tool call may be half-written.
 */
export function assembleStream(body: string): unknown {
  const details: Fields[] = [];
  const calls: Call[] = [];
  const at = new Map<number, Call>();
  let content = '';
  let reasoning = '';
  let finish: string | undefined;
  let usage: Fields | undefined;

  for (const chunk of chunksOf(body)) {
    if (chunk.error) {
      throw refusal(Number(chunk.error.code), String(chunk.error.message ?? 'unknown error'));
    }
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (choice?.finish_reason) finish = choice.finish_reason;
    const delta = choice?.delta;
    content += delta?.content ?? '';
    reasoning += delta?.reasoning ?? '';
    for (const fragment of delta?.reasoning_details ?? []) addDetail(details, fragment);
    for (const fragment of delta?.tool_calls ?? []) addCall(calls, at, fragment);
  }
  if (finish === undefined) {
    throw new RetryableProviderError('OpenRouter ended the stream before the reply was finished');
  }
  if (finish === 'error') throw new ProviderError('OpenRouter stopped the reply with an error');

  const message = {
    role   : 'assistant',
    content: content || null,
    ...(reasoning ? { reasoning } : {}),
    ...(details.length ? { reasoning_details: details } : {}),
    ...(calls.length ? { tool_calls: calls } : {}),
  };
  return { choices: [{ finish_reason: finish, message }], ...(usage ? { usage } : {}) };
}

/**
 * One chat request, streamed and answered as {@link assembleStream} reads it. A connection lost
 * partway through is retryable, as one lost before the headers is. Running past
 * `REQUEST_TIMEOUT_MS` is not, because the comments would keep a stuck request open indefinitely
 * and another attempt would wait as long.
 */
export async function streamOpenRouter(
  fetchImpl: FetchImpl,
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<unknown> {
  const signal = AbortSignal.timeout(timeoutMs);
  const response = await openResponse(fetchImpl, url, apiKey, { ...body, stream: true }, signal);
  let said: string;
  try {
    said = await response.text();
  } catch (err) {
    if (signal.aborted) throw err;
    throw new RetryableProviderError(
      `OpenRouter's connection was lost partway through a reply: ${causeMessage(err)}`,
      { cause: err },
    );
  }
  return assembleStream(said);
}
