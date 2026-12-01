'use strict';

const { Component, ItemView, MarkdownRenderer, Notice, Plugin } = require('obsidian');

const VIEW_TYPE = 'dsh-math2-review';
const FOLDER = 'DSH-数学二';
const QUEUE_PATH = FOLDER + '/复习队列.json';
const INBOX = FOLDER + '/待批改';
const ANSWER_LIMIT = 8000;
const questionId = /^Q-\d{4,18}$/;
const reviewId = /^R-\d{4,18}$/;
const draftId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const results = {
  wrong: '错误',
  unfinished: '未完成',
  guessed: '蒙对',
  hinted_correct: '提示后正确',
  independent_correct: '独立正确',
  unverified: '未核验',
};

function localDay(now = new Date()) {
  return [now.getFullYear(), String(now.getMonth() + 1).padStart(2, '0'),
    String(now.getDate()).padStart(2, '0')].join('-');
}

function validTask(task) {
  return task && typeof task.id === 'string' && reviewId.test(task.id) &&
    typeof task.questionId === 'string' && questionId.test(task.questionId) &&
    typeof task.assignedQuestionId === 'string' && questionId.test(task.assignedQuestionId) &&
    typeof task.assignment === 'string' && task.assignment.length > 0 &&
    typeof task.title === 'string' && typeof task.statement === 'string' &&
    typeof task.due === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(task.due) &&
    typeof task.priority === 'string' && /^P[0-4]$/.test(task.priority) &&
    (task.status === 'pending' || task.status === 'needs_review') &&
    Number.isSafeInteger(task.minutes) && task.minutes > 0;
}

function parseQueue(raw) {
  const queue = JSON.parse(raw);
  if (queue?.version !== 1 || !Number.isSafeInteger(queue.revision) || queue.revision < 0 ||
      !Array.isArray(queue.tasks) || !queue.tasks.every(validTask) ||
      new Set(queue.tasks.map(task => task.id)).size !== queue.tasks.length) {
    throw new Error('Invalid review queue');
  }
  return queue;
}

function dueTasks(queue, day) {
  return (queue?.tasks ?? []).filter(task => task.due <= day).sort((a, b) =>
    a.due.localeCompare(b.due) || a.priority.localeCompare(b.priority) || a.id.localeCompare(b.id));
}

function sameAssignment(a, b) {
  return a.id === b.id && a.assignedQuestionId === b.assignedQuestionId && a.assignment === b.assignment;
}

async function createInbox(adapter) {
  if (!(await adapter.exists(INBOX))) {
    try {
      await adapter.mkdir(INBOX);
    } catch (error) {
      if (!(await adapter.exists(INBOX))) throw error;
    }
  }
  if ((await adapter.stat(INBOX))?.type !== 'folder') throw new Error('Inbox path is not a folder');
}

async function findPendingDraft(adapter, task, queue, ownId) {
  let found = null;
  const listed = await adapter.list(INBOX).catch(() => null);
  const prefix = INBOX + '/';
  for (const path of listed?.files ?? []) {
    if (!path.startsWith(prefix) || !path.endsWith('.json')) continue;
    const id = path.slice(prefix.length, -5);
    if (!draftId.test(id) || id === ownId || Object.hasOwn(queue?.results ?? {}, id)) continue;
    try {
      const draft = JSON.parse(await adapter.read(path));
      if (draft?.version !== 1 || draft.id !== id || draft.reviewId !== task.id ||
          draft.questionId !== task.assignedQuestionId || draft.assignment !== task.assignment ||
          typeof draft.answer !== 'string' || !draft.answer.trim() || draft.answer.length > ANSWER_LIMIT ||
          (draft.usedHints !== null && typeof draft.usedHints !== 'boolean') ||
          typeof draft.submittedAt !== 'string' || !Number.isFinite(Date.parse(draft.submittedAt))) continue;
      if (!found || draft.submittedAt > found.submittedAt) found = draft;
    } catch {
      // A malformed or temporarily inaccessible local draft does not prevent checking the others.
    }
  }
  return found;
}

