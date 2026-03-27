import { initializeApp } from 'firebase/app';
import { getAuth, GoogleAuthProvider, signInWithPopup, signOut, onAuthStateChanged, User, browserLocalPersistence, setPersistence } from 'firebase/auth';
import { getFirestore, collection, doc, setDoc, getDoc, getDocs, query, where, deleteDoc, onSnapshot, writeBatch, getDocFromServer } from 'firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';

// Initialize Firebase
const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
export const db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

// Use localStorage so auth state persists across tabs/restarts without
// relying on sessionStorage, which causes "missing initial state" errors.
// We store the promise so loginWithGoogle can await it before opening the popup.
export const authReady = setPersistence(auth, browserLocalPersistence).catch(() => {});

// Auth functions
export const loginWithGoogle = async () => {
  try {
    await authReady;
    const result = await signInWithPopup(auth, googleProvider);
    return result.user;
  } catch (error: any) {
    // טיפול בשגיאות נפוצות של popup
    if (error.code === 'auth/cancelled-popup-request' || error.code === 'auth/popup-closed-by-user') {
      // מחזיר null במקום לזרוק שגיאה, כדי לא להפריע ל-UX
      return null;
    }
    // טיפול בשגיאות רשת או חסימת פופאפ
    if (error.code === 'auth/network-request-failed') {
      alert('שגיאת רשת. בדוק חיבור לאינטרנט ונסה שוב.');
      return null;
    }
    if (error.code === 'auth/popup-blocked') {
      alert('הדפדפן חסם את חלון ההתחברות. אפשר פופ-אפים ונסה שוב.');
      return null;
    }
    console.error("Error logging in with Google:", error);
    throw error;
  }
};

export const logout = async () => {
  try {
    await signOut(auth);
  } catch (error) {
    console.error("Error logging out:", error);
    throw error;
  }
};

// Error handling for Firestore
export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  }
}

export function handleFirestoreError(error: unknown, operationType: OperationType, path: string | null) {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo: auth.currentUser?.providerData.map(provider => ({
        providerId: provider.providerId,
        displayName: provider.displayName,
        email: provider.email,
        photoUrl: provider.photoURL
      })) || []
    },
    operationType,
    path
  }
  console.error('Firestore Error:', errInfo);
  const humanMessage = `Firestore ${operationType} failed${path ? ` (${path})` : ''}: ${errInfo.error}`;
  const structured = new Error(humanMessage);
  (structured as Error & { firestoreInfo: FirestoreErrorInfo }).firestoreInfo = errInfo;
  throw structured;
}

// Test connection
export async function testConnection() {
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if(error instanceof Error && error.message.includes('the client is offline')) {
      console.error("Please check your Firebase configuration. ");
    }
  }
}
