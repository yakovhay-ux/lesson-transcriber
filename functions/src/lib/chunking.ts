import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import ffmpegPath from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { BACKEND_DEFAULTS } from '../config';
import type { ChunkArtifactDescriptor } from '../types';
import { buildChunkStoragePath } from './storage';

interface ChunkWindow {
  chunkIndex: number;
  startSec: number;
  endSec: number;
  durationSec: number;
  overlapLeadSec: number;
  overlapTailSec: number;
}

const ensureBinaryPath = (binaryPath: string | null | undefined, label: string) => {
  if (!binaryPath) {
    throw new Error(`${label} binary is not available in the current environment.`);
  }

  return binaryPath;
};

const runProcess = (command: string, args: string[], label: string) => {
  return new Promise<void>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve();
        return;
      }

      reject(new Error(`${label} failed with exit code ${code}: ${stderr}`));
    });
  });
};

const runProcessWithStdout = (command: string, args: string[], label: string) => {
  return new Promise<string>((resolve, reject) => {
    const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';

    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString();
    });

    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString();
    });

    child.on('error', reject);
    child.on('close', (code) => {
      if (code === 0) {
        resolve(stdout);
        return;
      }

      reject(new Error(`${label} failed with exit code ${code}: ${stderr}`));
    });
  });
};

export const getMediaDurationSec = async (inputFilePath: string) => {
  const ffprobePath = ensureBinaryPath(ffprobeStatic.path, 'ffprobe');
  const output = await runProcessWithStdout(
    ffprobePath,
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputFilePath,
    ],
    'ffprobe'
  );

  const duration = Number.parseFloat(output.trim());
  if (!Number.isFinite(duration) || duration <= 0) {
    throw new Error('Unable to detect media duration for chunking.');
  }

  return duration;
};

export const buildChunkWindows = (durationSec: number): ChunkWindow[] => {
  const chunkDurationSec = BACKEND_DEFAULTS.chunkDurationSec;
  const overlapSec = BACKEND_DEFAULTS.chunkOverlapSec;
  const stepSec = chunkDurationSec - overlapSec;
  const windows: ChunkWindow[] = [];
  let startSec = 0;
  let chunkIndex = 0;
  const EPSILON = 0.05;

  while (startSec < durationSec - EPSILON) {
    const endSec = Math.min(startSec + chunkDurationSec, durationSec);
    const actualDurationSec = Math.max(endSec - startSec, 0);

    if (actualDurationSec <= EPSILON) {
      break;
    }

    windows.push({
      chunkIndex,
      startSec,
      endSec,
      durationSec: actualDurationSec,
      overlapLeadSec: chunkIndex === 0 ? 0 : Math.min(overlapSec, actualDurationSec),
      overlapTailSec: endSec < durationSec - EPSILON ? Math.min(overlapSec, actualDurationSec) : 0,
    });

    if (endSec >= durationSec - EPSILON) {
      break;
    }

    startSec += stepSec;
    chunkIndex += 1;
  }

  return windows;
};

const padChunkNumber = (index: number) => String(index + 1).padStart(3, '0');

export const chunkMediaFile = async (
  inputFilePath: string,
  uid: string,
  jobId: string,
  uploadChunk: (localPath: string, destinationPath: string, contentType: string) => Promise<number>
): Promise<{ chunks: ChunkArtifactDescriptor[]; sourceDurationSec: number }> => {
  const ffmpegBinaryPath = ensureBinaryPath(ffmpegPath, 'ffmpeg');
  const sourceDurationSec = await getMediaDurationSec(inputFilePath);
  const windows = buildChunkWindows(sourceDurationSec);
  const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), `chunk-${jobId}-`));
  const chunks: ChunkArtifactDescriptor[] = [];

  try {
    for (const window of windows) {
      const fileName = `chunk-${padChunkNumber(window.chunkIndex)}.${BACKEND_DEFAULTS.chunkFormat}`;
      const localChunkPath = path.join(tempDir, fileName);
      const destinationPath = buildChunkStoragePath(uid, jobId, fileName);

      await runProcess(
        ffmpegBinaryPath,
        [
          '-y',
          '-ss',
          window.startSec.toString(),
          '-i',
          inputFilePath,
          '-t',
          window.durationSec.toString(),
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '64k',
          localChunkPath,
        ],
        `ffmpeg chunk ${window.chunkIndex}`
      );

      const sizeBytes = await uploadChunk(localChunkPath, destinationPath, 'audio/mpeg');
      chunks.push({
        chunkIndex: window.chunkIndex,
        storagePath: destinationPath,
        fileName,
        startSec: window.startSec,
        endSec: window.endSec,
        durationSec: window.durationSec,
        overlapLeadSec: window.overlapLeadSec,
        overlapTailSec: window.overlapTailSec,
        contentType: 'audio/mpeg',
        sizeBytes,
      });
    }
  } finally {
    await fs.rm(tempDir, { recursive: true, force: true });
  }

  return { chunks, sourceDurationSec };
};