async function publishDraft(adapter, draft) {
  await createInbox(adapter);
  const path = INBOX + '/' + draft.id + '.json';
  const data = JSON.stringify(draft) + '\n';
  const alreadySaved = async () => {
    if (!(await adapter.exists(path))) return false;
    if (await adapter.read(path) !== data) throw new Error('A different draft uses this ID');
    return true;
  };
  if (await alreadySaved()) return;
  const tmp = INBOX + '/' + draft.id + '-' + crypto.randomUUID() + '.tmp';
  try {
    await adapter.write(tmp, data);
    if (!(await alreadySaved())) await adapter.rename(tmp, path);
  } catch (error) {
    if (!(await alreadySaved())) throw error;
  } finally {
    if (await adapter.exists(tmp)) await adapter.remove(tmp);
  }
}

class ReviewView extends ItemView {
  constructor(leaf, drafts) {
    super(leaf);
    this.drafts = drafts;
    this.queue = null;
    this.selected = null;
    this.draft = null;
    this.fileVersion = null;
    this.loadCount = 0;
    this.busy = false;
  }

  getViewType() { return VIEW_TYPE; }
  getDisplayText() { return '数学二复习'; }
  getIcon() { return 'list-checks'; }

  async onOpen() {
    const root = this.contentEl;
    root.empty();
    root.addClass('dsh-math2-review');
    root.createEl('h2', { text: '数学二复习' });
    const controls = root.createDiv({ cls: 'dsh-math2-actions' });
    this.summary = controls.createEl('span', { text: '正在读取复习队列', attr: { role: 'status' } });
    controls.createEl('button', { text: '刷新', attr: { type: 'button' } })
      .addEventListener('click', () => void this.refresh(true));
    this.list = root.createDiv({ cls: 'dsh-math2-task-list' });
    this.editor = root.createDiv();
    this.receipts = root.createDiv({ cls: 'dsh-math2-receipts' });
    this.scope = this.addChild(new Component());
    for (const event of ['create', 'modify', 'delete', 'rename']) {
      this.scope.registerEvent(this.app.vault.on(event, (file, oldPath) => {
        if (file.path === QUEUE_PATH || oldPath === QUEUE_PATH) void this.refresh(true);
      }));
    }
    // JSON may be omitted from the Vault file index. Polling the adapter only checks this file.
    this.scope.registerInterval(window.setInterval(() => void this.refresh(false), 4000));
    await this.refresh(true);
  }

  async onClose() {
    this.loadCount += 1;
    this.applying = false;
    if (this.statementScope) this.removeChild(this.statementScope);
    this.statementScope = null;
    if (this.scope) this.removeChild(this.scope);
    this.scope = null;
    this.selected = null;
    this.draft = null;
    this.contentEl.empty();
  }

  async refresh(force) {
    if (!this.scope || (this.applying && !force)) return;
    const run = ++this.loadCount;
    const adapter = this.app.vault.adapter;
    this.applying = true;
    try {
      const stat = await adapter.stat(QUEUE_PATH);
      const version = stat ? stat.mtime + ':' + stat.size : 'missing';
      const day = localDay();
      if (run !== this.loadCount ||
          (!force && version === this.fileVersion && day === this.day)) return;
      const next = stat ? parseQueue(await adapter.read(QUEUE_PATH)) : null;
      if (run !== this.loadCount) return;
      this.queue = next;
      this.day = day;
      this.fileVersion = version;
      const due = dueTasks(next, day);
      this.summary.setText(next ? '待复习 ' + due.length + ' 道' : '请先在 DSH 同步到此笔记库');
      this.renderTasks(due);
      this.renderReceipts();
      this.updateSubmit();
    } catch {
      if (run !== this.loadCount) return;
      this.queue = null;
      this.fileVersion = null;
      this.summary.setText('无法读取复习队列，请在 DSH 重新同步后刷新');
      this.renderTasks([]);
      this.updateSubmit();
    } finally {
      if (run === this.loadCount) this.applying = false;
    }
  }

