import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { FileWatcher, shouldTriggerWatchSync } from '../../src/watcher/index.js';

test('FileWatcher: shouldTriggerWatchSync 过滤忽略目录并放行索引源码', () => {
  assert.equal(shouldTriggerWatchSync('src/search/SearchService.ts'), true);
  assert.equal(shouldTriggerWatchSync('.git/HEAD'), false);
  assert.equal(shouldTriggerWatchSync('node_modules/pkg/index.js'), false);
  assert.equal(shouldTriggerWatchSync('.ace/terms.json'), false);
  assert.equal(shouldTriggerWatchSync('dist/index.js'), false);
});

test('FileWatcher: 防抖合并多次快速变更并在同步期间排队后续变更', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ace-watcher-test-'));
  const batches: string[][] = [];

  try {
    const watcher = new FileWatcher(dir, {
      debounceMs: 60,
      onSync: async (changedPaths) => {
        batches.push(changedPaths);
        return undefined;
      },
    });

    watcher.start();
    assert.equal(watcher.getStats().running, true);

    watcher.enqueuePath('src/b.ts');
    watcher.enqueuePath('src/a.ts');
    watcher.enqueuePath('.git/index');
    watcher.enqueuePath('src/a.ts');

    await new Promise((resolve) => setTimeout(resolve, 140));

    assert.equal(batches.length, 1);
    assert.deepEqual(batches[0], ['src/a.ts', 'src/b.ts']);
    assert.equal(watcher.getStats().syncCount, 1);

    watcher.stop();
    assert.equal(watcher.getStats().running, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
