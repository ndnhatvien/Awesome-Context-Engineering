import type { IncomingMessage } from 'node:http';

export const MAX_JSON_BODY_BYTES = 1024 * 1024;

export class RequestBodyError extends Error {
  constructor(public readonly code: 'PAYLOAD_TOO_LARGE' | 'INVALID_JSON' | 'INVALID_BODY') {
    super(code);
    this.name = 'RequestBodyError';
  }

  get statusCode(): number {
    return this.code === 'PAYLOAD_TOO_LARGE' ? 413 : 400;
  }
}

function validateObject(value: unknown, maxBytes: number): Record<string, unknown> {
  if (
    !value ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Buffer.isBuffer(value) ||
    (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null)
  ) {
    throw new RequestBodyError('INVALID_BODY');
  }
  let serialized: string | undefined;
  try {
    serialized = JSON.stringify(value);
  } catch {
    throw new RequestBodyError('INVALID_BODY');
  }
  if (serialized === undefined) throw new RequestBodyError('INVALID_BODY');
  if (Buffer.byteLength(serialized, 'utf8') > maxBytes) {
    throw new RequestBodyError('PAYLOAD_TOO_LARGE');
  }
  return value as Record<string, unknown>;
}

async function readBoundedStream(req: IncomingMessage, maxBytes: number): Promise<string> {
  const contentLength = req.headers['content-length'];
  if (contentLength !== undefined) {
    if (!/^\d+$/.test(contentLength)) throw new RequestBodyError('INVALID_BODY');
    if (Number(contentLength) > maxBytes) {
      req.resume();
      throw new RequestBodyError('PAYLOAD_TOO_LARGE');
    }
  }

  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const fail = (error: Error) => {
      if (settled) return;
      settled = true;
      req.resume();
      reject(error);
    };
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += buffer.length;
      if (size > maxBytes) {
        fail(new RequestBodyError('PAYLOAD_TOO_LARGE'));
        return;
      }
      chunks.push(buffer);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (error) => fail(error));
    req.on('aborted', () => fail(new RequestBodyError('INVALID_BODY')));
  });
}

export async function parseBoundedJsonBody(
  req: IncomingMessage & { body?: unknown },
  maxBytes = MAX_JSON_BODY_BYTES,
): Promise<Record<string, unknown>> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new RequestBodyError('INVALID_BODY');
  }
  if (req.body !== undefined) return validateObject(req.body, maxBytes);
  const raw = await readBoundedStream(req, maxBytes);
  if (!raw.trim()) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new RequestBodyError('INVALID_JSON');
  }
  return validateObject(parsed, maxBytes);
}
