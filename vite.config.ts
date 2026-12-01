import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { resolveBuildVersion } from './scripts/version-info.mjs';

export default defineConfig(({ mode }) => {
  const buildVersion = resolveBuildVersion({ mode });

  return {
    plugins: [vue()],
    base: './',
    clearScreen: false,
    define: {
      __APP_VERSION__: JSON.stringify(buildVersion.version),
      __APP_IS_DEBUG__: JSON.stringify(buildVersion.isDebug),
      __APP_VERSION_DISPLAY__: JSON.stringify(buildVersion.displayVersion),
    },
    server: {
      port: 1420,
      strictPort: true,
      host: '0.0.0.0',
    },
    envPrefix: ['VITE_', 'TAURI_ENV_'],
    build: {
      target: 'es2020',
      outDir: 'dist',
      emptyOutDir: true,
    },
  };
});
