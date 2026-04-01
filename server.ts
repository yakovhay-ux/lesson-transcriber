import express from "express";
import { createServer as createViteServer } from "vite";
import cors from "cors";
import ytdl from "@distube/ytdl-core";
import { mkdirSync, promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import ffmpegPath from "ffmpeg-static";
import multer from "multer";

const upload = multer({
  storage: multer.memoryStorage(),
  limits: {
    fileSize: 500 * 1024 * 1024,
  },
});

const ensureBinaryPath = (binaryPath: string | null | undefined, label: string) => {
  if (!binaryPath) {
    throw new Error(`${label} binary is not available in the current environment.`);
  }

  return binaryPath;
};

/** HTTP listen address: env HOST, or `--host` / `--host 0.0.0.0` (like Vite), default all interfaces. */
const resolveListenHost = (): string => {
  const fromEnv = process.env.HOST?.trim();
  if (fromEnv) {
    return fromEnv;
  }

  const argv = process.argv;
  const idx = argv.indexOf("--host");
  if (idx !== -1) {
    const next = argv[idx + 1];
    if (next && !next.startsWith("-")) {
      return next;
    }
    return "0.0.0.0";
  }

  return "0.0.0.0";
};

/** Allow dev UI loaded from LAN (e.g. phone) to call the same Express API (CORS Origin check). */
const isDevAllowedOrigin = (origin: string): boolean => {
  if (!origin) {
    return true;
  }
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) {
    return true;
  }
  try {
    const u = new URL(origin);
    if (u.protocol !== "http:" && u.protocol !== "https:") {
      return false;
    }
    const h = u.hostname;
    if (h === "localhost" || h === "127.0.0.1") {
      return true;
    }
    const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
    if (!m) {
      return false;
    }
    const oct = m.slice(1, 5).map((x) => Number.parseInt(x, 10));
    if (oct.some((n) => n > 255)) {
      return false;
    }
    const [a, b] = oct;
    if (a === 10) {
      return true;
    }
    if (a === 172 && b >= 16 && b <= 31) {
      return true;
    }
    if (a === 192 && b === 168) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
};

const SERVER_SEGMENT_DURATION_SEC = 3 * 60;
const SERVER_SEGMENT_OVERLAP_SEC = 12;
const SERVER_SEGMENT_STEP_SEC = SERVER_SEGMENT_DURATION_SEC - SERVER_SEGMENT_OVERLAP_SEC;

interface ServerChunkWindow {
  segmentIndex: number;
  totalSegments: number;
  startSec: number;
  durationSec: number;
}

const cleanupTempChunksRoot = async (tempChunksRoot: string) => {
  try {
    const entries = await fs.readdir(tempChunksRoot);
    if (entries.length === 0) {
      await fs.rm(tempChunksRoot, { recursive: true, force: true });
      console.log(`[Cleanup] Removed empty temp_chunks root: ${tempChunksRoot}`);
    }
  } catch (error: any) {
    if (error?.code !== 'ENOENT') {
      console.warn('[Cleanup] Failed to clean temp_chunks root:', error?.message || error);
    }
  }
};

const buildServerChunkWindows = (totalDurationSec: number): ServerChunkWindow[] => {
  if (!Number.isFinite(totalDurationSec) || totalDurationSec <= 0) {
    return [];
  }

  const windows: ServerChunkWindow[] = [];
  let startSec = 0;
  let segmentIndex = 0;
  const EPSILON = 0.05;

  while (startSec < totalDurationSec - EPSILON) {
    const endSec = Math.min(startSec + SERVER_SEGMENT_DURATION_SEC, totalDurationSec);
    const actualDurationSec = Math.max(endSec - startSec, 0);

    if (actualDurationSec <= EPSILON) {
      break;
    }

    windows.push({
      segmentIndex,
      totalSegments: 0,
      startSec,
      durationSec: actualDurationSec,
    });

    if (endSec >= totalDurationSec - EPSILON) {
      break;
    }

    startSec += SERVER_SEGMENT_STEP_SEC;
    segmentIndex += 1;
  }

  return windows.map((window) => ({
    ...window,
    totalSegments: windows.length,
  }));
};

const resolveRequestedChunkWindow = (
  requestedStartSec: number,
  requestedDurationSec: number,
  chunkIndex: number,
  totalDurationSec: number
) => {
  const hasExplicitWindow = Number.isFinite(requestedStartSec) && requestedStartSec >= 0 && Number.isFinite(requestedDurationSec) && requestedDurationSec > 0;

  if (Number.isInteger(chunkIndex) && chunkIndex >= 0 && Number.isFinite(totalDurationSec) && totalDurationSec > 0) {
    const windows = buildServerChunkWindows(totalDurationSec);
    const window = windows[chunkIndex];

    if (window) {
      // Trust the server's generated window if index is valid
      return window;
    }

    if (hasExplicitWindow) {
      console.warn('[SplitMedia] Chunk index mismatch detected (index out of range). Falling back to explicit window from client.', {
        chunkIndex,
        totalDurationSec,
        requestedStartSec,
        requestedDurationSec,
        computedChunkCount: windows.length,
      });
      return {
        segmentIndex: chunkIndex,
        totalSegments: Math.max(windows.length, chunkIndex + 1),
        startSec: requestedStartSec,
        durationSec: requestedDurationSec,
      };
    }

    throw new Error(`Chunk index ${chunkIndex} is outside the valid range (Server computed ${windows.length} chunks). Client did not provide valid explicit window.`);
  }

  if (!hasExplicitWindow) {
    throw new Error('Invalid segment window: startSec or durationSec missing/invalid.');
  }

  return {
    segmentIndex: Math.max(0, chunkIndex),
    totalSegments: 1,
    startSec: requestedStartSec,
    durationSec: requestedDurationSec,
  };
};

const runProcess = (command: string, args: string[], label: string) => {
  return new Promise<{ stderr: string }>((resolve, reject) => {
    console.log(`[${label}] Launching process`, {
      command,
      args,
      cwd: process.cwd(),
    });

    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString();
      stderr += text;
      process.stderr.write(text);
    });

    child.on('error', (error) => {
      console.error(`[${label}] Process spawn error:`, error);
      reject(error);
    });
    child.on('close', (code) => {
      if (code === 0) {
        resolve({ stderr });
        return;
      }

      reject(new Error(`${label} failed with exit code ${code}: ${stderr}`));
    });
  });
};

