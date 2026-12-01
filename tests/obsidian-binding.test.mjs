import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { createObsidianSync, readObsidianVault } from '../obsidian-binding.mjs';
import { createStudyStore } from '../study.mjs';

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsh-math2-binding-'));
  const databasePath = join(root, 'dsh', 'math2-study', 'study.sqlite');
  const vaultPath = join(root, 'test vault');
  mkdirSync(join(vaultPath, '.obsidian'), { recursive: true });
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return { databasePath, vaultPath, root, store: createStudyStore(databasePath) };
}

function record(store, number) {
  store.change('attempt-' + number, 'record_attempt', {
    question: { chapter: 'GS01', statement: '极限测试题 ' + number },
    sourceKey: 'attempt-' + number, answer: '测试作答 ' + number, result: 'wrong',
  });
}

async function eventually(verify) {
  let lastError;
  for (let retry = 0; retry < 60; retry += 1) {
    try {
      verify();
      return;
    } catch (error) {
      lastError = error;
      await wait(25);
    }
  }
  throw lastError;
}

test('Obsidian 自动同步在启动时追上历史变更并继续处理其他写入者的提交', async t => {
  const { databasePath, vaultPath, store } = fixture(t);
  const folder = join(vaultPath, 'DSH-数学二');
  assert.equal(readObsidianVault(databasePath), null);
  assert.deepEqual(await createObsidianSync({ databasePath, store }).bind(vaultPath), { synced: 0, skipped: 0 });
  assert.equal(readObsidianVault(databasePath), realpathSync(vaultPath));
  assert.equal(existsSync(databasePath), false);

  const writer = createStudyStore(databasePath);
  record(writer, 1);
  const stop = createObsidianSync({ databasePath, store, interval: 25 }).start();
  try {
    await eventually(() => assert.match(readFileSync(join(folder, 'Q-0001.md'), 'utf8'), /测试作答 1/));
    record(writer, 2);
    await eventually(() => assert.match(readFileSync(join(folder, 'Q-0002.md'), 'utf8'), /测试作答 2/));
  } finally {
    await stop();
  }
  record(writer, 3);
  await wait(100);
  assert.equal(existsSync(join(folder, 'Q-0003.md')), false);
});

test('绑定尝试在其他进程持锁时等待下一次操作，失败切换保留现有笔记库', async t => {
  const { databasePath, vaultPath, root, store } = fixture(t);
  const sync = createObsidianSync({ databasePath, store });
  await sync.bind(vaultPath);
  const lock = new DatabaseSync(join(dirname(databasePath), 'obsidian-sync.sqlite'));
  try {
    lock.exec('BEGIN IMMEDIATE');
    await assert.rejects(sync.bind(vaultPath), { code: 'sync_busy' });
  } finally {
    lock.close();
  }
  await assert.rejects(sync.bind(root), { code: 'invalid_vault' });
  assert.equal(readObsidianVault(databasePath), realpathSync(vaultPath));
  assert.deepEqual(await sync.bind(vaultPath), { synced: 0, skipped: 0 });
});
