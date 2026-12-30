using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Security.Cryptography;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static partial class Program
{
    private static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

    [DllImport("user32.dll")]
    private static extern bool SetProcessDPIAware();

    [DllImport("user32.dll")]
    private static extern bool SetProcessDpiAwarenessContext(IntPtr dpiContext);

    private static void EnableDpiAwareness()
    {
        try
        {
            // DPI_AWARENESS_CONTEXT_PER_MONITOR_AWARE_V2 = -4
            if (SetProcessDpiAwarenessContext(new IntPtr(-4))) return;
        }
        catch (EntryPointNotFoundException) { }
        catch (DllNotFoundException) { }
        try { SetProcessDPIAware(); }
        catch (EntryPointNotFoundException) { }
        catch (DllNotFoundException) { }
    }

    static partial void TryRunWorkbenchPreview(string[] args, ref bool handled, ref int exitCode);

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--check") return TrayManager.BundlePresent(Root) ? 0 : 2;
        EnableDpiAwareness();

        bool previewHandled = false;
        int previewExit = 0;
        TryRunWorkbenchPreview(args, ref previewHandled, ref previewExit);
        if (previewHandled) return previewExit;

        if (TrayManager.InPackagedProcess())
        {
            MessageBox.Show("当前进程继承了 MSIX 应用身份，设置写入可能被虚拟化。请从 Windows 开始菜单或资源管理器打开 AgentRelay。", "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Warning);
            return 2;
        }
        bool loginStart = false;
        bool legacyUi = false;
        for (int i = 0; i < args.Length; i++)
        {
            if (String.Equals(args[i], "--login-start", StringComparison.OrdinalIgnoreCase)) loginStart = true;
            else if (String.Equals(args[i], "--legacy-ui", StringComparison.OrdinalIgnoreCase)) legacyUi = true;
        }
        var userSid = System.Security.Principal.WindowsIdentity.GetCurrent().User.Value;
        var wakeEventName = TrayManager.WorkbenchWakeEventName(userSid);
        bool first;
        using (var instance = new Mutex(true, @"Global\AgentRelay.WindowsTray." + userSid, out first))
        {
            if (!first)
            {
                if (!loginStart)
                {
                    if (!TrayManager.SignalWorkbenchWake(wakeEventName) && TrayManager.Probe().IsGateway)
                        TrayManager.OpenManager();
                }
                return 0;
            }
            if (!TrayManager.BundlePresent(Root))
            {
                MessageBox.Show("AgentRelay 缺少本机运行文件。请从安装包重新安装。", "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 2;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var wakeEvent = new EventWaitHandle(false, EventResetMode.AutoReset, wakeEventName))
            using (var tray = new TrayManager(Root, loginStart, wakeEvent, legacyUi))
            {
                Application.Run(tray);
            }
        }
        return 0;
    }
}

internal sealed partial class TrayManager : ApplicationContext
{
    private const int GatewayPort = 4545;
    private const string Origin = "http://127.0.0.1:4545";
    private readonly string root;
    private readonly bool useLegacyUi;
    private readonly NotifyIcon icon;
    private readonly Icon brandIcon;
    private readonly System.Windows.Forms.Timer timer;
    private readonly Control dispatcher;
    private readonly ToolStripMenuItem openWorkbench;
    private readonly Font openWorkbenchBoldFont;
    private readonly ToolStripMenuItem status;
    private readonly ToolStripMenuItem codexStatus;
    private readonly ToolStripMenuItem antigravityStatus;
    private readonly ToolStripMenuItem claudeStatus;
    private readonly ToolStripMenuItem tailscale;
    private readonly ToolStripMenuItem localNetwork;
    private readonly ToolStripMenuItem open;
    private readonly ToolStripMenuItem openLogs;
    private readonly ToolStripMenuItem start;
    private readonly ToolStripMenuItem stop;
    private readonly ToolStripMenuItem exit;
    private RegisteredWaitHandle wakeRegistration;
    private GatewayStatus lastGatewayStatus;
    private Process owned;
    private IntPtr gatewayJob;
    private static readonly object TrayLogLock = new object();
    private static readonly object TailscaleCacheLock = new object();
    private static DateTime tailscaleCacheUntil;
    private static string tailscaleCached = "Tailscale 尚未检查";
    private bool busy;
    private bool polling;
    private bool firstProbe = true;
    private bool shuttingDown;
    private bool confirmingStop;
    private int gatewayGeneration;
    private readonly DateTime trayStartedUtc = DateTime.UtcNow;
    private readonly GatewayRecovery recovery = new GatewayRecovery();

    // Driven only by the tray UI thread. A failed health probe is not evidence
    // that our process died. Only our own child exit / failed launch can arm it.
    internal sealed class GatewayRecovery
    {
        private static readonly int[] BackoffSeconds = { 4, 12, 30, 60 };
        private int attempts;
        private DateTime? healthySince;
        private DateTime? retryAt;
        private bool enabled;
        public bool Pending { get { return retryAt.HasValue; } }
        public bool Exhausted { get { return enabled && attempts >= BackoffSeconds.Length && !Pending && failed; } }
        private bool failed;

        public void StartRequested()
        {
            StopRequested();
            enabled = true;
        }

        public void StopRequested()
        {
            enabled = failed = false;
            attempts = 0;
            healthySince = retryAt = null;
        }

        public void ObserveHealth(bool healthy, DateTime now)
        {
            if (!enabled || !healthy) { healthySince = null; return; }
            if (!healthySince.HasValue) healthySince = now;
            if ((now - healthySince.Value).TotalMinutes >= 2) attempts = 0;
        }

        public void Failed(DateTime now, bool maintenance)
        {
            if (maintenance) { StopRequested(); return; }
            if (!enabled || Pending) return;
            failed = true;
            healthySince = null;
            if (attempts < BackoffSeconds.Length) retryAt = now.AddSeconds(BackoffSeconds[attempts]);
        }

        public bool TakeRetry(DateTime now, bool portOccupied, bool maintenance)
        {
            if (maintenance || portOccupied) { StopRequested(); return false; }
            if (!enabled || !Pending || now < retryAt.Value) return false;
            retryAt = null;
            failed = false;
            attempts++;
            return true;
        }

        public string Status(DateTime now)
        {
            if (Exhausted) return "网关连续启动失败，已暂停自动恢复，请检查日志后手动启动";
            if (!Pending) return null;
            int seconds = Math.Max(0, (int)Math.Ceiling((retryAt.Value - now).TotalSeconds));
            return String.Format("网关异常退出，约 {0} 秒后重试（{1}/{2}）", seconds, attempts + 1, BackoffSeconds.Length);
        }
    }

    internal static bool UpgradeInProgress(string directory, int pid, DateTime startedUtc, DateTime now)
    {
        // A newly installed tray starts while the old updater is still waiting
        // for readiness. Its predecessor's notice must not block the new tray.
        try
        {
            foreach (var name in new[] { "gateway-restart-notice.json", ".agentrelay-stop-" + pid + ".json" })
            {
                var stamp = File.GetLastWriteTimeUtc(Path.Combine(directory, name));
                if (stamp >= startedUtc && stamp <= now.AddSeconds(5) && (now - stamp).TotalMinutes < 5) return true;
            }
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        return false;
    }

    static partial void CheckWorkbenchBundle(string folder, ref bool present);
    partial void InitializeWorkbenchHost(ContextMenuStrip menu, bool loginStart);
    partial void OpenWorkbenchWindowHook(bool devices, ref bool handled);
    partial void NotifyWorkbenchGatewayStatus(GatewayStatus gateway);
    partial void DisposeWorkbenchHost();

    internal string InstallRoot { get { return root; } }
    internal bool UseLegacyUi { get { return useLegacyUi; } }
    internal Icon BrandIcon { get { return brandIcon; } }
    internal bool HasOwnedGateway { get { return owned != null && !owned.HasExited; } }
    internal GatewayStatus LastGatewayStatus { get { return lastGatewayStatus; } }

    internal static string WorkbenchWakeEventName(string userSid)
    {
        using (var sha = SHA256.Create())
        {
            var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(userSid ?? ""));
            var sb = new StringBuilder(16);
            for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2"));
            return @"Local\AgentRelay.WorkbenchWake." + sb.ToString();
        }
    }

    internal static bool SignalWorkbenchWake(string eventName)
    {
        try
        {
            using (var existing = EventWaitHandle.OpenExisting(eventName))
            {
                existing.Set();
                return true;
            }
        }
        catch (WaitHandleCannotBeOpenedException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        catch (IOException) { return false; }
    }

    internal TrayManager(string root, bool loginStart) : this(root, loginStart, null, false) { }

    internal TrayManager(string root, bool loginStart, EventWaitHandle wakeEvent) : this(root, loginStart, wakeEvent, false) { }

    internal TrayManager(string root, bool loginStart, EventWaitHandle wakeEvent, bool legacyUi)
    {
        this.root = root;
        this.useLegacyUi = legacyUi;
        dispatcher = new Control();
        var handle = dispatcher.Handle;

        openWorkbench = new ToolStripMenuItem("打开 AgentRelay 工作台", null, (sender, args) => OpenWorkbenchWindow());
        openWorkbenchBoldFont = new Font(openWorkbench.Font, FontStyle.Bold);
        openWorkbench.Font = openWorkbenchBoldFont;

        status = new ToolStripMenuItem("正在检查网关") { Enabled = false };
        codexStatus = new ToolStripMenuItem("○ Codex：正在检查") { Enabled = false };
        antigravityStatus = new ToolStripMenuItem("○ Antigravity：正在检查") { Enabled = false };
        claudeStatus = new ToolStripMenuItem("○ Claude CLI：正在检查") { Enabled = false };
        localNetwork = new ToolStripMenuItem("正在检查局域网 HTTPS") { Enabled = false };
        tailscale = new ToolStripMenuItem("正在检查 Tailscale") { Enabled = false };
        open = new ToolStripMenuItem("网页版管理（需登录）", null, (sender, args) => OpenManager()) { Enabled = false };
        openLogs = new ToolStripMenuItem("打开本机日志目录", null, (sender, args) => OpenLogsDirectory());
        start = new ToolStripMenuItem("启动 AgentRelay 网关", null, (sender, args) => BeginStart()) { Enabled = false };
        stop = new ToolStripMenuItem("停止由托盘启动的网关", null, (sender, args) => ConfirmTrayStop(false)) { Enabled = false };
        exit = new ToolStripMenuItem("退出托盘", null, (sender, args) => ConfirmTrayStop(true));

        var menu = new ContextMenuStrip();
        menu.Items.AddRange(new ToolStripItem[]
        {
            openWorkbench,
            new ToolStripSeparator(),
            status,
            codexStatus,
            antigravityStatus,
            claudeStatus,
            localNetwork,
            tailscale,
            new ToolStripSeparator(),
            new ToolStripMenuItem("配对与设备管理", null, (sender, args) => OpenWorkbenchWindow(true)),
            open,
            new ToolStripMenuItem("手机网页预览…", null, (sender, args) => EditPhoneWebPreviews()),
            openLogs,
            new ToolStripSeparator(),
            start,
            stop,
            new ToolStripSeparator(),
            exit
        });
        menu.Opening += (sender, args) => Refresh();
        AddAntigravityControl(menu);
        AddClaudeControl(menu);
        brandIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        var initialVer = CurrentInstalledVersion();
        var initialTip = ClampTrayTooltip(initialVer.Length > 0 ? "AgentRelay v" + initialVer : "AgentRelay");
        icon = new NotifyIcon { Icon = brandIcon ?? SystemIcons.Application, Text = initialTip, Visible = true, ContextMenuStrip = menu };
        icon.DoubleClick += (sender, args) => OpenWorkbenchWindow();
        AddAutoUpdateControl(menu);
        AddCodexRecoveryControl(menu, loginStart);
        if (wakeEvent != null)
        {
            wakeRegistration = ThreadPool.RegisterWaitForSingleObject(wakeEvent, (state, timedOut) =>
            {
                if (!timedOut) OnUi(() => OpenWorkbenchWindow());
            }, null, -1, false);
        }
        InitializeWorkbenchHost(menu, loginStart);
        timer = new System.Windows.Forms.Timer { Interval = 4000 };
        timer.Tick += (sender, args) => Refresh();
        timer.Start();
        Refresh();
    }

    internal void OpenWorkbenchWindow(bool devices = false)
    {
        bool handled = false;
        OpenWorkbenchWindowHook(devices, ref handled);
        if (!handled && open.Enabled) OpenManager();
    }

    internal void RequestGatewayStart() { OnUi(() => BeginStart()); }
    internal void RequestGatewayStop() { OnUi(() => BeginStop(false)); }
    internal void RequestOpenLogsDirectory() { OnUi(() => OpenLogsDirectory()); }
    internal void RequestOpenPhoneWebPreviews() { OnUi(() => EditPhoneWebPreviews()); }
    internal void RequestOpenClaudeDialog() { OnUi(() => ConfigureClaude()); }
    internal void RequestRefresh() { OnUi(() => Refresh()); }
    internal void LogDiagnostic(string message) { WriteTrayDiagnostic(message); }

    internal static bool BundlePresent(string folder)
    {
        bool present = File.Exists(Path.Combine(folder, "runtime", "node.exe")) &&
            File.Exists(Path.Combine(folder, "gateway", "dist-server", "server", "index.js")) &&
            File.Exists(Path.Combine(folder, "managed-gateway.mjs"));
        if (present) CheckWorkbenchBundle(folder, ref present);
        return present;
    }

    private void EditPhoneWebPreviews()
    {
        try
        {
            string file = Path.Combine(ResolveGatewayDataDirectory(root), "phone-web-previews.txt");
            using (var dialog = new Form { Text = "手机网页预览", StartPosition = FormStartPosition.CenterScreen,
                AutoScaleMode = AutoScaleMode.Font, ClientSize = new Size(540, 350), MinimumSize = new Size(510, 360),
                Font = SystemFonts.MessageBoxFont, MinimizeBox = false, MaximizeBox = false })
            {
                var hint = new Label { Left = 16, Top = 14, Width = 508, Height = 90,
                    Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right,
                    Text = "允许所有已配对手机读取以下电脑网页。仅添加可信的只读服务，勿添加调试或管理端口。\r\n每行一个地址，例如 http://127.0.0.1:8080 允许整个站点。带路径只允许该路径，页面资源和接口也需列出。请去掉问号和井号后的内容。清空并保存可关闭。" };
                var rules = new TextBox { Left = 16, Top = 110, Width = 508, Height = 178, Multiline = true,
                    Anchor = AnchorStyles.Top | AnchorStyles.Left | AnchorStyles.Right | AnchorStyles.Bottom,
                    ScrollBars = ScrollBars.Both, WordWrap = false, MaxLength = 12000, AcceptsReturn = true,
                    Lines = File.Exists(file) ? File.ReadAllLines(file) : new string[0] };
                var save = new Button { Text = "保存", Left = 340, Top = 303, Width = 88, Height = 32,
                    Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
                var cancel = new Button { Text = "取消", Left = 436, Top = 303, Width = 88, Height = 32,
                    DialogResult = DialogResult.Cancel, Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
                save.Click += (sender, args) => {
                    var lines = new List<string>();
                    foreach (var raw in rules.Lines)
                    {
                        string value = raw.Trim();
                        if (value.Length == 0 || lines.Contains(value)) continue;
                        var match = System.Text.RegularExpressions.Regex.Match(value,
                            @"^https?://(?:localhost|127\.0\.0\.1|\[::1\]):([1-9]\d{3,4})(?:/[^?#\\\s]*)?$");
                        int port;
                        if (!match.Success || !Int32.TryParse(match.Groups[1].Value, out port) || port < 1024 || port > 65535 ||
                            Array.IndexOf(new int[] {2375,2376,4545,4546,4547,5037,9222,9229}, port) >= 0)
                        {
                            MessageBox.Show(dialog, "请检查地址和端口，仅支持带明确端口的本机 HTTP 或 HTTPS 网页。\r\n" + value,
                                dialog.Text, MessageBoxButtons.OK, MessageBoxIcon.Warning);
                            return;
                        }
                        lines.Add(value);
                    }
                    try
                    {
                        if (System.Text.Encoding.UTF8.GetByteCount(String.Join("\r\n", lines.ToArray())) > 16000)
                            throw new IOException("地址列表过长。");
                        Directory.CreateDirectory(Path.GetDirectoryName(file));
                        var temp = file + "." + Guid.NewGuid().ToString("N") + ".tmp";
                        File.WriteAllLines(temp, lines.ToArray(), new System.Text.UTF8Encoding(false));
                        if (File.Exists(file)) File.Replace(temp, file, null);
                        else File.Move(temp, file);
                        dialog.DialogResult = DialogResult.OK;
                    }
                    catch (Exception error) { MessageBox.Show(dialog, error.Message, dialog.Text); }
                };
                dialog.Controls.AddRange(new Control[] { hint, rules, save, cancel });
                dialog.CancelButton = cancel;
                dialog.ShowDialog();
            }
        }
        catch (Exception error) { MessageBox.Show(error.Message, "手机网页预览"); }
    }

    internal static string ResolveGatewayDataDirectory(string installFolder)
    {
        var settings = Path.Combine(installFolder, "gateway-data.ini");
        var defaultDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DeskDuo", "GatewayData");
        if (!File.Exists(settings)) return defaultDir;

        const string prefix = "DataDir=";
        var lines = File.ReadAllLines(settings);
        var line = Array.Find(lines, value => value.StartsWith(prefix, StringComparison.OrdinalIgnoreCase));
        if (line == null || !Path.IsPathRooted(line.Substring(prefix.Length)))
            throw new IOException("网关数据目录设置无效，请重新运行 AgentRelay 安装程序并选择原数据目录。");

        var directory = Path.GetFullPath(line.Substring(prefix.Length));
        if (Array.Exists(lines, value => value == "Existing=1") &&
            (!File.Exists(Path.Combine(directory, "auth.json")) || !File.Exists(Path.Combine(directory, "session-secret"))))
            throw new IOException("找不到原网关密码或签名文件。请检查数据目录是否可用：" + directory);
        return directory;
    }

    internal static string CleanVersionString(string raw)
    {
        var text = (raw ?? "").Trim();
        if (text.StartsWith("v", StringComparison.OrdinalIgnoreCase)) text = text.Substring(1).Trim();
        int plusIndex = text.IndexOf('+');
        if (plusIndex >= 0) text = text.Substring(0, plusIndex).Trim();
        var parts = text.Split('.');
        if (parts.Length == 4 && parts[3] == "0")
            return parts[0] + "." + parts[1] + "." + parts[2];
        return text;
    }

    internal static string CurrentInstalledVersion()
    {
        return CleanVersionString(Application.ProductVersion);
    }

    private static string ResolveDisplayVersion(GatewayStatus gateway)
    {
        if (gateway != null && !String.IsNullOrEmpty(gateway.Version))
        {
            var cleaned = CleanVersionString(gateway.Version);
            if (cleaned.Length > 0) return cleaned;
        }
        return CurrentInstalledVersion();
    }

    private static string ClampTrayTooltip(string text)
    {
        if (String.IsNullOrEmpty(text)) return "AgentRelay";
        return text.Length <= 63 ? text : text.Substring(0, 63);
    }

    private void OpenLogsDirectory()
    {
        string target = null;
        try
        {
            var dataDir = ResolveGatewayDataDirectory(root);
            if (!String.IsNullOrEmpty(dataDir) && Directory.Exists(dataDir))
                target = dataDir;
        }
        catch (IOException) { }
        catch (UnauthorizedAccessException) { }
        catch (ArgumentException) { }

        if (target == null)
        {
            target = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentRelay", "Logs");
            try { Directory.CreateDirectory(target); }
            catch (Exception error)
            {
                MessageBox.Show("无法打开日志目录：" + error.Message, "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return;
            }
        }

        var explorerTarget = String.Equals(Path.GetPathRoot(target), target, StringComparison.OrdinalIgnoreCase)
            ? target
            : target.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        try
        {
            Process.Start(new ProcessStartInfo("explorer.exe", "\"" + explorerTarget + "\"") { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            MessageBox.Show("日志目录位置：" + target, "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    internal static void OpenManager()
    {
        try
        {
            Process.Start(new ProcessStartInfo(Origin + "/deskduo") { UseShellExecute = true });
        }
        catch (System.ComponentModel.Win32Exception)
        {
            MessageBox.Show("在浏览器中打开 " + Origin + "/deskduo", "AgentRelay");
        }
    }

    internal sealed class GatewayStatus
    {
        public bool IsListening;
        public bool IsGateway;
        public bool DesktopReady;
        public bool PhoneLanReady;
        public string Version;
        public string CodexLabel;
        public string AntigravityStatus;
        public string AntigravityLabel;
        public string ClaudeStatus;
        public string ClaudeLabel;
        public int MobileConnections;
    }

    private static Dictionary<string, object> HealthMap(Dictionary<string, object> parent, string key)
    {
        object value;
        return parent != null && parent.TryGetValue(key, out value) ? value as Dictionary<string, object> : null;
    }

    private static string HealthString(Dictionary<string, object> map, string key)
    {
        object value;
        var text = map != null && map.TryGetValue(key, out value) ? value as string : null;
        return String.IsNullOrWhiteSpace(text) ? null : text.Trim();
    }

    private static int HealthNonNegativeInt(Dictionary<string, object> map, string key)
    {
        object value;
        if (map == null || !map.TryGetValue(key, out value) || value == null || value is bool) return 0;
        try
        {
            var parsed = Convert.ToInt32(value, System.Globalization.CultureInfo.InvariantCulture);
            return parsed > 0 ? parsed : 0;
        }
        catch (FormatException) { return 0; }
        catch (InvalidCastException) { return 0; }
        catch (OverflowException) { return 0; }
    }

    internal static GatewayStatus Probe()
    {
        var result = new GatewayStatus();
        try
        {
            using (var test = new TcpClient())
            {
                var async = test.BeginConnect("127.0.0.1", GatewayPort, null, null);
                using (async.AsyncWaitHandle)
                {
                    if (!async.AsyncWaitHandle.WaitOne(600)) return result;
                    test.EndConnect(async);
                }
            }
            result.IsListening = true;
            var request = (HttpWebRequest)WebRequest.Create(Origin + "/health");
            request.Proxy = null;
            request.Timeout = 2500;
            request.ReadWriteTimeout = 2500;
            request.AllowAutoRedirect = false;
            using (var response = (HttpWebResponse)request.GetResponse())
            {
                if (response.StatusCode != HttpStatusCode.OK) return result;
                using (var reader = new StreamReader(response.GetResponseStream()))
                {
                    var chars = new char[16384];
                    int count = reader.ReadBlock(chars, 0, chars.Length);
                    var fields = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(new string(chars, 0, count));
                    object ok, codex, transport;
                    result.IsGateway = fields != null && fields.TryGetValue("ok", out ok) && Equals(ok, true)
                        && fields.ContainsKey("codex") && fields.ContainsKey("transport");
                    result.DesktopReady = result.IsGateway && fields.TryGetValue("codex", out codex)
                        && Equals(codex, "ready") && fields.TryGetValue("transport", out transport) && Equals(transport, "desktop");
                    object phoneLan;
                    result.PhoneLanReady = result.IsGateway && fields.TryGetValue("phoneLanReady", out phoneLan) && Equals(phoneLan, true);
                    if (result.IsGateway)
                    {
                        result.Version = HealthString(fields, "version");
                        var connections = HealthMap(fields, "connections");
                        result.MobileConnections = HealthNonNegativeInt(connections, "mobile");
                        var providers = HealthMap(fields, "providers");
                        var codexProvider = HealthMap(providers, "codex");
                        result.CodexLabel = HealthString(codexProvider, "label");
                        var antigravityProvider = HealthMap(providers, "antigravity");
                        result.AntigravityStatus = HealthString(antigravityProvider, "status");
                        result.AntigravityLabel = HealthString(antigravityProvider, "label");
                        var claudeProvider = HealthMap(providers, "claude");
                        result.ClaudeStatus = HealthString(claudeProvider, "status");
                        result.ClaudeLabel = HealthString(claudeProvider, "label");
                    }
                }
            }
        }
        catch (SocketException) { }
        catch (WebException) { }
        catch (IOException) { }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        return result;
    }

    private void WriteTrayDiagnostic(string message)
    {
        try
        {
            lock (TrayLogLock)
            {
                var directory = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "AgentRelay", "Logs");
                Directory.CreateDirectory(directory);
                var file = Path.Combine(directory, "tray-startup.log");
                if (File.Exists(file) && new FileInfo(file).Length > 1024 * 1024)
                {
                    var old = file + ".1";
                    if (File.Exists(old)) File.Delete(old);
                    File.Move(file, old);
                }
                var safe = System.Text.RegularExpressions.Regex.Replace(message ?? "", "(?i)(bearer|cookie|token|secret|password)([=: ]+)[^ ,;]+", "$1$2[redacted]");
                if (safe.Length > 4096) safe = safe.Substring(0, 4096);
                File.AppendAllText(file, DateTime.UtcNow.ToString("o") + " " + safe + Environment.NewLine);
            }
        }
        catch { /* Diagnostic I/O must never stop task shutdown. */ }
    }

    private void QueueTrayWork(WaitCallback action, Action onFailure = null)
    {
        ThreadPool.QueueUserWorkItem(state =>
        {
            try { action(state); }
            catch (Exception error)
            {
                WriteTrayDiagnostic(error.GetType().Name + ": " + error.Message);
                // A concurrent provider check must never unlock a gateway
                // start/stop or upgrade that is still in progress.
                OnUi(() => {
                    if (onFailure != null) onFailure();
                    else { antigravityBusy = false; antigravityRefreshing = false; }
                });
            }
        });
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern IntPtr CreateJobObject(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool SetInformationJobObject(IntPtr job, int infoClass, IntPtr info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)]
    private static extern bool CloseHandle(IntPtr value);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
    private static extern int GetCurrentPackageFullName(ref uint length, IntPtr packageName);

    internal static bool InPackagedProcess()
    {
        uint length = 0;
        return GetCurrentPackageFullName(ref length, IntPtr.Zero) != 15700;
    }

    private static IntPtr AttachGatewayJob(Process child)
    {
        // x64 JOBOBJECT_EXTENDED_LIMIT_INFORMATION. Only LIMIT_KILL_ON_JOB_CLOSE
        // is populated; child waits for the explicit start line before importing
        // the server or launching any descendant.
        var job = CreateJobObject(IntPtr.Zero, null);
        if (job == IntPtr.Zero) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
        var limits = Marshal.AllocHGlobal(144);
        try
        {
            for (int i = 0; i < 144; i++) Marshal.WriteByte(limits, i, 0);
            Marshal.WriteInt32(limits, 16, 0x2000);
            if (!SetInformationJobObject(job, 9, limits, 144) || !AssignProcessToJobObject(job, child.Handle))
                throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
            return job;
        }
        catch { CloseHandle(job); throw; }
        finally { Marshal.FreeHGlobal(limits); }
    }

    private static string TailscaleLabel()
    {
        lock (TailscaleCacheLock)
        {
            if (DateTime.UtcNow < tailscaleCacheUntil) return tailscaleCached;
            tailscaleCached = ReadTailscaleLabel();
            tailscaleCacheUntil = DateTime.UtcNow.AddSeconds(tailscaleCached == "Tailscale 未安装" ? 300 : 60);
            return tailscaleCached;
        }
    }

    private static string ReadTailscaleLabel()
    {
        try
        {
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");
            if (!File.Exists(path)) return "Tailscale 未安装";
            var info = new ProcessStartInfo(path, "ip -4") {
                UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true
            };
            using (var process = Process.Start(info))
            {
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(2200))
                {
                    if (!process.HasExited) process.Kill();
                    return "Tailscale 状态读取超时";
                }
                errors.GetAwaiter().GetResult();
                IPAddress address;
                if (process.ExitCode == 0 && IPAddress.TryParse(output.Result.Trim(), out address))
                {
                    var octets = address.GetAddressBytes();
                    if (octets.Length == 4 && octets[0] == 100 && octets[1] >= 64 && octets[1] <= 127)
                        return "Tailscale 已连接 · " + address;
                }
            }
        }
        catch (System.ComponentModel.Win32Exception) { }
        catch (InvalidOperationException) { }
        catch (Exception) { }
        return "Tailscale 未连接";
    }

    private static string NormalizeProviderLabel(string rawLabel, string providerName)
    {
        if (String.IsNullOrWhiteSpace(rawLabel)) return null;
        var text = rawLabel.Trim();
        if (text.StartsWith("●") || text.StartsWith("○"))
            text = text.Substring(1).TrimStart();
        var fullWidthPrefix = providerName + "：";
        var asciiPrefix = providerName + ":";
        if (text.StartsWith(fullWidthPrefix, StringComparison.OrdinalIgnoreCase))
            text = text.Substring(fullWidthPrefix.Length).TrimStart();
        else if (text.StartsWith(asciiPrefix, StringComparison.OrdinalIgnoreCase))
            text = text.Substring(asciiPrefix.Length).TrimStart();
        return text.Length > 0 ? text : null;
    }

    private string FormatGatewayHeader(GatewayStatus gateway, string displayVersion)
    {
        if (!gateway.IsGateway)
            return gateway.IsListening ? "4545 端口被其他程序占用" : "网关未运行";
        var header = "AgentRelay 网关运行中";
        if (!String.IsNullOrEmpty(displayVersion))
            header += " · v" + displayVersion;
        if (gateway.MobileConnections > 0)
            header += " · 已连 " + gateway.MobileConnections + " 台手机";
        if (owned == null)
            header += " · 使用已有网关";
        return header;
    }

    private static string FormatCodexStatus(GatewayStatus gateway)
    {
        if (!gateway.IsGateway)
            return "○ Codex：网关未运行";
        var label = NormalizeProviderLabel(gateway.CodexLabel, "Codex");
        if (gateway.DesktopReady)
            return "● Codex：" + (label ?? "已连接");
        return "○ Codex：" + (label ?? "等待桌面连接");
    }

    private string FormatAntigravityStatus(GatewayStatus gateway)
    {
        if (gateway.IsGateway && !String.IsNullOrEmpty(gateway.AntigravityStatus))
        {
            var label = NormalizeProviderLabel(gateway.AntigravityLabel, "Antigravity");
            if (String.Equals(gateway.AntigravityStatus, "ready", StringComparison.OrdinalIgnoreCase))
                return "● Antigravity：" + (label ?? "已连接");
            if (String.Equals(gateway.AntigravityStatus, "offline", StringComparison.OrdinalIgnoreCase))
                return "○ Antigravity：" + (label ?? "桌面离线");
            if (String.Equals(gateway.AntigravityStatus, "unconfigured", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(gateway.AntigravityStatus, "disabled", StringComparison.OrdinalIgnoreCase))
                return "○ Antigravity：" + (label ?? "未启用");
            return "○ Antigravity：" + (label ?? gateway.AntigravityStatus);
        }
        if (antigravityState != null && antigravityState.CheckState == CheckState.Checked)
            return "○ Antigravity：桌面离线";
        return "○ Antigravity：未启用";
    }

    private static string FormatClaudeStatus(GatewayStatus gateway, string fallbackText)
    {
        if (gateway.IsGateway && !String.IsNullOrEmpty(gateway.ClaudeStatus))
        {
            var label = NormalizeProviderLabel(gateway.ClaudeLabel, "Claude CLI")
                ?? NormalizeProviderLabel(gateway.ClaudeLabel, "Claude");
            if (String.Equals(gateway.ClaudeStatus, "ready", StringComparison.OrdinalIgnoreCase))
                return "● Claude CLI：" + (label ?? "已就绪");
            if (String.Equals(gateway.ClaudeStatus, "offline", StringComparison.OrdinalIgnoreCase))
                return "○ Claude CLI：" + (label ?? "离线");
            if (String.Equals(gateway.ClaudeStatus, "unconfigured", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(gateway.ClaudeStatus, "disabled", StringComparison.OrdinalIgnoreCase))
                return "○ Claude CLI：" + (label ?? "未启用");
            return "○ Claude CLI：" + (label ?? gateway.ClaudeStatus);
        }
        return fallbackText ?? "○ Claude CLI：未启用";
    }

    private string ReadFallbackClaudeStatus()
    {
        try
        {
            var config = ClaudeConfiguration.Load(ResolveGatewayDataDirectory(root));
            if (config.Enabled)
                return "○ Claude CLI：离线";
        }
        catch { }
        return "○ Claude CLI：未启用";
    }

    private void Refresh()
    {
        if (polling || busy || applyingUpdate || shuttingDown || confirmingStop) return;
        int generation = gatewayGeneration;
        polling = true;
        QueueTrayWork(_ =>
        {
            var gateway = Probe();
            var network = TailscaleLabel();
            var claudeFallback = gateway.IsGateway && !String.IsNullOrEmpty(gateway.ClaudeStatus)
                ? null
                : ReadFallbackClaudeStatus();
            OnUi(() =>
            {
                polling = false;
                if (busy || applyingUpdate || shuttingDown || confirmingStop || generation != gatewayGeneration) return;
                lastGatewayStatus = gateway;
                var now = DateTime.UtcNow;
                bool retry = false;
                if (owned != null && owned.HasExited)
                {
                    var pid = owned.Id;
                    int exitCode = owned.ExitCode;
                    owned.Dispose();
                    owned = null;
                    if (gatewayJob != IntPtr.Zero) { CloseHandle(gatewayJob); gatewayJob = IntPtr.Zero; }
                    recovery.Failed(now, IsMaintenance(pid));
                    WriteTrayDiagnostic("Managed gateway exited (" + exitCode + "). " + recovery.Status(now));
                }
                else if (owned != null) recovery.ObserveHealth(gateway.IsGateway, now);
                else if (recovery.Pending || recovery.Exhausted)
                    retry = recovery.TakeRetry(now, gateway.IsListening, IsMaintenance(0));
                var ver = ResolveDisplayVersion(gateway);
                status.Text = recovery.Status(now) ?? FormatGatewayHeader(gateway, ver);
                codexStatus.Text = FormatCodexStatus(gateway);
                antigravityStatus.Text = FormatAntigravityStatus(gateway);
                claudeStatus.Text = FormatClaudeStatus(gateway, claudeFallback);
                UpdateCodexRecovery(gateway);
                tailscale.Text = network;
                localNetwork.Text = gateway.PhoneLanReady ? "局域网 HTTPS 已监听" : "局域网 HTTPS 未就绪";
                var nextTip = ClampTrayTooltip((ver.Length > 0 ? "AgentRelay v" + ver : "AgentRelay") + (gateway.IsGateway ? " · 运行中" : " · 未运行"));
                if (icon.Text != nextTip) icon.Text = nextTip;
                open.Enabled = gateway.IsGateway;
                start.Enabled = !gateway.IsListening && owned == null;
                stop.Enabled = owned != null || recovery.Pending;
                stop.Text = recovery.Pending ? "取消网关自动恢复" : "停止由托盘启动的网关";
                exit.Text = owned == null ? "退出托盘" : "退出并停止由托盘启动的网关";
                NotifyWorkbenchGatewayStatus(gateway);
                if (firstProbe)
                {
                    firstProbe = false;
                    if (!gateway.IsListening) BeginStart();
                }
                else if (retry) BeginStart(true);
            });
        }, () => polling = false);
    }

    private bool IsMaintenance(int pid)
    {
        if (applyingUpdate || shuttingDown) return true;
        try { return UpgradeInProgress(ResolveGatewayDataDirectory(root), pid, trayStartedUtc, DateTime.UtcNow); }
        catch (Exception error) { WriteTrayDiagnostic("Upgrade status: " + error.GetType().Name); return false; }
    }

    private void ProtectGatewayData(string data)
    {
        var script = Path.Combine(root, "tools", "windows", "Protect-GatewayData.ps1");
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(script)) throw new IOException("缺少网关数据权限保护脚本，请重新安装 AgentRelay。");
        var info = new ProcessStartInfo(powershell, "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + QuoteClaudeArgument(script) + " -DataDirectory " + QuoteClaudeArgument(data))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            WorkingDirectory = root
        };
        using (var child = Process.Start(info))
        {
            if (child == null) throw new IOException("无法保护网关数据目录。");
            var output = child.StandardOutput.ReadToEndAsync();
            var errors = child.StandardError.ReadToEndAsync();
            if (!child.WaitForExit(60000)) { child.Kill(); child.WaitForExit(2000); throw new IOException("网关数据权限检查超时；网关未启动。"); }
            output.GetAwaiter().GetResult();
            var error = errors.GetAwaiter().GetResult();
            if (child.ExitCode != 0) throw new IOException("网关数据权限检查失败；网关未启动。" + Environment.NewLine + error);
        }
    }

    private void BeginStart(bool retry = false)
    {
        if (busy || owned != null || applyingUpdate || shuttingDown || confirmingStop) return;
        firstProbe = false;
        if (!retry) recovery.StartRequested();
        gatewayGeneration++;
        busy = true;
        start.Enabled = false;
        stop.Enabled = false;
        status.Text = retry ? "正在恢复网关" : "正在启动网关";
        QueueTrayWork(_ =>
        {
            Process child = null;
            string startError = null;
            try
            {
                if (!Probe().IsListening && !IsMaintenance(0))
                {
                    var data = ResolveGatewayDataDirectory(root);
                    ProtectGatewayData(data);
                    // ACL setup may take up to a minute. Recheck ownership
                    // before launching in case another process won the port.
                    if (Probe().IsListening || IsMaintenance(0))
                    {
                        OnUi(() => { recovery.StopRequested(); busy = false; Refresh(); });
                        return;
                    }
                    var info = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "\"" + Path.Combine(root, "managed-gateway.mjs") + "\"") {
                        WorkingDirectory = Path.Combine(root, "gateway"), UseShellExecute = false, CreateNoWindow = true,
                        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
                    };
                    info.EnvironmentVariables["HOST"] = "127.0.0.1";
                    info.EnvironmentVariables["PORT"] = "4545";
                    info.EnvironmentVariables["LAN_HOST"] = "tailscale";
                    info.EnvironmentVariables["LAN_PORT"] = "4546";
                    info.EnvironmentVariables["LAN_ALLOW_HTTP"] = "0";
                    info.EnvironmentVariables["PHONE_HTTPS_PORT"] = "4547";
                    info.EnvironmentVariables["DATA_DIR"] = data;
                    info.EnvironmentVariables["DESKDUO_NO_UPSTREAM_UPDATES"] = "1";
                    info.EnvironmentVariables["DESKDUO_MANAGED_START"] = "1";
                    child = Process.Start(info);
                    if (child == null) throw new IOException("未能创建网关进程。");
                    gatewayJob = AttachGatewayJob(child);
                    var earlyLogUntil = DateTime.UtcNow.AddSeconds(10);
                    child.OutputDataReceived += (sender, message) => { if (DateTime.UtcNow < earlyLogUntil && message.Data != null) WriteTrayDiagnostic(message.Data); };
                    child.ErrorDataReceived += (sender, message) => { if (DateTime.UtcNow < earlyLogUntil && message.Data != null) WriteTrayDiagnostic(message.Data); };
                    child.BeginOutputReadLine();
                    child.BeginErrorReadLine();
                    child.StandardInput.WriteLine("start");
                    child.StandardInput.Flush();
                }
            }
            catch (System.ComponentModel.Win32Exception error) { startError = error.Message; }
            catch (IOException error) { startError = error.Message; }
            catch (UnauthorizedAccessException error) { startError = error.Message; }
            catch (InvalidOperationException error) { startError = error.Message; }
            catch (Exception error) { startError = "网关启动失败：" + error.GetType().Name; }
            if (startError != null && child != null)
            {
                try { if (!child.HasExited) child.Kill(); child.WaitForExit(2000); } catch { }
                child.Dispose(); child = null;
                if (gatewayJob != IntPtr.Zero) { CloseHandle(gatewayJob); gatewayJob = IntPtr.Zero; }
            }
            OnUi(() => {
                owned = child;
                busy = false;
                if (startError != null)
                {
                    recovery.Failed(DateTime.UtcNow, IsMaintenance(0));
                    WriteTrayDiagnostic("Gateway startup failed. " + recovery.Status(DateTime.UtcNow));
                    if (!retry) MessageBox.Show(startError, "AgentRelay 网关", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                }
                else if (child == null) recovery.StopRequested();
                Refresh();
            });
        }, () => { busy = false; recovery.Failed(DateTime.UtcNow, IsMaintenance(0)); });
    }

    private void ConfirmTrayStop(bool quit)
    {
        if (busy || confirmingStop || applyingUpdate || shuttingDown) return;
        if (owned != null || recovery.Pending)
        {
            var text = recovery.Pending ? "取消自动恢复？之后需要手动启动网关。" :
                (quit ? "退出托盘并停止网关？" : "停止网关？") +
                "\r\n手机与工作台会断开连接，需要手动重新启动网关。";
            confirmingStop = true;
            try
            {
                if (MessageBox.Show(text, "AgentRelay", MessageBoxButtons.YesNo,
                    MessageBoxIcon.Warning, MessageBoxDefaultButton.Button2) != DialogResult.Yes) return;
            }
            finally { confirmingStop = false; }
        }
        BeginStop(quit);
    }

    private void BeginStop(bool quit)
    {
        if (busy || confirmingStop || applyingUpdate || shuttingDown) return;
        firstProbe = false;
        recovery.StopRequested();
        gatewayGeneration++;
        shuttingDown = quit;
        var child = owned;
        if (child == null)
        {
            if (quit) ExitThread();
            else Refresh();
            return;
        }
        busy = true;
        stop.Enabled = false;
        status.Text = "正在停止本机管理的网关";
        QueueTrayWork(_ =>
        {
            bool stopped = false;
            try
            {
                if (!child.HasExited)
                {
                    child.StandardInput.WriteLine("stop");
                    child.StandardInput.Flush();
                }
                stopped = child.WaitForExit(16000);
                if (!stopped) { child.Kill(); stopped = child.WaitForExit(3000); }
            }
            catch (IOException) { stopped = child.HasExited; }
            catch (InvalidOperationException) { stopped = true; }
            if (!stopped)
            {
                try { if (!child.HasExited) child.Kill(); stopped = child.WaitForExit(3000); }
                catch (Exception error) { WriteTrayDiagnostic("Gateway stop: " + error.GetType().Name); }
            }

            OnUi(() =>
            {
                busy = false;
                if (stopped)
                {
                    child.Dispose();
                    owned = null;
                    if (gatewayJob != IntPtr.Zero) { CloseHandle(gatewayJob); gatewayJob = IntPtr.Zero; }
                    if (quit) { ExitThread(); return; }
                }
                else
                {
                    shuttingDown = false;
                    MessageBox.Show("网关尚未退出。请稍后再试。", "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                Refresh();
            });
        }, () => { busy = shuttingDown = false; });
    }

    private void OnUi(Action action)
    {
        try { dispatcher.BeginInvoke(new Action(() => { try { action(); } catch (Exception error) { WriteTrayDiagnostic(error.GetType().Name + ": " + error.Message); } })); }
        catch (InvalidOperationException) { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            shuttingDown = true;
            recovery.StopRequested();
            if (wakeRegistration != null) { wakeRegistration.Unregister(null); wakeRegistration = null; }
            DisposeWorkbenchHost();
            if (gatewayJob != IntPtr.Zero) { CloseHandle(gatewayJob); gatewayJob = IntPtr.Zero; }
            timer.Dispose();
            DisposeAutoUpdateControl();
            icon.Visible = false;
            icon.ContextMenuStrip.Dispose();
            icon.Dispose();
            if (openWorkbenchBoldFont != null) openWorkbenchBoldFont.Dispose();
            if (brandIcon != null) brandIcon.Dispose();
            dispatcher.Dispose();
        }
        base.Dispose(disposing);
    }
}
