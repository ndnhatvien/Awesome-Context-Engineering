import { AsyncLocalStorage } from 'node:async_hooks';

export type RequestConfigOverrides = Readonly<Record<string, string>>;

const requestConfigStorage = new AsyncLocalStorage<RequestConfigOverrides>();

export function getRuntimeConfigValue(name: string): string | undefined {
  return requestConfigStorage.getStore()?.[name] ?? process.env[name];
}

export function runWithRequestConfig<T>(overrides: RequestConfigOverrides, callback: () => T): T {
  return requestConfigStorage.run(overrides, callback);
}

export function hasActiveRequestConfig(): boolean {
  return requestConfigStorage.getStore() !== undefined;
}
