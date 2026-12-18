using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed partial class TrayManager
{
    private ToolStripMenuItem antigravityToggle;
    private AntigravitySwitchState antigravityState;
    private bool antigravityBusy;
    private bool antigravityRefreshing;
    private int antigravityVersion;
    private System.Windows.Forms.Timer antigravityUpgradeTimer;

    private const string AntigravityLabel = "让手机控制 Antigravity";
    private const string AntigravityDescription = "允许已配对的 AgentRelay 手机访问此 Windows 用户的所有 Antigravity 项目和本地对话。";

    private void AddAntigravityControl(ContextMenuStrip menu)
    {
        antigravityToggle = new ToolStripMenuItem(AntigravityLabel)
        {
            Enabled = false,
            ToolTipText = AntigravityDescription
        };
        antigravityToggle.Click += (_, __) => ToggleAntigravity();
        menu.Items.Insert(menu.Items.IndexOf(openLogs) + 1, antigravityToggle);
        menu.Opening += (_, __) => RefreshAntigravity();
        RefreshAntigravity();
        antigravityUpgradeTimer = new System.Windows.Forms.Timer { Interval = 10000 };
        antigravityUpgradeTimer.Tick += (_, __) => RefreshInstalledAntigravityRuntime();
        dispatcher.Disposed += (_, __) => antigravityUpgradeTimer.Dispose();
        antigravityUpgradeTimer.Start();
    }

    private void RefreshInstalledAntigravityRuntime()
    {
        if (antigravityBusy || antigravityRefreshing || busy || owned == null || owned.HasExited) return;
        antigravityUpgradeTimer.Stop();
        QueueTrayWork(_ =>
        {
            var retry = true;
            try
            {
                // The outgoing updater keeps the marker until it has validated
                // the new gateway or rolled back the installed files.
                if (Probe().IsGateway &&
                    !File.Exists(Path.Combine(ResolveGatewayDataDirectory(root), "gateway-restart-notice.json")))
                {
                    var result = RunAntigravitySetup(root, "Refresh", WriteTrayDiagnostic);
                    if (result != null)
                    {
                        var report = new JavaScriptSerializer { MaxJsonLength = 16384 }
                            .Deserialize<Dictionary<string, object>>(result);
                        object pending;
                        retry = report == null || (report.TryGetValue("pending", out pending) && Equals(pending, true));
                    }
                }
            }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            catch (ArgumentException) { }
            catch (InvalidOperationException) { }
            OnUi(() => { antigravityUpgradeTimer.Interval = retry ? 30000 : 300000; antigravityUpgradeTimer.Start(); });
        });
    }

    private void RefreshAntigravity()
    {
        if (antigravityBusy || antigravityRefreshing) return;
        antigravityRefreshing = true;
        var version = antigravityVersion;
        QueueTrayWork(_ =>
        {
            var state = GetAntigravityState(root, WriteTrayDiagnostic);
            OnUi(() =>
            {
                antigravityRefreshing = false;
                if (version == antigravityVersion) ApplyAntigravityState(state);
            });
        });
    }

    private void ToggleAntigravity()
    {
        if (antigravityBusy || busy || applyingUpdate || recoveryBusy || antigravityState == null) return;
        var action = antigravityState.NextAction;
        antigravityBusy = true;
        antigravityVersion++;
        antigravityToggle.Enabled = false;
        antigravityToggle.Text = AntigravityLabel + "（正在处理）";
        QueueTrayWork(_ =>
        {
            var result = RunAntigravitySetup(root, action, WriteTrayDiagnostic);
            var state = GetAntigravityState(root, WriteTrayDiagnostic);
            OnUi(() =>
            {
                antigravityBusy = false;
                ApplyAntigravityState(state);
                Refresh();
                var expected = action == "Enable" ? CheckState.Checked : CheckState.Unchecked;
                if (result == null || state == null || state.CheckState != expected)
                {
                    var message = action == "Enable"
                        ? "Antigravity 尚未成功开启。请检查它是否已安装并运行，或检查原有配置后再试。"
                        : "Antigravity 清理尚未完成。请再次点开关重试。";
                    icon.ShowBalloonTip(4000, "AgentRelay", message, ToolTipIcon.Warning);
                }
            });
        });
    }

    private void ApplyAntigravityState(AntigravitySwitchState state)
    {
        antigravityState = state;
        antigravityToggle.Text = AntigravityLabel;
        antigravityToggle.Enabled = state != null;
        antigravityToggle.CheckState = state == null ? CheckState.Unchecked : state.CheckState;
        antigravityToggle.ToolTipText = state == null ? "暂时无法读取 Antigravity 状态。" :
            state.CheckState == CheckState.Indeterminate ? "清理尚未完成，点击可重试。" : AntigravityDescription;
    }

    internal sealed class AntigravitySwitchState
    {
        public CheckState CheckState;
        public string NextAction;
    }

    internal static AntigravitySwitchState ParseAntigravityState(string response)
    {
        try
        {
            var fields = new JavaScriptSerializer { MaxJsonLength = 16384 }
                .Deserialize<Dictionary<string, object>>(response);
            object enabled, registered, scope;
            if (fields == null || !fields.TryGetValue("enabled", out enabled) || !(enabled is bool)
                || !fields.TryGetValue("registered", out registered) || !(registered is bool)
                || !fields.TryGetValue("scope", out scope)) return null;

            if (Equals(scope, "global") && (bool)enabled && (bool)registered)
                return new AntigravitySwitchState { CheckState = CheckState.Checked, NextAction = "Disable" };
            if (Equals(scope, "project") && (bool)enabled && (bool)registered)
                return new AntigravitySwitchState { CheckState = CheckState.Unchecked, NextAction = "Enable" };
            if ((bool)registered && (Equals(scope, "global") || Equals(scope, "project")))
                return new AntigravitySwitchState { CheckState = CheckState.Indeterminate, NextAction = "Disable" };
            if (!(bool)enabled && !(bool)registered && scope == null)
                return new AntigravitySwitchState { CheckState = CheckState.Unchecked, NextAction = "Enable" };
        }
        catch (ArgumentException) { }
        catch (InvalidOperationException) { }
        return null;
    }

    internal static AntigravitySwitchState GetAntigravityState(string installFolder, Action<string> diagnostic = null)
    {
        var output = RunAntigravitySetup(installFolder, "Status", diagnostic);
        return output == null ? null : ParseAntigravityState(output);
    }

    private static void ReportAntigravitySetupFailure(Action<string> diagnostic, string action, string details)
    {
        if (diagnostic == null) return;
        try { diagnostic("Antigravity " + action + ": " + details); }
        catch { /* Diagnostics must not turn a recoverable helper failure into a tray crash. */ }
    }

    internal static string RunAntigravitySetup(string installFolder, string action, Action<string> diagnostic = null)
    {
        if (action != "Status" && action != "Enable" && action != "Disable" && action != "Refresh")
            throw new ArgumentOutOfRangeException("action");
        var script = Path.Combine(installFolder, "tools", "antigravity", "windows-setup.ps1");
        if (!File.Exists(script)) return null;
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
            "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(powershell)) return null;

        try
        {
            var info = new ProcessStartInfo(powershell, "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File \"" +
                script + "\" -Global -Action " + action)
            {
                WorkingDirectory = installFolder,
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8,
                StandardErrorEncoding = Encoding.UTF8
            };
            using (var process = Process.Start(info))
            {
                if (process == null) return null;
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(action == "Status" ? 6000 : 60000))
                {
                    if (!process.HasExited) process.Kill();
                    // Observe both reads after killing the helper instead of abandoning
                    // asynchronous read exceptions or retaining its redirected handles.
                    if (process.WaitForExit(3000))
                    {
                        output.GetAwaiter().GetResult();
                        var timeoutErrors = errors.GetAwaiter().GetResult();
                        ReportAntigravitySetupFailure(diagnostic, action, "timed out. " + timeoutErrors);
                    }
                    else ReportAntigravitySetupFailure(diagnostic, action, "timed out; helper did not exit after termination.");
                    return null;
                }
                // Config writes restore their original bytes on failure. A wedged helper
                // must not hold the tray operation lock forever.
                process.WaitForExit();
                var errorText = errors.GetAwaiter().GetResult();
                var outputText = output.GetAwaiter().GetResult().Trim();
                if (process.ExitCode != 0)
                {
                    ReportAntigravitySetupFailure(diagnostic, action, "exit " + process.ExitCode + ". " + errorText);
                    return null;
                }
                if (!String.IsNullOrWhiteSpace(errorText)) ReportAntigravitySetupFailure(diagnostic, action, errorText);
                return outputText;
            }
        }
        catch (Win32Exception error) { ReportAntigravitySetupFailure(diagnostic, action, error.Message); return null; }
        catch (IOException error) { ReportAntigravitySetupFailure(diagnostic, action, error.Message); return null; }
        catch (UnauthorizedAccessException error) { ReportAntigravitySetupFailure(diagnostic, action, error.Message); return null; }
        catch (InvalidOperationException error) { ReportAntigravitySetupFailure(diagnostic, action, error.Message); return null; }
    }
}
