import { useEffect, useRef, useState } from "react";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import type { Upload, Project, OutputManifest, TileLayerInfo } from "@shared/schema";
import { API_BASE } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { MapPin, Ruler, Square, X, Check } from "lucide-react";

interface MapViewerProps {
  uploads: Upload[];
  project: Project;
  outputs?: OutputManifest;
}

const BASEMAP_KEY = "aeromap.basemap";
type MeasureMode = "distance" | "area";

const MAX_ZOOM = 24;

function resultLayer(info: TileLayerInfo): L.TileLayer {
  return L.tileLayer(`${API_BASE}${info.url}`, {
    tms: info.tms,
    bounds: info.bounds,
    minNativeZoom: info.minZoom,
    maxNativeZoom: info.maxZoom,
    maxZoom: MAX_ZOOM,
  });
}

/** Area of a polygon on the sphere, in square metres. */
function geodesicArea(points: L.LatLng[]): number {
  const R = 6378137;
  const rad = Math.PI / 180;
  let sum = 0;
  for (let i = 0; i < points.length; i++) {
    const a = points[i];
    const b = points[(i + 1) % points.length];
    sum += (b.lng - a.lng) * rad * (2 + Math.sin(a.lat * rad) + Math.sin(b.lat * rad));
  }
  return Math.abs((sum * R * R) / 2);
}

function formatDistance(m: number) {
  return m >= 1000 ? `${(m / 1000).toFixed(2)} km (${(m / 1609.344).toFixed(2)} mi)` : `${m.toFixed(1)} m (${(m * 3.28084).toFixed(0)} ft)`;
}
function formatArea(m2: number) {
  return m2 >= 10000
    ? `${(m2 / 10000).toFixed(2)} ha (${(m2 / 4046.856).toFixed(2)} acres)`
    : `${m2.toFixed(0)} m² (${(m2 * 10.7639).toFixed(0)} ft²)`;
}

