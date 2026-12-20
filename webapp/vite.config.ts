import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

function loadRunningConfig(): { version: string } {
  const configPath = resolve(__dirname, '../config.json');
  const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as {
    version?: string;
  };
  return {
    version: parsed.version?.trim() || '1.0.0',
  };
}

const runningConfig = loadRunningConfig();

function syncManifestVersion(version: string): Plugin {
  return {
    name: 'sync-manifest-version',
    closeBundle() {
      const distManifest = resolve(__dirname, 'dist/manifest.json');
      try {
        const manifest = JSON.parse(readFileSync(distManifest, 'utf8')) as Record<
          string,
          unknown
        >;
        manifest.version = version;
        writeFileSync(distManifest, `${JSON.stringify(manifest, null, 2)}\n`);
      } catch {
        // Ignore when running dev server without dist/manifest.json
      }
    },
  };
}

export default defineConfig({
  base: './',
  define: {
    __APP_VERSION__: JSON.stringify(runningConfig.version),
  },
  plugins: [react(), syncManifestVersion(runningConfig.version)],
  build: {
    target: 'es2022',
    minify: 'esbuild',
    sourcemap: false,
    cssCodeSplit: false,
  },
});
