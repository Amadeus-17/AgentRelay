using Microsoft.Win32;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.Linq;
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
    private bool recoveryBusy;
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
                    var inspection = RunCodexDesktop("Inspect");
                    OnUi(() =>
                    {
                        inspectingDesktop = false;
                        desktopCanRestart = recoveryNeeded && RecoveryField(inspection, "status") == "running";
                        if (desktopCanRestart) codexStatus.Text = "○ Codex：未接入";
                        UpdateRecoveryMenuItem();
                    });
                });
            }
        }
        UpdateRecoveryMenuItem();
    }

    private void UpdateRecoveryMenuItem()
    {
        restartCodex.Available = recoveryNeeded && desktopCanRestart;
        restartCodex.Enabled = !recoveryBusy;
    }

    private void BeginCodexRecovery()
    {
        if (recoveryBusy || !recoveryNeeded) return;
        recoveryBusy = true;
        UpdateRecoveryMenuItem();
        QueueTrayWork(_ =>
        {
            var inspected = RunCodexDesktop("Inspect");
            var state = RecoveryField(inspected, "status");
            var instance = RecoveryField(inspected, "instance");
            var startedAt = RecoveryField(inspected, "startedAt");
            var valid = state == "running" && Regex.IsMatch(instance, "^[0-9a-f]{64}$") &&
                Regex.IsMatch(startedAt, "^[0-9-]{10}T[0-9:.]{8,18}Z$");
            var tasks = valid ? ReadDesktopTasks(startedAt) : null;
            OnUi(() =>
            {
                if (!recoveryNeeded || state == "ready") { FinishCodexRecovery(null); return; }
                if (!valid) { FinishCodexRecovery("无法确认当前的 Codex Desktop 进程，请稍后再试。"); return; }
                if (tasks == null) { FinishCodexRecovery("无法核实 Codex Desktop 正在运行的任务。请稍后重试。"); return; }
                if (!ConfirmCodexRecovery(tasks)) { FinishCodexRecovery(null); return; }
                RestartConfirmedDesktop(instance, startedAt, tasks);
            });
        });
    }

    private void RestartConfirmedDesktop(string instance, string startedAt, List<RecoveryTask> accepted)
    {
        QueueTrayWork(_ =>
        {
            string message = null;
            if (!Probe().DesktopReady)
            {
                var current = ReadDesktopTasks(startedAt);
                if (current == null) message = "无法重新核实运行中的任务。请重新查看任务后再确认。";
                else if (current.GroupBy(task => task.Key).Any(group => group.Count() > accepted.Count(task => task.Key == group.Key)))
                    message = "确认期间有新的 Codex Desktop 任务开始。请重新查看任务后再确认。";
                else
                {
                    var reply = RunCodexDesktop("Restart", instance);
                    var state = RecoveryField(reply, "status");
                    if (state == "changed") message = "Codex Desktop 状态已变化。请重新查看后再操作。";
                    else if (state != "restarted" && state != "ready") message = "未能完成 Codex Desktop 接入。请检查桌面窗口和托盘的连接状态。";
                }
            }
            OnUi(() => FinishCodexRecovery(message));
        });
    }

    private void FinishCodexRecovery(string message)
    {
        recoveryBusy = false;
        nextDesktopInspection = DateTime.MinValue;
        UpdateRecoveryMenuItem();
        Refresh();
        if (message != null) ShowRecoveryMessage(message);
    }

    private static void ShowRecoveryMessage(string message)
    {
        MessageBox.Show(message, "AgentRelay", MessageBoxButtons.OK, MessageBoxIcon.Information);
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

    private static bool ConfirmCodexRecovery(List<RecoveryTask> tasks)
    {
        using (var view = new Form
        {
            Text = "重启 Codex 并接入", StartPosition = FormStartPosition.CenterScreen,
            ClientSize = new Size(560, 340), MinimumSize = new Size(470, 330), MaximizeBox = false, MinimizeBox = false,
            ShowIcon = false, TopMost = true, AutoScaleMode = AutoScaleMode.Font
        })
        {
            var message = new Label { Location = new Point(15, 15), Size = new Size(530, 58), Anchor = AnchorStyles.Left | AnchorStyles.Top | AnchorStyles.Right,
                Text = tasks.Count == 0
                    ? "当前未发现正在运行的 Codex Desktop 任务。AgentRelay 会按 Windows 本机接入方式重新打开 Codex。"
                    : "以下是正在运行或可能仍在运行的 Codex Desktop 任务。重启可能中断这些任务。" };
            var list = new ListBox { Location = new Point(15, 77), Size = new Size(530, 210), IntegralHeight = false,
                Anchor = AnchorStyles.Left | AnchorStyles.Top | AnchorStyles.Right | AnchorStyles.Bottom };
            list.Items.AddRange(tasks.Select(task => (object)task.Label).ToArray());
            if (tasks.Count == 0) list.Items.Add("没有发现运行中的任务");
            var confirm = new Button { Text = "确认重启", DialogResult = DialogResult.OK, Size = new Size(100, 30),
                Location = new Point(335, 295), Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
            var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, Size = new Size(100, 30),
                Location = new Point(445, 295), Anchor = AnchorStyles.Right | AnchorStyles.Bottom };
            view.Controls.AddRange(new Control[] { message, list, confirm, cancel });
            view.CancelButton = cancel;
            view.AcceptButton = cancel;
            view.ActiveControl = cancel;
            return view.ShowDialog() == DialogResult.OK;
        }
    }

    private Dictionary<string, object> RunCodexDesktop(string action, string instance = null)
    {
        var script = Path.Combine(root, "tools", "windows", "CodexDesktop.ps1");
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(script) || !File.Exists(powershell)) return null;
        var arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " + RecoveryQuote(script) + " -Action " + action;
        if (instance != null) arguments += " -ExpectedInstance " + instance;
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

    private static string RecoveryQuote(string value) { return "\"" + value + "\""; }
}