  renderTasks(tasks) {
    this.list.empty();
    if (!this.queue) return;
    if (!tasks.length) {
      this.list.createEl('p', { text: '今天没有到期复习', cls: 'dsh-math2-meta' });
      return;
    }
    for (const task of tasks) {
      const selected = this.selected && sameAssignment(this.selected, task);
      const button = this.list.createEl('button', {
        cls: 'dsh-math2-task',
        attr: { type: 'button', 'aria-pressed': String(Boolean(selected)) },
      });
      button.createEl('strong', { text: task.title || task.id });
      const date = task.due < this.day ? '逾期 ' + task.due : '今天到期';
      const variant = task.questionId === task.assignedQuestionId ? '原题' : '变式';
      button.createEl('small', { text: [date, variant, task.priority, task.minutes + ' 分钟'].join(' · ') });
      button.addEventListener('click', () => this.select(task));
    }
  }

  select(task) {
    if (this.busy || (this.selected && sameAssignment(this.selected, task))) return;
    const key = this.draftKey(task);
    this.draft = this.drafts.get(key) ?? { answer: '', usedHints: null };
    this.drafts.set(key, this.draft);
    this.selected = task;
    this.renderTasks(dueTasks(this.queue, this.day));
    this.renderEditor();
    if (!this.draft.saved && !this.draft.pending) void this.restorePending(task, this.draft);
  }

  draftKey(task) { return task.id + '/' + task.assignment; }

  renderEditor() {
    if (this.statementScope) this.removeChild(this.statementScope);
    this.statementScope = this.addChild(new Component());
    const task = this.selected;
    const root = this.editor;
    root.empty();
    root.createEl('h3', { text: task.title || task.id });
    const metadata = root.createDiv({ cls: 'dsh-math2-actions' });
    metadata.createEl('span', { text: task.id + ' · ' + task.assignedQuestionId, cls: 'dsh-math2-meta' });
    metadata.createEl('button', { text: '打开错题卡', attr: { type: 'button' } })
      .addEventListener('click', () => void this.openCard(task.questionId));
    const statement = root.createDiv({ cls: 'dsh-math2-statement' });
    const sourcePath = FOLDER + '/' + task.questionId + '.md';
    void MarkdownRenderer.render(this.app, task.statement, statement, sourcePath, this.statementScope)
      .catch(() => statement.setText(task.statement));

    const answer = root.createEl('label', { text: '解题过程或卡住的步骤', cls: 'dsh-math2-answer' });
    this.textarea = answer.createEl('textarea', { attr: { rows: '6', maxlength: String(ANSWER_LIMIT) } });
    this.textarea.value = this.draft.answer;
    this.textarea.addEventListener('input', () => {
      this.draft.answer = this.textarea.value;
      this.updateSubmit();
    });
    const hints = root.createEl('label', { text: '提示使用 ', cls: 'dsh-math2-hints' });
    this.hints = hints.createEl('select', { attr: { 'aria-label': '提示使用' } });
    for (const [value, text] of [['unknown', '未确认'], ['no', '未使用提示'], ['yes', '使用过提示']]) {
      this.hints.createEl('option', { text, attr: { value } });
    }
    this.hints.value = this.draft.usedHints === null ? 'unknown' : this.draft.usedHints ? 'yes' : 'no';
    this.hints.addEventListener('change', () => {
      this.draft.usedHints = this.hints.value === 'unknown' ? null : this.hints.value === 'yes';
    });
    this.submit = root.createEl('button', { text: '送到 DSH 批改', cls: 'mod-cta', attr: { type: 'button' } });
    this.submit.addEventListener('click', () => void this.queueAnswer());
    this.continueButton = root.createEl('button', { text: '继续作答', attr: { type: 'button' } });
    this.continueButton.addEventListener('click', () => this.continueAfterGrade());
    this.feedback = root.createEl('p', { cls: 'dsh-math2-meta', attr: { role: 'status' } });
    this.handoff = root.createDiv({ cls: 'dsh-math2-handoff' });
    if (this.draft.saved) this.showHandoff(this.draft.id);
    else if (this.draft.pending) this.showHandoff(this.draft.pending.id, true);
    this.updateSubmit();
  }

