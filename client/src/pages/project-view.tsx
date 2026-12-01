import { lazy, Suspense, useCallback, useEffect, useRef, useState } from "react";
import { useQuery, useMutation } from "@tanstack/react-query";
import { useRoute, Link } from "wouter";
import { useDropzone } from "react-dropzone";
import {
  ArrowLeft, Upload as UploadIcon, Image, Video, Trash2, Play, Box, Map, Layers, FileImage, Globe,
  ChevronRight, Check, Loader2, Zap, Scale, Sparkles, Crown, ChevronDown, Download, Square,
  RotateCw, Terminal, MapPin, FileText,
} from "lucide-react";
import {
  PIPELINE_STEPS, type Project, type Upload, type Processing, type OutputManifest, type Quality, type OutputType,
} from "@shared/schema";
import { queryClient, apiRequest, API_BASE } from "@/lib/queryClient";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Progress } from "@/components/ui/progress";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Skeleton } from "@/components/ui/skeleton";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { useToast } from "@/hooks/use-toast";
import { MapViewer } from "@/components/map-viewer";
import { EngineBadge, EngineBanner, useEngine } from "@/components/engine-status";

// three.js is large; load it only when a model is actually opened.
const ModelViewer = lazy(() => import("@/components/model-viewer"));

const QUALITY_INFO: Record<Quality, { label: string; hint: string; icon: typeof Zap }> = {
  fast: { label: "Fast", hint: "Quick preview with lower detail", icon: Zap },
  balanced: { label: "Balanced", hint: "Good detail in reasonable time", icon: Scale },
  high: { label: "High", hint: "Fine detail plus terrain model; needs more memory", icon: Sparkles },
  ultra: { label: "Ultra", hint: "Maximum detail and classified point cloud; very slow", icon: Crown },
};
const OUTPUT_INFO: Record<OutputType, { label: string; hint: string }> = {
  full: { label: "Map + 3D model", hint: "Orthophoto, elevation and a textured 3D model" },
  map: { label: "Map only", hint: "Orthophoto and elevation; skips the 3D model, much faster" },
};

const formatSize = (bytes: number) =>
  bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(2)} GB` : `${(bytes / 1024 ** 2).toFixed(1)} MB`;

function formatDuration(startIso: string | null, endIso: string | null) {
  if (!startIso) return null;
  const seconds = Math.max(0, Math.round(((endIso ? Date.parse(endIso) : Date.now()) - Date.parse(startIso)) / 1000));
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  return h ? `${h}h ${m}m` : m ? `${m}m ${seconds % 60}s` : `${seconds}s`;
}

// ---- Uploading ---------------------------------------------------------------

interface UploadProgress {
  loaded: number;
  total: number;
}
interface UploadResult {
  uploaded: number;
  skipped: string[];
  failed: number;
}

function sendBatch(projectId: number, files: File[], onProgress: (loaded: number) => void) {
  return new Promise<{ created: Upload[]; skipped: string[] }>((resolve, reject) => {
    const form = new FormData();
    files.forEach((f) => form.append("files", f));
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE}/api/projects/${projectId}/uploads`);
    xhr.upload.onprogress = (e) => onProgress(e.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(JSON.parse(xhr.responseText));
      else reject(new Error(`Upload failed (${xhr.status})`));
    };
    xhr.onerror = () => reject(new Error("Upload failed"));
    xhr.send(form);
  });
}

