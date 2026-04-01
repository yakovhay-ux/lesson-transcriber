import React, { useState, useEffect, useRef } from 'react';

// Minimal type declarations for dynamically-loaded Google APIs (gapi + GSI).
declare global {
  interface Window {
    gapi: {
      load: (module: string, callback: () => void) => void;
      /** Present after gapi.client loads (OAuth token for Drive export, etc.). */
      client?: {
        getToken: () => { access_token?: string } | null | undefined;
      };
    };
    google: {
      accounts: {
        oauth2: {
          initTokenClient: (config: GsiTokenClientConfig) => GsiTokenClient;
        };
      };
      picker: {
        DocsView: new (viewId?: string) => {
          setIncludeFolders: (val: boolean) => typeof this;
          setParent: (id: string) => typeof this;
          setEnableDrives: (val: boolean) => typeof this;
        };
        ViewId: { DOCS: string; FOLDERS: string };
        Feature: { SUPPORT_DRIVES: string };
        PickerBuilder: new () => {
          addView: (view: unknown) => typeof this;
          enableFeature: (feature: string) => typeof this;
          setOAuthToken: (token: string) => typeof this;
          setAppId: (id: string) => typeof this;
          setCallback: (cb: (data: PickerCallbackData) => void) => typeof this;
          build: () => { setVisible: (val: boolean) => void };
        };
        Action: { PICKED: string };
        Response: { DOCUMENTS: string };
        Document: { ID: string; NAME: string; MIME_TYPE: string };
      };
    };
  }
}

interface GsiTokenClientConfig {
  client_id: string;
  scope: string;
  ux_mode: string;
  callback: (response: GsiTokenResponse) => void;
}

interface GsiTokenClient {
  requestAccessToken: (options: { prompt: string }) => void;
}

interface GsiTokenResponse {
  access_token: string;
  error?: string;
}

interface PickerCallbackData {
  action: string;
  [key: string]: unknown;
}

const CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || '331818167389-r41dcknve6r3vok3m5d7q8gns8ndv9hp.apps.googleusercontent.com';
const APP_ID = import.meta.env.VITE_GOOGLE_APP_ID || '331818167389';
const SCOPES = 'https://www.googleapis.com/auth/drive.readonly';

interface DrivePickerProps {
  onFileSelected: (fileUrl: string, fileName: string, fileType: string, token: string) => void;
  disabled?: boolean;
}

export const DrivePicker: React.FC<DrivePickerProps> = ({ onFileSelected, disabled }) => {
  const [pickerApiLoaded, setPickerApiLoaded] = useState(false);
  const [tokenClient, setTokenClient] = useState<GsiTokenClient | null>(null);
  const pickerApiLoadedRef = useRef(false);
  const onFileSelectedRef = useRef(onFileSelected);
  useEffect(() => { onFileSelectedRef.current = onFileSelected; }, [onFileSelected]);

  useEffect(() => {
    const injectedScripts: HTMLScriptElement[] = [];

    // Load the Google Picker API
    const loadGapi = () => {
      const onPickerLoaded = () => {
        pickerApiLoadedRef.current = true;
        setPickerApiLoaded(true);
      };
      if (window.gapi) {
        window.gapi.load('picker', onPickerLoaded);
      } else {
        const script = document.createElement('script');
        script.src = 'https://apis.google.com/js/api.js';
        script.onload = () => {
          window.gapi.load('picker', onPickerLoaded);
        };
        document.body.appendChild(script);
        injectedScripts.push(script);
      }
    };

    // Load Google Identity Services (GSI)
    const loadGsi = () => {
      const initClient = () => {
        const client = window.google.accounts.oauth2.initTokenClient({
          client_id: CLIENT_ID,
          scope: SCOPES,
          ux_mode: 'popup',
          callback: (response: GsiTokenResponse) => {
            if (response.error !== undefined) {
              console.error('GSI Error:', response.error);
              return;
            }
            // Use ref so we always read current pickerApiLoaded, not a stale closure
            if (!pickerApiLoadedRef.current) {
              console.error('Picker API not loaded yet');
              return;
            }
            createPickerWithToken(response.access_token);
          },
        });
        setTokenClient(client);
      };

      if (window.google?.accounts?.oauth2) {
        initClient();
      } else {
        const script = document.createElement('script');
        script.src = 'https://accounts.google.com/gsi/client';
        script.onload = () => initClient();
        document.body.appendChild(script);
        injectedScripts.push(script);
      }
    };

    loadGapi();
    loadGsi();

    return () => {
      injectedScripts.forEach(s => s.parentNode?.removeChild(s));
    };
  }, []);

  const handleOpenPicker = () => {
    if (!tokenClient) return;
    // Request an access token; this will prompt the user to choose account if needed
    tokenClient.requestAccessToken({ prompt: 'select_account' });
  };

  const createPickerWithToken = (accessToken: string) => {
    // "My Drive" personal view — starts from the user's root folder
    const myDriveView = new window.google.picker.DocsView(window.google.picker.ViewId.DOCS)
      .setIncludeFolders(true)
      .setParent('root');

    // Shared Drives view (Google Workspace team drives)
    const sharedDrivesView = new window.google.picker.DocsView(window.google.picker.ViewId.DOCS)
      .setIncludeFolders(true)
      .setEnableDrives(true);

    const picker = new window.google.picker.PickerBuilder()
      .addView(myDriveView)
      .addView(sharedDrivesView)
      .enableFeature(window.google.picker.Feature.SUPPORT_DRIVES)
      .setOAuthToken(accessToken)
      .setAppId(APP_ID)
      .setCallback((data: PickerCallbackData) => {
        if (data.action === window.google.picker.Action.PICKED) {
          const doc = data[window.google.picker.Response.DOCUMENTS][0];
          const fileId = doc[window.google.picker.Document.ID];
          const fileName = doc[window.google.picker.Document.NAME];
          const mimeType = doc[window.google.picker.Document.MIME_TYPE];
          const fileUrl = `https://www.googleapis.com/drive/v3/files/${fileId}?alt=media`;
          onFileSelectedRef.current(fileUrl, fileName, mimeType || 'application/octet-stream', accessToken);
        }
      })
      .build();

    picker.setVisible(true);
  };

  const handleDriveClick = (e: React.MouseEvent) => {
    e.preventDefault();
    handleOpenPicker();
  };

  return (
    <button
      onClick={handleDriveClick}
      disabled={disabled || !pickerApiLoaded || !tokenClient}
      className={`px-4 py-3 rounded-xl font-medium transition-all shadow-md shadow-emerald-500/20 text-white w-full
        ${disabled || !pickerApiLoaded || !tokenClient
          ? 'bg-emerald-300 cursor-not-allowed opacity-70'
          : 'bg-gradient-to-r from-emerald-500 to-teal-600 hover:from-emerald-400 hover:to-teal-500 hover:shadow-lg hover:-translate-y-0.5 active:translate-y-0'
        }
      `}
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: '0.5rem',
      }}
    >
      <svg viewBox="0 0 24 24" width="20" height="20" stroke="currentColor" strokeWidth="2" fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path d="M21.1 12.7 13 20.8l-7.1-7.1"></path>
        <path d="m14 14-8.8-8.8"></path>
        <path d="M10 2 2 10l8 8"></path>
      </svg>
      {pickerApiLoaded ? 'Drive בחר מ-' : 'טוען Drive...'}
    </button>
  );
};
