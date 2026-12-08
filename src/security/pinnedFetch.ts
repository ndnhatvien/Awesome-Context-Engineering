import type { LookupFunction } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest } from 'node:https';
import type { UrlSafetyOptions } from './urlSafety.js';
import { resolveOutboundProviderUrl } from './urlSafety.js';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

type TestTransport = (input: string | URL, init?: RequestInit) => Promise<Response>;
let testTransport: TestTransport | undefined;

/** Internal test seam; not re-exported from the package entry point. */
export function setPinnedFetchTransportForTests(transport?: TestTransport): void {
  testTransport = transport;
}

type ResolvedAddress = { address: string; family: number };

export function createPinnedLookup(
  address: ResolvedAddress,
  expectedHostname?: string,
): LookupFunction {
  return ((requestedHostname, options, callback) => {
    const done = callback as unknown as (...args: unknown[]) => void;
    if (expectedHostname && requestedHostname.toLowerCase() !== expectedHostname.toLowerCase()) {
      done(Object.assign(new Error('Unexpected outbound hostname'), { code: 'EHOSTUNREACH' }));
      return;
    }
    if (
      typeof options === 'object' &&
      options !== null &&
      'all' in options &&
      options.all === true
    ) {
      done(null, [{ address: address.address, family: address.family }]);
      return;
    }
    done(null, address.address, address.family);
  }) as LookupFunction;
}

/** Resolve once, validate every answer, and pin the selected public IP to the TLS socket. */
export async function fetchPinnedHttps(
  input: string | URL,
  init: RequestInit = {},
  options: UrlSafetyOptions = {},
): Promise<Response> {
  const target = input instanceof URL ? input.toString() : input;
  if (testTransport) return testTransport(target, { ...init, redirect: 'error' });
  const resolved = await resolveOutboundProviderUrl(target, {
    ...options,
    lookup:
      options.lookup ?? (async (hostname) => dnsLookup(hostname, { all: true, verbatim: true })),
    allowQuery: options.allowQuery ?? false,
  });
  const address = resolved.addresses[0];
  if (!address) throw new Error('No validated outbound address');

  const headers = new Headers(init.headers);
  const nodeHeaders: Record<string, string> = {};
  headers.forEach((value, name) => {
    nodeHeaders[name] = value;
  });

  let body: string | Buffer | undefined;
  if (typeof init.body === 'string') body = init.body;
  else if (init.body instanceof Uint8Array) body = Buffer.from(init.body);
  else if (init.body instanceof ArrayBuffer) body = Buffer.from(init.body);
  else if (init.body !== null && init.body !== undefined) {
    throw new Error('Pinned HTTPS transport supports only string or byte request bodies');
  }

  if (init.signal?.aborted) throw new DOMException('The operation was aborted', 'AbortError');

  return new Promise<Response>((resolve, reject) => {
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };

    const request = httpsRequest(
      {
        protocol: 'https:',
        hostname: resolved.hostname,
        port: resolved.url.port || 443,
        method: (init.method ?? 'GET').toUpperCase(),
        path: `${resolved.url.pathname}${resolved.url.search}`,
        headers: nodeHeaders,
        servername: resolved.hostname,
        lookup: createPinnedLookup(address, resolved.hostname),
        agent: false,
      },
      (incoming) => {
        const status = incoming.statusCode ?? 502;
        if (status >= 300 && status < 400) {
          incoming.resume();
          fail(new Error('Outbound redirects are not allowed'));
          return;
        }

        const chunks: Buffer[] = [];
        let size = 0;
        incoming.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy();
            fail(new Error('Outbound response exceeds the 32 MiB limit'));
            return;
          }
          chunks.push(buffer);
        });
        incoming.on('error', fail);
        incoming.on('end', () => {
          if (settled) return;
          settled = true;
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(incoming.headers)) {
            if (value !== undefined) {
              responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
            }
          }
          const responseBody =
            status === 204 || status === 205 || status === 304 ? null : Buffer.concat(chunks);
          resolve(
            new Response(responseBody, {
              status,
              statusText: incoming.statusMessage,
              headers: responseHeaders,
            }),
          );
        });
      },
    );

    const onAbort = () =>
      request.destroy(new DOMException('The operation was aborted', 'AbortError'));
    init.signal?.addEventListener('abort', onAbort, { once: true });
    request.on('error', fail);
    request.on('close', () => init.signal?.removeEventListener('abort', onAbort));
    if (body !== undefined) request.end(body);
    else request.end();
  });
}