export function MapViewer({ uploads, project, outputs }: MapViewerProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const mapRef = useRef<L.Map | null>(null);
  const controlRef = useRef<L.Control.Layers | null>(null);
  const photoLayerRef = useRef<L.LayerGroup | null>(null);
  const resultLayersRef = useRef<L.Layer[]>([]);
  const measureLayerRef = useRef<L.LayerGroup | null>(null);
  const measurePointsRef = useRef<L.LatLng[]>([]);
  const fittedRef = useRef<"none" | "photos" | "result">("none");

  const [measureMode, setMeasureMode] = useState<MeasureMode | null>(null);
  const [measureText, setMeasureText] = useState<string | null>(null);

  const located = uploads.filter((u) => u.lat != null && u.lng != null);

  // Create the map once.
  useEffect(() => {
    if (!containerRef.current) return;
    const map = L.map(containerRef.current, {
      center: [project.lat ?? 20, project.lng ?? 0],
      zoom: project.lat != null ? 16 : 2,
      maxZoom: MAX_ZOOM,
      preferCanvas: true,
    });
    // Offline by default: nothing outside this computer is contacted unless an online basemap is chosen.
    const bases: Record<string, L.Layer> = {
      "No basemap (offline)": L.layerGroup(),
      "Satellite (online)": L.tileLayer(
        "https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}",
        { maxNativeZoom: 19, maxZoom: MAX_ZOOM, attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics" },
      ),
      "Streets (online)": L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
        maxNativeZoom: 19,
        maxZoom: MAX_ZOOM,
        attribution: "&copy; OpenStreetMap contributors",
      }),
    };
    let saved: string | null = null;
    try {
      saved = localStorage.getItem(BASEMAP_KEY);
    } catch {
      // storage unavailable: stay offline
    }
    (bases[saved ?? ""] ?? bases["No basemap (offline)"]).addTo(map);
    map.on("baselayerchange", (e) => {
      try {
        localStorage.setItem(BASEMAP_KEY, e.name);
      } catch {
        // not remembered, nothing else to do
      }
    });
    controlRef.current = L.control.layers(bases, {}, { position: "topright" }).addTo(map);
    L.control.scale({ position: "bottomleft" }).addTo(map);
    photoLayerRef.current = L.layerGroup().addTo(map);
    controlRef.current.addOverlay(photoLayerRef.current, "Photo positions");
    measureLayerRef.current = L.layerGroup().addTo(map);
    mapRef.current = map;

    const ro = new ResizeObserver(() => map.invalidateSize());
    ro.observe(containerRef.current);
    return () => {
      ro.disconnect();
      map.remove();
      mapRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Photo positions from EXIF GPS.
  useEffect(() => {
    const map = mapRef.current;
    const layer = photoLayerRef.current;
    if (!map || !layer) return;
    layer.clearLayers();
    for (const u of located) {
      const marker = L.circleMarker([u.lat!, u.lng!], {
        radius: 4,
        weight: 1,
        color: "#ffffff",
        fillColor: "#06b6d4",
        fillOpacity: 0.9,
      });
      marker.bindPopup(() => {
        const el = document.createElement("div");
        el.style.width = "180px";
        const img = document.createElement("img");
        img.src = `${API_BASE}/api/projects/${u.projectId}/thumb/${encodeURIComponent(u.filename)}`;
        img.style.cssText = "width:100%;border-radius:4px;display:block;margin-bottom:4px";
        const label = document.createElement("div");
        label.textContent = u.originalName + (u.altitude != null ? ` · ${u.altitude.toFixed(0)} m` : "");
        label.style.fontSize = "11px";
        el.append(img, label);
        return el;
      });
      marker.addTo(layer);
    }
    if (located.length && fittedRef.current === "none") {
      map.fitBounds(L.latLngBounds(located.map((u) => [u.lat!, u.lng!] as [number, number])).pad(0.2), { maxZoom: 19 });
      fittedRef.current = "photos";
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uploads]);

  // Orthophoto and elevation layers from processing results.
  useEffect(() => {
    const map = mapRef.current;
    const control = controlRef.current;
    if (!map || !control) return;
    for (const layer of resultLayersRef.current) {
      control.removeLayer(layer);
      map.removeLayer(layer);
    }
    resultLayersRef.current = [];
    if (!outputs) return;

    const add = (info: TileLayerInfo | null, name: string, visible: boolean) => {
      if (!info) return;
      const layer = resultLayer(info);
      if (visible) layer.addTo(map);
      control.addOverlay(layer, name);
      resultLayersRef.current.push(layer);
    };
    add(outputs.ortho, "Orthophoto", true);
    add(outputs.dsm, "Elevation (surface)", false);
    add(outputs.dtm, "Elevation (terrain)", false);
    photoLayerRef.current?.eachLayer((l) => (l as L.CircleMarker).bringToFront?.());

    const main = outputs.ortho ?? outputs.dsm ?? outputs.dtm;
    if (main && fittedRef.current !== "result") {
      map.fitBounds(main.bounds);
      fittedRef.current = "result";
    }
  }, [outputs]);

  // Measuring: click to add points, finish to keep the result on the map.
  useEffect(() => {
    const map = mapRef.current;
    const layer = measureLayerRef.current;
    if (!map || !layer || !measureMode) return;

    measurePointsRef.current = [];
    layer.clearLayers();
    setMeasureText(measureMode === "distance" ? "Click points along the path" : "Click the corners of the area");
    map.getContainer().style.cursor = "crosshair";
    map.doubleClickZoom.disable();

    const redraw = () => {
      const pts = measurePointsRef.current;
      layer.clearLayers();
      const style = { color: "#f59e0b", weight: 2.5 };
      if (measureMode === "area" && pts.length >= 3) {
        L.polygon(pts, { ...style, fillOpacity: 0.15, interactive: false }).addTo(layer);
        setMeasureText(`Area: ${formatArea(geodesicArea(pts))}`);
      } else if (pts.length >= 2) {
        L.polyline(pts, { ...style, interactive: false }).addTo(layer);
        if (measureMode === "distance") {
          let total = 0;
          for (let i = 1; i < pts.length; i++) total += pts[i - 1].distanceTo(pts[i]);
          setMeasureText(`Distance: ${formatDistance(total)}`);
        }
      }
      for (const p of pts) {
        L.circleMarker(p, { radius: 4, color: "#f59e0b", fillColor: "#ffffff", fillOpacity: 1, weight: 2, interactive: false }).addTo(layer);
      }
    };
    const onClick = (e: L.LeafletMouseEvent) => {
      measurePointsRef.current.push(e.latlng);
      redraw();
    };
    map.on("click", onClick);
    return () => {
      map.off("click", onClick);
      map.getContainer().style.cursor = "";
      map.doubleClickZoom.enable();
    };
  }, [measureMode]);

  const clearMeasure = () => {
    setMeasureMode(null);
    setMeasureText(null);
    measureLayerRef.current?.clearLayers();
  };

  const hasContent = located.length > 0 || !!outputs?.ortho;

  return (
    <div className="relative w-full h-full" data-testid="map-viewer">
      <div ref={containerRef} className="absolute inset-0" />

      <div className="absolute top-3 left-14 z-[1000] flex items-center gap-1.5">
        <Button
          size="sm"
          variant={measureMode === "distance" ? "default" : "secondary"}
          className="h-8 shadow"
          onClick={() => setMeasureMode("distance")}
          data-testid="button-measure-distance"
        >
          <Ruler className="w-4 h-4 mr-1.5" /> Distance
        </Button>
        <Button
          size="sm"
          variant={measureMode === "area" ? "default" : "secondary"}
          className="h-8 shadow"
          onClick={() => setMeasureMode("area")}
          data-testid="button-measure-area"
        >
          <Square className="w-4 h-4 mr-1.5" /> Area
        </Button>
        {measureText && (
          <div className="flex items-center gap-1 bg-background/95 rounded-md shadow pl-3 pr-1 h-8 text-xs font-medium tabular-nums">
            {measureText}
            {measureMode && (
              <button className="p-1 rounded hover:bg-accent" onClick={() => setMeasureMode(null)} title="Finish">
                <Check className="w-3.5 h-3.5" />
              </button>
            )}
            <button className="p-1 rounded hover:bg-accent" onClick={clearMeasure} title="Clear">
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}
      </div>

      {!hasContent && (
        <div className="absolute inset-x-0 bottom-6 flex justify-center z-[1000] pointer-events-none">
          <div className="flex items-center gap-2 bg-background/90 backdrop-blur rounded-lg px-4 py-2 shadow text-sm text-muted-foreground">
            <MapPin className="w-4 h-4" />
            {uploads.length ? "These files have no GPS position" : "Upload geotagged photos to see them here"}
          </div>
        </div>
      )}
    </div>
  );
}
