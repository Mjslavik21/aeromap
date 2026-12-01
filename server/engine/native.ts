import fs from "fs";
import path from "path";
import { spawn, execFile, type ChildProcess } from "child_process";
import readline from "readline";
import { ENGINE_DIR, PROJECTS_DIR } from "../config";
import type { OdmOptions } from "./presets";

const isWindows = process.platform === "win32";
const RUN_SCRIPT = isWindows ? "run.bat" : "run.sh";

/** Folder AeroMap installs its own copy of ODM into. */
export const BUNDLED_ODM_DIR = path.join(ENGINE_DIR, "ODM");

/** Find a native OpenDroneMap install: explicit setting, AeroMap's own copy, then the usual places. */
export function findOdm(): string | null {
  const candidates = [
    process.env.ODM_PATH,
    BUNDLED_ODM_DIR,
    ...(isWindows ? ["C:\\ODM"] : ["/code", "/opt/ODM"]),
  ];
  for (const dir of candidates) {
    if (dir && fs.existsSync(path.join(dir, RUN_SCRIPT))) return path.resolve(dir);
  }
  return null;
}

export function odmVersion(odmDir: string): string | null {
  try {
    return fs.readFileSync(path.join(odmDir, "VERSION"), "utf8").trim() || null;
  } catch {
    return null;
  }
}

/**
 * ODM for Windows ships a dummy nvcuda.dll next to its programs so they start on PCs without
 * an NVIDIA card. Windows loads it ahead of the real driver, so the GPU is never used.
 * When the real driver is installed, move the dummy aside. Returns true if the GPU is usable.
 */
export function enableGpu(odmDir: string): boolean {
  if (!isWindows) return true;
  const real = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "nvcuda.dll");
  if (!fs.existsSync(real)) return false;
  const stub = path.join(odmDir, "SuperBuild", "install", "bin", "nvcuda.dll");
  try {
    // The real driver is several MB; the dummy is a few KB.
    if (fs.existsSync(stub) && fs.statSync(stub).size < 1024 * 1024) {
      fs.renameSync(stub, `${stub}.disabled`);
    }
    return !fs.existsSync(stub);
  } catch {
    return false;
  }
}

const quote = (s: string) => `"${s.replace(/"/g, "")}"`;

function spawnOdm(odmDir: string, args: string[]): ChildProcess {
  const env: NodeJS.ProcessEnv = { ...process.env, ODM_NONINTERACTIVE: "1", PYTHONUNBUFFERED: "1", MPLBACKEND: "Agg" };
  // (MPLBACKEND: draw report charts without a window, which fails when the screen is off or locked.)
  // ODM's batch files call each other by bare name; this setting would stop cmd.exe finding them.
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === "nodefaultcurrentdirectoryinexepath") delete env[key];
  }
  const script = path.join(odmDir, RUN_SCRIPT);
  if (isWindows) {
    // Batch files must go through cmd.exe; quote every argument ourselves.
    const command = [script, ...args].map(quote).join(" ");
    return spawn(command, { shell: true, env, cwd: odmDir, windowsHide: true });
  }
  return spawn(script, args, { env, cwd: odmDir });
}

const optionCache = new Map<string, Set<string> | null>();

/** Ask the installed engine which options it accepts, so presets never pass an unknown flag. */
export async function supportedOptions(odmDir: string): Promise<Set<string> | null> {
  if (optionCache.has(odmDir)) return optionCache.get(odmDir)!;
  const result = await new Promise<Set<string> | null>((resolve) => {
    let out = "";
    const child = spawnOdm(odmDir, ["--help"]);
    const timer = setTimeout(() => killTree(child), 90_000);
    child.stdout?.on("data", (d) => (out += d));
    child.stderr?.on("data", (d) => (out += d));
    child.on("error", () => resolve(null));
    child.on("close", () => {
      clearTimeout(timer);
      const names = new Set(Array.from(out.matchAll(/--([a-z0-9][a-z0-9-]+)/g), (m) => m[1]));
      resolve(names.size >= 20 ? names : null);
    });
  });
  optionCache.set(odmDir, result);
  return result;
}

function killTree(child: ChildProcess) {
  if (!child.pid || child.exitCode !== null) return;
  if (isWindows) {
    execFile("taskkill", ["/pid", String(child.pid), "/T", "/F"], () => {});
  } else {
    child.kill("SIGTERM");
  }
}

export interface NativeRun {
  /** Resolves when ODM exits cleanly; rejects with the reason otherwise. */
  done: Promise<void>;
  cancel(): void;
}

export function runOdm(params: {
  odmDir: string;
  projectId: number;
  options: OdmOptions;
  resume: boolean;
  onLine: (line: string) => void;
}): NativeRun {
  const args = ["--project-path", PROJECTS_DIR];
  for (const [name, value] of Object.entries(params.options)) {
    if (value === false) continue;
    args.push(`--${name}`);
    if (value !== true) args.push(String(value));
  }
  // Without --rerun-all ODM picks up after the last stage that finished.
  if (!params.resume) args.push("--rerun-all");
  args.push(String(params.projectId));

  const child = spawnOdm(params.odmDir, args);
  let canceled = false;
  let lastError = "";

  const done = new Promise<void>((resolve, reject) => {
    for (const stream of [child.stdout, child.stderr]) {
      if (!stream) continue;
      readline.createInterface({ input: stream }).on("line", (line) => {
        if (/\[ERROR\]|Error:|Exception/.test(line)) lastError = line.trim();
        params.onLine(line);
      });
    }
    child.on("error", (err) => reject(new Error(`Could not start the processing engine: ${err.message}`)));
    child.on("close", (code) => {
      if (canceled) reject(new Error("canceled"));
      else if (code === 0) resolve();
      else reject(new Error(lastError || `The processing engine stopped with exit code ${code}`));
    });
  });

  return {
    done,
    cancel() {
      canceled = true;
      killTree(child);
    },
  };
}