  updateSubmit() {
    if (!this.selected) return;
    const current = dueTasks(this.queue, localDay()).some(task => sameAssignment(task, this.selected));
    const queued = Boolean(this.draft.saved);
    const receipt = queued ? this.queue?.results?.[this.draft.id] : null;
    const graded = receipt?.reviewId === this.selected.id;
    if (this.draft.pending && this.queue?.results?.[this.draft.pending.id]) {
      delete this.draft.pending;
      this.feedback.setText('旧作答已批改，当前编辑仍可提交');
    }
    this.textarea.disabled = this.busy;
    this.textarea.readOnly = queued;
    this.hints.disabled = this.busy || queued;
    this.submit.disabled = !current || this.busy || queued || Boolean(this.draft.pending) ||
      Boolean(this.draft.checking) || !this.draft.answer.trim();
    this.continueButton.hidden = !current || !graded || this.busy;
    this.handoff.hidden = graded || (!queued && !this.draft.pending);
    if (graded) {
      const result = Object.hasOwn(results, receipt.result) ? results[receipt.result] : '请查看回执';
      this.feedback.setText('DSH 已批改 · ' + result);
    }
    if (!queued && !this.draft.pending && !current && !this.busy) {
      this.feedback.setText('任务已调整或暂时无法核对，当前作答仍留在这里');
    }
    if (current && !this.busy && this.feedback.textContent === '任务已调整或暂时无法核对，当前作答仍留在这里') {
      this.feedback.setText('');
    }
  }

  async restorePending(task, draft) {
    if (draft.checking || this.busy) return;
    draft.checking = true;
    this.updateSubmit();
    try {
      const found = await findPendingDraft(this.app.vault.adapter, task, this.queue, draft.id);
      if (this.draft !== draft || !found || this.queue?.results?.[found.id]) return;
      if (!draft.answer && draft.usedHints === null) {
        Object.assign(draft, { answer: found.answer, usedHints: found.usedHints, id: found.id,
          submittedAt: found.submittedAt, saved: true });
        this.renderEditor();
      } else {
        draft.pending = found;
        this.showHandoff(found.id, true);
      }
    } finally {
      draft.checking = false;
      if (this.draft === draft) this.updateSubmit();
    }
  }

  continueAfterGrade() {
    if (!this.selected || this.continueButton.hidden) return;
    const { answer, usedHints } = this.draft;
    this.draft = { answer, usedHints };
    this.drafts.set(this.draftKey(this.selected), this.draft);
    this.renderEditor();
    this.textarea.focus();
  }

