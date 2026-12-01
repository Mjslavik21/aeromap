import fs from "fs";
import path from "path";
import extractZip from "extract-zip";
import type { Processing, Quality, OutputType } from "@shared/schema";
import { storage } from "./storage";
import { imagesDir, logPath, projectDir, log } from "./config";
import { activeEngine, detectGpu } from "./engine";
import { keepAwake } from "./keep-awake";
import * as native from "./engine/native";
import * as nodeodm from "./engine/nodeodm";
import { buildOptions, stageFromLogLine, opensfmStepFromLogLine, STAGE_START, type OdmOptions } from "./engine/presets";

/**
 * Processing queue. One job runs at a time (photogrammetry already uses every
 * core and the GPU); the rest wait their turn. State lives in the database, so
 * a restart can pick NodeODM jobs back up and flag interrupted native ones.
 */

const queue: number[] = [];
let current: { id: number; cancel: () => void } | null = null;
const resumeRequested = new Set<number>();

const now = () => new Date().toISOString();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

class JobLog {
  private stream: fs.WriteStream;
  constructor(file: string, append: boolean) {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    this.stream = fs.createWriteStream(file, { flags: append ? "a" : "w" });
  }
  line(text: string) {
    this.stream.write(text + "\n");
  }
  note(text: string) {
    this.line(`[AeroMap] ${text}`);
  }
  close() {
    this.stream.end();
  }
}

export function enqueue(processing: Processing, resume = false) {
  if (resume) resumeRequested.add(processing.id);
  queue.push(processing.id);
  void pump();
}

export function cancel(processingId: number): boolean {
  const queued = queue.indexOf(processingId);
  if (queued >= 0) {
    queue.splice(queued, 1);
    storage.updateProcessing(processingId, { status: "canceled", completedAt: now() });
    return true;
  }
  if (current?.id === processingId) {
    current.cancel();
    return true;
  }
  return false;
}

export function cancelProject(projectId: number) {
  for (const p of storage.getProcessingsByProject(projectId)) {
    if (p.status === "queued" || p.status === "running") cancel(p.id);
  }
}

/** True while a job is running or queued for this project. */
export function isBusy(projectId: number): boolean {
  return storage.getProcessingsByProject(projectId).some((p) => p.status === "queued" || p.status === "running");
}

async function pump() {
  if (current) return;
  const id = queue.shift();
  if (id === undefined) return;
  const proc = storage.getProcessing(id);
  if (!proc || proc.status === "canceled") return void pump();

  let canceled = false;
  let cancelImpl: () => void = () => {};
  current = {
    id,
    cancel: () => {
      canceled = true;
      cancelImpl();
    },
  };

  const resume = resumeRequested.delete(id) || !!proc.nodeodmUuid;
  const jobLog = new JobLog(logPath(proc.projectId, id), resume);
  keepAwake(true);
  try {
    await runJob(proc, resume, jobLog, (fn) => (cancelImpl = fn), () => canceled);
    // An engine that exits cleanly without writing anything has still failed.
    if (!hasResults(proc.projectId)) throw new Error("The processing engine finished without producing any results. See the log for details.");
    storage.updateProcessing(id, { status: "complete", progress: 100, stage: null, error: null, completedAt: now() });
    jobLog.note("Processing complete.");
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (canceled) {
      storage.updateProcessing(id, { status: "canceled", completedAt: now() });
      jobLog.note("Canceled.");
    } else if (LATE_STAGES.includes(storage.getProcessing(id)?.stage ?? "") && hasResults(proc.projectId)) {
      // The map and model are already written; only the report or final tidy-up failed.
      storage.updateProcessing(id, { status: "complete", progress: 100, stage: null, error: null, completedAt: now() });
      jobLog.note(`Processing complete, but the quality report could not be generated: ${message}`);
      log(`job ${id} finished without a report: ${message}`, "jobs");
    } else {
      storage.updateProcessing(id, { status: "failed", error: message, completedAt: now() });
      jobLog.note(`Failed: ${message}`);
      log(`job ${id} failed: ${message}`, "jobs");
    }
  } finally {
    jobLog.close();
    current = null;
    if (!queue.length) keepAwake(false);
    void pump();
  }
}

