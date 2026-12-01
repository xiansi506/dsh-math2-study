import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync, rmdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createStudyStore } from '../study.mjs';

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'math2-obsidian-'));
  const file = join(dir, 'study.sqlite');
  t.after(() => {
    rmSync(file, { force: true });
    rmdirSync(dir);
  });
  return { file, store: createStudyStore(file) };
}

const now = new Date('2026-12-01T04:00:00Z');
const source = { chapter: 'GS01', title: '重要极限', statement: '求 $\\lim_{x\\to0}\\frac{\\sin{x}}{x}$',
  source: '教材', sourceNumber: '例 1', sourceType: 'textbook' };

test('Obsidian 读空库不会创建学习库', t => {
  const { file, store } = fixture(t);
  const snapshot = store.readObsidianSnapshot();
  assert.equal(snapshot.revision, 0);
  assert.deepEqual(snapshot.questions, []);
  assert.deepEqual(snapshot.reviewQueue.tasks, []);
  assert.deepEqual(snapshot.reviewQueue.results, {});
  assert.equal(existsSync(file), false);
});

test('Obsidian 投影保留历史错题和复习链，使用实际作答日期并隐藏答案和内部字段', t => {
  const { store } = fixture(t);
  store.change('profile', 'set_profile', { timeZone: 'America/Los_Angeles', preferences: '不导出的偏好' }, now);
  const attempt = store.change('attempt', 'record_attempt', {
    question: { ...source, pending: true, internalSolution: '不导出的原题答案' },
    sourceKey: '不导出的会话键', answer: '误用了公式', occurredAt: '2026-11-29T02:00:00Z',
    diagnostic: '先核对等价条件', confirmedCause: '未检查等价条件', result: 'wrong', hints: 0,
  }, now);
  const variant = store.change('variant', 'save_question', {
    ...source, statement: '求对应的极限变式', sourceType: 'generated', pending: true, internalSolution: '不导出的变式答案',
  }, now);
  store.change('collection', 'save_question', { ...source, statement: '仅收藏的题目' }, now);
  for (let i = 0; i < 11; i++) {
    store.change(`redo-${i}`, 'record_attempt', {
      questionId: attempt.questionId, sourceKey: `redo-${i}`, answer: `重做 ${i}`, result: 'independent_correct',
      hints: 0, occurredAt: null,
    }, now);
  }
  const { reviewId } = store.change('review', 'schedule_review', {
    questionId: attempt.questionId, assignedQuestionId: variant.questionId, due: '2026-12-01', priority: 'P1', minutes: 12,
  }, now);

  const snapshot = store.readObsidianSnapshot();
  assert.equal(snapshot.revision, store.dashboard(now).revision);
  assert.equal(snapshot.questions.length, 1);
  const [card] = snapshot.questions;
  assert.equal(card.id, attempt.questionId);
  assert.equal(card.statement, source.statement);
  assert.equal(card.sourceNumber, '例 1');
  assert.equal(card.attempts.length, 12);
  assert.deepEqual(card.attempts[0], {
    id: attempt.attemptId, result: 'wrong', date: '2026-11-28', answer: '误用了公式',
    diagnostic: '先核对等价条件', confirmedCause: '未检查等价条件',
  });
  assert.equal(card.attempts[1].date, null);
  assert.deepEqual(card.review, {
    id: reviewId, due: '2026-12-01', status: 'pending', assignedQuestionId: variant.questionId,
    assignedStatement: '求对应的极限变式', title: source.title, minutes: 12, priority: 'P1',
  });
  assert.doesNotMatch(JSON.stringify(snapshot), /不导出|sourceKey|receipt|solution/);

  const corrected = store.change('correction', 'correct_attempt', {
    attemptId: attempt.attemptId, reason: '核对原稿后确认独立正确', result: 'independent_correct',
  }, now);
  assert.equal(store.readObsidianSnapshot().questions[0].attempts[0].result, 'independent_correct');
  assert.equal(store.readObsidianSnapshot().revision, corrected.revision);
  const variantAttempt = store.change('variant-attempt', 'record_attempt', {
    questionId: variant.questionId, sourceKey: 'variant-attempt', answer: '实际完成了变式', result: 'independent_correct', hints: 0,
  }, now);
  store.change('complete', 'complete_review', { reviewId, attemptId: variantAttempt.attemptId }, now);
  assert.equal(store.readObsidianSnapshot().questions[0].review, null);
});

test('较新的未来任务不会掩盖此前需复核的到期任务', t => {
  const { store } = fixture(t);
  const { questionId } = store.change('question', 'save_question', source, now);
  const first = store.change('first', 'schedule_review', {
    questionId, due: '2026-11-30', priority: 'P2', minutes: 5,
  }, now);
  const { attemptId } = store.change('finish-first', 'record_attempt', {
    questionId, sourceKey: 'finish-first', answer: '独立作答', result: 'independent_correct', hints: 0,
  }, now);
  store.change('complete-first', 'complete_review', { reviewId: first.reviewId, attemptId }, now);
  const second = store.change('second', 'schedule_review', {
    questionId, due: '2026-12-03', priority: 'P0', minutes: 5,
  }, now);
  assert.equal(store.readObsidianSnapshot().questions[0].review.id, second.reviewId);
  store.change('reopen-first', 'correct_attempt', {
    attemptId, result: 'unfinished', reason: '独立作答没有完成',
  }, now);
  const { review } = store.readObsidianSnapshot().questions[0];
  assert.equal(review.id, first.reviewId);
  assert.equal(review.status, 'needs_review');
});
