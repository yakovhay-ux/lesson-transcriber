import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { getFirestore } from 'firebase-admin/firestore';
import { COLLECTIONS } from '../config';

const adminApp = getApps().length > 0 ? getApp() : initializeApp();

export const adminDb = getFirestore(adminApp);

export const userDocPath = (uid: string) => `${COLLECTIONS.users}/${uid}`;

export const transcriptionJobDocPath = (uid: string, jobId: string) =>
  `${userDocPath(uid)}/${COLLECTIONS.transcriptionJobs}/${jobId}`;

export const transcriptionJobDocRef = (uid: string, jobId: string) =>
  adminDb.doc(transcriptionJobDocPath(uid, jobId));

export const transcriptionChunkDocPath = (uid: string, jobId: string, chunkId: string) =>
  `${transcriptionJobDocPath(uid, jobId)}/${COLLECTIONS.transcriptionChunks}/${chunkId}`;

export const transcriptionChunkDocRef = (uid: string, jobId: string, chunkId: string) =>
  adminDb.doc(transcriptionChunkDocPath(uid, jobId, chunkId));

export const transcriptionChunkCollectionRef = (uid: string, jobId: string) =>
  transcriptionJobDocRef(uid, jobId).collection(COLLECTIONS.transcriptionChunks);

export const transcriptArtifactDocPath = (uid: string, jobId: string, artifactId: string) =>
  `${transcriptionJobDocPath(uid, jobId)}/${COLLECTIONS.transcriptArtifacts}/${artifactId}`;

export const transcriptArtifactDocRef = (uid: string, jobId: string, artifactId: string) =>
  adminDb.doc(transcriptArtifactDocPath(uid, jobId, artifactId));

export const transcriptArtifactCollectionRef = (uid: string, jobId: string) =>
  transcriptionJobDocRef(uid, jobId).collection(COLLECTIONS.transcriptArtifacts);

export const deviceDocPath = (uid: string, deviceId: string) =>
  `${userDocPath(uid)}/${COLLECTIONS.devices}/${deviceId}`;