/** Send files in small batches, a few at a time, so one hiccup never loses the whole flight. */
async function uploadFiles(projectId: number, files: File[], onProgress: (p: UploadProgress) => void): Promise<UploadResult> {
  const batches: File[][] = [];
  let batch: File[] = [];
  let batchBytes = 0;
  for (const file of files) {
    if (batch.length && (batch.length >= 8 || batchBytes + file.size > 150 * 1024 ** 2)) {
      batches.push(batch);
      batch = [];
      batchBytes = 0;
    }
    batch.push(file);
    batchBytes += file.size;
  }
  if (batch.length) batches.push(batch);

  const total = files.reduce((sum, f) => sum + f.size, 0);
  const loaded = new Array<number>(batches.length).fill(0);
  const report = () => onProgress({ loaded: Math.min(total, loaded.reduce((a, b) => a + b, 0)), total });
  const result: UploadResult = { uploaded: 0, skipped: [], failed: 0 };

  let next = 0;
  const worker = async () => {
    while (next < batches.length) {
      const i = next++;
      const size = batches[i].reduce((sum, f) => sum + f.size, 0);
      for (let attempt = 0; ; attempt++) {
        try {
          const res = await sendBatch(projectId, batches[i], (n) => {
            loaded[i] = Math.min(n, size);
            report();
          });
          result.uploaded += res.created.length;
          result.skipped.push(...res.skipped);
          break;
        } catch {
          if (attempt >= 1) {
            result.failed += batches[i].length;
            break;
          }
        }
      }
      loaded[i] = size;
      report();
    }
  };
  await Promise.all(Array.from({ length: Math.min(3, batches.length) }, worker));
  return result;
}

// ---- Processing card ---------------------------------------------------------

function JobLog({ processing }: { processing: Processing }) {
  const [text, setText] = useState("");
  const offsetRef = useRef<number | null>(null);
  const boxRef = useRef<HTMLPreElement>(null);
  const live = processing.status === "running" || processing.status === "queued";

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const query = offsetRef.current == null ? "" : `?offset=${offsetRef.current}`;
        const res = await apiRequest("GET", `/api/processings/${processing.id}/log${query}`);
        const data: { text: string; offset: number } = await res.json();
        if (stopped) return;
        offsetRef.current = data.offset;
        if (data.text) setText((prev) => (prev + data.text).split("\n").slice(-500).join("\n"));
      } catch {
        // try again on the next tick
      }
      if (!stopped && live) timer = setTimeout(poll, 2000);
    };
    poll();
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [processing.id, live]);

  useEffect(() => {
    const box = boxRef.current;
    if (box) box.scrollTop = box.scrollHeight;
  }, [text]);

  return (
    <pre
      ref={boxRef}
      className="mt-3 h-56 overflow-auto rounded-md bg-black/90 text-[11px] leading-relaxed text-emerald-200/90 p-3 font-mono whitespace-pre-wrap break-all"
      data-testid={`log-${processing.id}`}
    >
      {text || "Waiting for output…"}
    </pre>
  );
}

