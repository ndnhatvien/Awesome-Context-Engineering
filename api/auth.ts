import type { IncomingMessage, ServerResponse } from 'node:http';
import '../src/config.js';
import { handleAuthHttpRequest } from '../src/account/httpHandlers.js';

export default async function handler(
  req: IncomingMessage & { body?: unknown },
  res: ServerResponse,
): Promise<void> {
  await handleAuthHttpRequest(req, res);
}
