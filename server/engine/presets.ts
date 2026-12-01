import os from "os";
import type { Quality, OutputType } from "@shared/schema";

export type OdmOptions = Record<string, string | number | boolean>;

const QUALITY: Record<Quality, OdmOptions> = {
  // Quick look: sparse-ish cloud, small mesh, no report.
  fast: {
    "feature-quality": "medium",
    "pc-quality": "low",
    "mesh-size": 100000,
    "mesh-octree-depth": 10,
    "skip-report": true,
  },
  balanced: {
    "feature-quality": "high",
    "pc-quality": "medium",
    "mesh-size": 200000,
    "mesh-octree-depth": 11,
    dsm: true,
  },
  high: {
    "feature-quality": "high",
    "pc-quality": "high",
    "mesh-size": 400000,
    "mesh-octree-depth": 12,
    "orthophoto-resolution": 2,
    dsm: true,
    dtm: true,
  },
  ultra: {
    "feature-quality": "ultra",
    "pc-quality": "ultra",
    "mesh-size": 800000,
    "mesh-octree-depth": 13,
    "orthophoto-resolution": 1,
    "dem-resolution": 2,
    dsm: true,
    dtm: true,
    "pc-classify": true,
  },
};

export interface OptionContext {
  quality: Quality;
  outputType: OutputType;
  imageCount: number;
  spherical: boolean;
  /** An NVIDIA card with CUDA drivers is present. */
  gpu: boolean;
  /** Option names the installed engine accepts; null if unknown. */
  supported: Set<string> | null;
}

export function buildOptions(ctx: OptionContext): OdmOptions {
  const options: OdmOptions = {
    ...QUALITY[ctx.quality],
    "auto-boundary": true,
    tiles: true, // web map tiles for the built-in map viewer
    "max-concurrency": Math.max(1, os.availableParallelism()),
  };

  if (ctx.outputType === "map") {
    // Orthophoto and elevation only: skip the full 3D mesh and texturing.
    options["skip-3dmodel"] = true;
    if (ctx.quality === "fast") options["fast-orthophoto"] = true;
  } else {
    options.gltf = true; // single-file model for the 3D viewer
    if (ctx.quality === "high" || ctx.quality === "ultra") options["use-3dmesh"] = true;
  }

  if (ctx.spherical) options["camera-lens"] = "spherical";

  // ODM only extracts features on the GPU with plain SIFT (its default, DSPSIFT, is CPU-only).
  // Dense reconstruction uses the GPU on its own; ODM falls back to the CPU if either fails.
  if (ctx.gpu) options["feature-type"] = "sift";

  // Very large flights are split into overlapping submodels to bound memory use.
  if (ctx.imageCount > 1000) {
    options.split = 400;
    options["split-overlap"] = 150;
  }

  if (ctx.supported) {
    for (const name of Object.keys(options)) {
      if (!ctx.supported.has(name)) delete options[name];
    }
  }
  return options;
}

/** Order of ODM pipeline stages and the progress each one starts at. */
export const STAGE_START: Record<string, number> = {
  dataset: 1,
  split: 3,
  merge: 4,
  opensfm: 5,
  openmvs: 35,
  odm_filterpoints: 60,
  odm_meshing: 63,
  mvs_texturing: 72,
  odm_georeferencing: 82,
  odm_dem: 86,
  odm_orthophoto: 92,
  odm_report: 96,
  odm_postprocess: 98,
};

/** Pull the stage name out of an ODM console line such as "[INFO] Running opensfm stage". */
export function stageFromLogLine(line: string): string | null {
  const m = /Running (\w+) stage/.exec(line);
  return m && m[1] in STAGE_START ? m[1] : null;
}

/** Alignment is the longest early stage; these steps inside it keep the progress bar moving. */
const OPENSFM_STEPS: Record<string, number> = {
  detect_features: 6,
  match_features: 13,
  create_tracks: 20,
  reconstruct: 22,
  export_geocoords: 31,
  undistort: 32,
};

export function opensfmStepFromLogLine(line: string): number | null {
  const m = /opensfm["']? (\w+) /.exec(line);
  return m && line.includes("running") ? (OPENSFM_STEPS[m[1]] ?? null) : null;
}
