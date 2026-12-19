/**
 * Incremental FileWatcher (fs.watch + debounce + filter-aware)
 *
 * 借鉴 Gortex (fsnotify daemon) 与 RemGraph (shared watcher) 的实时增量同步机制：
 * 监听本地代码库变更，过滤忽略目录与非索引扩展名，防抖合并后触发增量 scan()，
 * 避免 AI Agent 每次查询都等待全量扫描。
 */

import fs from 'node:fs';
import path from 'node:path';
import { generateProjectId } from '../db/index.js';
import { initFilter, isAllowedFile, isFiltered } from '../scanner/filter.js';
import type { ScanStats } from '../scanner/index.js';
import { isAllowedExtension } from '../scanner/language.js';
import { logger } from '../utils/logger.js';

export interface FileWatcherOptions {
  /** 防抖时间（毫秒，默认 500） */
  debounceMs?: number;
  /** 自定义增量同步回调（默认使用 withLock + scan({ force: false })） */
  onSync?: (changedPaths: string[]) => Promise<ScanStats | undefined>;
  /** 单次同步完成回调 */
  onSyncComplete?: (event: WatcherSyncEvent) => void;
  /** 同步异常回调 */
  onError?: (err: Error) => void;
}

export interface WatcherSyncEvent {
  changedPaths: string[];
  elapsedMs: number;
  stats?: ScanStats;
}

export interface FileWatcherStats {
  running: boolean;
  syncCount: number;
  pendingCount: number;
  lastSyncAt?: number;
}

const FAST_IGNORED_SEGMENTS = new Set([
  '.git',
  'node_modules',
  '.ace',
  'dist',
  'build',
  '.next',
  'coverage',
  '.turbo',
  '.cache',
]);

function normalizeRelativePath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * 判断变更路径是否属于需要触发增量索引的候选文件
 */
export function shouldTriggerWatchSync(relativePath: string): boolean {
  const normalized = normalizeRelativePath(relativePath).trim();
  if (!normalized) return false;

  const segments = normalized.split('/');
  for (const seg of segments) {
    if (FAST_IGNORED_SEGMENTS.has(seg)) {
      return false;
    }
  }

  try {
    return !isFiltered(normalized) && isAllowedFile(normalized, normalized);
  } catch {
    // 若 filter 尚未 initFilter()，降级到扩展名白名单校验
    return isAllowedExtension(normalized);
  }
}

export class FileWatcher {
  private readonly rootPath: string;
  private readonly projectId: string;
  private readonly debounceMs: number;
  private readonly customOnSync?: (changedPaths: string[]) => Promise<ScanStats | undefined>;
  private readonly onSyncComplete?: (event: WatcherSyncEvent) => void;
  private readonly onError?: (err: Error) => void;

  private watcher: fs.FSWatcher | null = null;
  private debounceTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPaths = new Set<string>();
  private syncing = false;
  private resyncRequested = false;
  private running = false;
  private syncCount = 0;
  private lastSyncAt: number | undefined;

  constructor(rootPath: string, options: FileWatcherOptions = {}) {
    this.rootPath = path.resolve(rootPath);
    this.projectId = generateProjectId(this.rootPath);
    this.debounceMs = Math.max(50, options.debounceMs ?? 500);
    this.customOnSync = options.onSync;
    this.onSyncComplete = options.onSyncComplete;
    this.onError = options.onError;
  }

  start(): void {
    if (this.running) return;
    if (!fs.existsSync(this.rootPath) || !fs.statSync(this.rootPath).isDirectory()) {
      throw new Error(`Watch target is not an existing directory: ${this.rootPath}`);
    }

    this.running = true;
    void initFilter(this.rootPath).catch(() => {
      // ignore initFilter failure; fallback to extension whitelist
    });
    this.watcher = fs.watch(this.rootPath, { recursive: true }, (_eventType, filename) => {
      if (!this.running || !filename) return;
      const rel = normalizeRelativePath(String(filename));
      if (!shouldTriggerWatchSync(rel)) {
        return;
      }
      this.enqueuePath(rel);
    });

    this.watcher.on('error', (err) => {
      logger.warn({ err, rootPath: this.rootPath }, 'FileWatcher error');
      this.onError?.(err instanceof Error ? err : new Error(String(err)));
    });
  }

  stop(): void {
    this.running = false;
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }
    this.pendingPaths.clear();
    this.resyncRequested = false;
    if (this.watcher) {
      this.watcher.close();
      this.watcher = null;
    }
  }

  getStats(): FileWatcherStats {
    return {
      running: this.running,
      syncCount: this.syncCount,
      pendingCount: this.pendingPaths.size,
      lastSyncAt: this.lastSyncAt,
    };
  }

  /**
   * 将符合条件的文件变更加入防抖队列（也便于单元测试直接触发）
   */
  enqueuePath(relativePath: string): void {
    if (!this.running) return;
    const normalized = normalizeRelativePath(relativePath);
    if (!shouldTriggerWatchSync(normalized)) return;

    this.pendingPaths.add(normalized);
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      void this.flush();
    }, this.debounceMs);
  }

  private async flush(): Promise<void> {
    if (!this.running || this.pendingPaths.size === 0) {
      return;
    }

    if (this.syncing) {
      this.resyncRequested = true;
      return;
    }

    const batch = Array.from(this.pendingPaths).sort((a, b) => a.localeCompare(b));
    this.pendingPaths.clear();
    this.syncing = true;
    const startedAt = Date.now();

    try {
      const stats = this.customOnSync
        ? await this.customOnSync(batch)
        : await this.runDefaultIncrementalScan();
      const elapsedMs = Date.now() - startedAt;
      this.syncCount += 1;
      this.lastSyncAt = Date.now();
      this.onSyncComplete?.({ changedPaths: batch, elapsedMs, stats });
    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));
      logger.warn({ err: error, changedPaths: batch }, 'Incremental watch sync failed');
      this.onError?.(error);
    } finally {
      this.syncing = false;
      if (this.running && (this.resyncRequested || this.pendingPaths.size > 0)) {
        this.resyncRequested = false;
        void this.flush();
      }
    }
  }

  private async runDefaultIncrementalScan(): Promise<ScanStats> {
    const { withLock } = await import('../utils/lock.js');
    const { scan } = await import('../scanner/index.js');
    return withLock(
      this.projectId,
      'index',
      async () => scan(this.rootPath, { force: false }),
      10 * 60 * 1000,
    );
  }
}
