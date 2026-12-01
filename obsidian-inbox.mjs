import { createHash } from 'node:crypto';
import { lstat, open, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { resolveObsidianDirectory } from './obsidian.mjs';
import { obsidianDraftIdPattern } from './study.mjs';

const reviewIdPattern = /^R-\d{4,18}$/;
const questionIdPattern = /^Q-\d{4,18}$/;
const assignmentPattern = /^[0-9a-f]{64}$/;
const maxDraftBytes = 65_536;

async function inboxDirectory(vaultPath) {
  const dir = join(await resolveObsidianDirectory(vaultPath), '待批改');
  try {
    if (!(await lstat(dir)).isDirectory()) throw new Error('Obsidian 待批改目录不可用');
    return dir;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

export async function listObsidianDraftIds(vaultPath) {
  const dir = await inboxDirectory(vaultPath);
  if (!dir) return [];
  const entries = await readdir(dir, { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.json'))
    .map(entry => entry.name.slice(0, -5)).filter(id => obsidianDraftIdPattern.test(id));
}

function parseDraft(value, id) {
  if (!value || value.version !== 1 || value.id !== id ||
      typeof value.reviewId !== 'string' || !reviewIdPattern.test(value.reviewId) ||
      typeof value.questionId !== 'string' || !questionIdPattern.test(value.questionId) ||
      typeof value.assignment !== 'string' || !assignmentPattern.test(value.assignment) ||
      typeof value.answer !== 'string' || !value.answer.trim() || value.answer.length > 8000 ||
      ![true, false, null, undefined].includes(value.usedHints) ||
      typeof value.submittedAt !== 'string' || value.submittedAt.length !== 24 ||
      !Number.isFinite(Date.parse(value.submittedAt)) || new Date(value.submittedAt).toISOString() !== value.submittedAt) {
    throw new Error('Obsidian 作答文件无效，请在复习侧栏重新提交');
  }
  const { reviewId, questionId, assignment, answer, usedHints, submittedAt } = value;
  return { id, reviewId, questionId, assignment, answer: answer.trim(), usedHints: usedHints ?? null, submittedAt };
}

export async function loadObsidianDraft(vaultPath, draftId) {
  if (!vaultPath) throw new Error('请先在 DSH 学习看板绑定 Obsidian 笔记库');
  if (typeof draftId !== 'string' || !obsidianDraftIdPattern.test(draftId)) throw new Error('Obsidian 作答编号无效');
  const dir = await inboxDirectory(vaultPath);
  if (!dir) throw new Error('笔记库中还没有待批改作答');
  const path = join(dir, draftId + '.json');
  const expected = await lstat(path);
  if (!expected.isFile() || expected.size > maxDraftBytes) throw new Error('Obsidian 作答文件不可用');
  const handle = await open(path, 'r');
  let draft;
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || expected.dev !== actual.dev || expected.ino !== actual.ino || actual.size > maxDraftBytes) {
      throw new Error('Obsidian 作答文件已变化，请重试');
    }
    const buffer = Buffer.alloc(actual.size);
    let offset = 0;
    while (offset < buffer.length) {
      const { bytesRead } = await handle.read(buffer, offset, buffer.length - offset, offset);
      if (!bytesRead) throw new Error('Obsidian 作答文件已变化，请重试');
      offset += bytesRead;
    }
    draft = parseDraft(JSON.parse(buffer.toString('utf8')), draftId);
  } finally {
    await handle.close();
  }
  return { draft, token: createHash('sha256').update(JSON.stringify(draft)).digest('hex') };
}
