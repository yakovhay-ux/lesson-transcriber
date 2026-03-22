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

  app.use(cors());
  app.use(express.json());

  // API routes FIRST
  app.get("/api/health", (req, res) => {
    res.json({ status: "ok" });
  });

  app.get("/api/config", (req, res) => {
    res.json({ geminiApiKey: process.env.GEMINI_API_KEY });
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
      const startSec = Number.parseFloat(String(requestWithFile.body.startSec ?? "0"));
      const durationSec = Number.parseFloat(String(requestWithFile.body.durationSec ?? "0"));

      if (!file) {
        return res.status(400).json({ error: "Missing media file" });
      }

      if (!Number.isFinite(startSec) || startSec < 0 || !Number.isFinite(durationSec) || durationSec <= 0) {
        return res.status(400).json({ error: "Invalid segment window" });
      }

      const ffmpegBinaryPath = ensureBinaryPath(ffmpegPath, 'ffmpeg');
      const ffmpegBinaryPathForLog = process.platform === 'win32' ? path.normalize(ffmpegBinaryPath) : ffmpegBinaryPath;
      const tempChunksRoot = path.resolve(os.tmpdir(), 'temp_chunks');
      mkdirSync(tempChunksRoot, { recursive: true });
      tempDir = path.resolve(tempChunksRoot, `timlul-segment-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
      mkdirSync(tempDir, { recursive: true });
      const inputExtension = path.extname(file.originalname || '') || '.bin';
      const inputPath = path.resolve(tempDir, `input${inputExtension}`);
      const outputPath = path.resolve(tempDir, 'segment.mp3');

      console.log('[SplitMedia] Request details', {
        originalName: file.originalname || null,
        startSec,
        durationSec,
        ffmpegBinaryPath: ffmpegBinaryPathForLog,
        tempChunksRoot,
        tempDir,
        inputPath,
        outputPath,
      });

      await fs.writeFile(inputPath, file.buffer);
      const processResult = await runProcess(
        ffmpegBinaryPathForLog,
        [
          '-y',
          '-ss',
          startSec.toString(),
          '-i',
          inputPath,
          '-t',
          durationSec.toString(),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '64k',
          outputPath,
        ],
        'ffmpeg media segment'
      );

      if (processResult.stderr.trim()) {
        console.error('[SplitMedia] FFmpeg stderr:', processResult.stderr);
      }

      const outputBuffer = await fs.readFile(outputPath);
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
      }
    }
  };

  app.post("/api/media-segment", upload.single("file"), handleSplitMedia);
  app.post("/api/split-media", upload.single("file"), handleSplitMedia);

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

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server running on http://localhost:${PORT}`);
  });
}

startServer();
