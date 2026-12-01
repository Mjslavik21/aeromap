import fs from "fs";
import path from "path";
import { execFile, spawn } from "child_process";
import { Readable, Transform } from "stream";
import { pipeline } from "stream/promises";
import type { EngineStatus } from "@shared/schema";
import { ENGINE_DIR, NODEODM_URL, log } from "../config";
import * as native from "./native";
import * as nodeodm from "./nodeodm";

const isWindows = process.platform === "win32";
const ODM_RELEASE_API = "https://api.github.com/repos/OpenDroneMap/ODM/releases/latest";
const DOCKER_CONTAINER = "aeromap-nodeodm";

function exec(cmd: string, args: string[], timeoutMs = 15_000): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, windowsHide: true }, (err, stdout) => resolve(err ? null : String(stdout).trim()));
  });
}

let gpuName: Promise<string | null> | null = null;
export function detectGpu(): Promise<string | null> {
  gpuName ??= exec("nvidia-smi", ["--query-gpu=name,memory.total", "--format=csv,noheader"]).then(
    (out) => out?.split("\n")[0]?.trim() || null,
  );
  return gpuName;
}

let dockerAvailable: Promise<boolean> | null = null;
function hasDocker(): Promise<boolean> {
  dockerAvailable ??= exec("docker", ["info", "--format", "{{.ServerVersion}}"]).then((v) => !!v);
  return dockerAvailable;
}

let install: EngineStatus["install"] = null;
let installRunning = false;

export type ActiveEngine =
  | { kind: "native"; odmDir: string; version: string | null }
  | { kind: "nodeodm"; version: string | null };

/** The engine jobs should use right now, or null if none is available. */
export async function activeEngine(): Promise<ActiveEngine | null> {
  const odmDir = native.findOdm();
  if (odmDir) return { kind: "native", odmDir, version: native.odmVersion(odmDir) };
  const node = await nodeodm.info();
  if (node) return { kind: "nodeodm", version: node.engineVersion ?? null };
  return null;
}

export async function engineStatus(): Promise<EngineStatus> {
  const [engine, gpu] = await Promise.all([activeEngine(), detectGpu()]);
  if (engine) {
    return {
      state: "ready",
      kind: engine.kind,
      version: engine.version,
      location: engine.kind === "native" ? engine.odmDir : NODEODM_URL,
      gpu,
      message: engine.kind === "native" ? "Built-in OpenDroneMap engine" : "NodeODM engine",
      autoInstall: null,
      install: null,
    };
  }
  const autoInstall = isWindows ? "native" : (await hasDocker()) ? "docker" : null;
  const base = { kind: null, version: null, location: null, gpu, autoInstall } as const;
  if (installRunning) return { ...base, state: "installing", message: "Installing the processing engine", install };
  if (install?.error) return { ...base, state: "error", message: install.error, install };
  return {
    ...base,
    state: "missing",
    message: autoInstall
      ? "The processing engine is not installed yet."
      : "No processing engine found. Install Docker, or install OpenDroneMap and set ODM_PATH to its folder.",
    install: null,
  };
}

/** Download and set up the processing engine in the background. */
export function startInstall(): void {
  if (installRunning) return;
  installRunning = true;
  install = { phase: "Starting", percent: null, error: null };
  const job = isWindows ? installNativeWindows() : installDocker();
  job
    .then(() => {
      install = null;
      log("processing engine installed", "engine");
    })
    .catch((err: Error) => {
      install = { phase: "Failed", percent: null, error: err.message };
      log(`engine install failed: ${err.message}`, "engine");
    })
    .finally(() => {
      installRunning = false;
    });
}

async function installNativeWindows(): Promise<void> {
  install = { phase: "Finding the latest OpenDroneMap release", percent: null, error: null };
  const release = (await (
    await fetch(ODM_RELEASE_API, { headers: { "User-Agent": "aeromap", Accept: "application/vnd.github+json" } })
  ).json()) as { assets?: { name: string; size: number; browser_download_url: string }[] };
  const asset = release.assets?.find((a) => /^ODM_Setup.*\.exe$/i.test(a.name));
  if (!asset) throw new Error("Could not find the OpenDroneMap installer in the latest release.");

  const installer = path.join(ENGINE_DIR, asset.name);
  if (!fs.existsSync(installer) || fs.statSync(installer).size !== asset.size) {
    const res = await fetch(asset.browser_download_url, { headers: { "User-Agent": "aeromap" } });
    if (!res.ok || !res.body) throw new Error(`Download failed (${res.status}).`);
    let received = 0;
    const counter = new Transform({
      transform(chunk, _enc, cb) {
        received += chunk.length;
        install = { phase: "Downloading OpenDroneMap", percent: Math.floor((received / asset.size) * 100), error: null };
        cb(null, chunk);
      },
    });
    const partial = `${installer}.part`;
    await pipeline(Readable.fromWeb(res.body as any), counter, fs.createWriteStream(partial));
    await fs.promises.rename(partial, installer);
  }

  install = { phase: "Installing OpenDroneMap (this takes a few minutes)", percent: null, error: null };
  await new Promise<void>((resolve, reject) => {
    // Per-user install into AeroMap's own data folder: no admin rights, nothing system-wide.
    const child = spawn(
      installer,
      ["/VERYSILENT", "/SUPPRESSMSGBOXES", "/NORESTART", "/CURRENTUSER", `/DIR=${native.BUNDLED_ODM_DIR}`],
      { windowsHide: true },
    );
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(`The installer exited with code ${code}.`))));
  });
  if (!native.findOdm()) throw new Error("The installer finished but the engine was not found.");
  await fs.promises.rm(installer, { force: true });
}

async function installDocker(): Promise<void> {
  if (!(await hasDocker())) throw new Error("Docker is not available on this machine.");
  const useGpu = !!(await detectGpu());
  install = { phase: "Downloading the NodeODM container image", percent: null, error: null };
  await exec("docker", ["rm", "-f", DOCKER_CONTAINER]);
  const run = (gpu: boolean) =>
    exec(
      "docker",
      [
        "run", "-d", "--name", DOCKER_CONTAINER, "--restart", "unless-stopped",
        "-p", "3000:3000", "-v", "aeromap-odm-data:/var/www/data",
        ...(gpu ? ["--gpus", "all", "opendronemap/nodeodm:gpu"] : ["opendronemap/nodeodm"]),
      ],
      60 * 60_000,
    );
  let id = await run(useGpu);
  if (!id && useGpu) {
    await exec("docker", ["rm", "-f", DOCKER_CONTAINER]);
    id = await run(false);
  }
  if (!id) throw new Error("Could not start the NodeODM container.");
  install = { phase: "Starting NodeODM", percent: null, error: null };
  for (let i = 0; i < 60; i++) {
    if (await nodeodm.info()) return;
    await new Promise((r) => setTimeout(r, 2000));
  }
  throw new Error("NodeODM started but is not responding on port 3000.");
}
