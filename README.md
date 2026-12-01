# AeroMap

Turn drone photos into orthophoto maps, elevation models and textured 3D models on your own computer. AeroMap is a local web app that runs [OpenDroneMap](https://www.opendronemap.org/) for you: no account, no upload to a cloud service, no per-map fees.

## Start it

**Windows:** double-click `desktop\start-windows.bat`

**Linux / macOS:** `./desktop/start-linux-mac.sh`

The launcher installs dependencies and builds the app the first time, then opens AeroMap in your browser at http://localhost:5000. The only thing you need beforehand is [Node.js](https://nodejs.org) 20 or newer.

## The processing engine

AeroMap needs OpenDroneMap to do the photogrammetry. The first time you open the app it tells you whether an engine was found:

- **Windows:** click **Install engine**. AeroMap downloads the official OpenDroneMap installer (about 250 MB) and installs it into its own `data\engine` folder. No admin rights and no Docker needed.
- **Linux / macOS:** if Docker is installed, **Install engine** starts a NodeODM container (the GPU image when an NVIDIA card is present). Otherwise install OpenDroneMap yourself and set `ODM_PATH`.

AeroMap uses the first engine it finds, in this order: `ODM_PATH`, its own copy in `data/engine/ODM`, `C:\ODM` (or `/code`, `/opt/ODM`), then a NodeODM server at `NODEODM_URL`.

## What it does

- **Uploads that scale.** Photos go up in small parallel batches with retry, so a 1,000-photo flight does not fail on one bad request. JPG, PNG and TIFF photos; MP4, MOV, LRV and TS video.
- **Reads the flight from the photos.** GPS position, altitude, camera and capture time come from EXIF. Photos appear on the map as soon as they upload, and the grid uses small cached thumbnails.
- **Four quality levels** (Fast, Balanced, High, Ultra) and two output types: **Map only** (orthophoto and elevation, skips the 3D mesh, much faster) or **Full** (adds the textured 3D model).
- **Live progress.** Current stage, percent, and the engine's log as it runs. Jobs can be cancelled, and a failed job resumes from the last finished stage instead of starting over.
- **Survives restarts.** Unfinished jobs are picked up again when AeroMap starts.
- **Map viewer.** Your orthophoto and elevation layers over optional satellite or street basemaps, with distance and area measuring. Basemaps are optional and off by default.
- **3D viewer.** The textured model with orbit controls. It only renders when something changes, so it does not hold the GPU while idle.
- **Downloads.** Orthophoto and elevation GeoTIFFs, point cloud, textured model, and the quality report.
- **GPU acceleration.** With an NVIDIA card, feature extraction and the dense point cloud run on the GPU. On Windows AeroMap moves aside the dummy `nvcuda.dll` that OpenDroneMap ships, which otherwise hides the real driver.
- **Stays awake.** The computer is kept from idle-sleeping while a job runs. Closing the lid or pressing the power button still sleeps it and pauses the job.
- **Large flights.** Above 1,000 photos the job is split into overlapping submodels to keep memory bounded.

## Tips for good results

- 70–80% front overlap and 60–70% side overlap.
- At least 20 photos; 50–200 gives a detailed model of a single site.
- Keep GPS tagging on. Photos without GPS still process, but the result is not georeferenced.
- Even lighting. Avoid long shadows and moving objects.

## Where your data lives

Everything is under the `data` folder next to the app (or `AEROMAP_DATA_DIR`): the database, each project's photos, thumbnails, logs and results, and the engine. Deleting a project in the app removes its files. Back up or move the folder to back up or move AeroMap.

## What needs the internet

Nothing, once the engine is installed. Fonts are bundled, processing is offline, and the map opens with no basemap. Installing the engine is a one-time download.

The map's layer menu offers **Satellite (online)** and **Streets (online)** backgrounds. Choosing one sends map-tile requests to Esri or OpenStreetMap; leave it on **No basemap (offline)** to make no outside connections.

## Settings

| Variable | Default | Purpose |
|----------|---------|---------|
| `PORT` | `5000` | Port AeroMap listens on |
| `AEROMAP_HOST` | `127.0.0.1` | Address to listen on. Set `0.0.0.0` to reach it from other devices on your network; there is no login, so only do this on a network you trust |
| `AEROMAP_DATA_DIR` | `./data` | Where projects, results and the engine are stored |
| `ODM_PATH` | — | Folder of an existing OpenDroneMap install |
| `NODEODM_URL` | `http://localhost:3000` | NodeODM server to use when no native engine is found |
| `AEROMAP_OPEN` | — | Set to `1` to open the browser on start (the launchers do this) |

## Using NodeODM instead

If you would rather run the engine in Docker on any platform:

```bash
docker compose up -d                              # NVIDIA GPU
docker compose -f docker-compose.cpu.yml up -d    # CPU only
```

AeroMap finds it on port 3000 automatically.

## Development

```bash
npm install
npm run dev      # server with hot-reloading client
npm run check    # typecheck
npm run build    # production build into dist/
npm start        # run the production build
```

React, Leaflet and Three.js on the client; Express and SQLite on the server.

## License

AGPL-3.0, the same license as OpenDroneMap.
