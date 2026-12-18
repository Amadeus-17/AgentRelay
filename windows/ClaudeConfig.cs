using System;
using System.Collections;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;

// Local-only configuration. No credentials are read or written by this class.
internal sealed class ClaudeProject
{
    public string Id;
    public string Name;
    public string Cwd;
    public override string ToString() { return Name + "  ·  " + Cwd; }
}

internal sealed class ClaudeConfiguration
{
    internal const int MaxConfigBytes = 128 * 1024;
    internal const string DefaultProxy = "http://127.0.0.1:7890";
    internal bool Enabled;
    internal string Runtime = "native";
    internal string WslDistribution = "";
    internal string WslUser = "";
    internal string WslNodeExecutable = "";
    internal string Executable = "";
    internal string ClaudeHome = "";
    internal string Proxy = DefaultProxy;
    internal string PermissionMode = "default";
    internal readonly List<ClaudeProject> Projects = new List<ClaudeProject>();
    private Dictionary<string, object> fields = new Dictionary<string, object>();
    private string snapshot;

    internal static string ConfigPath(string dataDirectory)
    {
        if (!Path.IsPathRooted(dataDirectory)) throw new IOException("网关数据目录必须是绝对路径。");
        return Path.Combine(Path.GetFullPath(dataDirectory), "claude", "config.json");
    }

    private static string ReadSnapshot(string filename)
    {
        if (!File.Exists(filename)) return null;
        if (new FileInfo(filename).Length > MaxConfigBytes) throw new IOException("Claude 配置文件过大，请在电脑上检查。");
        return File.ReadAllText(filename, Encoding.UTF8);
    }

    internal static ClaudeConfiguration Load(string dataDirectory)
    {
        var config = new ClaudeConfiguration();
        config.snapshot = ReadSnapshot(ConfigPath(dataDirectory));
        if (config.snapshot == null) return config;
        var serializer = new JavaScriptSerializer { MaxJsonLength = MaxConfigBytes };
        config.fields = serializer.Deserialize<Dictionary<string, object>>(config.snapshot);
        if (config.fields == null) throw new IOException("Claude 配置不是 JSON 对象。");
        object value;
        if (config.fields.TryGetValue("enabled", out value))
        {
            if (!(value is bool)) throw new IOException("Claude 配置的 enabled 无效。");
            config.Enabled = (bool)value;
        }
        config.Executable = StringField(config.fields, "executable");
        config.ClaudeHome = StringField(config.fields, "claudeHome");
        var proxy = StringField(config.fields, "proxy");
        if (!String.IsNullOrWhiteSpace(proxy)) config.Proxy = proxy.Trim();
        var runtime = StringField(config.fields, "runtime");
        if (runtime.Length > 0) config.Runtime = runtime;
        if (config.Runtime != "native" && config.Runtime != "wsl") throw new IOException("Claude 运行环境无效。");
        if (config.fields.TryGetValue("wsl", out value))
        {
            var wsl = value as Dictionary<string, object>;
            if (wsl == null) throw new IOException("Claude WSL 设置必须是 JSON 对象。");
            config.WslDistribution = StringField(wsl, "distribution");
            config.WslUser = StringField(wsl, "user");
            config.WslNodeExecutable = StringField(wsl, "nodeExecutable");
        }
        var permission = StringField(config.fields, "defaultPermissionMode");
        if (permission.Length > 0) config.PermissionMode = permission;
        if (!ValidMode(config.PermissionMode)) throw new IOException("Claude 默认权限设置无效。");
        if (config.fields.TryGetValue("projects", out value))
        {
            var entries = value as IList;
            if (entries == null || entries.Count > 64) throw new IOException("Claude 项目列表无效或超过 64 项。");
            foreach (var raw in entries)
            {
                var entry = raw as Dictionary<string, object>;
                if (entry == null) throw new IOException("Claude 项目记录无效。");
                config.Projects.Add(new ClaudeProject { Id = StringField(entry, "id"), Name = StringField(entry, "name"), Cwd = StringField(entry, "cwd") });
            }
        }
        return config;
    }

    private static string StringField(Dictionary<string, object> map, string key)
    {
        object value;
        if (!map.TryGetValue(key, out value)) return "";
        if (!(value is string)) throw new IOException("Claude 配置字段 " + key + " 必须是文本。");
        return (string)value;
    }

    internal static bool ValidMode(string mode)
    {
        return mode == "default" || mode == "acceptEdits" || mode == "plan";
    }

    internal bool IsWsl { get { return Runtime == "wsl"; } }

    internal bool ValidProxy()
    {
        var match = Regex.Match(Proxy ?? "", @"\Ahttp://(127\.0\.0\.1|localhost|\[::1\]):([1-9][0-9]{0,4})/?\z", RegexOptions.IgnoreCase);
        return match.Success && Int32.Parse(match.Groups[2].Value) <= 65535 && (!IsWsl ||
            match.Groups[1].Value != "[::1]" && match.Groups[2].Value == "7890");
    }

