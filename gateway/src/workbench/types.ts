export type WorkbenchAgent = 'codex' | 'antigravity' | 'claude';

export type AppBindingKey = 'codex' | 'antigravity' | 'claudeDesktop' | 'claudeCli' | 'claude';

export type WorkbenchTaskState =
  | 'queued'
  | 'accepted'
  | 'running'
  | 'background_running'
  | 'waiting_question'
  | 'waiting_approval'
  | 'completed'
  | 'failed'
  | 'interrupted'
  | 'stale_unverified'
  | 'unknown'
  | 'offline';

export type WorkbenchTaskGroup = 'needs_me' | 'running' | 'completed' | 'idle';

export type WorkbenchNavSection =
  | 'overview'
  | 'needs_me'
  | 'running'
  | 'completed'
  | 'apps'
  | 'devices';

export type WorkbenchTheme = 'light' | 'dark';

export interface WorkbenchOpenHint {
  app: string;
  label: string;
  actionNote: string;
}

export interface WorkbenchGatewayConnections {
  total: number;
  mobile: number;
  web: number;
  foreground: number;
  providerRpc?: boolean;
}

export interface WorkbenchGatewayInfo {
  online?: boolean;
  version?: string | null;
  startedAt?: string | null;
  hostname?: string | null;
  port?: number | null;
  phoneLanReady?: boolean;
  lanUrls?: string[];
  tailscaleUrls?: string[];
  connections?: number | WorkbenchGatewayConnections;
  passwordConfigured?: boolean;
  error?: string | null;
}

export interface WorkbenchProviderSummary {
  agent: WorkbenchAgent;
  label: string;
  status: 'online' | 'degraded' | 'offline' | 'unconfigured' | 'error' | string;
  statusLabel: string;
  runtimeLabel?: string | null;
  runningCount: number;
  backgroundCount: number;
  needsMeCount: number;
  completedCount: number;
  failedCount: number;
  totalLoaded: number;
  partial: boolean;
  partialReason?: string | null;
  error?: string | null;
  lastSuccessAt: string | null;
  capabilities?: Record<string, boolean | string | undefined>;
}

export interface WorkbenchTaskItem {
  identityKey: string;
  agent: WorkbenchAgent;
  id: string;
  scope?: string | null;
  runtimeLabel?: string | null;
  runId?: string | null;
  turnId?: string | null;
  title: string;
  project: string;
  workspace?: string | null;
  state: WorkbenchTaskState;
  stateLabel: string;
  group: WorkbenchTaskGroup;
  waitReason?: string | null;
  pendingApprovals?: number;
  pendingQuestions?: number;
  summary: string;
  latestStep?: string | null;
  updatedAt: string | null;
  lastActivityAt?: string | null;
  backgroundRunning?: boolean;
  backgroundState?: string | null;
  hasExplicitCompletion: boolean;
  openHint: WorkbenchOpenHint;
}

export interface WorkbenchDeviceSummary {
  id: string;
  name: string;
  platform?: string | null;
  connected?: boolean;
  createdAt?: string | number | null;
  lastSeenAt?: string | number | null;
  expiresAt?: string | number | null;
  transport?: string | null;
}

export interface WorkbenchOptionalCapabilities {
  dshDiscovered?: boolean;
  dshAvailable?: boolean;
  dshLabel?: string | null;
  usageAvailable?: boolean;
  butlerAvailable?: boolean;
}

export interface WorkbenchSnapshotCounts {
  needsMe: number;
  running: number;
  completed: number;
  total: number;
}

export interface WorkbenchSnapshotResponse {
  ok: boolean;
  generatedAt: string;
  gateway: WorkbenchGatewayInfo;
  providers: WorkbenchProviderSummary[];
  tasks: WorkbenchTaskItem[];
  counts: WorkbenchSnapshotCounts;
  partial: boolean;
  warnings: string[];
  devices: WorkbenchDeviceSummary[];
  optionalCapabilities?: WorkbenchOptionalCapabilities;
  error?: string | null;
}

export interface WorkbenchTaskMessage {
  id: string;
  role: 'user' | 'assistant' | 'system' | string;
  text: string;
  timestamp?: string | null;
  stepLabel?: string | null;
}

export interface WorkbenchTaskDetailResponse {
  ok: boolean;
  identityKey: string;
  agent: WorkbenchAgent;
  id: string;
  scope?: string | null;
  runtimeLabel?: string | null;
  runId?: string | null;
  turnId?: string | null;
  title: string;
  project: string;
  workspace?: string | null;
  state: WorkbenchTaskState;
  stateLabel: string;
  group: WorkbenchTaskGroup;
  waitReason?: string | null;
  pendingApprovals?: number;
  pendingQuestions?: number;
  updatedAt: string | null;
  fetchedAt: string;
  partial?: boolean;
  partialReason?: string | null;
  openHint: WorkbenchOpenHint;
  messages: WorkbenchTaskMessage[];
  error?: string | null;
}

export interface WorkbenchLogsResponse {
  ok: boolean;
  lines: string[];
  files?: Array<{ name: string; path?: string; size?: number; updatedAt?: string } | string>;
  error?: string | null;
}

export type AppBindingStatus = 'valid' | 'invalid' | 'auto' | 'not_found';

export interface AppCandidate {
  id: string;
  app: string;
  kind: 'appx' | 'exe' | 'cli' | 'wsl' | string;
  productName: string;
  version?: string | null;
  source: string;
  path: string;
  packageFamilyName?: string | null;
  aumid?: string | null;
  verified: boolean;
  verificationLabel?: string | null;
  verificationError?: string | null;
  running?: boolean;
}

export interface AppStatusFlags {
  discovered: boolean;
  pathVerified: boolean;
  bindingSaved: boolean;
  processRunning: boolean;
  bridgeConnected: boolean;
  sessionsReadable: boolean;
}

