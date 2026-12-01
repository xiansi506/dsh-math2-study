'use strict';

const assert = require('node:assert/strict');
const { webcrypto } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = fs.readFileSync(path.join(__dirname, 'main.js'), 'utf8');
const exportsHolder = { exports: null };
const context = {
  module: exportsHolder,
  require: () => ({ ItemView: class {}, Plugin: class {} }),
  crypto: webcrypto,
};
vm.runInNewContext(source + '\nmodule.exports = { ReviewView, parseQueue, dueTasks };', context);
const { ReviewView, parseQueue, dueTasks } = exportsHolder.exports;
const queuePath = 'DSH-数学二/复习队列.json';
const inbox = 'DSH-数学二/待批改';
const today = '2026-12-01';
const problem = {
  id: 'R-0001', questionId: 'Q-0001', assignedQuestionId: 'Q-0002',
  assignment: 'assignment-1', title: '等价无穷小', statement: '计算极限',
  due: '2020-01-01', priority: 'P1', status: 'pending', minutes: 8,
};
const queue = (...tasks) => JSON.stringify({ version: 1, revision: 5, tasks });

function fixture(tasks) {
  const files = new Map([[queuePath, queue(...tasks)]]);
  const folders = new Set();
  const adapter = {
    async exists(p) { return files.has(p) || folders.has(p); },
    async mkdir(p) { folders.add(p); },
    async stat(p) { return folders.has(p) ? { type: 'folder' } : null; },
    async list(p) { return { files: [...files.keys()].filter(file => file.startsWith(p + '/')), folders: [] }; },
    async read(p) {
      if (!files.has(p)) throw new Error('Missing');
      return files.get(p);
    },
    async write(p, data) { files.set(p, data); },
    async rename(from, to) { files.set(to, await this.read(from)); files.delete(from); },
    async remove(p) { files.delete(p); },
  };
  const view = new ReviewView(null, new Map());
  view.app = { vault: { adapter } };
  view.selected = problem;
  view.draft = { answer: '  我的作答  ', usedHints: false };
  view.feedback = { setText(text) { this.text = text; } };
  view.showHandoff = (id, previous) => { view.feedback.setText(previous ? 'pending ' + id : 'queued'); };
  view.renderEditor = () => {};
  view.updateSubmit = () => {};
  return { adapter, files, view };
}

test('orders overdue and due assignments without including future tasks', () => {
  const due = { ...problem, id: 'R-0002', due: today, priority: 'P0' };
  const future = { ...problem, id: 'R-0003', due: '2026-12-02' };
  const picked = dueTasks(parseQueue(queue(due, future, problem)), today);
  assert.equal(Array.from(picked, task => task.id).join(','), 'R-0001,R-0002');
  assert.throws(() => parseQueue(queue(problem, problem)), /Invalid review queue/);
});

test('rejects a stale assignment and leaves the answer editable', async () => {
  const { files, view } = fixture([{ ...problem, assignment: 'assignment-2' }]);
  await view.queueAnswer();
  assert.match(view.feedback.text, /当前作答已保留/);
  assert.equal(view.draft.answer, '  我的作答  ');
  assert.equal(files.size, 1);
});

test('stages the draft before publishing and retries with the same ID', async () => {
  const { adapter, files, view } = fixture([problem]);
  const originalRename = adapter.rename.bind(adapter);
  adapter.rename = async () => { throw new Error('Simulated locked file'); };
  await view.queueAnswer();
  assert.match(view.feedback.text, /无法确认作答保存成功/);
  assert.equal(files.size, 1);
  const id = view.draft.id;
  adapter.rename = originalRename;

  await Promise.all([view.queueAnswer(), view.queueAnswer()]);
  assert.equal(view.feedback.text, 'queued');
  assert.equal(view.draft.saved, true);
  assert.equal(view.draft.id, id);
  assert.equal(files.size, 2);
  assert.deepEqual(JSON.parse(files.get(inbox + '/' + id + '.json')), {
    version: 1, id, reviewId: 'R-0001', questionId: 'Q-0002', assignment: 'assignment-1',
    answer: '我的作答', usedHints: false, submittedAt: view.draft.submittedAt,
  });
});

function savePending(files, changes = {}) {
  const draft = {
    version: 1, id: webcrypto.randomUUID(), reviewId: problem.id, questionId: problem.assignedQuestionId,
    assignment: problem.assignment, answer: '上次已保存的作答', usedHints: true,
    submittedAt: '2026-12-01T13:00:00.000Z', ...changes,
  };
  files.set(inbox + '/' + draft.id + '.json', JSON.stringify(draft));
  return draft.id;
}

test('restores the ungraded draft for the same assignment after reopening', async () => {
  const { files, view } = fixture([problem]);
  const saved = savePending(files);
  const completed = savePending(files, { submittedAt: '2026-12-01T14:00:00.000Z' });
  savePending(files, { assignment: 'earlier-assignment', submittedAt: '2026-12-01T15:00:00.000Z' });
  view.draft = { answer: '', usedHints: null };
  view.queue = { results: { [completed]: { reviewId: problem.id } } };
  await view.restorePending(problem, view.draft);
  assert.equal(view.draft.id, saved);
  assert.equal(view.draft.answer, '上次已保存的作答');
  assert.equal(view.draft.usedHints, true);
  assert.equal(view.draft.saved, true);
});

test('keeps unsent text and avoids enqueuing over a saved pending draft', async () => {
  const { files, view } = fixture([problem]);
  const existing = savePending(files);
  await view.queueAnswer();
  assert.equal(view.draft.answer, '  我的作答  ');
  assert.equal(view.draft.pending.id, existing);
  assert.equal(view.feedback.text, 'pending ' + existing);
  assert.equal(files.size, 2);
});
