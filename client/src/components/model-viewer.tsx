import { useEffect, useRef, useState } from "react";
import * as THREE from "three";
import { OrbitControls } from "three/examples/jsm/controls/OrbitControls.js";
import { GLTFLoader } from "three/examples/jsm/loaders/GLTFLoader.js";
import { DRACOLoader } from "three/examples/jsm/loaders/DRACOLoader.js";
import { OBJLoader } from "three/examples/jsm/loaders/OBJLoader.js";
import { MTLLoader } from "three/examples/jsm/loaders/MTLLoader.js";
import type { OutputManifest } from "@shared/schema";
import { API_BASE } from "@/lib/queryClient";
import { Button } from "@/components/ui/button";
import { Loader2, RotateCcw, Grid3X3, Box } from "lucide-react";

type Model = NonNullable<OutputManifest["model"]>;

async function loadModel(model: Model, onProgress: (fraction: number | null) => void): Promise<THREE.Object3D> {
  const progress = (e: ProgressEvent) => onProgress(e.lengthComputable ? e.loaded / e.total : null);
  const url = `${API_BASE}${model.url}`;
  if (model.format === "glb") {
    const draco = new DRACOLoader().setDecoderPath("./draco/");
    try {
      const gltf = await new GLTFLoader().setDRACOLoader(draco).loadAsync(url, progress);
      return gltf.scene;
    } finally {
      draco.dispose();
    }
  }
  const objLoader = new OBJLoader();
  if (model.mtlUrl) {
    const materials = await new MTLLoader().loadAsync(`${API_BASE}${model.mtlUrl}`);
    materials.preload();
    objLoader.setMaterials(materials);
  }
  return objLoader.loadAsync(url, progress);
}

function disposeObject(root: THREE.Object3D) {
  root.traverse((node) => {
    const mesh = node as THREE.Mesh;
    mesh.geometry?.dispose();
    const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value instanceof THREE.Texture) value.dispose();
      }
      material.dispose();
    }
  });
}

/**
 * Viewer for the textured mesh. The scene is drawn only when something changes
 * (camera move, resize, load), so an idle viewer uses no GPU.
 */
