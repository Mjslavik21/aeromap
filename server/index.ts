import express, { type Request, Response, NextFunction } from "express";
import { createServer } from "http";
import { exec } from "child_process";
import { registerRoutes } from "./routes";
import { serveStatic } from "./static";
import { HOST, PORT, DATA_DIR, log } from "./config";
import * as jobs from "./jobs";

const app = express();
const httpServer = createServer(app);

app.use(express.json({ limit: "1mb" }));

// Log slow or failed API calls only; the UI polls, so logging every hit is pure noise.
app.use((req, res, next) => {
  if (!req.path.startsWith("/api")) return next();
  const start = Date.now();
  res.on("finish", () => {
    const ms = Date.now() - start;
    if (res.statusCode >= 400 || ms > 1000) log(`${req.method} ${req.path} ${res.statusCode} in ${ms}ms`, "api");
  });
  next();
});

(async () => {
  registerRoutes(app);

  app.use("/api", (_req, res) => {
    res.status(404).json({ error: "Not found" });
  });

  app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
    if (res.headersSent) return next(err);
    const status = err.code === "LIMIT_FILE_SIZE" || err.code === "LIMIT_FILE_COUNT" ? 413 : err.status || err.statusCode || 500;
    if (status >= 500) console.error(err);
    res.status(status).json({ error: err.message || "Internal Server Error" });
  });

  if (process.env.NODE_ENV === "production") {
    serveStatic(app);
  } else {
    const { setupVite } = await import("./vite");
    await setupVite(httpServer, app);
  }

  httpServer.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code === "EADDRINUSE") {
      console.error(`Port ${PORT} is already in use. Close the other program or set PORT to a different number.`);
      process.exit(1);
    }
    throw err;
  });

  httpServer.listen({ port: PORT, host: HOST }, () => {
    const url = `http://localhost:${PORT}`;
    log(`AeroMap is running at ${url}`);
    log(`data folder: ${DATA_DIR}`);
    jobs.recover();
    if (process.env.AEROMAP_OPEN === "1") {
      const opener = process.platform === "win32" ? `start "" "${url}"` : process.platform === "darwin" ? `open "${url}"` : `xdg-open "${url}"`;
      exec(opener, () => {});
    }
  });
})();
