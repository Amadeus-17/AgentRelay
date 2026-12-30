using Microsoft.Win32;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed partial class TrayManager
{
    private const string StartupKey = @"Software\Microsoft\Windows\CurrentVersion\Run";
    private const string StartupValue = "AgentRelay";
    private const string StartupPreference = @"Software\AgentRelay";
    private ToolStripMenuItem startAtLogin;
    private ToolStripMenuItem restartCodex;
    private bool recoveryNeeded;
    private RecoveryWindow recoveryWindow;
    private bool recoveryBusy { get { return recoveryWindow != null; } }
    private bool inspectingDesktop;
    private bool desktopCanRestart;
    private DateTime nextDesktopInspection;

    private string StartupCommand
    {
        get { return "\"" + Path.Combine(root, "DeskDuo.exe") + "\" --login-start"; }
    }

    private bool StartupRegistered()
    {
        try
        {
            using (var key = Registry.CurrentUser.OpenSubKey(StartupKey))
                return key != null && String.Equals(key.GetValue(StartupValue) as string, StartupCommand, StringComparison.OrdinalIgnoreCase);
        }
        catch (SecurityException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        catch (IOException) { return false; }
    }

    private void ToggleLoginStartup()
    {
        var enable = !StartupRegistered();
        try
        {
            using (var startup = Registry.CurrentUser.CreateSubKey(StartupKey))
            using (var preference = Registry.CurrentUser.CreateSubKey(StartupPreference))
            {
                if (startup == null || preference == null) throw new IOException();
                var previous = startup.GetValue(StartupValue);
                var previousKind = previous == null ? RegistryValueKind.Unknown : startup.GetValueKind(StartupValue);
                if (enable) startup.SetValue(StartupValue, StartupCommand, RegistryValueKind.String);
                else startup.DeleteValue(StartupValue, false);
                try { preference.SetValue("AutoStart", enable ? 1 : 0, RegistryValueKind.DWord); }
                catch
                {
                    if (previous == null) startup.DeleteValue(StartupValue, false);
                    else startup.SetValue(StartupValue, previous, previousKind);
                    throw;
                }
            }
        }
        catch (SecurityException) { ShowRecoveryMessage("无法修改登录自动启动设置。"); }
        catch (UnauthorizedAccessException) { ShowRecoveryMessage("无法修改登录自动启动设置。"); }
        catch (IOException) { ShowRecoveryMessage("无法修改登录自动启动设置。"); }
        startAtLogin.Checked = StartupRegistered();
    }

    private void AddCodexRecoveryControl(ContextMenuStrip menu, bool loginStart)
    {
        startAtLogin = new ToolStripMenuItem("登录 Windows 时启动 AgentRelay", null, (sender, args) => ToggleLoginStartup());
        restartCodex = new ToolStripMenuItem("重启 Codex 并接入", null, (sender, args) => BeginCodexRecovery()) { Available = false };
        menu.Items.Insert(menu.Items.IndexOf(codexStatus) + 1, restartCodex);
        menu.Items.Insert(menu.Items.IndexOf(exit), startAtLogin);
        menu.Opening += (sender, args) => { startAtLogin.Checked = StartupRegistered(); };

        if (loginStart && StartupRegistered()) QueueTrayWork(_ => { RunCodexDesktop("LaunchIfAbsent"); });
    }

    private void UpdateCodexRecovery(GatewayStatus gateway)
    {
        recoveryNeeded = gateway.IsGateway && !gateway.DesktopReady;
        if (!recoveryNeeded)
        {
            desktopCanRestart = false;
            nextDesktopInspection = DateTime.MinValue;
        }
        else
        {
            if (desktopCanRestart) codexStatus.Text = "○ Codex：未接入";
            if (!inspectingDesktop && !recoveryBusy && DateTime.UtcNow >= nextDesktopInspection)
            {
                inspectingDesktop = true;
                nextDesktopInspection = DateTime.UtcNow.AddSeconds(60);
                QueueTrayWork(_ =>
                {
                    Dictionary<string, object> inspection = null;
                    try { inspection = RunCodexDesktop("Inspect"); }
                    catch (Exception error) { WriteTrayDiagnostic("Codex inspection failed: " + error.GetType().Name); }
                    OnUi(() =>
                    {
                        inspectingDesktop = false;
                        var statusValue = RecoveryField(inspection, "status");
                        desktopCanRestart = recoveryNeeded && statusValue == "running";
                        if (statusValue == "binding-invalid" && recoveryNeeded) codexStatus.Text = "○ Codex：绑定路径已失效";
                        else if (desktopCanRestart) codexStatus.Text = "○ Codex：未接入";
                        UpdateRecoveryMenuItem();
                    });
                });
            }
        }
        UpdateRecoveryMenuItem();
    }

    private static void ShowRecoveryMessage(string message)
    {
        MessageBox.Show(message, "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
    }

    private void UpdateRecoveryMenuItem()
    {
        restartCodex.Available = recoveryBusy || (recoveryNeeded && desktopCanRestart);
        restartCodex.Text = !recoveryBusy ? "重启 Codex 并接入" : "查看 Codex 接入窗口";
    }

    private void BeginCodexRecovery()
    {
        try
        {
            if (recoveryWindow != null && !recoveryWindow.IsDisposed)
            {
                recoveryWindow.Present();
                return;
            }
            var view = new RecoveryWindow(InspectForRecovery, RestartConfirmedDesktop, WriteTrayDiagnostic);
            recoveryWindow = view;
            view.FormClosed += (sender, args) => ClearRecoveryWindow(view);
            UpdateRecoveryMenuItem();
            view.Present();
        }
        catch (Exception error)
        {
            WriteTrayDiagnostic("Codex recovery window failed: " + error.GetType().Name);
            var view = recoveryWindow;
            ClearRecoveryWindow(view);
            if (view != null) view.Dispose();
            MessageBox.Show("无法打开接入窗口，请重新点击托盘中的「重启 Codex 并接入」。",
                "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
    }

    private void ClearRecoveryWindow(RecoveryWindow view)
    {
        if (view != recoveryWindow) return;
        recoveryWindow = null;
        nextDesktopInspection = DateTime.MinValue;
        UpdateRecoveryMenuItem();
        Refresh();
    }

    private sealed class RecoveryInspection
    {
        public string Instance;
        public string StartedAt;
        public List<RecoveryTask> Tasks;
        public string Message;
    }

    private RecoveryInspection InspectForRecovery()
    {
        var inspected = RunCodexDesktop("Inspect");
        var state = RecoveryField(inspected, "status");
        if (state == "binding-invalid")
            return new RecoveryInspection { Message = "已保存的 Codex 绑定路径已失效或未通过安全验证，未自动切换或启动。请在 AgentRelay 工作台「应用与路径」中修复或恢复自动。" };
        if (state == "ready")
            return new RecoveryInspection { Message = Probe().DesktopReady
                ? "Codex 已接入，不需要重启。" : "Codex 的本机端口已打开，网关正在尝试接入。请稍后重新检查。" };
        if (state == "absent")
            return new RecoveryInspection { Message = "未检测到正在运行的 Codex 桌面端。请打开 Codex 后重新检查。" };
        var instance = RecoveryField(inspected, "instance");
        var startedAt = RecoveryField(inspected, "startedAt");
        if (state != "running" || !Regex.IsMatch(instance, "^[0-9a-f]{64}$") ||
            !Regex.IsMatch(startedAt, "^[0-9-]{10}T[0-9:.]{8,18}Z$"))
            return new RecoveryInspection { Message = "无法确认当前 Codex 进程。请检查桌面端状态后重试。" };
        var tasks = ReadDesktopTasks(startedAt);
        if (tasks == null)
            return new RecoveryInspection { Message = "无法读取正在运行的 Codex 任务。未重启，请稍后重新检查。" };
        return new RecoveryInspection { Instance = instance, StartedAt = startedAt, Tasks = tasks };
    }

    private string RestartConfirmedDesktop(RecoveryInspection accepted)
    {
        var before = Probe();
        if (!before.IsGateway) return "网关暂时不可用，未重启 Codex。";
        if (before.DesktopReady) return "Codex 已接入，不需要重启。";
        var current = ReadDesktopTasks(accepted.StartedAt);
        if (current == null) return "无法重新核实运行中的任务，未重启 Codex。";
        if (current.GroupBy(task => task.Key).Any(group => group.Count() > accepted.Tasks.Count(task => task.Key == group.Key)))
            return "确认期间有新的 Codex 任务开始，未重启。请重新检查后再确认。";
        var reply = RunCodexDesktop("Restart", accepted.Instance);
        var state = RecoveryField(reply, "status");
        WriteTrayDiagnostic("Codex restart returned " + (state.Length > 0 ? state : "unconfirmed"));
        if (state == "binding-invalid") return "已保存的 Codex 绑定路径已失效或未通过安全验证，未重启 Codex。请在「应用与路径」中修复或恢复自动。";
        if (state == "changed") return "Codex 进程已变化，请重新检查后再操作。";
        if (state != "restarted" && state != "ready")
            return "没有收到 Codex 重新启动的确认。请检查桌面窗口，再点「重新检查」。";

        // Package activation confirms a launch, not a connected desktop.
        var until = DateTime.UtcNow.AddSeconds(65);
        do
        {
            if (Probe().DesktopReady) return "Codex 已接入，手机可以继续使用。";
            Thread.Sleep(1200);
        } while (DateTime.UtcNow < until);
        return "Codex 已启动，网关尚未接入。请点「重新检查」查看状态。";
    }

    private sealed class RecoveryTask
    {
        public string Key;
        public string Label;
    }

    private List<RecoveryTask> ReadDesktopTasks(string startedAt)
    {
        var node = Path.Combine(root, "runtime", "node.exe");
        var helper = Path.Combine(root, "tools", "windows", "CodexDesktopTasks.mjs");
        if (!File.Exists(helper) || !File.Exists(node)) return null;
        var reply = ReadRecoveryProcess(node, RecoveryQuote(helper) + " " + RecoveryQuote(startedAt), 12000, true);
        if (RecoveryField(reply, "status") != "ok") return null;
        object list;
        if (!reply.TryGetValue("tasks", out list) || !(list is IList)) return null;
        var tasks = new List<RecoveryTask>();
        foreach (object item in (IList)list)
        {
            var entry = item as Dictionary<string, object>;
            if (entry == null) return null;
            var raw = RecoveryField(entry, "name");
            var name = Regex.Replace(raw, "[\\x00-\\x1f\\x7f]", " ").Trim();
            if (name.Length == 0) name = "未命名任务";
            if (name.Length > 160) name = name.Substring(0, 159) + "…";
            var id = RecoveryField(entry, "id");
            var lastActivity = RecoveryField(entry, "lastActivityAt");
            DateTimeOffset at;
            var label = DateTimeOffset.TryParse(lastActivity, CultureInfo.InvariantCulture, DateTimeStyles.RoundtripKind, out at)
                ? name + " · " + at.ToLocalTime().ToString("HH:mm", CultureInfo.CurrentCulture) : name;
            tasks.Add(new RecoveryTask { Key = id.Length > 0 ? id : raw, Label = label });
        }
        return tasks;
    }

    private sealed class RecoveryWindow : Form
    {
        private readonly Func<RecoveryInspection> inspect;
        private readonly Func<RecoveryInspection, string> restart;
        private readonly Action<string> log;
        private readonly int checkTimeout;
        private readonly Label message = new Label();
        private readonly ListBox list = new ListBox();
        private readonly Button primary = new Button();
        private readonly Button cancel = new Button();
        private RecoveryInspection reviewed;
        private bool restarting;

        public RecoveryWindow(Func<RecoveryInspection> inspect, Func<RecoveryInspection, string> restart,
            Action<string> log, int checkTimeout = 30000)
        {
            this.inspect = inspect;
            this.restart = restart;
            this.log = log;
            this.checkTimeout = checkTimeout;
            Text = "重启 Codex 并接入";
            StartPosition = FormStartPosition.Manual;
            ClientSize = new Size(550, 302);
            MinimumSize = new Size(465, 300);
            MaximizeBox = false;
            MinimizeBox = false;
            ShowIcon = false;
            ShowInTaskbar = true;
            TopMost = true;
            AutoScaleMode = AutoScaleMode.Font;
            message.SetBounds(16, 16, 518, 50);
            message.Anchor = AnchorStyles.Left | AnchorStyles.Top | AnchorStyles.Right;
            message.Text = "正在检查 Codex 桌面端和运行中的任务…";
            list.SetBounds(16, 70, 518, 170);
            list.IntegralHeight = false;
            list.HorizontalScrollbar = true;
            list.Anchor = AnchorStyles.Left | AnchorStyles.Top | AnchorStyles.Right | AnchorStyles.Bottom;
            primary.SetBounds(308, 256, 112, 32);
            primary.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            primary.Text = "检查中…";
            primary.Enabled = false;
            primary.Click += (sender, args) => RunStep();
            cancel.SetBounds(430, 256, 104, 32);
            cancel.Anchor = AnchorStyles.Bottom | AnchorStyles.Right;
            cancel.Text = "取消";
            cancel.Click += (sender, args) => Close();
            Controls.AddRange(new Control[] { message, list, primary, cancel });
            CancelButton = cancel;
            ActiveControl = cancel;
            Shown += (sender, args) => RunStep();
            FormClosing += (sender, args) => {
                if (restarting && args.CloseReason == CloseReason.UserClosing) args.Cancel = true;
            };
        }

        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);

        public void Present()
        {
            if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
            if (!Visible || !Screen.AllScreens.Any(screen => screen.WorkingArea.IntersectsWith(Bounds)))
            {
                var area = Screen.FromPoint(Cursor.Position).WorkingArea;
                Location = new Point(area.Left + Math.Max(0, (area.Width - Width) / 2),
                    area.Top + Math.Max(0, (area.Height - Height) / 2));
            }
            if (!Visible) Show();
            // An older updater can start this tray with STARTF_USESHOWWINDOW / SW_HIDE.
            // On first Show(), WinForms then reports Visible=true while the HWND is hidden.
            // Reconcile both states on this same form, preserving the pending review.
            if (!IsWindowVisible(Handle))
            {
                Hide();
                Show();
            }
            if (!IsWindowVisible(Handle))
                throw new InvalidOperationException("Codex recovery window is still hidden.");
            BringToFront();
            Activate();
        }

        private void Report(string text)
        {
            reviewed = null;
            list.Items.Clear();
            message.Text = text;
            primary.Text = "重新检查";
            cancel.Text = "关闭";
        }

        private async void RunStep()
        {
            var accepted = reviewed;
            reviewed = null;
            primary.Enabled = false;
            restarting = accepted != null;
            cancel.Enabled = !restarting;
            try
            {
                if (restarting)
                {
                    log("Codex recovery confirmed");
                    primary.Text = "接入中…";
                    message.Text = "正在重新核实任务并等待 Codex 接入，请稍候…";
                    var result = await System.Threading.Tasks.Task.Run(() => restart(accepted));
                    if (!IsDisposed) Report(result);
                    return;
                }

                log("Codex recovery check started");
                primary.Text = "检查中…";
                cancel.Text = "取消";
                message.Text = "正在检查 Codex 桌面端和运行中的任务…";
                var check = System.Threading.Tasks.Task.Run(() => inspect());
                var completed = await System.Threading.Tasks.Task.WhenAny(check, System.Threading.Tasks.Task.Delay(checkTimeout));
                if (IsDisposed) return;
                if (completed != check)
                {
                    log("Codex recovery check timed out");
                    Report("检查超时，未重启 Codex。请点「重新检查」。");
                    return;
                }
                var snapshot = await check;
                if (snapshot.Tasks == null)
                {
                    log("Codex recovery check unavailable");
                    Report(snapshot.Message);
                    return;
                }
                var tasks = snapshot.Tasks;
                message.Text = tasks.Count == 0
                    ? "未发现正在运行的 Codex 任务。确认后将重新打开 Codex 并接入 AgentRelay。"
                    : "以下 Codex 任务可能仍在运行。重启会中断正在执行的任务，请先确认可以中断。";
                list.Items.AddRange(tasks.Select(task => (object)task.Label).ToArray());
                if (tasks.Count == 0) list.Items.Add("未发现运行中的任务");
                primary.Text = "确认重启";
                reviewed = snapshot;
                log("Codex recovery ready for confirmation");
            }
            catch (Exception error)
            {
                log("Codex recovery " + (restarting ? "restart" : "check") + " failed: " + error.GetType().Name);
                if (!IsDisposed) Report(restarting ? "重启结果未确认，请重新检查。" : "检查遇到异常，未重启 Codex。请重新检查。");
            }
            finally
            {
                restarting = false;
                if (!IsDisposed)
                {
                    cancel.Enabled = true;
                    primary.Enabled = true;
                    ActiveControl = cancel;
                }
            }
        }
    }

    internal static string BuildCodexDesktopArguments(string script, string action, string instance, string dataDirectory)
    {
        var arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + RecoveryQuote(script) + " -Action " + action;
        if (!String.IsNullOrWhiteSpace(instance)) arguments += " -ExpectedInstance " + instance;
        if (!String.IsNullOrWhiteSpace(dataDirectory)) arguments += " -DataDirectory " + RecoveryQuote(dataDirectory);
        return arguments;
    }

    private Dictionary<string, object> RunCodexDesktop(string action, string instance = null)
    {
        var script = Path.Combine(root, "tools", "windows", "CodexDesktop.ps1");
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(script) || !File.Exists(powershell)) return null;
        string dataDirectory = null;
        try { dataDirectory = ResolveGatewayDataDirectory(root); }
        catch (Exception error) { WriteTrayDiagnostic("Codex data directory unavailable: " + error.GetType().Name); }
        var arguments = BuildCodexDesktopArguments(script, action, instance, dataDirectory);
        // A restart helper may be waiting for graceful Desktop shutdown. Let it finish even on a timeout.
        return ReadRecoveryProcess(powershell, arguments, action == "Restart" ? 60000 : 12000, true);
    }

    private Dictionary<string, object> ReadRecoveryProcess(string executable, string arguments, int timeout, bool stopOnTimeout)
    {
        const int maxReply = 256 * 1024;
        try
        {
            var info = new ProcessStartInfo(executable, arguments)
            {
                WorkingDirectory = root, UseShellExecute = false, CreateNoWindow = true,
                RedirectStandardOutput = true, RedirectStandardError = true, StandardOutputEncoding = Encoding.UTF8
            };
            using (var process = Process.Start(info))
            {
                if (process == null) return null;
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(timeout))
                {
                    if (stopOnTimeout && !process.HasExited) process.Kill();
                    return null;
                }
                if (!output.Wait(1000) || !errors.Wait(1000) || output.Result.Length > maxReply) return null;
                return new JavaScriptSerializer { MaxJsonLength = maxReply }.Deserialize<Dictionary<string, object>>(output.Result.Trim());
            }
        }
        catch (System.ComponentModel.Win32Exception) { return null; }
        catch (IOException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (ArgumentException) { return null; }
        catch (AggregateException) { return null; }
    }

    private static string RecoveryField(Dictionary<string, object> map, string key)
    {
        object value;
        return map != null && map.TryGetValue(key, out value) ? value as string ?? "" : "";
    }

    private static string RecoveryQuote(string value)
    {
        if (value == null || value.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0) throw new ArgumentException("无效的参数路径。");
        var result = new StringBuilder("\"");
        var slashes = 0;
        foreach (var c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); slashes = 0; continue; }
            result.Append('\\', slashes); slashes = 0; result.Append(c);
        }
        result.Append('\\', slashes * 2);
        result.Append('"');
        return result.ToString();
    }
}