async function startServer() {
  const app = express();
  const PORT = 3000;
  const LISTEN_HOST = resolveListenHost();
  const tempChunksRoot = path.resolve(os.tmpdir(), 'temp_chunks');

  mkdirSync(tempChunksRoot, { recursive: true });

  const isLocalRequest = (req: express.Request): boolean => {
    const ip = req.ip || req.socket.remoteAddress || '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  };

  app.use(cors({
    origin: (origin, callback) => {
      // In production the frontend is served from the same origin as the API,
      // so same-origin requests never trigger CORS. Cross-origin requests are
      // only allowed from localhost (dev tools, testing).
      if (process.env.NODE_ENV === 'production') {
        callback(null, true);
      } else if (isDevAllowedOrigin(origin ?? "")) {
        callback(null, true);
      } else {
        callback(new Error('CORS: origin not allowed'));
      }
    },
  }));
  app.use(express.json());

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  const handleSplitMedia: express.RequestHandler = async (req, res) => {
    console.log("--- CHUNKING STARTED ---");
    let tempDir = "";

    try {
      const requestWithFile = req as typeof req & {
        file?: { originalname?: string; buffer: Buffer };
        body: Record<string, unknown>;
      };
      const file = requestWithFile.file;
      const requestedStartSec = Number.parseFloat(String(requestWithFile.body.startSec ?? "0"));
      const requestedDurationSec = Number.parseFloat(String(requestWithFile.body.durationSec ?? "0"));
      const chunkIndex = Number.parseInt(String(requestWithFile.body.chunkIndex ?? "-1"), 10);
      const totalDurationSec = Number.parseFloat(String(requestWithFile.body.totalDurationSec ?? "0"));

      if (!file) {
        return res.status(400).json({ error: "Missing media file" });
      }

      console.log(`[Server] Received split request for file: ${file.originalname || 'unknown-file'}`);

      const chunkWindow = resolveRequestedChunkWindow(
        requestedStartSec,
        requestedDurationSec,
        chunkIndex,
        totalDurationSec
      );

      const ffmpegBinaryPath = ensureBinaryPath(ffmpegPath, 'ffmpeg');
      const ffmpegBinaryPathForLog = path.resolve(process.platform === 'win32' ? path.normalize(ffmpegBinaryPath) : ffmpegBinaryPath);
      tempDir = path.resolve(tempChunksRoot, `timlul-segment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      mkdirSync(tempDir, { recursive: true });
      const inputExtension = path.extname(file.originalname || '') || '.bin';
      const inputPath = path.resolve(tempDir, `input${inputExtension}`);
      const outputPath = path.resolve(tempDir, 'segment.mp3');

      console.log('[SplitMedia] Request details', {
        originalName: file.originalname || null,
        chunkIndex: chunkWindow.segmentIndex,
        totalSegments: chunkWindow.totalSegments,
        startSec: chunkWindow.startSec,
        durationSec: chunkWindow.durationSec,
        totalDurationSec: Number.isFinite(totalDurationSec) ? totalDurationSec : null,
        ffmpegBinaryPath: ffmpegBinaryPathForLog,
        tempChunksRoot,
        tempDir,
        inputPath,
        outputPath,
      });

      await fs.writeFile(inputPath, file.buffer);
      console.log(`[FFmpeg] Creating segment ${chunkWindow.segmentIndex + 1} of ${chunkWindow.totalSegments}...`);
      const processResult = await runProcess(
        ffmpegBinaryPathForLog,
        [
          '-y',
          '-ss',
          chunkWindow.startSec.toString(),
          '-i',
          inputPath,
          '-t',
          chunkWindow.durationSec.toString(),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '22050',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '96k',
          outputPath,
        ],
        'ffmpeg media segment'
      );

      if (processResult.stderr.trim()) {
        console.error('[SplitMedia] FFmpeg stderr:', processResult.stderr);
      }

      const outputBuffer = await fs.readFile(outputPath);
      console.log(`[Success] Segment saved: ${outputPath}`);
      console.log('[SplitMedia] Segment created successfully', {
        outputPath,
        bytes: outputBuffer.byteLength,
      });
      res.setHeader('Content-Type', 'audio/mpeg');
      res.setHeader('Cache-Control', 'no-store');
      res.send(outputBuffer);
    } catch (error: any) {
      console.error('[SplitMedia] Media segmenting error:', error?.message || error);
      if (error?.stack) {
        console.error('[SplitMedia] Stack:', error.stack);
      }
      res.status(500).json({ error: error?.message || 'Failed to create media segment' });
    } finally {
      if (tempDir) {
        console.log('[SplitMedia] Cleaning up temp directory', { tempDir });
        await fs.rm(tempDir, { recursive: true, force: true });
        await cleanupTempChunksRoot(tempChunksRoot);
      }
    }
  };

  app.post("/api/media-segment", upload.single("file"), handleSplitMedia);
  app.post("/api/split-media", upload.single("file"), handleSplitMedia);
  app.post("/api/temp-chunks/cleanup", async (req, res) => {
    if (!isLocalRequest(req)) {
      res.status(403).json({ error: 'Forbidden' });
      return;
    }
    try {
      await fs.rm(tempChunksRoot, { recursive: true, force: true });
      console.log(`[Cleanup] Removed temp_chunks root: ${tempChunksRoot}`);
      res.json({ ok: true, tempChunksRoot });
    } catch (error: any) {
      console.error('[Cleanup] Failed to remove temp_chunks root:', error?.message || error);
      res.status(500).json({ error: error?.message || 'Failed to cleanup temp_chunks' });
    }
  });

  app.post("/api/youtube", async (req, res) => {
    try {
      const { url } = req.body;
      if (!url || !ytdl.validateURL(url)) {
        return res.status(400).json({ error: "Invalid YouTube URL" });
      }

      const info = await ytdl.getInfo(url);
      const title = info.videoDetails.title.replace(/[^\w\sא-ת]/gi, ''); // Clean title
      
      // Get audio only format
      const format = ytdl.chooseFormat(info.formats, { quality: 'highestaudio' });
      if (!format) {
        return res.status(400).json({ error: "No audio format found" });
      }

      res.setHeader('Content-Disposition', `attachment; filename="${encodeURIComponent(title)}.mp3"`);
      res.setHeader('Content-Type', 'audio/mpeg');

      ytdl(url, { format }).pipe(res);
    } catch (error: any) {
      console.error("YouTube download error:", error);
      res.status(500).json({ error: error.message || "Failed to download audio" });
    }
  });

  app.get("/api/auth/google/url", (req, res) => {
    const redirectUri = `${process.env.APP_URL}/auth/callback`;
    const params = new URLSearchParams({
      client_id: process.env.GOOGLE_CLIENT_ID || '',
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'https://www.googleapis.com/auth/drive.readonly',
      access_type: 'offline',
      prompt: 'consent'
    });
    res.json({ url: `https://accounts.google.com/o/oauth2/v2/auth?${params}` });
  });

  app.get("/auth/callback", async (req, res) => {
    const { code } = req.query;
    const redirectUri = `${process.env.APP_URL}/auth/callback`;
    
    try {
      const tokenResponse = await fetch('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          code: code as string,
          client_id: process.env.GOOGLE_CLIENT_ID || '',
          client_secret: process.env.GOOGLE_CLIENT_SECRET || '',
          redirect_uri: redirectUri,
          grant_type: 'authorization_code'
        })
      });
      const tokenData = await tokenResponse.json();
      
      if (tokenData.error) {
        console.error("Token error:", tokenData);
        return res.send(`<html><body>Error: ${tokenData.error_description || tokenData.error}</body></html>`);
      }

      res.send(`
        <html>
          <body>
            <script>
              if (window.opener) {
                window.opener.postMessage({ type: 'OAUTH_AUTH_SUCCESS', token: '${tokenData.access_token}' }, '*');
                window.close();
              } else {
                window.location.href = '/';
              }
            </script>
            <p>Authentication successful. This window should close automatically.</p>
          </body>
        </html>
      `);
    } catch (error: any) {
      console.error("OAuth callback error:", error);
      res.status(500).send("Authentication failed.");
    }
  });

  // Vite middleware for development
  if (process.env.NODE_ENV !== "production") {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    app.use(express.static("dist"));
  }

  app.listen(PORT, LISTEN_HOST, () => {
    console.log(`[Server] Listening on ${LISTEN_HOST}:${PORT} (accessible on LAN when host is 0.0.0.0)`);
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
