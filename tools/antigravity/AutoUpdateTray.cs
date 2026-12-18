using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed partial class TrayManager
{
    private static readonly TimeSpan UpdateInterval = TimeSpan.FromMinutes(15);
    private ToolStripMenuItem updateToggle;
    private ToolStripMenuItem lastUpdate;
    private System.Windows.Forms.Timer updateTimer;
    private DateTime nextUpdateCheck;
    // Unsigned private builds cannot opt into unattended execution.
    private bool autoUpdate;
    private bool checkingUpdate;
    private bool applyingUpdate;

    private static string UpdateStateDirectory
    {
        get
        {
            return Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DeskDuo", "Updates");
        }
    }

    private static string UpdateScript(string folder)
    {
        return Path.Combine(folder, "tools", "windows", "AgentRelayUpdate.ps1");
    }

    private void AddAutoUpdateControl(ContextMenuStrip menu)
    {
        autoUpdate = ReadUpdatePreference();
        updateToggle = new ToolStripMenuItem("自动更新") { Checked = autoUpdate, Enabled = File.Exists(UpdateScript(root)), ToolTipText = "自动安装当前用户私有更新目录中的新版。" };
        updateToggle.Click += (_, __) => ToggleAutoUpdate();
        lastUpdate = new ToolStripMenuItem() { Enabled = false };
        // Keep the options next to the other Windows manager setup entries.
        menu.Items.Insert(menu.Items.IndexOf(exit), lastUpdate);
        menu.Items.Insert(menu.Items.IndexOf(lastUpdate), updateToggle);
        menu.Opening += (_, __) => RefreshUpdateLabel();
        RefreshUpdateLabel();

        nextUpdateCheck = DateTime.UtcNow.AddSeconds(15);
        updateTimer = new System.Windows.Forms.Timer { Interval = 5000 };
        updateTimer.Tick += (_, __) => CheckForUpdate();
        updateTimer.Start();
    }

    private void DisposeAutoUpdateControl()
    {
        if (updateTimer != null) updateTimer.Dispose();
    }

    private static Dictionary<string, object> ReadUpdateJson(string filename, string directory = null)
    {
        try
        {
            var info = new FileInfo(Path.Combine(directory ?? UpdateStateDirectory, filename));
            if (!info.Exists || info.Length > 16384) return null;
            return new JavaScriptSerializer { MaxJsonLength = 16384 }
                .Deserialize<Dictionary<string, object>>(File.ReadAllText(info.FullName));
        }
        catch (IOException) { return null; }
        catch (UnauthorizedAccessException) { return null; }
        catch (InvalidOperationException) { return null; }
        catch (ArgumentException) { return null; }
    }

    private static bool ReadUpdatePreference(string directory = null)
    {
        var preference = Path.Combine(directory ?? UpdateStateDirectory, "settings.json");
        if (!File.Exists(preference)) return true;
        var fields = ReadUpdateJson("settings.json", directory);
        object enabled;
        // A damaged saved preference must not switch an opted-out user back on.
        return fields != null && fields.TryGetValue("enabled", out enabled) && Equals(enabled, true);
    }

    private static void WriteUpdatePreference(bool enabled)
    {
        var directory = UpdateStateDirectory;
        Directory.CreateDirectory(directory);
        var file = Path.Combine(directory, "settings.json");
        var temporary = Path.Combine(directory, "settings-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            File.WriteAllText(temporary, enabled ? "{\"enabled\":true}" : "{\"enabled\":false}", new UTF8Encoding(false));
            if (File.Exists(file)) File.Replace(temporary, file, null);
            else File.Move(temporary, file);
        }
        finally
        {
            if (File.Exists(temporary)) File.Delete(temporary);
        }
    }

    private void ToggleAutoUpdate()
    {
        if (applyingUpdate) return;
        try
        {
            WriteUpdatePreference(!autoUpdate);
            autoUpdate = !autoUpdate;
            updateToggle.Checked = autoUpdate;
            if (autoUpdate) nextUpdateCheck = DateTime.UtcNow;
        }
        catch (IOException)
        {
            icon.ShowBalloonTip(4000, "AgentRelay", "暂时无法保存自动更新设置。", ToolTipIcon.Warning);
        }
        catch (UnauthorizedAccessException)
        {
            icon.ShowBalloonTip(4000, "AgentRelay", "暂时无法保存自动更新设置。", ToolTipIcon.Warning);
        }
    }

    private static System.Version ComparableVersion(System.Version value)
    {
        if (value == null) return null;
        return new System.Version(
            value.Major,
            value.Minor,
            value.Build < 0 ? 0 : value.Build,
            value.Revision < 0 ? 0 : value.Revision);
    }

    private void RefreshUpdateLabel()
    {
        var currentVersion = CurrentInstalledVersion();
        System.Version installedVersion;
        var hasInstalledVersion = System.Version.TryParse(currentVersion, out installedVersion);
        var fields = ReadUpdateJson("status.json");
        object version, value;
        DateTimeOffset when;
        System.Version parsedVersion;
        if (fields != null && fields.TryGetValue("lastUpdatedVersion", out version)
            && System.Version.TryParse(version as string, out parsedVersion)
            && fields.TryGetValue("lastUpdatedAt", out value)
            && DateTimeOffset.TryParse(value as string, CultureInfo.InvariantCulture, DateTimeStyles.None, out when)
            && (!hasInstalledVersion || ComparableVersion(parsedVersion) >= ComparableVersion(installedVersion)))
        {
            lastUpdate.Text = "上次更新：" + parsedVersion + " · " +
                when.ToLocalTime().ToString("yyyy-MM-dd HH:mm", CultureInfo.InvariantCulture);
        }
        else if (!String.IsNullOrEmpty(currentVersion))
        {
            lastUpdate.Text = "当前版本：v" + currentVersion + "（本机安装）";
        }
        else
        {
            lastUpdate.Text = "上次更新：暂无";
        }
    }

    private static string UpdaterPathArgument(string value)
    {
        var normalized = value.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
        if (normalized.Length == 0 || normalized.IndexOfAny(new[] { '"', '\r', '\n', '\0' }) >= 0)
            throw new ArgumentException("Invalid updater path.");
        return "\"" + normalized + "\"";
    }

    internal static ProcessStartInfo UpdateProcessInfo(string folder, string action, int trayPid, int gatewayPid, string data)
    {
        if (action != "Check" && action != "Apply") throw new ArgumentOutOfRangeException("action");
        var script = UpdateScript(folder);
        var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
            "WindowsPowerShell", "v1.0", "powershell.exe");
        if (!File.Exists(script) || !File.Exists(powershell)) return null;
        var arguments = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
            UpdaterPathArgument(script) + " -Action " + action + " -InstallRoot " + UpdaterPathArgument(folder);
        var checking = action == "Check";
        if (!checking)
        {
            if (trayPid <= 0 || gatewayPid <= 0) throw new ArgumentOutOfRangeException("gatewayPid");
            arguments += " -TrayPid " + trayPid.ToString(CultureInfo.InvariantCulture) +
                " -GatewayPid " + gatewayPid.ToString(CultureInfo.InvariantCulture) +
                " -ExpectedDataDir " + UpdaterPathArgument(data);
        }
        return new ProcessStartInfo(powershell, arguments)
        {
            WorkingDirectory = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = checking,
            RedirectStandardError = checking
        };
    }

    private static bool UpdateAvailable(string folder)
    {
        try
        {
            var info = UpdateProcessInfo(folder, "Check", 0, 0, null);
            if (info == null) return false;
            using (var process = Process.Start(info))
            {
                if (process == null) return false;
                var output = process.StandardOutput.ReadToEndAsync();
                var errors = process.StandardError.ReadToEndAsync();
                if (!process.WaitForExit(12000))
                {
                    if (!process.HasExited) process.Kill();
                    return false;
                }
                errors.GetAwaiter().GetResult();
                var reply = output.GetAwaiter().GetResult();
                if (process.ExitCode != 0 || reply.Length > 16384) return false;
                var fields = new JavaScriptSerializer { MaxJsonLength = 16384 }
                    .Deserialize<Dictionary<string, object>>(reply);
                object status;
                return fields != null && fields.TryGetValue("status", out status) && Equals(status, "available");
            }
        }
        catch (Win32Exception) { return false; }
        catch (IOException) { return false; }
        catch (UnauthorizedAccessException) { return false; }
        catch (InvalidOperationException) { return false; }
        catch (ArgumentException) { return false; }
    }

    private void CheckForUpdate()
    {
        if (!autoUpdate || checkingUpdate || applyingUpdate || busy || owned == null ||
            DateTime.UtcNow < nextUpdateCheck) return;
        checkingUpdate = true;
        nextUpdateCheck = DateTime.UtcNow + UpdateInterval;
        var gateway = owned;
        QueueTrayWork(_ =>
        {
            var available = UpdateAvailable(root);
            OnUi(() =>
            {
                checkingUpdate = false;
                RefreshUpdateLabel();
                if (!available || !autoUpdate || busy || !ReferenceEquals(owned, gateway) || gateway.HasExited) return;
                BeginUpdate(gateway.Id);
            });
        });
    }

    private void BeginUpdate(int gatewayPid)
    {
        Process updater;
        try
        {
            using (var self = Process.GetCurrentProcess())
            {
                var info = UpdateProcessInfo(root, "Apply", self.Id, gatewayPid, ResolveGatewayDataDirectory(root));
                if (info == null) return;
                updater = Process.Start(info);
            }
        }
        catch (Win32Exception) { return; }
        catch (IOException) { return; }
        catch (UnauthorizedAccessException) { return; }
        catch (InvalidOperationException) { return; }
        catch (ArgumentException) { return; }
        if (updater == null) return;
        applyingUpdate = true;
        busy = true;
        updateToggle.Enabled = false;
        start.Enabled = false;
        stop.Enabled = false;
        exit.Enabled = false;
        status.Text = "正在准备 AgentRelay 更新";
        QueueTrayWork(_ =>
        {
            // A successful upgrade replaces this tray. If the helper exits while
            // we are still here, resume ordinary service controls on this tray.
            using (updater) updater.WaitForExit();
            OnUi(() =>
            {
                applyingUpdate = false;
                busy = false;
                updateToggle.Enabled = true;
                exit.Enabled = true;
                RefreshUpdateLabel();
                Refresh();
            });
        });
    }
}

