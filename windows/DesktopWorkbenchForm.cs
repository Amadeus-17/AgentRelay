using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Net;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static partial class Program
{
    static partial void TryRunWorkbenchPreview(string[] args, ref bool handled, ref int exitCode)
    {
        if (args == null || args.Length == 0) return;
        bool isRelayCheck = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (String.Equals(args[i], "--relay-check", StringComparison.OrdinalIgnoreCase))
            {
                isRelayCheck = true;
                break;
            }
        }
        if (isRelayCheck)
        {
            handled = true;
            string relayRootDir = null;
            string relayClientDir = null;
            int relayExitAfterMs = 0;
            bool relaySmokeHidden = false;
            bool relayDevTools = false;
            try
            {
                for (int i = 0; i < args.Length; i++)
                {
                    var arg = args[i] ?? "";
                    if (String.Equals(arg, "--relay-check", StringComparison.OrdinalIgnoreCase)) continue;
                    if (String.Equals(arg, "--devtools", StringComparison.OrdinalIgnoreCase)) { relayDevTools = true; continue; }
                    if (String.Equals(arg, "--smoke-hidden", StringComparison.OrdinalIgnoreCase) ||
                        String.Equals(arg, "--no-activate", StringComparison.OrdinalIgnoreCase))
                    {
                        relaySmokeHidden = true;
                        continue;
                    }
                    if (String.Equals(arg, "--data-dir", StringComparison.OrdinalIgnoreCase))
                    {
                        if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --data-dir.");
                        relayRootDir = args[++i];
                        continue;
                    }
                    if (String.Equals(arg, "--client-dir", StringComparison.OrdinalIgnoreCase))
                    {
                        if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --client-dir.");
                        relayClientDir = args[++i];
                        continue;
                    }
                    if (String.Equals(arg, "--exit-after-ms", StringComparison.OrdinalIgnoreCase))
                    {
                        if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --exit-after-ms.");
                        int parsedMs;
                        if (!Int32.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedMs) || parsedMs < 100 || parsedMs > 600000)
                            throw new ArgumentException("Invalid --exit-after-ms (expected 100..600000).");
                        relayExitAfterMs = parsedMs;
                        continue;
                    }
                    throw new ArgumentException("Unknown --relay-check argument: " + arg);
                }

                string effectiveRelayRoot;
                if (!String.IsNullOrWhiteSpace(relayRootDir))
                {
                    if (!Path.IsPathRooted(relayRootDir))
                        throw new ArgumentException("--data-dir must be an absolute path.");
                    effectiveRelayRoot = Path.GetFullPath(relayRootDir);
                }
                else
                {
                    effectiveRelayRoot = Path.Combine(
                        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                        "AgentRelay", "RelayChecks");
                }
                var uiDir = Path.Combine(effectiveRelayRoot, "ui");
                Directory.CreateDirectory(effectiveRelayRoot);
                Directory.CreateDirectory(uiDir);
                string resolvedRelayClient = !String.IsNullOrWhiteSpace(relayClientDir)
                    ? Path.GetFullPath(relayClientDir)
                    : Path.Combine(Root, "gateway", "dist", "client");

                Application.EnableVisualStyles();
                Application.SetCompatibleTextRenderingDefault(false);
                Icon appIcon = null;
                try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }
                try
                {
                    var isolated = new DeskDuoTray.DesktopWorkbenchOptions
                    {
                        RelayCheckOnly = true,
                        SmokeHidden = relaySmokeHidden,
                        ExitAfterMs = relayExitAfterMs,
                        AllowDevTools = relayDevTools,
                        InstallRoot = Root,
                        DataDirectory = uiDir,
                        RelayDataDirectory = effectiveRelayRoot,
                        GatewayPort = 0,
                        ClientDirectory = resolvedRelayClient,
                        HostVersion = TrayManager.CurrentInstalledVersion(),
                        BrandIcon = appIcon
                    };
                    using (var window = new DeskDuoTray.DesktopWorkbenchForm(isolated, null))
                        Application.Run(window);
                    exitCode = 0;
                }
                finally
                {
                    if (appIcon != null) appIcon.Dispose();
                }
            }
            catch (Exception ex)
            {
                try { Console.Error.WriteLine("Relay check error: " + ex.Message); } catch { }
                exitCode = 2;
            }
            return;
        }
        bool isPreview = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (String.Equals(args[i], "--workbench-preview", StringComparison.OrdinalIgnoreCase))
            {
                isPreview = true;
                break;
            }
        }
        if (!isPreview) return;

        handled = true;
        string dataDir = null;
        string mockFile = null;
        string clientDir = null;
        int gatewayPort = 0;
        int exitAfterMs = 0;
        bool allowDevTools = false;
        bool useLegacyUi = false;
        bool smokeHidden = false;

        try
        {
            for (int i = 0; i < args.Length; i++)
            {
                var arg = args[i] ?? "";
                if (String.Equals(arg, "--workbench-preview", StringComparison.OrdinalIgnoreCase))
                {
                    continue;
                }
                if (String.Equals(arg, "--devtools", StringComparison.OrdinalIgnoreCase))
                {
                    allowDevTools = true;
                    continue;
                }
                if (String.Equals(arg, "--legacy-ui", StringComparison.OrdinalIgnoreCase))
                {
                    useLegacyUi = true;
                    continue;
                }
                if (String.Equals(arg, "--smoke-hidden", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(arg, "--no-activate", StringComparison.OrdinalIgnoreCase))
                {
                    smokeHidden = true;
                    continue;
                }
                if (String.Equals(arg, "--data-dir", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --data-dir.");
                    dataDir = args[++i];
                    continue;
                }
                if (String.Equals(arg, "--gateway-port", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --gateway-port.");
                    int parsed;
                    if (!Int32.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out parsed) || parsed < 1024 || parsed > 65535)
                        throw new ArgumentException("Invalid --gateway-port (expected 1024..65535).");
                    gatewayPort = parsed;
                    continue;
                }
                if (String.Equals(arg, "--mock-file", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --mock-file.");
                    mockFile = args[++i];
                    continue;
                }
                if (String.Equals(arg, "--client-dir", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --client-dir.");
                    clientDir = args[++i];
                    continue;
                }
                if (String.Equals(arg, "--exit-after-ms", StringComparison.OrdinalIgnoreCase))
                {
                    if (i + 1 >= args.Length) throw new ArgumentException("Missing value for --exit-after-ms.");
                    int parsedMs;
                    if (!Int32.TryParse(args[++i], NumberStyles.Integer, CultureInfo.InvariantCulture, out parsedMs) || parsedMs < 100 || parsedMs > 600000)
                        throw new ArgumentException("Invalid --exit-after-ms (expected 100..600000).");
                    exitAfterMs = parsedMs;
                    continue;
                }
                throw new ArgumentException("Unknown preview argument: " + arg);
            }

            if (String.IsNullOrWhiteSpace(dataDir) || !Path.IsPathRooted(dataDir))
                throw new ArgumentException("--workbench-preview requires an absolute --data-dir <tempDir> for full isolation.");

            var fullDataDir = Path.GetFullPath(dataDir);
            Directory.CreateDirectory(fullDataDir);

            string resolvedClientDir = !String.IsNullOrWhiteSpace(clientDir)
                ? Path.GetFullPath(clientDir)
                : Path.Combine(Root, "gateway", "dist", "client");

            string resolvedMockFile = null;
            if (!String.IsNullOrWhiteSpace(mockFile))
            {
                resolvedMockFile = Path.GetFullPath(mockFile);
                if (!File.Exists(resolvedMockFile))
                    throw new FileNotFoundException("Mock fixture file not found.", resolvedMockFile);
            }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            Icon appIcon = null;
            try { appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath); } catch { }

            var options = new DeskDuoTray.DesktopWorkbenchOptions
            {
                IsPreviewMode = true,
                UseLegacyUi = useLegacyUi,
                SmokeHidden = smokeHidden,
                InstallRoot = Root,
                DataDirectory = fullDataDir,
                ClientDirectory = resolvedClientDir,
                GatewayPort = gatewayPort,
                MockFilePath = resolvedMockFile,
                ExitAfterMs = exitAfterMs,
                AllowDevTools = allowDevTools,
                HostVersion = TrayManager.CurrentInstalledVersion(),
                BrandIcon = appIcon
            };

            try
            {
                using (var form = new DeskDuoTray.DesktopWorkbenchForm(options, null))
                {
                    Application.Run(form);
                }
                exitCode = 0;
            }
            finally
            {
                if (appIcon != null) appIcon.Dispose();
            }
        }
        catch (Exception ex)
        {
            try { Console.Error.WriteLine("Workbench preview error: " + ex.Message); } catch { }
            exitCode = 2;
        }
    }
}

internal sealed partial class TrayManager
{
    private DeskDuoTray.DesktopWorkbenchForm workbenchForm;

    static partial void CheckWorkbenchBundle(string folder, ref bool present)
    {
        if (!present) return;
        var required = new[]
        {
            Path.Combine(folder, "Microsoft.Web.WebView2.Core.dll"),
            Path.Combine(folder, "Microsoft.Web.WebView2.WinForms.dll"),
            Path.Combine(folder, "WebView2Loader.dll"),
            Path.Combine(folder, "WebView2-LICENSE.txt"),
            Path.Combine(folder, "WebView2-NOTICE.txt")
        };
        for (int i = 0; i < required.Length; i++)
        {
            if (!File.Exists(required[i]))
            {
                present = false;
                return;
            }
        }
        var flutterUiIndex = Path.Combine(folder, "gateway", "dist", "client", "desktop-ui", "index.html");
        var legacyWorkbench = Path.Combine(folder, "gateway", "dist", "client", "workbench.html");
        if (!File.Exists(flutterUiIndex) && !File.Exists(legacyWorkbench))
        {
            present = false;
        }
    }

    private System.Threading.Timer eventRetentionTimer;
    partial void InitializeWorkbenchHost(ContextMenuStrip menu, bool loginStart)
    {
        // Separated from the WebView lifetime. A missing policy always keeps all records.
        eventRetentionTimer = new System.Threading.Timer(_ => {
            try { new DeskDuoTray.BridgeEventStorage().Maintain(); }
            catch (Exception e) { WriteTrayDiagnostic("Event retention skipped: " + e.GetType().Name); }
        }, null, TimeSpan.FromMinutes(2), TimeSpan.FromHours(1));
        if (!loginStart)
        {
            OnUi(() => EnsureAndPresentWorkbench());
        }
    }

    partial void OpenWorkbenchWindowHook(bool devices, ref bool handled)
    {
        if (devices && (UseLegacyUi || !File.Exists(Path.Combine(root, "gateway", "dist", "client", "desktop-ui", "index.html"))))
            return; // Legacy builds keep the authenticated manager fallback.
        handled = true;
        EnsureAndPresentWorkbench(devices);
    }

    partial void NotifyWorkbenchGatewayStatus(GatewayStatus gateway)
    {
        if (workbenchForm == null || workbenchForm.IsDisposed) return;
        bool online = gateway != null && gateway.IsGateway;
        string error = null;
        if (!online)
            error = (gateway != null && gateway.IsListening) ? "4545 端口被其他程序占用" : recovery.Status(DateTime.UtcNow);
        workbenchForm.NotifyTrayGatewayStatus(online, HasOwnedGateway, gateway != null ? gateway.Version : null, error);
    }

    partial void DisposeWorkbenchHost()
    {
        if (eventRetentionTimer != null) { eventRetentionTimer.Dispose(); eventRetentionTimer=null; }
        if (workbenchForm != null)
        {
            try
            {
                if (!workbenchForm.IsDisposed)
                {
                    workbenchForm.ForceCloseFromHost();
                    workbenchForm.Dispose();
                }
            }
            catch { }
            workbenchForm = null;
        }
    }

    private void EnsureAndPresentWorkbench(bool devices = false)
    {
        try
        {
            if (workbenchForm == null || workbenchForm.IsDisposed)
            {
                string dataDir = null;
                string dataDirError = null;
                try
                {
                    dataDir = ResolveGatewayDataDirectory(root);
                }
                catch (Exception ex)
                {
                    dataDirError = ex.Message;
                    dataDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DeskDuo", "GatewayData");
                }

                var options = new DeskDuoTray.DesktopWorkbenchOptions
                {
                    IsPreviewMode = false,
                    UseLegacyUi = UseLegacyUi,
                    InstallRoot = root,
                    DataDirectory = dataDir,
                    DataDirectoryError = dataDirError,
                    ClientDirectory = Path.Combine(root, "gateway", "dist", "client"),
                    GatewayPort = GatewayPort,
                    HostVersion = CurrentInstalledVersion(),
                    BrandIcon = brandIcon,
                    AllowDevTools = String.Equals(Environment.GetEnvironmentVariable("AGENTRELAY_WORKBENCH_DEVTOOLS"), "1", StringComparison.Ordinal)
                };

                workbenchForm = new DeskDuoTray.DesktopWorkbenchForm(options, new TrayWorkbenchCallbacks(this));
            }
            // Select the destination before "visible" can wake the previous
            // conversation's polling loop and reload its history.
            workbenchForm.RequestTrayPage(devices);
            workbenchForm.PresentWindow();
            if (lastGatewayStatus != null)
                NotifyWorkbenchGatewayStatus(lastGatewayStatus);
        }
        catch (Exception ex)
        {
            WriteTrayDiagnostic("Workbench window open failed: " + ex.GetType().Name + ": " + ex.Message);
            MessageBox.Show("无法打开 AgentRelay 工作台窗口：" + ex.Message, "AgentRelay 工作台", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private sealed class TrayWorkbenchCallbacks : DeskDuoTray.IDesktopWorkbenchHostCallbacks
    {
        private readonly TrayManager tray;

        public TrayWorkbenchCallbacks(TrayManager tray)
        {
            this.tray = tray;
        }

        public bool GatewayRunning
        {
            get { return tray.LastGatewayStatus != null && tray.LastGatewayStatus.IsGateway; }
        }

        public bool HasOwnedGateway
        {
            get { return tray.HasOwnedGateway; }
        }

        public string GatewayVersion
        {
            get { return tray.LastGatewayStatus != null ? tray.LastGatewayStatus.Version : null; }
        }

        public void StartGateway() { tray.RequestGatewayStart(); }
        public void StopGateway() { tray.RequestGatewayStop(); }
        public void OpenManager() { TrayManager.OpenManager(); }
        public void OpenLogsDirectory() { tray.RequestOpenLogsDirectory(); }
        public void OpenPhoneWebPreviews() { tray.RequestOpenPhoneWebPreviews(); }
        public void OpenClaudeDialog() { tray.RequestOpenClaudeDialog(); }
        public void LogDiagnostic(string message) { tray.LogDiagnostic(message); }
    }
}

namespace DeskDuoTray
{
    public sealed class DesktopWorkbenchOptions
    {
        public bool RelayCheckOnly;
        public bool IsPreviewMode;
        public bool UseLegacyUi;
        public bool SmokeHidden;
        public string InstallRoot = "";
        public string DataDirectory = "";
        public string RelayDataDirectory;
        public string DataDirectoryError;
        public string ClientDirectory = "";
        public int GatewayPort = 4545;
        public string MockFilePath;
        public int ExitAfterMs;
        public bool AllowDevTools;
        public string HostVersion = "";
        public Icon BrandIcon;
    }

    public interface IDesktopWorkbenchHostCallbacks
    {
        bool GatewayRunning { get; }
        bool HasOwnedGateway { get; }
        string GatewayVersion { get; }
        void StartGateway();
        void StopGateway();
        void OpenManager();
        void OpenLogsDirectory();
        void OpenPhoneWebPreviews();
        void OpenClaudeDialog();
        void LogDiagnostic(string message);
    }

    public sealed class DesktopWorkbenchForm : Form
    {
        public const string VirtualHostName = "agentrelay.local";
        public const string PrimaryDesktopUiUrl = "https://agentrelay.local/desktop-ui/index.html";
        public const string WorkbenchStartUrl = "https://agentrelay.local/workbench.html";
        public const string WebView2DownloadUrl = "https://developer.microsoft.com/en-us/microsoft-edge/webview2/";
        private const string DesktopTokenFileName = "desktop-workbench.token";
        private const string DesktopTokenHeader = "X-AgentRelay-Desktop-Token";
        private const int MaxInboundMessageBytes = 2 * 1024 * 1024;
        private const int MaxJsonPayloadBytes = 8 * 1024 * 1024;
        private const int MaxSendTextLength = 16000;
        // Match the shared desktop gateway limit. Keep the WebView RPC envelope under 2 MiB.
        private const int MaxSendImageBytes = 640 * 1024;
        private const int MaxSendImageCount = 8;
        private const int MaxIdentifierLength = 256;
        private const int MaxMockOpLedgerEntries = 512;
        private const string OfflineProvidersJson = "{\"ok\":false,\"providers\":[]}";

        private static readonly HashSet<string> AllowedActions = new HashSet<string>(StringComparer.Ordinal)
        {
            "host.info",
            "host.theme",
            "workbench.snapshot",
            "workbench.taskDetail",
            "workbench.logs",
            "workbench.send",
            "workbench.stop",
            "eventStorage.status",
            "eventStorage.choose",
            "eventStorage.inspect",
            "eventStorage.save",
            "pairing.offer",
            "pairing.status",
            "pairing.cancel",
            "pairing.revoke",
            "network.read",
            "network.validate",
            "network.apply",
            "network.probe",
            "network.device",
            "relay.list", "relay.add", "relay.test", "relay.remove",
            "relay.save", "relay.toggle", "relay.verify",
            "apps.scan",
            "apps.verify",
            "apps.browse",
            "apps.saveBinding",
            "apps.resetAuto",
            "apps.launch",
            "apps.openClaudeDialog",
            "gateway.start",
            "gateway.stop",
            "gateway.openManager",
            "gateway.openLogsFolder",
            "gateway.openPhonePreview",
            "host.copyText",
            "host.openExternal"
        };

        private static readonly HashSet<string> AllowedAgents = new HashSet<string>(StringComparer.Ordinal)
        {
            "codex",
            "antigravity",
            "claude"
        };

        private static readonly HashSet<string> AllowedSendModes = new HashSet<string>(StringComparer.Ordinal)
        {
            "idle",
            "native",
            "steer",
            "queue"
        };

        private sealed class MockOpReceiptEntry
        {
            public string Fingerprint;
            public bool Ok;
            public string Code;
            public string Error;
            public Dictionary<string, object> Data;
        }

        private readonly DesktopWorkbenchOptions options;
        private readonly IDesktopWorkbenchHostCallbacks callbacks;
        private readonly EventStorageSession eventSettings;
        private readonly object sseLock = new object();
        private readonly object gatewayCacheLock = new object();
        private readonly object mockStateLock = new object();
        private readonly Dictionary<string, MockOpReceiptEntry> mockOpLedger = new Dictionary<string, MockOpReceiptEntry>(StringComparer.Ordinal);
        private readonly Queue<string> mockOpLedgerOrder = new Queue<string>();
        private Dictionary<string, object> mockDocState;
        private Dictionary<string, Dictionary<string, object>> mockDetailsState;
        private bool mockStateLoaded;
        private int mockTurnCounter;

        private WebView2 webView;
        private Panel fallbackPanel;
        private System.Windows.Forms.Timer previewExitTimer;
        private CancellationTokenSource sseCts;
        private HttpWebRequest activeSseRequest;
        private bool webViewReady;
        private bool hostInfoDelivered;
        private bool devicesRequested;
        private bool hiddenByUser;
        private bool pairingOfferPending;
        private string activePairingId;
        private int pairingEpoch;
        private bool initializingWebView;
        private int appsPrewarmStarted;
        private bool forceClosing;
        private bool isUiVisible;
        private bool trayGatewayOnline;
        private bool trayHasOwnedGateway;
        private string trayGatewayVersion;
        private string trayGatewayError;
        private string lastGatewaySnapshotRawJson;
        private string previewBrowserVersion;
        private string previewStartUrl;
        private string activeUiEngine = "none";
        private int blockedExternalRequests;
        private bool previewNavigationCompleted;
        private bool previewNavigationSuccess;
        private bool previewFallbackShown;
        private readonly List<string> previewActionsObserved = new List<string>();
        private readonly object previewDiagLock = new object();

        private const int WmDpiChanged = 0x02E0;
        private const uint MonitorDefaultToNearest = 2;
        private const int MdtEffectiveDpi = 0;

        [StructLayout(LayoutKind.Sequential)]
        private struct POINT
        {
            public int X;
            public int Y;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct RECT
        {
            public int Left;
            public int Top;
            public int Right;
            public int Bottom;
        }

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        [DllImport("user32.dll")]
        private static extern IntPtr MonitorFromPoint(POINT pt, uint dwFlags);

        [DllImport("user32.dll")]
        private static extern uint GetDpiForWindow(IntPtr hwnd);

        [DllImport("shcore.dll")]
        private static extern int GetDpiForMonitor(IntPtr hmonitor, int dpiType, out uint dpiX, out uint dpiY);

        private int currentMonitorDpi = 96;

        public DesktopWorkbenchForm(DesktopWorkbenchOptions options, IDesktopWorkbenchHostCallbacks callbacks)
        {
            if (options == null) throw new ArgumentNullException("options");
            eventSettings = new EventStorageSession(options.IsPreviewMode);
            this.options = options;
            this.callbacks = callbacks;
            this.trayGatewayOnline = callbacks != null && callbacks.GatewayRunning;
            this.trayHasOwnedGateway = callbacks != null && callbacks.HasOwnedGateway;
            this.trayGatewayVersion = callbacks != null ? callbacks.GatewayVersion : null;

            Text = options.RelayCheckOnly ? "AgentRelay · 自定义中继验证" : options.IsPreviewMode ? "AgentRelay 工作台（隔离预览）" : "AgentRelay 工作台";
            StartPosition = FormStartPosition.Manual;
            AutoScaleMode = AutoScaleMode.Dpi;
            WindowState = FormWindowState.Normal;
            MaximumSize = Size.Empty;
            ShowInTaskbar = true;
            BackColor = Color.FromArgb(248, 250, 252);
            if (options.BrandIcon != null)
            {
                try { Icon = (Icon)options.BrandIcon.Clone(); } catch { }
            }

            ApplyDpiSafeInitialGeometry();
            if (options.SmokeHidden)
            {
                ShowInTaskbar = false;
                Opacity = 0.0;
                Location = new Point(-32000, -32000);
            }

            Shown += (sender, args) =>
            {
                StartPreviewAutoExitIfConfigured();
                UpdateVisibilityState(true);
                InitializeWebViewIfNeeded();
            };
            VisibleChanged += (sender, args) => EvaluateVisibilityState();
            Resize += (sender, args) => EvaluateVisibilityState();
        }

        protected override bool ShowWithoutActivation
        {
            get { return options != null && options.SmokeHidden; }
        }

        protected override CreateParams CreateParams
        {
            get
            {
                var cp = base.CreateParams;
                if (options != null && options.SmokeHidden)
                {
                    cp.ExStyle |= 0x00000080 | 0x08000000; // WS_EX_TOOLWINDOW | WS_EX_NOACTIVATE
                }
                return cp;
            }
        }

        private bool darkChrome;
        private bool applyingChrome;

        [DllImport("dwmapi.dll")]
        private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, ref int value, int size);

        private static int SetDwmInt(IntPtr hwnd, int attribute, int value)
        {
            return DwmSetWindowAttribute(hwnd, attribute, ref value, sizeof(int));
        }

        // Keep the native non-client frame, system buttons, Snap layouts and resize handles.
        // DWM expects COLORREF (BGR). Independent HRESULTs let old Windows honor supported bits.
        internal void ApplyChrome(bool dark)
        {
            darkChrome = dark;
            if (applyingChrome || !IsHandleCreated || IsDisposed || Disposing) return;
            applyingChrome = true;
            try
            {
                bool systemColors = SystemInformation.HighContrast;
                int immersive = dark && !systemColors ? 1 : 0;
                int surface = systemColors ? -1 : (dark ? 0x002B221E : 0x00FDF1EC);
                int foreground = systemColors ? -1 : (dark ? 0x00F6F2EE : 0x00332720);
                var hwnd = Handle;
                if (SetDwmInt(hwnd, 20, immersive) < 0) SetDwmInt(hwnd, 19, immersive);
                SetDwmInt(hwnd, 33, systemColors ? 0 : 2);
                SetDwmInt(hwnd, 34, surface);
                SetDwmInt(hwnd, 35, surface);
                SetDwmInt(hwnd, 36, foreground);
                BackColor = systemColors ? SystemColors.Window : ColorTranslator.FromWin32(surface);
                if (webView != null && !webView.IsDisposed) webView.DefaultBackgroundColor = BackColor;
            }
            catch (DllNotFoundException) { }
            catch (EntryPointNotFoundException) { }
            catch (InvalidOperationException) { }
            finally { applyingChrome = false; }
        }

        protected override void OnHandleCreated(EventArgs e)
        {
            base.OnHandleCreated(e);
            ApplyChrome(darkChrome);
        }

        protected override void WndProc(ref Message m)
        {
            if (m.Msg == WmDpiChanged)
            {
                int newDpi = NormalizeDpi((int)(m.WParam.ToInt64() & 0xFFFF));
                int oldDpi = currentMonitorDpi;
                currentMonitorDpi = newDpi;
                MaximumSize = Size.Empty;

                Rectangle targetArea = Screen.FromHandle(Handle).WorkingArea;
                if (m.LParam != IntPtr.Zero)
                {
                    try
                    {
                        var suggested = (RECT)Marshal.PtrToStructure(m.LParam, typeof(RECT));
                        var suggestedRect = Rectangle.FromLTRB(suggested.Left, suggested.Top, suggested.Right, suggested.Bottom);
                        if (suggestedRect.Width > 0 && suggestedRect.Height > 0)
                        {
                            targetArea = Screen.FromRectangle(suggestedRect).WorkingArea;
                        }
                    }
                    catch { }
                }

                // Update MinimumSize before base.WndProc processes the DPI resize so shrinking across monitors is never blocked.
                MinimumSize = ComputeMinimumWindowSize(targetArea, newDpi);
                base.WndProc(ref m);

                if (WindowState == FormWindowState.Normal && !(options != null && options.SmokeHidden))
                {
                    var adapted = AdaptBoundsForDpiChange(Bounds, targetArea, oldDpi, newDpi);
                    if (Bounds.Width < MinimumSize.Width || Bounds.Height < MinimumSize.Height || !targetArea.IntersectsWith(Bounds))
                    {
                        Bounds = adapted;
                    }
                }
                PerformLayout();
                ApplyChrome(darkChrome);
                return;
            }

            base.WndProc(ref m);
            // WM_ACTIVATE, WM_SETTINGCHANGE, WM_SYSCOLORCHANGE, WM_THEMECHANGED,
            // WM_DWMCOMPOSITIONCHANGED and WM_DWMCOLORIZATIONCOLORCHANGED.
            if (m.Msg == 0x0006 || m.Msg == 0x001A || m.Msg == 0x0015 ||
                m.Msg == 0x031A || m.Msg == 0x031E || m.Msg == 0x0320)
                ApplyChrome(darkChrome);
        }

        private int DetectMonitorDpiAtPoint(Point pt)
        {
            try
            {
                IntPtr hMon = MonitorFromPoint(new POINT { X = pt.X, Y = pt.Y }, MonitorDefaultToNearest);
                if (hMon != IntPtr.Zero)
                {
                    uint dpiX, dpiY;
                    if (GetDpiForMonitor(hMon, MdtEffectiveDpi, out dpiX, out dpiY) == 0 && dpiX >= 72 && dpiX <= 480)
                    {
                        return (int)dpiX;
                    }
                }
            }
            catch (EntryPointNotFoundException) { }
            catch (DllNotFoundException) { }
            catch { }

            if (IsHandleCreated)
            {
                try
                {
                    uint winDpi = GetDpiForWindow(Handle);
                    if (winDpi >= 72 && winDpi <= 480) return (int)winDpi;
                }
                catch (EntryPointNotFoundException) { }
                catch (DllNotFoundException) { }
                catch { }
            }

            try
            {
                using (var g = CreateGraphics())
                {
                    return NormalizeDpi((int)Math.Round(g.DpiX));
                }
            }
            catch
            {
                return 96;
            }
        }

        private void ApplyDpiSafeInitialGeometry()
        {
            Point cursor = Cursor.Position;
            var area = Screen.FromPoint(cursor).WorkingArea;
            int dpi = DetectMonitorDpiAtPoint(cursor);
            currentMonitorDpi = dpi;

            MaximumSize = Size.Empty;
            MinimumSize = ComputeMinimumWindowSize(area, dpi);
            Rectangle bounds = ComputeDefaultWindowBounds(area, dpi);
            Size = bounds.Size;
            Location = bounds.Location;
        }

        private void StartPreviewAutoExitIfConfigured()
        {
            if ((!options.IsPreviewMode && !options.SmokeHidden) || options.ExitAfterMs <= 0 || previewExitTimer != null) return;
            previewExitTimer = new System.Windows.Forms.Timer { Interval = options.ExitAfterMs };
            previewExitTimer.Tick += (sender, args) =>
            {
                if (previewExitTimer != null) previewExitTimer.Stop();
                forceClosing = true;
                Close();
            };
            previewExitTimer.Start();
        }

        public void PresentWindow()
        {
            if (IsDisposed) return;
            if (WindowState == FormWindowState.Minimized)
                WindowState = FormWindowState.Normal;

            bool onAnyScreen = false;
            var screens = Screen.AllScreens;
            for (int i = 0; i < screens.Length; i++)
            {
                if (screens[i].WorkingArea.IntersectsWith(Bounds))
                {
                    onAnyScreen = true;
                    break;
                }
            }
            if (WindowState == FormWindowState.Normal && (!Visible || !onAnyScreen))
            {
                Point cursor = Cursor.Position;
                var area = Screen.FromPoint(cursor).WorkingArea;
                int dpi = DetectMonitorDpiAtPoint(cursor);
                currentMonitorDpi = dpi;
                MaximumSize = Size.Empty;
                MinimumSize = ComputeMinimumWindowSize(area, dpi);

                if (!onAnyScreen)
                {
                    Bounds = AdaptBoundsForDpiChange(Bounds, area, dpi, dpi);
                }
                else if (Width > area.Width || Height > area.Height)
                {
                    int clampedW = Math.Max(MinimumSize.Width, Math.Min(Width, area.Width - 24));
                    int clampedH = Math.Max(MinimumSize.Height, Math.Min(Height, area.Height - 24));
                    Size = new Size(clampedW, clampedH);
                    Location = new Point(
                        area.Left + Math.Max(0, (area.Width - clampedW) / 2),
                        area.Top + Math.Max(0, (area.Height - clampedH) / 2));
                }
            }

            if (!Visible) Show();
            if (!IsWindowVisible(Handle))
            {
                Hide();
                Show();
            }
            BringToFront();
            Activate();
            UpdateVisibilityState(true);
            InitializeWebViewIfNeeded();
        }

        internal void RequestTrayPage(bool devices)
        {
            bool reopen = hiddenByUser;
            hiddenByUser = false;
            if (devices) RequestDevicesPage();
            else if (reopen)
            {
                devicesRequested = false;
                if (hostInfoDelivered && webViewReady && activeUiEngine == "flutter-dsh")
                    PostPushEvent("open_gateway", new Dictionary<string, object>());
            }
        }

        internal void RequestDevicesPage()
        {
            if (IsDisposed) return;
            if (!hostInfoDelivered || !webViewReady)
                devicesRequested = true;
            else
                PostPushEvent("open_devices", new Dictionary<string, object>());
        }

        public void ForceCloseFromHost()
        {
            forceClosing = true;
            StopSseListener();
            if (!IsDisposed)
            {
                try { Close(); } catch { }
            }
        }

        public void NotifyTrayGatewayStatus(bool online, bool hasOwnedGateway, string version, string errorMessage)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(() => NotifyTrayGatewayStatus(online, hasOwnedGateway, version, errorMessage))); }
                catch (InvalidOperationException) { }
                return;
            }

            bool changed = (trayGatewayOnline != online) ||
                (trayHasOwnedGateway != hasOwnedGateway) ||
                !String.Equals(trayGatewayVersion, version, StringComparison.Ordinal) ||
                !String.Equals(trayGatewayError, errorMessage, StringComparison.Ordinal);

            trayGatewayOnline = online;
            trayHasOwnedGateway = hasOwnedGateway;
            trayGatewayVersion = version;
            trayGatewayError = errorMessage;

            if (!online)
            {
                SetCachedGatewaySnapshotJson(OfflineProvidersJson);
            }
            if (changed && webViewReady)
            {
                PostPushEvent("host_status", BuildHostInfoPayload());
            }
            if (online && isUiVisible)
            {
                EnsureSseListenerRunning();
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (!options.RelayCheckOnly && !options.IsPreviewMode && !forceClosing && e.CloseReason == CloseReason.UserClosing)
            {
                // Closing the workbench window hides ONLY the window; gateway, assistants, and tray keep running.
                e.Cancel = true;
                hiddenByUser = true;
                Hide();
                UpdateVisibilityState(false);
                return;
            }
            ForgetPairingOffer();
            StopSseListener();
            WritePreviewDiagnosticsIfNeeded();
            base.OnFormClosing(e);
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                ForgetPairingOffer();
                StopSseListener();
                if (previewExitTimer != null)
                {
                    previewExitTimer.Stop();
                    previewExitTimer.Dispose();
                    previewExitTimer = null;
                }
                if (webView != null)
                {
                    try { webView.Dispose(); } catch { }
                    webView = null;
                }
                if (fallbackPanel != null)
                {
                    try { fallbackPanel.Dispose(); } catch { }
                    fallbackPanel = null;
                }
            }
            base.Dispose(disposing);
        }

        private void EvaluateVisibilityState()
        {
            if (IsDisposed) return;
            bool visibleNow = Visible && WindowState != FormWindowState.Minimized;
            UpdateVisibilityState(visibleNow);
        }

        private void UpdateVisibilityState(bool visibleNow)
        {
            if (isUiVisible == visibleNow) return;
            isUiVisible = visibleNow;
            if (!visibleNow) ForgetPairingOffer();
            if (webViewReady)
            {
                PostPushEvent("visibility_changed", new Dictionary<string, object> { { "visible", visibleNow } });
            }
            if (visibleNow)
            {
                EnsureSseListenerRunning();
            }
            else
            {
                StopSseListener();
            }
        }

        private void TriggerAppsPrewarmOnce()
        {
            if (options.RelayCheckOnly || !String.IsNullOrEmpty(options.MockFilePath) ||
                String.IsNullOrWhiteSpace(options.DataDirectory))
                return;
            if (Interlocked.Exchange(ref appsPrewarmStarted, 1) != 0)
                return;
            string dataDir = options.DataDirectory;
            Task.Run(() =>
            {
                try { DesktopBindings.ScanAll(dataDir, GetCachedGatewaySnapshotJson(), false); }
                catch { /* Best-effort background prewarm. */ }
            });
        }

        private async void InitializeWebViewIfNeeded()
        {
            if (IsDisposed || webViewReady || initializingWebView) return;
            initializingWebView = true;
            TriggerAppsPrewarmOnce();

            try
            {
                ClearFallbackPanel();

                string startUrl = ResolveStartUrl(options.ClientDirectory, options.UseLegacyUi);
                if (options.RelayCheckOnly && startUrl != PrimaryDesktopUiUrl)
                {
                    ShowFallbackPanel("缺少中继验证界面", "请完整解压验证工具，保留目录结构，再点击“重试加载”。");
                    return;
                }
                if (String.IsNullOrEmpty(startUrl))
                {
                    string expectedPrimary = Path.Combine(options.ClientDirectory ?? "", "desktop-ui", "index.html");
                    string expectedLegacy = Path.Combine(options.ClientDirectory ?? "", "workbench.html");
                    ShowFallbackPanel(
                        "缺少工作台界面资源",
                        "未在程序目录中找到工作台页面（" + expectedPrimary + " 或 " + expectedLegacy + "）。后台网关和手机连接不受影响，请重新构建或安装完整版本。");
                    return;
                }
                previewStartUrl = startUrl;
                activeUiEngine = ResolveUiEngine(startUrl);

                string browserVersion = null;
                try
                {
                    browserVersion = CoreWebView2Environment.GetAvailableBrowserVersionString();
                }
                catch (WebView2RuntimeNotFoundException)
                {
                    ShowFallbackPanel(
                        "需要 Microsoft Edge WebView2 运行时",
                        "当前系统未检测到 Microsoft Edge WebView2 运行时，因此无法渲染内置工作台界面。后台网关与手机连接保持正常运行；您可以安装官方 WebView2 运行时，或使用下方原生回退入口。");
                    return;
                }
                catch (DllNotFoundException)
                {
                    ShowFallbackPanel(
                        "缺少 WebView2Loader.dll 组件",
                        "程序目录缺少本机 WebView2Loader.dll，无法启动内置工作台窗口。后台网关和手机连接不受影响，请使用下方原总控台或原生回退入口。");
                    return;
                }

                if (String.IsNullOrWhiteSpace(browserVersion))
                {
                    ShowFallbackPanel(
                        "需要 Microsoft Edge WebView2 运行时",
                        "当前系统未返回可用的 WebView2 运行时版本。请安装官方 Evergreen WebView2 运行时后点击“重试加载”，或使用下方原生回退功能。");
                    return;
                }
                previewBrowserVersion = browserVersion;

                if (String.IsNullOrWhiteSpace(options.DataDirectory))
                    throw new IOException("缺少有效的数据目录，无法初始化 WebView2 隔离缓存。");

                string userDataDir = Path.Combine(options.DataDirectory, "webview2-userdata");
                Directory.CreateDirectory(userDataDir);

                if (webView == null || webView.IsDisposed)
                {
                    webView = new WebView2
                    {
                        AllowExternalDrop = true,
                        Dock = DockStyle.Fill,
                        DefaultBackgroundColor = BackColor
                    };
                    Controls.Add(webView);
                }

                var environment = await CoreWebView2Environment.CreateAsync(null, userDataDir, null);
                if (IsDisposed || webView == null || webView.IsDisposed) return;

                await webView.EnsureCoreWebView2Async(environment);
                if (IsDisposed || webView == null || webView.IsDisposed || webView.CoreWebView2 == null) return;

                var core = webView.CoreWebView2;
                ApplyWebViewSecurityLockdown(core);
                core.SetVirtualHostNameToFolderMapping(
                    VirtualHostName,
                    Path.GetFullPath(options.ClientDirectory),
                    CoreWebView2HostResourceAccessKind.DenyCors);

                core.NavigationStarting += OnNavigationStarting;
                core.FrameNavigationStarting += OnFrameNavigationStarting;
                core.NewWindowRequested += OnNewWindowRequested;
                core.AddWebResourceRequestedFilter("*", CoreWebView2WebResourceContext.All);
                core.WebResourceRequested += OnWebResourceRequested;
                core.WebMessageReceived += OnWebMessageReceived;
                core.ProcessFailed += OnCoreProcessFailed;
                core.NavigationCompleted += (s, e) =>
                {
                    previewNavigationCompleted = true;
                    previewNavigationSuccess = e.IsSuccess;
                    WritePreviewDiagnosticsIfNeeded();
                    if (!IsDisposed && webViewReady)
                    {
                        PostPushEvent("visibility_changed", new Dictionary<string, object> { { "visible", isUiVisible } });
                        PostPushEvent("host_status", BuildHostInfoPayload());
                    }
                };

                webViewReady = true;
                core.Navigate(startUrl);
                if (isUiVisible) EnsureSseListenerRunning();
            }
            catch (WebView2RuntimeNotFoundException)
            {
                ShowFallbackPanel(
                    "需要 Microsoft Edge WebView2 运行时",
                    "当前系统未检测到 Microsoft Edge WebView2 运行时。请下载并安装官方 WebView2 Runtime 后点击“重试加载”，或使用下方原总控台与原生应用路径设置。");
            }
            catch (Exception ex)
            {
                LogSafe("WebView2 init failed: " + ex.GetType().Name + ": " + ex.Message);
                ShowFallbackPanel(
                    "内置工作台视图初始化失败",
                    "WebView2 启动遇到错误：" + ex.Message + "\r\n后台网关与手机连接仍保持运行，您可以使用下方原生回退入口或重试加载。");
            }
            finally
            {
                initializingWebView = false;
            }
        }

        private void ApplyWebViewSecurityLockdown(CoreWebView2 core)
        {
            var settings = core.Settings;
            settings.AreDefaultScriptDialogsEnabled = false;
            settings.AreHostObjectsAllowed = false;
            settings.IsStatusBarEnabled = false;
            settings.AreDevToolsEnabled = options.AllowDevTools;
            settings.IsGeneralAutofillEnabled = false;
            settings.IsPasswordAutosaveEnabled = false;
            settings.IsScriptEnabled = true;
            settings.IsWebMessageEnabled = true;
            settings.AreDefaultContextMenusEnabled = options.AllowDevTools;
            // WebView2 preserves editing shortcuts (including Ctrl+V) with browser commands disabled.
            settings.AreBrowserAcceleratorKeysEnabled = options.AllowDevTools;
            settings.IsBuiltInErrorPageEnabled = false;
        }

        private void OnNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            string target = e.Uri ?? "";
            if (IsAllowedLocalWorkbenchUri(target))
            {
                hostInfoDelivered = false;
                ForgetPairingOffer();
                return;
            }

            e.Cancel = true;
            if (e.IsUserInitiated && IsAllowedExternalUrl(target, options.GatewayPort, options.IsPreviewMode))
            {
                OpenExternalUrlSafe(target);
            }
            else
            {
                LogSafe("Blocked untrusted WebView2 navigation.");
            }
        }

        private void OnFrameNavigationStarting(object sender, CoreWebView2NavigationStartingEventArgs e)
        {
            // Workbench UI does not load third-party or sub-frame documents.
            e.Cancel = true;
        }

        private void OnNewWindowRequested(object sender, CoreWebView2NewWindowRequestedEventArgs e)
        {
            // Block all popups inside WebView2.
            e.Handled = true;
            if (e.IsUserInitiated && IsAllowedExternalUrl(e.Uri, options.GatewayPort, options.IsPreviewMode))
            {
                OpenExternalUrlSafe(e.Uri);
            }
        }

        private void OnWebResourceRequested(object sender, CoreWebView2WebResourceRequestedEventArgs e)
        {
            string uri = e.Request != null ? e.Request.Uri : null;
            if (IsAllowedSubresourceUri(uri))
            {
                return;
            }
            Interlocked.Increment(ref blockedExternalRequests);
            try
            {
                var core = sender as CoreWebView2;
                if (core != null && core.Environment != null)
                {
                    e.Response = core.Environment.CreateWebResourceResponse(null, 403, "Blocked Offline Policy", "Content-Type: text/plain");
                }
            }
            catch { }
            LogSafe("Blocked external WebView2 subresource request.");
            WritePreviewDiagnosticsIfNeeded();
        }

        private void OnCoreProcessFailed(object sender, CoreWebView2ProcessFailedEventArgs e)
        {
            LogSafe("WebView2 process failed: " + e.ProcessFailedKind);
            hostInfoDelivered = false;
            ForgetPairingOffer();
            webViewReady = false;
            StopSseListener();
            if (webView != null)
            {
                try
                {
                    Controls.Remove(webView);
                    webView.Dispose();
                }
                catch { }
                webView = null;
            }
            ShowFallbackPanel(
                "工作台渲染进程已退出",
                "内置页面渲染进程意外中断（" + e.ProcessFailedKind + "）。后台网关和手机连接不受影响，请点击“重试加载”恢复界面。");
        }

        private async void OnWebMessageReceived(object sender, CoreWebView2WebMessageReceivedEventArgs e)
        {
            if (!IsTrustedWebMessageSource(e.Source))
            {
                LogSafe("Rejected WebMessage from untrusted source.");
                return;
            }

            string rawJson = null;
            try
            {
                rawJson = e.WebMessageAsJson;
            }
            catch
            {
                return;
            }

            if (String.IsNullOrWhiteSpace(rawJson) || Encoding.UTF8.GetByteCount(rawJson) > MaxInboundMessageBytes)
                return;

            Dictionary<string, object> envelope;
            try
            {
                envelope = new JavaScriptSerializer { MaxJsonLength = MaxInboundMessageBytes }
                    .Deserialize<Dictionary<string, object>>(rawJson);
            }
            catch
            {
                return;
            }

            if (envelope == null) return;
            string id = ReadString(envelope, "id");
            string action = ReadString(envelope, "action");
            if (String.IsNullOrEmpty(id) || String.IsNullOrEmpty(action)) return;

            var payload = ReadMap(envelope, "payload") ?? new Dictionary<string, object>();

            if (!IsAllowedAction(action))
            {
                SendRpcError(id, "forbidden_action", "不允许的宿主操作：" + action);
                return;
            }

            if (options.IsPreviewMode || options.SmokeHidden)
            {
                lock (previewDiagLock)
                {
                    if (!previewActionsObserved.Contains(action))
                        previewActionsObserved.Add(action);
                }
                WritePreviewDiagnosticsIfNeeded();
            }

            if (action.StartsWith("relay.", StringComparison.Ordinal))
            {
                if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath) || !isUiVisible ||
                    !hostInfoDelivered || activeUiEngine != "flutter-dsh" || !IsAllowedLocalWorkbenchUri(e.Source)
                    || ReadMap(envelope, "payload") == null)
                {
                    SendRpcError(id, "unavailable", "请在本机中继验证窗口操作。");
                    return;
                }
                if (relayBusy) { SendRpcError(id, "busy", "验证尚未结束，请稍后重试。"); return; }
                relayBusy = true;
                try
                {
                    if (!options.RelayCheckOnly && options.GatewayPort > 0)
                    {
                        SendProxyResult(id, await Task.Run(() => PostRelay(action, payload)));
                    }
                    else
                    {
                        SendRpcOk(id, await Task.Run(() => RelayOperation(action, payload)));
                    }
                }
                catch (TimeoutException) { SendRpcError(id, "timeout", "中继验证超时，请检查目标地址、端口和防火墙规则。"); }
                catch (ArgumentException ex) { SendRpcError(id, "invalid_request", String.IsNullOrWhiteSpace(ex.Message) ? "无效的中继验证参数。" : ex.Message); }
                catch (FileNotFoundException) { SendRpcError(id, "relay_missing", "中继验证组件缺失，请检查运行目录中的 node.exe 与 RelayCheck.mjs。"); }
                catch { SendRpcError(id, "relay_error", "中继验证组件未就绪，请检查安装目录。"); }
                finally { relayBusy = false; }
                return;
            }
            if (options.RelayCheckOnly && action != "host.theme" && action != "host.info")
            {
                SendRpcError(id, "isolated", "验证窗口不连接工作网关。");
                return;
            }
            if (action.StartsWith("network.", StringComparison.Ordinal))
            {
                if (!IsAllowedLocalWorkbenchUri(e.Source) || activeUiEngine != "flutter-dsh" || !hostInfoDelivered ||
                    ReadMap(envelope, "payload") == null)
                {
                    SendRpcError(id, "forbidden_action", "请在本机工作台中管理网络。");
                    return;
                }
                if (!isUiVisible && !options.IsPreviewMode)
                {
                    SendRpcError(id, "hidden", "请先打开工作台。");
                    return;
                }
                try { SendProxyResult(id, await Task.Run(() => PostNetwork(action, payload))); }
                catch { SendProxyResult(id, NetworkFailure("network_unavailable")); }
                return;
            }

            // Pairing is restricted to the shipped desktop app. Never pass the body, offer,
            // credentials or raw exception text through diagnostic logging or generic proxies.
            if (action.StartsWith("pairing.", StringComparison.Ordinal))
            {
                if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath))
                {
                    SendRpcError(id, "preview_disabled", "隔离预览不提供手机配对，请使用正式工作台。");
                    return;
                }
                if (!IsAllowedLocalWorkbenchUri(e.Source) || activeUiEngine != "flutter-dsh" ||
                    ReadMap(envelope, "payload") == null || !hostInfoDelivered)
                {
                    SendRpcError(id, "forbidden_action", "请在本机工作台中管理配对。");
                    return;
                }
                try { SendProxyResult(id, await PairingActionAsync(action, payload)); }
                catch { SendRpcError(id, "pairing_error", "配对操作未确认，请刷新设备状态。"); }
                return;
            }

            try
            {
                await DispatchActionAsync(id, action, payload);
            }
            catch (Exception ex)
            {
                LogSafe("Host action " + action + " failed: " + ex.GetType().Name + ": " + ex.Message);
                SendRpcError(id, "host_error", "宿主操作执行失败：" + ex.Message);
            }
        }

        private async Task DispatchActionAsync(string id, string action, Dictionary<string, object> payload)
        {
            if (action == "host.theme")
            {
                object value;
                if (payload.Count != 1 || !payload.TryGetValue("dark", out value) || !(value is bool))
                {
                    SendRpcError(id, "invalid_request", "无效的主题选项。");
                    return;
                }
                ApplyChrome((bool)value);
                SendRpcOk(id, new Dictionary<string, object> { { "ok", true } });
                return;
            }
            if (action.StartsWith("eventStorage.", StringComparison.Ordinal))
            {
                try { SendRpcOk(id, await eventSettings.Execute(this, action, payload)); }
                catch (Exception e)
                {
                    string message = e is UnauthorizedAccessException ? "无法访问该目录，请检查文件夹权限。" :
                        e is DirectoryNotFoundException || e is FileNotFoundException ?
                        "未找到本机事件目录，请检查 Antigravity 手机连接和磁盘。" : e.Message;
                    SendRpcError(id, "storage_error", message);
                }
                return;
            }
            if (action == "host.info")
            {
                SendRpcOk(id, TakeHostInfo());
                return;
            }

            if (action == "workbench.snapshot")
            {
                bool fresh = ReadBool(payload, "fresh", false);
                var result = await FetchSnapshotAsync(fresh);
                SendProxyResult(id, result);
                return;
            }

            if (action == "workbench.taskDetail")
            {
                string agent = ReadString(payload, "agent");
                string taskId = ReadString(payload, "id");
                string scope = ReadString(payload, "scope");
                var result = await FetchTaskDetailAsync(agent, taskId, scope);
                SendProxyResult(id, result);
                return;
            }

            if (action == "workbench.logs")
            {
                var result = await FetchLogsAsync();
                SendProxyResult(id, result);
                return;
            }

            if (action == "workbench.send")
            {
                Dictionary<string, object> cleanBody;
                string valCode;
                string valError;
                if (!TryValidateSendPayload(payload, out cleanBody, out valCode, out valError))
                {
                    SendRpcError(id, valCode, valError);
                    return;
                }
                var result = await ExecuteWorkbenchSendAsync(cleanBody);
                SendProxyResult(id, result);
                return;
            }

            if (action == "workbench.stop")
            {
                Dictionary<string, object> cleanBody;
                string valCode;
                string valError;
                if (!TryValidateStopPayload(payload, out cleanBody, out valCode, out valError))
                {
                    SendRpcError(id, valCode, valError);
                    return;
                }
                var result = await ExecuteWorkbenchStopAsync(cleanBody);
                SendProxyResult(id, result);
                return;
            }

            if (action == "apps.scan")
            {
                bool force = ReadBool(payload, "force", false);
                string gwJson = GetCachedGatewaySnapshotJson();
                var raw = await Task.Run(() => DesktopBindings.ScanAll(options.DataDirectory, gwJson, force));
                var adapted = AdaptDiscoveryForUi(raw);
                SendRpcOk(id, adapted);
                return;
            }

            if (action == "apps.verify")
            {
                var raw = await Task.Run(() => DesktopBindings.VerifyTarget(payload));
                if (raw != null && !raw.ContainsKey("resolvedPath") && raw.ContainsKey("path"))
                    raw["resolvedPath"] = raw["path"];
                SendRpcOk(id, raw);
                return;
            }

            if (action == "apps.browse")
            {
                var browseResult = BrowseLocalExecutable(ReadString(payload, "app"), ReadString(payload, "currentPath"));
                SendRpcOk(id, browseResult);
                return;
            }

            if (action == "apps.saveBinding")
            {
                var normalizedReq = NormalizeSaveBindingRequest(payload);
                string gwJson = GetCachedGatewaySnapshotJson();
                var saved = await Task.Run(() =>
                {
                    var res = DesktopBindings.SaveBinding(options.DataDirectory, normalizedReq);
                    if (res != null && ReadBool(res, "ok", false))
                    {
                        res["saved"] = true;
                        res["discovery"] = AdaptDiscoveryForUi(DesktopBindings.ScanAll(options.DataDirectory, gwJson, true));
                    }
                    return res;
                });
                SendRpcOk(id, saved);
                return;
            }

            if (action == "apps.resetAuto")
            {
                string app = ReadString(payload, "app");
                string gwJson = GetCachedGatewaySnapshotJson();
                var reset = await Task.Run(() =>
                {
                    var res = DesktopBindings.ResetToAuto(options.DataDirectory, app);
                    if (res != null && ReadBool(res, "ok", false))
                    {
                        res["message"] = "已恢复自动发现，其他应用绑定与授权项目未受影响。";
                        res["discovery"] = AdaptDiscoveryForUi(DesktopBindings.ScanAll(options.DataDirectory, gwJson, true));
                    }
                    return res;
                });
                SendRpcOk(id, reset);
                return;
            }

            if (action == "apps.launch")
            {
                if (options.IsPreviewMode)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会启动或操作本机外部桌面软件。" }
                    });
                    return;
                }
                string app = ReadString(payload, "app");
                var launched = await Task.Run(() => DesktopBindings.LaunchBoundApp(options.DataDirectory, app, options.InstallRoot));
                SendRpcOk(id, launched);
                return;
            }

            if (action == "apps.openClaudeDialog")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会打开正式 Claude 设置窗口，请直接在当前页面测试隔离配置。" }
                    });
                    return;
                }
                callbacks.OpenClaudeDialog();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已打开 Claude CLI 原生设置窗口。" }
                });
                return;
            }

            if (action == "gateway.start")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会启动或干扰本机正式网关。" }
                    });
                    return;
                }
                callbacks.StartGateway();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已通过托盘触发网关启动，正在等待就绪…" }
                });
                return;
            }

            if (action == "gateway.stop")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会停止或干扰本机正式网关。" }
                    });
                    return;
                }
                if (!callbacks.HasOwnedGateway)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "gateway_not_owned" },
                        { "error", "当前运行的网关不是由本托盘启动的，未停止外部网关。" }
                    });
                    return;
                }
                callbacks.StopGateway();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已发送停止网关请求。" }
                });
                return;
            }

            if (action == "gateway.openManager")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会打开正式总控台页面。" }
                    });
                    return;
                }
                callbacks.OpenManager();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已在浏览器打开本机原总控台 (/deskduo)。" }
                });
                return;
            }

            if (action == "gateway.openLogsFolder")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "message", "隔离预览数据目录：" + options.DataDirectory }
                    });
                    return;
                }
                callbacks.OpenLogsDirectory();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已打开本机日志目录。" }
                });
                return;
            }

            if (action == "gateway.openPhonePreview")
            {
                if (options.IsPreviewMode || callbacks == null)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "code", "preview_disabled" },
                        { "error", "隔离预览模式不会修改正式手机网页预览规则。" }
                    });
                    return;
                }
                callbacks.OpenPhoneWebPreviews();
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", true },
                    { "message", "已打开手机网页预览设置。" }
                });
                return;
            }

            if (action == "host.copyText")
            {
                string text = ReadString(payload, "text");
                if (String.IsNullOrEmpty(text) || text.Length > 32768)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", "无可复制的有效文本。" }
                    });
                    return;
                }
                try
                {
                    Clipboard.SetText(text);
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "message", "已复制到剪贴板。" }
                    });
                }
                catch (Exception ex)
                {
                    SendRpcOk(id, new Dictionary<string, object>
                    {
                        { "ok", false },
                        { "error", "复制到剪贴板失败：" + ex.Message }
                    });
                }
                return;
            }

            if (action == "host.openExternal")
            {
                string url = ReadString(payload, "url");
                if (!IsAllowedExternalUrl(url, options.GatewayPort, options.IsPreviewMode))
                {
                    SendRpcError(id, "unsafe_url", "已拦截不安全的外部链接地址。");
                    return;
                }
                bool opened = OpenExternalUrlSafe(url);
                SendRpcOk(id, new Dictionary<string, object>
                {
                    { "ok", opened },
                    { "error", opened ? null : "无法调用系统浏览器打开该链接。" }
                });
            }
        }

        internal Dictionary<string, object> TakeHostInfo()
        {
            var info = BuildHostInfoPayload();
            if (!hostInfoDelivered && !devicesRequested && !options.RelayCheckOnly && !options.IsPreviewMode && !options.UseLegacyUi && activeUiEngine == "flutter-dsh")
                info["defaultGateway"] = true;
            if (devicesRequested) info["openDevices"] = true;
            devicesRequested = false;
            hostInfoDelivered = true;
            return info;
        }

        private Dictionary<string, object> BuildHostInfoPayload()
        {
            bool mockActive = !String.IsNullOrEmpty(options.MockFilePath);
            bool online = mockActive || trayGatewayOnline;
            string managerUrl = (!options.IsPreviewMode && options.GatewayPort > 0)
                ? "http://127.0.0.1:" + options.GatewayPort.ToString(CultureInfo.InvariantCulture) + "/deskduo"
                : null;
            return new Dictionary<string, object>
            {
                { "mode", "webview2" },
                { "uiEngine", activeUiEngine },
                { "startUrl", previewStartUrl ?? "" },
                { "hostVersion", options.HostVersion ?? "" },
                { "gatewayPort", options.GatewayPort > 0 ? (object)options.GatewayPort : null },
                { "gatewayRunning", online },
                { "gatewayOnline", online },
                { "gatewayOwned", !options.IsPreviewMode && trayHasOwnedGateway },
                { "gatewayError", String.IsNullOrEmpty(options.DataDirectoryError) ? trayGatewayError : options.DataDirectoryError },
                { "managerUrl", managerUrl },
                { "phonePreviewUrl", null },
                { "supportsNativeDialogs", !options.IsPreviewMode && !options.RelayCheckOnly },
                { "supportsAppLaunch", !options.IsPreviewMode && !options.RelayCheckOnly },
                { "platform", "win32-x64" },
                { "relayCheckOnly", options.RelayCheckOnly },
                { "supportsRelayCheck", !options.IsPreviewMode && String.IsNullOrEmpty(options.MockFilePath) },
                { "previewMode", options.IsPreviewMode }
            };
        }

        internal sealed class ProxyResult
        {
            public bool Ok;
            public string Code;
            public string Error;
            public Dictionary<string, object> Data;
        }

        private void SendProxyResult(string id, ProxyResult result)
        {
            if (result != null && result.Ok && result.Data != null)
            {
                SendRpcOk(id, result.Data);
            }
            else
            {
                SendRpcError(
                    id,
                    result != null && !String.IsNullOrEmpty(result.Code) ? result.Code : "gateway_offline",
                    result != null && !String.IsNullOrEmpty(result.Error) ? result.Error : "本机网关当前离线，无法读取实时任务。",
                    result != null ? result.Data : null);
            }
        }

        private sealed class DesktopTokenRecord
        {
            public string Token;
            public int Port;
        }

        private DesktopTokenRecord ReadDesktopToken()
        {
            if (String.IsNullOrWhiteSpace(options.DataDirectory)) return null;
            string tokenPath = Path.Combine(options.DataDirectory, DesktopTokenFileName);
            if (!File.Exists(tokenPath)) return null;
            try
            {
                var info = new FileInfo(tokenPath);
                if (info.Length <= 0 || info.Length > 16384) return null;
                var raw = File.ReadAllText(tokenPath, Encoding.UTF8);
                var map = new JavaScriptSerializer { MaxJsonLength = 16384 }
                    .Deserialize<Dictionary<string, object>>(raw);
                if (map == null) return null;
                string token = ReadString(map, "token");
                int port = ReadInt(map, "port", 0);
                if (String.IsNullOrWhiteSpace(token)) return null;
                return new DesktopTokenRecord { Token = token.Trim(), Port = port };
            }
            catch
            {
                return null;
            }
        }

        internal static ProxyResult PairingFailure(string code)
        {
            string error;
            switch (code)
            {
                case "setup_required": error = "请先在网页版管理中设置访问密码。"; break;
                case "phone_unavailable": error = "局域网、Tailscale 或自建中继手机入口暂不可用，请检查网关。"; break;
                case "replaced": error = "配对码已被替换，请重新生成。"; break;
                case "not_found": error = "设备信息已变化，请刷新设备列表。"; break;
                case "invalid_request": error = "无效的配对请求，请刷新设备状态。"; break;
                case "desktop_token_required":
                case "forbidden": error = "桌面连接已失效，请重新打开工作台。"; break;
                case "preview_disabled": error = "隔离预览不提供手机配对，请使用正式工作台。"; break;
                case "gateway_offline": error = "请先启动本机网关。"; break;
                case "busy": error = "正在生成配对码，请稍候。"; break;
                case "hidden": error = "配对页已关闭，请重新生成。"; break;
                default: code = "pairing_unavailable"; error = "配对操作未确认，请刷新设备状态。"; break;
            }
            return new ProxyResult { Code = code, Error = error };
        }

        internal static bool ValidPairingRequest(string action, Dictionary<string, object> payload)
        {
            if (payload == null) return false;
            if (action == "pairing.offer") return payload.Count == 0;
            if (payload.Count != 1) return false;
            if (action == "pairing.status" || action == "pairing.cancel")
                return IsValidUuidV4(ReadString(payload, "offerId"));
            if (action != "pairing.revoke") return false;
            string id = ReadString(payload, "id");
            return id != null && id.Length == 64 && System.Text.RegularExpressions.Regex.IsMatch(id, "^[0-9a-f]{64}$");
        }

        private static bool ValidPairingImage(string image)
        {
            const string prefix = "data:image/png;base64,";
            if (image == null || image.Length > 262144 || !image.StartsWith(prefix, StringComparison.Ordinal)) return false;
            try
            {
                var png = Convert.FromBase64String(image.Substring(prefix.Length));
                return HasImageSignature("image/png", png) && image == prefix + Convert.ToBase64String(png);
            }
            catch (FormatException) { return false; }
        }

        private ProxyResult PostPairing(string action, Dictionary<string, object> payload)
        {
            if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath)) return PairingFailure("preview_disabled");
            if (!ValidPairingRequest(action, payload)) return PairingFailure("invalid_request");
            string op = action.Substring("pairing.".Length);
            return PostControl("pairing/" + op, payload, PairingFailure, map => ParsePairingReply(op, map));
        }

        // Only called with an operation that passed its strict action + payload allowlist.
        private ProxyResult PostControl(string operation, Dictionary<string, object> payload,
            Func<string, ProxyResult> failure, Func<Dictionary<string, object>, ProxyResult> parseReply,
            int timeoutMs = 8000, string secretToRedact = null,
            Func<Dictionary<string, object>, string, ProxyResult> parseError = null)
        {
            if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath)) return failure("preview_disabled");
            var token = ReadDesktopToken();
            if (token == null || options.GatewayPort < 1 || options.GatewayPort != token.Port) return failure("gateway_offline");
            try
            {
                // No cookies, user-controlled path, redirects, proxy, generic response fields or logging.
                var url = "http://127.0.0.1:" + token.Port.ToString(CultureInfo.InvariantCulture) + "/api/desktop-workbench/" + operation;
                var json = new JavaScriptSerializer { MaxJsonLength = 262656 };
                var data = Encoding.UTF8.GetBytes(json.Serialize(payload));
                var req = (HttpWebRequest)WebRequest.Create(url);
                req.Method = "POST";
                req.Proxy = null;
                req.AllowAutoRedirect = false;
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.ContentType = "application/json; charset=utf-8";
                req.ContentLength = data.Length;
                req.Headers[DesktopTokenHeader] = token.Token;
                using (var stream = req.GetRequestStream()) stream.Write(data, 0, data.Length);
                HttpWebResponse response;
                try { response = (HttpWebResponse)req.GetResponse(); }
                catch (WebException ex)
                {
                    if (ex.Status == WebExceptionStatus.Timeout) return failure("timeout");
                    response = ex.Response as HttpWebResponse;
                    if (response == null) return failure(null);
                }
                using (response)
                using (var reader = new StreamReader(response.GetResponseStream(), Encoding.UTF8))
                {
                    var body = ReadBoundedText(reader, json.MaxJsonLength);
                    if (reader.Peek() != -1 || body.IndexOf(token.Token, StringComparison.Ordinal) >= 0) return failure(null);
                    if (!String.IsNullOrEmpty(secretToRedact) && body.IndexOf(secretToRedact, StringComparison.Ordinal) >= 0)
                        return failure(null);
                    var map = json.Deserialize<Dictionary<string, object>>(body);
                    if ((int)response.StatusCode != 200 || map == null || !(map.ContainsKey("ok") && map["ok"] is bool && (bool)map["ok"]))
                    {
                        string errCode = ReadString(map, "code");
                        if (parseError != null && map != null) return parseError(map, errCode);
                        return failure(errCode);
                    }
                    return parseReply(map);
                }
            }
            catch { return failure(null); }
        }

        private static ProxyResult ParsePairingReply(string op, Dictionary<string, object> map)
        {
            var clean = new Dictionary<string, object> { { "ok", true } };
            long expires;
            object raw;
            if (op == "offer")
            {
                string offerId = ReadString(map, "offerId"), image = ReadString(map, "image");
                if (!IsValidUuidV4(offerId) || !ValidPairingImage(image) ||
                    !map.TryGetValue("expiresAt", out raw) || !TryConvertInt64(raw, out expires) || expires <= 0)
                    return PairingFailure("pairing_unavailable");
                clean["image"] = image;
                clean["offerId"] = offerId;
                clean["expiresAt"] = expires;
            }
            else if (op != "revoke")
            {
                string state = ReadString(map, "state");
                if (state != "active" && state != "paired" && state != "expired" &&
                    state != "cancelled" && state != "replaced") return PairingFailure("pairing_unavailable");
                clean["state"] = state;
                if (map.TryGetValue("expiresAt", out raw) && TryConvertInt64(raw, out expires) && expires > 0)
                    clean["expiresAt"] = expires;
            }
            return new ProxyResult { Ok = true, Data = clean };
        }

        private static bool ValidAccess(string access)
        {
            return access == "full" || access == "readonly" || access == "paused";
        }

        private bool relayBusy;
        private static readonly string RelayFolder = Path.Combine(
            Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentRelay", "RelayChecks");

        private static bool IsValidRelayNodeId(string id)
        {
            return !String.IsNullOrEmpty(id) && id.Length <= 64 &&
                System.Text.RegularExpressions.Regex.IsMatch(id, "^[A-Za-z0-9_-]{1,64}$");
        }

        private static bool IsValidHex(string value, int length)
        {
            if (value == null || value.Length != length) return false;
            for (int i = 0; i < value.Length; i++)
            {
                char c = value[i];
                bool ok = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!ok) return false;
            }
            return true;
        }

        private static bool IsValidRelaySecret(string secret)
        {
            return !String.IsNullOrEmpty(secret) && secret.Length >= 32 && secret.Length <= 64 &&
                System.Text.RegularExpressions.Regex.IsMatch(secret, "^[A-Za-z0-9_-]{32,64}$");
        }

        internal static bool TryNormalizeRelayHost(string raw, out string normalized, out string error)
        {
            normalized = null;
            error = "请输入有效的域名或单播 IPv4 / IPv6 地址，不含协议、端口或路径。";
            if (raw == null) return false;
            string trimmed = raw.Trim();
            if (trimmed.Length == 0 || trimmed.Length > 253) return false;
            if (trimmed.IndexOf("://", StringComparison.Ordinal) >= 0) return false;
            for (int i = 0; i < trimmed.Length; i++)
            {
                char c = trimmed[i];
                if (c <= 0x20 || c == 0x7f || c == '/' || c == '\\' || c == '?' || c == '#' ||
                    c == '@' || c == '%' || c == '[' || c == ']')
                    return false;
            }
            if (trimmed.IndexOf(':') >= 0)
            {
                IPAddress ip6;
                if (!IPAddress.TryParse(trimmed, out ip6) || ip6.AddressFamily != System.Net.Sockets.AddressFamily.InterNetworkV6)
                {
                    error = "请输入有效的单播 IPv6 地址（不要在地址中包含端口）。";
                    return false;
                }
                byte[] b = ip6.GetAddressBytes();
                bool allZero = true;
                for (int i = 0; i < b.Length; i++) if (b[i] != 0) { allZero = false; break; }
                bool loopback = b[15] == 1;
                for (int i = 0; i < 15 && loopback; i++) if (b[i] != 0) loopback = false;
                bool multicast = b[0] == 0xff;
                bool linkLocal = b[0] == 0xfe && (b[1] & 0xc0) == 0x80;
                bool v4Mapped = b[10] == 0xff && b[11] == 0xff;
                for (int i = 0; i < 10 && v4Mapped; i++) if (b[i] != 0) v4Mapped = false;
                if (allZero || loopback || multicast || linkLocal || v4Mapped)
                {
                    error = "请输入有效的单播 IPv6 地址，不能使用 ::、回环、链路本地、组播或 IPv4 映射地址。";
                    return false;
                }
                normalized = ip6.ToString().ToLowerInvariant();
                error = null;
                return true;
            }
            if (System.Text.RegularExpressions.Regex.IsMatch(trimmed, "^[0-9.]+$"))
            {
                if (!System.Text.RegularExpressions.Regex.IsMatch(trimmed, "^(?:0|[1-9][0-9]{0,2})(?:\\.(?:0|[1-9][0-9]{0,2})){3}$"))
                {
                    error = "IPv4 地址格式无效。";
                    return false;
                }
                string[] parts = trimmed.Split('.');
                int[] octets = new int[4];
                for (int i = 0; i < 4; i++)
                {
                    if (!Int32.TryParse(parts[i], NumberStyles.None, CultureInfo.InvariantCulture, out octets[i]) || octets[i] < 0 || octets[i] > 255)
                    {
                        error = "IPv4 地址格式无效。";
                        return false;
                    }
                }
                bool isZeroNet = octets[0] == 0;
                bool isLoopback = octets[0] == 127;
                bool isLinkLocal = octets[0] == 169 && octets[1] == 254;
                bool isMulticastOrReserved = octets[0] >= 224;
                if (isZeroNet || isLoopback || isLinkLocal || isMulticastOrReserved)
                {
                    error = "请输入有效的单播 IPv4 地址，不能使用 0.0.0.0/8、回环、链路本地、广播或组播地址。";
                    return false;
                }
                normalized = String.Format(CultureInfo.InvariantCulture, "{0}.{1}.{2}.{3}", octets[0], octets[1], octets[2], octets[3]);
                error = null;
                return true;
            }
            string lower = trimmed.ToLowerInvariant();
            if (lower.StartsWith(".", StringComparison.Ordinal) || lower.EndsWith(".", StringComparison.Ordinal) || lower.IndexOf("..", StringComparison.Ordinal) >= 0)
                return false;
            string[] labels = lower.Split('.');
            if (labels.Length < 2)
            {
                error = "请输入完整域名（如 relay.example.com）或单播 IP 地址。";
                return false;
            }
            for (int i = 0; i < labels.Length; i++)
            {
                if (!System.Text.RegularExpressions.Regex.IsMatch(labels[i], "^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$"))
                    return false;
            }
            if (System.Text.RegularExpressions.Regex.IsMatch(labels[labels.Length - 1], "^[0-9]+$"))
                return false;
            normalized = lower;
            error = null;
            return true;
        }

        private static bool TryConvertNumeric(object raw, out object normalized)
        {
            normalized = null;
            if (raw is int || raw is long) { normalized = raw; return true; }
            if (raw is double)
            {
                double d = (double)raw;
                if (Double.IsNaN(d) || Double.IsInfinity(d)) return false;
                normalized = d;
                return true;
            }
            if (raw is decimal)
            {
                normalized = Convert.ToDouble((decimal)raw, CultureInfo.InvariantCulture);
                return true;
            }
            return false;
        }

        private static bool TryReadPort(Dictionary<string, object> payload, out int portVal)
        {
            portVal = 0;
            object portObj;
            if (!payload.TryGetValue("port", out portObj)) return false;
            if (portObj is int) { portVal = (int)portObj; return true; }
            if (portObj is long)
            {
                long l = (long)portObj;
                if (l < 1 || l > 65535) return false;
                portVal = (int)l;
                return true;
            }
            return false;
        }

        private static bool TryBuildRelayPayload(string action, Dictionary<string, object> payload,
            out string normalizedOp, out Dictionary<string, object> cleanPayload, out string secretValue, out string error)
        {
            normalizedOp = null;
            cleanPayload = null;
            secretValue = null;
            error = "无效的中继请求参数。";
            if (payload == null || !IsAllowedAction(action) || !action.StartsWith("relay.", StringComparison.Ordinal))
                return false;

            string op = action.Substring("relay.".Length);
            if (op == "list")
            {
                if (payload.Count != 0) { error = "刷新列表不接受额外参数。"; return false; }
                normalizedOp = "list";
                cleanPayload = new Dictionary<string, object>();
                error = null;
                return true;
            }
            if (op == "save" || op == "add")
            {
                foreach (var k in payload.Keys)
                {
                    if (k != "id" && k != "name" && k != "host" && k != "port" &&
                        k != "fingerprint" && k != "gatewayId" && k != "gatewaySecret")
                    {
                        error = "中继配置包含不允许的字段。";
                        return false;
                    }
                }
                string idVal = null;
                object idObj;
                if (payload.TryGetValue("id", out idObj) && idObj != null)
                {
                    if (!(idObj is string)) { error = "无效的服务器编号。"; return false; }
                    string s = ((string)idObj).Trim();
                    if (s.Length > 0)
                    {
                        if (!IsValidRelayNodeId(s)) { error = "无效的服务器编号。"; return false; }
                        idVal = s;
                    }
                }
                object nameObj, hostObj, fpObj, gidObj;
                int portVal;
                if (!payload.TryGetValue("name", out nameObj) || !(nameObj is string) ||
                    !payload.TryGetValue("host", out hostObj) || !(hostObj is string) ||
                    !TryReadPort(payload, out portVal) ||
                    !payload.TryGetValue("fingerprint", out fpObj) || !(fpObj is string) ||
                    !payload.TryGetValue("gatewayId", out gidObj) || !(gidObj is string))
                {
                    error = "请完整填写名称、地址、端口、证书指纹和 Gateway ID。";
                    return false;
                }
                string nameVal = ((string)nameObj).Trim();
                if (nameVal.Length == 0 || nameVal.Length > 48)
                {
                    error = "请填写服务器名称，最长 48 字。";
                    return false;
                }
                for (int i = 0; i < nameVal.Length; i++)
                {
                    if (nameVal[i] < 0x20 || nameVal[i] == 0x7f)
                    {
                        error = "服务器名称不能包含控制字符。";
                        return false;
                    }
                }
                string hostNorm, hostErr;
                if (!TryNormalizeRelayHost((string)hostObj, out hostNorm, out hostErr))
                {
                    error = hostErr;
                    return false;
                }
                if (portVal < 1 || portVal > 65535)
                {
                    error = "端口范围为 1 至 65535。";
                    return false;
                }
                if (portVal == 22)
                {
                    error = "不能使用 SSH 22 端口，请填写独立的自建中继端口。";
                    return false;
                }
                string fpNorm = ((string)fpObj).Trim().ToLowerInvariant();
                if (!IsValidHex(fpNorm, 64))
                {
                    error = "证书指纹必须是 64 位十六进制 SHA-256。";
                    return false;
                }
                string gidNorm = ((string)gidObj).Trim().ToLowerInvariant();
                if (!IsValidHex(gidNorm, 32))
                {
                    error = "Gateway ID 必须是 32 位十六进制字符串。";
                    return false;
                }
                object secObj;
                if (payload.TryGetValue("gatewaySecret", out secObj) && secObj != null)
                {
                    if (!(secObj is string)) { error = "网关密钥格式无效。"; return false; }
                    string secStr = ((string)secObj).Trim();
                    if (secStr.Length > 0)
                    {
                        if (!IsValidRelaySecret(secStr))
                        {
                            error = "网关密钥格式无效（需 32-64 位 base64url 字符）。";
                            return false;
                        }
                        secretValue = secStr;
                    }
                }
                if (idVal == null && secretValue == null)
                {
                    error = "新增自建中继节点必须填写网关密钥。";
                    return false;
                }

                cleanPayload = new Dictionary<string, object>
                {
                    { "name", nameVal },
                    { "host", hostNorm },
                    { "port", portVal },
                    { "fingerprint", fpNorm },
                    { "gatewayId", gidNorm }
                };
                if (idVal != null) cleanPayload["id"] = idVal;
                if (secretValue != null) cleanPayload["gatewaySecret"] = secretValue;
                normalizedOp = "save";
                error = null;
                return true;
            }
            if (op == "toggle")
            {
                object idObj, enabledObj;
                if (payload.Count != 2 ||
                    !payload.TryGetValue("id", out idObj) || !(idObj is string) || !IsValidRelayNodeId((string)idObj) ||
                    !payload.TryGetValue("enabled", out enabledObj) || !(enabledObj is bool))
                {
                    error = "无效的中继开关参数。";
                    return false;
                }
                normalizedOp = "toggle";
                cleanPayload = new Dictionary<string, object>
                {
                    { "id", (string)idObj },
                    { "enabled", (bool)enabledObj }
                };
                error = null;
                return true;
            }
            if (op == "verify" || op == "test" || op == "remove")
            {
                object idObj;
                if (payload.Count != 1 ||
                    !payload.TryGetValue("id", out idObj) || !(idObj is string) || !IsValidRelayNodeId((string)idObj))
                {
                    error = "无效的服务器编号。";
                    return false;
                }
                normalizedOp = op;
                cleanPayload = new Dictionary<string, object> { { "id", (string)idObj } };
                error = null;
                return true;
            }
            error = "不支持的中继操作。";
            return false;
        }

        internal static List<Dictionary<string, object>> SanitizeRelayNodes(Dictionary<string, object> data, string key)
        {
            var rows = new List<Dictionary<string, object>>();
            if (data == null) return rows;
            object items;
            if (!data.TryGetValue(key, out items) || !(items is IList)) return rows;
            foreach (var row in (IList)items)
            {
                var obj = row as Dictionary<string, object>;
                if (obj == null) continue;
                string id = ReadString(obj, "id");
                if (String.IsNullOrEmpty(id)) continue;
                var clean = SummaryFields(obj, "id", "name", "host", "port", "fingerprint", "gatewayId",
                    "hasSecret", "enabled", "connected", "statusLabel", "quarantined", "quarantineReason",
                    "conflictOwnerName", "lastVerifiedAt", "lastError");
                object rttObj, rttNorm;
                if (obj.TryGetValue("lastVerifyRttMs", out rttObj) && TryConvertNumeric(rttObj, out rttNorm))
                    clean["lastVerifyRttMs"] = rttNorm;
                object connObj, connNorm;
                if (obj.TryGetValue("lastConnectMs", out connObj) && TryConvertNumeric(connObj, out connNorm))
                    clean["lastConnectMs"] = connNorm;
                rows.Add(clean);
            }
            return rows;
        }

        private static Dictionary<string, object> SanitizeRelayVerifyResult(Dictionary<string, object> result)
        {
            if (result == null) return null;
            object elapsedRaw, elapsedNorm, checkedAtRaw;
            long checkedAt;
            if (!result.TryGetValue("elapsedMs", out elapsedRaw) || !TryConvertNumeric(elapsedRaw, out elapsedNorm)) return null;
            if (!result.TryGetValue("checkedAt", out checkedAtRaw) || !TryConvertInt64(checkedAtRaw, out checkedAt) || checkedAt <= 0) return null;
            object outerObj, innerObj, revObj;
            if (!result.TryGetValue("outerTlsVerified", out outerObj) || !(outerObj is bool)) return null;
            if (!result.TryGetValue("innerTlsVerified", out innerObj) || !(innerObj is bool)) return null;
            if (!result.TryGetValue("revocationVerified", out revObj) || !(revObj is bool)) return null;
            var clean = new Dictionary<string, object>
            {
                { "elapsedMs", elapsedNorm },
                { "outerTlsVerified", (bool)outerObj },
                { "innerTlsVerified", (bool)innerObj },
                { "revocationVerified", (bool)revObj },
                { "checkedAt", checkedAt }
            };
            string level = ReadString(result, "verificationLevel");
            if (level == "full" || level == "connectivity_only")
                clean["verificationLevel"] = level;
            object connectRaw, connectNorm;
            if (result.TryGetValue("connectMs", out connectRaw) && TryConvertNumeric(connectRaw, out connectNorm))
                clean["connectMs"] = connectNorm;
            string note = SanitizeRelayErrorText(ReadString(result, "note"));
            if (!String.IsNullOrEmpty(note))
                clean["note"] = note;
            return clean;
        }

        private static ProxyResult RelayFailure(string code)
        {
            string error;
            switch (code)
            {
                case "invalid_request": error = "请核对中继服务器地址、端口、指纹与凭据格式。"; break;
                case "not_found": error = "该中继节点不存在或已被移除，请刷新列表。"; break;
                case "timeout": error = "中继验证超时，请检查目标地址、端口和网络状态。"; break;
                case "desktop_token_required":
                case "forbidden": error = "桌面连接已失效，请重新打开工作台。"; break;
                case "gateway_offline": error = "请先启动本机网关。"; break;
                case "preview_disabled": error = "隔离预览不管理真实自建中继节点。"; break;
                default: code = String.IsNullOrEmpty(code) ? "relay_error" : code; error = "未能完成自建中继操作，请稍后重试。"; break;
            }
            return new ProxyResult { Ok = false, Code = code, Error = error };
        }

        private static string SanitizeRelayErrorText(string raw)
        {
            if (String.IsNullOrWhiteSpace(raw)) return null;
            var sb = new StringBuilder(Math.Min(raw.Length, 240));
            for (int i = 0; i < raw.Length && sb.Length < 240; i++)
            {
                char c = raw[i];
                if (c >= 0x20 && c != 0x7f) sb.Append(c);
            }
            string s = sb.ToString().Trim();
            return s.Length > 0 ? s : null;
        }

        private static ProxyResult ParseRelayError(Dictionary<string, object> map, string errCode)
        {
            string safeCode = !String.IsNullOrEmpty(errCode) && errCode.Length <= 64 &&
                System.Text.RegularExpressions.Regex.IsMatch(errCode, "^[A-Za-z0-9_.-]{1,64}$")
                ? errCode
                : "relay_error";
            string safeError = SanitizeRelayErrorText(ReadString(map, "error")) ?? RelayFailure(safeCode).Error;
            Dictionary<string, object> data = null;
            if (map != null && map.ContainsKey("relayNodes") && map["relayNodes"] is IList)
            {
                var nodes = SanitizeRelayNodes(map, "relayNodes");
                data = new Dictionary<string, object>
                {
                    { "ok", false },
                    { "relayNodes", nodes },
                    { "items", nodes }
                };
            }
            return new ProxyResult { Ok = false, Code = safeCode, Error = safeError, Data = data };
        }

        private static ProxyResult ParseRelayReply(string op, Dictionary<string, object> map)
        {
            if (map == null || !map.ContainsKey("relayNodes") || !(map["relayNodes"] is IList))
                return RelayFailure("relay_error");
            var nodes = SanitizeRelayNodes(map, "relayNodes");
            var clean = new Dictionary<string, object>
            {
                { "ok", true },
                { "relayNodes", nodes },
                { "items", nodes }
            };
            if (map.ContainsKey("network"))
            {
                var net = SummaryFields(ReadMap(map, "network"), "revision", "lanEnabled", "tailscaleEnabled", "relayEnabled", "discoveryEnabled", "preferred");
                if (ValidNetworkRequest("network.validate", net)) clean["network"] = net;
            }
            if (op == "verify" || op == "test")
            {
                var verifyResult = SanitizeRelayVerifyResult(ReadMap(map, "result"));
                if (verifyResult == null) return RelayFailure("relay_error");
                clean["result"] = verifyResult;
            }
            return new ProxyResult { Ok = true, Data = clean };
        }

        internal ProxyResult PostRelay(string action, Dictionary<string, object> payload)
        {
            if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath)) return RelayFailure("preview_disabled");
            string op;
            Dictionary<string, object> cleanPayload;
            string secretValue, validationError;
            if (!TryBuildRelayPayload(action, payload, out op, out cleanPayload, out secretValue, out validationError))
            {
                return new ProxyResult { Ok = false, Code = "invalid_request", Error = validationError };
            }
            string endpoint = op == "list" ? "network/read" : "network/relay/" + op;
            int timeoutMs = (op == "verify" || op == "test") ? 25000 : 10000;
            return PostControl(endpoint, cleanPayload, RelayFailure,
                map => ParseRelayReply(op, map), timeoutMs, secretValue, ParseRelayError);
        }

        // No URL, command line, SSH credentials or private-key path can be supplied by the WebView.
        // In standalone --relay-check mode, delegates AR-RELAY/1 outer-TLS probe cleanly to RelayCheck.mjs.
        internal Dictionary<string, object> RelayOperation(string action, Dictionary<string, object> payload)
        {
            if (options.IsPreviewMode || !String.IsNullOrEmpty(options.MockFilePath) || !IsAllowedAction(action)
                || !action.StartsWith("relay.", StringComparison.Ordinal) || payload == null)
                throw new InvalidOperationException();
            string op;
            Dictionary<string, object> cleanPayload;
            string secretValue, validationError;
            if (!TryBuildRelayPayload(action, payload, out op, out cleanPayload, out secretValue, out validationError))
                throw new ArgumentException(validationError);
            var request = new Dictionary<string, object>(cleanPayload);
            request["action"] = op;
            var codec = new JavaScriptSerializer { MaxJsonLength = 131072 };
            string encoded = codec.Serialize(request);
            if (Encoding.UTF8.GetByteCount(encoded) > 4096) throw new ArgumentException("请求内容过长。");
            var runtime = Path.Combine(options.InstallRoot, "runtime", "node.exe");
            var helper = Path.Combine(options.InstallRoot, "tools", "windows", "RelayCheck.mjs");
            if (!File.Exists(runtime) || !File.Exists(helper)) throw new FileNotFoundException();
            string relayDir = !String.IsNullOrWhiteSpace(options.RelayDataDirectory)
                ? Path.GetFullPath(options.RelayDataDirectory)
                : RelayFolder;
            if (helper.IndexOf('"') >= 0 || relayDir.IndexOf('"') >= 0) throw new InvalidOperationException();
            Directory.CreateDirectory(relayDir);
            string safeRelayDir = relayDir.TrimEnd('\\');
            var utf8NoBom = new UTF8Encoding(false);
            var proc = new ProcessStartInfo(runtime, "\"" + helper + "\" \"" + safeRelayDir + "\"") {
                WorkingDirectory = options.InstallRoot, UseShellExecute = false, CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden, RedirectStandardInput = true, RedirectStandardOutput = true,
                RedirectStandardError = true, StandardOutputEncoding = utf8NoBom, StandardErrorEncoding = utf8NoBom
            };
            proc.EnvironmentVariables.Remove("NODE_OPTIONS");
            proc.EnvironmentVariables.Remove("NODE_PATH");
            proc.EnvironmentVariables.Remove("AGENTRELAY_ALLOW_LOOPBACK_RELAY");
            using (var child = Process.Start(proc))
            {
                if (child == null) throw new InvalidOperationException();
                var stdout = child.StandardOutput.ReadToEndAsync();
                var stderr = child.StandardError.ReadToEndAsync();
                var bytes = utf8NoBom.GetBytes(encoded);
                child.StandardInput.BaseStream.Write(bytes, 0, bytes.Length);
                child.StandardInput.BaseStream.Flush();
                child.StandardInput.BaseStream.Close();
                if (!child.WaitForExit(28500))
                {
                    try { child.Kill(); } catch { }
                    throw new TimeoutException();
                }
                if (child.ExitCode != 0 || !Task.WaitAll(new Task[] { stdout, stderr }, 1000)) throw new IOException();
                string rawOut = stdout.Result;
                if (!String.IsNullOrEmpty(secretValue) && rawOut.IndexOf(secretValue, StringComparison.Ordinal) >= 0)
                    throw new IOException();
                return codec.Deserialize<Dictionary<string, object>>(rawOut);
            }
        }

        internal static bool ValidNetworkRequest(string action, Dictionary<string, object> payload)
        {
            if (payload == null) return false;
            if (action == "network.read" || action == "network.probe") return payload.Count == 0;
            if (action == "network.device")
            {
                string id = ReadString(payload, "id");
                return payload.Count == 2 && id != null && id.Length == 64 &&
                    System.Text.RegularExpressions.Regex.IsMatch(id, "^[0-9a-f]{64}$") && ValidAccess(ReadString(payload, "access"));
            }
            if (action != "network.validate" && action != "network.apply") return false;
            object revision, value;
            if (!payload.TryGetValue("revision", out revision) || (!(revision is int) && !(revision is long)) ||
                Convert.ToInt64(revision) < 1 || Convert.ToInt64(revision) >= 9007199254740991L) return false;
            foreach (var key in new[] { "lanEnabled", "tailscaleEnabled", "discoveryEnabled" })
                if (!payload.TryGetValue(key, out value) || !(value is bool)) return false;
            string pref = ReadString(payload, "preferred");
            if (pref != "auto" && pref != "lan" && pref != "tailscale" && pref != "relay") return false;
            int expectedCount = 5;
            if (payload.ContainsKey("relayEnabled"))
            {
                if (!payload.TryGetValue("relayEnabled", out value) || !(value is bool)) return false;
                expectedCount++;
            }
            if (payload.ContainsKey("confirmDisconnect"))
            {
                if (!payload.TryGetValue("confirmDisconnect", out value) || !(value is bool)) return false;
                expectedCount++;
            }
            return payload.Count == expectedCount;
        }

        private static ProxyResult NetworkFailure(string code)
        {
            string error;
            switch (code)
            {
                case "invalid_request": error = "请检查网络选项和首选入口是否匹配。"; break;
                case "revision_conflict": error = "网络设置已变化，请刷新后重试。"; break;
                case "confirm_disconnect": error = "关闭入口会断开已连接手机，请确认后重试。"; break;
                case "save_failed": error = "未能保存设置，请检查网关数据目录。"; break;
                case "not_found": error = "设备信息已变化，请刷新设备列表。"; break;
                case "desktop_token_required":
                case "forbidden": error = "桌面连接已失效，请重新打开工作台。"; break;
                case "gateway_offline": error = "请先启动本机网关。"; break;
                case "preview_disabled": error = "隔离预览不访问本机网络设置。"; break;
                default: code = "network_unavailable"; error = "无法确认网络状态，请刷新后重试。"; break;
            }
            return new ProxyResult { Code = code, Error = error };
        }

        // Deliberately exclude task data, credential fields and arbitrary nested objects.
        private static Dictionary<string, object> SummaryFields(Dictionary<string, object> data, params string[] names)
        {
            var fields = new Dictionary<string, object>();
            if (data == null) return fields;
            foreach (var name in names)
            {
                object value;
                if (data.TryGetValue(name, out value) && (value == null || value is string || value is bool || value is int || value is long))
                    fields[name] = value;
            }
            return fields;
        }

        private static List<Dictionary<string, object>> SummaryRows(Dictionary<string, object> data, string key, params string[] names)
        {
            var rows = new List<Dictionary<string, object>>();
            object items;
            if (!data.TryGetValue(key, out items) || !(items is IList)) return rows;
            foreach (var row in (IList)items)
            {
                var obj = row as Dictionary<string, object>;
                if (obj != null) rows.Add(SummaryFields(obj, names));
            }
            return rows;
        }

        internal static Dictionary<string, object> BuildSanitizedNetworkGatewaySummary(Dictionary<string, object> gateway)
        {
            var summary = SummaryFields(gateway, "version", "startedAt", "hostname", "port", "phoneLanReady",
                "passwordConfigured", "relayReady", "relayConnectedCount", "lastMobileReceiptAt");
            summary["connections"] = SummaryFields(ReadMap(gateway, "connections"), "total", "mobile", "web", "foreground", "providerRpc");
            foreach (string field in new[] { "lanUrls", "tailscaleUrls" })
            {
                object urls;
                var list = new List<string>();
                if (gateway.TryGetValue(field, out urls) && urls is IList)
                    foreach (var url in (IList)urls) if (url is string) list.Add((string)url);
                summary[field] = list;
            }
            return summary;
        }

        private ProxyResult ParseNetworkReply(string action, Dictionary<string, object> data)
        {
            var clean = new Dictionary<string, object> { { "ok", true } };
            if (action == "network.device")
            {
                string access = ReadString(data, "access");
                if (!ValidAccess(access)) return NetworkFailure(null);
                clean["access"] = access;
                return new ProxyResult { Ok = true, Data = clean };
            }
            var network = SummaryFields(ReadMap(data, "network"), "revision", "lanEnabled", "tailscaleEnabled", "relayEnabled", "discoveryEnabled", "preferred");
            if (!ValidNetworkRequest("network.validate", network)) return NetworkFailure(null);
            clean["network"] = network;
            if (action == "network.validate" || action == "network.apply")
            {
                if (!(data["requiresConfirmation"] is bool) || !(data["affectedDevices"] is int) || (int)data["affectedDevices"] < 0)
                    return NetworkFailure(null);
                clean["requiresConfirmation"] = data["requiresConfirmation"];
                clean["affectedDevices"] = data["affectedDevices"];
                return new ProxyResult { Ok = true, Data = clean };
            }
            var gateway = ReadMap(data, "gateway");
            if (gateway == null || !(data["devices"] is IList) || !(data["providers"] is IList)) return NetworkFailure(null);
            clean["gateway"] = BuildSanitizedNetworkGatewaySummary(gateway);
            clean["relayNodes"] = SanitizeRelayNodes(data, "relayNodes");
            clean["devices"] = SummaryRows(data, "devices", "id", "name", "connected", "platform", "deviceKey", "transport",
                "createdAt", "lastSeenAt", "expiresAt", "path", "relayRegion", "access");
            clean["providers"] = SummaryRows(data, "providers", "agent", "label", "status", "statusLabel", "runtimeLabel",
                "runningCount", "backgroundCount", "needsMeCount", "completedCount", "failedCount", "totalLoaded",
                "partial", "partialReason", "error", "lastSuccessAt");
            if (action == "network.probe")
            {
                var diag = SummaryFields(ReadMap(data, "diagnostics"), "lanReady", "tailscaleReady", "discoveryActive", "checkedAt", "relayReady");
                if (!diag.ContainsKey("lanReady") || !diag.ContainsKey("tailscaleReady") ||
                    !diag.ContainsKey("discoveryActive") || !diag.ContainsKey("checkedAt"))
                    return NetworkFailure(null);
                clean["diagnostics"] = diag;
            }
            SetCachedGatewaySnapshotJson(BuildCompactProviderStatusJson(clean));
            return new ProxyResult { Ok = true, Data = clean };
        }

        internal ProxyResult PostNetwork(string action, Dictionary<string, object> payload)
        {
            if (!ValidNetworkRequest(action, payload)) return NetworkFailure("invalid_request");
            if (!String.IsNullOrEmpty(options.MockFilePath))
                return (action == "network.read" || action == "network.probe") ? MockNetwork(action) : NetworkFailure("preview_disabled");
            if (options.IsPreviewMode) return NetworkFailure("preview_disabled");
            return PostControl("network/" + action.Substring("network.".Length), payload, NetworkFailure, map => ParseNetworkReply(action, map));
        }

        // --mock-file uses an isolated, in-memory copy. --gateway-port can never
        // turn preview into a way to change actual settings or device permissions.
        private ProxyResult MockNetwork(string action)
        {
            lock (mockStateLock)
            {
                if (!EnsureMockStateLoadedLocked() || ReadBool(mockDocState, "gatewayOffline", false)) return NetworkFailure("gateway_offline");
                var snap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
                var current = ReadMap(snap, "network") ?? new Dictionary<string, object> {
                    { "revision", 1 }, { "lanEnabled", true }, { "tailscaleEnabled", true }, { "relayEnabled", false }, { "discoveryEnabled", true }, { "preferred", "auto" }
                };
                var read = new Dictionary<string, object>(snap);
                read["network"] = current;
                if (!read.ContainsKey("devices")) read["devices"] = new object[0];
                if (!read.ContainsKey("gateway")) read["gateway"] = new Dictionary<string, object>();
                if (!read.ContainsKey("providers")) read["providers"] = new object[0];
                if (!read.ContainsKey("relayNodes")) read["relayNodes"] = new object[0];
                if (!read.ContainsKey("diagnostics")) read["diagnostics"] = new Dictionary<string, object> {
                    { "lanReady", current["lanEnabled"] }, { "tailscaleReady", current["tailscaleEnabled"] },
                    { "relayReady", false },
                    { "discoveryActive", ReadBool(current, "lanEnabled", false) && ReadBool(current, "discoveryEnabled", false) },
                    { "checkedAt", DateTimeOffset.UtcNow.ToUnixTimeMilliseconds() }
                };
                return ParseNetworkReply(action, read);
            }
        }

        private void ForgetPairingOffer()
        {
            pairingEpoch++;
            var id = activePairingId;
            activePairingId = null;
            if (id != null)
                Task.Run(() => PostPairing("pairing.cancel", new Dictionary<string, object> { { "offerId", id } }));
        }

        private async Task<ProxyResult> PairingActionAsync(string action, Dictionary<string, object> payload)
        {
            if (!ValidPairingRequest(action, payload)) return PairingFailure("invalid_request");
            if (action != "pairing.cancel" && (!isUiVisible || IsDisposed)) return PairingFailure("hidden");
            var pendingOffer = action == "pairing.offer";
            if (pendingOffer && pairingOfferPending) return PairingFailure("busy");
            if (pendingOffer) pairingOfferPending = true;
            int epoch = pairingEpoch;
            try
            {
                var result = await Task.Run(() => PostPairing(action, payload));
                if (result.Ok && pendingOffer)
                {
                    activePairingId = ReadString(result.Data, "offerId");
                    if (!isUiVisible || IsDisposed || epoch != pairingEpoch)
                    {
                        ForgetPairingOffer();
                        return PairingFailure("hidden");
                    }
                }
                else if (result.Ok && action != "pairing.revoke" && activePairingId == ReadString(payload, "offerId") &&
                    ReadString(result.Data, "state") != "active") activePairingId = null;
                return result;
            }
            finally { if (pendingOffer) pairingOfferPending = false; }
        }

        private async Task<ProxyResult> FetchSnapshotAsync(bool fresh)
        {
            if (!String.IsNullOrEmpty(options.MockFilePath))
            {
                return await Task.Run(() => ReadMockSnapshot());
            }
            string path = fresh ? "/api/desktop-workbench/snapshot?fresh=1" : "/api/desktop-workbench/snapshot";
            var res = await Task.Run(() => ExecuteGatewayGet(path, true));
            if (res.Ok && res.Data != null)
            {
                res.Data = NormalizeSnapshotForUi(res.Data);
            }
            return res;
        }

        private async Task<ProxyResult> FetchTaskDetailAsync(string agent, string taskId, string scope)
        {
            if (String.IsNullOrWhiteSpace(agent) || !AllowedAgents.Contains(agent))
                return new ProxyResult { Ok = false, Code = "bad_request", Error = "无效的助手类型。" };
            if (String.IsNullOrWhiteSpace(taskId) || taskId.Length > 240 || ContainsControlChars(taskId) || taskId.Contains(".."))
                return new ProxyResult { Ok = false, Code = "bad_request", Error = "无效的任务 ID。" };
            if (!String.IsNullOrEmpty(scope) && (scope.Length > 240 || ContainsControlChars(scope)))
                return new ProxyResult { Ok = false, Code = "bad_request", Error = "无效的工作环境参数。" };

            if (!String.IsNullOrEmpty(options.MockFilePath))
            {
                return await Task.Run(() => ReadMockTaskDetail(agent, taskId, scope));
            }

            var sb = new StringBuilder("/api/desktop-workbench/task?agent=");
            sb.Append(Uri.EscapeDataString(agent));
            sb.Append("&id=");
            sb.Append(Uri.EscapeDataString(taskId));
            if (!String.IsNullOrEmpty(scope))
            {
                sb.Append("&scope=");
                sb.Append(Uri.EscapeDataString(scope));
            }
            return await Task.Run(() => ExecuteGatewayGet(sb.ToString(), false));
        }

        private async Task<ProxyResult> FetchLogsAsync()
        {
            if (!String.IsNullOrEmpty(options.MockFilePath))
            {
                return await Task.Run(() => ReadMockLogs());
            }
            return await Task.Run(() => ExecuteGatewayGet("/api/desktop-workbench/logs", false));
        }

        private async Task<ProxyResult> ExecuteWorkbenchSendAsync(Dictionary<string, object> cleanBody)
        {
            if (!String.IsNullOrEmpty(options.MockFilePath))
            {
                Dictionary<string, object> pushEventData = null;
                var mockResult = await Task.Run(() => ExecuteMockSend(cleanBody, out pushEventData));
                if (mockResult.Ok && pushEventData != null)
                {
                    PostPushEvent("gateway_changed", pushEventData);
                }
                return mockResult;
            }
            return await Task.Run(() => ExecuteGatewayPost("/api/desktop-workbench/send", cleanBody, true));
        }

        private async Task<ProxyResult> ExecuteWorkbenchStopAsync(Dictionary<string, object> cleanBody)
        {
            if (!String.IsNullOrEmpty(options.MockFilePath))
            {
                Dictionary<string, object> pushEventData = null;
                var mockResult = await Task.Run(() => ExecuteMockStop(cleanBody, out pushEventData));
                if (mockResult.Ok && pushEventData != null)
                {
                    PostPushEvent("gateway_changed", pushEventData);
                }
                return mockResult;
            }
            return await Task.Run(() => ExecuteGatewayPost("/api/desktop-workbench/stop", cleanBody, false));
        }

        private ProxyResult ExecuteGatewayPost(string fixedPath, Dictionary<string, object> cleanBody, bool isSend)
        {
            string offlineMsg = isSend
                ? "本机网关未运行，消息未发送（草稿已保留）。"
                : "本机网关未运行，未能停止任务。";

            if (options.GatewayPort <= 0)
            {
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = offlineMsg
                };
            }

            var tokenRecord = ReadDesktopToken();
            if (tokenRecord == null)
            {
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = offlineMsg
                };
            }

            if (tokenRecord.Port > 0 && tokenRecord.Port != options.GatewayPort)
            {
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = offlineMsg
                };
            }

            string url = "http://127.0.0.1:" + options.GatewayPort.ToString(CultureInfo.InvariantCulture) + fixedPath;
            try
            {
                string jsonBody = new JavaScriptSerializer { MaxJsonLength = MaxInboundMessageBytes }.Serialize(cleanBody);
                byte[] bodyBytes = new UTF8Encoding(false).GetBytes(jsonBody);

                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "POST";
                request.Proxy = null;
                request.AllowAutoRedirect = false;
                request.Timeout = 15000;
                request.ReadWriteTimeout = 15000;
                request.ContentType = "application/json; charset=utf-8";
                request.Accept = "application/json";
                request.ContentLength = bodyBytes.Length;
                request.Headers[DesktopTokenHeader] = tokenRecord.Token;

                using (var reqStream = request.GetRequestStream())
                {
                    reqStream.Write(bodyBytes, 0, bodyBytes.Length);
                }

                using (var response = (HttpWebResponse)request.GetResponse())
                using (var stream = response.GetResponseStream())
                using (var reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string body = ReadBoundedText(reader, MaxJsonPayloadBytes);
                    var map = new JavaScriptSerializer { MaxJsonLength = MaxJsonPayloadBytes }
                        .Deserialize<Dictionary<string, object>>(body);
                    if (map == null)
                    {
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "invalid_response",
                            Error = isSend ? "网关返回了无效响应，消息状态未知（草稿已保留）。" : "网关返回了无效响应。"
                        };
                    }

                    bool okVal = ReadBool(map, "ok", false);
                    if (!okVal)
                    {
                        string code = ReadString(map, "code");
                        string err = ReadString(map, "error");
                        bool uncertain = ReadBool(map, "uncertain", false) || IsReceiptStatus(map, "unknown");
                        string finalCode = !String.IsNullOrEmpty(code)
                            ? code
                            : (uncertain ? "operation_unknown" : "gateway_error");
                        string finalErr = !String.IsNullOrEmpty(err)
                            ? err
                            : (uncertain
                                ? (isSend ? "未收到执行确认，请刷新原会话核对，消息不会自动重发（草稿已保留）。" : "未收到停止确认，请刷新原会话核对。")
                                : (isSend ? "消息发送失败（草稿已保留）。" : "停止任务失败。"));
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = finalCode,
                            Error = finalErr,
                            Data = BuildStructuredActionErrorData(map, finalCode, finalErr, uncertain)
                        };
                    }

                    return new ProxyResult { Ok = true, Data = BuildStructuredActionSuccessData(map) };
                }
            }
            catch (WebException ex)
            {
                var httpResp = ex.Response as HttpWebResponse;
                if (httpResp != null)
                {
                    try
                    {
                        using (httpResp)
                        using (var stream = httpResp.GetResponseStream())
                        using (var reader = stream != null ? new StreamReader(stream, Encoding.UTF8) : null)
                        {
                            string errBody = reader != null ? ReadBoundedText(reader, 65536) : "";
                            Dictionary<string, object> errMap = null;
                            string parsedErr = null;
                            string parsedCode = null;
                            try
                            {
                                errMap = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(errBody);
                                parsedErr = ReadString(errMap, "error");
                                parsedCode = ReadString(errMap, "code");
                            }
                            catch { }

                            int status = (int)httpResp.StatusCode;
                            bool uncertain = status == 504 || ReadBool(errMap, "uncertain", false) || IsReceiptStatus(errMap, "unknown");
                            string code = !String.IsNullOrEmpty(parsedCode)
                                ? parsedCode
                                : (uncertain ? "operation_unknown" : MapGatewayActionErrorCode(status));
                            string msg = !String.IsNullOrEmpty(parsedErr)
                                ? parsedErr
                                : MapGatewayActionErrorMessage(status, isSend);
                            return new ProxyResult
                            {
                                Ok = false,
                                Code = code,
                                Error = msg,
                                Data = BuildStructuredActionErrorData(errMap, code, msg, uncertain)
                            };
                        }
                    }
                    catch { }
                }

                if (ex.Status == WebExceptionStatus.Timeout)
                {
                    string timeoutErr = isSend
                        ? "向本机网关发送请求超时，未收到执行确认，请刷新原会话核对，不会自动重发（草稿已保留）。"
                        : "停止任务请求超时，未收到执行确认，请刷新原会话核对。";
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "gateway_timeout",
                        Error = timeoutErr,
                        Data = new Dictionary<string, object>
                        {
                            { "ok", false },
                            { "uncertain", true },
                            { "code", "gateway_timeout" },
                            { "error", timeoutErr }
                        }
                    };
                }

                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = offlineMsg
                };
            }
            catch (Exception ex)
            {
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = isSend
                        ? ("发送消息时发生网络异常，草稿已保留：" + ex.Message)
                        : ("停止任务时发生网络异常：" + ex.Message)
                };
            }
        }

        private static bool IsReceiptStatus(Dictionary<string, object> map, string expectedStatus)
        {
            var receipt = ReadMap(map, "receipt");
            return receipt != null && String.Equals(ReadString(receipt, "status"), expectedStatus, StringComparison.Ordinal);
        }

        private static string MapGatewayActionErrorCode(int status)
        {
            if (status == 400 || status == 415 || status == 422) return "invalid_request";
            if (status == 401) return "gateway_unauthorized";
            if (status == 403) return "forbidden";
            if (status == 404) return "not_found";
            if (status == 409) return "state_changed";
            if (status == 503) return "gateway_offline";
            if (status == 504) return "operation_unknown";
            return "gateway_http_" + status.ToString(CultureInfo.InvariantCulture);
        }

        private static string MapGatewayActionErrorMessage(int status, bool isSend)
        {
            string suffix = isSend ? "，消息未发送（草稿已保留）。" : "，未能停止任务。";
            if (status == 400 || status == 415 || status == 422) return "请求参数校验未通过" + suffix;
            if (status == 401) return "网关桌面令牌已更新或失效，请稍后重试" + suffix;
            if (status == 403) return "当前操作被本机安全边界拒绝" + suffix;
            if (status == 404) return "未找到目标会话" + suffix;
            if (status == 409) return "会话状态已变化，请刷新后再试" + suffix;
            if (status == 503) return "本机网关当前不可用" + suffix;
            if (status == 504) return isSend ? "未收到执行确认，请刷新原会话核对，消息不会自动重发（草稿已保留）。" : "未收到停止确认，请刷新原会话核对。";
            return "网关接口返回 HTTP " + status.ToString(CultureInfo.InvariantCulture) + suffix;
        }

        private static Dictionary<string, object> BuildStructuredActionSuccessData(Dictionary<string, object> raw)
        {
            var res = new Dictionary<string, object> { { "ok", true } };
            if (raw != null)
            {
                object receiptObj;
                if (raw.TryGetValue("receipt", out receiptObj) && receiptObj != null)
                    res["receipt"] = receiptObj;
                object uncertainObj;
                if (raw.TryGetValue("uncertain", out uncertainObj) && uncertainObj is bool)
                    res["uncertain"] = uncertainObj;
                string code = ReadString(raw, "code");
                if (!String.IsNullOrEmpty(code)) res["code"] = code;
                string msg = ReadString(raw, "message");
                if (!String.IsNullOrEmpty(msg)) res["message"] = msg;
            }
            return res;
        }

        private static Dictionary<string, object> BuildStructuredActionErrorData(
            Dictionary<string, object> raw,
            string code,
            string error,
            bool uncertain)
        {
            object receiptObj = null;
            bool hasReceipt = raw != null && raw.TryGetValue("receipt", out receiptObj) && receiptObj != null;
            if (!hasReceipt && !uncertain) return null;

            var res = new Dictionary<string, object>
            {
                { "ok", false },
                { "code", code },
                { "error", error }
            };
            if (uncertain) res["uncertain"] = true;
            if (hasReceipt) res["receipt"] = receiptObj;
            return res;
        }

        private ProxyResult ExecuteGatewayGet(string pathAndQuery, bool cacheAsSnapshot)
        {
            if (options.GatewayPort <= 0)
            {
                if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = "未配置本机网关端口；可在“应用与路径”中检查软件绑定。"
                };
            }

            var tokenRecord = ReadDesktopToken();
            if (tokenRecord == null)
            {
                if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = "本机网关未运行或尚未生成桌面访问令牌。您仍可在“应用与路径”中管理软件绑定，或点击“启动网关”。"
                };
            }

            if (tokenRecord.Port > 0 && tokenRecord.Port != options.GatewayPort)
            {
                if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = "检测到桌面访问令牌端口与当前目标端口不一致（" + tokenRecord.Port + " != " + options.GatewayPort + "）。"
                };
            }

            string url = "http://127.0.0.1:" + options.GatewayPort.ToString(CultureInfo.InvariantCulture) + pathAndQuery;
            try
            {
                var request = (HttpWebRequest)WebRequest.Create(url);
                request.Method = "GET";
                request.Proxy = null;
                request.AllowAutoRedirect = false;
                request.Timeout = 10000;
                request.ReadWriteTimeout = 10000;
                request.Accept = "application/json";
                request.Headers[DesktopTokenHeader] = tokenRecord.Token;

                using (var response = (HttpWebResponse)request.GetResponse())
                using (var stream = response.GetResponseStream())
                using (var reader = new StreamReader(stream, Encoding.UTF8))
                {
                    string body = ReadBoundedText(reader, MaxJsonPayloadBytes);
                    var map = new JavaScriptSerializer { MaxJsonLength = MaxJsonPayloadBytes }
                        .Deserialize<Dictionary<string, object>>(body);
                    if (map == null)
                    {
                        if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                        return new ProxyResult { Ok = false, Code = "invalid_response", Error = "网关返回了无效的 JSON 响应。" };
                    }
                    if (cacheAsSnapshot)
                    {
                        SetCachedGatewaySnapshotJson(BuildCompactProviderStatusJson(map));
                        WritePreviewDiagnosticsIfNeeded();
                    }
                    return new ProxyResult { Ok = true, Data = map };
                }
            }
            catch (WebException ex)
            {
                if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                var httpResp = ex.Response as HttpWebResponse;
                if (httpResp != null)
                {
                    try
                    {
                        using (httpResp)
                        using (var stream = httpResp.GetResponseStream())
                        using (var reader = stream != null ? new StreamReader(stream, Encoding.UTF8) : null)
                        {
                            string errBody = reader != null ? ReadBoundedText(reader, 65536) : "";
                            string parsedErr = null;
                            string parsedCode = null;
                            try
                            {
                                var errMap = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(errBody);
                                parsedErr = ReadString(errMap, "error");
                                parsedCode = ReadString(errMap, "code");
                            }
                            catch { }

                            int status = (int)httpResp.StatusCode;
                            string code = !String.IsNullOrEmpty(parsedCode)
                                ? parsedCode
                                : (status == 401 ? "gateway_unauthorized" : status == 503 ? "gateway_offline" : "gateway_http_" + status);
                            string msg = !String.IsNullOrEmpty(parsedErr)
                                ? parsedErr
                                : (status == 401 ? "网关桌面令牌已更新或失效，请稍后刷新重试。" : "网关接口返回 HTTP " + status + "。");
                            return new ProxyResult { Ok = false, Code = code, Error = msg };
                        }
                    }
                    catch { }
                }
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = "无法连接到本机网关（127.0.0.1:" + options.GatewayPort + "）。后台应用扫描与绑定仍可正常使用。"
                };
            }
            catch (Exception ex)
            {
                if (cacheAsSnapshot) SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                return new ProxyResult
                {
                    Ok = false,
                    Code = "gateway_offline",
                    Error = "读取本机网关失败：" + ex.Message
                };
            }
        }

        private Dictionary<string, object> LoadMockDocumentFromDisk()
        {
            if (String.IsNullOrEmpty(options.MockFilePath) || !File.Exists(options.MockFilePath)) return null;
            var raw = File.ReadAllText(options.MockFilePath, Encoding.UTF8);
            return new JavaScriptSerializer { MaxJsonLength = MaxJsonPayloadBytes }
                .Deserialize<Dictionary<string, object>>(raw);
        }

        private bool EnsureMockStateLoadedLocked()
        {
            if (mockStateLoaded) return mockDocState != null;
            mockStateLoaded = true;
            mockDocState = LoadMockDocumentFromDisk();
            mockDetailsState = new Dictionary<string, Dictionary<string, object>>(StringComparer.Ordinal);
            if (mockDocState != null)
            {
                var details = ReadMap(mockDocState, "details");
                if (details != null)
                {
                    foreach (var kv in details)
                    {
                        var detailMap = kv.Value as Dictionary<string, object>;
                        if (detailMap != null)
                        {
                            mockDetailsState[kv.Key] = (Dictionary<string, object>)DeepCloneJsonValue(detailMap);
                        }
                    }
                }
            }
            return mockDocState != null;
        }

        private ProxyResult ReadMockSnapshot()
        {
            try
            {
                Dictionary<string, object> clonedSnap = null;
                lock (mockStateLock)
                {
                    if (!EnsureMockStateLoadedLocked())
                    {
                        SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                        return new ProxyResult { Ok = false, Code = "mock_invalid", Error = "预览数据文件不是有效的 JSON 对象。" };
                    }

                    if (ReadBool(mockDocState, "gatewayOffline", false))
                    {
                        SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "gateway_offline",
                            Error = ReadString(mockDocState, "gatewayError") ?? "预览模式模拟：本机网关已离线。"
                        };
                    }

                    var snap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
                    clonedSnap = (Dictionary<string, object>)DeepCloneJsonValue(snap);
                }

                SetCachedGatewaySnapshotJson(BuildCompactProviderStatusJson(clonedSnap));
                WritePreviewDiagnosticsIfNeeded();
                return new ProxyResult { Ok = true, Data = NormalizeSnapshotForUi(clonedSnap) };
            }
            catch (Exception ex)
            {
                SetCachedGatewaySnapshotJson(OfflineProvidersJson);
                return new ProxyResult { Ok = false, Code = "mock_error", Error = "读取预览数据失败：" + ex.Message };
            }
        }

        private Dictionary<string, object> FindMockTaskLocked(string agent, string taskId, string scope)
        {
            var snap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
            object tasksObj;
            if (snap == null || !snap.TryGetValue("tasks", out tasksObj) || !(tasksObj is IList))
                return null;

            string exactIdentity = agent + "|" + (scope ?? "") + "|" + taskId;
            Dictionary<string, object> fallbackMatch = null;
            foreach (var item in (IList)tasksObj)
            {
                var task = item as Dictionary<string, object>;
                if (task == null) continue;
                string taskIdentity = ReadString(task, "identityKey");
                string taskAgent = ReadString(task, "agent");
                string tId = ReadString(task, "id");
                string tScope = ReadString(task, "scope") ?? "";

                if (String.Equals(taskIdentity, exactIdentity, StringComparison.Ordinal))
                    return task;
                if (String.Equals(taskAgent, agent, StringComparison.Ordinal) &&
                    String.Equals(tId, taskId, StringComparison.Ordinal))
                {
                    if (String.Equals(tScope, scope ?? "", StringComparison.Ordinal))
                        return task;
                    if (fallbackMatch == null)
                        fallbackMatch = task;
                }
            }
            return fallbackMatch;
        }

        private Dictionary<string, object> FindExistingMockDetailLocked(string agent, string taskId, string scope, out string foundKey)
        {
            foundKey = null;
            if (mockDetailsState == null) return null;

            string exactIdentity = agent + "|" + (scope ?? "") + "|" + taskId;
            string[] candidates = new[] { exactIdentity, agent + "|" + taskId, taskId };
            for (int i = 0; i < candidates.Length; i++)
            {
                Dictionary<string, object> exact;
                if (mockDetailsState.TryGetValue(candidates[i], out exact) && exact != null)
                {
                    foundKey = candidates[i];
                    return exact;
                }
            }

            foreach (var kv in mockDetailsState)
            {
                var d = kv.Value;
                if (d == null) continue;
                if (String.Equals(ReadString(d, "agent"), agent, StringComparison.Ordinal) &&
                    String.Equals(ReadString(d, "id"), taskId, StringComparison.Ordinal))
                {
                    foundKey = kv.Key;
                    return d;
                }
            }
            return null;
        }

        private Dictionary<string, object> MaterializeMockDetailLocked(Dictionary<string, object> task, string agent, string taskId, string scope)
        {
            string existingKey;
            var existing = FindExistingMockDetailLocked(agent, taskId, scope, out existingKey);
            if (existing != null) return existing;
            if (task == null) return null;

            var synth = (Dictionary<string, object>)DeepCloneJsonValue(task);
            synth["ok"] = true;
            synth["fetchedAt"] = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
            if (!synth.ContainsKey("messages"))
            {
                var msgText = ReadString(task, "summary") ?? "暂无可见回复。";
                synth["messages"] = new object[]
                {
                    new Dictionary<string, object>
                    {
                        { "id", "mock-msg-1" },
                        { "role", "assistant" },
                        { "text", msgText },
                        { "timestamp", ReadString(task, "updatedAt") },
                        { "stepLabel", ReadString(task, "latestStep") }
                    }
                };
            }
            if (!synth.ContainsKey("trace"))
            {
                synth["trace"] = new object[0];
            }

            string detailKey = ReadString(task, "identityKey") ?? (agent + "|" + (ReadString(task, "scope") ?? scope ?? "") + "|" + taskId);
            mockDetailsState[detailKey] = synth;
            return synth;
        }

        private ProxyResult ReadMockTaskDetail(string agent, string taskId, string scope)
        {
            try
            {
                lock (mockStateLock)
                {
                    if (!EnsureMockStateLoadedLocked())
                        return new ProxyResult { Ok = false, Code = "mock_invalid", Error = "预览数据不可用。" };

                    string existingKey;
                    var existing = FindExistingMockDetailLocked(agent, taskId, scope, out existingKey);
                    if (existing != null)
                        return new ProxyResult { Ok = true, Data = (Dictionary<string, object>)DeepCloneJsonValue(existing) };

                    var task = FindMockTaskLocked(agent, taskId, scope);
                    if (task != null)
                    {
                        var synth = MaterializeMockDetailLocked(task, agent, taskId, scope);
                        return new ProxyResult { Ok = true, Data = (Dictionary<string, object>)DeepCloneJsonValue(synth) };
                    }
                }

                return new ProxyResult { Ok = false, Code = "not_found", Error = "预览数据中未找到该任务详情。" };
            }
            catch (Exception ex)
            {
                return new ProxyResult { Ok = false, Code = "mock_error", Error = "读取预览任务详情失败：" + ex.Message };
            }
        }

        private ProxyResult ReadMockLogs()
        {
            try
            {
                lock (mockStateLock)
                {
                    if (EnsureMockStateLoadedLocked())
                    {
                        var logs = ReadMap(mockDocState, "logs");
                        if (logs != null)
                            return new ProxyResult { Ok = true, Data = (Dictionary<string, object>)DeepCloneJsonValue(logs) };
                    }
                }
                return new ProxyResult
                {
                    Ok = true,
                    Data = new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "lines", new object[] { "[preview] 隔离预览模式已启用，未连接正式 4545 网关。" } },
                        { "files", new object[0] }
                    }
                };
            }
            catch (Exception ex)
            {
                return new ProxyResult { Ok = false, Code = "mock_error", Error = ex.Message };
            }
        }

        private static string BuildOpFingerprint(string action, Dictionary<string, object> cleanBody)
        {
            string[] fields = new[]
            {
                action ?? "",
                ReadString(cleanBody, "agent") ?? "",
                ReadString(cleanBody, "scope") ?? "",
                ReadString(cleanBody, "id") ?? "",
                ReadString(cleanBody, "text") ?? "",
                ReadString(cleanBody, "mode") ?? "",
                ReadString(cleanBody, "expectedTurnId") ?? "",
                ReadString(cleanBody, "expectedRevision") ?? "",
                ReadString(cleanBody, "cliTurn") ?? "",
                ReadString(cleanBody, "desktopBinding") ?? "",
                ReadString(cleanBody, "desktopTurn") ?? ""
            };
            var sb = new StringBuilder();
            for (int i = 0; i < fields.Length; i++)
            {
                sb.Append(fields[i].Length.ToString(CultureInfo.InvariantCulture));
                sb.Append(':');
                sb.Append(fields[i]);
                sb.Append(';');
            }
            // Keep neither the user's draft nor base64 attachments in the mock receipt ledger.
            using (var hash = System.Security.Cryptography.SHA256.Create())
            {
                object images;
                if (cleanBody.TryGetValue("images", out images))
                {
                    foreach (var image in (IList)images)
                    {
                        var row = (Dictionary<string, object>)image;
                        sb.Append('|').Append((string)row["mimeType"]).Append(':').Append((string)row["data"]);
                    }
                }
                return Convert.ToBase64String(hash.ComputeHash(Encoding.UTF8.GetBytes(sb.ToString())));
            }
        }

        private void RecordMockOpResultLocked(string opId, string fingerprint, ProxyResult result)
        {
            if (mockOpLedger.ContainsKey(opId) || result == null) return;
            while (mockOpLedgerOrder.Count >= MaxMockOpLedgerEntries)
            {
                string oldest = mockOpLedgerOrder.Dequeue();
                mockOpLedger.Remove(oldest);
            }
            mockOpLedger[opId] = new MockOpReceiptEntry
            {
                Fingerprint = fingerprint,
                Ok = result.Ok,
                Code = result.Code,
                Error = result.Error,
                Data = result.Data != null ? (Dictionary<string, object>)DeepCloneJsonValue(result.Data) : null
            };
            mockOpLedgerOrder.Enqueue(opId);
        }

        private static ProxyResult CloneCachedOpResult(MockOpReceiptEntry entry)
        {
            return new ProxyResult
            {
                Ok = entry.Ok,
                Code = entry.Code,
                Error = entry.Error,
                Data = entry.Data != null ? (Dictionary<string, object>)DeepCloneJsonValue(entry.Data) : null
            };
        }

        private static bool TryResolveMockOutcome(
            Dictionary<string, object> detail,
            Dictionary<string, object> task,
            Dictionary<string, object> composer,
            string key,
            out string outcomeStatus,
            out string outcomeCode,
            out string outcomeError)
        {
            outcomeStatus = null;
            outcomeCode = null;
            outcomeError = null;

            object raw = null;
            if (detail != null && detail.TryGetValue(key, out raw) && raw != null) { }
            else if (task != null && task.TryGetValue(key, out raw) && raw != null) { }
            else if (composer != null && composer.TryGetValue(key, out raw) && raw != null) { }
            else return false;

            if (raw is string)
            {
                outcomeStatus = ((string)raw).Trim().ToLowerInvariant();
                return !String.IsNullOrEmpty(outcomeStatus);
            }
            var map = raw as Dictionary<string, object>;
            if (map != null)
            {
                outcomeStatus = (ReadString(map, "status") ?? "").Trim().ToLowerInvariant();
                outcomeCode = ReadString(map, "code");
                outcomeError = ReadString(map, "error");
                return !String.IsNullOrEmpty(outcomeStatus);
            }
            return false;
        }

        private static void RecalculateMockSnapshotCountsLocked(Dictionary<string, object> snap, string nowIso)
        {
            if (snap == null) return;
            snap["generatedAt"] = nowIso;
            object tasksObj;
            if (!snap.TryGetValue("tasks", out tasksObj) || !(tasksObj is IList)) return;

            int needsMe = 0;
            int running = 0;
            int completed = 0;
            int total = 0;
            foreach (var item in (IList)tasksObj)
            {
                var task = item as Dictionary<string, object>;
                if (task == null) continue;
                total++;
                string grp = ReadString(task, "group");
                if (String.Equals(grp, "needs_me", StringComparison.Ordinal)) needsMe++;
                else if (String.Equals(grp, "running", StringComparison.Ordinal)) running++;
                else if (String.Equals(grp, "completed", StringComparison.Ordinal)) completed++;
            }
            snap["counts"] = new Dictionary<string, object>
            {
                { "needsMe", needsMe },
                { "running", running },
                { "completed", completed },
                { "total", total }
            };
        }

        private static object[] AppendJsonItem(object existingList, object newItem)
        {
            var list = new List<object>();
            var rawList = existingList as IList;
            if (rawList != null)
            {
                foreach (var item in rawList) list.Add(item);
            }
            list.Add(newItem);
            return list.ToArray();
        }

        private ProxyResult ExecuteMockSend(Dictionary<string, object> cleanBody, out Dictionary<string, object> pushEventData)
        {
            pushEventData = null;
            string agent = ReadString(cleanBody, "agent");
            string taskId = ReadString(cleanBody, "id");
            string opId = ReadString(cleanBody, "opId");
            string text = ReadString(cleanBody, "text");
            string scope = ReadString(cleanBody, "scope") ?? "";
            string mode = ReadString(cleanBody, "mode");
            string expectedTurnId = ReadString(cleanBody, "expectedTurnId");
            string expectedRevision = ReadString(cleanBody, "expectedRevision");
            string cliTurn = ReadString(cleanBody, "cliTurn");
            string desktopBinding = ReadString(cleanBody, "desktopBinding");
            string desktopTurn = ReadString(cleanBody, "desktopTurn");

            string fingerprint = BuildOpFingerprint("send", cleanBody);

            lock (mockStateLock)
            {
                if (!EnsureMockStateLoadedLocked())
                    return new ProxyResult { Ok = false, Code = "mock_invalid", Error = "预览数据不可用，消息未发送（草稿已保留）。" };

                if (ReadBool(mockDocState, "gatewayOffline", false))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "gateway_offline",
                        Error = ReadString(mockDocState, "gatewayError") ?? "本机网关未运行，消息未发送（草稿已保留）。"
                    };
                }

                MockOpReceiptEntry existingOp;
                if (mockOpLedger.TryGetValue(opId, out existingOp))
                {
                    if (String.Equals(existingOp.Fingerprint, fingerprint, StringComparison.Ordinal))
                    {
                        return CloneCachedOpResult(existingOp);
                    }
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "operation_conflict",
                        Error = "操作标识冲突，未重复发送。"
                    };
                }

                var task = FindMockTaskLocked(agent, taskId, scope);
                string existingDetailKey;
                var detail = FindExistingMockDetailLocked(agent, taskId, scope, out existingDetailKey);
                if (task == null && detail == null)
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "not_found",
                        Error = "未找到目标会话，消息未发送（草稿已保留）。"
                    };
                }

                if (detail == null)
                {
                    detail = MaterializeMockDetailLocked(task, agent, taskId, scope);
                }

                var composer = ReadMap(detail, "composer") ?? (task != null ? ReadMap(task, "composer") : null);
                string currentState = ReadString(detail, "state") ?? (task != null ? ReadString(task, "state") : null) ?? "idle";

                if (composer != null)
                {
                    if (composer.ContainsKey("canSend") && !ReadBool(composer, "canSend", true))
                    {
                        string reason = ReadString(composer, "sendDisabledReason");
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "unsupported",
                            Error = !String.IsNullOrEmpty(reason) ? reason : "当前会话暂不支持发送消息（草稿已保留）。"
                        };
                    }

                    string liveRuntimeKey = ReadString(composer, "runtimeKey");
                    if (!String.IsNullOrEmpty(liveRuntimeKey) && !String.IsNullOrEmpty(scope) &&
                        !String.Equals(scope, liveRuntimeKey, StringComparison.Ordinal))
                    {
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "state_changed",
                            Error = "目标运行环境已变更，未发送（草稿已保留）。"
                        };
                    }

                    if (!String.IsNullOrEmpty(expectedTurnId))
                    {
                        string liveTurnId = ReadString(composer, "expectedTurnId");
                        if (!String.Equals(expectedTurnId, liveTurnId, StringComparison.Ordinal))
                        {
                            return new ProxyResult
                            {
                                Ok = false,
                                Code = "state_changed",
                                Error = "当前执行轮次已变化，未发送（草稿已保留）。"
                            };
                        }
                    }

                    if (!String.IsNullOrEmpty(expectedRevision))
                    {
                        string liveRevision = ReadString(composer, "expectedRevision");
                        if (!String.Equals(expectedRevision, liveRevision, StringComparison.Ordinal))
                        {
                            return new ProxyResult
                            {
                                Ok = false,
                                Code = "state_changed",
                                Error = "会话版本已变化，请刷新后再发送（草稿已保留）。"
                            };
                        }
                    }

                    if (!String.IsNullOrEmpty(cliTurn) &&
                        !String.Equals(cliTurn, ReadString(composer, "cliTurn"), StringComparison.Ordinal))
                    {
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "state_changed",
                            Error = "Claude CLI 运行轮次已变化，未发送（草稿已保留）。"
                        };
                    }

                    if (!String.IsNullOrEmpty(desktopBinding) &&
                        !String.Equals(desktopBinding, ReadString(composer, "desktopBinding"), StringComparison.Ordinal))
                    {
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "state_changed",
                            Error = "桌面会话绑定已变化，未发送（草稿已保留）。"
                        };
                    }

                    if (!String.IsNullOrEmpty(desktopTurn) &&
                        !String.Equals(desktopTurn, ReadString(composer, "desktopTurn"), StringComparison.Ordinal))
                    {
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = "state_changed",
                            Error = "桌面执行轮次已变化，未发送（草稿已保留）。"
                        };
                    }
                }
                else
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "unsupported",
                        Error = "当前预览任务未提供发送能力信息，消息未发送（草稿已保留）。"
                    };
                }

                string nowIso = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                string effectiveScope = !String.IsNullOrEmpty(scope)
                    ? scope
                    : (ReadString(composer, "runtimeKey") ?? (task != null ? ReadString(task, "scope") : null) ?? ReadString(detail, "scope"));
                string effectiveMode = !String.IsNullOrEmpty(mode)
                    ? mode
                    : (ReadString(composer, "sendMode") ?? "idle");

                object attachmentList;
                int imageCount = cleanBody.TryGetValue("images", out attachmentList) ? ((IList)attachmentList).Count : 0;
                if (imageCount != 0 && agent == "antigravity" && effectiveMode == "steer")
                    return new ProxyResult { Ok = false, Code = "images_unavailable", Error = "Anti 插话不支持图片，请等任务空闲后再发。" };
                if (imageCount != 0 && agent == "claude" && (String.IsNullOrEmpty(desktopBinding) || String.IsNullOrWhiteSpace(text)))
                    return new ProxyResult { Ok = false, Code = "images_unavailable", Error = "Claude 图片需要桌面直连，并附上一句话。" };

                string mockOutcomeStatus, mockOutcomeCode, mockOutcomeError;
                if (TryResolveMockOutcome(detail, task, composer, "mockSendOutcome", out mockOutcomeStatus, out mockOutcomeCode, out mockOutcomeError))
                {
                    if (mockOutcomeStatus == "failed")
                    {
                        string failCode = !String.IsNullOrEmpty(mockOutcomeCode) ? mockOutcomeCode : "provider_failed";
                        string failErr = !String.IsNullOrEmpty(mockOutcomeError) ? mockOutcomeError : "助手拒绝了本次发送，草稿已保留。";
                        var failReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "mode", effectiveMode },
                            { "status", "failed" },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) failReceipt["scope"] = effectiveScope;
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = failCode,
                            Error = failErr,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "code", failCode },
                                { "error", failErr },
                                { "receipt", failReceipt }
                            }
                        };
                    }

                    if (mockOutcomeStatus == "unknown")
                    {
                        string unkCode = !String.IsNullOrEmpty(mockOutcomeCode) ? mockOutcomeCode : "operation_unknown";
                        string unkErr = !String.IsNullOrEmpty(mockOutcomeError) ? mockOutcomeError : "未收到执行确认，请刷新原会话核对，消息不会自动重发（草稿已保留）。";
                        var unkReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "mode", effectiveMode },
                            { "status", "unknown" },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) unkReceipt["scope"] = effectiveScope;
                        var unkResult = new ProxyResult
                        {
                            Ok = false,
                            Code = unkCode,
                            Error = unkErr,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "uncertain", true },
                                { "code", unkCode },
                                { "error", unkErr },
                                { "receipt", unkReceipt }
                            }
                        };
                        RecordMockOpResultLocked(opId, fingerprint, unkResult);
                        return unkResult;
                    }

                    if (mockOutcomeStatus == "pending")
                    {
                        string pendingTurnId = "mock-pending-" + (++mockTurnCounter).ToString(CultureInfo.InvariantCulture);
                        var pendingReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "mode", effectiveMode },
                            { "status", "pending" },
                            { "turnId", pendingTurnId },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) pendingReceipt["scope"] = effectiveScope;
                        var pendingProgress = new Dictionary<string, object>
                        {
                            { "active", true },
                            { "mode", "indeterminate" },
                            { "currentStep", "已提交，等待本机确认" },
                            { "startedAt", nowIso }
                        };
                        detail["state"] = "queued";
                        detail["stateLabel"] = "待确认";
                        detail["group"] = "running";
                        detail["updatedAt"] = nowIso;
                        detail["fetchedAt"] = nowIso;
                        detail["progress"] = DeepCloneJsonValue(pendingProgress);
                        if (task != null)
                        {
                            task["state"] = "queued";
                            task["stateLabel"] = "待确认";
                            task["group"] = "running";
                            task["updatedAt"] = nowIso;
                            task["progress"] = DeepCloneJsonValue(pendingProgress);
                        }
                        var pendingSnap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
                        RecalculateMockSnapshotCountsLocked(pendingSnap, nowIso);
                        var pendingResult = new ProxyResult
                        {
                            Ok = true,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", true },
                                { "receipt", pendingReceipt }
                            }
                        };
                        RecordMockOpResultLocked(opId, fingerprint, pendingResult);
                        pushEventData = new Dictionary<string, object>
                        {
                            { "reason", "mock_send" },
                            { "agent", agent },
                            { "threadId", taskId },
                            { "at", nowIso }
                        };
                        return new ProxyResult
                        {
                            Ok = true,
                            Data = (Dictionary<string, object>)DeepCloneJsonValue(pendingResult.Data)
                        };
                    }
                }

                string turnId = "mock-turn-" + (++mockTurnCounter).ToString(CultureInfo.InvariantCulture);

                var userMessage = new Dictionary<string, object>
                {
                    { "id", "mock-user-" + opId.Substring(0, 8) },
                    { "role", "user" },
                    { "text", imageCount != 0 && String.IsNullOrEmpty(text) ? "[图片]" : text },
                    { "timestamp", nowIso }
                };
                if (imageCount != 0) userMessage["imageCount"] = imageCount;
                object existingMessages;
                detail.TryGetValue("messages", out existingMessages);
                detail["messages"] = AppendJsonItem(existingMessages, userMessage);

                var syntheticStep = new Dictionary<string, object>
                {
                    { "id", "mock-trace-" + turnId },
                    { "kind", "step" },
                    { "category", "other" },
                    { "title", "正在处理新指令" },
                    { "status", "running" },
                    { "startedAt", nowIso }
                };
                object existingTrace;
                detail.TryGetValue("trace", out existingTrace);
                detail["trace"] = AppendJsonItem(existingTrace, syntheticStep);

                var newProgress = new Dictionary<string, object>
                {
                    { "active", true },
                    { "mode", "indeterminate" },
                    { "currentStep", "正在处理新指令" },
                    { "startedAt", nowIso }
                };

                var newComposer = composer != null
                    ? (Dictionary<string, object>)DeepCloneJsonValue(composer)
                    : new Dictionary<string, object>
                    {
                        { "canSend", true },
                        { "sendMode", "steer" }
                    };
                newComposer["canStop"] = true;
                newComposer["expectedTurnId"] = turnId;
                if (agent == "codex" && ReadBool(newComposer, "canSend", false))
                {
                    newComposer["sendMode"] = "steer";
                }
                if (agent == "claude" && String.IsNullOrEmpty(ReadString(newComposer, "cliTurn")) &&
                    String.IsNullOrEmpty(ReadString(newComposer, "desktopTurn")))
                {
                    newComposer["cliTurn"] = turnId;
                }
                if (String.IsNullOrEmpty(ReadString(newComposer, "stopMode")))
                {
                    newComposer["stopMode"] = agent == "codex" ? "interrupt" : (agent == "antigravity" ? "stop_next" : "stop");
                }
                newComposer.Remove("stopDisabledReason");
                if (!String.IsNullOrEmpty(effectiveScope) && !newComposer.ContainsKey("runtimeKey"))
                {
                    newComposer["runtimeKey"] = effectiveScope;
                }

                detail["state"] = "running";
                detail["stateLabel"] = "运行中";
                detail["group"] = "running";
                detail["latestStep"] = "正在处理新指令";
                detail["updatedAt"] = nowIso;
                detail["fetchedAt"] = nowIso;
                detail["progress"] = DeepCloneJsonValue(newProgress);
                detail["composer"] = DeepCloneJsonValue(newComposer);

                if (task != null)
                {
                    task["state"] = "running";
                    task["stateLabel"] = "运行中";
                    task["group"] = "running";
                    task["latestStep"] = "正在处理新指令";
                    task["updatedAt"] = nowIso;
                    task["hasExplicitCompletion"] = false;
                    task["progress"] = DeepCloneJsonValue(newProgress);
                    task["composer"] = DeepCloneJsonValue(newComposer);
                }

                var snap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
                RecalculateMockSnapshotCountsLocked(snap, nowIso);

                var receipt = new Dictionary<string, object>
                {
                    { "opId", opId },
                    { "agent", agent },
                    { "id", taskId },
                    { "mode", effectiveMode },
                    { "status", "accepted" },
                    { "turnId", turnId },
                    { "at", nowIso }
                };
                if (!String.IsNullOrEmpty(effectiveScope))
                    receipt["scope"] = effectiveScope;

                var responseData = new Dictionary<string, object>
                {
                    { "ok", true },
                    { "receipt", receipt }
                };
                var successResult = new ProxyResult { Ok = true, Data = responseData };
                RecordMockOpResultLocked(opId, fingerprint, successResult);

                pushEventData = new Dictionary<string, object>
                {
                    { "reason", "mock_send" },
                    { "agent", agent },
                    { "threadId", taskId },
                    { "at", nowIso }
                };

                return new ProxyResult
                {
                    Ok = true,
                    Data = (Dictionary<string, object>)DeepCloneJsonValue(responseData)
                };
            }
        }

        private ProxyResult ExecuteMockStop(Dictionary<string, object> cleanBody, out Dictionary<string, object> pushEventData)
        {
            pushEventData = null;
            string agent = ReadString(cleanBody, "agent");
            string taskId = ReadString(cleanBody, "id");
            string opId = ReadString(cleanBody, "opId");
            string scope = ReadString(cleanBody, "scope") ?? "";
            string expectedTurnId = ReadString(cleanBody, "expectedTurnId");
            string expectedRevision = ReadString(cleanBody, "expectedRevision");
            string cliTurn = ReadString(cleanBody, "cliTurn");
            string desktopBinding = ReadString(cleanBody, "desktopBinding");
            string desktopTurn = ReadString(cleanBody, "desktopTurn");

            string fingerprint = BuildOpFingerprint("stop", cleanBody);

            lock (mockStateLock)
            {
                if (!EnsureMockStateLoadedLocked())
                    return new ProxyResult { Ok = false, Code = "mock_invalid", Error = "预览数据不可用，未能停止任务。" };

                if (ReadBool(mockDocState, "gatewayOffline", false))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "gateway_offline",
                        Error = ReadString(mockDocState, "gatewayError") ?? "本机网关未运行，未能停止任务。"
                    };
                }

                MockOpReceiptEntry existingOp;
                if (mockOpLedger.TryGetValue(opId, out existingOp))
                {
                    if (String.Equals(existingOp.Fingerprint, fingerprint, StringComparison.Ordinal))
                    {
                        return CloneCachedOpResult(existingOp);
                    }
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "operation_conflict",
                        Error = "操作标识冲突，未重复执行停止。"
                    };
                }

                var task = FindMockTaskLocked(agent, taskId, scope);
                string existingDetailKey;
                var detail = FindExistingMockDetailLocked(agent, taskId, scope, out existingDetailKey);
                if (task == null && detail == null)
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "not_found",
                        Error = "未找到目标会话，无法停止。"
                    };
                }

                if (detail == null)
                {
                    detail = MaterializeMockDetailLocked(task, agent, taskId, scope);
                }

                var composer = ReadMap(detail, "composer") ?? (task != null ? ReadMap(task, "composer") : null);
                string currentState = ReadString(detail, "state") ?? (task != null ? ReadString(task, "state") : null) ?? "idle";
                string liveTurnId = ReadString(composer, "expectedTurnId");
                string liveRevision = ReadString(composer, "expectedRevision");
                string liveCliTurn = ReadString(composer, "cliTurn");
                string liveDesktopBinding = ReadString(composer, "desktopBinding");
                string liveDesktopTurn = ReadString(composer, "desktopTurn");

                if (composer == null)
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "missing_turn_binding",
                        Error = "缺少可校验的当前轮次或版本标识，已拒绝仅按会话 ID 停止。"
                    };
                }

                string liveRuntimeKey = ReadString(composer, "runtimeKey");
                if (!String.IsNullOrEmpty(liveRuntimeKey) && !String.IsNullOrEmpty(scope) &&
                    !String.Equals(scope, liveRuntimeKey, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "目标运行环境已变更，未执行停止。"
                    };
                }

                if (!String.IsNullOrEmpty(expectedTurnId) &&
                    !String.Equals(expectedTurnId, liveTurnId, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "当前执行轮次已变化，已取消停止以避免误停其他轮次。"
                    };
                }

                if (!String.IsNullOrEmpty(expectedRevision) &&
                    !String.Equals(expectedRevision, liveRevision, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "会话版本已变化，请刷新后再尝试停止。"
                    };
                }

                if (!String.IsNullOrEmpty(cliTurn) &&
                    !String.Equals(cliTurn, liveCliTurn, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "Claude CLI 当前轮次已变化，已取消停止。"
                    };
                }

                if (!String.IsNullOrEmpty(desktopBinding) &&
                    !String.Equals(desktopBinding, liveDesktopBinding, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "桌面会话绑定已变化，已取消停止。"
                    };
                }

                if (!String.IsNullOrEmpty(desktopTurn) &&
                    !String.Equals(desktopTurn, liveDesktopTurn, StringComparison.Ordinal))
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "state_changed",
                        Error = "桌面执行轮次已变化，已取消停止。"
                    };
                }

                if (!ReadBool(composer, "canStop", false))
                {
                    string reason = ReadString(composer, "stopDisabledReason");
                    bool looksActive = String.Equals(currentState, "running", StringComparison.Ordinal) ||
                        String.Equals(currentState, "background_running", StringComparison.Ordinal);
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = looksActive ? "unsupported" : "state_changed",
                        Error = !String.IsNullOrEmpty(reason) ? reason : "当前会话未处于可停止的运行状态。"
                    };
                }

                // Mandatory verifiable current-turn / revision binding (NO id-only stop!).
                bool hasValidBinding = false;
                if (agent == "codex")
                {
                    hasValidBinding = !String.IsNullOrEmpty(expectedTurnId) &&
                        !String.IsNullOrEmpty(liveTurnId) &&
                        String.Equals(expectedTurnId, liveTurnId, StringComparison.Ordinal);
                }
                else if (agent == "antigravity")
                {
                    bool revMatch = !String.IsNullOrEmpty(expectedRevision) &&
                        !String.IsNullOrEmpty(liveRevision) &&
                        String.Equals(expectedRevision, liveRevision, StringComparison.Ordinal);
                    bool turnMatch = String.IsNullOrEmpty(liveRevision) &&
                        !String.IsNullOrEmpty(expectedTurnId) &&
                        !String.IsNullOrEmpty(liveTurnId) &&
                        String.Equals(expectedTurnId, liveTurnId, StringComparison.Ordinal);
                    hasValidBinding = revMatch || turnMatch;
                }
                else if (agent == "claude")
                {
                    bool cliMatch = !String.IsNullOrEmpty(cliTurn) &&
                        !String.IsNullOrEmpty(liveCliTurn) &&
                        String.Equals(cliTurn, liveCliTurn, StringComparison.Ordinal);
                    bool desktopMatch = !String.IsNullOrEmpty(desktopBinding) &&
                        !String.IsNullOrEmpty(desktopTurn) &&
                        !String.IsNullOrEmpty(liveDesktopBinding) &&
                        !String.IsNullOrEmpty(liveDesktopTurn) &&
                        String.Equals(desktopBinding, liveDesktopBinding, StringComparison.Ordinal) &&
                        String.Equals(desktopTurn, liveDesktopTurn, StringComparison.Ordinal);
                    bool turnFallback = String.IsNullOrEmpty(liveCliTurn) &&
                        String.IsNullOrEmpty(liveDesktopTurn) &&
                        !String.IsNullOrEmpty(expectedTurnId) &&
                        !String.IsNullOrEmpty(liveTurnId) &&
                        String.Equals(expectedTurnId, liveTurnId, StringComparison.Ordinal);
                    hasValidBinding = cliMatch || desktopMatch || turnFallback;
                }

                if (!hasValidBinding)
                {
                    return new ProxyResult
                    {
                        Ok = false,
                        Code = "missing_turn_binding",
                        Error = "缺少可校验的当前轮次或版本标识，已拒绝仅按会话 ID 停止。"
                    };
                }

                string nowIso = DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture);
                string effectiveScope = !String.IsNullOrEmpty(scope)
                    ? scope
                    : (ReadString(composer, "runtimeKey") ?? (task != null ? ReadString(task, "scope") : null) ?? ReadString(detail, "scope"));
                string stoppedTurnId = !String.IsNullOrEmpty(liveTurnId)
                    ? liveTurnId
                    : (!String.IsNullOrEmpty(liveCliTurn) ? liveCliTurn : liveDesktopTurn);

                string mockOutcomeStatus, mockOutcomeCode, mockOutcomeError;
                if (TryResolveMockOutcome(detail, task, composer, "mockStopOutcome", out mockOutcomeStatus, out mockOutcomeCode, out mockOutcomeError))
                {
                    if (mockOutcomeStatus == "failed")
                    {
                        string failCode = !String.IsNullOrEmpty(mockOutcomeCode) ? mockOutcomeCode : "provider_failed";
                        string failErr = !String.IsNullOrEmpty(mockOutcomeError) ? mockOutcomeError : "停止当前轮次失败。";
                        var failReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "status", "failed" },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) failReceipt["scope"] = effectiveScope;
                        if (!String.IsNullOrEmpty(stoppedTurnId)) failReceipt["turnId"] = stoppedTurnId;
                        return new ProxyResult
                        {
                            Ok = false,
                            Code = failCode,
                            Error = failErr,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "code", failCode },
                                { "error", failErr },
                                { "receipt", failReceipt }
                            }
                        };
                    }

                    if (mockOutcomeStatus == "unknown")
                    {
                        string unkCode = !String.IsNullOrEmpty(mockOutcomeCode) ? mockOutcomeCode : "operation_unknown";
                        string unkErr = !String.IsNullOrEmpty(mockOutcomeError) ? mockOutcomeError : "未收到停止确认，请刷新原会话核对。";
                        var unkReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "status", "unknown" },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) unkReceipt["scope"] = effectiveScope;
                        if (!String.IsNullOrEmpty(stoppedTurnId)) unkReceipt["turnId"] = stoppedTurnId;
                        var unkResult = new ProxyResult
                        {
                            Ok = false,
                            Code = unkCode,
                            Error = unkErr,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", false },
                                { "uncertain", true },
                                { "code", unkCode },
                                { "error", unkErr },
                                { "receipt", unkReceipt }
                            }
                        };
                        RecordMockOpResultLocked(opId, fingerprint, unkResult);
                        return unkResult;
                    }

                    if (mockOutcomeStatus == "pending")
                    {
                        var pendingReceipt = new Dictionary<string, object>
                        {
                            { "opId", opId },
                            { "agent", agent },
                            { "id", taskId },
                            { "status", "pending" },
                            { "at", nowIso }
                        };
                        if (!String.IsNullOrEmpty(effectiveScope)) pendingReceipt["scope"] = effectiveScope;
                        if (!String.IsNullOrEmpty(stoppedTurnId)) pendingReceipt["turnId"] = stoppedTurnId;
                        var pendingResult = new ProxyResult
                        {
                            Ok = true,
                            Data = new Dictionary<string, object>
                            {
                                { "ok", true },
                                { "receipt", pendingReceipt }
                            }
                        };
                        RecordMockOpResultLocked(opId, fingerprint, pendingResult);
                        return new ProxyResult
                        {
                            Ok = true,
                            Data = (Dictionary<string, object>)DeepCloneJsonValue(pendingResult.Data)
                        };
                    }
                }

                var existingProgress = ReadMap(detail, "progress") ?? (task != null ? ReadMap(task, "progress") : null);
                var newProgress = existingProgress != null
                    ? (Dictionary<string, object>)DeepCloneJsonValue(existingProgress)
                    : new Dictionary<string, object>();
                newProgress["active"] = false;
                newProgress["mode"] = "interrupted";
                newProgress["currentStep"] = "已手动停止当前轮次";
                newProgress["endedAt"] = nowIso;

                object existingTraceObj;
                if (detail.TryGetValue("trace", out existingTraceObj) && existingTraceObj is IList)
                {
                    foreach (var stepObj in (IList)existingTraceObj)
                    {
                        var stepMap = stepObj as Dictionary<string, object>;
                        if (stepMap != null && String.Equals(ReadString(stepMap, "status"), "running", StringComparison.Ordinal))
                        {
                            stepMap["status"] = "interrupted";
                            stepMap["endedAt"] = nowIso;
                        }
                    }
                }
                var stopTraceStep = new Dictionary<string, object>
                {
                    { "id", "mock-stop-" + opId.Substring(0, 8) },
                    { "kind", "status" },
                    { "category", "other" },
                    { "title", "已手动停止当前轮次" },
                    { "status", "interrupted" },
                    { "startedAt", nowIso },
                    { "endedAt", nowIso }
                };
                detail["trace"] = AppendJsonItem(existingTraceObj, stopTraceStep);

                var newComposer = (Dictionary<string, object>)DeepCloneJsonValue(composer);
                newComposer["canStop"] = false;
                newComposer["expectedTurnId"] = null;
                newComposer["cliTurn"] = null;
                newComposer["desktopTurn"] = null;
                newComposer["stopDisabledReason"] = "当前会话未在运行。";
                if (ReadBool(newComposer, "canSend", true))
                {
                    newComposer["sendMode"] = "idle";
                }

                detail["state"] = "interrupted";
                detail["stateLabel"] = "已中断";
                detail["group"] = "idle";
                detail["latestStep"] = "已手动停止当前轮次";
                detail["updatedAt"] = nowIso;
                detail["fetchedAt"] = nowIso;
                detail["progress"] = DeepCloneJsonValue(newProgress);
                detail["composer"] = DeepCloneJsonValue(newComposer);

                if (task != null)
                {
                    task["state"] = "interrupted";
                    task["stateLabel"] = "已中断";
                    task["group"] = "idle";
                    task["latestStep"] = "已手动停止当前轮次";
                    task["updatedAt"] = nowIso;
                    task["progress"] = DeepCloneJsonValue(newProgress);
                    task["composer"] = DeepCloneJsonValue(newComposer);
                }

                var snap = ReadMap(mockDocState, "snapshot") ?? mockDocState;
                RecalculateMockSnapshotCountsLocked(snap, nowIso);

                var receipt = new Dictionary<string, object>
                {
                    { "opId", opId },
                    { "agent", agent },
                    { "id", taskId },
                    { "status", "stopped" },
                    { "at", nowIso }
                };
                if (!String.IsNullOrEmpty(effectiveScope))
                    receipt["scope"] = effectiveScope;
                if (!String.IsNullOrEmpty(stoppedTurnId))
                    receipt["turnId"] = stoppedTurnId;

                var responseData = new Dictionary<string, object>
                {
                    { "ok", true },
                    { "receipt", receipt }
                };
                var stopSuccessResult = new ProxyResult { Ok = true, Data = responseData };
                RecordMockOpResultLocked(opId, fingerprint, stopSuccessResult);

                pushEventData = new Dictionary<string, object>
                {
                    { "reason", "mock_stop" },
                    { "agent", agent },
                    { "threadId", taskId },
                    { "at", nowIso }
                };

                return new ProxyResult
                {
                    Ok = true,
                    Data = (Dictionary<string, object>)DeepCloneJsonValue(responseData)
                };
            }
        }

        private static object DeepCloneJsonValue(object value)
        {
            var map = value as Dictionary<string, object>;
            if (map != null)
            {
                var copy = new Dictionary<string, object>(map.Count, StringComparer.Ordinal);
                foreach (var kv in map)
                {
                    copy[kv.Key] = DeepCloneJsonValue(kv.Value);
                }
                return copy;
            }
            var list = value as IList;
            if (list != null)
            {
                var arr = new object[list.Count];
                for (int i = 0; i < list.Count; i++)
                {
                    arr[i] = DeepCloneJsonValue(list[i]);
                }
                return arr;
            }
            return value;
        }

        private void EnsureSseListenerRunning()
        {
            if (IsDisposed || !isUiVisible || !String.IsNullOrEmpty(options.MockFilePath) || options.GatewayPort <= 0)
                return;

            lock (sseLock)
            {
                if (sseCts != null) return;
                sseCts = new CancellationTokenSource();
                var token = sseCts.Token;
                Task.Run(() => RunSseLoop(token), token);
            }
        }

        private void StopSseListener()
        {
            CancellationTokenSource ctsToDispose = null;
            HttpWebRequest reqToAbort = null;
            lock (sseLock)
            {
                ctsToDispose = sseCts;
                sseCts = null;
                reqToAbort = activeSseRequest;
                activeSseRequest = null;
            }
            if (ctsToDispose != null)
            {
                try { ctsToDispose.Cancel(); } catch { }
                try { ctsToDispose.Dispose(); } catch { }
            }
            if (reqToAbort != null)
            {
                try { reqToAbort.Abort(); } catch { }
            }
        }

        private void RunSseLoop(CancellationToken cancel)
        {
            while (!cancel.IsCancellationRequested)
            {
                var tokenRecord = ReadDesktopToken();
                if (tokenRecord == null || (tokenRecord.Port > 0 && tokenRecord.Port != options.GatewayPort))
                {
                    if (cancel.WaitHandle.WaitOne(2500)) break;
                    continue;
                }

                HttpWebRequest req = null;
                try
                {
                    string url = "http://127.0.0.1:" + options.GatewayPort.ToString(CultureInfo.InvariantCulture) + "/api/desktop-workbench/events";
                    req = (HttpWebRequest)WebRequest.Create(url);
                    req.Method = "GET";
                    req.Proxy = null;
                    req.AllowAutoRedirect = false;
                    req.Timeout = 10000;
                    req.ReadWriteTimeout = Timeout.Infinite;
                    req.Accept = "text/event-stream";
                    req.Headers[DesktopTokenHeader] = tokenRecord.Token;

                    lock (sseLock)
                    {
                        if (cancel.IsCancellationRequested) break;
                        activeSseRequest = req;
                    }

                    using (var resp = (HttpWebResponse)req.GetResponse())
                    using (var stream = resp.GetResponseStream())
                    using (var reader = new StreamReader(stream, Encoding.UTF8))
                    {
                        string currentEvent = "message";
                        var dataLines = new List<string>();

                        while (!cancel.IsCancellationRequested)
                        {
                            string line = reader.ReadLine();
                            if (line == null) break;
                            if (line.Length == 0)
                            {
                                if (dataLines.Count > 0)
                                {
                                    string joined = String.Join("\n", dataLines.ToArray()).Trim();
                                    string evt = currentEvent;
                                    currentEvent = "message";
                                    dataLines.Clear();
                                    if (evt == "changed" || evt == "gateway_changed")
                                    {
                                        object dataObj = null;
                                        if (joined.Length > 0)
                                        {
                                            try
                                            {
                                                dataObj = new JavaScriptSerializer { MaxJsonLength = 65536 }
                                                    .Deserialize<Dictionary<string, object>>(joined);
                                            }
                                            catch { dataObj = new Dictionary<string, object>(); }
                                        }
                                        PostPushEvent("gateway_changed", dataObj ?? new Dictionary<string, object>());
                                    }
                                }
                                else
                                {
                                    currentEvent = "message";
                                }
                            }
                            else if (line.StartsWith(":", StringComparison.Ordinal))
                            {
                                continue;
                            }
                            else if (line.StartsWith("event:", StringComparison.Ordinal))
                            {
                                currentEvent = line.Substring(6).Trim();
                            }
                            else if (line.StartsWith("data:", StringComparison.Ordinal))
                            {
                                string chunk = line.Substring(5);
                                if (chunk.Length > 0 && chunk[0] == ' ') chunk = chunk.Substring(1);
                                dataLines.Add(chunk);
                            }
                        }
                    }
                }
                catch
                {
                    // Reconnect cleanly while window remains visible.
                }
                finally
                {
                    lock (sseLock)
                    {
                        if (ReferenceEquals(activeSseRequest, req))
                            activeSseRequest = null;
                    }
                }

                if (cancel.WaitHandle.WaitOne(3000)) break;
            }
        }

        private Dictionary<string, object> BrowseLocalExecutable(string app, string currentPath)
        {
            string normalizedApp = (app ?? "").Trim().ToLowerInvariant();
            string title = "选择程序可执行文件";
            string filter = "可执行文件 (*.exe)|*.exe";

            if (normalizedApp == "codex")
            {
                title = "选择 Codex Desktop 主程序 (Codex.exe / ChatGPT.exe)";
                filter = "Codex Desktop (*.exe)|*.exe";
            }
            else if (normalizedApp == "antigravity")
            {
                title = "选择 Antigravity 主程序 (Antigravity.exe)";
                filter = "Antigravity (*.exe)|*.exe";
            }
            else if (normalizedApp == "claudedesktop" || normalizedApp == "claude")
            {
                title = "选择 Claude Desktop 主程序 (Claude.exe)";
                filter = "Claude Desktop (*.exe)|*.exe";
            }
            else if (normalizedApp == "claudecli" || normalizedApp == "claude-cli")
            {
                title = "选择 Claude Code CLI (claude.exe 或官方 cli.js)";
                filter = "Claude CLI (claude.exe; cli.js)|claude.exe;cli.js|可执行文件 (*.exe)|*.exe";
            }

            using (var dialog = new OpenFileDialog
            {
                Title = title,
                Filter = filter,
                CheckFileExists = true,
                CheckPathExists = true,
                DereferenceLinks = false,
                Multiselect = false,
                RestoreDirectory = true
            })
            {
                if (!String.IsNullOrWhiteSpace(currentPath))
                {
                    try
                    {
                        string candidateDir = Directory.Exists(currentPath)
                            ? currentPath
                            : Path.GetDirectoryName(currentPath);
                        if (!String.IsNullOrWhiteSpace(candidateDir) && Directory.Exists(candidateDir))
                            dialog.InitialDirectory = candidateDir;
                    }
                    catch { }
                }

                var result = dialog.ShowDialog(this);
                if (result != DialogResult.OK || String.IsNullOrWhiteSpace(dialog.FileName))
                {
                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "cancelled", true },
                        { "path", null }
                    };
                }

                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "cancelled", false },
                    { "path", dialog.FileName }
                };
            }
        }

        private void ShowFallbackPanel(string heading, string bodyText)
        {
            if (IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(() => ShowFallbackPanel(heading, bodyText))); }
                catch (InvalidOperationException) { }
                return;
            }

            ClearFallbackPanel();
            previewFallbackShown = true;
            WritePreviewDiagnosticsIfNeeded();

            var panel = new Panel
            {
                Dock = DockStyle.Fill,
                BackColor = Color.FromArgb(248, 250, 252),
                Padding = new Padding(36)
            };

            var card = new TableLayoutPanel
            {
                AutoSize = true,
                MaximumSize = new Size(760, 0),
                BackColor = Color.White,
                Padding = new Padding(28),
                ColumnCount = 1,
                RowCount = 4
            };
            card.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));

            var titleLabel = new Label
            {
                AutoSize = true,
                Font = new Font("Microsoft YaHei UI", 15f, FontStyle.Bold),
                ForeColor = Color.FromArgb(30, 41, 59),
                Text = heading,
                Margin = new Padding(0, 0, 0, 10)
            };

            var descLabel = new Label
            {
                AutoSize = true,
                MaximumSize = new Size(700, 0),
                Font = new Font("Microsoft YaHei UI", 9.5f, FontStyle.Regular),
                ForeColor = Color.FromArgb(71, 85, 105),
                Text = bodyText,
                Margin = new Padding(0, 0, 0, 18)
            };

            var actions = new FlowLayoutPanel
            {
                AutoSize = true,
                FlowDirection = FlowDirection.LeftToRight,
                WrapContents = true,
                Margin = new Padding(0, 0, 0, 8)
            };

            var btnDownload = new Button
            {
                Text = "下载官方 WebView2 Runtime",
                AutoSize = true,
                Padding = new Padding(10, 6, 10, 6),
                BackColor = Color.FromArgb(91, 108, 250),
                ForeColor = Color.White,
                FlatStyle = FlatStyle.Flat
            };
            btnDownload.FlatAppearance.BorderSize = 0;
            btnDownload.Click += (s, a) => OpenExternalUrlSafe(WebView2DownloadUrl);

            var btnManager = new Button
            {
                Text = "打开原总控台 (/deskduo)",
                AutoSize = true,
                Padding = new Padding(10, 6, 10, 6)
            };
            btnManager.Enabled = !options.IsPreviewMode && callbacks != null;
            btnManager.Click += (s, a) => { if (callbacks != null) callbacks.OpenManager(); };

            var btnApps = new Button
            {
                Text = "应用与路径设置 (原生回退)",
                AutoSize = true,
                Padding = new Padding(10, 6, 10, 6)
            };
            btnApps.Click += (s, a) => OpenNativeFallbackAppsDialog();

            var btnRetry = new Button
            {
                Text = "重试加载",
                AutoSize = true,
                Padding = new Padding(10, 6, 10, 6)
            };
            btnRetry.Click += (s, a) => InitializeWebViewIfNeeded();

            // The stand-alone checker never offers provider discovery or
            // gateway management, including when native fallback is needed.
            actions.Controls.Add(btnDownload);
            if (!options.RelayCheckOnly) actions.Controls.AddRange(new Control[] { btnManager, btnApps });
            else { btnManager.Dispose(); btnApps.Dispose(); }
            actions.Controls.Add(btnRetry);
            card.Controls.Add(titleLabel, 0, 0);
            card.Controls.Add(descLabel, 0, 1);
            card.Controls.Add(actions, 0, 2);

            panel.Controls.Add(card);
            panel.Resize += (s, a) =>
            {
                card.Location = new Point(
                    Math.Max(20, (panel.ClientSize.Width - card.Width) / 2),
                    Math.Max(20, (panel.ClientSize.Height - card.Height) / 3));
            };

            fallbackPanel = panel;
            Controls.Add(panel);
            panel.BringToFront();
            card.Location = new Point(
                Math.Max(20, (panel.ClientSize.Width - card.Width) / 2),
                Math.Max(20, (panel.ClientSize.Height - card.Height) / 3));
        }

        private void ClearFallbackPanel()
        {
            previewFallbackShown = false;
            if (fallbackPanel == null) return;
            try
            {
                Controls.Remove(fallbackPanel);
                fallbackPanel.Dispose();
            }
            catch { }
            fallbackPanel = null;
        }

        private void OpenNativeFallbackAppsDialog()
        {
            using (var dlg = new Form
            {
                Text = "应用与路径设置（原生回退）",
                StartPosition = FormStartPosition.CenterParent,
                ClientSize = new Size(760, 500),
                MinimumSize = new Size(640, 420),
                AutoScaleMode = AutoScaleMode.Dpi,
                Font = SystemFonts.MessageBoxFont
            })
            {
                var summaryBox = new TextBox
                {
                    Multiline = true,
                    ReadOnly = true,
                    ScrollBars = ScrollBars.Both,
                    WordWrap = false,
                    Dock = DockStyle.Fill,
                    Font = new Font("Consolas", 9f)
                };

                var topBar = new FlowLayoutPanel
                {
                    Dock = DockStyle.Top,
                    AutoSize = true,
                    Padding = new Padding(12, 10, 12, 6)
                };
                var appPicker = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 150 };
                appPicker.Items.AddRange(new object[] { "codex", "antigravity", "claudeDesktop" });
                appPicker.SelectedIndex = 0;

                var btnScan = new Button { Text = "重新扫描", AutoSize = true };
                var btnBind = new Button { Text = "浏览并保存绑定…", AutoSize = true };
                var btnReset = new Button { Text = "恢复自动", AutoSize = true };
                var btnClaude = new Button { Text = "Claude CLI 设置…", AutoSize = true, Enabled = !options.IsPreviewMode && callbacks != null };

                Action reload = () =>
                {
                    try
                    {
                        var scan = DesktopBindings.ScanAll(options.DataDirectory, GetCachedGatewaySnapshotJson());
                        summaryBox.Text = FormatFallbackSummary(scan);
                    }
                    catch (Exception ex)
                    {
                        summaryBox.Text = "扫描失败：" + ex.Message;
                    }
                };

                btnScan.Click += (s, a) => reload();
                btnBind.Click += (s, a) =>
                {
                    var selectedApp = appPicker.SelectedItem as string ?? "codex";
                    var browse = BrowseLocalExecutable(selectedApp, null);
                    if (ReadBool(browse, "cancelled", true)) return;
                    string chosen = ReadString(browse, "path");
                    var save = DesktopBindings.SaveBinding(options.DataDirectory, new Dictionary<string, object>
                    {
                        { "app", selectedApp },
                        { "path", chosen }
                    });
                    if (ReadBool(save, "ok", false))
                        MessageBox.Show(dlg, "绑定已验证并保存。", "应用与路径", MessageBoxButtons.OK, MessageBoxIcon.Information);
                    else
                        MessageBox.Show(dlg, ReadString(save, "error") ?? "保存失败。", "应用与路径", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    reload();
                };
                btnReset.Click += (s, a) =>
                {
                    var selectedApp = appPicker.SelectedItem as string ?? "codex";
                    var reset = DesktopBindings.ResetToAuto(options.DataDirectory, selectedApp);
                    if (!ReadBool(reset, "ok", false))
                        MessageBox.Show(dlg, ReadString(reset, "error") ?? "恢复自动失败。", "应用与路径", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    reload();
                };
                btnClaude.Click += (s, a) => { if (callbacks != null) callbacks.OpenClaudeDialog(); reload(); };

                topBar.Controls.AddRange(new Control[] { appPicker, btnScan, btnBind, btnReset, btnClaude });
                dlg.Controls.Add(summaryBox);
                dlg.Controls.Add(topBar);
                reload();
                dlg.ShowDialog(this);
            }
        }

        private static string FormatFallbackSummary(Dictionary<string, object> scan)
        {
            var sb = new StringBuilder();
            sb.AppendLine("扫描时间: " + (ReadString(scan, "scannedAt") ?? "-"));
            string warning = ReadString(scan, "configWarning");
            if (!String.IsNullOrEmpty(warning))
                sb.AppendLine("配置警告: " + warning);
            sb.AppendLine();

            var apps = ReadMap(scan, "apps");
            if (apps != null)
            {
                foreach (var key in new[] { "codex", "antigravity", "claude" })
                {
                    var rec = ReadMap(apps, key);
                    if (rec == null) continue;
                    sb.AppendLine("[" + (ReadString(rec, "label") ?? key) + "]");
                    sb.AppendLine("  模式/状态: " + (ReadString(rec, "mode") ?? "auto") + " / " + (ReadString(rec, "bindingStatus") ?? "not_found"));
                    sb.AppendLine("  当前路径: " + (ReadString(rec, "selectedPath") ?? "(无)"));
                    string invalidReason = ReadString(rec, "bindingInvalidReason");
                    if (!String.IsNullOrEmpty(invalidReason))
                        sb.AppendLine("  失效原因: " + invalidReason);
                    string bridgeNote = ReadString(rec, "bridgeNote");
                    if (!String.IsNullOrEmpty(bridgeNote))
                        sb.AppendLine("  桥接说明: " + bridgeNote);
                    sb.AppendLine();
                }
            }
            return sb.ToString();
        }

        private void SendRpcOk(string id, object data)
        {
            PostWebJson(new Dictionary<string, object>
            {
                { "id", id },
                { "ok", true },
                { "data", data }
            });
        }

        private void SendRpcError(string id, string code, string error, object data = null)
        {
            var envelope = new Dictionary<string, object>
            {
                { "id", id },
                { "ok", false },
                { "code", code },
                { "error", error }
            };
            var dataMap = data as Dictionary<string, object>;
            if (dataMap != null)
            {
                object uncertainObj;
                if (dataMap.TryGetValue("uncertain", out uncertainObj) && uncertainObj is bool)
                    envelope["uncertain"] = uncertainObj;
                object receiptObj;
                if (dataMap.TryGetValue("receipt", out receiptObj) && receiptObj != null)
                    envelope["receipt"] = receiptObj;
                envelope["data"] = dataMap;
            }
            else if (data != null)
            {
                envelope["data"] = data;
            }
            PostWebJson(envelope);
        }

        private void PostPushEvent(string eventName, object data)
        {
            PostWebJson(new Dictionary<string, object>
            {
                { "event", eventName },
                { "data", data }
            });
        }

        private void PostWebJson(Dictionary<string, object> message)
        {
            if (IsDisposed || !webViewReady || webView == null || webView.IsDisposed) return;
            if (InvokeRequired)
            {
                try { BeginInvoke(new Action(() => PostWebJson(message))); }
                catch (InvalidOperationException) { }
                return;
            }
            try
            {
                if (webView.CoreWebView2 == null) return;
                var json = new JavaScriptSerializer { MaxJsonLength = MaxJsonPayloadBytes }.Serialize(message);
                webView.CoreWebView2.PostWebMessageAsJson(json);
            }
            catch (Exception ex)
            {
                LogSafe("PostWebMessageAsJson failed: " + ex.GetType().Name);
            }
        }

        private string GetCachedGatewaySnapshotJson()
        {
            lock (gatewayCacheLock) { return lastGatewaySnapshotRawJson; }
        }

        private void SetCachedGatewaySnapshotJson(string json)
        {
            lock (gatewayCacheLock) { lastGatewaySnapshotRawJson = json; }
        }

        private void LogSafe(string message)
        {
            if (callbacks != null)
            {
                try { callbacks.LogDiagnostic(message); } catch { }
            }
        }

        private void WritePreviewDiagnosticsIfNeeded()
        {
            if ((!options.IsPreviewMode && !options.SmokeHidden) || String.IsNullOrWhiteSpace(options.DataDirectory)) return;
            try
            {
                string[] actionsCopy;
                lock (previewDiagLock)
                {
                    actionsCopy = previewActionsObserved.ToArray();
                }
                string cachedProviders = GetCachedGatewaySnapshotJson();
                int cachedProvidersBytes = String.IsNullOrEmpty(cachedProviders) ? 0 : Encoding.UTF8.GetByteCount(cachedProviders);
                var payload = new Dictionary<string, object>
                {
                    { "previewMode", options.IsPreviewMode },
                    { "relayCheckOnly", options.RelayCheckOnly },
                    { "useLegacyUi", options.UseLegacyUi },
                    { "uiEngine", activeUiEngine },
                    { "startUrl", previewStartUrl ?? "" },
                    { "blockedExternalRequests", blockedExternalRequests },
                    { "cachedProvidersBytes", cachedProvidersBytes },
                    { "browserVersion", previewBrowserVersion ?? "" },
                    { "navigationCompleted", previewNavigationCompleted },
                    { "navigationSuccess", previewNavigationSuccess },
                    { "fallbackShown", previewFallbackShown },
                    { "windowWidth", Width },
                    { "windowHeight", Height },
                    { "actionsObserved", actionsCopy },
                    { "updatedAt", DateTime.UtcNow.ToString("o", CultureInfo.InvariantCulture) }
                };
                var json = new JavaScriptSerializer().Serialize(payload);
                var diagPath = Path.Combine(options.DataDirectory, "preview-diagnostics.json");
                File.WriteAllText(diagPath, json + Environment.NewLine, new UTF8Encoding(false));
            }
            catch { /* Diagnostics must never interfere with preview lifecycle. */ }
        }

        private static bool OpenExternalUrlSafe(string url)
        {
            try
            {
                Uri uri;
                if (!Uri.TryCreate(url, UriKind.Absolute, out uri)) return false;
                Process.Start(new ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true });
                return true;
            }
            catch
            {
                return false;
            }
        }

        // --- Pure, unit-testable security, DPI geometry & schema normalization helpers ---

        public static int NormalizeDpi(int dpi)
        {
            if (dpi < 72 || dpi > 480) return 96;
            return dpi;
        }

        public static Size ComputeMinimumWindowSize(Rectangle workingArea, int dpi)
        {
            int safeDpi = NormalizeDpi(dpi);
            double scale = safeDpi / 96.0;
            int areaW = Math.Max(320, workingArea.Width);
            int areaH = Math.Max(240, workingArea.Height);
            int margin = Math.Max(16, (int)Math.Round(24.0 * scale));
            int maxFitW = areaW > margin + 320 ? areaW - margin : areaW;
            int maxFitH = areaH > margin + 240 ? areaH - margin : areaH;

            int desiredMinW = (int)Math.Round(900.0 * scale);
            int desiredMinH = (int)Math.Round(620.0 * scale);
            int minW = Math.Max(1, Math.Min(desiredMinW, maxFitW));
            int minH = Math.Max(1, Math.Min(desiredMinH, maxFitH));
            return new Size(minW, minH);
        }

        public static Rectangle ComputeDefaultWindowBounds(Rectangle workingArea, int dpi)
        {
            int safeDpi = NormalizeDpi(dpi);
            double scale = safeDpi / 96.0;
            int areaW = Math.Max(320, workingArea.Width);
            int areaH = Math.Max(240, workingArea.Height);
            int margin = Math.Max(16, (int)Math.Round(24.0 * scale));
            int maxFitW = areaW > margin + 320 ? areaW - margin : Math.Max(1, areaW - 16);
            int maxFitH = areaH > margin + 240 ? areaH - margin : Math.Max(1, areaH - 16);

            double logicalAreaW = areaW / scale;
            double logicalAreaH = areaH / scale;

            // Smoothly scale default window from 1280x800 DIPs up to 1680x1020 DIPs on 2K/QHD+ displays
            // while remaining centered inside WorkingArea (never fullscreen or overlapping taskbar).
            double desiredLogicalW = Math.Max(1280.0, Math.Min(1680.0, 1280.0 + (logicalAreaW - 1280.0) * 0.35));
            double desiredLogicalH = Math.Max(800.0, Math.Min(1020.0, 800.0 + (logicalAreaH - 800.0) * 0.42));

            Size minSize = ComputeMinimumWindowSize(workingArea, safeDpi);
            int targetW = (int)Math.Round(desiredLogicalW * scale);
            int targetH = (int)Math.Round(desiredLogicalH * scale);

            targetW = Math.Max(minSize.Width, Math.Min(maxFitW, targetW));
            targetH = Math.Max(minSize.Height, Math.Min(maxFitH, targetH));

            int x = workingArea.Left + Math.Max(0, (areaW - targetW) / 2);
            int y = workingArea.Top + Math.Max(0, (areaH - targetH) / 2);
            return new Rectangle(x, y, targetW, targetH);
        }

        public static Rectangle AdaptBoundsForDpiChange(Rectangle currentBounds, Rectangle targetWorkingArea, int oldDpi, int newDpi)
        {
            double oldScale = NormalizeDpi(oldDpi) / 96.0;
            double newScale = NormalizeDpi(newDpi) / 96.0;
            double ratio = newScale / oldScale;

            Size minSize = ComputeMinimumWindowSize(targetWorkingArea, newDpi);
            int maxW = Math.Max(minSize.Width, targetWorkingArea.Width);
            int maxH = Math.Max(minSize.Height, targetWorkingArea.Height);

            int baseW = currentBounds.Width > 0 ? currentBounds.Width : minSize.Width;
            int baseH = currentBounds.Height > 0 ? currentBounds.Height : minSize.Height;
            int newW = Math.Max(minSize.Width, Math.Min(maxW, (int)Math.Round(baseW * ratio)));
            int newH = Math.Max(minSize.Height, Math.Min(maxH, (int)Math.Round(baseH * ratio)));

            int x = currentBounds.X;
            int y = currentBounds.Y;
            if (x < targetWorkingArea.Left || x + newW > targetWorkingArea.Right)
            {
                x = targetWorkingArea.Left + Math.Max(0, (targetWorkingArea.Width - newW) / 2);
            }
            if (y < targetWorkingArea.Top || y + newH > targetWorkingArea.Bottom)
            {
                y = targetWorkingArea.Top + Math.Max(0, (targetWorkingArea.Height - newH) / 2);
            }
            return new Rectangle(x, y, newW, newH);
        }

        public static bool IsAllowedAction(string action)
        {
            return !String.IsNullOrEmpty(action) && AllowedActions.Contains(action);
        }

        public static bool IsValidUuidV4(string value)
        {
            if (String.IsNullOrEmpty(value) || value.Length != 36) return false;
            for (int i = 0; i < 36; i++)
            {
                char c = value[i];
                if (i == 8 || i == 13 || i == 18 || i == 23)
                {
                    if (c != '-') return false;
                    continue;
                }
                if (i == 14)
                {
                    if (c != '4') return false;
                    continue;
                }
                if (i == 19)
                {
                    if (c != '8' && c != '9' && c != 'a' && c != 'b' && c != 'A' && c != 'B') return false;
                    continue;
                }
                bool isHex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
                if (!isHex) return false;
            }
            return true;
        }

        private static bool TryReadOptionalSafeString(
            Dictionary<string, object> payload,
            string key,
            int maxLength,
            out string value,
            out string errorMessage)
        {
            value = null;
            errorMessage = null;
            object raw;
            if (payload == null || !payload.TryGetValue(key, out raw) || raw == null)
                return true;
            var str = raw as string;
            if (str == null)
            {
                errorMessage = "参数 " + key + " 类型无效。";
                return false;
            }
            if (str.Length == 0)
                return true;
            if (str.Length > maxLength || ContainsControlChars(str))
            {
                errorMessage = "参数 " + key + " 格式无效或超出长度限制。";
                return false;
            }
            value = str;
            return true;
        }

        private static bool HasImageSignature(string mime, byte[] bytes)
        {
            if (mime == "image/png")
                return bytes.Length >= 24 && BitConverter.ToString(bytes, 0, 8) == "89-50-4E-47-0D-0A-1A-0A" &&
                    Encoding.ASCII.GetString(bytes, 12, 4) == "IHDR";
            if (mime == "image/jpeg")
                return bytes.Length >= 13 && bytes[0] == 255 && bytes[1] == 216 && bytes[2] == 255;
            if (mime != "image/webp" || bytes.Length < 30 || Encoding.ASCII.GetString(bytes, 0, 4) != "RIFF" ||
                Encoding.ASCII.GetString(bytes, 8, 4) != "WEBP") return false;
            var chunk = Encoding.ASCII.GetString(bytes, 12, 4);
            return chunk == "VP8X" || chunk == "VP8L" || chunk == "VP8 ";
        }

        private static bool TryReadDraftImages(object raw, out List<Dictionary<string,object>> images)
        {
            images = new List<Dictionary<string,object>>();
            var files = raw as IList;
            if (files == null || files.Count == 0 || files.Count > MaxSendImageCount) return false;
            int remaining = MaxSendImageBytes;
            foreach (object file in files)
            {
                var item = file as Dictionary<string, object>;
                if (item == null || item.Count != 2) return false;
                string mime = ReadString(item, "mimeType"), data = ReadString(item, "data");
                if (String.IsNullOrEmpty(data) || data.Length % 4 != 0 || data.Length > (remaining + 2) / 3 * 4)
                    return false;
                byte[] bytes;
                try { bytes = Convert.FromBase64String(data); }
                catch (FormatException) { return false; }
                if (bytes.Length > remaining || !HasImageSignature(mime, bytes) || Convert.ToBase64String(bytes) != data)
                    return false;
                remaining -= bytes.Length;
                images.Add(new Dictionary<string,object> { { "mimeType", mime }, { "data", data } });
            }
            return true;
        }

        public static bool TryValidateSendPayload(
            Dictionary<string, object> payload,
            out Dictionary<string, object> cleanBody,
            out string errorCode,
            out string errorMessage)
        {
            cleanBody = null;
            errorCode = "invalid_request";
            errorMessage = null;

            if (payload == null)
            {
                errorMessage = "发送请求缺少有效载荷。";
                return false;
            }

            string agent = ReadString(payload, "agent");
            if (String.IsNullOrEmpty(agent) || !AllowedAgents.Contains(agent))
            {
                errorMessage = "无效的助手类型，仅支持 codex、antigravity 或 claude。";
                return false;
            }

            string taskId = ReadString(payload, "id");
            if (String.IsNullOrWhiteSpace(taskId) || taskId.Length > MaxIdentifierLength || ContainsControlChars(taskId))
            {
                errorMessage = "无效的会话 ID。";
                return false;
            }

            string opId = ReadString(payload, "opId");
            if (!IsValidUuidV4(opId))
            {
                errorMessage = "缺少或无效的操作标识（opId 须为 UUID v4）。";
                return false;
            }

            string rawText = ReadString(payload, "text");
            if (rawText == null || rawText.IndexOf('\0') >= 0 || rawText.Length > MaxSendTextLength)
            {
                errorMessage = "消息内容无效、包含非法空字符或超出长度限制（最多 16000 字符）。";
                return false;
            }
            string trimmedText = rawText.Trim();
            object rawImages;
            List<Dictionary<string, object>> images = null;
            if (payload.TryGetValue("images", out rawImages) && !TryReadDraftImages(rawImages, out images))
            {
                errorCode = "invalid_image";
                errorMessage = "请使用 PNG、JPEG 或 WebP 图片，每条最多 8 张，处理后合计不超过 640 KiB。";
                return false;
            }
            if (trimmedText.Length == 0 && images == null)
            {
                errorMessage = "消息内容不能为空。";
                return false;
            }

            string scope;
            if (!TryReadOptionalSafeString(payload, "scope", MaxIdentifierLength, out scope, out errorMessage))
                return false;

            string mode;
            if (!TryReadOptionalSafeString(payload, "mode", 32, out mode, out errorMessage))
                return false;
            if (!String.IsNullOrEmpty(mode) && !AllowedSendModes.Contains(mode))
            {
                errorMessage = "不支持的发送模式：" + mode + "。";
                return false;
            }

            string expectedTurnId;
            if (!TryReadOptionalSafeString(payload, "expectedTurnId", MaxIdentifierLength, out expectedTurnId, out errorMessage))
                return false;

            string expectedRevision;
            if (!TryReadOptionalSafeString(payload, "expectedRevision", MaxIdentifierLength, out expectedRevision, out errorMessage))
                return false;

            string cliTurn;
            if (!TryReadOptionalSafeString(payload, "cliTurn", MaxIdentifierLength, out cliTurn, out errorMessage))
                return false;

            string desktopBinding;
            if (!TryReadOptionalSafeString(payload, "desktopBinding", MaxIdentifierLength, out desktopBinding, out errorMessage))
                return false;

            string desktopTurn;
            if (!TryReadOptionalSafeString(payload, "desktopTurn", MaxIdentifierLength, out desktopTurn, out errorMessage))
                return false;

            cleanBody = new Dictionary<string, object>
            {
                { "agent", agent },
                { "id", taskId },
                { "opId", opId },
                { "text", trimmedText }
            };
            if (images != null) cleanBody["images"] = images;
            if (!String.IsNullOrEmpty(scope)) cleanBody["scope"] = scope;
            if (!String.IsNullOrEmpty(mode)) cleanBody["mode"] = mode;
            if (!String.IsNullOrEmpty(expectedTurnId)) cleanBody["expectedTurnId"] = expectedTurnId;
            if (!String.IsNullOrEmpty(expectedRevision)) cleanBody["expectedRevision"] = expectedRevision;
            if (!String.IsNullOrEmpty(cliTurn)) cleanBody["cliTurn"] = cliTurn;
            if (!String.IsNullOrEmpty(desktopBinding)) cleanBody["desktopBinding"] = desktopBinding;
            if (!String.IsNullOrEmpty(desktopTurn)) cleanBody["desktopTurn"] = desktopTurn;

            errorCode = null;
            return true;
        }

        public static bool TryValidateStopPayload(
            Dictionary<string, object> payload,
            out Dictionary<string, object> cleanBody,
            out string errorCode,
            out string errorMessage)
        {
            cleanBody = null;
            errorCode = "invalid_request";
            errorMessage = null;

            if (payload == null)
            {
                errorMessage = "停止请求缺少有效载荷。";
                return false;
            }
            if (payload.ContainsKey("images"))
            {
                errorMessage = "停止操作不接收图片。";
                return false;
            }

            string agent = ReadString(payload, "agent");
            if (String.IsNullOrEmpty(agent) || !AllowedAgents.Contains(agent))
            {
                errorMessage = "无效的助手类型，仅支持 codex、antigravity 或 claude。";
                return false;
            }

            string taskId = ReadString(payload, "id");
            if (String.IsNullOrWhiteSpace(taskId) || taskId.Length > MaxIdentifierLength || ContainsControlChars(taskId))
            {
                errorMessage = "无效的会话 ID。";
                return false;
            }

            string opId = ReadString(payload, "opId");
            if (!IsValidUuidV4(opId))
            {
                errorMessage = "缺少或无效的操作标识（opId 须为 UUID v4）。";
                return false;
            }

            string scope;
            if (!TryReadOptionalSafeString(payload, "scope", MaxIdentifierLength, out scope, out errorMessage))
                return false;

            string expectedTurnId;
            if (!TryReadOptionalSafeString(payload, "expectedTurnId", MaxIdentifierLength, out expectedTurnId, out errorMessage))
                return false;

            string expectedRevision;
            if (!TryReadOptionalSafeString(payload, "expectedRevision", MaxIdentifierLength, out expectedRevision, out errorMessage))
                return false;

            string cliTurn;
            if (!TryReadOptionalSafeString(payload, "cliTurn", MaxIdentifierLength, out cliTurn, out errorMessage))
                return false;

            string desktopBinding;
            if (!TryReadOptionalSafeString(payload, "desktopBinding", MaxIdentifierLength, out desktopBinding, out errorMessage))
                return false;

            string desktopTurn;
            if (!TryReadOptionalSafeString(payload, "desktopTurn", MaxIdentifierLength, out desktopTurn, out errorMessage))
                return false;

            cleanBody = new Dictionary<string, object>
            {
                { "agent", agent },
                { "id", taskId },
                { "opId", opId }
            };
            if (!String.IsNullOrEmpty(scope)) cleanBody["scope"] = scope;
            if (!String.IsNullOrEmpty(expectedTurnId)) cleanBody["expectedTurnId"] = expectedTurnId;
            if (!String.IsNullOrEmpty(expectedRevision)) cleanBody["expectedRevision"] = expectedRevision;
            if (!String.IsNullOrEmpty(cliTurn)) cleanBody["cliTurn"] = cliTurn;
            if (!String.IsNullOrEmpty(desktopBinding)) cleanBody["desktopBinding"] = desktopBinding;
            if (!String.IsNullOrEmpty(desktopTurn)) cleanBody["desktopTurn"] = desktopTurn;

            errorCode = null;
            return true;
        }

        public static string ResolveStartUrl(string clientDirectory, bool useLegacyUi)
        {
            if (String.IsNullOrWhiteSpace(clientDirectory)) return null;
            string flutterIndex = Path.Combine(clientDirectory, "desktop-ui", "index.html");
            string legacyHtml = Path.Combine(clientDirectory, "workbench.html");
            if (!useLegacyUi && File.Exists(flutterIndex))
                return PrimaryDesktopUiUrl;
            if (File.Exists(legacyHtml))
                return WorkbenchStartUrl;
            if (useLegacyUi && File.Exists(flutterIndex))
                return PrimaryDesktopUiUrl;
            return null;
        }

        public static string ResolveUiEngine(string startUrl)
        {
            if (String.Equals(startUrl, PrimaryDesktopUiUrl, StringComparison.OrdinalIgnoreCase))
                return "flutter-dsh";
            if (String.Equals(startUrl, WorkbenchStartUrl, StringComparison.OrdinalIgnoreCase))
                return "react-fallback";
            return "none";
        }

        public static bool IsAllowedSubresourceUri(string rawUri)
        {
            if (String.IsNullOrWhiteSpace(rawUri) || ContainsControlChars(rawUri)) return false;
            if (rawUri.StartsWith("data:", StringComparison.OrdinalIgnoreCase)) return true;
            if (rawUri.StartsWith("blob:https://" + VirtualHostName + "/", StringComparison.OrdinalIgnoreCase))
            {
                return rawUri.IndexOf("..", StringComparison.Ordinal) < 0 &&
                    rawUri.IndexOf('\\') < 0;
            }
            if (rawUri.IndexOf("..", StringComparison.Ordinal) >= 0 ||
                rawUri.IndexOf("%2e", StringComparison.OrdinalIgnoreCase) >= 0 ||
                rawUri.IndexOf('\\') >= 0)
                return false;
            Uri uri;
            if (!Uri.TryCreate(rawUri, UriKind.Absolute, out uri)) return false;
            return String.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                String.Equals(uri.Host, VirtualHostName, StringComparison.OrdinalIgnoreCase) &&
                uri.Port == 443 &&
                String.IsNullOrEmpty(uri.UserInfo) &&
                (uri.AbsolutePath ?? "").StartsWith("/", StringComparison.Ordinal);
        }

        public static bool IsAllowedLocalWorkbenchUri(string rawUri)
        {
            if (String.IsNullOrWhiteSpace(rawUri) || ContainsControlChars(rawUri)) return false;
            if (rawUri.IndexOf("..", StringComparison.Ordinal) >= 0 ||
                rawUri.IndexOf("%2e", StringComparison.OrdinalIgnoreCase) >= 0 ||
                rawUri.IndexOf('\\') >= 0)
                return false;
            Uri uri;
            if (!Uri.TryCreate(rawUri, UriKind.Absolute, out uri)) return false;
            if (!String.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return false;
            if (!String.Equals(uri.Host, VirtualHostName, StringComparison.OrdinalIgnoreCase)) return false;
            if (uri.Port != 443) return false;
            if (!String.IsNullOrEmpty(uri.UserInfo)) return false;
            if (!String.IsNullOrEmpty(uri.Query)) return false;
            string path = uri.AbsolutePath ?? "";
            if (path.Contains("..")) return false;
            return String.Equals(path, "/desktop-ui/index.html", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(path, "/desktop-ui/", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(path, "/workbench.html", StringComparison.OrdinalIgnoreCase);
        }

        public static bool IsTrustedWebMessageSource(string rawSource)
        {
            if (String.IsNullOrWhiteSpace(rawSource) || ContainsControlChars(rawSource)) return false;
            Uri uri;
            if (!Uri.TryCreate(rawSource, UriKind.Absolute, out uri)) return false;
            return String.Equals(uri.Scheme, "https", StringComparison.OrdinalIgnoreCase) &&
                String.Equals(uri.Host, VirtualHostName, StringComparison.OrdinalIgnoreCase) &&
                uri.Port == 443 &&
                String.IsNullOrEmpty(uri.UserInfo) &&
                (uri.AbsolutePath ?? "").StartsWith("/", StringComparison.Ordinal);
        }

        public static bool IsAllowedExternalUrl(string rawUrl, int allowedGatewayPort, bool isPreviewMode)
        {
            if (String.IsNullOrWhiteSpace(rawUrl) || rawUrl.Length > 2048 || ContainsControlChars(rawUrl))
                return false;
            var trimmed = rawUrl.Trim();
            if (trimmed.IndexOfAny(new[] { '"', '\'', ' ', '\t', '\\' }) >= 0) return false;

            Uri uri;
            if (!Uri.TryCreate(trimmed, UriKind.Absolute, out uri)) return false;
            if (!String.IsNullOrEmpty(uri.UserInfo)) return false;

            if (String.Equals(uri.Scheme, Uri.UriSchemeHttps, StringComparison.OrdinalIgnoreCase))
            {
                if (String.IsNullOrWhiteSpace(uri.Host)) return false;
                if (String.Equals(uri.Host, VirtualHostName, StringComparison.OrdinalIgnoreCase)) return false;
                return uri.HostNameType == UriHostNameType.Dns ||
                    uri.HostNameType == UriHostNameType.IPv4 ||
                    uri.HostNameType == UriHostNameType.IPv6;
            }

            if (!isPreviewMode && allowedGatewayPort > 0 &&
                String.Equals(uri.Scheme, Uri.UriSchemeHttp, StringComparison.OrdinalIgnoreCase) &&
                String.Equals(uri.Host, "127.0.0.1", StringComparison.Ordinal) &&
                uri.Port == allowedGatewayPort &&
                String.IsNullOrEmpty(uri.Query))
            {
                string path = uri.AbsolutePath ?? "";
                return String.Equals(path, "/deskduo", StringComparison.Ordinal) ||
                    String.Equals(path, "/deskduo/", StringComparison.Ordinal);
            }

            return false;
        }

        public static string BuildCompactProviderStatusJson(Dictionary<string, object> snapshot)
        {
            if (snapshot == null) return OfflineProvidersJson;
            object providersObj;
            if (!snapshot.TryGetValue("providers", out providersObj) || providersObj == null)
                return OfflineProvidersJson;

            var compactList = new List<object>();
            var allowedKeys = new[]
            {
                "agent", "status", "statusLabel", "totalLoaded", "runningCount",
                "backgroundCount", "needsMeCount", "partial", "error", "runtimeLabel",
                "capabilities", "sessionsReadable"
            };

            var arr = providersObj as IList;
            if (arr != null)
            {
                foreach (var item in arr)
                {
                    var map = item as Dictionary<string, object>;
                    if (map == null) continue;
                    var projected = new Dictionary<string, object>();
                    for (int i = 0; i < allowedKeys.Length; i++)
                    {
                        object val;
                        if (map.TryGetValue(allowedKeys[i], out val))
                            projected[allowedKeys[i]] = val;
                    }
                    if (projected.Count > 0) compactList.Add(projected);
                }
            }
            else if (providersObj is Dictionary<string, object>)
            {
                foreach (var kv in (Dictionary<string, object>)providersObj)
                {
                    var map = kv.Value as Dictionary<string, object>;
                    if (map == null) continue;
                    var projected = new Dictionary<string, object>();
                    projected["agent"] = kv.Key;
                    for (int i = 0; i < allowedKeys.Length; i++)
                    {
                        object val;
                        if (map.TryGetValue(allowedKeys[i], out val))
                            projected[allowedKeys[i]] = val;
                    }
                    compactList.Add(projected);
                }
            }

            if (compactList.Count == 0) return OfflineProvidersJson;
            var compactDoc = new Dictionary<string, object>
            {
                { "ok", true },
                { "providers", compactList.ToArray() }
            };
            return new JavaScriptSerializer { MaxJsonLength = 65536 }.Serialize(compactDoc);
        }

        public static Dictionary<string, object> NormalizeSaveBindingRequest(Dictionary<string, object> payload)
        {
            var copy = payload != null
                ? new Dictionary<string, object>(payload)
                : new Dictionary<string, object>();
            if (!copy.ContainsKey("executablePath") && !copy.ContainsKey("path"))
            {
                string wslExe = ReadString(copy, "wslExecutable");
                if (wslExe != null) copy["executablePath"] = wslExe;
            }
            return copy;
        }

        public static Dictionary<string, object> AdaptDiscoveryForUi(Dictionary<string, object> raw)
        {
            if (raw == null) return null;
            var result = new Dictionary<string, object>(raw);

            var apps = ReadMap(raw, "apps");
            if (apps != null)
            {
                var adaptedApps = new Dictionary<string, object>();
                foreach (var kv in apps)
                {
                    var rec = kv.Value as Dictionary<string, object>;
                    adaptedApps[kv.Key] = rec != null ? AdaptAppBindingRecord(rec) : kv.Value;
                }
                result["apps"] = adaptedApps;
            }

            var claudeEnv = ReadMap(raw, "claudeEnv");
            if (claudeEnv != null)
            {
                var adaptedEnv = new Dictionary<string, object>(claudeEnv);
                adaptedEnv["nativeProjects"] = FlattenProjectListToStrings(claudeEnv, "nativeProjects");
                adaptedEnv["wslProjects"] = FlattenProjectListToStrings(claudeEnv, "wslProjects");
                result["claudeEnv"] = adaptedEnv;

                var claudeApp = apps != null ? ReadMap(apps, "claude") : null;
                var desktopRec = new Dictionary<string, object>();
                if (claudeApp != null)
                {
                    foreach (var kv in AdaptAppBindingRecord(claudeApp))
                        desktopRec[kv.Key] = kv.Value;
                }
                desktopRec["app"] = "claudeDesktop";
                desktopRec["label"] = "Claude Desktop";
                string desktopMode = ReadString(claudeEnv, "desktopBindingMode");
                string desktopStatus = ReadString(claudeEnv, "desktopBindingStatus");
                string desktopPath = ReadString(claudeEnv, "desktopSelectedPath");
                string desktopInvalid = ReadString(claudeEnv, "desktopBindingInvalidReason");
                if (!String.IsNullOrEmpty(desktopMode)) desktopRec["mode"] = desktopMode;
                if (!String.IsNullOrEmpty(desktopStatus)) desktopRec["bindingStatus"] = desktopStatus;
                desktopRec["bindingSaved"] = String.Equals(desktopMode, "manual", StringComparison.Ordinal);
                desktopRec["bindingInvalidReason"] = desktopInvalid;
                desktopRec["selectedPath"] = desktopPath ?? "";
                desktopRec["boundPath"] = desktopMode == "manual" ? desktopPath : null;
                desktopRec["resolvedPath"] = String.IsNullOrEmpty(desktopPath) ? null : desktopPath;
                if (claudeEnv.ContainsKey("desktopCandidates"))
                    desktopRec["candidates"] = claudeEnv["desktopCandidates"];
                result["claudeDesktop"] = desktopRec;
            }

            return result;
        }

        private static Dictionary<string, object> AdaptAppBindingRecord(Dictionary<string, object> rec)
        {
            var copy = new Dictionary<string, object>(rec);
            string mode = ReadString(rec, "mode") ?? "auto";
            string selectedPath = ReadString(rec, "selectedPath");
            string selectedFamily = ReadString(rec, "selectedPackageFamilyName");
            string selectedAumid = ReadString(rec, "selectedAumid");

            if (!copy.ContainsKey("boundPath"))
                copy["boundPath"] = (mode == "manual" && !String.IsNullOrEmpty(selectedPath)) ? selectedPath : null;
            if (!copy.ContainsKey("resolvedPath"))
                copy["resolvedPath"] = !String.IsNullOrEmpty(selectedPath) ? selectedPath : null;
            if (!copy.ContainsKey("packageFamilyName"))
                copy["packageFamilyName"] = !String.IsNullOrEmpty(selectedFamily) ? selectedFamily : null;
            if (!copy.ContainsKey("aumid"))
                copy["aumid"] = !String.IsNullOrEmpty(selectedAumid) ? selectedAumid : null;
            return copy;
        }

        private static string[] FlattenProjectListToStrings(Dictionary<string, object> map, string key)
        {
            object raw;
            if (map == null || !map.TryGetValue(key, out raw) || !(raw is IList))
                return new string[0];

            var list = new List<string>();
            foreach (var item in (IList)raw)
            {
                if (item is string)
                {
                    var text = (string)item;
                    if (!String.IsNullOrWhiteSpace(text)) list.Add(text);
                }
                else if (item is Dictionary<string, object>)
                {
                    var obj = (Dictionary<string, object>)item;
                    string cwd = ReadString(obj, "cwd");
                    string name = ReadString(obj, "name");
                    if (!String.IsNullOrWhiteSpace(cwd)) list.Add(cwd);
                    else if (!String.IsNullOrWhiteSpace(name)) list.Add(name);
                }
            }
            return list.ToArray();
        }

        public static Dictionary<string, object> NormalizeSnapshotForUi(Dictionary<string, object> raw)
        {
            if (raw == null) return null;
            var result = new Dictionary<string, object>(raw);

            var gw = ReadMap(raw, "gateway");
            if (gw != null)
            {
                var gwCopy = new Dictionary<string, object>(gw);
                object connObj;
                if (gwCopy.TryGetValue("connections", out connObj) && connObj is Dictionary<string, object>)
                {
                    var connMap = (Dictionary<string, object>)connObj;
                    int total = ReadInt(connMap, "total", ReadInt(connMap, "mobile", 0));
                    gwCopy["connections"] = total;
                    gwCopy["connectionsDetail"] = connMap;
                }
                result["gateway"] = gwCopy;
            }

            object devicesObj;
            if (raw.TryGetValue("devices", out devicesObj) && devicesObj is IList)
            {
                var normalizedDevices = new List<object>();
                foreach (var item in (IList)devicesObj)
                {
                    var dev = item as Dictionary<string, object>;
                    if (dev == null) continue;
                    var devCopy = new Dictionary<string, object>(dev);
                    object lastSeenObj;
                    if (devCopy.TryGetValue("lastSeenAt", out lastSeenObj) && lastSeenObj != null && !(lastSeenObj is string))
                    {
                        long ms;
                        if (TryConvertInt64(lastSeenObj, out ms) && ms > 0)
                        {
                            devCopy["lastSeenAt"] = DateTimeOffset.FromUnixTimeMilliseconds(ms).UtcDateTime.ToString("o", CultureInfo.InvariantCulture);
                        }
                    }
                    normalizedDevices.Add(devCopy);
                }
                result["devices"] = normalizedDevices.ToArray();
            }

            return result;
        }

        private static string ReadBoundedText(StreamReader reader, int maxChars)
        {
            var sb = new StringBuilder();
            var buf = new char[4096];
            int remaining = maxChars;
            while (remaining > 0)
            {
                int read = reader.Read(buf, 0, Math.Min(buf.Length, remaining));
                if (read <= 0) break;
                sb.Append(buf, 0, read);
                remaining -= read;
            }
            return sb.ToString();
        }

        private static bool ContainsControlChars(string value)
        {
            if (String.IsNullOrEmpty(value)) return false;
            for (int i = 0; i < value.Length; i++)
            {
                if (Char.IsControl(value[i])) return true;
            }
            return false;
        }

        private static Dictionary<string, object> ReadMap(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? value as Dictionary<string, object> : null;
        }

        private static string ReadString(Dictionary<string, object> map, string key)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) ? value as string : null;
        }

        private static bool ReadBool(Dictionary<string, object> map, string key, bool fallback)
        {
            object value;
            return map != null && map.TryGetValue(key, out value) && value is bool ? (bool)value : fallback;
        }

        private static int ReadInt(Dictionary<string, object> map, string key, int fallback)
        {
            object value;
            if (map == null || !map.TryGetValue(key, out value) || value == null || value is bool) return fallback;
            try { return Convert.ToInt32(value, CultureInfo.InvariantCulture); }
            catch { return fallback; }
        }

        private static bool TryConvertInt64(object value, out long result)
        {
            result = 0;
            if (value == null || value is bool) return false;
            try
            {
                result = Convert.ToInt64(value, CultureInfo.InvariantCulture);
                return true;
            }
            catch { return false; }
        }
    }
}