export interface AppBindingRecord extends AppStatusFlags {
  app: AppBindingKey | WorkbenchAgent | string;
  label: string;
  mode?: 'auto' | 'manual' | string;
  bindingStatus: AppBindingStatus;
  bindingInvalidReason?: string | null;
  selectedKind?: string | null;
  selectedPath?: string | null;
  selectedPackageFamilyName?: string | null;
  selectedAumid?: string | null;
  boundPath?: string | null;
  resolvedPath?: string | null;
  packageFamilyName?: string | null;
  aumid?: string | null;
  displayVersion?: string | null;
  verifiedAt?: string | null;
  bridgeNote?: string | null;
  multiInstanceNote?: string | null;
  candidates: AppCandidate[];
}

export interface ClaudeAuthorizedProject {
  id?: string;
  name?: string;
  cwd: string;
}

export interface ClaudeEnvSummary {
  runtime: 'native' | 'wsl' | string;
  enabled: boolean;
  configWarning?: string | null;
  nativeExecutable?: string | null;
  nativeResolvedExecutable?: string | null;
  nativeProjects: Array<string | ClaudeAuthorizedProject>;
  wslDistribution?: string | null;
  wslUser?: string | null;
  wslExecutable?: string | null;
  wslNodeExecutable?: string | null;
  wslProjects: Array<string | ClaudeAuthorizedProject>;
  wslDistrosAvailable: string[];
  desktopBindingMode?: string | null;
  desktopBindingStatus?: AppBindingStatus | null;
  desktopBindingInvalidReason?: string | null;
  desktopSelectedPath?: string | null;
  desktopCandidates?: AppCandidate[];
  cliCandidates?: AppCandidate[];
  desktopBinding?: AppBindingRecord | null;
}

export interface AppsDiscoveryPayload {
  ok?: boolean;
  scannedAt: string | null;
  configWarning?: string | null;
  apps: {
    codex: AppBindingRecord;
    antigravity: AppBindingRecord;
    claude: AppBindingRecord;
  };
  claudeDesktop?: AppBindingRecord | null;
  claudeEnv?: ClaudeEnvSummary | null;
  error?: string | null;
}

export interface AppVerifyRequest {
  app: AppBindingKey;
  path: string;
  kind?: string;
  packageFamilyName?: string;
  aumid?: string;
  runtime?: 'native' | 'wsl' | string;
}

export interface AppVerifyResponse {
  ok: boolean;
  verified: boolean;
  path?: string | null;
  resolvedPath?: string | null;
  kind?: string | null;
  productName?: string | null;
  version?: string | null;
  publisher?: string | null;
  packageFamilyName?: string | null;
  aumid?: string | null;
  verificationLabel?: string | null;
  verificationError?: string | null;
  error?: string | null;
  code?: string | null;
}

export interface AppBrowseResponse {
  ok: boolean;
  cancelled?: boolean;
  path?: string | null;
  error?: string | null;
}

export interface AppSaveBindingRequest {
  app: AppBindingKey;
  mode?: 'manual' | 'auto';
  kind?: string;
  path?: string;
  executablePath?: string;
  packageFamilyName?: string;
  aumid?: string;
  runtime?: 'native' | 'wsl' | string;
  wslDistribution?: string;
  wslUser?: string;
  wslExecutable?: string;
  wslNodeExecutable?: string;
  confirmRuntimeSwitch?: boolean;
}

export interface AppSaveBindingResponse {
  ok: boolean;
  saved?: boolean;
  needsConfirmation?: boolean;
  warning?: string | null;
  error?: string | null;
  code?: string | null;
  discovery?: AppsDiscoveryPayload | null;
}

export interface AppActionResponse {
  ok: boolean;
  message?: string | null;
  error?: string | null;
  code?: string | null;
  discovery?: AppsDiscoveryPayload | null;
}

export interface HostInfoPayload {
  mode: 'webview2' | 'http';
  hostVersion?: string | null;
  gatewayPort?: number | null;
  gatewayRunning?: boolean;
  gatewayOnline?: boolean;
  gatewayError?: string | null;
  managerUrl?: string | null;
  phonePreviewUrl?: string | null;
  supportsNativeDialogs?: boolean;
  supportsAppLaunch?: boolean;
  platform?: string | null;
}

export type HostPushEvent =
  | { event: 'gateway_changed'; data?: { reason?: string; agent?: string; threadId?: string; at?: string } }
  | { event: 'visibility_changed'; data?: { visible?: boolean } }
  | { event: 'host_status'; data?: Partial<HostInfoPayload> };

export type HostBridgeAction =
  | 'host.info'
  | 'workbench.snapshot'
  | 'workbench.taskDetail'
  | 'workbench.logs'
  | 'apps.scan'
  | 'apps.verify'
  | 'apps.browse'
  | 'apps.saveBinding'
  | 'apps.resetAuto'
  | 'apps.launch'
  | 'apps.openClaudeDialog'
  | 'gateway.start'
  | 'gateway.stop'
  | 'gateway.openManager'
  | 'gateway.openLogsFolder'
  | 'gateway.openPhonePreview'
  | 'host.copyText'
  | 'host.openExternal';

export interface WorkbenchRuntimeConfig {
  token?: string;
  apiBase?: string;
  mockApiBase?: string;
  refreshIntervalMs?: number;
}

declare global {
  interface Window {
    __AGENTRELAY_WORKBENCH_CONFIG__?: WorkbenchRuntimeConfig;
    chrome?: {
      webview?: {
        postMessage: (message: unknown) => void;
        addEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
        removeEventListener: (type: 'message', listener: (event: MessageEvent) => void) => void;
      };
    };
  }
}
