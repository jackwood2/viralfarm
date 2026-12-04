// Where a job's stage results are saved (REQ-PROD-49, REQ-TECH-41): a small storage interface, so a fresh
// worker can load what an earlier worker saved. A local folder per job is the only implementation for now;
// Supabase Storage (REQ-TECH-11) is one more implementation of `StageStore` later.
//
// A ref is a relative path of plain parts, e.g. `jobs/<job id>/render/attempt-1`. Each ref holds a set of
// files. Saving to a ref that already holds files is refused: a stage's result is written once, by the attempt
// that made it, and never changed afterwards.
import fs from 'node:fs';
import path from 'node:path';
import { readFolder, saveFiles, type FileSet } from '../host';

export type { FileSet };

export interface StageStore {
  /** Saves `files` under `ref`. Refused if `ref` already holds anything. Returns the ref. */
  put(ref: string, files: FileSet): Promise<string>;
  /** Every file saved under `ref`. Throws if there is nothing there. */
  get(ref: string): Promise<FileSet>;
  /** Whether `ref` holds anything. */
  has(ref: string): Promise<boolean>;
}

const PART = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

/** Checks a ref: relative, plain parts, no climbing out. */
export function assertRef(ref: string): string {
  if (typeof ref !== 'string' || !ref) throw new Error('a storage ref must be a non-empty path');
  const parts = ref.split('/');
  if (parts.some((p) => !PART.test(p) || p === '..' || p === '.')) throw new Error(`not a storage ref: ${JSON.stringify(ref)}`);
  return ref;
}

/** Where an attempt's result is saved. */
export const stageRef = (jobId: string, stage: string, attempt: number) => assertRef(`jobs/${jobId}/${stage}/attempt-${attempt}`);
/** Where the control plane saves what the creator submitted (the idea). */
export const inputRef = (jobId: string) => assertRef(`jobs/${jobId}/input`);
/** Where the control plane saves the creator's approved (edited) timeline. */
export const approvedTimelineRef = (jobId: string, id: string) => assertRef(`jobs/${jobId}/approved-timeline/${id}`);

/** A folder on this machine, one subfolder per ref. */
export class LocalFolderStore implements StageStore {
  readonly root: string;
  constructor(root: string) {
    fs.mkdirSync(root, { recursive: true });
    this.root = path.resolve(root);
  }

  private dir(ref: string): string {
    return path.join(this.root, ...assertRef(ref).split('/'));
  }

  async put(ref: string, files: FileSet): Promise<string> {
    const dir = this.dir(ref);
    if (fs.existsSync(dir)) throw new Error(`${ref} is already saved; a stage's result is written once`);
    // written into a temporary folder and renamed, so a reader never sees half a result
    const tmp = `${dir}.partial-${process.pid}-${Date.now()}`;
    fs.mkdirSync(tmp, { recursive: true });
    try {
      saveFiles(tmp, files);
      fs.renameSync(tmp, dir);
    } catch (e) {
      fs.rmSync(tmp, { recursive: true, force: true });
      throw e;
    }
    return ref;
  }

  async get(ref: string): Promise<FileSet> {
    const dir = this.dir(ref);
    if (!fs.existsSync(dir)) throw new Error(`nothing is saved at ${ref}`);
    return readFolder(dir);
  }

  async has(ref: string): Promise<boolean> {
    return fs.existsSync(this.dir(ref));
  }
}

/** Reads one file of a set as JSON, with a clear error naming it. */
export function jsonFile<T = unknown>(files: FileSet, name: string, where: string): T {
  const b = files.get(name);
  if (!b) throw new Error(`${where} has no ${name}`);
  try {
    return JSON.parse(b.toString('utf8')) as T;
  } catch (e) {
    throw new Error(`${where}: ${name} is not valid JSON (${(e as Error).message})`);
  }
}

export const jsonBuffer = (v: unknown) => Buffer.from(`${JSON.stringify(v, null, 2)}\n`);