    internal static bool ValidWslDistribution(string value)
    {
        return value != null && Regex.IsMatch(value, @"\A[A-Za-z0-9][A-Za-z0-9_. -]{0,127}\z") && value == value.Trim();
    }

    internal static bool ValidWslUser(string value)
    {
        return value != null && Regex.IsMatch(value, @"\A[A-Za-z_][A-Za-z0-9_.-]{0,63}\$?\z");
    }

    // Linux paths stay case-sensitive and are never resolved on the Windows host.
    // Reject dot components rather than collapsing through a possible Linux symlink.
    internal static bool ValidLinuxPath(string value)
    {
        if (String.IsNullOrWhiteSpace(value) || value.Length > 4096 || !value.StartsWith("/", StringComparison.Ordinal) ||
            value.StartsWith("//", StringComparison.Ordinal) || value.IndexOf('\\') >= 0 || value.Any(Char.IsControl)) return false;
        return !value.Split('/').Any(part => part == "." || part == "..");
    }

    internal static string LinuxPath(string value)
    {
        if (!ValidLinuxPath(value)) throw new IOException("请填写 WSL 内的 Linux 绝对路径，不使用 ~、Windows 路径或 . / .. 路径段。");
        return value.TrimEnd('/').Length == 0 ? "/" : value.TrimEnd('/');
    }

    internal static bool ValidLinuxExecutable(string value)
    {
        return ValidLinuxPath(value) && !Regex.IsMatch(value, @"\.(exe|cmd|bat|ps1)\z", RegexOptions.IgnoreCase);
    }

    internal void ValidateWslIdentity()
    {
        if (!ValidWslDistribution(WslDistribution)) throw new IOException("请填写明确的 WSL 发行版名称，例如 Ubuntu-24.04。");
        if (!ValidWslUser(WslUser)) throw new IOException("请填写运行 Claude Desktop 的 Linux 用户名，不能留空。");
        if (WslNodeExecutable.Length > 0 && !ValidLinuxExecutable(WslNodeExecutable))
            throw new IOException("Node 路径必须是 WSL 内的 Linux 绝对路径，例如 /usr/bin/node。");
    }

    internal static bool ValidExecutable(string file)
    {
        return ExecutablePathAllowed(file) && File.Exists(file);
    }

    private static bool ExecutablePathAllowed(string file)
    {
        if (String.IsNullOrWhiteSpace(file) || !Path.IsPathRooted(file) || file.IndexOfAny(new[] { '\0', '\r', '\n', '"' }) >= 0)
            return false;
        return String.Equals(Path.GetExtension(file), ".exe", StringComparison.OrdinalIgnoreCase) ||
            String.Equals(Path.GetFileName(file), "cli.js", StringComparison.OrdinalIgnoreCase);
    }

