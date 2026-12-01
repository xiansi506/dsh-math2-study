import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply, databasePath, obsidianPath } from '../index.mjs';
import { syncObsidian } from '../obsidian.mjs';
import { createStudyStore } from '../study.mjs';

test('Obsidian 同步写入到期字段，复习完成后更新卡片并保留手写心得', async t => {
  const home = mkdtempSync(join(tmpdir(), 'dsh-math2-obsidian-'));
  const vault = join(home, '测试笔记库 A');
  const config = join(vault, '.obsidian');
  const output = join(vault, 'DSH-数学二');
  const base = join(output, '今日复习.base');
  const queue = join(output, '复习队列.json');
  const card = join(output, 'Q-0001.md');
  const unrelated = join(output, 'Q-0002.md');
  const dispose = [];
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  const database = databasePath();
  t.after(async () => {
    for (const stop of dispose) await stop();
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
    const binding = join(home, 'math2-study', 'obsidian.json');
    const lock = join(home, 'math2-study', 'obsidian-sync.sqlite');
    for (const path of [base, queue, card, unrelated, database, binding, lock]) {
      if (existsSync(path)) unlinkSync(path);
    }
    for (const path of [output, config, vault, join(home, 'math2-study'), home]) {
      if (existsSync(path)) rmdirSync(path);
    }
  });
  mkdirSync(vault);
  mkdirSync(config);

  const routes = new Map();
  apply({ effect(register) { dispose.push(register()); }, connection: { fetch: {
    register(route) { routes.set(route.path, route); return () => {}; },
  } } });
  const route = routes.get(obsidianPath);
  assert.deepEqual(route.methods, ['GET', 'POST', 'DELETE']);
  const getBinding = () => route.fetch(new Request('http://localhost' + obsidianPath));
  assert.deepEqual(await (await getBinding()).json(), { vaultPath: null });
  function sync(vaultPath, type = 'application/json') {
    return route.fetch(new Request('http://localhost' + obsidianPath, {
      method: 'POST', headers: { 'Content-Type': type }, body: JSON.stringify({ vaultPath }),
    }));
  }
  assert.equal((await sync(vault, 'text/plain')).status, 400);
  assert.equal((await sync(12)).status, 400);
  const invalid = await sync(home);
  assert.equal(invalid.status, 400);
  assert.deepEqual(await invalid.json(), { error: 'invalid_vault' });
  assert.equal(existsSync(join(home, 'DSH-数学二')), false);

  const now = new Date('2026-12-01T04:00:00Z');
  const store = createStudyStore(database);
  const { questionId } = store.change('attempt-1', 'record_attempt', {
    question: { chapter: 'GS01', title: '极限题', statement: '求 $\\lim_{x\\to0} \\frac{\\sin x}{x}$',
      pending: true, internalSolution: '不导出本答案' },
    answer: '我代入得到 0', sourceKey: '不导出会话键',
    result: 'wrong', diagnostic: '应先检查未定式', confirmedCause: '直接代入未定式',
  }, now);
  const { reviewId } = store.change('review-1', 'schedule_review', {
    questionId, due: '2026-12-01', minutes: 8, priority: 'P1',
  }, now);
  const success = await sync(vault);
  assert.equal(success.status, 200);
  assert.equal(success.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await success.json(), { synced: 1, skipped: 0 });
  const bindingResponse = await getBinding();
  assert.equal(bindingResponse.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await bindingResponse.json(), { vaultPath: realpathSync(vault) });
  const bases = readFileSync(base, 'utf8');
  assert.match(bases, /file\.inFolder\("DSH-数学二"\)/);
  assert.match(bases, /<= today\(\)/);
  assert.match(bases, /dsh_review_status == "needs_review"/);
  const original = readFileSync(card, 'utf8');
  assert.match(original, /dsh_review_due: 2026-12-01/);
  assert.match(original, /开始复习 R-0001/);
  assert.match(original, /求 \$\\lim_/);
  assert.match(original, /直接代入未定式/);
  assert.doesNotMatch(original, /不导出/);

  const handwritten = '\r\n下次先判未定式，再链接 [[等价无穷小]]。\r\n';
  appendFileSync(card, handwritten);
  appendFileSync(base, '\n# 保留用户对视图的设置\n');
  const { attemptId } = store.change('attempt-2', 'record_attempt', {
    questionId, answer: '用等价无穷小求得 1', sourceKey: 'again', result: 'independent_correct', hints: 0,
  }, now);
  store.change('review-2', 'complete_review', { reviewId, attemptId }, now);
  store.change('attempt-conflict', 'record_attempt', {
    question: { chapter: 'GS01', statement: '另一道题' },
    answer: '待订正', sourceKey: 'other', result: 'wrong',
  }, now);
  writeFileSync(unrelated, '# 仓库里已有的笔记\n', 'utf8');
  assert.deepEqual(await (await sync(vault)).json(), { synced: 1, skipped: 1 });
  const updated = readFileSync(card, 'utf8');
  assert.doesNotMatch(updated, /dsh_review_due|开始复习 R-0001/);
  assert.match(updated, /用等价无穷小求得 1/);
  assert.ok(updated.endsWith('\n\n## 手写心得\n' + handwritten));
  assert.equal(readFileSync(unrelated, 'utf8'), '# 仓库里已有的笔记\n');
  assert.equal(readFileSync(base, 'utf8'), bases + '\n# 保留用户对视图的设置\n');
  assert.deepEqual(await (await sync(vault)).json(), { synced: 1, skipped: 1 });
  assert.equal(readFileSync(card, 'utf8'), updated);

  const [syncedQuestion] = store.readObsidianSnapshot().questions;
  assert.deepEqual(await syncObsidian(vault, {
    ...store.readObsidianSnapshot(),
    questions: [{ ...syncedQuestion, statement: '另一学习库的同号题' }],
  }), { synced: 0, skipped: 1 });
  assert.equal(readFileSync(card, 'utf8'), updated);

  writeFileSync(base, '# 自建同名视图\n', 'utf8');
  const conflict = await sync(vault);
  assert.equal(conflict.status, 409);
  assert.deepEqual(await conflict.json(), { error: 'vault_conflict' });
  assert.equal(readFileSync(base, 'utf8'), '# 自建同名视图\n');

  const disconnect = await route.fetch(new Request('http://localhost' + obsidianPath, {
    method: 'DELETE', headers: { 'Content-Type': 'application/json' }, body: '{}',
  }));
  assert.equal(disconnect.status, 200);
  assert.deepEqual(await disconnect.json(), { vaultPath: null });
  assert.deepEqual(await (await getBinding()).json(), { vaultPath: null });
  assert.equal(readFileSync(card, 'utf8'), updated);
});
