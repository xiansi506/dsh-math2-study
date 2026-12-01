import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { isAbsolute, join, parse } from 'node:path';

const folder = 'DSH-数学二';
const cardEnd = '<!-- dsh-math2-study:end -->';
const notes = '\n\n## 手写心得\n';
const baseMarker = '# dsh-math2-study:base:v1';
const baseEnd = '# dsh-math2-study:base:end';
const reviewBase = [
  baseMarker,
  'filters:',
  '  and:',
  '    - file.inFolder("DSH-数学二")',
  '    - note.dsh_math2_id',
  '    - or:',
  '        - note.dsh_review_status == "pending"',
  '        - note.dsh_review_status == "needs_review"',
  '    - if(note.dsh_review_due.isType("date"), note.dsh_review_due <= today(), date(note.dsh_review_due) <= today())',
  'properties:',
  '  file.name:',
  '    displayName: 题号',
  '  note.dsh_math2_title:',
  '    displayName: 题目',
  '  note.dsh_review_due:',
  '    displayName: 到期日',
  '  note.dsh_review_priority:',
  '    displayName: 优先级',
  '  note.dsh_review_id:',
  '    displayName: 复习编号',
  'views:',
  '  - type: table',
  '    name: 今日复习',
  '    order:',
  '      - file.name',
  '      - note.dsh_math2_title',
  '      - note.dsh_review_due',
  '      - note.dsh_review_priority',
  '      - note.dsh_review_id',
  '    sort:',
  '      - property: note.dsh_review_due',
  '        direction: ASC',
  baseEnd,
  '',
].join('\n');
const resultLabels = {
  wrong: '错误', unfinished: '未完成', guessed: '蒙对', hinted_correct: '提示后正确',
  independent_correct: '独立正确', unverified: '未核验',
};

export class ObsidianSyncError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

