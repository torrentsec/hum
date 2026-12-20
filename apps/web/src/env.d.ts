// Build-time settings (Vite `VITE_*`).
interface ImportMetaEnv {
  /** The live Worker's base URL, e.g. `https://hum-live.example.workers.dev`. Unset: this page's origin. */
  readonly VITE_LIVE_URL?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
