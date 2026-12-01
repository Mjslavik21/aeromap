import { useQuery, useMutation } from "@tanstack/react-query";
import type { EngineStatus } from "@shared/schema";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Progress } from "@/components/ui/progress";
import { Cpu, Download, Loader2, AlertTriangle } from "lucide-react";

export function useEngine() {
  return useQuery<EngineStatus>({
    queryKey: ["/api/engine"],
    staleTime: 0,
    refetchInterval: (query) => {
      const state = query.state.data?.state;
      return state === "installing" ? 1000 : state === "ready" ? 60_000 : 5000;
    },
  });
}

/** Small dot + label for page headers. */
export function EngineBadge() {
  const { data } = useEngine();
  if (!data) return null;
  const ready = data.state === "ready";
  return (
    <div className="flex items-center gap-1.5" title={data.gpu ? `GPU: ${data.gpu}` : "No NVIDIA GPU detected"}>
      <span className={`w-2 h-2 rounded-full ${ready ? "bg-emerald-500" : "bg-amber-500"}`} />
      <span className="text-xs text-muted-foreground">
        {ready ? `Engine ready${data.version ? ` · ODM ${data.version}` : ""}` : "Engine not installed"}
      </span>
    </div>
  );
}

/** Shown until a processing engine is available; offers a one-click install where possible. */
export function EngineBanner() {
  const { data } = useEngine();
  const installMutation = useMutation({
    mutationFn: () => apiRequest("POST", "/api/engine/install"),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/engine"] }),
  });

  if (!data || data.state === "ready") return null;

  const installing = data.state === "installing";
  return (
    <Card className="p-4 mb-5 border-amber-500/40 bg-amber-500/5" data-testid="engine-banner">
      <div className="flex items-start gap-3">
        <div className="w-9 h-9 rounded-lg bg-amber-500/15 flex items-center justify-center shrink-0">
          {data.state === "error" ? (
            <AlertTriangle className="w-4 h-4 text-amber-600 dark:text-amber-400" />
          ) : (
            <Cpu className="w-4 h-4 text-amber-600 dark:text-amber-400" />
          )}
        </div>
        <div className="flex-1 min-w-0">
          <p className="text-sm font-medium">
            {installing ? "Installing the processing engine" : "Processing engine needed"}
          </p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {installing
              ? data.install?.phase
              : data.state === "error"
              ? `Install failed: ${data.message}`
              : data.autoInstall === "native"
              ? "AeroMap uses OpenDroneMap to turn photos into maps and models. It is a one-time download of about 250 MB, installed inside AeroMap's own data folder."
              : data.autoInstall === "docker"
              ? "AeroMap can start the OpenDroneMap engine in Docker for you."
              : data.message}
          </p>
          {installing && (
            <Progress
              value={data.install?.percent ?? undefined}
              className={`h-1.5 mt-3 max-w-md ${data.install?.percent == null ? "animate-pulse" : ""}`}
            />
          )}
          {data.gpu && !installing && (
            <p className="text-xs text-muted-foreground mt-1">Detected GPU: {data.gpu}</p>
          )}
        </div>
        {data.autoInstall && !installing && (
          <Button size="sm" onClick={() => installMutation.mutate()} disabled={installMutation.isPending} data-testid="button-install-engine">
            {installMutation.isPending ? <Loader2 className="w-4 h-4 mr-2 animate-spin" /> : <Download className="w-4 h-4 mr-2" />}
            {data.state === "error" ? "Try again" : "Install engine"}
          </Button>
        )}
      </div>
    </Card>
  );
}
