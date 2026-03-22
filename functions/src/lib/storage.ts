import { BACKEND_DEFAULTS } from '../config';

export const buildOriginalUploadPath = (uid: string, jobId: string, fileName: string) =>
  `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/original/${fileName}`;

export const buildResultStoragePath = (uid: string, jobId: string, fileName: string) =>
  `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/results/${fileName}`;

export const buildArtifactStoragePath = (uid: string, jobId: string, fileName: string) =>
  `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/artifacts/${fileName}`;

export const buildChunkStoragePath = (uid: string, jobId: string, fileName: string) =>
  `${BACKEND_DEFAULTS.storageRoot}/${uid}/${jobId}/chunks/${fileName}`;