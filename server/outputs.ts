import fs from "fs";
import path from "path";
import type { OutputManifest, TileLayerInfo } from "@shared/schema";
import { projectDir } from "./config";

/** Top-level folders of a project that hold engine results and may be served. */
export const OUTPUT_DIRS = [
  "odm_orthophoto",
  "odm_texturing",
  "odm_texturing_25d",
  "odm_georeferencing",
  "odm_dem",
  "odm_report",
  "orthophoto_tiles",
  "dsm_tiles",
  "dtm_tiles",
];

const numericEntries = (dir: string): number[] => {
  try {
    return fs
      .readdirSync(dir)
      .map((n) => parseInt(n, 10))
      .filter((n) => Number.isInteger(n))
      .sort((a, b) => a - b);
  } catch {
    return [];
  }
};

const tileLng = (x: number, z: number) => (x / 2 ** z) * 360 - 180;
const tileLat = (y: number, z: number) => {
  const n = Math.PI - (2 * Math.PI * y) / 2 ** z;
  return (180 / Math.PI) * Math.atan(Math.sinh(n));
};

/**
 * Describe a gdal2tiles pyramid (TMS row order) so the map can overlay it.
 * Bounds come from the deepest zoom level that is still cheap to list.
 */
function tileLayer(root: string, baseUrl: string, name: string): TileLayerInfo | null {
  const dir = path.join(root, name);
  const zooms = numericEntries(dir);
  if (!zooms.length) return null;

  let z = zooms[0];
  let cols = numericEntries(path.join(dir, String(z)));
  for (const candidate of zooms.slice(1)) {
    const c = numericEntries(path.join(dir, String(candidate)));
    if (!c.length || c.length > 64) break;
    z = candidate;
    cols = c;
  }
  if (!cols.length) return null;

  let minRow = Infinity;
  let maxRow = -Infinity;
  for (const x of cols) {
    const rows = numericEntries(path.join(dir, String(z), String(x)));
    if (!rows.length) continue;
    minRow = Math.min(minRow, rows[0]);
    maxRow = Math.max(maxRow, rows[rows.length - 1]);
  }
  if (!Number.isFinite(minRow)) return null;

  // TMS rows count up from the south; convert to XYZ rows for the latitude math.
  const top = 2 ** z - 1 - maxRow;
  const bottom = 2 ** z - 1 - minRow;
  return {
    url: `${baseUrl}/${name}/{z}/{x}/{y}.png`,
    minZoom: zooms[0],
    maxZoom: zooms[zooms.length - 1],
    tms: true,
    bounds: [
      [tileLat(bottom + 1, z), tileLng(cols[0], z)],
      [tileLat(top, z), tileLng(cols[cols.length - 1] + 1, z)],
    ],
  };
}

const DOWNLOADS: { key: string; label: string; file: string }[] = [
  { key: "orthophoto", label: "Orthophoto (GeoTIFF)", file: "odm_orthophoto/odm_orthophoto.tif" },
  { key: "dsm", label: "Surface model DSM (GeoTIFF)", file: "odm_dem/dsm.tif" },
  { key: "dtm", label: "Terrain model DTM (GeoTIFF)", file: "odm_dem/dtm.tif" },
  { key: "pointcloud", label: "Point cloud (LAZ)", file: "odm_georeferencing/odm_georeferenced_model.laz" },
  { key: "model", label: "Textured 3D model (GLB)", file: "odm_texturing/odm_textured_model_geo.glb" },
  { key: "report", label: "Quality report (PDF)", file: "odm_report/report.pdf" },
];

export function outputManifest(projectId: number): OutputManifest {
  const root = projectDir(projectId);
  const baseUrl = `/api/projects/${projectId}/out`;
  const exists = (rel: string) => fs.existsSync(path.join(root, rel));

  let model: OutputManifest["model"] = null;
  for (const folder of ["odm_texturing", "odm_texturing_25d"]) {
    const base = `${folder}/odm_textured_model_geo`;
    if (exists(`${base}.glb`)) {
      model = { format: "glb", url: `${baseUrl}/${base}.glb` };
      break;
    }
    if (exists(`${base}.obj`)) {
      model = { format: "obj", url: `${baseUrl}/${base}.obj`, mtlUrl: exists(`${base}.mtl`) ? `${baseUrl}/${base}.mtl` : null };
      break;
    }
  }

  const downloads = DOWNLOADS.flatMap((d) => {
    try {
      const size = fs.statSync(path.join(root, d.file)).size;
      return [{ key: d.key, label: d.label, url: `${baseUrl}/${d.file}?download=1`, size }];
    } catch {
      return [];
    }
  });

  return {
    model,
    ortho: tileLayer(root, baseUrl, "orthophoto_tiles"),
    dsm: tileLayer(root, baseUrl, "dsm_tiles"),
    dtm: tileLayer(root, baseUrl, "dtm_tiles"),
    downloads,
  };
}
