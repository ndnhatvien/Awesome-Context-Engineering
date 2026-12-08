/**
 * 请求级认证账户上下文（基于 AsyncLocalStorage 隔离并发请求）
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { RequestAccountContext } from './types.js';

const accountContextStorage = new AsyncLocalStorage<RequestAccountContext>();

export function runWithAccountContext<T>(context: RequestAccountContext, callback: () => T): T {
  return accountContextStorage.run(context, callback);
}

export function getActiveAccountContext(): RequestAccountContext | undefined {
  return accountContextStorage.getStore();
}
