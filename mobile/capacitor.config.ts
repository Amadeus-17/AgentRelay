import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'local.deskduo.app',
  appName: 'AgentRelay',
  webDir: 'dist',
  backgroundColor: '#1e222a',
  android: {
    // MainActivity installs a single unified WindowInsets listener covering
    // systemBars, displayCutout, and docked IME so Capacitor's edgeToEdgeHandler
    // never drops IME insets or fights our WebView margins.
    adjustMarginsForEdgeToEdge: 'disable',
  },
  ios: {
    contentInset: 'never',
    scrollEnabled: false,
    preferredContentMode: 'mobile',
    backgroundColor: '#1e222a',
    includePlugins: ['@capacitor/app', '@capacitor/network'],
    handleApplicationNotifications: false,
  },
  server: {
    androidScheme: 'https',
  },
};

export default config;