  async queueAnswer() {
    const task = this.selected;
    const draft = this.draft;
    if (!task || !draft || this.busy || draft.saved || draft.pending || draft.checking || !draft.answer.trim()) return;
    const adapter = this.app.vault.adapter;
    this.busy = true;
    this.feedback.setText('正在保存作答');
    this.updateSubmit();
    try {
      const queue = parseQueue(await adapter.read(QUEUE_PATH));
      if (!dueTasks(queue, localDay()).some(current => sameAssignment(current, task))) {
        throw new Error('assignment_changed');
      }
      const pending = await findPendingDraft(adapter, task, queue, draft.id);
      if (pending) {
        draft.pending = pending;
        if (this.draft === draft) this.showHandoff(pending.id, true);
        return;
      }
      draft.id ??= crypto.randomUUID();
      draft.submittedAt ??= new Date().toISOString();
      await publishDraft(adapter, {
        version: 1, id: draft.id, reviewId: task.id, questionId: task.assignedQuestionId,
        assignment: task.assignment, answer: draft.answer.trim(), usedHints: draft.usedHints,
        submittedAt: draft.submittedAt,
      });
      draft.saved = true;
      if (this.draft === draft) this.showHandoff(draft.id);
    } catch (error) {
      if (this.draft === draft) this.feedback.setText(error.message === 'assignment_changed'
        ? '任务已调整，当前作答已保留。请刷新并核对新任务。'
        : '无法确认作答保存成功。请确认 DSH 已同步到当前笔记库并重试。');
    } finally {
      this.busy = false;
      this.updateSubmit();
    }
  }

  showHandoff(id, previous = false) {
    const command = '批改 Obsidian 作答 ' + id;
    this.feedback.setText(previous ? '已经有一份作答待批改，当前编辑仍保留' : '作答已保存，等待 DSH 批改');
    this.handoff.empty();
    this.handoff.createEl('p', { text: '到 DSH「学习看板 → Obsidian 待批改」，选择这份作答，再点「交给 DSH 批改」。' });
    this.handoff.createEl('p', { text: '也可以把下方指令发到 DSH 的「考研数学二」会话。' });
    const input = this.handoff.createEl('input', { attr: { readonly: '', 'aria-label': '批改交接指令' } });
    input.value = command;
    const actions = this.handoff.createDiv({ cls: 'dsh-math2-actions' });
    actions.createEl('button', { text: '复制指令', attr: { type: 'button' } })
      .addEventListener('click', async () => {
        try {
          await navigator.clipboard.writeText(command);
          new Notice('已复制批改指令');
        } catch {
          input.focus();
          input.select();
          new Notice('请手动复制选中的指令');
        }
      });
  }

  renderReceipts() {
    this.receipts.empty();
    const records = Object.entries(this.queue?.results ?? {}).filter(([id, result]) =>
      draftId.test(id) && typeof result?.reviewId === 'string' && reviewId.test(result.reviewId) &&
      typeof result?.attemptId === 'string' && /^A-\d{4,18}$/.test(result.attemptId));
    if (!records.length) return;
    this.receipts.createEl('h3', { text: '最近批改' });
    for (const [, result] of records.slice(-5).reverse()) {
      const note = this.receipts.createEl('details');
      note.createEl('summary', { text: result.reviewId + ' · ' + (Object.hasOwn(results, result.result) ? results[result.result] : '已批改') });
      if (typeof result.diagnostic === 'string' && result.diagnostic) note.createEl('p', { text: result.diagnostic });
      if (typeof result.confirmedCause === 'string' && result.confirmedCause) {
        note.createEl('p', { text: '已确认错因 · ' + result.confirmedCause });
      }
      if (typeof result.nextDue === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(result.nextDue)) {
        note.createEl('p', { text: '下次复习 · ' + result.nextDue });
      }
    }
  }

  async openCard(id) {
    const path = FOLDER + '/' + id + '.md';
    const note = this.app.vault.getFileByPath(path);
    if (note) await this.app.workspace.getLeaf(false).openFile(note);
    else new Notice('找不到错题卡，请从 DSH 重新同步');
  }
}

module.exports = class Math2Companion extends Plugin {
  onload() {
    const drafts = new Map();
    this.registerView(VIEW_TYPE, leaf => new ReviewView(leaf, drafts));
    const open = () => {
      void this.app.workspace.ensureSideLeaf(VIEW_TYPE, 'right', { active: true })
        .catch(() => new Notice('无法打开数学二复习侧栏'));
    };
    this.addRibbonIcon('list-checks', '打开数学二复习', open);
    this.addCommand({ id: 'open-review', name: '打开数学二复习', callback: open });
  }
};