export function ModelViewer({ model }: { model: Model }) {
  const containerRef = useRef<HTMLDivElement>(null);
  const apiRef = useRef<{ reset: () => void; setWireframe: (on: boolean) => void; setFlat: (on: boolean) => void } | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [progress, setProgress] = useState<number | null>(null);
  const [wireframe, setWireframe] = useState(false);
  const [untextured, setUntextured] = useState(false);
  const [stats, setStats] = useState<{ triangles: number } | null>(null);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    let disposed = false;

    const scene = new THREE.Scene();
    scene.background = new THREE.Color(0x15181d);
    scene.add(new THREE.HemisphereLight(0xffffff, 0x556070, 2.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.2);
    sun.position.set(1, 2, 1.5);
    scene.add(sun);

    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 10000);
    const renderer = new THREE.WebGLRenderer({ antialias: true, powerPreference: "high-performance" });
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
    renderer.outputColorSpace = THREE.SRGBColorSpace;
    container.appendChild(renderer.domElement);

    const controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.12;
    controls.maxPolarAngle = Math.PI * 0.95;

    let frame = 0;
    const render = () => {
      frame = 0;
      // Damping keeps emitting "change" until the motion settles, which schedules the next frame.
      controls.update();
      renderer.render(scene, camera);
    };
    const requestRender = () => {
      if (!frame && !disposed) frame = requestAnimationFrame(render);
    };
    controls.addEventListener("change", requestRender);

    const resize = () => {
      const w = container.clientWidth || 1;
      const h = container.clientHeight || 1;
      camera.aspect = w / h;
      camera.updateProjectionMatrix();
      renderer.setSize(w, h);
      requestRender();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(container);
    resize();

    let root: THREE.Object3D | null = null;
    let radius = 10;
    const originalMaterials = new Map<THREE.Mesh, THREE.Material | THREE.Material[]>();
    const flatMaterial = new THREE.MeshStandardMaterial({ color: 0xb8c0cc, roughness: 0.85, flatShading: true });

    const resetView = () => {
      controls.target.set(0, 0, 0);
      camera.position.set(radius * 0.9, radius * 0.8, radius * 0.9);
      camera.near = radius / 1000;
      camera.far = radius * 100;
      camera.updateProjectionMatrix();
      controls.minDistance = radius / 200;
      controls.maxDistance = radius * 20;
      controls.update();
      requestRender();
    };

    apiRef.current = {
      reset: resetView,
      setWireframe(on) {
        root?.traverse((node) => {
          const mesh = node as THREE.Mesh;
          const materials = Array.isArray(mesh.material) ? mesh.material : mesh.material ? [mesh.material] : [];
          for (const m of materials) (m as THREE.MeshStandardMaterial).wireframe = on;
        });
        flatMaterial.wireframe = on;
        requestRender();
      },
      setFlat(on) {
        root?.traverse((node) => {
          const mesh = node as THREE.Mesh;
          if (!mesh.isMesh) return;
          if (!originalMaterials.has(mesh)) originalMaterials.set(mesh, mesh.material);
          mesh.material = on ? flatMaterial : originalMaterials.get(mesh)!;
        });
        requestRender();
      },
    };

    setStatus("loading");
    setProgress(null);
    loadModel(model, (f) => !disposed && setProgress(f))
      .then((object) => {
        if (disposed) return disposeObject(object);
        root = object;

        // Survey outputs are Z-up; three.js is Y-up.
        const pivot = new THREE.Group();
        pivot.rotation.x = -Math.PI / 2;
        pivot.add(object);
        const box = new THREE.Box3().setFromObject(pivot);
        const center = box.getCenter(new THREE.Vector3());
        const wrapper = new THREE.Group();
        wrapper.add(pivot);
        wrapper.position.sub(center);
        scene.add(wrapper);
        radius = Math.max(box.getSize(new THREE.Vector3()).length() / 2, 0.001);

        let triangles = 0;
        const anisotropy = renderer.capabilities.getMaxAnisotropy();
        object.traverse((node) => {
          const mesh = node as THREE.Mesh;
          if (!mesh.isMesh) return;
          const geom = mesh.geometry;
          triangles += (geom.index ? geom.index.count : geom.attributes.position.count) / 3;
          const materials = Array.isArray(mesh.material) ? mesh.material : [mesh.material];
          for (const m of materials) {
            const map = (m as THREE.MeshStandardMaterial).map;
            if (map) {
              map.anisotropy = anisotropy;
              map.colorSpace = THREE.SRGBColorSpace;
            }
          }
        });
        setStats({ triangles: Math.round(triangles) });
        setStatus("ready");
        resetView();
      })
      .catch((err) => {
        console.error("Model load failed", err);
        if (!disposed) setStatus("error");
      });

    return () => {
      disposed = true;
      apiRef.current = null;
      cancelAnimationFrame(frame);
      ro.disconnect();
      controls.dispose();
      if (root) disposeObject(root);
      flatMaterial.dispose();
      renderer.dispose();
      renderer.forceContextLoss();
      renderer.domElement.remove();
    };
  }, [model.url, model.format]);

  return (
    <div className="w-full h-full relative bg-[#15181d]" data-testid="model-viewer">
      <div ref={containerRef} className="absolute inset-0 cursor-grab active:cursor-grabbing" />

      {status === "loading" && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/70 text-sm pointer-events-none">
          <Loader2 className="w-6 h-6 animate-spin" />
          Loading model{progress != null ? ` ${Math.round(progress * 100)}%` : "…"}
        </div>
      )}
      {status === "error" && (
        <div className="absolute inset-0 flex items-center justify-center text-sm text-red-300">
          The 3D model could not be loaded.
        </div>
      )}

      {status === "ready" && (
        <>
          <div className="absolute top-3 right-3 flex gap-1.5">
            <Button size="sm" variant="secondary" className="h-8" onClick={() => apiRef.current?.reset()} title="Reset view">
              <RotateCcw className="w-4 h-4" />
            </Button>
            <Button
              size="sm"
              variant={untextured ? "default" : "secondary"}
              className="h-8"
              title="Show geometry without texture"
              onClick={() => {
                apiRef.current?.setFlat(!untextured);
                setUntextured(!untextured);
              }}
            >
              <Box className="w-4 h-4" />
            </Button>
            <Button
              size="sm"
              variant={wireframe ? "default" : "secondary"}
              className="h-8"
              title="Wireframe"
              onClick={() => {
                apiRef.current?.setWireframe(!wireframe);
                setWireframe(!wireframe);
              }}
            >
              <Grid3X3 className="w-4 h-4" />
            </Button>
          </div>
          <div className="absolute bottom-3 left-3 text-xs text-white/50 pointer-events-none">
            Drag to orbit · Right-drag to pan · Scroll to zoom
          </div>
          {stats && (
            <div className="absolute bottom-3 right-3 text-xs font-mono text-white/50 pointer-events-none tabular-nums">
              {stats.triangles.toLocaleString()} triangles
            </div>
          )}
        </>
      )}
    </div>
  );
}

export default ModelViewer;