    internal static string DiscoverExecutable()
    {
        var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
        var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
        var candidates = new List<string>();
        if (!String.IsNullOrEmpty(home)) candidates.Add(Path.Combine(home, ".local", "bin", "claude.exe"));
        var path = Environment.GetEnvironmentVariable("PATH") ?? "";
        foreach (var raw in path.Split(Path.PathSeparator))
        {
            var directory = raw.Trim().Trim('"');
            if (directory.Length == 0 || !Path.IsPathRooted(directory)) continue;
            try { candidates.Add(Path.Combine(directory, "claude.exe")); } catch (ArgumentException) { }
        }
        if (!String.IsNullOrEmpty(appData))
        {
            candidates.Add(Path.Combine(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"));
            candidates.Add(Path.Combine(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"));
        }
        foreach (var candidate in candidates)
        {
            try { if (ValidExecutable(candidate)) return Path.GetFullPath(candidate); }
            catch (ArgumentException) { }
            catch (NotSupportedException) { }
        }
        return "";
    }

    internal string ResolveExecutable()
    {
        if (IsWsl) return Executable.Length == 0 || ValidLinuxExecutable(Executable) ? Executable : "";
        return Executable.Length == 0 ? DiscoverExecutable() : ValidExecutable(Executable) ? Path.GetFullPath(Executable) : "";
    }

    internal void Save(string dataDirectory)
    {
        if (!ValidMode(PermissionMode)) throw new IOException("请选择有效的默认权限。");
        if (Runtime != "native" && Runtime != "wsl") throw new IOException("请选择 Windows 本机或 WSL 运行环境。");
        if (IsWsl)
        {
            ValidateWslIdentity();
            if (Executable.Length > 0 && !ValidLinuxExecutable(Executable))
                throw new IOException("Claude 程序必须是 WSL 内的 Linux 绝对路径，不能使用 Windows .exe 或命令参数。");
            if (ClaudeHome.Length > 0) throw new IOException("WSL 隔离模式统一使用当前 Linux 用户的 ~/.claude。");
        }
        else
        {
            if (Executable.Length > 0 && (!ExecutablePathAllowed(Executable) || Enabled && !File.Exists(Executable)))
                throw new IOException("请选择存在的 claude.exe 或官方 npm 包中的 cli.js，不能填命令参数或 .cmd/.bat。");
            if (ClaudeHome.Length > 0 && (!Path.IsPathRooted(ClaudeHome) || Enabled && !Directory.Exists(ClaudeHome)))
                throw new IOException("自定义 Claude 配置目录必须是已有的绝对目录。");
        }
        if (Projects.Count > 64) throw new IOException("最多允许 64 个项目。");
        var ids = new HashSet<string>(StringComparer.Ordinal);
        var directories = new HashSet<string>(IsWsl ? StringComparer.Ordinal : StringComparer.OrdinalIgnoreCase);
        foreach (var project in Projects)
        {
            if (!Regex.IsMatch(project.Id ?? "", @"\A[a-zA-Z0-9_-]{1,80}\z") || !ids.Add(project.Id))
                throw new IOException("Claude 项目标识无效或重复。");
            if (String.IsNullOrWhiteSpace(project.Name) || project.Name.Length > 200)
                throw new IOException("Claude 项目名称必须为 1–200 字符。");
            if (IsWsl) project.Cwd = LinuxPath(project.Cwd);
            else
            {
                if (!Path.IsPathRooted(project.Cwd ?? "") || Enabled && !Directory.Exists(project.Cwd))
                    throw new IOException("项目目录不存在：" + project.Cwd);
                project.Cwd = Path.GetFullPath(project.Cwd).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                // Preserve a drive/volume root after normalization.
                if (project.Cwd.Length == 0 || project.Cwd.EndsWith(":")) project.Cwd += Path.DirectorySeparatorChar;
            }
            if (!directories.Add(project.Cwd)) throw new IOException("项目目录重复：" + project.Cwd);
        }
        if (Enabled && !ValidProxy()) throw new IOException("启用 Claude 前请填写本机代理。WSL 隔离包装使用 127.0.0.1:7890。");
        if (Enabled && !IsWsl && (Projects.Count == 0 || ResolveExecutable().Length == 0))
            throw new IOException("启用前请选择至少一个项目，并安装或选择 Claude CLI。");
        var filename = ConfigPath(dataDirectory);
        if (!String.Equals(ReadSnapshot(filename), snapshot, StringComparison.Ordinal))
            throw new IOException("配置已在另一处修改。请关闭并重新打开设置，再保存。");
        var next = new Dictionary<string, object>(fields);
        next["enabled"] = Enabled;
        next["runtime"] = Runtime;
        next["defaultPermissionMode"] = PermissionMode;
        if (Executable.Length == 0) next.Remove("executable"); else next["executable"] = IsWsl ? LinuxPath(Executable) : Path.GetFullPath(Executable);
        if (ClaudeHome.Length == 0) next.Remove("claudeHome"); else next["claudeHome"] = Path.GetFullPath(ClaudeHome);
        next["proxy"] = Proxy;
        if (IsWsl)
        {
            object previous;
            var wsl = fields.TryGetValue("wsl", out previous) && previous is Dictionary<string, object>
                ? new Dictionary<string, object>((Dictionary<string, object>)previous) : new Dictionary<string, object>();
            wsl["distribution"] = WslDistribution;
            wsl["user"] = WslUser;
            if (WslNodeExecutable.Length == 0) wsl.Remove("nodeExecutable"); else wsl["nodeExecutable"] = LinuxPath(WslNodeExecutable);
            next["wsl"] = wsl;
        }
        next["projects"] = Projects.Select(project => (object)new Dictionary<string, object> {
            { "id", project.Id }, { "name", project.Name }, { "cwd", project.Cwd }
        }).ToArray();
        var json = new JavaScriptSerializer { MaxJsonLength = MaxConfigBytes }.Serialize(next);
        if (Encoding.UTF8.GetByteCount(json) > MaxConfigBytes) throw new IOException("Claude 配置文件过大。");
        Directory.CreateDirectory(Path.GetDirectoryName(filename));
        var temporary = filename + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            File.WriteAllText(temporary, json + Environment.NewLine, new UTF8Encoding(false));
            if (File.Exists(filename)) File.Replace(temporary, filename, null); else File.Move(temporary, filename);
            fields = next;
            snapshot = ReadSnapshot(filename);
        }
        finally { if (File.Exists(temporary)) File.Delete(temporary); }
    }
}
