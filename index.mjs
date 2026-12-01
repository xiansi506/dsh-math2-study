import { homedir } from 'node:os';
import { join } from 'node:path';
import { ObsidianSyncError, syncObsidian } from './obsidian.mjs';
import { createStudyStore } from './study.mjs';

export const name = 'math2-study-dashboard';
export const inject = ['connection'];

export const databasePath = () => join(process.env.DSH_HOME || join(homedir(), '.dsh'), 'math2-study', 'study.sqlite');
export const dashboardPath = '/api/dsh-math2-study/dashboard';
export const dashboardDetailPath = '/api/dsh-math2-study/detail';
export const obsidianPath = '/api/dsh-math2-study/obsidian';

export function apply(ctx) {
  const store = createStudyStore(databasePath());
  const headers = { 'Cache-Control': 'no-store' };
  let syncing = false;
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
    methods: ['POST'],
    requestBody: 'buffered',
    async fetch(request) {
      const failure = (error, status) => Response.json({ error }, { status, headers });
      if (request.headers.get('Content-Type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
        return failure('invalid_request', 400);
      }
      let vaultPath;
      try {
        const body = await request.text();
        if (body.length > 8192) return failure('invalid_request', 400);
        vaultPath = JSON.parse(body)?.vaultPath;
      } catch {
        return failure('invalid_request', 400);
      }
      if (typeof vaultPath !== 'string' || !vaultPath.trim() || vaultPath.length > 2048 || vaultPath.includes('\0')) {
        return failure('invalid_request', 400);
      }
      if (syncing) return failure('sync_busy', 409);
      syncing = true;
      try {
        return Response.json(await syncObsidian(vaultPath.trim(), store.readObsidianSnapshot()), { headers });
      } catch (error) {
        if (error instanceof ObsidianSyncError) {
          return failure(error.code, error.code === 'invalid_vault' ? 400 : 409);
        }
        return failure('sync_failed', 503);
      } finally {
        syncing = false;
      }
    },
  }), 'math2-study: Obsidian sync route');
}
