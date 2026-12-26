import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'local.deskduo.app',
  appName: 'AgentRelay',
  loggingBehavior: 'none',
  webDir: 'dist',
  backgroundColor: '#0B0B0E',
  server: {
    androidScheme: 'https',
  },
};

export default config;