function ProcessingCard({
  processing, isLatest, outputs, onResume, onView,
}: {
  processing: Processing;
  isLatest: boolean;
  outputs?: OutputManifest;
  onResume: () => void;
  onView: (tab: "map" | "model") => void;
}) {
  const active = processing.status === "running" || processing.status === "queued";
  const [showLog, setShowLog] = useState(false);
  const cancelMutation = useMutation({
    mutationFn: () => apiRequest("POST", `/api/processings/${processing.id}/cancel`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/projects", processing.projectId, "processings"] }),
  });

  const stepIndex =
    processing.status === "complete"
      ? PIPELINE_STEPS.length
      : PIPELINE_STEPS.findIndex((s) => (s.stages as readonly string[]).includes(processing.stage ?? ""));
  const quality = QUALITY_INFO[processing.quality as Quality] ?? QUALITY_INFO.balanced;
  const duration = formatDuration(processing.startedAt, processing.completedAt);

  return (
    <Card className="p-5" data-testid={`card-processing-${processing.id}`}>
      <div className="flex items-center justify-between mb-4 gap-3">
        <div className="min-w-0">
          <h3 className="font-medium text-sm">
            {OUTPUT_INFO[processing.outputType as OutputType]?.label ?? "Processing"} · {quality.label}
          </h3>
          <p className="text-xs text-muted-foreground mt-0.5">
            {processing.startedAt ? `Started ${new Date(processing.startedAt).toLocaleString()}` : "Waiting to start"}
            {duration && ` · ${active ? "running" : "took"} ${duration}`}
          </p>
        </div>
        <div className="flex items-center gap-2 shrink-0">
          {processing.status === "complete" && (
            <Badge className="bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
              <Check className="w-3 h-3 mr-1" /> Complete
            </Badge>
          )}
          {processing.status === "failed" && <Badge variant="destructive">Failed</Badge>}
          {processing.status === "canceled" && <Badge variant="secondary">Canceled</Badge>}
          {active && (
            <>
              <Badge className="bg-amber-500/15 text-amber-600 dark:text-amber-400">
                <Loader2 className="w-3 h-3 mr-1 animate-spin" />
                {processing.status === "queued" ? "Queued" : `${processing.progress}%`}
              </Badge>
              <Button size="sm" variant="outline" onClick={() => cancelMutation.mutate()} disabled={cancelMutation.isPending} data-testid={`button-cancel-${processing.id}`}>
                <Square className="w-3.5 h-3.5 mr-1.5" /> Cancel
              </Button>
            </>
          )}
        </div>
      </div>

      <Progress value={processing.progress} className="h-2 mb-4" />

      <div className="flex items-start">
        {PIPELINE_STEPS.map((step, idx) => {
          const done = idx < stepIndex;
          const isCurrent = idx === stepIndex && processing.status === "running";
          return (
            <div key={step.key} className="flex-1 flex flex-col items-center gap-1 min-w-0">
              <div className="flex items-center w-full">
                <div className={`h-0.5 flex-1 ${idx === 0 ? "opacity-0" : done || isCurrent ? "bg-emerald-500" : "bg-muted"}`} />
                <div
                  className={`flex items-center justify-center w-6 h-6 rounded-full text-[10px] font-medium shrink-0 ${
                    done ? "bg-emerald-500 text-white" : isCurrent ? "bg-primary text-primary-foreground" : "bg-muted text-muted-foreground"
                  }`}
                >
                  {done ? <Check className="w-3 h-3" /> : isCurrent ? <Loader2 className="w-3 h-3 animate-spin" /> : idx + 1}
                </div>
                <div className={`h-0.5 flex-1 ${idx === PIPELINE_STEPS.length - 1 ? "opacity-0" : done ? "bg-emerald-500" : "bg-muted"}`} />
              </div>
              <span className={`text-[10px] truncate max-w-full ${isCurrent ? "text-foreground font-medium" : "text-muted-foreground"}`}>
                {step.label}
              </span>
            </div>
          );
        })}
      </div>

      {processing.status === "failed" && processing.error && (
        <p className="mt-4 text-xs text-destructive bg-destructive/10 rounded-md p-2.5 break-words">{processing.error}</p>
      )}

      <div className="mt-4 pt-4 border-t flex flex-wrap items-center gap-2">
        {processing.status === "complete" && isLatest && (
          <>
            {(outputs?.ortho || outputs?.dsm) && (
              <Button size="sm" onClick={() => onView("map")} data-testid={`button-view-map-${processing.id}`}>
                <Map className="w-4 h-4 mr-2" /> View map
              </Button>
            )}
            {outputs?.model && (
              <Button size="sm" variant={outputs?.ortho ? "outline" : "default"} onClick={() => onView("model")} data-testid={`button-view-model-${processing.id}`}>
                <Box className="w-4 h-4 mr-2" /> View 3D model
              </Button>
            )}
            {!!outputs?.downloads.length && (
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <Button size="sm" variant="outline" data-testid={`button-downloads-${processing.id}`}>
                    <Download className="w-4 h-4 mr-2" /> Download <ChevronDown className="w-3 h-3 ml-1 opacity-50" />
                  </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-72">
                  {outputs.downloads.map((d) => (
                    <DropdownMenuItem key={d.key} asChild>
                      <a href={`${API_BASE}${d.url}`} download className="flex items-center justify-between gap-3">
                        <span className="flex items-center gap-2">
                          <FileText className="w-3.5 h-3.5" /> {d.label}
                        </span>
                        <span className="text-xs text-muted-foreground tabular-nums">{formatSize(d.size)}</span>
                      </a>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>
            )}
          </>
        )}
        {(processing.status === "failed" || processing.status === "canceled") && isLatest && (
          <Button size="sm" variant="outline" onClick={onResume} data-testid={`button-resume-${processing.id}`}>
            <RotateCw className="w-4 h-4 mr-2" /> Resume from last stage
          </Button>
        )}
        <Button size="sm" variant="ghost" onClick={() => setShowLog((v) => !v)} className="ml-auto">
          <Terminal className="w-4 h-4 mr-2" /> {showLog ? "Hide log" : "Show log"}
        </Button>
      </div>
      {showLog && <JobLog processing={processing} />}
    </Card>
  );
}

// ---- Page --------------------------------------------------------------------

export default function ProjectView() {
  const [, params] = useRoute("/projects/:id");
  const projectId = Number(params?.id);
  const [activeTab, setActiveTab] = useState("uploads");
  const [uploadProgress, setUploadProgress] = useState<UploadProgress | null>(null);
  const [quality, setQuality] = useState<Quality>("balanced");
  const [outputType, setOutputType] = useState<OutputType>("full");
  const { toast } = useToast();
  const { data: engine } = useEngine();

  const { data: project, isLoading: loadingProject } = useQuery<Project>({
    queryKey: ["/api/projects", projectId],
  });
  const { data: uploads, isLoading: loadingUploads } = useQuery<Upload[]>({
    queryKey: ["/api/projects", projectId, "uploads"],
  });
  const { data: processings } = useQuery<Processing[]>({
    queryKey: ["/api/projects", projectId, "processings"],
    // Poll only while something is in flight.
    refetchInterval: (query) =>
      query.state.data?.some((p) => p.status === "queued" || p.status === "running") ? 2000 : false,
  });

  const activeProcessing = processings?.find((p) => p.status === "queued" || p.status === "running");
  const lastComplete = processings?.find((p) => p.status === "complete");

  const { data: outputs } = useQuery<OutputManifest>({
    // Keyed on the finished job so new results replace old ones automatically.
    queryKey: ["/api/projects", projectId, "outputs", lastComplete?.id ?? 0],
    queryFn: async () => (await apiRequest("GET", `/api/projects/${projectId}/outputs`)).json(),
    enabled: !!lastComplete,
  });

  const refreshProject = () => {
    queryClient.invalidateQueries({ queryKey: ["/api/projects", projectId, "uploads"] });
    queryClient.invalidateQueries({ queryKey: ["/api/projects", projectId], exact: true });
    queryClient.invalidateQueries({ queryKey: ["/api/projects"], exact: true });
  };

  const uploadMutation = useMutation({
    mutationFn: (files: File[]) => uploadFiles(projectId, files, setUploadProgress),
    onSettled: () => {
      setUploadProgress(null);
      refreshProject();
    },
    onSuccess: (result) => {
      const notes = [
        result.skipped.length && `${result.skipped.length} unsupported file${result.skipped.length > 1 ? "s" : ""} skipped`,
        result.failed && `${result.failed} failed to upload`,
      ].filter(Boolean);
      toast({
        title: `${result.uploaded} file${result.uploaded === 1 ? "" : "s"} uploaded`,
        description: notes.join(" · ") || undefined,
        variant: result.failed ? "destructive" : undefined,
      });
    },
    onError: () => toast({ title: "Upload failed", variant: "destructive" }),
  });

  const deleteMutation = useMutation({
    mutationFn: (id: number) => apiRequest("DELETE", `/api/uploads/${id}`),
    onSuccess: refreshProject,
  });

  const processMutation = useMutation({
    mutationFn: async (resume: boolean) =>
      (await apiRequest("POST", `/api/projects/${projectId}/process`, { quality, outputType, resume })).json(),
    onSuccess: () => {
      queryClient.invalidateQueries({ queryKey: ["/api/projects", projectId, "processings"] });
      setActiveTab("processing");
    },
    onError: (err: Error) => toast({ title: "Could not start processing", description: err.message, variant: "destructive" }),
  });

  const onDrop = useCallback((files: File[]) => files.length && uploadMutation.mutate(files), [uploadMutation]);
  const { getRootProps, getInputProps, isDragActive } = useDropzone({ onDrop, disabled: uploadMutation.isPending });

  const photos = uploads?.filter((u) => u.type === "photo" || u.type === "panorama") ?? [];
  const videos = uploads?.filter((u) => u.type === "video") ?? [];
  const located = photos.filter((u) => u.lat != null).length;
  const totalBytes = uploads?.reduce((a, u) => a + u.size, 0) ?? 0;
  const canProcess = (photos.length >= 3 || videos.length > 0) && !activeProcessing && engine?.state === "ready";
  const QualityIcon = QUALITY_INFO[quality].icon;

  if (loadingProject) {
    return (
      <div className="p-6 max-w-[1400px] mx-auto">
        <Skeleton className="h-8 w-48 mb-4" />
        <Skeleton className="h-4 w-32 mb-8" />
        <Skeleton className="h-64 w-full" />
      </div>
    );
  }

  if (!project) {
    return (
      <div className="p-6 text-center py-20">
        <p className="text-muted-foreground">Project not found</p>
        <Link href="/">
          <Button variant="outline" className="mt-4">Back to projects</Button>
        </Link>
      </div>
    );
  }

  const emptyState = (icon: React.ReactNode, title: string, hint: string) => (
    <div className="text-center py-16">
      <div className="w-16 h-16 rounded-2xl bg-muted flex items-center justify-center mx-auto mb-4">{icon}</div>
      <p className="text-sm font-medium mb-1">{title}</p>
      <p className="text-xs text-muted-foreground">{hint}</p>
    </div>
  );

  return (
    <div className="h-full flex flex-col">
      {/* Header */}
      <div className="border-b px-6 py-4 shrink-0">
        <div className="flex items-center gap-3 mb-2">
          <Link href="/">
            <button className="p-1.5 rounded-lg hover:bg-accent transition-colors" data-testid="button-back">
              <ArrowLeft className="w-4 h-4" />
            </button>
          </Link>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">
            <Link href="/" className="hover:text-foreground transition-colors">Projects</Link>
            <ChevronRight className="w-3.5 h-3.5" />
            <span className="text-foreground font-medium">{project.name}</span>
          </div>
        </div>
        <div className="flex items-center justify-between gap-4 flex-wrap">
          <div>
            <h1 className="text-xl font-semibold tracking-tight" data-testid="text-project-title">{project.name}</h1>
            <div className="flex items-center gap-3 mt-0.5">
              <p className="text-sm text-muted-foreground">
                {project.location || "No location"} &middot; {project.imageCount} files
              </p>
              <EngineBadge />
            </div>
          </div>
          <div className="flex items-center gap-2">
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="gap-1.5" data-testid="button-output-type">
                  <Layers className="w-3.5 h-3.5" />
                  {OUTPUT_INFO[outputType].label}
                  <ChevronDown className="w-3 h-3 opacity-50" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                {(Object.keys(OUTPUT_INFO) as OutputType[]).map((key) => (
                  <DropdownMenuItem key={key} onClick={() => setOutputType(key)} className="flex-col items-start gap-0.5">
                    <span className="font-medium text-sm">{OUTPUT_INFO[key].label}</span>
                    <span className="text-xs text-muted-foreground">{OUTPUT_INFO[key].hint}</span>
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="outline" size="sm" className="gap-1.5" data-testid="button-quality">
                  <QualityIcon className="w-3.5 h-3.5" />
                  {QUALITY_INFO[quality].label}
                  <ChevronDown className="w-3 h-3 opacity-50" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-72">
                {(Object.keys(QUALITY_INFO) as Quality[]).map((key) => {
                  const Icon = QUALITY_INFO[key].icon;
                  return (
                    <DropdownMenuItem key={key} onClick={() => setQuality(key)} className="flex-col items-start gap-0.5">
                      <span className="flex items-center gap-1.5 font-medium text-sm">
                        <Icon className="w-3.5 h-3.5" /> {QUALITY_INFO[key].label}
                      </span>
                      <span className="text-xs text-muted-foreground">{QUALITY_INFO[key].hint}</span>
                    </DropdownMenuItem>
                  );
                })}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button onClick={() => processMutation.mutate(false)} disabled={!canProcess || processMutation.isPending} data-testid="button-process">
              {activeProcessing ? (
                <>
                  <Loader2 className="w-4 h-4 mr-2 animate-spin" /> Processing {activeProcessing.progress}%
                </>
              ) : (
                <>
                  <Play className="w-4 h-4 mr-2" /> Process
                </>
              )}
            </Button>
          </div>
        </div>
      </div>

      {/* Content */}
      <div className="flex-1 overflow-y-auto overscroll-contain">
        <div className="p-6 max-w-[1400px] mx-auto">
          <EngineBanner />
          <Tabs value={activeTab} onValueChange={setActiveTab}>
            <TabsList className="mb-5">
              <TabsTrigger value="uploads" data-testid="tab-uploads">
                <UploadIcon className="w-4 h-4 mr-2" /> Uploads
                {uploads && <Badge variant="secondary" className="ml-2 text-xs">{uploads.length}</Badge>}
              </TabsTrigger>
              <TabsTrigger value="processing" data-testid="tab-processing">
                <Layers className="w-4 h-4 mr-2" /> Processing
              </TabsTrigger>
              <TabsTrigger value="map" data-testid="tab-map">
                <Map className="w-4 h-4 mr-2" /> Map
              </TabsTrigger>
              <TabsTrigger value="model" data-testid="tab-model">
                <Box className="w-4 h-4 mr-2" /> 3D Model
              </TabsTrigger>
            </TabsList>

            {/* Uploads */}
            <TabsContent value="uploads">
              <div
                {...getRootProps()}
                className={`border-2 border-dashed rounded-xl p-8 text-center transition-colors cursor-pointer mb-6 ${
                  isDragActive ? "border-primary bg-primary/5" : "border-border hover:border-primary/50 hover:bg-accent/30"
                }`}
                data-testid="dropzone"
              >
                <input {...getInputProps()} data-testid="input-file-upload" />
                <div className="flex flex-col items-center gap-3">
                  <div className="w-12 h-12 rounded-xl bg-primary/10 flex items-center justify-center">
                    <UploadIcon className="w-6 h-6 text-primary" />
                  </div>
                  {uploadMutation.isPending ? (
                    <div className="w-full max-w-sm">
                      <p className="font-medium text-sm text-center mb-2">Uploading…</p>
                      <Progress value={uploadProgress ? (uploadProgress.loaded / uploadProgress.total) * 100 : 0} className="h-2 mb-1.5" />
                      <div className="flex justify-between text-xs text-muted-foreground tabular-nums">
                        <span>{uploadProgress ? Math.round((uploadProgress.loaded / uploadProgress.total) * 100) : 0}%</span>
                        <span>{uploadProgress ? `${formatSize(uploadProgress.loaded)} / ${formatSize(uploadProgress.total)}` : "Preparing…"}</span>
                      </div>
                    </div>
                  ) : (
                    <div>
                      <p className="font-medium text-sm">{isDragActive ? "Drop files here" : "Drag drone photos and videos here"}</p>
                      <p className="text-xs text-muted-foreground mt-1">
                        JPG, PNG, TIFF photos · MP4, MOV video (with optional .SRT flight log) — or click to browse
                      </p>
                    </div>
                  )}
                </div>
              </div>

              {loadingUploads && (
                <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
                  {[1, 2, 3, 4, 5, 6].map((i) => <Skeleton key={i} className="aspect-square rounded-lg" />)}
                </div>
              )}

              {!loadingUploads && uploads && uploads.length > 0 && (
                <>
                  <div className="flex items-center gap-4 mb-4 text-sm flex-wrap text-muted-foreground">
                    <span className="flex items-center gap-1.5"><Image className="w-4 h-4" /> {photos.length} photos</span>
                    {videos.length > 0 && <span className="flex items-center gap-1.5"><Video className="w-4 h-4" /> {videos.length} videos</span>}
                    <span className="flex items-center gap-1.5"><MapPin className="w-4 h-4" /> {located} of {photos.length} geotagged</span>
                    <span className="tabular-nums">{formatSize(totalBytes)} total</span>
                  </div>

                  <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-3">
                    {uploads.map((upload) => {
                      const isImage = upload.type === "photo" || upload.type === "panorama";
                      return (
                        <div
                          key={upload.id}
                          className="group relative aspect-square rounded-lg overflow-hidden bg-muted border"
                          style={{ contentVisibility: "auto", containIntrinsicSize: "160px" }}
                          data-testid={`card-upload-${upload.id}`}
                        >
                          {isImage ? (
                            <img
                              src={`${API_BASE}/api/projects/${projectId}/thumb/${encodeURIComponent(upload.filename)}`}
                              alt={upload.originalName}
                              className="w-full h-full object-cover"
                              loading="lazy"
                              decoding="async"
                            />
                          ) : (
                            <div className="w-full h-full flex flex-col items-center justify-center gap-1 px-2 text-center">
                              {upload.type === "video" ? <Play className="w-8 h-8 text-muted-foreground" /> : <FileText className="w-8 h-8 text-muted-foreground" />}
                              <p className="text-xs text-muted-foreground truncate max-w-full">{upload.originalName}</p>
                            </div>
                          )}
                          <div className="absolute inset-0 bg-black/0 group-hover:bg-black/40 transition-colors flex items-end">
                            <div className="w-full p-2 translate-y-full group-hover:translate-y-0 transition-transform flex items-center justify-between">
                              <span className="text-xs text-white truncate max-w-[80%]">{upload.originalName}</span>
                              <button
                                onClick={() => deleteMutation.mutate(upload.id)}
                                className="p-1 rounded hover:bg-white/20"
                                title="Remove file"
                                data-testid={`button-delete-upload-${upload.id}`}
                              >
                                <Trash2 className="w-3.5 h-3.5 text-white" />
                              </button>
                            </div>
                          </div>
                          <div className="absolute top-2 left-2 flex gap-1">
                            {upload.type === "panorama" && (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 bg-black/50 text-white border-0">
                                <Globe className="w-3 h-3 mr-0.5" /> 360°
                              </Badge>
                            )}
                            {upload.type === "video" && (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 bg-black/50 text-white border-0">
                                <Video className="w-3 h-3 mr-0.5" /> Video
                              </Badge>
                            )}
                            {isImage && upload.lat == null && (
                              <Badge variant="secondary" className="text-[10px] px-1.5 py-0 bg-amber-600/80 text-white border-0" title="No GPS position in this photo">
                                No GPS
                              </Badge>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </>
              )}

              {!loadingUploads && (!uploads || uploads.length === 0) && (
                <div className="text-center py-12 text-muted-foreground">
                  <FileImage className="w-10 h-10 mx-auto mb-3 opacity-40" />
                  <p className="text-sm font-medium">No files uploaded</p>
                  <p className="text-xs mt-1">For good results, fly with 70-80% overlap and upload at least 20 photos</p>
                </div>
              )}
            </TabsContent>

            {/* Processing */}
            <TabsContent value="processing">
              {!processings?.length
                ? emptyState(<Layers className="w-8 h-8 text-muted-foreground" />, "No processing jobs yet", 'Upload photos, then click "Process"')
                : (
                  <div className="space-y-4">
                    {processings.map((proc, idx) => (
                      <ProcessingCard
                        key={proc.id}
                        processing={proc}
                        isLatest={idx === 0 || proc.id === lastComplete?.id}
                        outputs={proc.id === lastComplete?.id ? outputs : undefined}
                        onResume={() => processMutation.mutate(true)}
                        onView={setActiveTab}
                      />
                    ))}
                  </div>
                )}
            </TabsContent>

            {/* Map */}
            <TabsContent value="map">
              <Card className="overflow-hidden" style={{ height: "calc(100vh - 260px)", minHeight: 420 }}>
                <MapViewer uploads={uploads ?? []} project={project} outputs={outputs} />
              </Card>
            </TabsContent>

            {/* 3D model */}
            <TabsContent value="model">
              {outputs?.model ? (
                <Card className="overflow-hidden" style={{ height: "calc(100vh - 260px)", minHeight: 420 }}>
                  <Suspense fallback={<div className="w-full h-full flex items-center justify-center"><Loader2 className="w-6 h-6 animate-spin text-muted-foreground" /></div>}>
                    <ModelViewer model={outputs.model} />
                  </Suspense>
                </Card>
              ) : (
                emptyState(
                  <Box className="w-8 h-8 text-muted-foreground" />,
                  "No 3D model yet",
                  activeProcessing
                    ? "Processing is in progress…"
                    : lastComplete
                    ? 'The last run was "Map only". Process with "Map + 3D model" to build one.'
                    : "Upload photos and run processing to build a 3D model",
                )
              )}
            </TabsContent>
          </Tabs>
        </div>
      </div>
    </div>
  );
}
