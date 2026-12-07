import type { LookupFunction } from 'node:dns';
import { lookup as dnsLookup } from 'node:dns/promises';
import type { OutgoingHttpHeaders } from 'node:http';
import { Agent, request as httpsRequest } from 'node:https';
import {
  resolveOutboundProviderUrl,
  type Lookup,
  type ResolvedAddress,
} from './urlSafety.js';

const MAX_RESPONSE_BYTES = 32 * 1024 * 1024;

export type PinnedFetchOptions = {
  lookup?: Lookup;
};

/**
 * Resolve once, reject the whole DNS answer set if any address is non-public,
 * then pin the socket lookup callback to one of the validated addresses.
 */
export async function resolvePinnedProviderAddress(
  value: string,
  options: PinnedFetchOptions = {},
): Promise<{ url: URL; hostname: string; address: ResolvedAddress }> {
  const parsed = new URL(value);
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password) {
    throw new Error('Outbound HTTPS destination rejected');
  }

  const lookup =
    options.lookup ??
    (async (hostname: string) => dnsLookup(hostname, { all: true, verbatim: true }));
  const validated = await resolveOutboundProviderUrl(`${parsed.origin}/`, { lookup });
  const address = validated.addresses[0];
  if (!address) throw new Error('Outbound DNS resolution returned no addresses');

  // Normalize a legal trailing-dot hostname so the Agent lookup and TLS SNI agree.
  parsed.hostname = validated.hostname;
  return { url: parsed, hostname: validated.hostname, address };
}

/** Create a DNS lookup function that can only return the already-vetted IP. */
export function createPinnedLookup(
  hostname: string,
  pinned: ResolvedAddress,
): LookupFunction {
  return ((
    requestedHostname: string,
    options: unknown,
    callback: (...args: unknown[]) => void,
  ) => {
    if (requestedHostname.toLowerCase() !== hostname.toLowerCase()) {
      callback(Object.assign(new Error('Unexpected outbound hostname'), { code: 'EHOSTUNREACH' }));
      return;
    }

    const lookupOptions = options as { all?: boolean } | number;
    if (typeof lookupOptions === 'object' && lookupOptions?.all) {
      callback(null, [{ address: pinned.address, family: pinned.family }]);
      return;
    }

    callback(null, pinned.address, pinned.family);
  }) as unknown as LookupFunction;
}

/**
 * Node HTTPS transport with DNS pinning and no redirect following.
 * It deliberately supports the string/byte request bodies used by provider APIs.
 */
export async function pinnedFetch(
  input: string | URL,
  init: RequestInit = {},
  options: PinnedFetchOptions = {},
): Promise<Response> {
  const target = await resolvePinnedProviderAddress(String(input), options);
  const headers: OutgoingHttpHeaders = {};
  new Headers(init.headers).forEach((value, name) => {
    headers[name] = value;
  });

  const agent = new Agent({
    keepAlive: false,
    lookup: createPinnedLookup(target.hostname, target.address),
  });
  const body = init.body;
  if (
    body !== undefined &&
    body !== null &&
    typeof body !== 'string' &&
    !(body instanceof Uint8Array)
  ) {
    agent.destroy();
    throw new Error('Pinned HTTPS transport only accepts string or byte request bodies');
  }

  return new Promise<Response>((resolve, reject) => {
    const request = httpsRequest(
      target.url,
      {
        method: init.method ?? 'GET',
        headers,
        agent,
        servername: target.hostname,
        signal: init.signal ?? undefined,
      },
      (response) => {
        const chunks: Buffer[] = [];
        let size = 0;
        response.on('data', (chunk: Buffer | string) => {
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          size += buffer.length;
          if (size > MAX_RESPONSE_BYTES) {
            request.destroy(new Error('Outbound response exceeded the 32 MiB limit'));
            return;
          }
          chunks.push(buffer);
        });
        response.on('end', () => {
          agent.destroy();
          const responseHeaders = new Headers();
          for (const [name, value] of Object.entries(response.headers)) {
            if (value === undefined) continue;
            responseHeaders.set(name, Array.isArray(value) ? value.join(', ') : value);
          }
          const status = response.statusCode ?? 502;
          const responseBody =
            status === 204 || status === 304 ? null : Buffer.concat(chunks);
          resolve(
            new Response(responseBody, {
              status,
              statusText: response.statusMessage,
              headers: responseHeaders,
            }),
          );
        });
        response.on('aborted', () => {
          agent.destroy();
          reject(new Error('Outbound response was aborted'));
        });
        response.on('error', (error) => {
          agent.destroy();
          reject(error);
        });
      },
    );

    request.on('error', (error) => {
      agent.destroy();
      reject(error);
    });
    if (body !== undefined && body !== null) request.write(body);
    request.end();
  });
}