async function runJob(
  proc: Processing,
  resume: boolean,
  jobLog: JobLog,
  setCancel: (fn: () => void) => void,
  isCanceled: () => boolean,
) {
  const engine = await activeEngine();
  if (!engine) throw new Error("The processing engine is not available. Install it from the banner at the top of the page.");

  const uploads = storage.getUploadsByProject(proc.projectId);
  const photos = uploads.filter((u) => u.type === "photo" || u.type === "panorama");
  const videos = uploads.filter((u) => u.type === "video");
  if (photos.length < 3 && videos.length === 0) {
    throw new Error("Add at least 3 overlapping photos (or a video) before processing.");
  }
  const spherical = photos.length > 0 && photos.every((u) => u.type === "panorama");
  const gpu = !!(await detectGpu());
  const buildFor = (supported: Set<string> | null): OdmOptions =>
    buildOptions({
      gpu,
      quality: proc.quality as Quality,
      outputType: proc.outputType as OutputType,
      imageCount: photos.length,
      spherical,
      supported,
    });

  // Progress only moves forward, and the database is written only on change.
  let lastStage = proc.stage;
  let lastProgress = proc.progress;
  const report = (stage: string | null, progress: number) => {
    const next = Math.max(lastProgress, Math.min(99, Math.round(progress)));
    if ((stage ?? lastStage) === lastStage && next === lastProgress) return;
    lastStage = stage ?? lastStage;
    lastProgress = next;
    storage.updateProcessing(proc.id, { stage: lastStage, progress: next });
  };
  const onLine = (line: string) => {
    jobLog.line(line);
    const stage = stageFromLogLine(line);
    if (stage) report(stage, STAGE_START[stage]);
    const step = opensfmStepFromLogLine(line);
    if (step) report("opensfm", step);
  };

  storage.updateProcessing(proc.id, {
    status: "running",
    engine: engine.kind,
    error: null,
    completedAt: null,
    startedAt: proc.startedAt ?? now(),
  });

  if (engine.kind === "native") {
    const options = buildFor(await native.supportedOptions(engine.odmDir));
    jobLog.note(`${resume ? "Resuming" : "Starting"} ${proc.quality} processing of ${photos.length} photos, ${videos.length} videos`);
    jobLog.note(`Engine: OpenDroneMap ${engine.version ?? ""} at ${engine.odmDir}`);
    jobLog.note(`Options: ${JSON.stringify(options)}`);
    if (gpu) {
      jobLog.note(
        native.enableGpu(engine.odmDir)
          ? "GPU acceleration is on."
          : "GPU acceleration could not be turned on; processing will use the CPU.",
      );
    }
    if (isCanceled()) throw new Error("canceled");
    const run = native.runOdm({ odmDir: engine.odmDir, projectId: proc.projectId, options, resume, onLine });
    setCancel(run.cancel);
    await run.done;
    return;
  }

  // NodeODM: upload (unless re-attaching after a restart), follow, download.
  let uuid = proc.nodeodmUuid;
  if (!uuid) {
    const options = buildFor(await nodeodm.supportedOptions());
    jobLog.note(`Starting ${proc.quality} processing on NodeODM with options ${JSON.stringify(options)}`);
    const dir = imagesDir(proc.projectId);
    const files = uploads.map((u) => path.join(dir, u.filename));
    report("uploading", 0);
    uuid = await nodeodm.createTask(files, options, `aeromap-${proc.projectId}`, (sent, total) => {
      report("uploading", (sent / total) * 4);
    });
    storage.updateProcessing(proc.id, { nodeodmUuid: uuid });
    jobLog.note(`Sent ${files.length} files to NodeODM (task ${uuid})`);
  } else {
    jobLog.note(`Re-attached to NodeODM task ${uuid}`);
  }
  const taskId = uuid;
  setCancel(() => void nodeodm.cancelTask(taskId).then(() => nodeodm.removeTask(taskId)).catch(() => {}));

  let outputLine = 0;
  let failures = 0;
  for (;;) {
    if (isCanceled()) throw new Error("canceled");
    try {
      const lines = await nodeodm.taskOutput(taskId, outputLine);
      outputLine += lines.length;
      lines.forEach(onLine);
      const info = await nodeodm.taskInfo(taskId);
      failures = 0;
      if (info.status.code === 40) break;
      if (info.status.code === 30) throw Object.assign(new Error(info.status.errorMessage || "NodeODM reported that processing failed."), { fatal: true });
      if (info.status.code === 50) throw Object.assign(new Error("The task was canceled on NodeODM."), { fatal: true });
      report(null, 4 + info.progress * 0.9);
    } catch (err) {
      // A long job should survive a network blip or an engine restart.
      if ((err as { fatal?: boolean }).fatal || ++failures > 40) throw err;
      jobLog.note(`Lost contact with NodeODM, retrying (${failures})`);
    }
    await sleep(Math.min(3000 * Math.max(1, failures), 30_000));
  }

  report("downloading", 95);
  const dir = projectDir(proc.projectId);
  const zip = path.join(dir, "all.zip");
  jobLog.note("Downloading results");
  await nodeodm.downloadAsset(taskId, "all.zip", zip);
  await extractZip(zip, { dir });
  await fs.promises.rm(zip, { force: true });
  // Results are local now; free the engine's copy.
  await nodeodm.removeTask(taskId).catch(() => {});
}

/** Called once at startup: continue or close out whatever was in flight. */
export function recover() {
  for (const proc of storage.getUnfinishedProcessings()) {
    if (proc.status === "queued" || proc.nodeodmUuid) {
      enqueue(proc);
    } else {
      storage.updateProcessing(proc.id, {
        status: "failed",
        error: "AeroMap was closed while this was running. Resume continues from the last finished stage.",
        completedAt: now(),
      });
    }
  }
}

const LATE_STAGES = ["odm_report", "odm_postprocess"];

const RESULT_FILES = [
  "odm_orthophoto/odm_orthophoto.tif",
  "odm_texturing/odm_textured_model_geo.glb",
  "odm_texturing/odm_textured_model_geo.obj",
  "odm_georeferencing/odm_georeferenced_model.laz",
];

function hasResults(projectId: number): boolean {
  const dir = projectDir(projectId);
  return RESULT_FILES.some((file) => fs.existsSync(path.join(dir, file)));
}
