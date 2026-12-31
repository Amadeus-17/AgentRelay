using Microsoft.Win32;
using System;
using System.Collections;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.InteropServices;
using System.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Web.Script.Serialization;
using System.Xml;

namespace DeskDuoTray
{
    public sealed class SignatureCheckResult
    {
        public bool Trusted;
        public string SimpleName = "";
        public string Subject = "";
        public bool HasCodeSigningEku;
        public string StatusMessage = "";
    }

    public sealed class FileVersionSnapshot
    {
        public string ProductName = "";
        public string FileDescription = "";
        public string CompanyName = "";
        public string ProductVersion = "";
        public string FileVersion = "";
        public string OriginalFilename = "";
    }

    public sealed class AppxPackageRecord
    {
        public string PackageFamilyName = "";
        public string PackageFullName = "";
        public string Version = "";
        public string InstallLocation = "";
        public string ExecutablePath = "";
        public string Aumid = "";
        public string SignatureKind = "";
        public bool StatusOk;
    }

    public sealed class RunningProcessRecord
    {
        public int ProcessId;
        public string Name = "";
        public string ExecutablePath = "";
        public int SessionId;
    }

    public sealed class UninstallAppRecord
    {
        public string DisplayName = "";
        public string DisplayVersion = "";
        public string Publisher = "";
        public string InstallLocation = "";
        public string DisplayIcon = "";
        public string Source = "";
    }

    public sealed class DiscoveredPathEntry
    {
        public string Path = "";
        public string Source = "";
    }

    public sealed class AntigravityBridgeProbe
    {
        public bool Registered;
        public bool Enabled;
        public string Scope = "";
        public string ConfigPath = "";
        public bool SidecarRunning;
        public string SidecarHostPath = "";
        public string Note = "";
    }

    public sealed class LaunchProcessResult
    {
        public bool Ok;
        public int ProcessId;
        public string Error = "";
    }

    public sealed class DesktopBindingEnvironment
    {
        public Func<string, SignatureCheckResult> VerifyAuthenticode;
        public Func<string, FileVersionSnapshot> ReadFileVersion;
        public Func<string, List<AppxPackageRecord>> QueryAppxPackages;
        public Func<List<RunningProcessRecord>> QueryRunningProcesses;
        public Func<List<UninstallAppRecord>> ReadUninstallEntries;
        public Func<List<string>> ReadWslDistros;
        public Func<string, AntigravityBridgeProbe> ReadAntigravityBridgeStatus;
        public Func<string, List<DiscoveredPathEntry>> DiscoverStandardPaths;
        public Func<string, bool> CheckReparsePoint;
        public Func<ProcessStartInfo, LaunchProcessResult> StartProcess;
        public Func<string, string, LaunchProcessResult> ActivateAppx;
        public Func<DateTime> UtcNow;
        public bool SkipDefaultDiscovery;
    }

    public sealed class BindingEntry
    {
        public string Mode = "auto";
        public string Kind = "";
        public string PackageFamilyName = "";
        public string Aumid = "";
        public string ExecutablePath = "";
        public string VerifiedAt = "";
        public string DisplayVersion = "";
    }

    public sealed class DesktopBindingStore
    {
        public int Version = 1;
        public BindingEntry Codex = new BindingEntry();
        public BindingEntry Antigravity = new BindingEntry();
        public BindingEntry ClaudeDesktop = new BindingEntry();
        public Dictionary<string, object> RawFields = new Dictionary<string, object>();
    }

    public sealed class BindingStoreLoadResult
    {
        public DesktopBindingStore Store = new DesktopBindingStore();
        public bool FileExists;
        public bool IsCorrupt;
        public string ConfigPath = "";
        public string ConfigWarning;
    }

    public sealed class PathValidationResult
    {
        public bool Valid;
        public string NormalizedPath = "";
        public string Error = "";
        public string Code = "";
    }

    public sealed class VerificationOutcome
    {
        public bool Verified;
        public string App = "";
        public string Kind = "exe";
        public string NormalizedPath = "";
        public string PackageFamilyName = "";
        public string Aumid = "";
        public string ProductName = "";
        public string DisplayVersion = "";
        public string Publisher = "";
        public string VerificationLabel = "";
        public string VerificationError = "";
        public string ErrorCode = "";
    }

    public sealed class AppCandidate
    {
        public string Id = "";
        public string App = "";
        public string Kind = "exe";
        public string ProductName = "";
        public string Version = "";
        public string Source = "";
        public string Path = "";
        public string PackageFamilyName = "";
        public string Aumid = "";
        public bool Verified;
        public string VerificationLabel = "";
        public string VerificationError;
        public bool Running;

        public Dictionary<string, object> ToDictionary()
        {
            return new Dictionary<string, object>
            {
                { "id", Id },
                { "app", App },
                { "kind", Kind },
                { "productName", ProductName },
                { "version", Version },
                { "source", Source },
                { "path", Path },
                { "packageFamilyName", String.IsNullOrEmpty(PackageFamilyName) ? null : PackageFamilyName },
                { "aumid", String.IsNullOrEmpty(Aumid) ? null : Aumid },
                { "verified", Verified },
                { "verificationLabel", VerificationLabel },
                { "verificationError", String.IsNullOrEmpty(VerificationError) ? null : VerificationError },
                { "running", Running }
            };
        }
    }

    public static class DesktopBindings
    {
        public const int SchemaVersion = 1;
        public const int MaxConfigBytes = 128 * 1024;
        public const int MaxProviderStatusJsonChars = 256 * 1024;
        public const int MaxLocalSnapshotProjectionChars = 8 * 1024 * 1024;
        public const string BindingsFileName = "desktop-bindings.json";
        public const string CodexStoreFamilyName = "OpenAI.Codex_2p2nqsd0c76g0";
        public const string CodexStoreAumid = "OpenAI.Codex_2p2nqsd0c76g0!App";
        public const string ClaudeStoreFamilyName = "Claude_pzs8sxrjxfjjc";
        public const string ClaudeStoreAumid = "Claude_pzs8sxrjxfjjc!Claude";

        private static readonly DesktopBindingService DefaultService = new DesktopBindingService();

        public static string ConfigPath(string dataDirectory)
        {
            return DefaultService.ConfigPath(dataDirectory);
        }

        public static BindingStoreLoadResult LoadStore(string dataDirectory)
        {
            return DefaultService.LoadStore(dataDirectory);
        }

        public static Dictionary<string, object> ScanAll(string dataDirectory, string gatewayProviderStatusJson = null)
        {
            return DefaultService.ScanAll(dataDirectory, gatewayProviderStatusJson, true);
        }

        public static Dictionary<string, object> ScanAll(string dataDirectory, string gatewayProviderStatusJson, bool force)
        {
            return DefaultService.ScanAll(dataDirectory, gatewayProviderStatusJson, force);
        }

        public static string ScanAllJson(string dataDirectory, string gatewayProviderStatusJson = null)
        {
            return DefaultService.ScanAllJson(dataDirectory, gatewayProviderStatusJson, true);
        }

        public static string ScanAllJson(string dataDirectory, string gatewayProviderStatusJson, bool force)
        {
            return DefaultService.ScanAllJson(dataDirectory, gatewayProviderStatusJson, force);
        }

        public static void InvalidateScanCache(string dataDirectory = null)
        {
            DefaultService.InvalidateScanCache(dataDirectory);
        }

        public static string CompactGatewayProviderStatusJson(string rawSnapshotJson)
        {
            return DesktopBindingService.CompactGatewayProviderStatusJson(rawSnapshotJson);
        }

        public static Dictionary<string, object> VerifyTarget(Dictionary<string, object> request)
        {
            return DefaultService.VerifyTarget(request);
        }

        public static Dictionary<string, object> VerifyTarget(
            string app,
            string path,
            string kind = null,
            string packageFamilyName = null,
            string aumid = null,
            string claudeRuntime = null)
        {
            return DefaultService.VerifyTarget(app, path, kind, packageFamilyName, aumid, claudeRuntime);
        }

        public static Dictionary<string, object> SaveBinding(string dataDirectory, Dictionary<string, object> request)
        {
            return DefaultService.SaveBinding(dataDirectory, request);
        }

        public static Dictionary<string, object> ResetToAuto(string dataDirectory, string app)
        {
            return DefaultService.ResetToAuto(dataDirectory, app);
        }

        public static Dictionary<string, object> LaunchBoundApp(string dataDirectory, string app, string installRoot = null)
        {
            return DefaultService.LaunchBoundApp(dataDirectory, app, installRoot);
        }
    }

    public sealed class DesktopBindingService
    {
        private static readonly HashSet<string> BlockedScriptExtensions = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            ".cmd", ".bat", ".ps1", ".psm1", ".psd1", ".vbs", ".vbe",
            ".wsf", ".wsh", ".hta", ".com", ".scr", ".msc", ".msi",
            ".msp", ".pif", ".reg", ".jar", ".mjs", ".cjs"
        };

        private static readonly char[] ShellMetaChars = new[] { '"', ';', '|', '&', '>', '<', '`', '$', '\0', '\r', '\n', '\t' };

        private static readonly Regex OpenAiOrgPattern = new Regex(
            @"(?:^|,\s*)O=(?:""OpenAI(?: OpCo)?, (?:L\.L\.C\.|LLC)""|OpenAI)(?:,|$)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly HashSet<string> OpenAiSimpleNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "OpenAI",
            "OpenAI, L.L.C.",
            "OpenAI OpCo, LLC"
        };

        private static readonly Regex GoogleOrgPattern = new Regex(
            @"(?:^|,\s*)O=(?:""?Google(?: LLC| Inc\.?)?""?)(?:,|$)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly HashSet<string> GoogleSimpleNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "Google LLC",
            "Google Inc",
            "Google Inc."
        };

        private static readonly Regex AnthropicOrgPattern = new Regex(
            @"(?:^|,\s*)O=(?:""?Anthropic(?:, PBC| PBC)?""?)(?:,|$)",
            RegexOptions.Compiled | RegexOptions.IgnoreCase);

