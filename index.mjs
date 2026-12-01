import { homedir } from 'node:os';
import { join } from 'node:path';
import { createObsidianSync } from './obsidian-binding.mjs';
import { registerObsidianDispatch } from './obsidian-dispatch.mjs';
import { ObsidianSyncError } from './obsidian.mjs';
import { createStudyStore } from './study.mjs';

export const name = 'math2-study-dashboard';
export const inject = ['connection'];

export const databasePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'math2-study', 'study.sqlite');
export const dashboardPath = '/api/dsh-math2-study/dashboard';
export const dashboardDetailPath = '/api/dsh-math2-study/detail';
export const obsidianPath = '/api/dsh-math2-study/obsidian';

export function apply(ctx) {
  const file = databasePath();
  const store = createStudyStore(file);
  const headers = { 'Cache-Control': 'no-store' };
  const obsidian = createObsidianSync({ databasePath: file, store });
  registerObsidianDispatch(ctx, store, file, headers);
  ctx.effect(() => ctx.connection.fetch.register({
    path: dashboardPath,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch() {
      try {
        return Response.json(store.dashboard(), { headers });
      } catch {
        return Response.json({ error: 'storage_unavailable' }, { status: 503, headers });
      }
    },
  }), 'math2-study: dashboard route');

  ctx.effect(() => ctx.connection.fetch.register({
    path: dashboardDetailPath,
    methods: ['GET'],
    requestBody: 'buffered',
    async fetch(request) {
      const ids = new URL(request.url).searchParams.getAll('id');
      if (ids.length !== 1 || !/^[AR]-\d{4,18}$/.test(ids[0])) {
        return Response.json({ error: 'invalid_id' }, { status: 400, headers });
      }
      try {
        const detail = store.readDashboardDetail(ids[0]);
        return detail === null
          ? Response.json({ error: 'not_found' }, { status: 404, headers })
          : Response.json(detail, { headers });
      } catch {
        return Response.json({ error: 'storage_unavailable' }, { status: 503, headers });
      }
    },
  }), 'math2-study: dashboard detail route');

  ctx.effect(() => ctx.connection.fetch.register({
    path: obsidianPath,
    methods: ['GET', 'POST', 'DELETE'],
    requestBody: 'buffered',
    async fetch(request) {
      const failure = (error, status) => Response.json({ error }, { status, headers });
      if (request.method === 'GET') {
        try {
          return Response.json({ vaultPath: obsidian.readVault() }, { headers });
        } catch {
          return failure('sync_failed', 503);
        }
      }
      if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return failure('invalid_request', 400);
      }
      let payload;
      try {
        const body = await request.text();
        if (body.length > 8192) return failure('invalid_request', 400);
        payload = JSON.parse(body);
      } catch {
        return failure('invalid_request', 400);
      }
      const vaultPath = payload?.vaultPath;
      const removing = request.method === 'DELETE';
      if (removing) {
        if (!payload || typeof payload !== 'object' || Array.isArray(payload) || Object.keys(payload).length) {
          return failure('invalid_request', 400);
        }
      } else if (typeof vaultPath !== 'string' || !vaultPath.trim() || vaultPath.length > 2048 || vaultPath.includes('\0')) {
        return failure('invalid_request', 400);
      }
      try {
        return Response.json(removing ? await obsidian.unbind() : await obsidian.bind(vaultPath.trim()), { headers });
      } catch (error) {
        if (error instanceof ObsidianSyncError) {
          return failure(error.code, error.code === 'invalid_vault' ? 400 : 409);
        }
        return failure('sync_failed', 503);
      }
    },
  }), 'math2-study: Obsidian sync route');
  ctx.effect(() => obsidian.start(), 'math2-study: Obsidian automatic sync');
}
