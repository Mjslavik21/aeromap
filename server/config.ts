import fs from "fs";
import path from "path";

/** Everything AeroMap stores lives under this one folder. */
export const DATA_DIR = path.resolve(process.env.AEROMAP_DATA_DIR || path.join(process.cwd(), "data"));
export const PROJECTS_DIR = path.join(DATA_DIR, "projects");
export const ENGINE_DIR = path.join(DATA_DIR, "engine");
export const DB_PATH = path.join(DATA_DIR, "aeromap.db");

export const HOST = process.env.AEROMAP_HOST || "127.0.0.1";
export const PORT = parseInt(process.env.PORT || "5000", 10);
export const NODEODM_URL = (process.env.NODEODM_URL || "http://localhost:3000").replace(/\/+$/, "");

for (const dir of [DATA_DIR, PROJECTS_DIR, ENGINE_DIR]) {
  fs.mkdirSync(dir, { recursive: true });
}

export function projectDir(projectId: number): string {
  return path.join(PROJECTS_DIR, String(projectId));
}
export function imagesDir(projectId: number): string {
  return path.join(projectDir(projectId), "images");
}
export function thumbsDir(projectId: number): string {
  return path.join(projectDir(projectId), "thumbs");
}
export function logPath(projectId: number, processingId: number): string {
  return path.join(projectDir(projectId), "logs", `job-${processingId}.log`);
}

/** Join path segments under root, returning null if the result escapes root. */
export function safeJoin(root: string, ...parts: string[]): string | null {
  const resolved = path.resolve(root, ...parts);
  const rel = path.relative(root, resolved);
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return null;
  return resolved;
}

export function log(message: string, source = "aeromap") {
  const time = new Date().toLocaleTimeString("en-US", { hour12: false });
  console.log(`${time} [${source}] ${message}`);
}
