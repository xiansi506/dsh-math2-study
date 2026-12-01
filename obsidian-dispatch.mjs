import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { readObsidianVault } from './obsidian-binding.mjs';
import { listObsidianDraftIds, loadObsidianDraft } from './obsidian-inbox.mjs';
import { obsidianDraftIdPattern } from './study.mjs';

export const obsidianInboxPath = '/api/dsh-math2-study/obsidian-inbox';
const preset = 'math2-study';
const errors = new Map([
  ['invalid_request', 400],
  ['vault_not_bound', 409],
  ['draft_not_found', 404],
  ['draft_changed', 409],
  ['session_unavailable', 503],
  ['dispatch_busy', 409],
  ['dispatch_failed', 503],
]);

function dispatchError(code) {
  return Object.assign(new Error(code), { dispatchCode: code });
}

function getAdmission(database, id) {
  return database?.prepare('SELECT token, session_id AS sessionId FROM admissions WHERE id = ?').get(id);
}

async function readPending(store, vaultPath, id) {
  try {
    const { draft, token } = await loadObsidianDraft(vaultPath, id);
    const detail = store.readObsidianDraft(draft);
    return detail.alreadyGraded ? null : { detail, token };
  } catch {
    return null;
  }
}

function dispatchId(vaultPath, draftId) {
  return createHash('sha256').update(JSON.stringify([vaultPath, draftId])).digest('hex');
}

function controllerFor(ctx) {
  const controller = ctx.get?.('sessionController');
  if (typeof controller?.create === 'function' && typeof controller.prompt === 'function' &&
      typeof controller.projections === 'function') return controller;
}

export function registerObsidianDispatch(ctx, store, databaseFile, headers) {
  const directory = dirname(databaseFile);
  const admissionsFile = join(directory, 'obsidian-dispatch.sqlite');
  const workingDirectory = join(directory, 'obsidian-grading');
  const inFlight = new Map();

  async function list(vaultPath) {
    if (!vaultPath) return { available: false, drafts: [] };
    const ids = await listObsidianDraftIds(vaultPath);
    const database = existsSync(admissionsFile) ? new DatabaseSync(admissionsFile, { readOnly: true }) : null;
    try {
      const drafts = [];
      const feedback = ids.length ? store.readObsidianSnapshot().reviewQueue.results : {};
      const hasAdmissions = database?.prepare(
        "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'admissions'",
      ).get();
      for (const id of ids) {
        if (Object.hasOwn(feedback, id)) continue;
        const pending = await readPending(store, vaultPath, id);
        if (!pending) continue;
        const { reviewId, title, submittedAt, answer } = pending.detail;
        const accepted = hasAdmissions ? getAdmission(database, dispatchId(vaultPath, id)) : null;
        drafts.push({
          id, reviewId, title, submittedAt, answerPreview: answer.slice(0, 250),
          ...(accepted?.token === pending.token ? { sessionId: accepted.sessionId } : {}),
        });
      }
      drafts.sort((a, b) => b.submittedAt.localeCompare(a.submittedAt) || a.id.localeCompare(b.id));
      return { available: Boolean(controllerFor(ctx)), drafts };
    } finally {
      database?.close();
    }
  }

  async function dispatch(vaultPath, draftId, id) {
    const pending = await readPending(store, vaultPath, draftId);
    if (!pending) throw dispatchError('draft_not_found');
    await mkdir(workingDirectory, { recursive: true });
    const database = new DatabaseSync(admissionsFile);
    try {
      try {
        database.exec('CREATE TABLE IF NOT EXISTS admissions (id TEXT PRIMARY KEY, token TEXT NOT NULL, session_id TEXT NOT NULL)');
        database.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (error.errcode === 5 || error.errcode === 6) throw dispatchError('dispatch_busy');
        throw error;
      }
      const accepted = getAdmission(database, id);
      if (accepted) {
        if (accepted.token !== pending.token) throw dispatchError('draft_changed');
        return { sessionId: accepted.sessionId, accepted: true };
      }

      const controller = controllerFor(ctx);
      if (!controller) throw dispatchError('session_unavailable');
      const sessionId = 'session-math2-' + id.slice(0, 36);
      const signal = AbortSignal.timeout(30_000);
      // A process can stop after DSH accepts the request but before the receipt
      // is saved. Reuse the known Session and the same DSH request ID on retry.
      const existing = await controller.projections({ sessionId }, signal);
      if (existing) {
        if (existing.values?.agentPreset !== preset) throw dispatchError('dispatch_failed');
      } else {
        const created = await controller.create({ sessionId, agentPreset: preset, cwd: workingDirectory });
        if (created.sessionId !== sessionId || created.agentPreset !== preset) throw dispatchError('dispatch_failed');
      }
      if (readObsidianVault(databaseFile) !== vaultPath) throw dispatchError('vault_not_bound');
      const current = await readPending(store, vaultPath, draftId);
      if (!current) throw dispatchError('draft_not_found');
      if (current.token !== pending.token) throw dispatchError('draft_changed');
      const receipt = await controller.prompt({
        sessionId,
        requestId: 'math2-obsidian-' + id,
        mode: 'queue',
        content: [{ type: 'text', text: '批改 Obsidian 作答 ' + draftId }],
      }, signal);
      if (receipt.accepted !== true) throw dispatchError('dispatch_failed');
      database.prepare('INSERT INTO admissions (id, token, session_id) VALUES (?, ?, ?)').run(id, pending.token, sessionId);
      database.exec('COMMIT');
      return { sessionId, accepted: true };
    } finally {
      database.close();
    }
  }

  ctx.effect(() => ctx.connection.fetch.register({
    path: obsidianInboxPath,
    methods: ['GET', 'POST'],
    requestBody: 'buffered',
    async fetch(request) {
      try {
        if (request.method === 'GET') {
          return Response.json(await list(readObsidianVault(databaseFile)), { headers });
        }
        if (request.method !== 'POST' ||
            request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
          throw dispatchError('invalid_request');
        }
        let draftId;
        try {
          const body = await request.text();
          if (body.length > 1024) throw dispatchError('invalid_request');
          draftId = JSON.parse(body)?.draftId;
        } catch {
          throw dispatchError('invalid_request');
        }
        if (typeof draftId !== 'string' || !obsidianDraftIdPattern.test(draftId)) throw dispatchError('invalid_request');
        const vaultPath = readObsidianVault(databaseFile);
        if (!vaultPath) throw dispatchError('vault_not_bound');
        const id = dispatchId(vaultPath, draftId);
        if (!inFlight.has(id)) {
          const job = dispatch(vaultPath, draftId, id).finally(() => inFlight.delete(id));
          inFlight.set(id, job);
        }
        return Response.json(await inFlight.get(id), { headers });
      } catch (error) {
        const code = errors.has(error.dispatchCode) ? error.dispatchCode : 'dispatch_failed';
        return Response.json({ error: code }, { status: errors.get(code), headers });
      }
    },
  }), 'math2-study: Obsidian grading inbox');
}
