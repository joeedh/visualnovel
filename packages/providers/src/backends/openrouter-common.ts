/**
 * What the two OpenRouter backends share: the error class, the data-URL reference, and the POST
 * that turns a status code into the right error class ahead of the retry policy.
 */
import { Buffer } from 'node:buffer';
import { ProviderError, RetryableProviderError } from '@vn/util';
import type { ImageInput } from '../backend.js';
import { refGuard } from '../image.js';
import { imageMime } from './mime.js';
import { retryAfterMs, retryableStatus } from './transient.js';

/** How much of a refused response is quoted back, so an error stays readable. */
export const ERROR_CHARS = 400;

/** The transport, injectable so a test can stand a fake endpoint up. */
export type FetchImpl = typeof fetch;

/**
 * A refusal that carries its HTTP status, so `isTransient` reads the number and `faultKind` reads
 * the code at the head of the message.
 */
export class OpenRouterError extends ProviderError {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

/** An image part as a request carries it: a data URL, which OpenRouter takes in place of a hosted one. */
export interface ImagePart {
  type: 'image_url';
  image_url: { url: string };
}

/** One reference as the request carries it. */
export function reference(img: ImageInput): ImagePart {
  refGuard(img);
  const mime = imageMime(img);
  const data = Buffer.from(img.bytes).toString('base64');
  return { type: 'image_url', image_url: { url: `data:${mime};base64,${data}` } };
}

/** Status OpenRouter uses to relay an upstream vendor's rejection; the same request can pass on a retry. */
const UPSTREAM_REJECTED = 422;

/**
 * The error for a refused request. A 429, a 422 or a 5xx is a `RetryableProviderError` carrying
 * the `retry-after` in `headers`; any other status is an {@link OpenRouterError}.
 */
export function refusal(status: number, said: string, headers?: Headers): ProviderError {
  const message = `${status} OpenRouter: ${said.slice(0, ERROR_CHARS)}`;
  if (retryableStatus(status) || status === UPSTREAM_REJECTED) {
    const after = retryAfterMs({ headers });
    return new RetryableProviderError(message, {
      ...(after === undefined ? {} : { retryAfterMs: after }),
    });
  }
  return new OpenRouterError(status, message);
}

/**
 * Sends one request and answers with its response, whose body is unread. Anything but a 200 is
 * thrown as its {@link refusal}. The key rides in the header and never in an error.
 */
export async function openResponse(
  fetchImpl: FetchImpl,
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
  signal?: AbortSignal,
): Promise<Response> {
  const response = await fetchImpl(url, {
    method : 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${apiKey}` },
    body   : JSON.stringify(body),
    ...(signal ? { signal } : {}),
  });
  if (response.status !== 200) {
    throw refusal(response.status, await response.text(), response.headers);
  }
  return response;
}

/** One request, answered as parsed JSON. A body that is not JSON is a `ProviderError`. */
export async function postOpenRouter(
  fetchImpl: FetchImpl,
  url: string,
  apiKey: string,
  body: Record<string, unknown>,
): Promise<unknown> {
  const response = await openResponse(fetchImpl, url, apiKey, body);
  const said = await response.text();

  try {
    return JSON.parse(said);
  } catch {
    throw new ProviderError(
      `OpenRouter answered with something that is not JSON: ${said.slice(0, ERROR_CHARS)}`,
    );
  }
}
