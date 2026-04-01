import tailwindcss from '@tailwindcss/vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';
import path from 'path';
import {defineConfig, loadEnv} from 'vite';

export default defineConfig(({mode}) => {
  const env = loadEnv(mode, '.', '');
  const manifestVersion = (env.npm_package_version || '5.21').replace(/(\.0)+$/, '');
  const installName = `מסדר התמלולים v${manifestVersion}`;
  const installShortName = `תמלולים v${manifestVersion}`;
  return {
    plugins: [
      react(), 
      tailwindcss(),
      VitePWA({
        filename: 'sw.js',
        registerType: 'autoUpdate',
        workbox: {
          maximumFileSizeToCacheInBytes: 3 * 1024 * 1024,
          inlineWorkboxRuntime: true,
        },
        includeAssets: ['icon.svg', 'icon-192.png', 'icon-512.png'],
        manifest: {
          name: installName,
          short_name: installShortName,
          description: 'סידור, תיקון וארגון תמלולים בעברית לקבצי טקסט, שמע ווידאו.',
          theme_color: '#4f46e5',
          background_color: '#f5f3ff',
          lang: 'he',
          dir: 'rtl',
          display: 'standalone',
          start_url: '/',
          id: '/?v=5.22',
          icons: [
            {
              src: 'icon-192.png',
              sizes: '192x192',
              type: 'image/png',
              purpose: 'any maskable'
            },
            {
              src: 'icon-512.png',
              sizes: '512x512',
              type: 'image/png',
              purpose: 'any maskable'
            },
            {
              src: 'icon.svg',
              sizes: 'any',
              type: 'image/svg+xml',
              purpose: 'any'
            }
          ]
        },
        devOptions: {
          enabled: true,
          type: 'module',
        }
      })
    ],
    resolve: {
      alias: {
        '@': path.resolve(__dirname, '.'),
      },
    },
    define: {
      'process.env.GEMINI_API_KEY': JSON.stringify(env.GEMINI_API_KEY)
    },
    server: {
      // HMR is disabled in AI Studio via DISABLE_HMR env var.
      // Do not modifyâfile watching is disabled to prevent flickering during agent edits.
      hmr: process.env.DISABLE_HMR !== 'true',
      host: true,
      allowedHosts: true,
    },
  };
});
