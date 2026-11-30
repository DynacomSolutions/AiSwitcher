import { chmod, link, lstat, mkdir, mkdtemp, rename, rm, unlink, writeFile } from "node:fs/promises";
import type { Stats } from "node:fs";
import { dirname, join } from "node:path";

export interface InstanceFileEdit {
  file: { path: string; stat?: Stats };
  text?: string;
  mode?: number;
}

export async function instanceFileStat(path: string): Promise<Stats | undefined> {
  return lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
}

export interface InstanceFileTransaction {
  finish(): Promise<void>;
  rollback(): Promise<void>;
}

function sameFile(before: Stats | undefined, after: Stats | undefined): boolean {
  return before?.ino === after?.ino && before?.dev === after?.dev && before?.size === after?.size && before?.mtimeMs === after?.mtimeMs;
}

/** Stage all writes before touching the original files. Keep backups until T3 settings are published. */
export async function stageInstanceFiles(edits: InstanceFileEdit[], description: string): Promise<InstanceFileTransaction> {
  const staged: { edit: InstanceFileEdit; dir: string; applied: boolean; next?: Stats }[] = [];
  const finish = async () => {
    for (const item of staged) await rm(item.dir, { recursive: true, force: true });
  };
  const rollback = async () => {
    for (const item of [...staged].reverse()) {
      if (!item.applied) continue;
      const path = item.edit.file.path;
      if (!sameFile(item.next, await instanceFileStat(path))) throw new Error(`${description} changed before rollback`);
      if (item.edit.file.stat) await rename(join(item.dir, "previous"), path);
      else await unlink(path);
    }
    await finish();
  };
  try {
    for (const edit of edits) {
      const parent = dirname(edit.file.path);
      await mkdir(parent, { recursive: true });
      const dir = await mkdtemp(join(parent, ".ais-instance-"));
      const item: typeof staged[number] = { edit, dir, applied: false };
      staged.push(item);
      const before = edit.file.stat;
      const current = await instanceFileStat(edit.file.path);
      if (!sameFile(before, current) || before?.ctimeMs !== current?.ctimeMs) throw new Error(`${description} changed during sync`);
      if (before) await link(edit.file.path, join(dir, "previous"));
      if (edit.text !== undefined) {
        const file = join(dir, "next");
        const mode = edit.mode ?? 0o600;
        await writeFile(file, edit.text, { mode, flag: "wx" });
        await chmod(file, mode);
        item.next = await lstat(file);
      }
    }
    for (const item of staged) {
      if (!sameFile(item.edit.file.stat, await instanceFileStat(item.edit.file.path))) throw new Error(`${description} changed during sync`);
      if (item.edit.text === undefined) await unlink(item.edit.file.path);
      else await rename(join(item.dir, "next"), item.edit.file.path);
      item.applied = true;
    }
  } catch {
    await rollback().catch(() => { throw new Error(`${description} rollback needs attention`); });
    throw new Error(`${description} changes could not be completed`);
  }
  return { finish, rollback };
}
