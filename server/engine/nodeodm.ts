import fs from "fs";
import path from "path";
import { Readable } from "stream";
import { pipeline } from "stream/promises";
import { NODEODM_URL } from "../config";
import type { OdmOptions } from "./presets";

export interface NodeODMInfo {
  version: string;
  taskQueueCount: number;
  engineVersion: string;
  engine: string;
}

export interface NodeODMTaskInfo {
  uuid: string;
  status: { code: number; errorMessage?: string }; // 10 queued, 20 running, 30 failed, 40 completed, 50 canceled
  progress: number;
}

async function request(pathname: string, init?: RequestInit, timeoutMs = 30_000): Promise<Response> {
  const res = await fetch(`${NODEODM_URL}${pathname}`, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(`NodeODM ${pathname} failed (${res.status}): ${text.slice(0, 300)}`);
  }
  return res;
}

async function json<T>(pathname: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
  const data = (await (await request(pathname, init, timeoutMs)).json()) as T & { error?: string };
  if (data && typeof data === "object" && "error" in data && data.error) {
    throw new Error(`NodeODM ${pathname}: ${data.error}`);
  }
  return data;
}

export async function info(): Promise<NodeODMInfo | null> {
  try {
    return await json<NodeODMInfo>("/info", undefined, 2500);
  } catch {
    return null;
  }
}

export async function supportedOptions(): Promise<Set<string> | null> {
  try {
    const list = await json<{ name: string }[]>("/options");
    return new Set(list.map((o) => o.name));
  } catch {
    return null;
  }
}

/**
 * Create a task with the chunked upload API. Files are streamed from disk a few
 * at a time, so memory use stays flat no matter how large the flight is.
 */
export async function createTask(
  files: string[],
  options: OdmOptions,
  name: string,
  onProgress: (sent: number, total: number) => void,
): Promise<string> {
  const init = new FormData();
  init.append("name", name);
  init.append("options", JSON.stringify(Object.entries(options).map(([n, value]) => ({ name: n, value }))));
  const { uuid } = await json<{ uuid: string }>("/task/new/init", { method: "POST", body: init });

  let next = 0;
  let sent = 0;
  const worker = async () => {
    while (next < files.length) {
      const file = files[next++];
      await withRetry(async () => {
        const form = new FormData();
        form.append("images", await fs.openAsBlob(file), path.basename(file));
        await json(`/task/new/upload/${uuid}`, { method: "POST", body: form }, 30 * 60_000);
      });
      onProgress(++sent, files.length);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.min(4, files.length) }, worker));
    await json(`/task/new/commit/${uuid}`, { method: "POST" }, 5 * 60_000);
  } catch (err) {
    await removeTask(uuid).catch(() => {});
    throw err;
  }
  return uuid;
}

async function withRetry<T>(fn: () => Promise<T>, attempts = 3): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < attempts; i++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
    }
  }
  throw lastErr;
}

export function taskInfo(uuid: string): Promise<NodeODMTaskInfo> {
  return json<NodeODMTaskInfo>(`/task/${uuid}/info`);
}

/** Console lines from `fromLine` onward. */
export function taskOutput(uuid: string, fromLine: number): Promise<string[]> {
  return json<string[]>(`/task/${uuid}/output?line=${fromLine}`);
}

/** Stream a result file straight to disk. */
export async function downloadAsset(uuid: string, asset: string, destPath: string): Promise<void> {
  const res = await request(`/task/${uuid}/download/${asset}`, undefined, 6 * 60 * 60_000);
  if (!res.body) throw new Error("NodeODM returned an empty download");
  await fs.promises.mkdir(path.dirname(destPath), { recursive: true });
  await pipeline(Readable.fromWeb(res.body as any), fs.createWriteStream(destPath));
}

function post(pathname: string, uuid: string) {
  return json(pathname, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ uuid }),
  });
}

export const cancelTask = (uuid: string) => post("/task/cancel", uuid);
export const removeTask = (uuid: string) => post("/task/remove", uuid);