        private static readonly HashSet<string> AnthropicSimpleNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "Anthropic",
            "Anthropic PBC",
            "Anthropic, PBC"
        };

        private static readonly HashSet<string> CodexHelperOriginalNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase)
        {
            "chrome_proxy.exe",
            "chrome_pwa_launcher.exe",
            "elevated_tracing_service.exe",
            "elevation_service.exe",
            "codex-command-runner.exe",
            "codex-code-mode-host.exe",
            "codex-windows-sandbox-service.exe",
            "codex-windows-sandbox-setup.exe",
            "rg.exe",
            "node.exe"
        };

        private const int MaxFileMetadataCacheEntries = 256;
        private const int MaxHeavyDiscoveryCacheEntries = 32;
        private static readonly TimeSpan HeavyDiscoveryCacheTtl = TimeSpan.FromSeconds(120);

        private sealed class HeavyDiscoveryCacheEntry
        {
            public DateTime CachedAtUtc;
            public string ScannedAtIso = "";
            public string StoreStamp = "";
            public string ClaudeConfigStamp = "";
            public List<AppCandidate> CodexCandidates = new List<AppCandidate>();
            public List<AppCandidate> AntigravityCandidates = new List<AppCandidate>();
            public List<AppCandidate> ClaudeDesktopCandidates = new List<AppCandidate>();
            public List<AppCandidate> ClaudeCliCandidates = new List<AppCandidate>();
            public List<string> WslDistros = new List<string>();
        }

        private readonly DesktopBindingEnvironment env;
        private readonly object fileMetaCacheLock = new object();
        private readonly Dictionary<string, SignatureCheckResult> authenticodeCache = new Dictionary<string, SignatureCheckResult>(StringComparer.Ordinal);
        private readonly Queue<string> authenticodeCacheOrder = new Queue<string>();
        private readonly Dictionary<string, FileVersionSnapshot> fileVersionCache = new Dictionary<string, FileVersionSnapshot>(StringComparer.Ordinal);
        private readonly Queue<string> fileVersionCacheOrder = new Queue<string>();

        private readonly object scanCacheLock = new object();
        private readonly object discoveryGate = new object();
        private readonly Dictionary<string, HeavyDiscoveryCacheEntry> scanCache = new Dictionary<string, HeavyDiscoveryCacheEntry>(StringComparer.OrdinalIgnoreCase);

        public DesktopBindingService(DesktopBindingEnvironment environment = null)
        {
            env = environment ?? new DesktopBindingEnvironment();
        }

        public void InvalidateScanCache(string dataDirectory = null)
        {
            lock (scanCacheLock)
            {
                if (String.IsNullOrWhiteSpace(dataDirectory))
                {
                    scanCache.Clear();
                    return;
                }
                var dirKey = TryNormalizeDirectoryKey(dataDirectory);
                if (dirKey != null)
                    scanCache.Remove(dirKey);
            }
        }

        private DateTime NowUtc()
        {
            return env.UtcNow != null ? env.UtcNow().ToUniversalTime() : DateTime.UtcNow;
        }

        public string ConfigPath(string dataDirectory)
        {
            if (String.IsNullOrWhiteSpace(dataDirectory) || !IsLocalDriveAbsolutePath(dataDirectory))
                throw new IOException("网关数据目录必须是本机绝对路径。");
            return Path.Combine(Path.GetFullPath(dataDirectory), DesktopBindings.BindingsFileName);
        }

        public BindingStoreLoadResult LoadStore(string dataDirectory)
        {
            var result = new BindingStoreLoadResult();
            string path;
            try
            {
                path = ConfigPath(dataDirectory);
            }
            catch (Exception ex)
            {
                result.IsCorrupt = true;
                result.ConfigWarning = "数据目录路径无效：" + ex.Message;
                return result;
            }

            result.ConfigPath = path;
            if (!File.Exists(path))
            {
                result.FileExists = false;
                return result;
            }

            result.FileExists = true;
            try
            {
                if (HasReparsePointInPath(path))
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件路径包含符号链接或联接点，已拒绝读取且未修改原文件。";
                    return result;
                }

                var info = new FileInfo(path);
                if (info.Length > DesktopBindings.MaxConfigBytes)
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件过大，已保留原文件未覆盖，请检查：" + path;
                    return result;
                }

                var raw = File.ReadAllText(path, Encoding.UTF8);
                if (String.IsNullOrWhiteSpace(raw) || !raw.TrimStart().StartsWith("{", StringComparison.Ordinal))
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件不是有效的 JSON 对象，已保留原文件未自动覆盖：" + path;
                    return result;
                }

                var serializer = new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxConfigBytes };
                var map = serializer.Deserialize<Dictionary<string, object>>(raw);
                if (map == null)
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件解析为空，已保留原文件未自动覆盖：" + path;
                    return result;
                }

                object versionObj;
                if (!map.TryGetValue("version", out versionObj) || versionObj is bool || versionObj == null)
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件缺少有效的 version 字段，已保留原文件未自动覆盖。";
                    return result;
                }

                int version;
                try
                {
                    version = Convert.ToInt32(versionObj, CultureInfo.InvariantCulture);
                }
                catch
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件的 version 字段无效，已保留原文件未自动覆盖。";
                    return result;
                }

                if (version != DesktopBindings.SchemaVersion)
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "不支持的绑定配置版本（version=" + version + "），已保留原文件未自动覆盖。";
                    return result;
                }

                var store = new DesktopBindingStore();
                store.Version = version;
                store.RawFields = new Dictionary<string, object>(map);
                string entryError;
                if (!TryParseEntry(map, "codex", out store.Codex, out entryError) ||
                    !TryParseEntry(map, "antigravity", out store.Antigravity, out entryError) ||
                    !TryParseEntry(map, "claudeDesktop", out store.ClaudeDesktop, out entryError))
                {
                    result.IsCorrupt = true;
                    result.ConfigWarning = "绑定配置文件字段损坏（" + entryError + "），已保留原文件未自动覆盖。";
                    return result;
                }

                result.Store = store;
                return result;
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                result.IsCorrupt = true;
                result.ConfigWarning = "绑定配置文件读取或解析失败（" + ex.Message + "），已保留原文件未自动覆盖。";
                return result;
            }
        }

        private static bool TryParseEntry(
            Dictionary<string, object> root,
            string key,
            out BindingEntry entry,
            out string error)
        {
            entry = new BindingEntry();
            error = null;
            object raw;
            if (!root.TryGetValue(key, out raw) || raw == null) return true;
            var map = raw as Dictionary<string, object>;
            if (map == null)
            {
                error = key + " 必须是 JSON 对象";
                return false;
            }

            string mode;
            if (!TryGetOptionalString(map, "mode", out mode))
            {
                error = key + ".mode 必须是文本";
                return false;
            }
            if (String.IsNullOrEmpty(mode)) mode = "auto";
            if (!String.Equals(mode, "auto", StringComparison.Ordinal) &&
                !String.Equals(mode, "manual", StringComparison.Ordinal))
            {
                error = key + ".mode 无效：" + mode;
                return false;
            }

            string kind, family, aumid, exe, verifiedAt, displayVersion;
            if (!TryGetOptionalString(map, "kind", out kind) ||
                !TryGetOptionalString(map, "packageFamilyName", out family) ||
                !TryGetOptionalString(map, "aumid", out aumid) ||
                !TryGetOptionalString(map, "executablePath", out exe) ||
                !TryGetOptionalString(map, "verifiedAt", out verifiedAt) ||
                !TryGetOptionalString(map, "displayVersion", out displayVersion))
            {
                error = key + " 包含非文本字段";
                return false;
            }

            entry.Mode = mode;
            entry.Kind = kind;
            entry.PackageFamilyName = family;
            entry.Aumid = aumid;
            entry.ExecutablePath = exe;
            entry.VerifiedAt = verifiedAt;
            entry.DisplayVersion = displayVersion;
            return true;
        }

        private static bool TryGetOptionalString(Dictionary<string, object> map, string key, out string value)
        {
            value = "";
            object raw;
            if (!map.TryGetValue(key, out raw) || raw == null) return true;
            var str = raw as string;
            if (str == null) return false;
            value = str;
            return true;
        }

        private void WriteStoreAtomic(string dataDirectory, DesktopBindingStore store)
        {
            var filename = ConfigPath(dataDirectory);
            var directory = Path.GetDirectoryName(filename);
            if (!String.IsNullOrEmpty(directory))
                Directory.CreateDirectory(directory);

            if (HasReparsePointInPath(filename))
                throw new IOException("目标配置路径包含符号链接或联接点，已拒绝写入。");

            var doc = store.RawFields != null
                ? new Dictionary<string, object>(store.RawFields)
                : new Dictionary<string, object>();
            doc["version"] = DesktopBindings.SchemaVersion;
            doc["codex"] = SerializeCodexEntry(store.Codex);
            doc["antigravity"] = SerializeSimpleEntry(store.Antigravity, false);
            doc["claudeDesktop"] = SerializeSimpleEntry(store.ClaudeDesktop, true);

            var serializer = new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxConfigBytes };
            var json = serializer.Serialize(doc);
            if (Encoding.UTF8.GetByteCount(json) > DesktopBindings.MaxConfigBytes)
                throw new IOException("绑定配置文件过大，已取消保存。");

            var temp = filename + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, json + Environment.NewLine, new UTF8Encoding(false));
                if (File.Exists(filename)) File.Replace(temp, filename, null);
                else File.Move(temp, filename);
            }
            finally
            {
                try { if (File.Exists(temp)) File.Delete(temp); }
                catch { /* Best-effort temp cleanup. */ }
            }
        }

        private static Dictionary<string, object> SerializeCodexEntry(BindingEntry entry)
        {
            var item = entry ?? new BindingEntry();
            var map = new Dictionary<string, object>
            {
                { "mode", item.Mode == "manual" ? "manual" : "auto" },
                { "kind", item.Mode == "manual" ? (item.Kind ?? "") : "" },
                { "packageFamilyName", item.Mode == "manual" ? (item.PackageFamilyName ?? "") : "" },
                { "aumid", item.Mode == "manual" ? (item.Aumid ?? "") : "" },
                { "executablePath", item.Mode == "manual" ? (item.ExecutablePath ?? "") : "" },
                { "verifiedAt", item.Mode == "manual" ? (item.VerifiedAt ?? "") : "" },
                { "displayVersion", item.Mode == "manual" ? (item.DisplayVersion ?? "") : "" }
            };
            return map;
        }

        private static Dictionary<string, object> SerializeSimpleEntry(BindingEntry entry, bool includeOptionalAppx)
        {
            var item = entry ?? new BindingEntry();
            var isManual = item.Mode == "manual";
            var map = new Dictionary<string, object>
            {
                { "mode", isManual ? "manual" : "auto" },
                { "executablePath", isManual ? (item.ExecutablePath ?? "") : "" },
                { "verifiedAt", isManual ? (item.VerifiedAt ?? "") : "" },
                { "displayVersion", isManual ? (item.DisplayVersion ?? "") : "" }
            };
            if (includeOptionalAppx && isManual && !String.IsNullOrEmpty(item.Kind))
            {
                map["kind"] = item.Kind;
                if (!String.IsNullOrEmpty(item.PackageFamilyName))
                    map["packageFamilyName"] = item.PackageFamilyName;
                if (!String.IsNullOrEmpty(item.Aumid))
                    map["aumid"] = item.Aumid;
            }
            return map;
        }

        public PathValidationResult ValidateLocalExecutablePath(string rawPath, bool allowClaudeCliJs)
        {
            var res = new PathValidationResult();
            if (String.IsNullOrWhiteSpace(rawPath))
            {
                res.Code = "path_empty";
                res.Error = "路径不能为空，请输入或选择本机可执行文件的绝对路径。";
                return res;
            }

            if (rawPath != rawPath.Trim())
            {
                // Keep inner spaces valid, only strip accidental outer spaces if no control chars exist.
                if (rawPath.Any(Char.IsControl))
                {
                    res.Code = "path_control_char";
                    res.Error = "路径包含非法控制字符。";
                    return res;
                }
                rawPath = rawPath.Trim();
            }

            if (rawPath.Length > 32000 || rawPath.Any(Char.IsControl))
            {
                res.Code = "path_control_char";
                res.Error = "路径过长或包含非法控制字符。";
                return res;
            }

            if (rawPath.IndexOfAny(ShellMetaChars) >= 0)
            {
                res.Code = "path_shell_meta";
                res.Error = "路径不允许包含引号、管道、重定向或命令参数字符。";
                return res;
            }

            if (rawPath.StartsWith(@"\\.\", StringComparison.Ordinal) ||
                rawPath.StartsWith(@"\\?\", StringComparison.Ordinal) ||
                rawPath.StartsWith("//./", StringComparison.Ordinal) ||
                rawPath.StartsWith("//?/", StringComparison.Ordinal))
            {
                res.Code = "path_device";
                res.Error = "不支持 Windows 设备路径或特殊前缀路径（\\\\.\\ / \\\\?\\）。";
                return res;
            }

            if (rawPath.StartsWith(@"\\", StringComparison.Ordinal) ||
                rawPath.StartsWith("//", StringComparison.Ordinal))
            {
                res.Code = "path_unc";
                res.Error = "不支持 UNC 网络共享路径，请选择本机磁盘上的程序。";
                return res;
            }

            if (!IsLocalDriveAbsolutePath(rawPath))
            {
                res.Code = "path_not_absolute";
                res.Error = "请提供本机绝对路径（例如 C:\\Program Files\\...），不支持相对路径。";
                return res;
            }

            if (rawPath.IndexOf(':', 2) >= 0)
            {
                res.Code = "path_ads";
                res.Error = "路径包含非法冒号或备用数据流。";
                return res;
            }

            if (rawPath.IndexOf('*') >= 0 || rawPath.IndexOf('?') >= 0 ||
                rawPath.IndexOfAny(Path.GetInvalidPathChars()) >= 0)
            {
                res.Code = "path_invalid_chars";
                res.Error = "路径包含无效字符或通配符。";
                return res;
            }

            if (Regex.IsMatch(rawPath, @"\.(?:exe|js|cmd|bat|ps1|lnk)\s+\S", RegexOptions.IgnoreCase))
            {
                res.Code = "path_arguments";
                res.Error = "不允许在路径中附加启动参数，请仅填写可执行文件绝对路径。";
                return res;
            }

            var segments = rawPath.Split(new[] { '\\', '/' }, StringSplitOptions.None);
            for (int i = 1; i < segments.Length; i++)
            {
                if (segments[i] == "." || segments[i] == "..")
                {
                    res.Code = "path_traversal";
                    res.Error = "路径不允许包含相对导航段（. 或 ..）。";
                    return res;
                }
            }

            string normalized;
            try
            {
                normalized = Path.GetFullPath(rawPath);
            }
            catch (Exception ex)
            {
                res.Code = "path_invalid";
                res.Error = "路径格式无效：" + ex.Message;
                return res;
            }

            if (!IsLocalDriveAbsolutePath(normalized))
            {
                res.Code = "path_not_absolute";
                res.Error = "规范化后的路径不是有效的本机绝对路径。";
                return res;
            }

            var ext = Path.GetExtension(normalized) ?? "";
            var fileName = Path.GetFileName(normalized) ?? "";

            if (String.Equals(ext, ".lnk", StringComparison.OrdinalIgnoreCase))
            {
                res.Code = "path_shortcut";
                res.Error = "不支持快捷方式（.lnk），请选择实际的目标可执行程序。";
                return res;
            }

            if (BlockedScriptExtensions.Contains(ext))
            {
                res.Code = "path_script_rejected";
                res.Error = "不允许绑定脚本或非受控程序类型（" + ext + "）。";
                return res;
            }

            if (String.Equals(ext, ".js", StringComparison.OrdinalIgnoreCase))
            {
                if (!allowClaudeCliJs || !String.Equals(fileName, "cli.js", StringComparison.OrdinalIgnoreCase))
                {
                    res.Code = "path_script_rejected";
                    res.Error = "不允许绑定脚本文件（.js），仅 Claude Code CLI 支持官方 npm 包中的 cli.js。";
                    return res;
                }
            }
            else if (!String.Equals(ext, ".exe", StringComparison.OrdinalIgnoreCase))
            {
                res.Code = "path_extension_invalid";
                res.Error = allowClaudeCliJs
                    ? "仅支持有效的 claude.exe 或官方 npm 包中的 cli.js。"
                    : "目标文件必须是本机可执行程序（.exe）。";
                return res;
            }

            if (Directory.Exists(normalized))
            {
                res.Code = "path_is_directory";
                res.Error = "所选路径是文件夹而非可执行文件。";
                return res;
            }

            if (!File.Exists(normalized))
            {
                res.Code = "path_missing";
                res.Error = "目标程序文件不存在或无法访问：" + normalized;
                return res;
            }

            try
            {
                if (HasReparsePointInPath(normalized))
                {
                    res.Code = "path_reparse";
                    res.Error = "路径或其上级目录包含符号链接、联接点或重解析点，已拒绝。";
                    return res;
                }
            }
            catch (UnauthorizedAccessException)
            {
                res.Code = "path_access_denied";
                res.Error = "无权限检查目标路径或其上级目录属性。";
                return res;
            }
            catch (IOException ex)
            {
                res.Code = "path_io_error";
                res.Error = "无法访问目标路径：" + ex.Message;
                return res;
            }

            try
            {
                using (var stream = File.Open(normalized, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                {
                    if (stream.Length == 0)
                    {
                        res.Code = "path_empty_file";
                        res.Error = "目标程序文件为空，无法验证。";
                        return res;
                    }
                }
            }
            catch (UnauthorizedAccessException)
            {
                res.Code = "path_access_denied";
                res.Error = "无权限读取目标程序文件。";
                return res;
            }
            catch (IOException ex)
            {
                res.Code = "path_unreadable";
                res.Error = "无法读取目标程序文件：" + ex.Message;
                return res;
            }

            res.Valid = true;
            res.NormalizedPath = normalized;
            return res;
        }

        public bool HasReparsePointInPath(string fullPath)
        {
            if (String.IsNullOrEmpty(fullPath)) return false;
            var cursor = fullPath;
            while (!String.IsNullOrEmpty(cursor))
            {
                if (env.CheckReparsePoint != null)
                {
                    if (env.CheckReparsePoint(cursor)) return true;
                }
                else
                {
                    if (File.Exists(cursor) || Directory.Exists(cursor))
                    {
                        var attrs = File.GetAttributes(cursor);
                        if ((attrs & FileAttributes.ReparsePoint) != 0) return true;
                    }
                }

                var parent = Path.GetDirectoryName(cursor);
                if (String.Equals(parent, cursor, StringComparison.OrdinalIgnoreCase)) break;
                cursor = parent;
            }
            return false;
        }

        private static bool IsLocalDriveAbsolutePath(string path)
        {
            if (String.IsNullOrEmpty(path) || path.Length < 3) return false;
            char drive = path[0];
            bool letter = (drive >= 'A' && drive <= 'Z') || (drive >= 'a' && drive <= 'z');
            return letter && path[1] == ':' && (path[2] == '\\' || path[2] == '/');
        }

        private static string TryBuildFileCacheKey(string normalizedPath)
        {
            if (String.IsNullOrWhiteSpace(normalizedPath)) return null;
            try
            {
                var info = new FileInfo(normalizedPath);
                if (!info.Exists) return null;
                return normalizedPath.ToLowerInvariant() + "|" +
                    info.Length.ToString(CultureInfo.InvariantCulture) + "|" +
                    info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
            }
            catch
            {
                return null;
            }
        }

        private static SignatureCheckResult CloneSignatureResult(SignatureCheckResult src)
        {
            if (src == null) return new SignatureCheckResult();
            return new SignatureCheckResult
            {
                Trusted = src.Trusted,
                SimpleName = src.SimpleName ?? "",
                Subject = src.Subject ?? "",
                HasCodeSigningEku = src.HasCodeSigningEku,
                StatusMessage = src.StatusMessage ?? ""
            };
        }

        private static FileVersionSnapshot CloneFileVersionSnapshot(FileVersionSnapshot src)
        {
            if (src == null) return new FileVersionSnapshot();
            return new FileVersionSnapshot
            {
                ProductName = src.ProductName ?? "",
                FileDescription = src.FileDescription ?? "",
                CompanyName = src.CompanyName ?? "",
                ProductVersion = src.ProductVersion ?? "",
                FileVersion = src.FileVersion ?? "",
                OriginalFilename = src.OriginalFilename ?? ""
            };
        }

        private static string TryNormalizeDirectoryKey(string dataDirectory)
        {
            if (String.IsNullOrWhiteSpace(dataDirectory) || !IsLocalDriveAbsolutePath(dataDirectory))
                return null;
            try
            {
                return Path.GetFullPath(dataDirectory).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar).ToLowerInvariant();
            }
            catch
            {
                return null;
            }
        }

        private static string ComputeFileStamp(string path)
        {
            if (String.IsNullOrWhiteSpace(path)) return "missing";
            try
            {
                var info = new FileInfo(path);
                if (!info.Exists) return "missing";
                return "exists|" +
                    info.Length.ToString(CultureInfo.InvariantCulture) + "|" +
                    info.LastWriteTimeUtc.Ticks.ToString(CultureInfo.InvariantCulture);
            }
            catch
            {
                return "error";
            }
        }

        private static List<AppCandidate> CloneCandidates(
            List<AppCandidate> source,
            List<RunningProcessRecord> liveProcesses,
            bool updateRunning)
        {
            var copy = new List<AppCandidate>(source != null ? source.Count : 0);
            if (source == null) return copy;
            foreach (var c in source)
            {
                if (c == null) continue;
                copy.Add(new AppCandidate
                {
                    Id = c.Id,
                    App = c.App,
                    Kind = c.Kind,
                    ProductName = c.ProductName,
                    Version = c.Version,
                    Source = c.Source,
                    Path = c.Path,
                    PackageFamilyName = c.PackageFamilyName,
                    Aumid = c.Aumid,
                    Verified = c.Verified,
                    VerificationLabel = c.VerificationLabel,
                    VerificationError = c.VerificationError,
                    Running = updateRunning ? IsPathRunning(liveProcesses, c.Path) : c.Running
                });
            }
            return copy;
        }

        private HeavyDiscoveryCacheEntry TryGetValidScanCacheEntry(
            string dirKey,
            string storeStamp,
            string claudeStamp,
            DateTime nowUtc)
        {
            lock (scanCacheLock)
            {
                HeavyDiscoveryCacheEntry entry;
                if (!scanCache.TryGetValue(dirKey, out entry)) return null;
                var age = nowUtc - entry.CachedAtUtc;
                if (age < TimeSpan.Zero || age > HeavyDiscoveryCacheTtl)
                {
                    scanCache.Remove(dirKey);
                    return null;
                }
                if (!String.Equals(entry.StoreStamp, storeStamp, StringComparison.Ordinal) ||
                    !String.Equals(entry.ClaudeConfigStamp, claudeStamp, StringComparison.Ordinal))
                {
                    scanCache.Remove(dirKey);
                    return null;
                }
                return entry;
            }
        }

        private void StoreScanCacheEntry(string dirKey, HeavyDiscoveryCacheEntry entry)
        {
            lock (scanCacheLock)
            {
                if (!scanCache.ContainsKey(dirKey) && scanCache.Count >= MaxHeavyDiscoveryCacheEntries)
                {
                    string oldestKey = null;
                    DateTime oldestTime = DateTime.MaxValue;
                    foreach (var kv in scanCache)
                    {
                        if (kv.Value.CachedAtUtc < oldestTime)
                        {
                            oldestTime = kv.Value.CachedAtUtc;
                            oldestKey = kv.Key;
                        }
                    }
                    if (oldestKey != null) scanCache.Remove(oldestKey);
                }
                scanCache[dirKey] = entry;
            }
        }

        private SignatureCheckResult RunAuthenticodeCheck(string normalizedPath)
        {
            if (env.VerifyAuthenticode != null)
            {
                return env.VerifyAuthenticode(normalizedPath) ?? new SignatureCheckResult { Trusted = false, StatusMessage = "签名校验未返回结果" };
            }

            string cacheKey = TryBuildFileCacheKey(normalizedPath);
            if (cacheKey != null)
            {
                lock (fileMetaCacheLock)
                {
                    SignatureCheckResult cached;
                    if (authenticodeCache.TryGetValue(cacheKey, out cached))
                        return CloneSignatureResult(cached);
                }
            }

            var fresh = NativeWinVerifyTrust.VerifyFile(normalizedPath) ?? new SignatureCheckResult { Trusted = false, StatusMessage = "签名校验未返回结果" };

            if (cacheKey != null)
            {
                var snapshot = CloneSignatureResult(fresh);
                lock (fileMetaCacheLock)
                {
                    if (!authenticodeCache.ContainsKey(cacheKey))
                    {
                        while (authenticodeCache.Count >= MaxFileMetadataCacheEntries && authenticodeCacheOrder.Count > 0)
                        {
                            var oldest = authenticodeCacheOrder.Dequeue();
                            authenticodeCache.Remove(oldest);
                        }
                        authenticodeCacheOrder.Enqueue(cacheKey);
                    }
                    authenticodeCache[cacheKey] = snapshot;
                }
            }

            return CloneSignatureResult(fresh);
        }

        private FileVersionSnapshot ReadFileVersionInfo(string normalizedPath)
        {
            if (env.ReadFileVersion != null)
            {
                return env.ReadFileVersion(normalizedPath) ?? new FileVersionSnapshot();
            }

            string cacheKey = TryBuildFileCacheKey(normalizedPath);
            if (cacheKey != null)
            {
                lock (fileMetaCacheLock)
                {
                    FileVersionSnapshot cached;
                    if (fileVersionCache.TryGetValue(cacheKey, out cached))
                        return CloneFileVersionSnapshot(cached);
                }
            }

            FileVersionSnapshot fresh;
            try
            {
                var info = FileVersionInfo.GetVersionInfo(normalizedPath);
                fresh = new FileVersionSnapshot
                {
                    ProductName = (info.ProductName ?? "").Trim(),
                    FileDescription = (info.FileDescription ?? "").Trim(),
                    CompanyName = (info.CompanyName ?? "").Trim(),
                    ProductVersion = (info.ProductVersion ?? "").Trim(),
                    FileVersion = (info.FileVersion ?? "").Trim(),
                    OriginalFilename = (info.OriginalFilename ?? "").Trim()
                };
            }
            catch
            {
                fresh = new FileVersionSnapshot();
            }

            if (cacheKey != null)
            {
                var snapshot = CloneFileVersionSnapshot(fresh);
                lock (fileMetaCacheLock)
                {
                    if (!fileVersionCache.ContainsKey(cacheKey))
                    {
                        while (fileVersionCache.Count >= MaxFileMetadataCacheEntries && fileVersionCacheOrder.Count > 0)
                        {
                            var oldest = fileVersionCacheOrder.Dequeue();
                            fileVersionCache.Remove(oldest);
                        }
                        fileVersionCacheOrder.Enqueue(cacheKey);
                    }
                    fileVersionCache[cacheKey] = snapshot;
                }
            }

            return CloneFileVersionSnapshot(fresh);
        }

        private List<AppxPackageRecord> QueryAppx(string packageFamilyName)
        {
            if (env.QueryAppxPackages != null)
            {
                return env.QueryAppxPackages(packageFamilyName) ?? new List<AppxPackageRecord>();
            }
            if (env.SkipDefaultDiscovery) return new List<AppxPackageRecord>();
            return NativeAppxDiscovery.QueryByFamily(packageFamilyName);
        }

        private List<RunningProcessRecord> QueryProcesses()
        {
            if (env.QueryRunningProcesses != null)
            {
                return env.QueryRunningProcesses() ?? new List<RunningProcessRecord>();
            }
            if (env.SkipDefaultDiscovery) return new List<RunningProcessRecord>();
            return NativeProcessDiscovery.QuerySessionProcesses();
        }

        private List<UninstallAppRecord> QueryUninstallEntries()
        {
            if (env.ReadUninstallEntries != null)
            {
                return env.ReadUninstallEntries() ?? new List<UninstallAppRecord>();
            }
            if (env.SkipDefaultDiscovery) return new List<UninstallAppRecord>();
            return NativeRegistryDiscovery.ReadUninstallEntries();
        }

        private List<string> QueryWslDistros()
        {
            if (env.ReadWslDistros != null)
            {
                return env.ReadWslDistros() ?? new List<string>();
            }
            if (env.SkipDefaultDiscovery) return new List<string>();
            return NativeRegistryDiscovery.ReadWslDistributions();
        }

        private AntigravityBridgeProbe ProbeAntigravityBridge(string dataDirectory)
        {
            if (env.ReadAntigravityBridgeStatus != null)
            {
                return env.ReadAntigravityBridgeStatus(dataDirectory) ?? new AntigravityBridgeProbe();
            }
            if (env.SkipDefaultDiscovery) return new AntigravityBridgeProbe();
            return ReadAntigravityBridgeReadOnly();
        }

        public VerificationOutcome VerifyCodex(string path, string kind = null, string packageFamilyName = null, string aumid = null)
        {
            var outcome = new VerificationOutcome { App = "codex", Kind = "exe" };

            bool explicitAppx = String.Equals(kind, "appx", StringComparison.OrdinalIgnoreCase) ||
                (!String.IsNullOrEmpty(packageFamilyName) && String.IsNullOrEmpty(path)) ||
                (!String.IsNullOrEmpty(aumid) && String.IsNullOrEmpty(path));

            if (explicitAppx)
            {
                outcome.Kind = "appx";
                var family = String.IsNullOrWhiteSpace(packageFamilyName) ? DesktopBindings.CodexStoreFamilyName : packageFamilyName.Trim();
                var targetAumid = String.IsNullOrWhiteSpace(aumid) ? DesktopBindings.CodexStoreAumid : aumid.Trim();
                if (!String.Equals(family, DesktopBindings.CodexStoreFamilyName, StringComparison.Ordinal) ||
                    !String.Equals(targetAumid, DesktopBindings.CodexStoreAumid, StringComparison.Ordinal))
                {
                    outcome.ErrorCode = "appx_identity_invalid";
                    outcome.VerificationError = "未通过 Codex Store 包身份验证（仅接受官方包 " + DesktopBindings.CodexStoreFamilyName + "）。";
                    return outcome;
                }

                var pkg = ResolveNewestValidAppx(family, targetAumid, true);
                if (pkg == null)
                {
                    outcome.ErrorCode = "appx_not_installed";
                    outcome.VerificationError = "未找到已安装的 Microsoft Store 版 Codex（" + family + "），可能已卸载或损坏。";
                    return outcome;
                }

                outcome.Verified = true;
                outcome.PackageFamilyName = pkg.PackageFamilyName;
                outcome.Aumid = pkg.Aumid;
                outcome.NormalizedPath = pkg.ExecutablePath;
                outcome.ProductName = "Codex";
                outcome.DisplayVersion = pkg.Version;
                outcome.Publisher = "Microsoft Store (OpenAI)";
                outcome.VerificationLabel = "已通过 Microsoft Store 包身份验证";
                return outcome;
            }

            var pathCheck = ValidateLocalExecutablePath(path, false);
            if (!pathCheck.Valid)
            {
                outcome.ErrorCode = pathCheck.Code;
                outcome.VerificationError = pathCheck.Error;
                return outcome;
            }

            // If user picked the executable inside the installed Store package, upgrade binding to resilient Store identity.
            var matchingStore = FindMatchingAppxByExecutable(DesktopBindings.CodexStoreFamilyName, pathCheck.NormalizedPath, true);
            if (matchingStore != null)
            {
                outcome.Verified = true;
                outcome.Kind = "appx";
                outcome.PackageFamilyName = matchingStore.PackageFamilyName;
                outcome.Aumid = matchingStore.Aumid;
                outcome.NormalizedPath = matchingStore.ExecutablePath;
                outcome.ProductName = "Codex";
                outcome.DisplayVersion = matchingStore.Version;
                outcome.Publisher = "Microsoft Store (OpenAI)";
                outcome.VerificationLabel = "已通过 Microsoft Store 包身份验证（跨升级稳定）";
                return outcome;
            }

            var fileName = Path.GetFileName(pathCheck.NormalizedPath) ?? "";
            if (!String.Equals(fileName, "Codex.exe", StringComparison.OrdinalIgnoreCase) &&
                !String.Equals(fileName, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
            {
                outcome.ErrorCode = "codex_desktop_name_mismatch";
                outcome.VerificationError = "所选文件不是 Codex Desktop 主程序（仅支持官方 Codex.exe / ChatGPT.exe，不接受内部辅助或 CLI 程序）。";
                return outcome;
            }

            var sig = RunAuthenticodeCheck(pathCheck.NormalizedPath);
            if (!IsValidOpenAiSignature(sig))
            {
                outcome.ErrorCode = "signature_invalid";
                outcome.VerificationError = "未通过发布者签名验证（需有效 OpenAI 代码签名）：" + FormatSignatureReason(sig);
                return outcome;
            }

            var ver = ReadFileVersionInfo(pathCheck.NormalizedPath);
            if (!IsValidCodexDesktopMetadata(ver))
            {
                outcome.ErrorCode = "codex_cli_or_product_mismatch";
                outcome.VerificationError = "所选文件缺少 Codex Desktop 产品元数据（可能是 Codex CLI 或内部子进程，而非 Codex 桌面端主程序；Product=" + SafeMeta(ver.ProductName) + "）。";
                return outcome;
            }

            outcome.Verified = true;
            outcome.Kind = "exe";
            outcome.NormalizedPath = pathCheck.NormalizedPath;
            outcome.ProductName = !String.IsNullOrEmpty(ver.ProductName) ? ver.ProductName : "Codex Desktop";
            outcome.DisplayVersion = FirstNonEmpty(ver.ProductVersion, ver.FileVersion);
            outcome.Publisher = sig.SimpleName;
            outcome.VerificationLabel = "已通过 OpenAI 发布者签名与桌面端元数据验证";
            return outcome;
        }

        public VerificationOutcome VerifyAntigravity(string path)
        {
            var outcome = new VerificationOutcome { App = "antigravity", Kind = "exe" };
            var pathCheck = ValidateLocalExecutablePath(path, false);
            if (!pathCheck.Valid)
            {
                outcome.ErrorCode = pathCheck.Code;
                outcome.VerificationError = pathCheck.Error;
                return outcome;
            }

            var sig = RunAuthenticodeCheck(pathCheck.NormalizedPath);
            if (!IsValidGoogleSignature(sig))
            {
                outcome.ErrorCode = "signature_invalid";
                outcome.VerificationError = "未通过发布者签名验证（需有效 Google LLC 代码签名）：" + FormatSignatureReason(sig);
                return outcome;
            }

            var ver = ReadFileVersionInfo(pathCheck.NormalizedPath);
            if (!MatchesDesktopProduct(ver, new[] { "antigravity" }))
            {
                outcome.ErrorCode = "product_mismatch";
                outcome.VerificationError = "文件产品信息与 Antigravity 不匹配（Product=" + SafeMeta(ver.ProductName) + "）。";
                return outcome;
            }

            outcome.Verified = true;
            outcome.Kind = "exe";
            outcome.NormalizedPath = pathCheck.NormalizedPath;
            outcome.ProductName = !String.IsNullOrEmpty(ver.ProductName) ? ver.ProductName : "Antigravity";
            outcome.DisplayVersion = FirstNonEmpty(ver.FileVersion, ver.ProductVersion);
            outcome.Publisher = sig.SimpleName;
            outcome.VerificationLabel = "已通过 Google LLC 发布者签名验证";
            return outcome;
        }

        public VerificationOutcome VerifyClaudeDesktop(string path, string kind = null, string packageFamilyName = null, string aumid = null)
        {
            var outcome = new VerificationOutcome { App = "claudeDesktop", Kind = "exe" };

            bool explicitAppx = String.Equals(kind, "appx", StringComparison.OrdinalIgnoreCase) ||
                (!String.IsNullOrEmpty(packageFamilyName) && String.IsNullOrEmpty(path));

            if (explicitAppx)
            {
                outcome.Kind = "appx";
                var family = String.IsNullOrWhiteSpace(packageFamilyName) ? DesktopBindings.ClaudeStoreFamilyName : packageFamilyName.Trim();
                var targetAumid = String.IsNullOrWhiteSpace(aumid) ? DesktopBindings.ClaudeStoreAumid : aumid.Trim();
                if (!String.Equals(family, DesktopBindings.ClaudeStoreFamilyName, StringComparison.Ordinal))
                {
                    outcome.ErrorCode = "appx_identity_invalid";
                    outcome.VerificationError = "未通过 Claude Desktop 包身份验证（仅接受官方包 " + DesktopBindings.ClaudeStoreFamilyName + "）。";
                    return outcome;
                }

                var pkg = ResolveNewestValidAppx(family, targetAumid, false);
                if (pkg == null)
                {
                    outcome.ErrorCode = "appx_not_installed";
                    outcome.VerificationError = "未找到已安装的 Claude Desktop MSIX 包（" + family + "）。";
                    return outcome;
                }

                var pkgSig = RunAuthenticodeCheck(pkg.ExecutablePath);
                if (!IsValidAnthropicSignature(pkgSig))
                {
                    outcome.ErrorCode = "signature_invalid";
                    outcome.VerificationError = "Claude Desktop 应用包可执行文件未通过发布者签名验证：" + FormatSignatureReason(pkgSig);
                    return outcome;
                }

                outcome.Verified = true;
                outcome.Kind = "appx";
                outcome.PackageFamilyName = pkg.PackageFamilyName;
                outcome.Aumid = pkg.Aumid;
                outcome.NormalizedPath = pkg.ExecutablePath;
                outcome.ProductName = "Claude";
                outcome.DisplayVersion = pkg.Version;
                outcome.Publisher = pkgSig.SimpleName;
                outcome.VerificationLabel = "已通过 Anthropic MSIX 包与发布者签名验证";
                return outcome;
            }

            var pathCheck = ValidateLocalExecutablePath(path, false);
            if (!pathCheck.Valid)
            {
                outcome.ErrorCode = pathCheck.Code;
                outcome.VerificationError = pathCheck.Error;
                return outcome;
            }

            var sig = RunAuthenticodeCheck(pathCheck.NormalizedPath);
            if (!IsValidAnthropicSignature(sig))
            {
                outcome.ErrorCode = "signature_invalid";
                outcome.VerificationError = "未通过发布者签名验证（需有效 Anthropic 代码签名）：" + FormatSignatureReason(sig);
                return outcome;
            }

            var ver = ReadFileVersionInfo(pathCheck.NormalizedPath);
            if (!IsValidClaudeDesktopMetadata(ver))
            {
                outcome.ErrorCode = "product_mismatch";
                outcome.VerificationError = "文件产品信息与 Claude Desktop 不匹配（Product=" + SafeMeta(ver.ProductName) + "）。";
                return outcome;
            }

            var matchedMsix = FindMatchingAppxByExecutable(DesktopBindings.ClaudeStoreFamilyName, pathCheck.NormalizedPath, false);
            if (matchedMsix != null)
            {
                outcome.Kind = "appx";
                outcome.PackageFamilyName = matchedMsix.PackageFamilyName;
                outcome.Aumid = matchedMsix.Aumid;
                outcome.DisplayVersion = FirstNonEmpty(matchedMsix.Version, ver.ProductVersion, ver.FileVersion);
                outcome.VerificationLabel = "已通过 Anthropic MSIX 包与发布者签名验证";
            }
            else
            {
                outcome.Kind = "exe";
                outcome.DisplayVersion = FirstNonEmpty(ver.ProductVersion, ver.FileVersion);
                outcome.VerificationLabel = "已通过 Anthropic 发布者签名验证";
            }

            outcome.Verified = true;
            outcome.NormalizedPath = pathCheck.NormalizedPath;
            outcome.ProductName = !String.IsNullOrEmpty(ver.ProductName) ? ver.ProductName : "Claude Desktop";
            outcome.Publisher = sig.SimpleName;
            return outcome;
        }

        public VerificationOutcome VerifyClaudeCli(string path, string runtime)
        {
            var effectiveRuntime = String.IsNullOrWhiteSpace(runtime) ? "native" : runtime.Trim().ToLowerInvariant();
            var outcome = new VerificationOutcome { App = "claudeCli", Kind = effectiveRuntime == "wsl" ? "wsl" : "cli" };

            if (effectiveRuntime == "wsl")
            {
                if (String.IsNullOrWhiteSpace(path))
                {
                    outcome.Verified = true;
                    outcome.NormalizedPath = "";
                    outcome.ProductName = "Claude Code CLI (WSL)";
                    outcome.VerificationLabel = "使用 WSL 默认隔离入口（~/.local/bin/claude）";
                    return outcome;
                }

                var trimmed = path.Trim();
                if (IsLocalDriveAbsolutePath(trimmed) || trimmed.StartsWith(@"\\", StringComparison.Ordinal) ||
                    trimmed.IndexOf('\\') >= 0 || Regex.IsMatch(trimmed, @"\.(exe|cmd|bat|ps1|lnk)\z", RegexOptions.IgnoreCase))
                {
                    outcome.ErrorCode = "wsl_windows_path_rejected";
                    outcome.VerificationError = "WSL 模式必须填写 Linux 绝对路径（例如 /home/user/.local/bin/claude），不能使用 Windows 路径或 .exe/.cmd/.bat/.ps1。";
                    return outcome;
                }

                if (!ClaudeConfiguration.ValidLinuxExecutable(trimmed))
                {
                    outcome.ErrorCode = "wsl_linux_path_invalid";
                    outcome.VerificationError = "请填写有效的 WSL Linux 可执行文件绝对路径（不能包含 ~、..、反斜杠、控制字符或 Windows 扩展名）。";
                    return outcome;
                }

                if (trimmed.IndexOfAny(ShellMetaChars) >= 0)
                {
                    outcome.ErrorCode = "path_shell_meta";
                    outcome.VerificationError = "WSL 路径不允许包含引号、管道或命令参数字符。";
                    return outcome;
                }

                outcome.Verified = true;
                outcome.NormalizedPath = ClaudeConfiguration.LinuxPath(trimmed);
                outcome.ProductName = "Claude Code CLI (WSL)";
                outcome.VerificationLabel = "已通过 WSL Linux 路径格式校验（实际可用性由 WSL 环境检查核实）";
                return outcome;
            }

            // Native Windows Claude Code CLI
            var pathCheck = ValidateLocalExecutablePath(path, true);
            if (!pathCheck.Valid)
            {
                outcome.ErrorCode = pathCheck.Code;
                outcome.VerificationError = pathCheck.Error;
                return outcome;
            }

            var fileName = Path.GetFileName(pathCheck.NormalizedPath);
            if (String.Equals(fileName, "cli.js", StringComparison.OrdinalIgnoreCase))
            {
                string pkgVersion;
                if (!VerifyOfficialClaudeNpmPackage(pathCheck.NormalizedPath, out pkgVersion))
                {
                    outcome.ErrorCode = "claude_npm_unverified";
                    outcome.VerificationError = "未检测到官方 @anthropic-ai/claude-code 包元数据（package.json），已拒绝任意 cli.js。";
                    return outcome;
                }

                outcome.Verified = true;
                outcome.Kind = "cli";
                outcome.NormalizedPath = pathCheck.NormalizedPath;
                outcome.ProductName = "Claude Code CLI (npm)";
                outcome.DisplayVersion = pkgVersion;
                outcome.Publisher = "@anthropic-ai/claude-code";
                outcome.VerificationLabel = "已通过官方 @anthropic-ai/claude-code 包校验";
                return outcome;
            }

            if (!String.Equals(fileName, "claude.exe", StringComparison.OrdinalIgnoreCase))
            {
                outcome.ErrorCode = "claude_cli_name_mismatch";
                outcome.VerificationError = "Windows Claude Code CLI 仅接受官方 claude.exe 或 @anthropic-ai/claude-code/cli.js。";
                return outcome;
            }

            var sig = RunAuthenticodeCheck(pathCheck.NormalizedPath);
            if (!IsValidAnthropicSignature(sig))
            {
                outcome.ErrorCode = "signature_invalid";
                outcome.VerificationError = "未通过发布者签名验证（需有效 Anthropic 代码签名，或选择官方 npm 包中的 cli.js）：" + FormatSignatureReason(sig);
                return outcome;
            }

            var ver = ReadFileVersionInfo(pathCheck.NormalizedPath);
            outcome.Verified = true;
            outcome.Kind = "cli";
            outcome.NormalizedPath = pathCheck.NormalizedPath;
            outcome.ProductName = !String.IsNullOrEmpty(ver.ProductName) ? ver.ProductName : "Claude Code CLI";
            outcome.DisplayVersion = FirstNonEmpty(ver.ProductVersion, ver.FileVersion);
            outcome.Publisher = sig.SimpleName;
            outcome.VerificationLabel = "已通过 Anthropic 发布者签名验证";
            return outcome;
        }

        private bool VerifyOfficialClaudeNpmPackage(string cliJsPath, out string version)
        {
            version = "";
            var dir = Path.GetDirectoryName(cliJsPath);
            if (String.IsNullOrEmpty(dir)) return false;

            var candidates = new[]
            {
                Path.Combine(dir, "package.json"),
                Path.Combine(Path.GetDirectoryName(dir) ?? "", "package.json")
            };

            foreach (var pkgPath in candidates)
            {
                if (String.IsNullOrEmpty(pkgPath) || !File.Exists(pkgPath)) continue;
                try
                {
                    if (HasReparsePointInPath(pkgPath)) continue;
                    var info = new FileInfo(pkgPath);
                    if (info.Length <= 0 || info.Length > 256 * 1024) continue;
                    var text = File.ReadAllText(pkgPath, Encoding.UTF8);
                    var doc = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(text);
                    string name, ver;
                    if (doc != null && TryGetOptionalString(doc, "name", out name) &&
                        String.Equals(name, "@anthropic-ai/claude-code", StringComparison.Ordinal))
                    {
                        TryGetOptionalString(doc, "version", out ver);
                        version = ver;
                        return true;
                    }
                }
                catch { /* Continue checking. */ }
            }
            return false;
        }

        public Dictionary<string, object> VerifyTarget(Dictionary<string, object> request)
        {
            if (request == null)
                return Fail("invalid_request", "校验请求不能为空。");
            string app, path, kind, family, aumid, runtime;
            TryGetOptionalString(request, "app", out app);
            TryGetOptionalString(request, "path", out path);
            if (String.IsNullOrEmpty(path)) TryGetOptionalString(request, "executablePath", out path);
            TryGetOptionalString(request, "kind", out kind);
            TryGetOptionalString(request, "packageFamilyName", out family);
            TryGetOptionalString(request, "aumid", out aumid);
            TryGetOptionalString(request, "runtime", out runtime);
            if (String.IsNullOrEmpty(runtime)) TryGetOptionalString(request, "claudeRuntime", out runtime);
            return VerifyTarget(app, path, kind, family, aumid, runtime);
        }

        public Dictionary<string, object> VerifyTarget(
            string app,
            string path,
            string kind = null,
            string packageFamilyName = null,
            string aumid = null,
            string claudeRuntime = null)
        {
            var normalizedApp = NormalizeAppId(app);
            VerificationOutcome outcome;
            if (normalizedApp == "codex")
                outcome = VerifyCodex(path, kind, packageFamilyName, aumid);
            else if (normalizedApp == "antigravity")
                outcome = VerifyAntigravity(path);
            else if (normalizedApp == "claudeDesktop")
                outcome = VerifyClaudeDesktop(path, kind, packageFamilyName, aumid);
            else if (normalizedApp == "claudeCli")
                outcome = VerifyClaudeCli(path, claudeRuntime);
            else
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "verified", false },
                    { "code", "unknown_app" },
                    { "error", "不支持的应用标识：" + (app ?? "") }
                };

            return new Dictionary<string, object>
            {
                { "ok", outcome.Verified },
                { "verified", outcome.Verified },
                { "app", outcome.App },
                { "kind", outcome.Kind },
                { "path", outcome.NormalizedPath },
                { "resolvedPath", String.IsNullOrEmpty(outcome.NormalizedPath) ? null : outcome.NormalizedPath },
                { "packageFamilyName", String.IsNullOrEmpty(outcome.PackageFamilyName) ? null : outcome.PackageFamilyName },
                { "aumid", String.IsNullOrEmpty(outcome.Aumid) ? null : outcome.Aumid },
                { "productName", outcome.ProductName },
                { "version", outcome.DisplayVersion },
                { "publisher", String.IsNullOrEmpty(outcome.Publisher) ? null : outcome.Publisher },
                { "verificationLabel", outcome.VerificationLabel },
                { "verificationError", String.IsNullOrEmpty(outcome.VerificationError) ? null : outcome.VerificationError },
                { "error", String.IsNullOrEmpty(outcome.VerificationError) ? null : outcome.VerificationError },
                { "code", String.IsNullOrEmpty(outcome.ErrorCode) ? null : outcome.ErrorCode }
            };
        }

        public Dictionary<string, object> SaveBinding(string dataDirectory, Dictionary<string, object> request)
        {
            if (request == null)
                return Fail("invalid_request", "保存绑定请求不能为空。");

            string rawApp;
            TryGetOptionalString(request, "app", out rawApp);
            var app = NormalizeAppId(rawApp);
            if (app == null)
                return Fail("unknown_app", "不支持的应用标识：" + (rawApp ?? ""));

            if (app == "claudeCli")
            {
                return SaveClaudeCliBinding(dataDirectory, request);
            }

            string path, kind, family, aumid;
            TryGetOptionalString(request, "path", out path);
            if (String.IsNullOrEmpty(path)) TryGetOptionalString(request, "executablePath", out path);
            TryGetOptionalString(request, "kind", out kind);
            TryGetOptionalString(request, "packageFamilyName", out family);
            TryGetOptionalString(request, "aumid", out aumid);

            VerificationOutcome outcome;
            if (app == "codex")
                outcome = VerifyCodex(path, kind, family, aumid);
            else if (app == "antigravity")
                outcome = VerifyAntigravity(path);
            else
                outcome = VerifyClaudeDesktop(path, kind, family, aumid);

            if (!outcome.Verified)
            {
                // Validation failure MUST leave any existing valid (or corrupt) config completely untouched.
                return Fail(outcome.ErrorCode ?? "verification_failed", outcome.VerificationError);
            }

            var loaded = LoadStore(dataDirectory);
            var store = loaded.IsCorrupt ? new DesktopBindingStore() : loaded.Store;

            var entry = new BindingEntry
            {
                Mode = "manual",
                Kind = outcome.Kind,
                PackageFamilyName = outcome.PackageFamilyName ?? "",
                Aumid = outcome.Aumid ?? "",
                ExecutablePath = outcome.NormalizedPath ?? "",
                VerifiedAt = NowUtc().ToString("o", CultureInfo.InvariantCulture),
                DisplayVersion = outcome.DisplayVersion ?? ""
            };

            if (app == "codex") store.Codex = entry;
            else if (app == "antigravity") store.Antigravity = entry;
            else store.ClaudeDesktop = entry;

            try
            {
                WriteStoreAtomic(dataDirectory, store);
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                return Fail("save_failed", "保存绑定配置失败：" + ex.Message);
            }

            InvalidateScanCache(dataDirectory);

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "saved", true },
                { "app", app },
                { "mode", "manual" },
                { "kind", entry.Kind },
                { "path", entry.ExecutablePath },
                { "packageFamilyName", String.IsNullOrEmpty(entry.PackageFamilyName) ? null : entry.PackageFamilyName },
                { "aumid", String.IsNullOrEmpty(entry.Aumid) ? null : entry.Aumid },
                { "displayVersion", entry.DisplayVersion },
                { "verifiedAt", entry.VerifiedAt },
                { "verificationLabel", outcome.VerificationLabel },
                { "configPath", ConfigPath(dataDirectory) }
            };
        }

        private Dictionary<string, object> SaveClaudeCliBinding(string dataDirectory, Dictionary<string, object> request)
        {
            ClaudeConfiguration config;
            try
            {
                config = ClaudeConfiguration.Load(dataDirectory);
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                return Fail("claude_config_corrupt", "现有 Claude 配置文件无法读取，已保留原文件未覆盖：" + ex.Message);
            }

            string targetRuntime;
            TryGetOptionalString(request, "runtime", out targetRuntime);
            if (String.IsNullOrWhiteSpace(targetRuntime)) targetRuntime = config.Runtime;
            targetRuntime = targetRuntime.Trim().ToLowerInvariant();
            if (targetRuntime != "native" && targetRuntime != "wsl")
                return Fail("invalid_runtime", "Claude 运行环境仅支持 native（Windows 本机）或 wsl。");

            bool confirmSwitch = GetOptionalBool(request, "confirmRuntimeSwitch", false);
            bool runtimeChanging = !String.Equals(config.Runtime, targetRuntime, StringComparison.OrdinalIgnoreCase);
            bool existingConfigured = config.Enabled || config.Projects.Count > 0 ||
                !String.IsNullOrEmpty(config.Executable) || !String.IsNullOrEmpty(config.WslDistribution);

            if (runtimeChanging && existingConfigured && !confirmSwitch)
            {
                var fromLabel = config.IsWsl ? "WSL（" + config.WslDistribution + "）" : "Windows 本机";
                var toLabel = targetRuntime == "wsl" ? "WSL" : "Windows 本机";
                return new Dictionary<string, object>
                {
                    { "ok", false },
                    { "needsConfirmation", true },
                    { "code", "confirm_runtime_switch" },
                    { "currentRuntime", config.Runtime },
                    { "targetRuntime", targetRuntime },
                    { "warning", "切换 Claude 运行环境（" + fromLabel + " → " + toLabel + "）可能中断正在运行的任务，原环境的程序路径与项目授权不会自动迁移。确认继续切换吗？" }
                };
            }

            string executablePath;
            TryGetOptionalString(request, "executablePath", out executablePath);
            if (String.IsNullOrEmpty(executablePath) && targetRuntime == "wsl")
                TryGetOptionalString(request, "wslExecutable", out executablePath);
            if (String.IsNullOrEmpty(executablePath)) TryGetOptionalString(request, "path", out executablePath);
            executablePath = (executablePath ?? "").Trim();

            if (targetRuntime == "wsl")
            {
                string distro, wslUser, wslNode;
                TryGetOptionalString(request, "wslDistribution", out distro);
                TryGetOptionalString(request, "wslUser", out wslUser);
                TryGetOptionalString(request, "wslNodeExecutable", out wslNode);

                distro = String.IsNullOrWhiteSpace(distro) ? config.WslDistribution : distro.Trim();
                wslUser = String.IsNullOrWhiteSpace(wslUser) ? config.WslUser : wslUser.Trim();
                if (!request.ContainsKey("wslNodeExecutable")) wslNode = config.WslNodeExecutable;
                else wslNode = (wslNode ?? "").Trim();

                if (!ClaudeConfiguration.ValidWslDistribution(distro))
                    return Fail("wsl_distro_invalid", "请选择或填写有效的 WSL 发行版名称（例如 Ubuntu-24.04）。");
                if (!ClaudeConfiguration.ValidWslUser(wslUser))
                    return Fail("wsl_user_invalid", "请填写有效的 WSL Linux 用户名。");
                if (wslNode.Length > 0 && !ClaudeConfiguration.ValidLinuxExecutable(wslNode))
                    return Fail("wsl_node_invalid", "WSL Node 路径必须是 Linux 绝对路径，不能使用 Windows 路径。");

                var verify = VerifyClaudeCli(executablePath, "wsl");
                if (!verify.Verified)
                    return Fail(verify.ErrorCode ?? "wsl_path_invalid", verify.VerificationError);

                if (runtimeChanging)
                {
                    // Never carry Windows project paths across into WSL mode.
                    config.Projects.Clear();
                    config.ClaudeHome = "";
                }
                config.Runtime = "wsl";
                config.WslDistribution = distro;
                config.WslUser = wslUser;
                config.WslNodeExecutable = wslNode.Length > 0 ? ClaudeConfiguration.LinuxPath(wslNode) : "";
                config.Executable = verify.NormalizedPath;
                if (request.ContainsKey("enabled") && request["enabled"] is bool)
                    config.Enabled = (bool)request["enabled"];
            }
            else
            {
                string normalizedExe = "";
                if (executablePath.Length > 0)
                {
                    var verify = VerifyClaudeCli(executablePath, "native");
                    if (!verify.Verified)
                        return Fail(verify.ErrorCode ?? "verification_failed", verify.VerificationError);
                    normalizedExe = verify.NormalizedPath;
                }

                if (runtimeChanging)
                {
                    // Never carry Linux project paths across into Windows native mode.
                    config.Projects.Clear();
                }
                config.Runtime = "native";
                config.Executable = normalizedExe;
                if (request.ContainsKey("enabled") && request["enabled"] is bool)
                    config.Enabled = (bool)request["enabled"];
            }

            try
            {
                config.Save(dataDirectory);
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                return Fail("save_failed", ex.Message);
            }

            InvalidateScanCache(dataDirectory);

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "saved", true },
                { "app", "claudeCli" },
                { "runtime", config.Runtime },
                { "enabled", config.Enabled },
                { "executablePath", config.Executable },
                { "wslDistribution", config.WslDistribution },
                { "wslUser", config.WslUser },
                { "wslNodeExecutable", config.WslNodeExecutable },
                { "configPath", ClaudeConfiguration.ConfigPath(dataDirectory) }
            };
        }

        public Dictionary<string, object> ResetToAuto(string dataDirectory, string app)
        {
            var normalizedApp = NormalizeAppId(app);
            if (normalizedApp == null)
                return Fail("unknown_app", "不支持的应用标识：" + (app ?? ""));

            if (normalizedApp == "claudeCli")
            {
                return ResetClaudeCliExecutable(dataDirectory);
            }

            var loaded = LoadStore(dataDirectory);
            if (loaded.IsCorrupt)
            {
                // Never silently wipe a corrupt config file.
                return Fail("config_corrupt", "绑定配置文件损坏，未自动覆盖。请先检查原文件或重新保存有效绑定。");
            }

            if (!loaded.FileExists)
            {
                InvalidateScanCache(dataDirectory);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "app", normalizedApp },
                    { "mode", "auto" },
                    { "configPath", loaded.ConfigPath }
                };
            }

            var store = loaded.Store;
            if (normalizedApp == "codex") store.Codex = new BindingEntry();
            else if (normalizedApp == "antigravity") store.Antigravity = new BindingEntry();
            else if (normalizedApp == "claudeDesktop") store.ClaudeDesktop = new BindingEntry();

            try
            {
                WriteStoreAtomic(dataDirectory, store);
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                return Fail("save_failed", "恢复自动设置失败：" + ex.Message);
            }

            InvalidateScanCache(dataDirectory);

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "app", normalizedApp },
                { "mode", "auto" },
                { "configPath", loaded.ConfigPath }
            };
        }

        private Dictionary<string, object> ResetClaudeCliExecutable(string dataDirectory)
        {
            try
            {
                var configPath = ClaudeConfiguration.ConfigPath(dataDirectory);
                if (!File.Exists(configPath))
                {
                    InvalidateScanCache(dataDirectory);
                    return new Dictionary<string, object>
                    {
                        { "ok", true },
                        { "app", "claudeCli" },
                        { "mode", "auto" },
                        { "configPath", configPath }
                    };
                }

                var config = ClaudeConfiguration.Load(dataDirectory);
                // Clear ONLY the manual CLI path override while preserving Projects, WSL identity, Proxy, etc.
                config.Executable = "";
                bool disabledBecauseAutoNotFound = false;
                if (config.Enabled && !config.IsWsl && config.ResolveExecutable().Length == 0)
                {
                    // ClaudeConfiguration.Save requires a discoverable CLI when native mode is enabled.
                    // Preserve all authorized projects and turn off Enabled cleanly instead of failing reset.
                    config.Enabled = false;
                    disabledBecauseAutoNotFound = true;
                }
                config.Save(dataDirectory);
                InvalidateScanCache(dataDirectory);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "app", "claudeCli" },
                    { "mode", "auto" },
                    { "disabledBecauseAutoNotFound", disabledBecauseAutoNotFound },
                    { "configPath", configPath }
                };
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                return Fail("save_failed", "重置 Claude CLI 自动发现失败：" + ex.Message);
            }
        }

        public string ScanAllJson(string dataDirectory, string gatewayProviderStatusJson = null)
        {
            return ScanAllJson(dataDirectory, gatewayProviderStatusJson, true);
        }

        public string ScanAllJson(string dataDirectory, string gatewayProviderStatusJson, bool force)
        {
            var payload = ScanAll(dataDirectory, gatewayProviderStatusJson, force);
            return new JavaScriptSerializer { MaxJsonLength = 512 * 1024 }.Serialize(payload);
        }

        public Dictionary<string, object> ScanAll(string dataDirectory, string gatewayProviderStatusJson = null)
        {
            return ScanAll(dataDirectory, gatewayProviderStatusJson, true);
        }

        public Dictionary<string, object> ScanAll(string dataDirectory, string gatewayProviderStatusJson, bool force)
        {
            var loaded = LoadStore(dataDirectory);
            var store = loaded.IsCorrupt ? new DesktopBindingStore() : loaded.Store;
            var gatewayProviders = ParseGatewayProviderStatus(gatewayProviderStatusJson);
            var runningProcesses = QueryProcesses();

            ClaudeConfiguration claudeConfig = null;
            string claudeConfigWarning = null;
            string claudeConfigPath = "";
            try
            {
                claudeConfigPath = ClaudeConfiguration.ConfigPath(dataDirectory);
                claudeConfig = ClaudeConfiguration.Load(dataDirectory);
            }
            catch (Exception ex)
            {
                if (!IsRecoverableIoOrParseError(ex)) throw;
                claudeConfigWarning = "Claude CLI 配置文件损坏或无法读取，已保留原文件：" + ex.Message;
                claudeConfig = new ClaudeConfiguration();
            }

            string dirKey = TryNormalizeDirectoryKey(dataDirectory);
            string storeStamp = ComputeFileStamp(loaded.ConfigPath);
            string claudeStamp = ComputeFileStamp(claudeConfigPath);

            if (force && dirKey != null)
            {
                InvalidateScanCache(dataDirectory);
            }

            List<AppCandidate> codexCandidates = null;
            List<AppCandidate> antigravityCandidates = null;
            List<AppCandidate> claudeDesktopCandidates = null;
            List<AppCandidate> claudeCliCandidates = null;
            List<string> wslDistros = null;
            string scannedAtIso = null;

            HeavyDiscoveryCacheEntry hit = !force && dirKey != null
                ? TryGetValidScanCacheEntry(dirKey, storeStamp, claudeStamp, NowUtc())
                : null;

            if (hit != null)
            {
                codexCandidates = CloneCandidates(hit.CodexCandidates, runningProcesses, true);
                antigravityCandidates = CloneCandidates(hit.AntigravityCandidates, runningProcesses, true);
                claudeDesktopCandidates = CloneCandidates(hit.ClaudeDesktopCandidates, runningProcesses, true);
                claudeCliCandidates = CloneCandidates(hit.ClaudeCliCandidates, null, false);
                wslDistros = new List<string>(hit.WslDistros);
                scannedAtIso = hit.ScannedAtIso;
            }
            else
            {
                lock (discoveryGate)
                {
                    if (!force && dirKey != null)
                    {
                        hit = TryGetValidScanCacheEntry(dirKey, storeStamp, claudeStamp, NowUtc());
                    }

                    if (hit != null)
                    {
                        codexCandidates = CloneCandidates(hit.CodexCandidates, runningProcesses, true);
                        antigravityCandidates = CloneCandidates(hit.AntigravityCandidates, runningProcesses, true);
                        claudeDesktopCandidates = CloneCandidates(hit.ClaudeDesktopCandidates, runningProcesses, true);
                        claudeCliCandidates = CloneCandidates(hit.ClaudeCliCandidates, null, false);
                        wslDistros = new List<string>(hit.WslDistros);
                        scannedAtIso = hit.ScannedAtIso;
                    }
                    else
                    {
                        var uninstallEntries = QueryUninstallEntries();
                        codexCandidates = DiscoverCodexCandidates(store.Codex, runningProcesses, uninstallEntries);
                        antigravityCandidates = DiscoverAntigravityCandidates(store.Antigravity, runningProcesses, uninstallEntries);
                        claudeDesktopCandidates = DiscoverClaudeDesktopCandidates(store.ClaudeDesktop, runningProcesses, uninstallEntries);
                        claudeCliCandidates = DiscoverClaudeCliCandidates(claudeConfig);
                        wslDistros = QueryWslDistros();

                        var nowUtc = NowUtc();
                        scannedAtIso = nowUtc.ToString("o", CultureInfo.InvariantCulture);

                        if (dirKey != null)
                        {
                            StoreScanCacheEntry(dirKey, new HeavyDiscoveryCacheEntry
                            {
                                CachedAtUtc = nowUtc,
                                ScannedAtIso = scannedAtIso,
                                StoreStamp = storeStamp,
                                ClaudeConfigStamp = claudeStamp,
                                CodexCandidates = CloneCandidates(codexCandidates, null, false),
                                AntigravityCandidates = CloneCandidates(antigravityCandidates, null, false),
                                ClaudeDesktopCandidates = CloneCandidates(claudeDesktopCandidates, null, false),
                                ClaudeCliCandidates = CloneCandidates(claudeCliCandidates, null, false),
                                WslDistros = new List<string>(wslDistros)
                            });
                        }
                    }
                }
            }

            var agBridgeProbe = ProbeAntigravityBridge(dataDirectory);

            var codexSummary = BuildCodexSummary(store.Codex, codexCandidates, runningProcesses, gatewayProviders);
            var antigravitySummary = BuildAntigravitySummary(store.Antigravity, antigravityCandidates, runningProcesses, agBridgeProbe, gatewayProviders);
            Dictionary<string, object> claudeDesktopSummary;
            var claudeSummary = BuildClaudeSummary(store.ClaudeDesktop, claudeDesktopCandidates, claudeConfig, claudeConfigWarning, claudeCliCandidates, runningProcesses, gatewayProviders, out claudeDesktopSummary);

            var allCandidates = new List<object>();
            foreach (var c in codexCandidates) allCandidates.Add(c.ToDictionary());
            foreach (var c in antigravityCandidates) allCandidates.Add(c.ToDictionary());
            foreach (var c in claudeDesktopCandidates) allCandidates.Add(c.ToDictionary());
            foreach (var c in claudeCliCandidates) allCandidates.Add(c.ToDictionary());

            string combinedWarning = loaded.ConfigWarning;
            if (!String.IsNullOrEmpty(claudeConfigWarning))
                combinedWarning = String.IsNullOrEmpty(combinedWarning)
                    ? claudeConfigWarning
                    : combinedWarning + "；" + claudeConfigWarning;

            var claudeEnv = new Dictionary<string, object>
            {
                { "runtime", claudeConfig.Runtime },
                { "enabled", claudeConfig.Enabled },
                { "configWarning", claudeConfigWarning },
                { "nativeExecutable", claudeConfig.IsWsl ? "" : claudeConfig.Executable },
                { "nativeResolvedExecutable", claudeConfig.IsWsl ? "" : ResolveVerifiedNativeClaudeCli(claudeConfig, claudeCliCandidates) },
                { "nativeProjects", claudeConfig.IsWsl ? new object[0] : SerializeProjects(claudeConfig.Projects) },
                { "wslDistribution", claudeConfig.WslDistribution },
                { "wslUser", claudeConfig.WslUser },
                { "wslExecutable", claudeConfig.IsWsl ? claudeConfig.Executable : "" },
                { "wslNodeExecutable", claudeConfig.WslNodeExecutable },
                { "wslProjects", claudeConfig.IsWsl ? SerializeProjects(claudeConfig.Projects) : new object[0] },
                { "wslDistrosAvailable", wslDistros.ToArray() },
                { "desktopBindingMode", store.ClaudeDesktop.Mode == "manual" ? "manual" : "auto" },
                { "desktopBindingStatus", claudeDesktopSummary["bindingStatus"] },
                { "desktopBindingInvalidReason", claudeDesktopSummary["bindingInvalidReason"] },
                { "desktopSelectedPath", claudeDesktopSummary["selectedPath"] },
                { "desktopBinding", claudeDesktopSummary },
                { "desktopCandidates", claudeDesktopCandidates.Select(c => (object)c.ToDictionary()).ToArray() },
                { "cliCandidates", claudeCliCandidates.Select(c => (object)c.ToDictionary()).ToArray() }
            };

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "scannedAt", scannedAtIso },
                { "configPath", loaded.ConfigPath },
                { "claudeConfigPath", claudeConfigPath },
                { "configWarning", combinedWarning },
                { "apps", new Dictionary<string, object>
                    {
                        { "codex", codexSummary },
                        { "antigravity", antigravitySummary },
                        { "claude", claudeSummary }
                    }
                },
                { "claudeDesktop", claudeDesktopSummary },
                { "candidates", allCandidates.ToArray() },
                { "claudeEnv", claudeEnv }
            };
        }

        public Dictionary<string, object> LaunchBoundApp(string dataDirectory, string app, string installRoot = null)
        {
            var normalizedApp = NormalizeAppId(app);
            if (normalizedApp == null)
                return Fail("unknown_app", "不支持的应用标识：" + (app ?? ""));

            if (normalizedApp == "claudeCli")
                return Fail("cli_not_gui", "Claude Code CLI 为命令行工具，请通过网关会话或托盘“打开 Claude CLI 登录”启动。");

            var loaded = LoadStore(dataDirectory);
            if (loaded.IsCorrupt)
                return Fail("config_corrupt", loaded.ConfigWarning ?? "绑定配置文件损坏，拒绝启动。");

            var store = loaded.Store;
            BindingEntry entry = normalizedApp == "codex" ? store.Codex
                : normalizedApp == "antigravity" ? store.Antigravity
                : store.ClaudeDesktop;

            VerificationOutcome verified;
            if (entry.Mode == "manual")
            {
                // Re-verify right before launch. NEVER fall back to another install!
                if (normalizedApp == "codex")
                    verified = VerifyCodex(entry.ExecutablePath, entry.Kind, entry.PackageFamilyName, entry.Aumid);
                else if (normalizedApp == "antigravity")
                    verified = VerifyAntigravity(entry.ExecutablePath);
                else
                    verified = VerifyClaudeDesktop(entry.ExecutablePath, entry.Kind, entry.PackageFamilyName, entry.Aumid);

                if (!verified.Verified)
                {
                    return Fail("binding_invalid", "已保存的绑定已失效或未通过启动前校验，未自动切换或启动：" + verified.VerificationError);
                }
            }
            else
            {
                // Auto mode: pick the best verified discovered candidate and re-verify it.
                var running = QueryProcesses();
                var uninstall = QueryUninstallEntries();
                List<AppCandidate> candidates;
                if (normalizedApp == "codex") candidates = DiscoverCodexCandidates(entry, running, uninstall);
                else if (normalizedApp == "antigravity") candidates = DiscoverAntigravityCandidates(entry, running, uninstall);
                else candidates = DiscoverClaudeDesktopCandidates(entry, running, uninstall);

                var best = SelectAutoCandidate(candidates);
                if (best == null)
                    return Fail("not_found", "未找到已验证的本机安装，无法启动。请先安装软件或手动绑定有效路径。");

                if (normalizedApp == "codex")
                    verified = VerifyCodex(best.Path, best.Kind, best.PackageFamilyName, best.Aumid);
                else if (normalizedApp == "antigravity")
                    verified = VerifyAntigravity(best.Path);
                else
                    verified = VerifyClaudeDesktop(best.Path, best.Kind, best.PackageFamilyName, best.Aumid);

                if (!verified.Verified)
                    return Fail("verification_failed", "启动前重新核验失败，已取消启动：" + verified.VerificationError);
            }

            // Codex Desktop: if CodexDesktop.ps1 is available in installRoot and no test launch hook is injected,
            // delegate to CodexDesktop.ps1 -Action LaunchIfAbsent -DataDirectory <dataDir> so loopback debugging is wired too.
            if (normalizedApp == "codex" && !String.IsNullOrWhiteSpace(installRoot) &&
                env.StartProcess == null && env.ActivateAppx == null)
            {
                var script = Path.Combine(installRoot, "tools", "windows", "CodexDesktop.ps1");
                if (File.Exists(script))
                {
                    return LaunchCodexViaHelper(script, dataDirectory, verified);
                }
            }

            if (String.Equals(verified.Kind, "appx", StringComparison.OrdinalIgnoreCase) &&
                !String.IsNullOrEmpty(verified.Aumid))
            {
                var activation = ExecuteAppxActivation(verified.Aumid, "");
                if (!activation.Ok)
                    return Fail("launch_failed", "激活应用包失败：" + activation.Error);
                return new Dictionary<string, object>
                {
                    { "ok", true },
                    { "app", normalizedApp },
                    { "launchedKind", "appx" },
                    { "aumid", verified.Aumid },
                    { "launchedPath", verified.NormalizedPath },
                    { "processId", activation.ProcessId },
                    { "message", "已通过 Windows 应用包安全启动。" }
                };
            }

            var startInfo = new ProcessStartInfo
            {
                FileName = verified.NormalizedPath,
                Arguments = "",
                WorkingDirectory = Path.GetDirectoryName(verified.NormalizedPath) ?? "",
                UseShellExecute = false
            };

            var started = ExecuteProcessStart(startInfo);
            if (!started.Ok)
                return Fail("launch_failed", "启动程序失败：" + started.Error);

            return new Dictionary<string, object>
            {
                { "ok", true },
                { "app", normalizedApp },
                { "launchedKind", "exe" },
                { "launchedPath", verified.NormalizedPath },
                { "processId", started.ProcessId },
                { "message", "已通过校验并安全启动程序。" }
            };
        }

        private Dictionary<string, object> LaunchCodexViaHelper(string scriptPath, string dataDirectory, VerificationOutcome verified)
        {
            var powershell = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System),
                "WindowsPowerShell", "v1.0", "powershell.exe");
            if (!File.Exists(powershell))
                return Fail("launch_failed", "找不到 Windows PowerShell 运行环境。");

            var args = "-NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File " +
                QuoteProcessArg(scriptPath) + " -Action LaunchIfAbsent -DataDirectory " +
                QuoteProcessArg(Path.GetFullPath(dataDirectory));

            var info = new ProcessStartInfo(powershell, args)
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8
            };
            try
            {
                using (var proc = Process.Start(info))
                {
                    if (proc == null) return Fail("launch_failed", "无法调用 Codex 启动辅助脚本。");
                    var stdout = proc.StandardOutput.ReadToEndAsync();
                    var stderr = proc.StandardError.ReadToEndAsync();
                    if (!proc.WaitForExit(15000))
                    {
                        try { if (!proc.HasExited) proc.Kill(); } catch { }
                        return Fail("launch_timeout", "启动 Codex Desktop 超时。");
                    }
                    stdout.Wait(1000);
                    stderr.Wait(1000);
                    var map = new JavaScriptSerializer().Deserialize<Dictionary<string, object>>(stdout.Result.Trim());
                    string status, reason;
                    TryGetOptionalString(map ?? new Dictionary<string, object>(), "status", out status);
                    TryGetOptionalString(map ?? new Dictionary<string, object>(), "reason", out reason);
                    if (status == "binding-invalid")
                        return Fail("binding_invalid", "Codex 绑定已失效或未通过验证（" + reason + "），未启动。");
                    if (status == "started" || status == "ready" || status == "running")
                    {
                        return new Dictionary<string, object>
                        {
                            { "ok", true },
                            { "app", "codex" },
                            { "launchedKind", verified.Kind },
                            { "launchedPath", verified.NormalizedPath },
                            { "aumid", String.IsNullOrEmpty(verified.Aumid) ? null : verified.Aumid },
                            { "status", status },
                            { "message", status == "started" ? "已安全启动 Codex Desktop。" : "Codex Desktop 已在运行。" }
                        };
                    }
                    return Fail("launch_failed", "Codex 启动返回异常状态：" + status + (String.IsNullOrEmpty(reason) ? "" : " (" + reason + ")"));
                }
            }
            catch (Exception ex)
            {
                return Fail("launch_failed", "启动 Codex Desktop 失败：" + ex.Message);
            }
        }

        private LaunchProcessResult ExecuteProcessStart(ProcessStartInfo info)
        {
            if (env.StartProcess != null) return env.StartProcess(info);
            try
            {
                using (var proc = Process.Start(info))
                {
                    if (proc == null) return new LaunchProcessResult { Ok = false, Error = "操作系统未返回进程句柄。" };
                    return new LaunchProcessResult { Ok = true, ProcessId = proc.Id };
                }
            }
            catch (Exception ex)
            {
                return new LaunchProcessResult { Ok = false, Error = ex.Message };
            }
        }

        private LaunchProcessResult ExecuteAppxActivation(string aumid, string arguments)
        {
            if (env.ActivateAppx != null) return env.ActivateAppx(aumid, arguments);
            try
            {
                uint pid = NativeAppxActivation.Activate(aumid, arguments);
                return new LaunchProcessResult { Ok = true, ProcessId = (int)pid };
            }
            catch (Exception ex)
            {
                return new LaunchProcessResult { Ok = false, Error = ex.Message };
            }
        }

        private List<AppCandidate> DiscoverCodexCandidates(
            BindingEntry saved,
            List<RunningProcessRecord> runningProcesses,
            List<UninstallAppRecord> uninstallEntries)
        {
            var results = new List<AppCandidate>();
            var seenKeys = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 1. Store AppX packages
            var storePackages = QueryAppx(DesktopBindings.CodexStoreFamilyName)
                .Where(p => p != null && p.StatusOk &&
                    String.Equals(p.PackageFamilyName, DesktopBindings.CodexStoreFamilyName, StringComparison.Ordinal) &&
                    (String.Equals(p.SignatureKind, "Store", StringComparison.OrdinalIgnoreCase) ||
                     String.Equals(p.SignatureKind, "System", StringComparison.OrdinalIgnoreCase)))
                .OrderByDescending(p => ParseSortableVersion(p.Version))
                .ToList();

            foreach (var pkg in storePackages)
            {
                var exe = pkg.ExecutablePath ?? "";
                if (String.IsNullOrEmpty(exe) || !File.Exists(exe) || HasReparsePointInPath(exe)) continue;
                var normalized = Path.GetFullPath(exe);
                var key = "appx:" + pkg.PackageFamilyName + "|" + normalized;
                if (!seenKeys.Add(key)) continue;
                seenKeys.Add("path:" + normalized);

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("codex", "appx", pkg.PackageFamilyName + "|" + pkg.Version),
                    App = "codex",
                    Kind = "appx",
                    ProductName = "Codex (Microsoft Store)",
                    Version = pkg.Version ?? "",
                    Source = "Microsoft Store",
                    Path = normalized,
                    PackageFamilyName = pkg.PackageFamilyName,
                    Aumid = String.IsNullOrEmpty(pkg.Aumid) ? DesktopBindings.CodexStoreAumid : pkg.Aumid,
                    Verified = true,
                    VerificationLabel = "已通过 Microsoft Store 包身份验证",
                    Running = IsPathRunning(runningProcesses, normalized)
                });
            }

            // 2. Standard directories, uninstall entries, running processes, and saved manual exe
            var probes = new List<DiscoveredPathEntry>();
            if (env.DiscoverStandardPaths != null)
            {
                var injected = env.DiscoverStandardPaths("codex");
                if (injected != null) probes.AddRange(injected);
            }
            else if (!env.SkipDefaultDiscovery)
            {
                AddStandardCodexPaths(probes);
            }

            foreach (var u in uninstallEntries)
            {
                if (u == null || !ContainsIgnoreCase(u.DisplayName, "Codex")) continue;
                foreach (var candidatePath in ExtractUninstallExecutables(u, new[] { "Codex.exe", "ChatGPT.exe" }))
                    probes.Add(new DiscoveredPathEntry { Path = candidatePath, Source = u.Source });
            }

            foreach (var proc in runningProcesses)
            {
                if (proc == null || String.IsNullOrEmpty(proc.ExecutablePath)) continue;
                var leaf = Path.GetFileName(proc.ExecutablePath);
                if (String.Equals(leaf, "Codex.exe", StringComparison.OrdinalIgnoreCase) ||
                    String.Equals(leaf, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                {
                    probes.Add(new DiscoveredPathEntry { Path = proc.ExecutablePath, Source = "运行中进程" });
                }
            }

            if (saved != null && saved.Mode == "manual" && !String.Equals(saved.Kind, "appx", StringComparison.OrdinalIgnoreCase) &&
                !String.IsNullOrEmpty(saved.ExecutablePath))
            {
                probes.Add(new DiscoveredPathEntry { Path = saved.ExecutablePath, Source = "已保存的手动绑定" });
            }

            foreach (var probe in probes)
            {
                if (probe == null || String.IsNullOrWhiteSpace(probe.Path)) continue;
                var normalized = TryNormalizeExistingPath(probe.Path);
                if (String.IsNullOrEmpty(normalized)) continue;
                if (!seenKeys.Add("path:" + normalized)) continue;

                var v = VerifyCodex(normalized, "exe", null, null);
                if (v.Kind == "appx" && !String.IsNullOrEmpty(v.PackageFamilyName))
                {
                    if (!seenKeys.Add("appx:" + v.PackageFamilyName + "|" + v.NormalizedPath)) continue;
                }
                // Only include verified candidates or the user's explicit saved manual path (so bogus unrelated files aren't advertised).
                if (!v.Verified && !String.Equals(probe.Source, "已保存的手动绑定", StringComparison.Ordinal)) continue;

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("codex", v.Kind, v.Kind == "appx" ? v.PackageFamilyName : normalized),
                    App = "codex",
                    Kind = v.Kind,
                    ProductName = !String.IsNullOrEmpty(v.ProductName) ? v.ProductName : "Codex Desktop",
                    Version = v.DisplayVersion ?? "",
                    Source = probe.Source,
                    Path = !String.IsNullOrEmpty(v.NormalizedPath) ? v.NormalizedPath : normalized,
                    PackageFamilyName = v.PackageFamilyName,
                    Aumid = v.Aumid,
                    Verified = v.Verified,
                    VerificationLabel = v.VerificationLabel,
                    VerificationError = v.VerificationError,
                    Running = IsPathRunning(runningProcesses, normalized)
                });
            }

            return results;
        }

        private List<AppCandidate> DiscoverAntigravityCandidates(
            BindingEntry saved,
            List<RunningProcessRecord> runningProcesses,
            List<UninstallAppRecord> uninstallEntries)
        {
            var results = new List<AppCandidate>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var probes = new List<DiscoveredPathEntry>();

            if (env.DiscoverStandardPaths != null)
            {
                var injected = env.DiscoverStandardPaths("antigravity");
                if (injected != null) probes.AddRange(injected);
            }
            else if (!env.SkipDefaultDiscovery)
            {
                AddStandardAntigravityPaths(probes);
            }

            foreach (var u in uninstallEntries)
            {
                if (u == null || !ContainsIgnoreCase(u.DisplayName, "Antigravity")) continue;
                foreach (var candidatePath in ExtractUninstallExecutables(u, new[] { "Antigravity.exe" }))
                    probes.Add(new DiscoveredPathEntry { Path = candidatePath, Source = u.Source });
            }

            foreach (var proc in runningProcesses)
            {
                if (proc == null || String.IsNullOrEmpty(proc.ExecutablePath)) continue;
                if (String.Equals(Path.GetFileName(proc.ExecutablePath), "Antigravity.exe", StringComparison.OrdinalIgnoreCase))
                    probes.Add(new DiscoveredPathEntry { Path = proc.ExecutablePath, Source = "运行中进程" });
            }

            if (saved != null && saved.Mode == "manual" && !String.IsNullOrEmpty(saved.ExecutablePath))
                probes.Add(new DiscoveredPathEntry { Path = saved.ExecutablePath, Source = "已保存的手动绑定" });

            foreach (var probe in probes)
            {
                if (probe == null || String.IsNullOrWhiteSpace(probe.Path)) continue;
                var normalized = TryNormalizeExistingPath(probe.Path);
                if (String.IsNullOrEmpty(normalized) || !seen.Add(normalized)) continue;

                var v = VerifyAntigravity(normalized);
                if (!v.Verified && !String.Equals(probe.Source, "已保存的手动绑定", StringComparison.Ordinal)) continue;

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("antigravity", "exe", normalized),
                    App = "antigravity",
                    Kind = "exe",
                    ProductName = !String.IsNullOrEmpty(v.ProductName) ? v.ProductName : "Antigravity",
                    Version = v.DisplayVersion ?? "",
                    Source = probe.Source,
                    Path = normalized,
                    Verified = v.Verified,
                    VerificationLabel = v.VerificationLabel,
                    VerificationError = v.VerificationError,
                    Running = IsPathRunning(runningProcesses, normalized)
                });
            }

            return results;
        }

        private List<AppCandidate> DiscoverClaudeDesktopCandidates(
            BindingEntry saved,
            List<RunningProcessRecord> runningProcesses,
            List<UninstallAppRecord> uninstallEntries)
        {
            var results = new List<AppCandidate>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);

            // 1. MSIX Claude Desktop
            var msixPackages = QueryAppx(DesktopBindings.ClaudeStoreFamilyName)
                .Where(p => p != null && p.StatusOk &&
                    String.Equals(p.PackageFamilyName, DesktopBindings.ClaudeStoreFamilyName, StringComparison.Ordinal))
                .OrderByDescending(p => ParseSortableVersion(p.Version))
                .ToList();

            foreach (var pkg in msixPackages)
            {
                var exe = pkg.ExecutablePath ?? "";
                if (String.IsNullOrEmpty(exe) || !File.Exists(exe) || HasReparsePointInPath(exe)) continue;
                var normalized = Path.GetFullPath(exe);
                if (!seen.Add(normalized)) continue;

                var v = VerifyClaudeDesktop(normalized, "exe", pkg.PackageFamilyName, pkg.Aumid);
                if (!v.Verified) continue;

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("claudeDesktop", "appx", pkg.PackageFamilyName + "|" + pkg.Version),
                    App = "claudeDesktop",
                    Kind = "appx",
                    ProductName = "Claude Desktop (MSIX)",
                    Version = FirstNonEmpty(pkg.Version, v.DisplayVersion),
                    Source = "Windows 应用包",
                    Path = normalized,
                    PackageFamilyName = pkg.PackageFamilyName,
                    Aumid = String.IsNullOrEmpty(pkg.Aumid) ? DesktopBindings.ClaudeStoreAumid : pkg.Aumid,
                    Verified = true,
                    VerificationLabel = v.VerificationLabel,
                    Running = IsPathRunning(runningProcesses, normalized)
                });
            }

            // 2. Standard directories, uninstall entries, running processes, saved manual path
            var probes = new List<DiscoveredPathEntry>();
            if (env.DiscoverStandardPaths != null)
            {
                var injected = env.DiscoverStandardPaths("claudeDesktop");
                if (injected != null) probes.AddRange(injected);
            }
            else if (!env.SkipDefaultDiscovery)
            {
                AddStandardClaudeDesktopPaths(probes);
            }

            foreach (var u in uninstallEntries)
            {
                if (u == null || !ContainsIgnoreCase(u.DisplayName, "Claude")) continue;
                foreach (var candidatePath in ExtractUninstallExecutables(u, new[] { "Claude.exe", "claude.exe" }))
                    probes.Add(new DiscoveredPathEntry { Path = candidatePath, Source = u.Source });
            }

            foreach (var proc in runningProcesses)
            {
                if (proc == null || String.IsNullOrEmpty(proc.ExecutablePath)) continue;
                if (String.Equals(Path.GetFileName(proc.ExecutablePath), "Claude.exe", StringComparison.OrdinalIgnoreCase))
                    probes.Add(new DiscoveredPathEntry { Path = proc.ExecutablePath, Source = "运行中进程" });
            }

            if (saved != null && saved.Mode == "manual" && !String.IsNullOrEmpty(saved.ExecutablePath))
                probes.Add(new DiscoveredPathEntry { Path = saved.ExecutablePath, Source = "已保存的手动绑定" });

            foreach (var probe in probes)
            {
                if (probe == null || String.IsNullOrWhiteSpace(probe.Path)) continue;
                var normalized = TryNormalizeExistingPath(probe.Path);
                if (String.IsNullOrEmpty(normalized) || !seen.Add(normalized)) continue;

                var v = VerifyClaudeDesktop(normalized, "exe", null, null);
                if (!v.Verified && !String.Equals(probe.Source, "已保存的手动绑定", StringComparison.Ordinal)) continue;

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("claudeDesktop", v.Kind, normalized),
                    App = "claudeDesktop",
                    Kind = v.Kind,
                    ProductName = !String.IsNullOrEmpty(v.ProductName) ? v.ProductName : "Claude Desktop",
                    Version = v.DisplayVersion ?? "",
                    Source = probe.Source,
                    Path = normalized,
                    PackageFamilyName = v.PackageFamilyName,
                    Aumid = v.Aumid,
                    Verified = v.Verified,
                    VerificationLabel = v.VerificationLabel,
                    VerificationError = v.VerificationError,
                    Running = IsPathRunning(runningProcesses, normalized)
                });
            }

            return results;
        }

        private List<AppCandidate> DiscoverClaudeCliCandidates(ClaudeConfiguration config)
        {
            var results = new List<AppCandidate>();
            var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            var probes = new List<DiscoveredPathEntry>();

            if (env.DiscoverStandardPaths != null)
            {
                var injected = env.DiscoverStandardPaths("claudeCli");
                if (injected != null) probes.AddRange(injected);
            }
            else if (!env.SkipDefaultDiscovery)
            {
                AddStandardClaudeCliPaths(probes);
            }

            if (config != null && !config.IsWsl && !String.IsNullOrEmpty(config.Executable))
            {
                probes.Add(new DiscoveredPathEntry { Path = config.Executable, Source = "已保存的 Claude CLI 配置" });
            }

            foreach (var probe in probes)
            {
                if (probe == null || String.IsNullOrWhiteSpace(probe.Path)) continue;
                var normalized = TryNormalizeExistingPath(probe.Path);
                if (String.IsNullOrEmpty(normalized) || !seen.Add(normalized)) continue;

                var v = VerifyClaudeCli(normalized, "native");
                if (!v.Verified && !String.Equals(probe.Source, "已保存的 Claude CLI 配置", StringComparison.Ordinal)) continue;

                results.Add(new AppCandidate
                {
                    Id = MakeCandidateId("claudeCli", "cli", normalized),
                    App = "claudeCli",
                    Kind = "cli",
                    ProductName = !String.IsNullOrEmpty(v.ProductName) ? v.ProductName : "Claude Code CLI",
                    Version = v.DisplayVersion ?? "",
                    Source = probe.Source,
                    Path = normalized,
                    Verified = v.Verified,
                    VerificationLabel = v.VerificationLabel,
                    VerificationError = v.VerificationError,
                    Running = false
                });
            }

            return results;
        }

        private Dictionary<string, object> BuildCodexSummary(
            BindingEntry saved,
            List<AppCandidate> candidates,
            List<RunningProcessRecord> runningProcesses,
            Dictionary<string, ProviderHealthSnapshot> gatewayProviders)
        {
            bool isManual = saved != null && saved.Mode == "manual";
            string bindingStatus;
            string bindingInvalidReason = null;
            bool pathVerified;
            string selectedKind = "";
            string selectedPath = "";
            string selectedFamily = "";
            string selectedAumid = "";
            string displayVersion = "";
            string verifiedAt = null;
            bool processRunning = false;
            string multiInstanceNote = null;

            if (isManual)
            {
                var check = VerifyCodex(saved.ExecutablePath, saved.Kind, saved.PackageFamilyName, saved.Aumid);
                verifiedAt = String.IsNullOrEmpty(saved.VerifiedAt) ? null : saved.VerifiedAt;
                if (check.Verified)
                {
                    bindingStatus = "valid";
                    pathVerified = true;
                    selectedKind = check.Kind;
                    selectedPath = check.NormalizedPath;
                    selectedFamily = check.PackageFamilyName;
                    selectedAumid = check.Aumid;
                    displayVersion = FirstNonEmpty(check.DisplayVersion, saved.DisplayVersion);
                    processRunning = IsPathRunning(runningProcesses, selectedPath);
                }
                else
                {
                    bindingStatus = "invalid";
                    bindingInvalidReason = check.VerificationError;
                    pathVerified = false;
                    selectedKind = saved.Kind ?? "";
                    selectedPath = saved.ExecutablePath ?? "";
                    selectedFamily = saved.PackageFamilyName ?? "";
                    selectedAumid = saved.Aumid ?? "";
                    displayVersion = saved.DisplayVersion ?? "";
                    processRunning = false;
                }
            }
            else
            {
                var best = SelectAutoCandidate(candidates);
                if (best != null)
                {
                    bindingStatus = "auto";
                    pathVerified = true;
                    selectedKind = best.Kind;
                    selectedPath = best.Path;
                    selectedFamily = best.PackageFamilyName;
                    selectedAumid = best.Aumid;
                    displayVersion = best.Version;
                    processRunning = candidates.Any(c => c.Verified && c.Running);
                }
                else
                {
                    bindingStatus = "not_found";
                    pathVerified = false;
                }
            }

            // Detect other running Codex Desktop instances outside the selected path (ignore Codex CLI subprocesses like resources\codex.exe).
            var otherRunning = FindOtherRunningCodexDesktop(runningProcesses, selectedPath);
            if (!String.IsNullOrEmpty(otherRunning) && isManual)
            {
                multiInstanceNote = "检测到另一个路径的 Codex Desktop 实例正在运行（" + otherRunning + "）。当前手动绑定仅针对所选路径生效，不会错误接管该实例。";
            }

            ProviderHealthSnapshot gw;
            gatewayProviders.TryGetValue("codex", out gw);
            bool gwReady = gw != null && gw.Ready;
            // Do not falsely report bridgeConnected on a broken or mismatched manual binding.
            bool bridgeConnected = gwReady && pathVerified && (!isManual || processRunning || String.IsNullOrEmpty(otherRunning));
            bool sessionsReadable = gw != null && gw.SessionsReadable;
            string bridgeNote = gw != null && !String.IsNullOrEmpty(gw.Label) ? gw.Label : null;

            return new Dictionary<string, object>
            {
                { "app", "codex" },
                { "label", "Codex Desktop" },
                { "mode", isManual ? "manual" : "auto" },
                { "bindingStatus", bindingStatus },
                { "bindingInvalidReason", bindingInvalidReason },
                { "discovered", candidates.Any(c => c.Verified) || pathVerified },
                { "pathVerified", pathVerified },
                { "bindingSaved", isManual },
                { "processRunning", processRunning },
                { "bridgeConnected", bridgeConnected },
                { "sessionsReadable", sessionsReadable },
                { "selectedKind", selectedKind },
                { "selectedPath", selectedPath },
                { "selectedPackageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "selectedAumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "boundPath", isManual && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "resolvedPath", pathVerified && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "packageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "aumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "displayVersion", displayVersion },
                { "verifiedAt", verifiedAt },
                { "bridgeNote", bridgeNote },
                { "multiInstanceNote", multiInstanceNote },
                { "candidates", candidates.Select(c => (object)c.ToDictionary()).ToArray() }
            };
        }

        private Dictionary<string, object> BuildAntigravitySummary(
            BindingEntry saved,
            List<AppCandidate> candidates,
            List<RunningProcessRecord> runningProcesses,
            AntigravityBridgeProbe bridgeProbe,
            Dictionary<string, ProviderHealthSnapshot> gatewayProviders)
        {
            bool isManual = saved != null && saved.Mode == "manual";
            string bindingStatus;
            string bindingInvalidReason = null;
            bool pathVerified;
            string selectedPath = "";
            string displayVersion = "";
            string verifiedAt = null;
            bool processRunning = false;

            if (isManual)
            {
                var check = VerifyAntigravity(saved.ExecutablePath);
                verifiedAt = String.IsNullOrEmpty(saved.VerifiedAt) ? null : saved.VerifiedAt;
                if (check.Verified)
                {
                    bindingStatus = "valid";
                    pathVerified = true;
                    selectedPath = check.NormalizedPath;
                    displayVersion = FirstNonEmpty(check.DisplayVersion, saved.DisplayVersion);
                    processRunning = IsPathRunning(runningProcesses, selectedPath);
                }
                else
                {
                    bindingStatus = "invalid";
                    bindingInvalidReason = check.VerificationError;
                    pathVerified = false;
                    selectedPath = saved.ExecutablePath ?? "";
                    displayVersion = saved.DisplayVersion ?? "";
                    processRunning = false;
                }
            }
            else
            {
                var best = SelectAutoCandidate(candidates);
                if (best != null)
                {
                    bindingStatus = "auto";
                    pathVerified = true;
                    selectedPath = best.Path;
                    displayVersion = best.Version;
                    processRunning = candidates.Any(c => c.Verified && c.Running);
                }
                else
                {
                    bindingStatus = "not_found";
                    pathVerified = false;
                }
            }

            ProviderHealthSnapshot gw;
            gatewayProviders.TryGetValue("antigravity", out gw);
            bool gwBridgeReady = gw != null && gw.Ready;
            bool localBridgeActive = bridgeProbe != null && bridgeProbe.Enabled && bridgeProbe.SidecarRunning;
            bool anyBridgeActive = gwBridgeReady || localBridgeActive;

            var runningAgPaths = runningProcesses
                .Where(p => p != null && !String.IsNullOrEmpty(p.ExecutablePath) &&
                    String.Equals(Path.GetFileName(p.ExecutablePath), "Antigravity.exe", StringComparison.OrdinalIgnoreCase))
                .Select(p => TryNormalizeExistingPath(p.ExecutablePath) ?? p.ExecutablePath)
                .Distinct(StringComparer.OrdinalIgnoreCase)
                .ToList();

            string otherRunning = FindOtherRunningExecutable(runningProcesses, new[] { "Antigravity.exe" }, selectedPath);
            string multiInstanceNote = null;
            bool bridgeMisattributed = false;

            if (isManual && !String.IsNullOrEmpty(otherRunning))
            {
                if (anyBridgeActive && !processRunning)
                {
                    bridgeMisattributed = true;
                    multiInstanceNote = "当前已连通的 Antigravity Sidecar/Hook 桥接来自另一个正在运行的实例（" + otherRunning + "），而非当前绑定的自定义路径；不会将该桥接错误归属到自定义路径。";
                }
                else
                {
                    multiInstanceNote = "检测到另一个路径的 Antigravity 实例正在运行（" + otherRunning + "），请注意多实例隔离。";
                }
            }
            else if (runningAgPaths.Count > 1)
            {
                multiInstanceNote = "同时检测到多个不同路径的 Antigravity 实例正在运行（共 " + runningAgPaths.Count + " 个）。Sidecar/Hook 桥接仅关联官方受控注册实例。";
            }

            bool bridgeConnected = anyBridgeActive && !bridgeMisattributed && (!isManual || pathVerified);
            bool sessionsReadable = gw != null && gw.SessionsReadable;

            string bridgeNote;
            if (bridgeProbe != null && !String.IsNullOrEmpty(bridgeProbe.Note))
                bridgeNote = bridgeProbe.Note;
            else if (bridgeProbe != null && bridgeProbe.Enabled)
                bridgeNote = "Sidecar/Hook 已注册（" + (bridgeProbe.Scope == "global" ? "全局模式" : "项目模式") + "）" + (anyBridgeActive ? " · 已连通" : " · 等待 Antigravity 桌面连接");
            else if (bridgeProbe != null && bridgeProbe.Registered)
                bridgeNote = "Sidecar/Hook 清理未完成，可在托盘菜单重试开关";
            else
                bridgeNote = "Sidecar/Hook 未开启（由托盘“让手机控制 Antigravity”独立管理）";

            return new Dictionary<string, object>
            {
                { "app", "antigravity" },
                { "label", "Antigravity" },
                { "mode", isManual ? "manual" : "auto" },
                { "bindingStatus", bindingStatus },
                { "bindingInvalidReason", bindingInvalidReason },
                { "discovered", candidates.Any(c => c.Verified) || pathVerified },
                { "pathVerified", pathVerified },
                { "bindingSaved", isManual },
                { "processRunning", processRunning },
                { "bridgeConnected", bridgeConnected },
                { "sessionsReadable", sessionsReadable },
                { "selectedKind", "exe" },
                { "selectedPath", selectedPath },
                { "selectedPackageFamilyName", null },
                { "selectedAumid", null },
                { "boundPath", isManual && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "resolvedPath", pathVerified && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "packageFamilyName", null },
                { "aumid", null },
                { "displayVersion", displayVersion },
                { "verifiedAt", verifiedAt },
                { "bridgeNote", bridgeNote },
                { "multiInstanceNote", multiInstanceNote },
                { "candidates", candidates.Select(c => (object)c.ToDictionary()).ToArray() }
            };
        }

        private Dictionary<string, object> BuildClaudeSummary(
            BindingEntry savedDesktop,
            List<AppCandidate> desktopCandidates,
            ClaudeConfiguration cliConfig,
            string cliConfigWarning,
            List<AppCandidate> cliCandidates,
            List<RunningProcessRecord> runningProcesses,
            Dictionary<string, ProviderHealthSnapshot> gatewayProviders,
            out Dictionary<string, object> claudeDesktopSummary)
        {
            bool desktopManual = savedDesktop != null && savedDesktop.Mode == "manual";
            string desktopBindingStatus;
            string desktopBindingInvalidReason = null;
            bool desktopVerified = false;
            string selectedKind = "";
            string selectedPath = "";
            string selectedFamily = "";
            string selectedAumid = "";
            string displayVersion = "";
            string verifiedAt = null;
            bool processRunning = false;

            if (desktopManual)
            {
                var check = VerifyClaudeDesktop(savedDesktop.ExecutablePath, savedDesktop.Kind, savedDesktop.PackageFamilyName, savedDesktop.Aumid);
                verifiedAt = String.IsNullOrEmpty(savedDesktop.VerifiedAt) ? null : savedDesktop.VerifiedAt;
                if (check.Verified)
                {
                    desktopBindingStatus = "valid";
                    desktopVerified = true;
                    selectedKind = check.Kind;
                    selectedPath = check.NormalizedPath;
                    selectedFamily = check.PackageFamilyName;
                    selectedAumid = check.Aumid;
                    displayVersion = FirstNonEmpty(check.DisplayVersion, savedDesktop.DisplayVersion);
                    processRunning = IsPathRunning(runningProcesses, selectedPath);
                }
                else
                {
                    desktopBindingStatus = "invalid";
                    desktopBindingInvalidReason = check.VerificationError;
                    desktopVerified = false;
                    selectedKind = savedDesktop.Kind ?? "";
                    selectedPath = savedDesktop.ExecutablePath ?? "";
                    selectedFamily = savedDesktop.PackageFamilyName ?? "";
                    selectedAumid = savedDesktop.Aumid ?? "";
                    displayVersion = savedDesktop.DisplayVersion ?? "";
                }
            }
            else
            {
                var bestDesktop = SelectAutoCandidate(desktopCandidates);
                if (bestDesktop != null)
                {
                    desktopBindingStatus = "auto";
                    desktopVerified = true;
                    selectedKind = bestDesktop.Kind;
                    selectedPath = bestDesktop.Path;
                    selectedFamily = bestDesktop.PackageFamilyName;
                    selectedAumid = bestDesktop.Aumid;
                    displayVersion = bestDesktop.Version;
                    processRunning = desktopCandidates.Any(c => c.Verified && c.Running);
                }
                else
                {
                    desktopBindingStatus = "not_found";
                }
            }

            ProviderHealthSnapshot gw;
            gatewayProviders.TryGetValue("claude", out gw);
            bool bridgeConnected = gw != null && gw.Ready;
            bool sessionsReadable = gw != null && gw.SessionsReadable;

            claudeDesktopSummary = new Dictionary<string, object>
            {
                { "app", "claudeDesktop" },
                { "label", "Claude Desktop" },
                { "mode", desktopManual ? "manual" : "auto" },
                { "bindingStatus", desktopBindingStatus },
                { "bindingInvalidReason", desktopBindingInvalidReason },
                { "discovered", desktopCandidates.Any(c => c.Verified) || desktopVerified },
                { "pathVerified", desktopVerified },
                { "bindingSaved", desktopManual },
                { "processRunning", processRunning },
                { "bridgeConnected", bridgeConnected },
                { "sessionsReadable", sessionsReadable },
                { "selectedKind", selectedKind },
                { "selectedPath", selectedPath },
                { "selectedPackageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "selectedAumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "boundPath", desktopManual && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "resolvedPath", desktopVerified && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "packageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "aumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "displayVersion", displayVersion },
                { "verifiedAt", verifiedAt },
                { "bridgeNote", null },
                { "multiInstanceNote", null },
                { "candidates", desktopCandidates.Select(c => (object)c.ToDictionary()).ToArray() }
            };

            string bindingStatus = desktopBindingStatus;
            string bindingInvalidReason = desktopBindingInvalidReason;

            // Also evaluate Claude Code CLI verification independently
            bool cliVerified = false;
            bool cliManualSaved = false;
            if (cliConfig != null && String.IsNullOrEmpty(cliConfigWarning))
            {
                if (cliConfig.IsWsl)
                {
                    cliManualSaved = !String.IsNullOrEmpty(cliConfig.WslDistribution) || !String.IsNullOrEmpty(cliConfig.Executable);
                    cliVerified = ClaudeConfiguration.ValidWslDistribution(cliConfig.WslDistribution) &&
                        ClaudeConfiguration.ValidWslUser(cliConfig.WslUser) &&
                        (String.IsNullOrEmpty(cliConfig.Executable) || ClaudeConfiguration.ValidLinuxExecutable(cliConfig.Executable));
                }
                else if (!String.IsNullOrEmpty(cliConfig.Executable))
                {
                    cliManualSaved = true;
                    var cliCheck = VerifyClaudeCli(cliConfig.Executable, "native");
                    cliVerified = cliCheck.Verified;
                    if (!cliVerified && bindingStatus != "invalid")
                    {
                        bindingStatus = "invalid";
                        bindingInvalidReason = "已保存的 Claude Code CLI 路径无效：" + cliCheck.VerificationError;
                    }
                }
                else
                {
                    cliVerified = cliCandidates.Any(c => c.Verified);
                }
            }

            if (bindingStatus == "not_found" && cliVerified)
                bindingStatus = cliManualSaved ? "valid" : "auto";

            string bridgeNote;
            if (!String.IsNullOrEmpty(cliConfigWarning))
                bridgeNote = cliConfigWarning;
            else if (cliConfig != null && cliConfig.IsWsl)
                bridgeNote = "Claude Code CLI：WSL（" + FirstNonEmpty(cliConfig.WslDistribution, "未指定发行版") + " · " +
                    FirstNonEmpty(cliConfig.WslUser, "未指定用户") + "）· " + (cliConfig.Enabled ? "已启用" : "未启用");
            else
                bridgeNote = "Claude Code CLI：Windows 本机 · " + (cliConfig != null && cliConfig.Enabled ? "已启用" : "未启用");

            var combinedCandidates = new List<object>();
            foreach (var c in desktopCandidates) combinedCandidates.Add(c.ToDictionary());
            foreach (var c in cliCandidates) combinedCandidates.Add(c.ToDictionary());

            return new Dictionary<string, object>
            {
                { "app", "claude" },
                { "label", "Claude" },
                { "mode", (desktopManual || cliManualSaved) ? "manual" : "auto" },
                { "bindingStatus", bindingStatus },
                { "bindingInvalidReason", bindingInvalidReason },
                { "discovered", desktopCandidates.Any(c => c.Verified) || cliCandidates.Any(c => c.Verified) || desktopVerified || cliVerified },
                { "pathVerified", desktopManual ? desktopVerified : (desktopVerified || cliVerified) },
                { "bindingSaved", desktopManual || cliManualSaved },
                { "processRunning", processRunning },
                { "bridgeConnected", bridgeConnected },
                { "sessionsReadable", sessionsReadable },
                { "selectedKind", selectedKind },
                { "selectedPath", selectedPath },
                { "selectedPackageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "selectedAumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "boundPath", desktopManual && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "resolvedPath", desktopVerified && !String.IsNullOrEmpty(selectedPath) ? selectedPath : null },
                { "packageFamilyName", String.IsNullOrEmpty(selectedFamily) ? null : selectedFamily },
                { "aumid", String.IsNullOrEmpty(selectedAumid) ? null : selectedAumid },
                { "displayVersion", displayVersion },
                { "verifiedAt", verifiedAt },
                { "bridgeNote", bridgeNote },
                { "multiInstanceNote", null },
                { "candidates", combinedCandidates.ToArray() }
            };
        }

        private string ResolveVerifiedNativeClaudeCli(ClaudeConfiguration config, List<AppCandidate> cliCandidates)
        {
            if (config == null || config.IsWsl) return "";
            if (!String.IsNullOrEmpty(config.Executable))
            {
                var check = VerifyClaudeCli(config.Executable, "native");
                return check.Verified ? check.NormalizedPath : "";
            }
            var best = cliCandidates.FirstOrDefault(c => c.Verified);
            return best != null ? best.Path : "";
        }

        private static object[] SerializeProjects(List<ClaudeProject> projects)
        {
            if (projects == null || projects.Count == 0) return new object[0];
            return projects.Select(p => (object)new Dictionary<string, object>
            {
                { "id", p.Id ?? "" },
                { "name", p.Name ?? "" },
                { "cwd", p.Cwd ?? "" }
            }).ToArray();
        }

        private static AppCandidate SelectAutoCandidate(List<AppCandidate> candidates)
        {
            if (candidates == null) return null;
            var verified = candidates.Where(c => c.Verified).ToList();
            if (verified.Count == 0) return null;
            var running = verified.FirstOrDefault(c => c.Running);
            if (running != null) return running;
            var appx = verified.FirstOrDefault(c => String.Equals(c.Kind, "appx", StringComparison.OrdinalIgnoreCase));
            return appx ?? verified[0];
        }

        private AppxPackageRecord ResolveNewestValidAppx(string packageFamilyName, string expectedAumid, bool requireStoreOrSystem)
        {
            var packages = QueryAppx(packageFamilyName)
                .Where(p => p != null && p.StatusOk &&
                    String.Equals(p.PackageFamilyName, packageFamilyName, StringComparison.Ordinal) &&
                    (!requireStoreOrSystem ||
                     String.Equals(p.SignatureKind, "Store", StringComparison.OrdinalIgnoreCase) ||
                     String.Equals(p.SignatureKind, "System", StringComparison.OrdinalIgnoreCase)))
                .OrderByDescending(p => ParseSortableVersion(p.Version))
                .ToList();

            foreach (var pkg in packages)
            {
                if (!String.IsNullOrEmpty(expectedAumid) && !String.IsNullOrEmpty(pkg.Aumid) &&
                    !String.Equals(pkg.Aumid, expectedAumid, StringComparison.OrdinalIgnoreCase))
                    continue;
                if (String.IsNullOrEmpty(pkg.ExecutablePath) || !File.Exists(pkg.ExecutablePath)) continue;
                if (HasReparsePointInPath(pkg.ExecutablePath)) continue;
                pkg.ExecutablePath = Path.GetFullPath(pkg.ExecutablePath);
                if (String.IsNullOrEmpty(pkg.Aumid)) pkg.Aumid = expectedAumid;
                return pkg;
            }
            return null;
        }

        private AppxPackageRecord FindMatchingAppxByExecutable(string packageFamilyName, string normalizedExePath, bool requireStoreOrSystem)
        {
            var packages = QueryAppx(packageFamilyName);
            foreach (var pkg in packages)
            {
                if (pkg == null || !pkg.StatusOk || String.IsNullOrEmpty(pkg.ExecutablePath)) continue;
                if (requireStoreOrSystem &&
                    !String.Equals(pkg.SignatureKind, "Store", StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(pkg.SignatureKind, "System", StringComparison.OrdinalIgnoreCase))
                    continue;
                try
                {
                    if (String.Equals(Path.GetFullPath(pkg.ExecutablePath), normalizedExePath, StringComparison.OrdinalIgnoreCase))
                        return pkg;
                }
                catch { }
            }
            return null;
        }

        private static bool IsValidOpenAiSignature(SignatureCheckResult sig)
        {
            if (sig == null || !sig.Trusted || !sig.HasCodeSigningEku) return false;
            return OpenAiSimpleNames.Contains(sig.SimpleName ?? "") && OpenAiOrgPattern.IsMatch(sig.Subject ?? "");
        }

        private static bool IsValidGoogleSignature(SignatureCheckResult sig)
        {
            if (sig == null || !sig.Trusted || !sig.HasCodeSigningEku) return false;
            return GoogleSimpleNames.Contains(sig.SimpleName ?? "") && GoogleOrgPattern.IsMatch(sig.Subject ?? "");
        }

        private static bool IsValidAnthropicSignature(SignatureCheckResult sig)
        {
            if (sig == null || !sig.Trusted || !sig.HasCodeSigningEku) return false;
            return AnthropicSimpleNames.Contains(sig.SimpleName ?? "") && AnthropicOrgPattern.IsMatch(sig.Subject ?? "");
        }

        private static bool IsValidCodexDesktopMetadata(FileVersionSnapshot ver)
        {
            if (ver == null) return false;
            var product = (ver.ProductName ?? "").Trim();
            var desc = (ver.FileDescription ?? "").Trim();
            var orig = (ver.OriginalFilename ?? "").Trim();
            // Reject CLI binaries (e.g. resources\codex.exe) that carry OpenAI's signature but lack Desktop ProductName.
            if (product.Length == 0) return false;
            if (!String.IsNullOrEmpty(orig) && CodexHelperOriginalNames.Contains(orig)) return false;
            if (product.IndexOf("cli", StringComparison.OrdinalIgnoreCase) >= 0 ||
                desc.IndexOf("cli", StringComparison.OrdinalIgnoreCase) >= 0 ||
                desc.IndexOf("command line", StringComparison.OrdinalIgnoreCase) >= 0)
                return false;
            return product.IndexOf("codex", StringComparison.OrdinalIgnoreCase) >= 0 ||
                product.IndexOf("chatgpt", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool IsValidClaudeDesktopMetadata(FileVersionSnapshot ver)
        {
            if (ver == null) return false;
            var product = (ver.ProductName ?? "").Trim();
            var desc = (ver.FileDescription ?? "").Trim();
            if (product.Length == 0) return false;
            if (product.IndexOf("code", StringComparison.OrdinalIgnoreCase) >= 0 ||
                product.IndexOf("cli", StringComparison.OrdinalIgnoreCase) >= 0 ||
                desc.IndexOf("cli", StringComparison.OrdinalIgnoreCase) >= 0)
                return false;
            return product.IndexOf("claude", StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool MatchesDesktopProduct(FileVersionSnapshot ver, string[] keywords)
        {
            if (ver == null) return false;
            var product = (ver.ProductName ?? "").Trim();
            var desc = (ver.FileDescription ?? "").Trim();
            if (product.Length == 0 && desc.Length == 0) return false;
            var haystack = product + " " + desc;
            foreach (var kw in keywords)
            {
                if (haystack.IndexOf(kw, StringComparison.OrdinalIgnoreCase) >= 0) return true;
            }
            return false;
        }

        private static string FormatSignatureReason(SignatureCheckResult sig)
        {
            if (sig == null) return "未检测到数字签名";
            if (!sig.Trusted) return String.IsNullOrEmpty(sig.StatusMessage) ? "签名无效或未签名" : sig.StatusMessage;
            if (!sig.HasCodeSigningEku) return "证书缺少代码签名用途（EKU）";
            return "签名发布者不匹配（" + SafeMeta(sig.SimpleName) + "）";
        }

        private static string SafeMeta(string value)
        {
            return String.IsNullOrWhiteSpace(value) ? "无" : value.Trim();
        }

        private static string FirstNonEmpty(params string[] values)
        {
            foreach (var v in values)
            {
                if (!String.IsNullOrWhiteSpace(v)) return v.Trim();
            }
            return "";
        }

        private static bool ContainsIgnoreCase(string text, string part)
        {
            return !String.IsNullOrEmpty(text) && !String.IsNullOrEmpty(part) &&
                text.IndexOf(part, StringComparison.OrdinalIgnoreCase) >= 0;
        }

        private static bool IsPathRunning(List<RunningProcessRecord> processes, string normalizedPath)
        {
            if (processes == null || String.IsNullOrEmpty(normalizedPath)) return false;
            foreach (var p in processes)
            {
                if (p == null || String.IsNullOrEmpty(p.ExecutablePath)) continue;
                try
                {
                    if (String.Equals(Path.GetFullPath(p.ExecutablePath), normalizedPath, StringComparison.OrdinalIgnoreCase))
                        return true;
                }
                catch { }
            }
            return false;
        }

        private string FindOtherRunningCodexDesktop(List<RunningProcessRecord> processes, string selectedPath)
        {
            if (processes == null) return null;
            var checkedPaths = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var p in processes)
            {
                if (p == null || String.IsNullOrEmpty(p.ExecutablePath)) continue;
                var leaf = Path.GetFileName(p.ExecutablePath);
                if (!String.Equals(leaf, "Codex.exe", StringComparison.OrdinalIgnoreCase) &&
                    !String.Equals(leaf, "ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                    continue;
                string normalized;
                try { normalized = Path.GetFullPath(p.ExecutablePath); }
                catch { continue; }
                if (!checkedPaths.Add(normalized)) continue;
                if (!String.IsNullOrEmpty(selectedPath) &&
                    String.Equals(normalized, selectedPath, StringComparison.OrdinalIgnoreCase))
                    continue;
                // Only flag verified Codex Desktop executables, never CLI subprocesses like resources\codex.exe.
                var v = VerifyCodex(normalized, "exe", null, null);
                if (v.Verified) return normalized;
            }
            return null;
        }

        private static string FindOtherRunningExecutable(
            List<RunningProcessRecord> processes,
            string[] fileNames,
            string selectedPath)
        {
            if (processes == null) return null;
            foreach (var p in processes)
            {
                if (p == null || String.IsNullOrEmpty(p.ExecutablePath)) continue;
                var leaf = Path.GetFileName(p.ExecutablePath);
                bool matchesName = fileNames.Any(n => String.Equals(n, leaf, StringComparison.OrdinalIgnoreCase));
                if (!matchesName) continue;
                string normalized;
                try { normalized = Path.GetFullPath(p.ExecutablePath); }
                catch { normalized = p.ExecutablePath; }
                if (String.IsNullOrEmpty(selectedPath) ||
                    !String.Equals(normalized, selectedPath, StringComparison.OrdinalIgnoreCase))
                {
                    return normalized;
                }
            }
            return null;
        }

        private static string TryNormalizeExistingPath(string raw)
        {
            if (String.IsNullOrWhiteSpace(raw) || !IsLocalDriveAbsolutePath(raw.Trim())) return null;
            try
            {
                var full = Path.GetFullPath(raw.Trim());
                return File.Exists(full) ? full : null;
            }
            catch { return null; }
        }

        private static IEnumerable<string> ExtractUninstallExecutables(UninstallAppRecord entry, string[] expectedExeNames)
        {
            var found = new List<string>();
            if (!String.IsNullOrWhiteSpace(entry.DisplayIcon))
            {
                var icon = entry.DisplayIcon.Trim().Trim('"');
                var comma = icon.LastIndexOf(',');
                if (comma > 2 && icon.Substring(comma + 1).Trim().All(c => Char.IsDigit(c) || c == '-'))
                    icon = icon.Substring(0, comma).Trim().Trim('"');
                if (icon.EndsWith(".exe", StringComparison.OrdinalIgnoreCase) && IsLocalDriveAbsolutePath(icon))
                    found.Add(icon);
            }
            if (!String.IsNullOrWhiteSpace(entry.InstallLocation))
            {
                var loc = entry.InstallLocation.Trim().Trim('"');
                if (IsLocalDriveAbsolutePath(loc))
                {
                    foreach (var name in expectedExeNames)
                    {
                        try { found.Add(Path.Combine(loc, name)); }
                        catch { }
                    }
                }
            }
            return found;
        }

        private static void AddStandardCodexPaths(List<DiscoveredPathEntry> list)
        {
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var pfx86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var roots = new List<string>();
            if (!String.IsNullOrEmpty(pf)) roots.Add(Path.Combine(pf, "OpenAI"));
            if (!String.IsNullOrEmpty(pfx86)) roots.Add(Path.Combine(pfx86, "OpenAI"));
            if (!String.IsNullOrEmpty(local))
            {
                roots.Add(Path.Combine(local, "Programs"));
                roots.Add(Path.Combine(local, "Programs", "OpenAI"));
            }
            foreach (var r in roots)
            {
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(r, "Codex", "Codex.exe"), Source = "常用安装目录" });
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(r, "Codex", "ChatGPT.exe"), Source = "常用安装目录" });
            }
        }

        private static void AddStandardAntigravityPaths(List<DiscoveredPathEntry> list)
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var pfx86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            if (!String.IsNullOrEmpty(local))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(local, "Programs", "Antigravity", "Antigravity.exe"), Source = "常用安装目录" });
            if (!String.IsNullOrEmpty(pf))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(pf, "Antigravity", "Antigravity.exe"), Source = "常用安装目录" });
            if (!String.IsNullOrEmpty(pfx86))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(pfx86, "Antigravity", "Antigravity.exe"), Source = "常用安装目录" });
        }

        private static void AddStandardClaudeDesktopPaths(List<DiscoveredPathEntry> list)
        {
            var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            var pf = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
            var pfx86 = Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86);
            if (!String.IsNullOrEmpty(local))
            {
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(local, "AnthropicClaude", "claude.exe"), Source = "常用安装目录" });
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(local, "Programs", "claude-desktop", "Claude.exe"), Source = "常用安装目录" });
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(local, "Programs", "Claude", "Claude.exe"), Source = "常用安装目录" });
            }
            if (!String.IsNullOrEmpty(pf))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(pf, "Claude", "Claude.exe"), Source = "常用安装目录" });
            if (!String.IsNullOrEmpty(pfx86))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(pfx86, "Claude", "Claude.exe"), Source = "常用安装目录" });
        }

        private static void AddStandardClaudeCliPaths(List<DiscoveredPathEntry> list)
        {
            var home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            var appData = Environment.GetFolderPath(Environment.SpecialFolder.ApplicationData);
            if (!String.IsNullOrEmpty(home))
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(home, ".local", "bin", "claude.exe"), Source = "用户本地目录" });

            var envPath = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (var raw in envPath.Split(Path.PathSeparator))
            {
                var dir = raw.Trim().Trim('"');
                if (dir.Length == 0 || !IsLocalDriveAbsolutePath(dir)) continue;
                try { list.Add(new DiscoveredPathEntry { Path = Path.Combine(dir, "claude.exe"), Source = "PATH 环境变量" }); }
                catch { }
            }

            if (!String.IsNullOrEmpty(appData))
            {
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "bin", "claude.exe"), Source = "npm 全局包" });
                list.Add(new DiscoveredPathEntry { Path = Path.Combine(appData, "npm", "node_modules", "@anthropic-ai", "claude-code", "cli.js"), Source = "npm 全局包" });
            }
        }

        private static AntigravityBridgeProbe ReadAntigravityBridgeReadOnly()
        {
            var probe = new AntigravityBridgeProbe();
            try
            {
                var local = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (String.IsNullOrEmpty(local)) return probe;
                var stateDir = Path.Combine(local, "DeskDuo", "AntigravityBridge");
                var configPath = Path.Combine(stateDir, "config.json");
                var registrationPath = Path.Combine(stateDir, "registration.json");
                var permitPath = Path.Combine(stateDir, "permit.json");
                probe.ConfigPath = configPath;

                if (!File.Exists(registrationPath)) return probe;
                var serializer = new JavaScriptSerializer { MaxJsonLength = 256 * 1024 };
                var owner = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(registrationPath, Encoding.UTF8));
                if (owner == null) return probe;

                probe.Registered = true;
                string scope, installId;
                TryGetOptionalString(owner, "scope", out scope);
                TryGetOptionalString(owner, "installationId", out installId);
                probe.Scope = scope == "global" ? "global" : "project";

                if (File.Exists(configPath) && File.Exists(permitPath))
                {
                    var current = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(configPath, Encoding.UTF8));
                    var grant = serializer.Deserialize<Dictionary<string, object>>(File.ReadAllText(permitPath, Encoding.UTF8));
                    string mode, curId, grantId, curAt, grantAt;
                    if (current != null && grant != null &&
                        TryGetOptionalString(current, "mode", out mode) && mode == "installed" &&
                        TryGetOptionalString(current, "installationId", out curId) && curId == installId &&
                        TryGetOptionalString(grant, "installationId", out grantId) && grantId == installId &&
                        TryGetOptionalString(current, "enabledAt", out curAt) &&
                        TryGetOptionalString(grant, "enabledAt", out grantAt) && curAt == grantAt)
                    {
                        probe.Enabled = true;
                    }
                }
            }
            catch
            {
                probe.Note = "无法读取 Antigravity 桥接状态（只读检查）";
            }
            return probe;
        }

        private sealed class ProviderHealthSnapshot
        {
            public bool Ready;
            public bool SessionsReadable;
            public string Status = "";
            public string Label = "";
        }

        public static string CompactGatewayProviderStatusJson(string rawSnapshotJson)
        {
            if (String.IsNullOrWhiteSpace(rawSnapshotJson) ||
                rawSnapshotJson.Length > DesktopBindings.MaxLocalSnapshotProjectionChars)
                return null;
            try
            {
                var serializer = new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxLocalSnapshotProjectionChars };
                var root = serializer.Deserialize<Dictionary<string, object>>(rawSnapshotJson);
                if (root == null) return null;

                object providersObj;
                if (root.TryGetValue("providers", out providersObj))
                {
                    var arr = providersObj as IList;
                    if (arr != null)
                    {
                        var compactList = new List<object>();
                        foreach (var item in arr)
                        {
                            var map = item as Dictionary<string, object>;
                            if (map == null) continue;
                            string agent;
                            if (!TryGetOptionalString(map, "agent", out agent) || String.IsNullOrWhiteSpace(agent))
                                continue;
                            var entry = new Dictionary<string, object> { { "agent", agent.Trim() } };
                            CopyOptionalCompactField(map, entry, "status");
                            CopyOptionalCompactField(map, entry, "statusLabel");
                            CopyOptionalCompactField(map, entry, "totalLoaded");
                            CopyOptionalCompactField(map, entry, "runningCount");
                            CopyOptionalCompactField(map, entry, "backgroundCount");
                            CopyOptionalCompactField(map, entry, "needsMeCount");
                            CopyOptionalCompactField(map, entry, "partial");
                            CopyOptionalCompactField(map, entry, "error");
                            CopyOptionalCompactField(map, entry, "runtimeLabel");
                            CopyOptionalCompactField(map, entry, "sessionsReadable");
                            object capsObj;
                            if (map.TryGetValue("capabilities", out capsObj) && capsObj is Dictionary<string, object>)
                            {
                                var capsIn = (Dictionary<string, object>)capsObj;
                                var capsOut = new Dictionary<string, object>();
                                foreach (var kv in capsIn)
                                {
                                    if (kv.Value is bool) capsOut[kv.Key] = kv.Value;
                                }
                                entry["capabilities"] = capsOut;
                            }
                            compactList.Add(entry);
                        }
                        var compact = new Dictionary<string, object>
                        {
                            { "ok", GetOptionalBool(root, "ok", true) },
                            { "providers", compactList.ToArray() }
                        };
                        return new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxProviderStatusJsonChars }.Serialize(compact);
                    }

                    var mapProviders = providersObj as Dictionary<string, object>;
                    if (mapProviders != null)
                    {
                        var compactMap = new Dictionary<string, object>();
                        foreach (var kv in mapProviders)
                        {
                            var p = kv.Value as Dictionary<string, object>;
                            if (p == null) continue;
                            var entry = new Dictionary<string, object>();
                            CopyOptionalCompactField(p, entry, "status");
                            CopyOptionalCompactField(p, entry, "label");
                            CopyOptionalCompactField(p, entry, "sessionsReadable");
                            compactMap[kv.Key] = entry;
                        }
                        var compact = new Dictionary<string, object>
                        {
                            { "ok", GetOptionalBool(root, "ok", true) },
                            { "providers", compactMap }
                        };
                        CopyOptionalCompactField(root, compact, "codex");
                        CopyOptionalCompactField(root, compact, "transport");
                        return new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxProviderStatusJsonChars }.Serialize(compact);
                    }
                }

                string codexStatus;
                if (TryGetOptionalString(root, "codex", out codexStatus) && !String.IsNullOrEmpty(codexStatus))
                {
                    var compact = new Dictionary<string, object> { { "ok", GetOptionalBool(root, "ok", true) } };
                    CopyOptionalCompactField(root, compact, "codex");
                    CopyOptionalCompactField(root, compact, "transport");
                    return new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxProviderStatusJsonChars }.Serialize(compact);
                }
            }
            catch { /* Ignore unparseable snapshot input. */ }
            return null;
        }

        private static void CopyOptionalCompactField(Dictionary<string, object> source, Dictionary<string, object> target, string key)
        {
            object value;
            if (source == null || !source.TryGetValue(key, out value) || value == null) return;
            if (value is string || value is bool || value is int || value is long || value is double || value is decimal)
                target[key] = value;
        }

        private static Dictionary<string, ProviderHealthSnapshot> ParseGatewayProviderStatus(string json)
        {
            var result = new Dictionary<string, ProviderHealthSnapshot>(StringComparer.OrdinalIgnoreCase);
            if (String.IsNullOrWhiteSpace(json) || json.Length > DesktopBindings.MaxProviderStatusJsonChars) return result;
            try
            {
                var root = new JavaScriptSerializer { MaxJsonLength = DesktopBindings.MaxProviderStatusJsonChars }.Deserialize<Dictionary<string, object>>(json);
                if (root == null) return result;

                object providersObj;
                if (root.TryGetValue("providers", out providersObj))
                {
                    // Format 1: /api/desktop-workbench/snapshot array of providers
                    var arr = providersObj as IList;
                    if (arr != null)
                    {
                        foreach (var item in arr)
                        {
                            var map = item as Dictionary<string, object>;
                            if (map == null) continue;
                            string agent, status, statusLabel;
                            TryGetOptionalString(map, "agent", out agent);
                            TryGetOptionalString(map, "status", out status);
                            TryGetOptionalString(map, "statusLabel", out statusLabel);
                            if (String.IsNullOrEmpty(agent)) continue;
                            bool ready = String.Equals(status, "ready", StringComparison.OrdinalIgnoreCase);
                            bool readable = ready;
                            object capsObj;
                            if (map.TryGetValue("capabilities", out capsObj) && capsObj is Dictionary<string, object>)
                            {
                                var caps = (Dictionary<string, object>)capsObj;
                                readable = GetOptionalBool(caps, "list", readable);
                            }
                            if (map.ContainsKey("sessionsReadable"))
                                readable = GetOptionalBool(map, "sessionsReadable", readable);

                            result[agent] = new ProviderHealthSnapshot
                            {
                                Ready = ready,
                                SessionsReadable = readable,
                                Status = status,
                                Label = statusLabel
                            };
                        }
                        return result;
                    }

                    // Format 2: /health map { providers: { codex: {...}, antigravity: {...}, claude: {...} } }
                    var mapProviders = providersObj as Dictionary<string, object>;
                    if (mapProviders != null)
                    {
                        foreach (var kv in mapProviders)
                        {
                            var p = kv.Value as Dictionary<string, object>;
                            if (p == null) continue;
                            string status, label;
                            TryGetOptionalString(p, "status", out status);
                            TryGetOptionalString(p, "label", out label);
                            bool ready = String.Equals(status, "ready", StringComparison.OrdinalIgnoreCase);
                            bool readable = GetOptionalBool(p, "sessionsReadable", ready);
                            result[kv.Key] = new ProviderHealthSnapshot
                            {
                                Ready = ready,
                                SessionsReadable = readable,
                                Status = status,
                                Label = label
                            };
                        }
                    }
                }

                // Also inspect top-level /health codex/transport fields if codex entry missing
                if (!result.ContainsKey("codex"))
                {
                    string codexStatus, transport;
                    if (TryGetOptionalString(root, "codex", out codexStatus) && !String.IsNullOrEmpty(codexStatus))
                    {
                        TryGetOptionalString(root, "transport", out transport);
                        bool ready = String.Equals(codexStatus, "ready", StringComparison.OrdinalIgnoreCase) &&
                            String.Equals(transport, "desktop", StringComparison.OrdinalIgnoreCase);
                        result["codex"] = new ProviderHealthSnapshot
                        {
                            Ready = ready,
                            SessionsReadable = ready,
                            Status = codexStatus,
                            Label = ready ? "已连接" : "等待桌面连接"
                        };
                    }
                }
            }
            catch { /* Ignore unparseable optional status hint. */ }
            return result;
        }

        private static bool GetOptionalBool(Dictionary<string, object> map, string key, bool fallback)
        {
            object value;
            if (map != null && map.TryGetValue(key, out value) && value is bool)
                return (bool)value;
            return fallback;
        }

        private static string NormalizeAppId(string app)
        {
            if (String.IsNullOrWhiteSpace(app)) return null;
            var key = app.Trim();
            if (String.Equals(key, "codex", StringComparison.OrdinalIgnoreCase)) return "codex";
            if (String.Equals(key, "antigravity", StringComparison.OrdinalIgnoreCase)) return "antigravity";
            if (String.Equals(key, "claudeDesktop", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(key, "claude-desktop", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(key, "claude", StringComparison.OrdinalIgnoreCase)) return "claudeDesktop";
            if (String.Equals(key, "claudeCli", StringComparison.OrdinalIgnoreCase) ||
                String.Equals(key, "claude-cli", StringComparison.OrdinalIgnoreCase)) return "claudeCli";
            return null;
        }

        private static string MakeCandidateId(string app, string kind, string seed)
        {
            using (var sha = SHA256.Create())
            {
                var raw = (app + "|" + kind + "|" + (seed ?? "")).ToLowerInvariant();
                var hash = sha.ComputeHash(Encoding.UTF8.GetBytes(raw));
                var sb = new StringBuilder(16);
                for (int i = 0; i < 8; i++) sb.Append(hash[i].ToString("x2", CultureInfo.InvariantCulture));
                return app + "-" + sb.ToString();
            }
        }

        private static Version ParseSortableVersion(string text)
        {
            Version v;
            if (!String.IsNullOrWhiteSpace(text) && Version.TryParse(text.Trim(), out v))
                return v;
            return new Version(0, 0, 0, 0);
        }

        private static string QuoteProcessArg(string value)
        {
            var sb = new StringBuilder("\"");
            int slashes = 0;
            foreach (var c in value ?? "")
            {
                if (c == '\\') { slashes++; continue; }
                if (c == '"') { sb.Append('\\', slashes * 2 + 1); sb.Append(c); slashes = 0; continue; }
                sb.Append('\\', slashes); slashes = 0; sb.Append(c);
            }
            sb.Append('\\', slashes * 2);
            sb.Append('"');
            return sb.ToString();
        }

        private static bool IsRecoverableIoOrParseError(Exception ex)
        {
            return ex is IOException || ex is UnauthorizedAccessException || ex is ArgumentException ||
                ex is InvalidOperationException || ex is NotSupportedException || ex is SecurityException;
        }

        private static Dictionary<string, object> Fail(string code, string error)
        {
            return new Dictionary<string, object>
            {
                { "ok", false },
                { "code", code },
                { "error", error }
            };
        }

        // ===== Native Windows P/Invoke helpers (read-only, zero external dependencies) =====

        private static class NativeWinVerifyTrust
        {
            private static readonly Guid ActionGenericVerifyV2 = new Guid("00AAC56B-CD44-11d0-8CC2-00C04FC295EE");
            private const uint WTD_UI_NONE = 2;
            private const uint WTD_REVOKE_NONE = 0;
            private const uint WTD_REVOKE_WHOLECHAIN = 1;
            private const uint WTD_CHOICE_FILE = 1;
            private const uint WTD_STATEACTION_VERIFY = 1;
            private const uint WTD_STATEACTION_CLOSE = 2;
            private const uint WTD_CACHE_ONLY_URL_RETRIEVAL = 0x10000000;
            private const uint CERT_E_REVOKED = 0x800B010C;
            private const uint CERT_E_REVOCATION_FAILURE = 0x800B010E;
            private const uint CRYPT_E_REVOCATION_OFFLINE = 0x80092013;

            [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
            private struct WINTRUST_FILE_INFO
            {
                public uint cbStruct;
                public string pcwszFilePath;
                public IntPtr hFile;
                public IntPtr pgKnownSubject;
            }

            [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
            private struct WINTRUST_DATA
            {
                public uint cbStruct;
                public IntPtr pPolicyCallbackData;
                public IntPtr pSIPClientData;
                public uint dwUIChoice;
                public uint fdwRevocationChecks;
                public uint dwUnionChoice;
                public IntPtr pFile;
                public uint dwStateAction;
                public IntPtr hWVTStateData;
                public string pwszURLReference;
                public uint dwProvFlags;
                public uint dwUIContext;
            }

            [DllImport("wintrust.dll", ExactSpelling = true, SetLastError = false, CharSet = CharSet.Unicode)]
            private static extern uint WinVerifyTrust(IntPtr hwnd, [MarshalAs(UnmanagedType.LPStruct)] Guid pgActionID, ref WINTRUST_DATA pWVTData);

            private static uint InvokeTrust(string filePath, uint revokeChecks, uint provFlags)
            {
                var fi = new WINTRUST_FILE_INFO
                {
                    cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)),
                    pcwszFilePath = filePath
                };
                IntPtr pFile = Marshal.AllocHGlobal(Marshal.SizeOf(typeof(WINTRUST_FILE_INFO)));
                try
                {
                    Marshal.StructureToPtr(fi, pFile, false);
                    var data = new WINTRUST_DATA
                    {
                        cbStruct = (uint)Marshal.SizeOf(typeof(WINTRUST_DATA)),
                        dwUIChoice = WTD_UI_NONE,
                        fdwRevocationChecks = revokeChecks,
                        dwUnionChoice = WTD_CHOICE_FILE,
                        pFile = pFile,
                        dwStateAction = WTD_STATEACTION_VERIFY,
                        dwProvFlags = provFlags
                    };
                    uint status = WinVerifyTrust(IntPtr.Zero, ActionGenericVerifyV2, ref data);
                    data.dwStateAction = WTD_STATEACTION_CLOSE;
                    WinVerifyTrust(IntPtr.Zero, ActionGenericVerifyV2, ref data);
                    return status;
                }
                finally
                {
                    Marshal.DestroyStructure(pFile, typeof(WINTRUST_FILE_INFO));
                    Marshal.FreeHGlobal(pFile);
                }
            }

            public static SignatureCheckResult VerifyFile(string filePath)
            {
                var result = new SignatureCheckResult();
                try
                {
                    uint status = InvokeTrust(filePath, WTD_REVOKE_WHOLECHAIN, WTD_CACHE_ONLY_URL_RETRIEVAL);
                    if (status == CERT_E_REVOCATION_FAILURE || status == CRYPT_E_REVOCATION_OFFLINE)
                    {
                        // Offline/uncached CRL fallback: still verifies cryptographic hash + trusted root chain.
                        status = InvokeTrust(filePath, WTD_REVOKE_NONE, WTD_CACHE_ONLY_URL_RETRIEVAL);
                    }

                    if (status != 0)
                    {
                        result.Trusted = false;
                        result.StatusMessage = status == CERT_E_REVOKED
                            ? "证书已被吊销"
                            : String.Format(CultureInfo.InvariantCulture, "WinVerifyTrust 未通过 (0x{0:X8})", status);
                        return result;
                    }

                    using (var baseCert = X509Certificate.CreateFromSignedFile(filePath))
                    using (var cert = new X509Certificate2(baseCert))
                    {
                        result.Trusted = true;
                        result.Subject = cert.Subject ?? "";
                        result.SimpleName = cert.GetNameInfo(X509NameType.SimpleName, false) ?? "";
                        foreach (var ext in cert.Extensions)
                        {
                            var eku = ext as X509EnhancedKeyUsageExtension;
                            if (eku == null) continue;
                            foreach (Oid oid in eku.EnhancedKeyUsages)
                            {
                                if (oid != null && String.Equals(oid.Value, "1.3.6.1.5.5.7.3.3", StringComparison.Ordinal))
                                {
                                    result.HasCodeSigningEku = true;
                                    break;
                                }
                            }
                        }
                    }
                    return result;
                }
                catch (Exception ex)
                {
                    result.Trusted = false;
                    result.StatusMessage = ex.Message;
                    return result;
                }
            }
        }

        private static class NativeAppxDiscovery
        {
            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
            private static extern int GetPackagesByPackageFamily(
                string packageFamilyName,
                ref uint count,
                IntPtr[] packageFullNames,
                ref uint bufferLength,
                IntPtr buffer);

            [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
            private static extern int GetPackagePathByFullName(
                string packageFullName,
                ref uint pathLength,
                StringBuilder path);

            public static List<AppxPackageRecord> QueryByFamily(string packageFamilyName)
            {
                var list = new List<AppxPackageRecord>();
                if (String.IsNullOrWhiteSpace(packageFamilyName)) return list;

                try
                {
                    uint count = 0;
                    uint bufferLength = 0;
                    int rc = GetPackagesByPackageFamily(packageFamilyName, ref count, null, ref bufferLength, IntPtr.Zero);
                    if (rc != 122 || count == 0 || bufferLength == 0) return list;

                    var ptrs = new IntPtr[count];
                    IntPtr unmanagedBuffer = Marshal.AllocHGlobal((int)(bufferLength * 2));
                    try
                    {
                        rc = GetPackagesByPackageFamily(packageFamilyName, ref count, ptrs, ref bufferLength, unmanagedBuffer);
                        if (rc != 0) return list;

                        for (uint i = 0; i < count; i++)
                        {
                            if (ptrs[i] == IntPtr.Zero) continue;
                            var fullName = Marshal.PtrToStringUni(ptrs[i]);
                            if (String.IsNullOrEmpty(fullName)) continue;

                            uint pathLen = 0;
                            int pathRc = GetPackagePathByFullName(fullName, ref pathLen, null);
                            if (pathRc != 122 || pathLen == 0) continue;
                            var sb = new StringBuilder((int)pathLen);
                            if (GetPackagePathByFullName(fullName, ref pathLen, sb) != 0) continue;

                            var installLocation = sb.ToString();
                            var parsed = ParseManifestRecord(packageFamilyName, fullName, installLocation);
                            if (parsed != null) list.Add(parsed);
                        }
                    }
                    finally
                    {
                        Marshal.FreeHGlobal(unmanagedBuffer);
                    }
                }
                catch { /* Non-fatal read-only discovery failure. */ }

                return list;
            }

            private static AppxPackageRecord ParseManifestRecord(string family, string fullName, string installLocation)
            {
                var manifestPath = Path.Combine(installLocation, "AppxManifest.xml");
                if (!File.Exists(manifestPath)) return null;

                var doc = new XmlDocument { XmlResolver = null };
                var settings = new XmlReaderSettings { DtdProcessing = DtdProcessing.Prohibit, XmlResolver = null };
                using (var reader = XmlReader.Create(manifestPath, settings))
                {
                    doc.Load(reader);
                }

                string version = ExtractVersionFromFullName(fullName);
                var ns = new XmlNamespaceManager(doc.NameTable);
                var rootNs = doc.DocumentElement != null ? doc.DocumentElement.NamespaceURI : "";
                if (!String.IsNullOrEmpty(rootNs)) ns.AddNamespace("m", rootNs);

                var identity = doc.SelectSingleNode(String.IsNullOrEmpty(rootNs) ? "//Identity" : "//m:Identity", ns);
                if (identity != null && identity.Attributes != null && identity.Attributes["Version"] != null)
                    version = identity.Attributes["Version"].Value;

                var apps = doc.SelectNodes(String.IsNullOrEmpty(rootNs) ? "//Applications/Application" : "//m:Applications/m:Application", ns);
                if (apps == null) return null;

                foreach (XmlNode appNode in apps)
                {
                    if (appNode == null || appNode.Attributes == null) continue;
                    var idAttr = appNode.Attributes["Id"];
                    var exeAttr = appNode.Attributes["Executable"];
                    if (idAttr == null || exeAttr == null) continue;

                    var appId = idAttr.Value;
                    var relExe = exeAttr.Value;
                    if (String.IsNullOrWhiteSpace(appId) || String.IsNullOrWhiteSpace(relExe)) continue;

                    // Codex Store package enforces exact Id=App + FullTrustApplication + app\Codex|ChatGPT.exe
                    if (String.Equals(family, DesktopBindings.CodexStoreFamilyName, StringComparison.Ordinal))
                    {
                        var entryPoint = appNode.Attributes["EntryPoint"] != null ? appNode.Attributes["EntryPoint"].Value : "";
                        if (!String.Equals(appId, "App", StringComparison.Ordinal) ||
                            !String.Equals(entryPoint, "Windows.FullTrustApplication", StringComparison.Ordinal) ||
                            !Regex.IsMatch(relExe, @"^app[\\/](?:Codex|ChatGPT)\.exe$", RegexOptions.IgnoreCase))
                            continue;
                    }

                    var fullExe = Path.GetFullPath(Path.Combine(installLocation, relExe));
                    if (!fullExe.StartsWith(Path.GetFullPath(installLocation).TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase))
                        continue;

                    var signatureKind = File.Exists(Path.Combine(installLocation, "AppxSignature.p7x")) ? "Store" : "Developer";
                    return new AppxPackageRecord
                    {
                        PackageFamilyName = family,
                        PackageFullName = fullName,
                        Version = version,
                        InstallLocation = installLocation,
                        ExecutablePath = fullExe,
                        Aumid = family + "!" + appId,
                        SignatureKind = signatureKind,
                        StatusOk = File.Exists(fullExe)
                    };
                }
                return null;
            }

            private static string ExtractVersionFromFullName(string fullName)
            {
                var parts = (fullName ?? "").Split('_');
                return parts.Length >= 2 ? parts[1] : "";
            }
        }

        private static class NativeAppxActivation
        {
            [ComImport, Guid("2E941141-7F97-4756-BA1D-9DECDE894A3D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
            private interface IApplicationActivationManager
            {
                [PreserveSig]
                int ActivateApplication(
                    [MarshalAs(UnmanagedType.LPWStr)] string appUserModelId,
                    [MarshalAs(UnmanagedType.LPWStr)] string arguments,
                    uint options,
                    out uint processId);
            }

            public static uint Activate(string aumid, string arguments)
            {
                var clsid = new Guid("45BA127D-10A8-46EA-8AB7-56EA9078943C");
                var manager = (IApplicationActivationManager)Activator.CreateInstance(Type.GetTypeFromCLSID(clsid, true));
                try
                {
                    const uint NoErrorUi = 2;
                    uint pid;
                    Marshal.ThrowExceptionForHR(manager.ActivateApplication(aumid, arguments ?? "", NoErrorUi, out pid));
                    return pid;
                }
                finally
                {
                    Marshal.ReleaseComObject(manager);
                }
            }
        }

        private static class NativeProcessDiscovery
        {
            private const uint PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern IntPtr OpenProcess(uint desiredAccess, bool inheritHandle, int processId);

            [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)]
            private static extern bool QueryFullProcessImageName(IntPtr hProcess, uint flags, StringBuilder exeName, ref uint size);

            [DllImport("kernel32.dll", SetLastError = true)]
            private static extern bool CloseHandle(IntPtr hObject);

            public static List<RunningProcessRecord> QuerySessionProcesses()
            {
                var list = new List<RunningProcessRecord>();
                int currentSession;
                try { currentSession = Process.GetCurrentProcess().SessionId; }
                catch { return list; }

                var targetNames = new[] { "Codex", "ChatGPT", "Antigravity", "Claude" };
                foreach (var name in targetNames)
                {
                    Process[] procs;
                    try { procs = Process.GetProcessesByName(name); }
                    catch { continue; }

                    foreach (var p in procs)
                    {
                        try
                        {
                            if (p.SessionId != currentSession) continue;
                            var imagePath = TryGetProcessPath(p.Id);
                            if (String.IsNullOrEmpty(imagePath)) continue;
                            list.Add(new RunningProcessRecord
                            {
                                ProcessId = p.Id,
                                Name = p.ProcessName,
                                ExecutablePath = imagePath,
                                SessionId = p.SessionId
                            });
                        }
                        catch { }
                        finally { p.Dispose(); }
                    }
                }
                return list;
            }

            private static string TryGetProcessPath(int pid)
            {
                IntPtr handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, false, pid);
                if (handle == IntPtr.Zero) return null;
                try
                {
                    uint size = 1024;
                    var sb = new StringBuilder((int)size);
                    if (QueryFullProcessImageName(handle, 0, sb, ref size))
                        return sb.ToString();
                    return null;
                }
                finally
                {
                    CloseHandle(handle);
                }
            }
        }

        private static class NativeRegistryDiscovery
        {
            public static List<UninstallAppRecord> ReadUninstallEntries()
            {
                var results = new List<UninstallAppRecord>();
                ReadUninstallHive(Registry.CurrentUser, @"Software\Microsoft\Windows\CurrentVersion\Uninstall", "已安装应用注册表 (HKCU)", results);
                ReadUninstallHive(Registry.LocalMachine, @"Software\Microsoft\Windows\CurrentVersion\Uninstall", "已安装应用注册表 (HKLM)", results);
                ReadUninstallHive(Registry.LocalMachine, @"Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall", "已安装应用注册表 (WOW6432)", results);
                return results;
            }

            private static void ReadUninstallHive(RegistryKey root, string subKeyPath, string sourceLabel, List<UninstallAppRecord> target)
            {
                try
                {
                    using (var key = root.OpenSubKey(subKeyPath, false))
                    {
                        if (key == null) return;
                        foreach (var name in key.GetSubKeyNames())
                        {
                            try
                            {
                                using (var sub = key.OpenSubKey(name, false))
                                {
                                    if (sub == null) continue;
                                    var displayName = sub.GetValue("DisplayName") as string;
                                    if (String.IsNullOrWhiteSpace(displayName)) continue;
                                    if (displayName.IndexOf("Codex", StringComparison.OrdinalIgnoreCase) < 0 &&
                                        displayName.IndexOf("Antigravity", StringComparison.OrdinalIgnoreCase) < 0 &&
                                        displayName.IndexOf("Claude", StringComparison.OrdinalIgnoreCase) < 0)
                                        continue;

                                    target.Add(new UninstallAppRecord
                                    {
                                        DisplayName = displayName.Trim(),
                                        DisplayVersion = (sub.GetValue("DisplayVersion") as string ?? "").Trim(),
                                        Publisher = (sub.GetValue("Publisher") as string ?? "").Trim(),
                                        InstallLocation = (sub.GetValue("InstallLocation") as string ?? "").Trim(),
                                        DisplayIcon = (sub.GetValue("DisplayIcon") as string ?? "").Trim(),
                                        Source = sourceLabel
                                    });
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
            }

            public static List<string> ReadWslDistributions()
            {
                var distros = new List<string>();
                var seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
                try
                {
                    // Strictly read-only registry inspection: NEVER executes wsl.exe or wakes WSL distros.
                    using (var lxss = Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Lxss", false))
                    {
                        if (lxss == null) return distros;
                        foreach (var subName in lxss.GetSubKeyNames())
                        {
                            try
                            {
                                using (var sub = lxss.OpenSubKey(subName, false))
                                {
                                    if (sub == null) continue;
                                    var distro = (sub.GetValue("DistributionName") as string ?? "").Trim();
                                    if (ClaudeConfiguration.ValidWslDistribution(distro) && seen.Add(distro))
                                        distros.Add(distro);
                                }
                            }
                            catch { }
                        }
                    }
                }
                catch { }
                distros.Sort(StringComparer.OrdinalIgnoreCase);
                return distros;
            }
        }
    }
}
