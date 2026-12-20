declare const __APP_VERSION__: string;

const rawVersion =
  typeof __APP_VERSION__ === 'string' && __APP_VERSION__.trim().length > 0
    ? __APP_VERSION__.trim()
    : '1.0.0';

export const APP_CONFIG = {
  version: rawVersion,
  versionLabel: rawVersion.startsWith('v') ? rawVersion : `v${rawVersion}`,
} as const;