async function statIfPresent(path) {
  try {
    return await lstat(path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

export async function resolveObsidianDirectory(vaultPath, { create = false } = {}) {
  let root;
  try {
    if (!isAbsolute(vaultPath)) throw new Error('Expected an absolute path');
    root = await realpath(vaultPath);
    if (root === parse(root).root || !(await lstat(join(root, '.obsidian'))).isDirectory()) {
      throw new Error('Expected a vault with a .obsidian directory');
    }
  } catch {
    throw new ObsidianSyncError('invalid_vault');
  }
  const dir = join(root, folder);
  if (create) {
    try {
      await mkdir(dir);
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
  if (!(await statIfPresent(dir))?.isDirectory()) throw new ObsidianSyncError('vault_conflict');
  return dir;
}

function text(value) {
  return value.replaceAll('<!-- dsh-math2-study:', '&lt;!-- dsh-math2-study:');
}

function cardMarker({ id, chapter, statement, createdAt }) {
  const identity = createHash('sha256').update(JSON.stringify([chapter, statement, createdAt])).digest('hex');
  return '<!-- dsh-math2-study:card:v1:' + id + ':' + identity + ' -->';
}

function cardContent(question, marker) {
  const { id, title, chapter, statement, source, sourceNumber, attempts, review } = question;
  const lines = [
    '---',
    'dsh_math2_id: ' + JSON.stringify(id),
    'dsh_math2_title: ' + JSON.stringify(title ?? id),
    'dsh_math2_chapter: ' + JSON.stringify(chapter),
  ];
  if (review) lines.push(
    'dsh_review_id: ' + JSON.stringify(review.id),
    'dsh_review_due: ' + review.due,
    'dsh_review_priority: ' + JSON.stringify(review.priority),
    'dsh_review_status: ' + JSON.stringify(review.status),
  );
  lines.push('---', marker, '', '# ' + text((title ?? id).replace(/[\r\n]+/g, ' ')), '',
    '## 题面', '', text(statement));
  if (source || sourceNumber) lines.push('', '来源 · ' + text([source, sourceNumber].filter(Boolean).join(' · ')));
  if (review) {
    lines.push('', '## 下次复习', '',
      [review.due, review.priority, review.minutes + ' 分钟', review.status === 'needs_review' ? '待重新核验' : '待复习'].join(' · '),
      '', 'DSH 指令 · 开始复习 ' + review.id);
    if (review.assignedQuestionId !== id && review.assignedStatement) {
      lines.push('', '### 同类变式', '', text(review.assignedStatement));
    }
  }
  if (attempts.length) lines.push('', '## 作答历史');
  for (const attempt of attempts) {
    const summary = [attempt.id, attempt.date ?? '日期未知', resultLabels[attempt.result] ?? '未核验'];
    if (attempt.variantQuestionId) summary.push('变式 ' + attempt.variantQuestionId);
    lines.push('', '### ' + summary.join(' · '));
    if (attempt.answer) lines.push('', text(attempt.answer));
    if (attempt.diagnostic) lines.push('', '诊断 · ' + text(attempt.diagnostic));
    if (attempt.confirmedCause) lines.push('', '已确认错因 · ' + text(attempt.confirmedCause));
  }
  return lines.concat('', cardEnd).join('\n');
}

function manualContent(current, marker) {
  const frontMatter = /^---\r?\n[\s\S]*?\r?\n---\r?\n/.exec(current);
  if (!frontMatter) return null;
  const start = frontMatter[0].length;
  if (!current.startsWith(marker + '\n', start) && !current.startsWith(marker + '\r\n', start)) return null;
  const end = current.indexOf('\n' + cardEnd, start + marker.length);
  if (end === -1) return null;
  const tail = current.slice(end + 1 + cardEnd.length);
  return tail === '' || tail.startsWith('\n') || tail.startsWith('\r\n') ? tail : null;
}

async function syncCard(dir, question) {
  if (!/^Q-\d{4,18}$/.test(question.id)) throw new Error('Invalid question ID');
  const path = join(dir, question.id + '.md');
  const marker = cardMarker(question);
  const content = cardContent(question, marker);
  const found = await statIfPresent(path);
  if (!found) return publishFile(dir, path, content + notes);
  if (!found.isFile()) return false;
  const previous = await readFile(path, 'utf8');
  const tail = manualContent(previous, marker);
  if (tail === null) return false;
  if (content + tail === previous) return true;

  return publishFile(dir, path, content + tail, previous);
}

async function publishFile(dir, path, content, previous) {
  const temporary = join(dir, '.' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, content, { flag: 'wx' });
    if (previous === undefined) {
      try {
        await copyFile(temporary, path, constants.COPYFILE_EXCL);
      } catch (error) {
        if (error.code === 'EEXIST') return false;
        throw error;
      }
    } else {
      if (!(await statIfPresent(path))?.isFile() || await readFile(path, 'utf8') !== previous) return false;
      await rename(temporary, path);
    }
    return true;
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function syncReviewQueue(dir, queue) {
  const path = join(dir, '复习队列.json');
  const exists = await statIfPresent(path);
  let previous;
  if (exists) {
    previous = exists.isFile() ? await readFile(path, 'utf8') : '';
    try {
      const current = JSON.parse(previous);
      if (current.version !== queue.version || current.kind !== queue.kind || current.scope !== queue.scope) {
        throw new Error('Unmanaged review queue');
      }
    } catch {
      throw new ObsidianSyncError('vault_conflict');
    }
  }
  const content = JSON.stringify(queue, null, 2) + '\n';
  if (content !== previous && !(await publishFile(dir, path, content, previous))) {
    throw new ObsidianSyncError('vault_conflict');
  }
}

export async function syncObsidian(vaultPath, { questions, reviewQueue }) {
  const dir = await resolveObsidianDirectory(vaultPath, { create: true });
  const basePath = join(dir, '今日复习.base');
  if (await statIfPresent(basePath) || !(await publishFile(dir, basePath, reviewBase))) {
    const previous = (await lstat(basePath)).isFile() ? await readFile(basePath, 'utf8') : '';
    const lines = previous.split(/\r?\n/);
    if (lines[0] !== baseMarker || !lines.includes(baseEnd)) {
      throw new ObsidianSyncError('vault_conflict');
    }
  }
  if (reviewQueue) await syncReviewQueue(dir, reviewQueue);
  let synced = 0;
  for (const question of questions) if (await syncCard(dir, question)) synced += 1;
  return { synced, skipped: questions.length - synced };
}
