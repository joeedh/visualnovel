/**
 * Reassembling a streamed Chat Completions reply, and what a stream that fails becomes. The
 * transport cases run against a server on localhost, because what they check is how Node's `fetch`
 * reports a lost connection.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { ProviderError, RetryableProviderError } from '@vn/util';
import { OpenRouterError } from '../openrouter-common.js';
import { assembleStream, streamOpenRouter } from '../openrouter-stream.js';

const event = (chunk: unknown): string => `data: ${JSON.stringify(chunk)}\n\n`;
const delta = (fields: Record<string, unknown>, finish_reason: string | null = null): string =>
  event({ choices: [{ index: 0, delta: fields, finish_reason }] });
const DONE = 'data: [DONE]\n\n';

interface Whole {
  choices: [{ finish_reason: string; message: Record<string, any> }];
  usage?: unknown;
}
const whole = (...parts: string[]): Whole => assembleStream(parts.join('')) as Whole;
const thrownBy = (...parts: string[]): unknown => {
  try {
    return assembleStream(parts.join(''));
  } catch (err) {
    return err;
  }
};

describe('a streamed reply, reassembled', () => {
  it('joins the text, skips comments, and takes usage from the closing chunk', () => {
    const usage = { prompt_tokens: 5, completion_tokens: 2 };
    const res = whole(
      ': OPENROUTER PROCESSING\n\n',
      delta({ role: 'assistant', content: 'Hel' }),
      ': OPENROUTER PROCESSING\n\n',
      delta({ content: 'lo' }),
      delta({ content: '' }, 'stop'),
      event({ choices: [{ delta: { content: '' }, finish_reason: 'stop' }], usage }),
      DONE,
    );
    expect(res).toEqual({
      choices: [{ finish_reason: 'stop', message: { role: 'assistant', content: 'Hello' } }],
      usage,
    });
  });

  it('joins parallel calls by index, interleaved or not, and leaves the index out', () => {
    const call = (index: number, args: string, id?: string) => ({
      index,
      ...(id ? { id, type: 'function' } : {}),
      function: { ...(id ? { name: `tool_${id}` } : {}), arguments: args },
    });
    const { message } = whole(
      delta({ content: null, tool_calls: [call(0, '', 'a')] }),
      delta({ tool_calls: [call(0, '{"x"')] }),
      delta({ tool_calls: [call(1, '{"y":', 'b')] }),
      delta({ tool_calls: [call(0, ':1}'), call(1, '2}')] }),
      // A vendor that reuses an index for its next call
      delta({ tool_calls: [call(1, '{}', 'c')] }),
      delta({}, 'tool_calls'),
    ).choices[0];
    expect(message.content).toBeNull();
    expect(message.tool_calls).toEqual([
      { id: 'a', type: 'function', function: { name: 'tool_a', arguments: '{"x":1}' } },
      { id: 'b', type: 'function', function: { name: 'tool_b', arguments: '{"y":2}' } },
      { id: 'c', type: 'function', function: { name: 'tool_c', arguments: '{}' } },
    ]);
  });

  it('rebuilds each reasoning block, closing one at its signature', () => {
    const text = (fields: Record<string, unknown>) =>
      delta({
        reasoning        : fields.text ?? null,
        reasoning_details: [{ type: 'reasoning.text', index: 0, ...fields }],
      });
    const sealed = { type: 'reasoning.encrypted', data: 'blob', id: 'e1', index: 0 };
    const { message } = whole(
      text({ text: 'first ', format: 'anthropic-claude-v1' }),
      text({ text: 'block' }),
      text({ signature: 'sig1' }),
      text({ text: 'second' }),
      text({ text: '', signature: 'sig2' }),
      delta({ reasoning_details: [sealed] }),
      delta({ reasoning_details: [{ ...sealed, id: 'e2' }] }),
      delta({ reasoning_details: [{ type: 'reasoning.summary', summary: 'in ', index: 0 }] }),
      delta({ reasoning_details: [{ type: 'reasoning.summary', summary: 'short', index: 0 }] }),
      delta({ content: 'x' }, 'stop'),
    ).choices[0];
    expect(message.reasoning).toBe('first blocksecond');
    expect(message.reasoning_details).toEqual([
      {
        type     : 'reasoning.text',
        index    : 0,
        text     : 'first block',
        format   : 'anthropic-claude-v1',
        signature: 'sig1',
      },
      { type: 'reasoning.text', index: 0, text: 'second', signature: 'sig2' },
      sealed,
      { ...sealed, id: 'e2' },
      { type: 'reasoning.summary', index: 0, summary: 'in short' },
    ]);
  });
});

describe('a stream that fails', () => {
  it('throws an error it carries as the same status would have been', () => {
    const failed = (code: number) =>
      event({
        error  : { code, message: 'Provider disconnected' },
        choices: [{ delta: { content: '' }, finish_reason: 'error' }],
      });
    const dropped = thrownBy(delta({ content: 'half' }), failed(502));
    expect(dropped).toBeInstanceOf(RetryableProviderError);
    expect((dropped as Error).message).toBe('502 OpenRouter: Provider disconnected');
    expect(thrownBy(failed(400))).toBeInstanceOf(OpenRouterError);
  });

  it('refuses a stream that ends before the reply does, whose call may be half-written', () => {
    const call = { index: 0, id: 'a', function: { name: 'save', arguments: '{}' } };
    expect(thrownBy(delta({ tool_calls: [call] }))).toBeInstanceOf(RetryableProviderError);
    expect(thrownBy('')).toBeInstanceOf(RetryableProviderError);
  });

  it('refuses an event that is not JSON', () => {
    const err = thrownBy('data: {"choi\n\n');
    expect(err).toBeInstanceOf(ProviderError);
    expect(err).not.toBeInstanceOf(RetryableProviderError);
  });
});

describe('the connection', () => {
  let server: http.Server;
  afterEach(() => {
    server.closeAllConnections();
    return new Promise((done) => server.close(done));
  });

  /** Asks a server that answers with `answer`, and gives up after `timeoutMs`. */
  async function ask(answer: (res: http.ServerResponse) => void, timeoutMs?: number) {
    let sent = '';
    server = http.createServer((req, res) => {
      req.on('data', (part) => (sent += String(part)));
      req.on('end', () => answer(res));
    });
    await new Promise<void>((ready) => server.listen(0, '127.0.0.1', ready));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    const got = await streamOpenRouter(fetch, url, 'k', { model: 'm' }, timeoutMs).catch(
      (err: unknown) => err,
    );
    return { got, sent: JSON.parse(sent) as unknown };
  }

  it('asks for a stream and reads it to the end', async () => {
    const { got, sent } = await ask((res) => {
      res.write(': OPENROUTER PROCESSING\n\n');
      setTimeout(() => res.end(delta({ content: 'late' }, 'stop') + DONE), 50);
    });
    expect(sent).toEqual({ model: 'm', stream: true });
    expect((got as Whole).choices[0].message.content).toBe('late');
  });

  it('calls a connection lost partway through retryable', async () => {
    const { got } = await ask((res) => {
      res.write(delta({ content: 'half' }));
      setTimeout(() => res.destroy(), 50);
    });
    expect(got).toBeInstanceOf(RetryableProviderError);
    expect((got as Error).message).toContain('lost partway through');
  });

  it('gives up on a request that only ever sends comments, without calling it retryable', async () => {
    const { got } = await ask((res) => {
      const beat = setInterval(() => res.write(': OPENROUTER PROCESSING\n\n'), 20);
      res.on('close', () => clearInterval(beat));
    }, 200);
    expect((got as Error).name).toBe('TimeoutError');
    expect(got).not.toBeInstanceOf(RetryableProviderError);
  });
});
