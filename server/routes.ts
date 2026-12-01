import type { Express, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { projectInputSchema, processInputSchema, type InsertUpload } from "@shared/schema";
import { storage } from "./storage";
import { imagesDir, thumbsDir, projectDir, logPath, safeJoin } from "./config";
import { inspectImage, makeThumbnail, mediaTypeForName } from "./media";
import { engineStatus, startInstall, activeEngine } from "./engine";
import * as nodeodm from "./engine/nodeodm";
import * as jobs from "./jobs";
import { outputManifest, OUTPUT_DIRS } from "./outputs";

const now = () => new Date().toISOString();
const idParam = (req: Request, name = "id") => {
  const n = Number(req.params[name]);
  return Number.isInteger(n) && n > 0 ? n : null;
};

/** Names being written right now, so parallel requests never pick the same file name. */
const reserved = new Set<string>();

function uniqueName(dir: string, originalName: string): string {
  // Browsers send UTF-8 names, which multer reads as latin1.
  const decoded = Buffer.from(originalName, "latin1").toString("utf8");
  const ext = path.extname(decoded).toLowerCase();
  const stem = path.basename(decoded, path.extname(decoded)).replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "file";
  for (let i = 1; ; i++) {
    const name = i === 1 ? `${stem}${ext}` : `${stem}-${i}${ext}`;
    const full = path.join(dir, name);
    if (!reserved.has(full) && !fs.existsSync(full)) {
      reserved.add(full);
      return name;
    }
  }
}

const upload = multer({
  storage: multer.diskStorage({
    destination: (req, _file, cb) => {
      const dir = imagesDir(Number(req.params.id));
      fs.mkdirSync(dir, { recursive: true });
      cb(null, dir);
    },
    filename: (req, file, cb) => cb(null, uniqueName(imagesDir(Number(req.params.id)), file.originalname)),
  }),
  fileFilter: (req, file, cb) => {
    const ok = mediaTypeForName(file.originalname) !== null;
    if (!ok) ((req as any).skipped ??= []).push(file.originalname);
    cb(null, ok);
  },
  limits: { fileSize: 8 * 1024 ** 3, files: 64 },
});

function sendProjectFile(res: Response, root: string, relative: string, opts: { immutable?: boolean; download?: boolean } = {}) {
  const file = safeJoin(root, relative);
  if (!file || !fs.existsSync(file) || !fs.statSync(file).isFile()) {
    return res.status(404).json({ error: "File not found" });
  }
  if (opts.download) res.attachment(path.basename(file));
  res.sendFile(file, { maxAge: opts.immutable ? "30d" : 0, immutable: opts.immutable });
}

export function registerRoutes(app: Express) {
  // ---- Engine -------------------------------------------------------------
  app.get("/api/engine", async (_req, res) => {
    res.json(await engineStatus());
  });

  app.post("/api/engine/install", async (_req, res) => {
    startInstall();
    res.json(await engineStatus());
  });

  // ---- Projects -----------------------------------------------------------
  app.get("/api/projects", (_req, res) => {
    res.json(storage.getProjects());
  });

  app.get("/api/projects/:id", (req, res) => {
    const id = idParam(req);
    const project = id && storage.getProject(id);
    if (!project) return res.status(404).json({ error: "Project not found" });
    res.json(project);
  });

  app.post("/api/projects", (req, res) => {
    const parsed = projectInputSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A project needs a name." });
    res.json(storage.createProject({ ...parsed.data, createdAt: now() }));
  });

  app.patch("/api/projects/:id", (req, res) => {
    const id = idParam(req);
    const parsed = projectInputSchema.partial().safeParse(req.body);
    if (!id || !parsed.success) return res.status(400).json({ error: "Invalid project update" });
    const project = storage.updateProject(id, parsed.data);
    if (!project) return res.status(404).json({ error: "Project not found" });
    res.json(project);
  });

  app.delete("/api/projects/:id", async (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(400).json({ error: "Invalid project" });
    jobs.cancelProject(id);
    // Free any copies NodeODM still holds for this project.
    for (const p of storage.getProcessingsByProject(id)) {
      if (p.nodeodmUuid && p.status !== "complete") void nodeodm.removeTask(p.nodeodmUuid).catch(() => {});
    }
    storage.deleteProject(id);
    await fs.promises.rm(projectDir(id), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 }).catch(() => {});
    res.json({ ok: true });
  });

  // ---- Uploads ------------------------------------------------------------
  app.get("/api/projects/:id/uploads", (req, res) => {
    const id = idParam(req);
    res.json(id ? storage.getUploadsByProject(id) : []);
  });

  app.post(
    "/api/projects/:id/uploads",
    (req, res, next) => {
      const id = idParam(req);
      if (!id || !storage.getProject(id)) return res.status(404).json({ error: "Project not found" });
      next();
    },
    upload.array("files", 64),
    async (req, res) => {
      const projectId = Number(req.params.id);
      const files = (req.files as Express.Multer.File[]) ?? [];
      const thumbs = thumbsDir(projectId);
      fs.mkdirSync(thumbs, { recursive: true });

      const rows: InsertUpload[] = await Promise.all(
        files.map(async (file) => {
          reserved.delete(file.path);
          const kind = mediaTypeForName(file.filename)!;
          const base: InsertUpload = {
            projectId,
            filename: file.filename,
            originalName: Buffer.from(file.originalname, "latin1").toString("utf8"),
            mimeType: file.mimetype,
            size: file.size,
            type: kind,
            createdAt: now(),
          };
          if (kind !== "photo") return base;
          const [info] = await Promise.all([
            inspectImage(file.path),
            makeThumbnail(file.path, path.join(thumbs, `${file.filename}.webp`)),
          ]);
          return {
            ...base,
            type: info.isPanorama ? "panorama" : "photo",
            lat: info.lat,
            lng: info.lng,
            altitude: info.altitude,
            width: info.width,
            height: info.height,
            takenAt: info.takenAt,
          };
        }),
      );

      const created = storage.createUploads(rows);
      storage.refreshProjectStats(projectId);
      res.json({ created, skipped: ((req as any).skipped as string[] | undefined) ?? [] });
    },
  );

  app.delete("/api/uploads/:id", async (req, res) => {
    const id = idParam(req);
    const record = id && storage.getUpload(id);
    if (record) {
      await fs.promises.rm(path.join(imagesDir(record.projectId), record.filename), { force: true });
      await fs.promises.rm(path.join(thumbsDir(record.projectId), `${record.filename}.webp`), { force: true });
      storage.deleteUpload(record.id);
      storage.refreshProjectStats(record.projectId);
    }
    res.json({ ok: true });
  });

  app.get("/api/projects/:id/thumb/:filename", (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).end();
    sendProjectFile(res, thumbsDir(id), `${req.params.filename}.webp`, { immutable: true });
  });

  app.get("/api/projects/:id/image/:filename", (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).end();
    sendProjectFile(res, imagesDir(id), req.params.filename, { immutable: true });
  });

  // ---- Processing ---------------------------------------------------------
  app.get("/api/projects/:id/processings", (req, res) => {
    const id = idParam(req);
    res.json(id ? storage.getProcessingsByProject(id) : []);
  });

  app.post("/api/projects/:id/process", async (req, res) => {
    const id = idParam(req);
    const parsed = processInputSchema.safeParse(req.body ?? {});
    if (!id || !storage.getProject(id)) return res.status(404).json({ error: "Project not found" });
    if (!parsed.success) return res.status(400).json({ error: "Invalid processing settings" });
    if (jobs.isBusy(id)) return res.status(409).json({ error: "This project is already processing." });
    if (!(await activeEngine())) {
      return res.status(503).json({ error: "The processing engine is not installed yet." });
    }
    const uploads = storage.getUploadsByProject(id);
    const photos = uploads.filter((u) => u.type === "photo" || u.type === "panorama").length;
    if (photos < 3 && !uploads.some((u) => u.type === "video")) {
      return res.status(400).json({ error: "Add at least 3 overlapping photos (or a video) before processing." });
    }

    const { quality, outputType, resume } = parsed.data;
    const processing = storage.createProcessing({ projectId: id, status: "queued", quality, outputType, createdAt: now() });
    jobs.enqueue(processing, resume);
    res.json(processing);
  });

  app.post("/api/processings/:id/cancel", (req, res) => {
    const id = idParam(req);
    res.json({ ok: !!id && jobs.cancel(id) });
  });

  /** Tail of the engine console. Pass the returned offset back to get only new text. */
  app.get("/api/processings/:id/log", async (req, res) => {
    const id = idParam(req);
    const proc = id && storage.getProcessing(id);
    if (!proc) return res.status(404).json({ error: "Not found" });
    const file = logPath(proc.projectId, proc.id);
    try {
      const { size } = await fs.promises.stat(file);
      const requested = Number(req.query.offset);
      const maxChunk = 256 * 1024;
      let start = Number.isInteger(requested) && requested >= 0 && requested <= size ? requested : Math.max(0, size - 64 * 1024);
      if (size - start > maxChunk) start = size - maxChunk;
      const handle = await fs.promises.open(file, "r");
      try {
        const buf = Buffer.alloc(size - start);
        await handle.read(buf, 0, buf.length, start);
        res.json({ text: buf.toString("utf8"), offset: size });
      } finally {
        await handle.close();
      }
    } catch {
      res.json({ text: "", offset: 0 });
    }
  });

  // ---- Results ------------------------------------------------------------
  app.get("/api/projects/:id/outputs", (req, res) => {
    const id = idParam(req);
    if (!id) return res.status(404).json({ error: "Project not found" });
    res.json(outputManifest(id));
  });

  app.get("/api/projects/:id/out/*file", (req, res) => {
    const id = idParam(req);
    const parts = (req.params as unknown as { file: string[] }).file;
    if (!id || !Array.isArray(parts) || !OUTPUT_DIRS.includes(parts[0])) {
      return res.status(404).json({ error: "File not found" });
    }
    // Results are replaced by a re-run, so let the browser revalidate instead of pinning them.
    sendProjectFile(res, projectDir(id), parts.join("/"), { download: req.query.download === "1" });
  });
}
