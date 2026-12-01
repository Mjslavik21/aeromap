import { sqliteTable, text, integer, real, index } from "drizzle-orm/sqlite-core";
import { z } from "zod";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  description: text("description"),
  location: text("location"),
  lat: real("lat"),
  lng: real("lng"),
  imageCount: integer("image_count").notNull().default(0),
  createdAt: text("created_at").notNull(),
});

export const uploads = sqliteTable(
  "uploads",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id").notNull(),
    filename: text("filename").notNull(),
    originalName: text("original_name").notNull(),
    mimeType: text("mime_type").notNull(),
    size: integer("size").notNull(),
    type: text("type").notNull(), // photo | panorama | video | telemetry
    lat: real("lat"),
    lng: real("lng"),
    altitude: real("altitude"),
    width: integer("width"),
    height: integer("height"),
    takenAt: text("taken_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("uploads_project_idx").on(t.projectId)],
);

export const processings = sqliteTable(
  "processings",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    projectId: integer("project_id").notNull(),
    status: text("status").notNull().default("queued"), // queued | running | complete | failed | canceled
    stage: text("stage"), // engine pipeline stage key, see PIPELINE_STEPS
    progress: integer("progress").notNull().default(0),
    quality: text("quality").notNull().default("balanced"),
    outputType: text("output_type").notNull().default("full"), // full | map
    engine: text("engine"), // native | nodeodm
    nodeodmUuid: text("nodeodm_uuid"),
    error: text("error"),
    startedAt: text("started_at"),
    completedAt: text("completed_at"),
    createdAt: text("created_at").notNull(),
  },
  (t) => [index("processings_project_idx").on(t.projectId)],
);

export type Project = typeof projects.$inferSelect & { cover?: string | null };
export type InsertProject = typeof projects.$inferInsert;
export type Upload = typeof uploads.$inferSelect;
export type InsertUpload = typeof uploads.$inferInsert;
export type Processing = typeof processings.$inferSelect;
export type InsertProcessing = typeof processings.$inferInsert;

export const QUALITIES = ["fast", "balanced", "high", "ultra"] as const;
export type Quality = (typeof QUALITIES)[number];
export const OUTPUT_TYPES = ["full", "map"] as const;
export type OutputType = (typeof OUTPUT_TYPES)[number];

export const projectInputSchema = z.object({
  name: z.string().trim().min(1).max(200),
  description: z.string().max(2000).nullish(),
  location: z.string().max(200).nullish(),
});

export const processInputSchema = z.object({
  quality: z.enum(QUALITIES).default("balanced"),
  outputType: z.enum(OUTPUT_TYPES).default("full"),
  resume: z.boolean().default(false),
});

/** Steps shown in the UI, each covering one or more engine stages. */
export const PIPELINE_STEPS = [
  { key: "prepare", label: "Prepare", stages: ["uploading", "dataset", "split", "merge"] },
  { key: "align", label: "Align", stages: ["opensfm"] },
  { key: "dense", label: "Dense cloud", stages: ["openmvs", "odm_filterpoints"] },
  { key: "mesh", label: "Mesh", stages: ["odm_meshing"] },
  { key: "texture", label: "Texture", stages: ["mvs_texturing"] },
  { key: "terrain", label: "Georeference", stages: ["odm_georeferencing", "odm_dem"] },
  { key: "ortho", label: "Orthophoto", stages: ["odm_orthophoto"] },
  { key: "finish", label: "Finish", stages: ["odm_report", "odm_postprocess", "downloading"] },
] as const;

export interface EngineStatus {
  state: "ready" | "missing" | "installing" | "error";
  kind: "native" | "nodeodm" | null;
  version: string | null;
  location: string | null;
  gpu: string | null;
  message: string;
  /** How the app can set the engine up by itself on this machine, if at all. */
  autoInstall: "native" | "docker" | null;
  install: { phase: string; percent: number | null; error: string | null } | null;
}

export interface TileLayerInfo {
  url: string; // template with {z}/{x}/{y}
  minZoom: number;
  maxZoom: number;
  bounds: [[number, number], [number, number]]; // [[south, west], [north, east]]
  tms: boolean;
}

export interface OutputManifest {
  model:
    | { format: "glb"; url: string }
    | { format: "obj"; url: string; mtlUrl: string | null }
    | null;
  ortho: TileLayerInfo | null;
  dsm: TileLayerInfo | null;
  dtm: TileLayerInfo | null;
  downloads: { key: string; label: string; url: string; size: number }[];
}
