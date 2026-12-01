import { randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { ObsidianSyncError, syncObsidian } from './obsidian.mjs';

const configVersion = 1;
const configName = 'obsidian.json';
const syncLockName = 'obsidian-sync.sqlite';
const configLimit = 16_384;

function safePath(value) {
  return typeof value === 'string' && value.length <= 2048 && !value.includes('\0') && isAbsolute(value);
}

export function readObsidianVault(databasePath) {
  const path = join(dirname(databasePath), configName);
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > configLimit) throw new Error('Invalid Obsidian connection settings');
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (config?.version !== configVersion || !safePath(config.vaultPath)) {
      throw new Error('Invalid Obsidian connection settings');
    }
    return config.vaultPath;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

async function writeBinding(directory, vaultPath) {
  const temporary = join(directory, '.obsidian-' + randomUUID() + '.tmp');
  try {
    await writeFile(temporary, JSON.stringify({ version: configVersion, vaultPath }) + '\n', { flag: 'wx', mode: 0o600 });
    await rename(temporary, join(directory, configName));
  } finally {
    await unlink(temporary).catch(error => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

function fileStamp(path) {
  try {
    const { ino, size, mtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return [ino, size, mtimeNs, ctimeNs].join(':');
  } catch (error) {
    if (error.code === 'ENOENT') return '';
    throw error;
  }
}

export function createObsidianSync({ databasePath, store, interval = 2000 }) {
  const directory = dirname(databasePath);
  const readVault = () => readObsidianVault(databasePath);
  const studyStamp = () => fileStamp(databasePath) + '/' + fileStamp(databasePath + '-wal');
  let active = false;
  let previous;

  async function exclusive(operation) {
    if (active) throw new ObsidianSyncError('sync_busy');
    active = true;
    let lock;
    try {
      await mkdir(directory, { recursive: true });
      // This database contains no tables. Its transaction lock serializes Desktop
      // and Web exports even when they share a study database across processes.
      lock = new DatabaseSync(join(directory, syncLockName));
      try {
        lock.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (error.errcode === 5) throw new ObsidianSyncError('sync_busy');
        throw error;
      }
      return await operation();
    } finally {
      try { lock?.close(); } finally { active = false; }
    }
  }

  async function bind(path) {
    let vaultPath;
    try {
      if (!safePath(path)) throw new Error('Expected an absolute path');
      vaultPath = await realpath(path);
      if (!safePath(vaultPath)) throw new Error('The vault path exceeds the supported length');
    } catch {
      throw new ObsidianSyncError('invalid_vault');
    }
    return exclusive(async () => {
      const stamp = studyStamp();
      const result = await syncObsidian(vaultPath, store.readObsidianSnapshot());
      await writeBinding(directory, vaultPath);
      previous = { vaultPath, stamp };
      return result;
    });
  }

  async function unbind() {
    return exclusive(async () => {
      await unlink(join(directory, configName)).catch(error => {
        if (error.code !== 'ENOENT') throw error;
      });
      previous = undefined;
      return { vaultPath: null };
    });
  }

  async function syncIfChanged() {
    const vaultPath = readVault();
    if (!vaultPath || (previous?.vaultPath === vaultPath && previous.stamp === studyStamp())) return;
    await exclusive(async () => {
      const currentVault = readVault();
      if (!currentVault) return;
      const stamp = studyStamp();
      if (previous?.vaultPath === currentVault && previous.stamp === stamp) return;
      await syncObsidian(currentVault, store.readObsidianSnapshot());
      previous = { vaultPath: currentVault, stamp };
    });
  }

  function start() {
    let timer;
    let pending;
    let stopped = false;
    let failures = 0;
    async function run() {
      try {
        await syncIfChanged();
        failures = 0;
      } catch (error) {
        if (error.code !== 'sync_busy') failures = Math.min(failures + 1, 4);
      }
      if (!stopped) schedule(Math.min(interval * 2 ** failures, 30_000));
    }
    function schedule(delay) {
      timer = setTimeout(() => { pending = run(); }, delay);
      timer.unref();
    }
    schedule(0);
    return () => {
      stopped = true;
      clearTimeout(timer);
      return pending;
    };
  }

  return { bind, unbind, readVault, start };
}
