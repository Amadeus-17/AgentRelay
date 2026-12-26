using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class Program
{
    private static readonly string Root = AppDomain.CurrentDomain.BaseDirectory;

    [STAThread]
    private static int Main(string[] args)
    {
        if (args.Length == 1 && args[0] == "--check") return TrayManager.BundlePresent(Root) ? 0 : 2;
        var loginStart = args.Length == 1 && args[0] == "--login-start";
        bool first;
        using (var instance = new Mutex(true, @"Local\DeskDuo.WindowsTray", out first))
        {
            if (!first)
            {
                if (!loginStart && TrayManager.Probe().IsGateway) TrayManager.OpenManager();
                return 0;
            }
            if (!TrayManager.BundlePresent(Root))
            {
                MessageBox.Show("AgentRelay 缺少本机运行文件。请从安装包重新安装。", "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                return 2;
            }
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (var tray = new TrayManager(Root, loginStart))
            {
                Application.Run(tray);
            }
        }
        return 0;
    }
}

internal sealed class TrayManager : ApplicationContext
{
    private const int GatewayPort = 4545;
    private const string Origin = "http://127.0.0.1:4545";
    private readonly string root;
    private readonly NotifyIcon icon;
    private readonly Icon brandIcon;
    private readonly System.Windows.Forms.Timer timer;
    private readonly Control dispatcher;
    private readonly ToolStripMenuItem status;
    private readonly ToolStripMenuItem tailscale;
    private readonly ToolStripMenuItem open;
    private readonly ToolStripMenuItem start;
    private readonly ToolStripMenuItem stop;
    private readonly ToolStripMenuItem exit;
    private Process owned;
    private bool busy;
    private bool polling;
    private bool firstProbe = true;

    internal TrayManager(string root, bool loginStart)
    {
        this.root = root;
        dispatcher = new Control();
        var handle = dispatcher.Handle;

        status = new ToolStripMenuItem("正在检查网关") { Enabled = false };
        tailscale = new ToolStripMenuItem("正在检查 Tailscale") { Enabled = false };
        open = new ToolStripMenuItem("打开配对与设备管理", null, (sender, args) => OpenManager()) { Enabled = false };
        start = new ToolStripMenuItem("启动 AgentRelay 网关", null, (sender, args) => BeginStart()) { Enabled = false };
        stop = new ToolStripMenuItem("停止由托盘启动的网关", null, (sender, args) => BeginStop(false)) { Enabled = false };
        exit = new ToolStripMenuItem("退出托盘", null, (sender, args) => BeginStop(true));

        var menu = new ContextMenuStrip();
        menu.Items.AddRange(new ToolStripItem[] { status, tailscale, new ToolStripSeparator(), open, start, stop, new ToolStripSeparator(), exit });
        brandIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
        icon = new NotifyIcon { Icon = brandIcon ?? SystemIcons.Application, Text = "AgentRelay", Visible = true, ContextMenuStrip = menu };
        icon.DoubleClick += (sender, args) => { if (open.Enabled) OpenManager(); };
        timer = new System.Windows.Forms.Timer { Interval = 4000 };
        timer.Tick += (sender, args) => Refresh();
        timer.Start();
        Refresh();
    }

    internal static bool BundlePresent(string folder)
    {
        return File.Exists(Path.Combine(folder, "runtime", "node.exe")) &&
            File.Exists(Path.Combine(folder, "gateway", "dist-server", "server", "index.js")) &&
            File.Exists(Path.Combine(folder, "managed-gateway.mjs"));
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
            request.Timeout = 1600;
            request.ReadWriteTimeout = 1600;
            request.AllowAutoRedirect = false;
            using (var response = (HttpWebResponse)request.GetResponse())
            {
                if (response.StatusCode != HttpStatusCode.OK) return result;
                using (var reader = new StreamReader(response.GetResponseStream()))
                {
                    var chars = new char[8192];
                    int count = reader.ReadBlock(chars, 0, chars.Length);
                    var fields = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(new string(chars, 0, count));
                    object ok, codex, transport;
                    result.IsGateway = fields != null && fields.TryGetValue("ok", out ok) && Equals(ok, true)
                        && fields.ContainsKey("codex") && fields.ContainsKey("transport");
                    result.DesktopReady = result.IsGateway && fields.TryGetValue("codex", out codex)
                        && Equals(codex, "ready") && fields.TryGetValue("transport", out transport) && Equals(transport, "desktop");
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

    private static string TailscaleLabel()
    {
        try
        {
            var path = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "Tailscale", "tailscale.exe");
            var info = new ProcessStartInfo(File.Exists(path) ? path : "tailscale.exe", "ip -4") {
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
        return "Tailscale 未连接";
    }

    private void Refresh()
    {
        if (polling || busy) return;
        polling = true;
        ThreadPool.QueueUserWorkItem(_ =>
        {
            var gateway = Probe();
            var network = TailscaleLabel();
            OnUi(() =>
            {
                polling = false;
                if (busy) return;
                if (owned != null && owned.HasExited) { owned.Dispose(); owned = null; }
                status.Text = gateway.IsGateway ? (gateway.DesktopReady ? "Codex 已连接" : "网关运行中，等待 Codex") :
                    gateway.IsListening ? "4545 端口被其他程序占用" : "网关未运行";
                if (gateway.IsGateway && owned == null) status.Text += " · 使用已有网关";
                tailscale.Text = network;
                open.Enabled = gateway.IsGateway;
                start.Enabled = !gateway.IsListening && owned == null;
                stop.Enabled = owned != null;
                exit.Text = owned == null ? "退出托盘" : "退出并停止由托盘启动的网关";
                if (firstProbe)
                {
                    firstProbe = false;
                    if (!gateway.IsListening) BeginStart();
                }
            });
        });
    }

    private void BeginStart()
    {
        if (busy || owned != null) return;
        busy = true;
        start.Enabled = false;
        status.Text = "正在启动网关";
        ThreadPool.QueueUserWorkItem(_ =>
        {
            Process child = null;
            string startError = null;
            try
            {
                if (!Probe().IsListening)
                {
                    var data = ResolveGatewayDataDirectory(root);
                    Directory.CreateDirectory(data);
                    var info = new ProcessStartInfo(Path.Combine(root, "runtime", "node.exe"), "\"" + Path.Combine(root, "managed-gateway.mjs") + "\"") {
                        WorkingDirectory = Path.Combine(root, "gateway"), UseShellExecute = false, CreateNoWindow = true,
                        RedirectStandardInput = true, RedirectStandardOutput = true, RedirectStandardError = true
                    };
                    info.EnvironmentVariables["HOST"] = "127.0.0.1";
                    info.EnvironmentVariables["PORT"] = "4545";
                    info.EnvironmentVariables["LAN_HOST"] = "tailscale";
                    info.EnvironmentVariables["LAN_PORT"] = "4546";
                    info.EnvironmentVariables["LAN_ALLOW_HTTP"] = "1";
                    info.EnvironmentVariables["DATA_DIR"] = data;
                    info.EnvironmentVariables["DESKDUO_NO_UPSTREAM_UPDATES"] = "1";
                    child = Process.Start(info);
                    if (child != null)
                    {
                        child.OutputDataReceived += (sender, message) => { };
                        child.ErrorDataReceived += (sender, message) => { };
                        child.BeginOutputReadLine();
                        child.BeginErrorReadLine();
                    }
                }
            }
            catch (System.ComponentModel.Win32Exception) { }
            catch (IOException error) { startError = error.Message; }
            catch (UnauthorizedAccessException error) { startError = error.Message; }
            catch (InvalidOperationException) { }
            OnUi(() => {
                owned = child;
                busy = false;
                if (startError != null) MessageBox.Show(startError, "AgentRelay 网关", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                Refresh();
            });
        });
    }

    private void BeginStop(bool quit)
    {
        if (busy) return;
        var child = owned;
        if (child == null)
        {
            if (quit) ExitThread();
            return;
        }
        busy = true;
        stop.Enabled = false;
        status.Text = "正在停止本机管理的网关";
        ThreadPool.QueueUserWorkItem(_ =>
        {
            bool stopped = false;
            try
            {
                if (!child.HasExited)
                {
                    child.StandardInput.WriteLine("stop");
                    child.StandardInput.Flush();
                }
                stopped = child.WaitForExit(5000);
            }
            catch (IOException) { stopped = child.HasExited; }
            catch (InvalidOperationException) { stopped = true; }

            OnUi(() =>
            {
                busy = false;
                if (stopped)
                {
                    child.Dispose();
                    owned = null;
                    if (quit) { ExitThread(); return; }
                }
                else
                {
                    MessageBox.Show("网关尚未退出。请稍后再试。", "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
                }
                Refresh();
            });
        });
    }

    private void OnUi(Action action)
    {
        try { dispatcher.BeginInvoke(action); }
        catch (InvalidOperationException) { }
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing)
        {
            timer.Dispose();
            icon.Visible = false;
            icon.ContextMenuStrip.Dispose();
            icon.Dispose();
            if (brandIcon != null) brandIcon.Dispose();
            dispatcher.Dispose();
        }
        base.Dispose(disposing);
    }
}
