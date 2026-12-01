import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { apply as applyHost, databasePath, obsidianPath } from '../index.mjs';
import { listObsidianDraftIds } from '../obsidian-inbox.mjs';
import { syncObsidian } from '../obsidian.mjs';
import { createStudyStore } from '../study.mjs';
import { apply as applyTools } from '../tools.mjs';

test('Obsidian 作答只能批改当前题，事务去重并把结果和下次日期同步回原题卡', async t => {
  const temporary = await mkdtemp(join(tmpdir(), 'dsh-obsidian-roundtrip-'));
  const previousHome = process.env.DSH_HOME;
  const cleanup = [];
  process.env.DSH_HOME = join(temporary, 'dsh');
  // This unique directory only contains this test's fixtures.
  t.after(async () => {
    for (const dispose of cleanup) await dispose();
    if (previousHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = previousHome;
    await rm(temporary, { recursive: true });
  });
  const vault = join(temporary, '测试库');
  await mkdir(join(vault, '.obsidian'), { recursive: true });
  const routes = new Map();
  applyHost({ effect(fn) { const dispose = fn(); if (typeof dispose === 'function') cleanup.push(dispose); },
    connection: { fetch: { register(route) { routes.set(route.path, route); } } },
  });
  const bind = () => routes.get(obsidianPath).fetch(new Request('http://localhost' + obsidianPath, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ vaultPath: vault }),
  }));

  const store = createStudyStore(databasePath());
  const now = new Date(Date.now() - 3000);
  const today = store.dashboard(now).today;
  const { questionId } = store.change('original', 'save_question', {
    chapter: 'GS01', statement: '复习原题',
  }, now);
  const variant = store.change('variant', 'save_question', {
    chapter: 'GS01', statement: '复习变式', pending: true, internalSolution: '仅用于数学核验的答案',
  }, now);
  const { reviewId } = store.change('review', 'schedule_review', {
    questionId, assignedQuestionId: variant.questionId, due: today, minutes: 5,
  }, now);
  const result = await bind();
  assert.equal(result.status, 200);
  const folder = join(vault, 'DSH-数学二');
  const queuePath = join(folder, '复习队列.json');
  const queue = async () => JSON.parse(await readFile(queuePath, 'utf8'));
  const [task] = (await queue()).tasks;
  assert.equal(task.questionId, questionId);
  assert.equal(task.assignedQuestionId, variant.questionId);
  assert.equal(task.statement, '复习变式');
  assert.doesNotMatch(await readFile(queuePath, 'utf8'), /仅用于数学核验的答案/);

  const inbox = join(folder, '待批改');
  assert.deepEqual(await listObsidianDraftIds(vault), []);
  await mkdir(inbox);
  const draftId = randomUUID();
  const file = join(inbox, draftId + '.json');
  const draft = {
    version: 1, id: draftId, reviewId, questionId: variant.questionId, assignment: task.assignment, usedHints: false,
    submittedAt: new Date().toISOString(), answer: '用户写在 Obsidian 的解题过程',
  };
  const save = value => writeFile(file, JSON.stringify(value), 'utf8');
  await save({ ...draft, assignment: '0'.repeat(64) });
  assert.deepEqual(await listObsidianDraftIds(vault), [draftId]);
  const tools = new Map();
  applyTools({ tools: { register(tool) { tools.set(tool.name, tool); } } });
  const read = () => tools.get('math2_read').execute({ obsidianDraftId: draftId });
  const write = data => tools.get('math2_write').execute({ action: 'record_obsidian_review', data }, {});
  await assert.rejects(read, /任务已完成或已换题/);
  await save(draft);
  const verified = await read();
  assert.equal(verified.answer, draft.answer);
  assert.equal(verified.knownSolution, '仅用于数学核验的答案');
  await save({ ...draft, answer: '读取之后改过的作答' });
  const grade = {
    draftId, token: verified.token, result: 'wrong', diagnostic: '首错在第二行',
    confirmedCause: '把必要条件当成充分条件', next: { due: '2099-01-01', minutes: 7, priority: 'P1' },
  };
  await assert.rejects(() => write(grade), /内容已变化/);
  assert.equal(store.dashboard().counts.attempts, 0);
  await save(draft);
  await assert.rejects(() => write({ ...grade, next: { due: 'not-a-date', minutes: 7 } }), /复习日期/);
  assert.equal(store.dashboard().counts.attempts, 0);
  assert.equal(store.read({ id: reviewId }).review.status, 'pending');
  const receipt = await write(grade);
  assert.equal(receipt.reviewId, reviewId);
  assert.equal(receipt.reviewCompleted, true);
  assert.equal(receipt.nextDue, '2099-01-01');
  assert.deepEqual(await write(grade), receipt);
  assert.equal((await read()).alreadyGraded, true);
  assert.equal(store.dashboard().counts.attempts, 1);
  await syncObsidian(vault, store.readObsidianSnapshot());
  const refreshed = await queue();
  assert.deepEqual(refreshed.tasks.map(row => row.id), [receipt.nextReviewId]);
  assert.equal(refreshed.results[draftId].result, 'wrong');
  assert.equal(refreshed.results[draftId].reviewCompleted, true);
  assert.equal(refreshed.results[draftId].nextDue, '2099-01-01');
  const originalCard = await readFile(join(folder, questionId + '.md'), 'utf8');
  assert.match(originalCard, /首错在第二行/);
  assert.match(originalCard, /变式 Q-0002/);
  assert.match(originalCard, /2099-01-01/);
  assert.doesNotMatch(originalCard, /仅用于数学核验的答案/);
});
