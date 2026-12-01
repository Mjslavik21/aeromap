import {
  type Project, type InsertProject, projects,
  type Upload, type InsertUpload, uploads,
  type Processing, type InsertProcessing, processings,
} from "@shared/schema";
import { drizzle } from "drizzle-orm/better-sqlite3";
import Database from "better-sqlite3";
import { eq, desc, inArray, sql } from "drizzle-orm";
import { DB_PATH } from "./config";

const sqlite = new Database(DB_PATH);
sqlite.pragma("journal_mode = WAL");
sqlite.pragma("synchronous = NORMAL");

// The app creates its own schema so it runs with no setup step.
sqlite.exec(`
  CREATE TABLE IF NOT EXISTS projects (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT NOT NULL,
    description TEXT,
    location TEXT,
    lat REAL,
    lng REAL,
    image_count INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    filename TEXT NOT NULL,
    original_name TEXT NOT NULL,
    mime_type TEXT NOT NULL,
    size INTEGER NOT NULL,
    type TEXT NOT NULL,
    lat REAL,
    lng REAL,
    altitude REAL,
    width INTEGER,
    height INTEGER,
    taken_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS uploads_project_idx ON uploads(project_id);
  CREATE TABLE IF NOT EXISTS processings (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    project_id INTEGER NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    stage TEXT,
    progress INTEGER NOT NULL DEFAULT 0,
    quality TEXT NOT NULL DEFAULT 'balanced',
    output_type TEXT NOT NULL DEFAULT 'full',
    engine TEXT,
    nodeodm_uuid TEXT,
    error TEXT,
    started_at TEXT,
    completed_at TEXT,
    created_at TEXT NOT NULL
  );
  CREATE INDEX IF NOT EXISTS processings_project_idx ON processings(project_id);
`);

const db = drizzle(sqlite);

export const storage = {
  getProjects(): Project[] {
    return db
      .select({
        id: projects.id,
        name: projects.name,
        description: projects.description,
        location: projects.location,
        lat: projects.lat,
        lng: projects.lng,
        imageCount: projects.imageCount,
        createdAt: projects.createdAt,
        cover: sql<string | null>`(
          SELECT filename FROM uploads
          WHERE uploads.project_id = projects.id AND uploads.type IN ('photo', 'panorama')
          ORDER BY uploads.id LIMIT 1
        )`,
      })
      .from(projects)
      .orderBy(desc(projects.createdAt))
      .all();
  },
  getProject(id: number): Project | undefined {
    return db.select().from(projects).where(eq(projects.id, id)).get();
  },
  createProject(data: InsertProject): Project {
    return db.insert(projects).values(data).returning().get();
  },
  updateProject(id: number, data: Partial<InsertProject>): Project | undefined {
    return db.update(projects).set(data).where(eq(projects.id, id)).returning().get();
  },
  deleteProject(id: number): void {
    sqlite.transaction(() => {
      db.delete(uploads).where(eq(uploads.projectId, id)).run();
      db.delete(processings).where(eq(processings.projectId, id)).run();
      db.delete(projects).where(eq(projects.id, id)).run();
    })();
  },

  getUploadsByProject(projectId: number): Upload[] {
    return db.select().from(uploads).where(eq(uploads.projectId, projectId)).orderBy(uploads.id).all();
  },
  getUpload(id: number): Upload | undefined {
    return db.select().from(uploads).where(eq(uploads.id, id)).get();
  },
  createUploads(rows: InsertUpload[]): Upload[] {
    if (!rows.length) return [];
    return sqlite.transaction(() => rows.map((r) => db.insert(uploads).values(r).returning().get()))();
  },
  deleteUpload(id: number): void {
    db.delete(uploads).where(eq(uploads.id, id)).run();
  },
  /** Recount files and, if the project has no position yet, centre it on its photos. */
  refreshProjectStats(projectId: number): void {
    const row = sqlite
      .prepare(
        `SELECT COUNT(*) AS n, AVG(lat) AS lat, AVG(lng) AS lng
         FROM uploads WHERE project_id = ? AND type != 'telemetry'`,
      )
      .get(projectId) as { n: number; lat: number | null; lng: number | null };
    db.update(projects)
      .set({ imageCount: row.n, lat: row.lat, lng: row.lng })
      .where(eq(projects.id, projectId))
      .run();
  },

  getProcessingsByProject(projectId: number): Processing[] {
    return db.select().from(processings).where(eq(processings.projectId, projectId)).orderBy(desc(processings.id)).all();
  },
  getProcessing(id: number): Processing | undefined {
    return db.select().from(processings).where(eq(processings.id, id)).get();
  },
  getUnfinishedProcessings(): Processing[] {
    return db.select().from(processings).where(inArray(processings.status, ["queued", "running"])).orderBy(processings.id).all();
  },
  createProcessing(data: InsertProcessing): Processing {
    return db.insert(processings).values(data).returning().get();
  },
  updateProcessing(id: number, data: Partial<InsertProcessing>): Processing | undefined {
    return db.update(processings).set(data).where(eq(processings.id, id)).returning().get();
  },
};
