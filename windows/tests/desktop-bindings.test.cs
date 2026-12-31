using DeskDuoTray;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Text;
using System.Web.Script.Serialization;

internal static class DesktopBindingsTestRunner
{
    private static int passed = 0;

    private static void Expect(bool condition, string label)
    {
        if (!condition) throw new Exception("ASSERTION FAILED: " + label);
        passed++;
    }

    private static void ExpectEqual(object actual, object expected, string label)
    {
        if (!Equals(actual, expected))
            throw new Exception("ASSERTION FAILED: " + label + " (expected=[" + expected + "], actual=[" + actual + "])");
        passed++;
    }

    private static Dictionary<string, object> Dict(Dictionary<string, object> map, string key)
    {
        object v;
        if (map == null || !map.TryGetValue(key, out v) || !(v is Dictionary<string, object>))
            throw new Exception("Missing dictionary key: " + key);
        return (Dictionary<string, object>)v;
    }

    private static string Str(Dictionary<string, object> map, string key)
    {
        object v;
        return map != null && map.TryGetValue(key, out v) ? v as string : null;
    }

    private static bool Bool(Dictionary<string, object> map, string key)
    {
        object v;
        if (map == null || !map.TryGetValue(key, out v) || !(v is bool))
            throw new Exception("Missing bool key: " + key);
        return (bool)v;
    }

    private static IList List(Dictionary<string, object> map, string key)
    {
        object v;
        if (map == null || !map.TryGetValue(key, out v) || !(v is IList))
            throw new Exception("Missing list key: " + key);
        return (IList)v;
    }

    private static string WriteDummyFile(string path, string content = "MZ-synthetic-binary-never-executed")
    {
        var dir = Path.GetDirectoryName(path);
        if (!String.IsNullOrEmpty(dir)) Directory.CreateDirectory(dir);
        File.WriteAllText(path, content, new UTF8Encoding(false));
        return Path.GetFullPath(path);
    }

    private static bool TryCreateDirectoryJunction(string junctionPath, string targetDir)
    {
        try
        {
            var info = new ProcessStartInfo("cmd.exe", "/c mklink /J \"" + junctionPath + "\" \"" + targetDir + "\"")
            {
                UseShellExecute = false,
                CreateNoWindow = true,
                RedirectStandardOutput = true,
                RedirectStandardError = true
            };
            using (var proc = Process.Start(info))
            {
                if (proc == null) return false;
                proc.WaitForExit(5000);
                return proc.ExitCode == 0 && Directory.Exists(junctionPath);
            }
        }
        catch { return false; }
    }

    private static string ResolveTestRoot()
    {
        var baseDir = Directory.Exists(@"E:\")
            ? @"E:\temp\AgentRelay-Desktop-D834"
            : Path.GetTempPath();
        return Path.Combine(baseDir, "desktop-bindings-test-" + Guid.NewGuid().ToString("N"));
    }

    private static int Main()
    {
        Console.OutputEncoding = new UTF8Encoding(false);
        var root = ResolveTestRoot();
        Directory.CreateDirectory(root);
        try
        {
            Console.WriteLine("Running TestD05...");
            TestD05DiscoveryDedupAndChinesePaths(root);
            Console.WriteLine("Running TestD06...");
            TestD06PersistenceAppxSurvivalInvalidAndReset(root);
            Console.WriteLine("Running TestD07...");
            TestD07NegativeInputsReparseAndCorruptConfig(root);
            Console.WriteLine("Running TestClaudeCli...");
            TestClaudeCliAndWslRuntimeSwitch(root);
            Console.WriteLine("Running TestRealWinVerifyTrust...");
            TestRealWinVerifyTrustAndReadOnlyProbes(root);
            Console.WriteLine("Running TestLargeSnapshotCompactProviderProjectionAndOversizedGuard...");
            TestLargeSnapshotCompactProviderProjectionAndOversizedGuard(root);
            Console.WriteLine("Running TestHeavyDiscoveryCacheLiveOverlayAndInvalidation...");
            TestHeavyDiscoveryCacheLiveOverlayAndInvalidation(root);
            Console.WriteLine("PASS: DesktopBindingsTestRunner (" + passed + " assertions passed)");
            return 0;
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("FAILED: " + ex.GetType().FullName + ": " + ex.Message);
            Console.Error.WriteLine(ex.StackTrace);
            return 1;
        }
        finally
        {
            try
            {
                if (Directory.Exists(root)) Directory.Delete(root, true);
            }
            catch { /* Best-effort cleanup. */ }
        }
    }

    private static SignatureCheckResult OpenAiSig()
    {
        return new SignatureCheckResult
        {
            Trusted = true,
            SimpleName = "OpenAI OpCo, LLC",
            Subject = "CN=\"OpenAI OpCo, LLC\", O=\"OpenAI OpCo, LLC\", L=San Francisco, S=California, C=US",
            HasCodeSigningEku = true
        };
    }

    private static SignatureCheckResult GoogleSig()
    {
        return new SignatureCheckResult
        {
            Trusted = true,
            SimpleName = "Google LLC",
            Subject = "CN=Google LLC, O=Google LLC, L=Mountain View, S=California, C=US",
            HasCodeSigningEku = true
        };
    }

    private static SignatureCheckResult AnthropicSig()
    {
        return new SignatureCheckResult
        {
            Trusted = true,
            SimpleName = "Anthropic, PBC",
            Subject = "CN=\"Anthropic, PBC\", O=\"Anthropic, PBC\", L=San Francisco, S=California, C=US",
            HasCodeSigningEku = true
        };
    }

    private static void TestD05DiscoveryDedupAndChinesePaths(string root)
    {
        var caseRoot = Path.Combine(root, "d05 测试 目录");
        var dataDir = Path.Combine(caseRoot, "网关 数据");

        var storeCodexV1 = WriteDummyFile(Path.Combine(caseRoot, "WindowsApps", "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0", "app", "ChatGPT.exe"));
        var storeCodexCli = WriteDummyFile(Path.Combine(caseRoot, "WindowsApps", "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0", "app", "resources", "codex.exe"));
        var storeChromeProxy = WriteDummyFile(Path.Combine(caseRoot, "WindowsApps", "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0", "app", "chrome_proxy.exe"));
        var standaloneCodex = WriteDummyFile(Path.Combine(caseRoot, "测试 目录", "Codex 桌面版", "Codex.exe"));

        var agV1 = WriteDummyFile(Path.Combine(caseRoot, "测试 目录", "Antigravity v2.42", "Antigravity.exe"));
        var agV2 = WriteDummyFile(Path.Combine(caseRoot, "测试 目录", "Antigravity v2.43", "Antigravity.exe"));
        var fakeAgTools = WriteDummyFile(Path.Combine(caseRoot, "Antigravity Tools", "antigravity_tools.exe"));
        var googleChrome = WriteDummyFile(Path.Combine(caseRoot, "Google", "Chrome", "chrome.exe"));

        var sigs = new Dictionary<string, SignatureCheckResult>(StringComparer.OrdinalIgnoreCase)
        {
            { storeCodexV1, OpenAiSig() },
            { storeCodexCli, OpenAiSig() }, // Same OpenAI signature, NO desktop ProductName!
            { storeChromeProxy, OpenAiSig() },
            { standaloneCodex, OpenAiSig() },
            { agV1, GoogleSig() },
            { agV2, GoogleSig() },
            { fakeAgTools, new SignatureCheckResult { Trusted = true, SimpleName = "lbjlaq", Subject = "CN=lbjlaq, O=lbjlaq", HasCodeSigningEku = true } },
            { googleChrome, GoogleSig() }
        };

        var vers = new Dictionary<string, FileVersionSnapshot>(StringComparer.OrdinalIgnoreCase)
        {
            { storeCodexV1, new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", OriginalFilename = "chrome.exe", ProductVersion = "159.0.8154.113" } },
            { storeCodexCli, new FileVersionSnapshot { ProductName = "", FileDescription = "", OriginalFilename = "", ProductVersion = "" } },
            { storeChromeProxy, new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", OriginalFilename = "chrome_proxy.exe", ProductVersion = "159.0.8154.113" } },
            { standaloneCodex, new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex Desktop", ProductVersion = "25.9.0" } },
            { agV1, new FileVersionSnapshot { ProductName = "Antigravity", FileDescription = "Antigravity", FileVersion = "2.42.0" } },
            { agV2, new FileVersionSnapshot { ProductName = "Antigravity", FileDescription = "Antigravity", FileVersion = "2.43.1" } },
            { fakeAgTools, new FileVersionSnapshot { ProductName = "Antigravity Tools", FileDescription = "Antigravity Tools", FileVersion = "4.1.31" } },
            { googleChrome, new FileVersionSnapshot { ProductName = "Google Chrome", FileDescription = "Google Chrome", FileVersion = "131.0.0.0" } }
        };

        var env = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            VerifyAuthenticode = p => sigs.ContainsKey(p) ? sigs[p] : new SignatureCheckResult { Trusted = false, StatusMessage = "未签名" },
            ReadFileVersion = p => vers.ContainsKey(p) ? vers[p] : new FileVersionSnapshot(),
            QueryAppxPackages = fam => fam == DesktopBindings.CodexStoreFamilyName
                ? new List<AppxPackageRecord>
                {
                    new AppxPackageRecord
                    {
                        PackageFamilyName = DesktopBindings.CodexStoreFamilyName,
                        PackageFullName = "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0",
                        Version = "26.1.0.0",
                        InstallLocation = Path.GetDirectoryName(Path.GetDirectoryName(storeCodexV1)),
                        ExecutablePath = storeCodexV1,
                        Aumid = DesktopBindings.CodexStoreAumid,
                        SignatureKind = "Store",
                        StatusOk = true
                    }
                }
                : new List<AppxPackageRecord>(),
            DiscoverStandardPaths = app =>
            {
                if (app == "codex")
                    return new List<DiscoveredPathEntry>
                    {
                        new DiscoveredPathEntry { Path = standaloneCodex, Source = "常用安装目录" },
                        new DiscoveredPathEntry { Path = standaloneCodex, Source = "重复目录条目" },
                        new DiscoveredPathEntry { Path = storeCodexCli, Source = "CLI 子进程路径" }
                    };
                if (app == "antigravity")
                    return new List<DiscoveredPathEntry>
                    {
                        new DiscoveredPathEntry { Path = agV1, Source = "常用安装目录" },
                        new DiscoveredPathEntry { Path = agV2, Source = "常用安装目录" }
                    };
                return new List<DiscoveredPathEntry>();
            },
            ReadUninstallEntries = () => new List<UninstallAppRecord>
            {
                new UninstallAppRecord { DisplayName = "Antigravity 2.43.1", DisplayIcon = "\"" + agV2 + "\",0", Source = "注册表" },
                new UninstallAppRecord { DisplayName = "Antigravity Tools", DisplayIcon = fakeAgTools, Source = "注册表" }
            },
            QueryRunningProcesses = () => new List<RunningProcessRecord>
            {
                new RunningProcessRecord { ProcessId = 1001, Name = "ChatGPT", ExecutablePath = storeCodexV1 },
                new RunningProcessRecord { ProcessId = 1002, Name = "codex", ExecutablePath = storeCodexCli },
                new RunningProcessRecord { ProcessId = 1003, Name = "Antigravity", ExecutablePath = agV2 }
            },
            ReadWslDistros = () => new List<string> { "Ubuntu-24.04" },
            ReadAntigravityBridgeStatus = _ => new AntigravityBridgeProbe { Registered = true, Enabled = true, Scope = "global", SidecarRunning = true }
        };

        var svc = new DesktopBindingService(env);
        var scan = svc.ScanAll(dataDir, null);
        Expect(Bool(scan, "ok"), "D05 scan succeeds offline without gateway");

        var apps = Dict(scan, "apps");
        var codex = Dict(apps, "codex");
        var codexCandidates = List(codex, "candidates");
        ExpectEqual(codexCandidates.Count, 2, "D05 Codex deduplicates duplicates and excludes resources\\codex.exe CLI");
        ExpectEqual(Str(codex, "bindingStatus"), "auto", "D05 Codex starts in auto");
        Expect(Bool(codex, "discovered") && Bool(codex, "pathVerified") && !Bool(codex, "bindingSaved") &&
            Bool(codex, "processRunning") && !Bool(codex, "bridgeConnected") && !Bool(codex, "sessionsReadable"),
            "D05 Codex 6 independent booleans honest offline");

        // Verify Codex CLI binary carrying OpenAI signature is REJECTED for Codex Desktop!
        var rejectCli = svc.VerifyTarget("codex", storeCodexCli);
        Expect(!Bool(rejectCli, "verified"), "D05/#249 resources\\codex.exe CLI rejected as Codex Desktop");
        ExpectEqual(Str(rejectCli, "code"), "codex_cli_or_product_mismatch", "D05/#249 CLI rejection code");

        var rejectProxy = svc.VerifyTarget("codex", storeChromeProxy);
        Expect(!Bool(rejectProxy, "verified"), "D05/#249 chrome_proxy.exe rejected as Codex Desktop");

        // Verify Antigravity dedup & rejecting third-party / non-Antigravity Google binary
        var ag = Dict(apps, "antigravity");
        var agCandidates = List(ag, "candidates");
        ExpectEqual(agCandidates.Count, 2, "D05 Antigravity keeps both distinct versions and deduplicates registry/running duplicates");
        Expect(!Bool(svc.VerifyTarget("antigravity", fakeAgTools), "verified"), "D05 third-party Antigravity Tools rejected");
        Expect(!Bool(svc.VerifyTarget("antigravity", googleChrome), "verified"), "D05 Google Chrome rejected as Antigravity");

        // Save manual Antigravity v2.42 (Chinese + spaces path), then re-scan: must NOT overwrite manual selection!
        var saveAg = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "antigravity" }, { "path", agV1 } });
        Expect(Bool(saveAg, "ok") && Bool(saveAg, "saved"), "D05 save Antigravity with Chinese + spaces path");

        // Coexistence: switch Codex between standalone .exe and Store AppX, re-scan preserves manual choice across both!
        var saveStandaloneCodex = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "kind", "exe" }, { "path", standaloneCodex } });
        Expect(Bool(saveStandaloneCodex, "ok") && Str(saveStandaloneCodex, "kind") == "exe", "D05 save standalone Codex exe alongside Store AppX");
        var rescanStandalone = svc.ScanAll(dataDir);
        var codexStandalone = Dict(Dict(rescanStandalone, "apps"), "codex");
        ExpectEqual(Str(codexStandalone, "selectedKind"), "exe", "D05 standalone Codex selectedKind");
        ExpectEqual(Str(codexStandalone, "selectedPath"), standaloneCodex, "D05 standalone Codex selectedPath");
        ExpectEqual(Str(codexStandalone, "boundPath"), standaloneCodex, "D05 standalone Codex boundPath");
        ExpectEqual(Str(codexStandalone, "resolvedPath"), standaloneCodex, "D05 standalone Codex resolvedPath");
        ExpectEqual(List(codexStandalone, "candidates").Count, 2, "D05 both Store AppX and standalone Codex remain listed");

        // Switch back to Store AppX explicitly and re-scan
        var saveStoreCodex = svc.SaveBinding(dataDir, new Dictionary<string, object>
        {
            { "app", "codex" },
            { "kind", "appx" },
            { "packageFamilyName", DesktopBindings.CodexStoreFamilyName },
            { "aumid", DesktopBindings.CodexStoreAumid }
        });
        Expect(Bool(saveStoreCodex, "ok") && Str(saveStoreCodex, "kind") == "appx", "D05 switch Codex from standalone exe to Store AppX");
        var rescanStore = svc.ScanAll(dataDir);
        var codexStore = Dict(Dict(rescanStore, "apps"), "codex");
        ExpectEqual(Str(codexStore, "selectedKind"), "appx", "D05 Store Codex selectedKind");
        ExpectEqual(Str(codexStore, "selectedPackageFamilyName"), DesktopBindings.CodexStoreFamilyName, "D05 Store Codex selectedPackageFamilyName");
        ExpectEqual(Str(codexStore, "selectedAumid"), DesktopBindings.CodexStoreAumid, "D05 Store Codex selectedAumid");
        ExpectEqual(Str(codexStore, "packageFamilyName"), DesktopBindings.CodexStoreFamilyName, "D05 Store Codex packageFamilyName alias");
        ExpectEqual(Str(codexStore, "aumid"), DesktopBindings.CodexStoreAumid, "D05 Store Codex aumid alias");

        // Verify VerifyTarget returns resolvedPath and publisher for UI display
        var verifyAg = svc.VerifyTarget("antigravity", agV1);
        Expect(Bool(verifyAg, "verified") && Str(verifyAg, "resolvedPath") == agV1 && Str(verifyAg, "publisher") == "Google LLC",
            "D05 VerifyTarget returns resolvedPath and publisher");

        var rescan = svc.ScanAll(dataDir, "{\"providers\":[{\"agent\":\"antigravity\",\"status\":\"ready\",\"capabilities\":{\"list\":true}}]}");
        var agAfter = Dict(Dict(rescan, "apps"), "antigravity");
        ExpectEqual(Str(agAfter, "mode"), "manual", "D05 rescan preserves manual mode");
        ExpectEqual(Str(agAfter, "bindingStatus"), "valid", "D05 rescan keeps manual valid");
        ExpectEqual(Str(agAfter, "selectedPath"), agV1, "D05 rescan preserves manual selected path");
        ExpectEqual(Str(agAfter, "boundPath"), agV1, "D05 rescan exposes boundPath alias");
        ExpectEqual(Str(agAfter, "resolvedPath"), agV1, "D05 rescan exposes resolvedPath alias");
        // agV2 is running & bridge is active, while agV1 is bound and NOT running -> must NOT misattribute bridge!
        Expect(!Bool(agAfter, "processRunning"), "D05 custom bound Antigravity is not running");
        Expect(!Bool(agAfter, "bridgeConnected"), "D05 bridge from other running instance not misattributed to custom path");
        Expect(!String.IsNullOrEmpty(Str(agAfter, "multiInstanceNote")), "D05 multiInstanceNote warns honestly");
    }

    private static void TestD06PersistenceAppxSurvivalInvalidAndReset(string root)
    {
        var caseRoot = Path.Combine(root, "d06 绑定 持久");
        var dataDir = Path.Combine(caseRoot, "数据 目录");
        var claudeProject = Path.Combine(caseRoot, "我的 项目");
        Directory.CreateDirectory(claudeProject);

        var codexStoreV1 = WriteDummyFile(Path.Combine(caseRoot, "WindowsApps", "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0", "app", "ChatGPT.exe"));
        var codexStoreV2 = WriteDummyFile(Path.Combine(caseRoot, "WindowsApps", "OpenAI.Codex_26.1218.0.0_x64__2p2nqsd0c76g0", "app", "ChatGPT.exe"));
        var codexFallbackExe = WriteDummyFile(Path.Combine(caseRoot, "OpenAI", "Codex", "Codex.exe"));
        var agV1 = WriteDummyFile(Path.Combine(caseRoot, "Antigravity A", "Antigravity.exe"));
        var agV2 = WriteDummyFile(Path.Combine(caseRoot, "Antigravity B", "Antigravity.exe"));
        var claudeDesk = WriteDummyFile(Path.Combine(caseRoot, "Claude Desktop", "Claude.exe"));
        var claudeCli = WriteDummyFile(Path.Combine(caseRoot, "Claude CLI", "claude.exe"));

        var activeStoreVersion = "v1";
        var launchedExes = new List<ProcessStartInfo>();
        var activatedAumids = new List<string>();

        Func<DesktopBindingEnvironment> makeEnv = () => new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            VerifyAuthenticode = p =>
            {
                if (p.IndexOf("Codex", StringComparison.OrdinalIgnoreCase) >= 0 || p.IndexOf("ChatGPT", StringComparison.OrdinalIgnoreCase) >= 0) return OpenAiSig();
                if (p.IndexOf("Antigravity", StringComparison.OrdinalIgnoreCase) >= 0) return GoogleSig();
                if (p.IndexOf("Claude", StringComparison.OrdinalIgnoreCase) >= 0) return AnthropicSig();
                return new SignatureCheckResult { Trusted = false };
            },
            ReadFileVersion = p =>
            {
                if (p.IndexOf("Codex", StringComparison.OrdinalIgnoreCase) >= 0 || p.IndexOf("ChatGPT", StringComparison.OrdinalIgnoreCase) >= 0)
                    return new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", ProductVersion = "26.1" };
                if (p.IndexOf("Antigravity", StringComparison.OrdinalIgnoreCase) >= 0)
                    return new FileVersionSnapshot { ProductName = "Antigravity", FileDescription = "Antigravity", FileVersion = "2.43" };
                if (p == claudeDesk)
                    return new FileVersionSnapshot { ProductName = "Claude", FileDescription = "Claude", ProductVersion = "18.1" };
                if (p == claudeCli)
                    return new FileVersionSnapshot { ProductName = "Claude Code", FileDescription = "Claude Code CLI", ProductVersion = "2.1" };
                return new FileVersionSnapshot();
            },
            QueryAppxPackages = fam =>
            {
                if (fam != DesktopBindings.CodexStoreFamilyName) return new List<AppxPackageRecord>();
                if (activeStoreVersion == "v1")
                    return new List<AppxPackageRecord>
                    {
                        new AppxPackageRecord
                        {
                            PackageFamilyName = DesktopBindings.CodexStoreFamilyName,
                            PackageFullName = "OpenAI.Codex_26.1.0.0_x64__2p2nqsd0c76g0",
                            Version = "26.1.0.0",
                            ExecutablePath = codexStoreV1,
                            Aumid = DesktopBindings.CodexStoreAumid,
                            SignatureKind = "Store",
                            StatusOk = true
                        }
                    };
                if (activeStoreVersion == "v2")
                    return new List<AppxPackageRecord>
                    {
                        new AppxPackageRecord
                        {
                            PackageFamilyName = DesktopBindings.CodexStoreFamilyName,
                            PackageFullName = "OpenAI.Codex_26.1218.0.0_x64__2p2nqsd0c76g0",
                            Version = "26.1218.0.0",
                            ExecutablePath = codexStoreV2,
                            Aumid = DesktopBindings.CodexStoreAumid,
                            SignatureKind = "Store",
                            StatusOk = true
                        }
                    };
                return new List<AppxPackageRecord>();
            },
            DiscoverStandardPaths = app =>
            {
                if (app == "codex") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = codexFallbackExe, Source = "常用目录" } };
                if (app == "antigravity") return new List<DiscoveredPathEntry>
                {
                    new DiscoveredPathEntry { Path = agV1, Source = "常用目录" },
                    new DiscoveredPathEntry { Path = agV2, Source = "常用目录" }
                };
                if (app == "claudeDesktop") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = claudeDesk, Source = "常用目录" } };
                return new List<DiscoveredPathEntry>();
            },
            QueryRunningProcesses = () => new List<RunningProcessRecord>(),
            ReadUninstallEntries = () => new List<UninstallAppRecord>(),
            ReadWslDistros = () => new List<string>(),
            ReadAntigravityBridgeStatus = _ => new AntigravityBridgeProbe(),
            StartProcess = info => { launchedExes.Add(info); return new LaunchProcessResult { Ok = true, ProcessId = 4242 }; },
            ActivateAppx = (aumid, args) => { activatedAumids.Add(aumid); return new LaunchProcessResult { Ok = true, ProcessId = 5151 }; }
        };

        var svc1 = new DesktopBindingService(makeEnv());

        // 1. Bind Codex via Store path -> auto-upgrades to resilient Store AppX identity!
        var saveCodex = svc1.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "path", codexStoreV1 } });
        Expect(Bool(saveCodex, "ok") && Str(saveCodex, "kind") == "appx", "D06 Store exe binding upgrades to resilient appx identity");
        ExpectEqual(Str(saveCodex, "packageFamilyName"), DesktopBindings.CodexStoreFamilyName, "D06 stores PackageFamilyName");
        ExpectEqual(Str(saveCodex, "aumid"), DesktopBindings.CodexStoreAumid, "D06 stores AUMID");

        // Save Antigravity, Claude Desktop, and Claude CLI with authorized project
        Expect(Bool(svc1.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "antigravity" }, { "path", agV1 } }), "ok"), "D06 save Antigravity");
        Expect(Bool(svc1.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "claudeDesktop" }, { "path", claudeDesk } }), "ok"), "D06 save Claude Desktop");
        var claudeCfg = ClaudeConfiguration.Load(dataDir);
        claudeCfg.Enabled = true;
        claudeCfg.Executable = claudeCli;
        claudeCfg.Projects.Add(new ClaudeProject { Id = "proj-1", Name = "我的项目", Cwd = claudeProject });
        claudeCfg.Save(dataDir);

        // 2. Simulate Store upgrade (v1 deleted, v2 installed) & host restart (fresh DesktopBindingService)
        File.Delete(codexStoreV1);
        activeStoreVersion = "v2";
        var svc2 = new DesktopBindingService(makeEnv());
        var afterUpgrade = svc2.ScanAll(dataDir);
        var codexAfterUpgrade = Dict(Dict(afterUpgrade, "apps"), "codex");
        ExpectEqual(Str(codexAfterUpgrade, "bindingStatus"), "valid", "D06 Store identity survives version upgrade");
        ExpectEqual(Str(codexAfterUpgrade, "selectedPath"), codexStoreV2, "D06 Store resolves new upgraded exe dynamically");

        // Launch Codex Store binding safely via AUMID
        var launchCodex = svc2.LaunchBoundApp(dataDir, "codex");
        Expect(Bool(launchCodex, "ok") && Str(launchCodex, "launchedKind") == "appx", "D06 LaunchBoundApp activates Store AUMID");
        ExpectEqual(activatedAumids.Count, 1, "D06 single Store activation");

        // Launch Antigravity safely via ProcessStartInfo (UseShellExecute = false)
        var launchAg = svc2.LaunchBoundApp(dataDir, "antigravity");
        Expect(Bool(launchAg, "ok") && launchedExes.Count == 1, "D06 LaunchBoundApp launches exact bound Antigravity");
        Expect(!launchedExes[0].UseShellExecute && launchedExes[0].FileName == agV1 && launchedExes[0].Arguments == "",
            "D06 LaunchBoundApp uses UseShellExecute=false with zero shell concatenation");

        // 3. Bound Antigravity disappears -> bindingStatus == invalid WITHOUT silent fallback to agV2, launch refused!
        File.Delete(agV1);
        var afterDelete = svc2.ScanAll(dataDir);
        var agInvalid = Dict(Dict(afterDelete, "apps"), "antigravity");
        ExpectEqual(Str(agInvalid, "bindingStatus"), "invalid", "D06 deleted bound exe reports invalid");
        Expect(Bool(agInvalid, "bindingSaved") && !Bool(agInvalid, "pathVerified"), "D06 deleted bound exe keeps bindingSaved=true and pathVerified=false");
        Expect(!String.IsNullOrEmpty(Str(agInvalid, "bindingInvalidReason")), "D06 provides clear invalid reason");
        ExpectEqual(Str(agInvalid, "selectedPath"), agV1, "D06 does NOT silently switch to agV2");

        var refusedLaunch = svc2.LaunchBoundApp(dataDir, "antigravity");
        Expect(!Bool(refusedLaunch, "ok") && Str(refusedLaunch, "code") == "binding_invalid", "D06 LaunchBoundApp refuses missing bound exe without fallback");
        ExpectEqual(launchedExes.Count, 1, "D06 refused launch did not spawn any process");

        // Store package uninstalled -> bindingStatus == invalid WITHOUT silent fallback to standalone codexFallbackExe!
        activeStoreVersion = "none";
        var afterUninstall = svc2.ScanAll(dataDir);
        var codexInvalid = Dict(Dict(afterUninstall, "apps"), "codex");
        ExpectEqual(Str(codexInvalid, "bindingStatus"), "invalid", "D06 uninstalled Store package reports invalid without falling back to exe");
        Expect(!Bool(svc2.LaunchBoundApp(dataDir, "codex"), "ok"), "D06 LaunchBoundApp refuses uninstalled Store package");

        // 4. ResetToAuto("antigravity") clears ONLY Antigravity while preserving Codex, Claude Desktop, and Claude CLI projects!
        activeStoreVersion = "v2";
        var resetAg = svc2.ResetToAuto(dataDir, "antigravity");
        Expect(Bool(resetAg, "ok"), "D06 ResetToAuto antigravity succeeds");
        var afterReset = svc2.ScanAll(dataDir);
        var agAuto = Dict(Dict(afterReset, "apps"), "antigravity");
        ExpectEqual(Str(agAuto, "mode"), "auto", "D06 Antigravity reset to auto");
        ExpectEqual(Str(agAuto, "bindingStatus"), "auto", "D06 Antigravity auto picks remaining verified agV2");
        ExpectEqual(Str(agAuto, "selectedPath"), agV2, "D06 Antigravity auto path is agV2");

        // Codex, Claude Desktop, and Claude CLI projects must remain completely untouched!
        var codexPreserved = Dict(Dict(afterReset, "apps"), "codex");
        ExpectEqual(Str(codexPreserved, "mode"), "manual", "D06 ResetToAuto antigravity preserved Codex binding");
        var storeReload = svc2.LoadStore(dataDir);
        ExpectEqual(storeReload.Store.ClaudeDesktop.Mode, "manual", "D06 ResetToAuto antigravity preserved Claude Desktop binding");
        var reloadedClaude = ClaudeConfiguration.Load(dataDir);
        Expect(reloadedClaude.Enabled && reloadedClaude.Projects.Count == 1 && reloadedClaude.Executable == claudeCli,
            "D06 ResetToAuto antigravity preserved Claude CLI config and authorized projects");

        // ResetToAuto("claudeCli") clears ONLY executable while preserving Projects and desktop-bindings.json!
        Expect(Bool(svc2.ResetToAuto(dataDir, "claudeCli"), "ok"), "D06 ResetToAuto claudeCli succeeds");
        reloadedClaude = ClaudeConfiguration.Load(dataDir);
        Expect(reloadedClaude.Executable == "" && reloadedClaude.Projects.Count == 1 && reloadedClaude.Projects[0].Cwd == claudeProject,
            "D06 ResetToAuto claudeCli clears only executable and preserves authorized projects");
        ExpectEqual(svc2.LoadStore(dataDir).Store.Codex.Mode, "manual", "D06 ResetToAuto claudeCli preserved desktop-bindings.json");
    }

    private static void TestD07NegativeInputsReparseAndCorruptConfig(string root)
    {
        var caseRoot = Path.Combine(root, "d07 负向安全");
        var dataDir = Path.Combine(caseRoot, "data");
        var validDir = Path.Combine(caseRoot, "real_app");
        var validCodex = WriteDummyFile(Path.Combine(validDir, "Codex.exe"));
        var unsignedFake = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.exe"));
        var cmdScript = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.cmd"), "@echo off");
        var batScript = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.bat"), "@echo off");
        var ps1Script = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.ps1"), "Write-Host hi");
        var lnkFile = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.lnk"), "shortcut");
        var vbsFile = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.vbs"), "WScript.Echo 1");
        var jsFile = WriteDummyFile(Path.Combine(caseRoot, "fake", "Codex.js"), "console.log(1)");
        var dirNamedExe = Path.Combine(caseRoot, "fake", "FolderNamed.exe");
        Directory.CreateDirectory(dirNamedExe);

        // Create a REAL NTFS directory junction (reparse point on parent segment!)
        var junctionDir = Path.Combine(caseRoot, "junction_app");
        var junctionCreated = TryCreateDirectoryJunction(junctionDir, validDir);
        Expect(junctionCreated, "D07 test created real NTFS directory junction");
        var pathViaJunction = Path.Combine(junctionDir, "Codex.exe");

        var env = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            VerifyAuthenticode = p => String.Equals(p, validCodex, StringComparison.OrdinalIgnoreCase)
                ? OpenAiSig()
                : new SignatureCheckResult { Trusted = false, StatusMessage = "文件未进行数字签名" },
            ReadFileVersion = p => new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", ProductVersion = "26.0" },
            QueryAppxPackages = _ => new List<AppxPackageRecord>(),
            QueryRunningProcesses = () => new List<RunningProcessRecord>(),
            ReadUninstallEntries = () => new List<UninstallAppRecord>(),
            ReadWslDistros = () => new List<string>(),
            ReadAntigravityBridgeStatus = _ => new AntigravityBridgeProbe()
        };

        var svc = new DesktopBindingService(env);

        // Save one valid binding first so we can verify ZERO failed calls clobber it!
        Expect(Bool(svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "path", validCodex } }), "ok"),
            "D07 baseline valid binding saved");
        var configPath = svc.ConfigPath(dataDir);
        var validSnapshot = File.ReadAllText(configPath, Encoding.UTF8);

        var badInputs = new[]
        {
            "",
            "   ",
            "Codex.exe",
            @".\Codex.exe",
            @"..\Codex.exe",
            @"C:Codex.exe",
            validCodex + " --remote-debugging-port=9229",
            "\"" + validCodex + "\"",
            validCodex + " & calc.exe",
            validCodex + "; whoami",
            validCodex + " | more",
            validCodex + " > out.txt",
            validCodex + " < in.txt",
            validCodex + " `calc`",
            validCodex + " $env:PATH",
            validCodex + "\ncalc.exe",
            validCodex + "\0.exe",
            @"\\server\share\Codex.exe",
            "//server/share/Codex.exe",
            @"\\.\C:\App\Codex.exe",
            @"\\?\C:\App\Codex.exe",
            validCodex + ":ads",
            Path.Combine(caseRoot, "real_app", "..", "real_app", "Codex.exe"),
            cmdScript,
            batScript,
            ps1Script,
            lnkFile,
            vbsFile,
            jsFile,
            dirNamedExe,
            Path.Combine(caseRoot, "nonexistent", "Codex.exe"),
            pathViaJunction,
            unsignedFake
        };

        foreach (var bad in badInputs)
        {
            var verify = svc.VerifyTarget("codex", bad);
            Expect(!Bool(verify, "verified"), "D07 VerifyTarget rejects: " + bad.Replace("\0", "\\0").Replace("\n", "\\n"));
            var save = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "path", bad } });
            Expect(!Bool(save, "ok"), "D07 SaveBinding rejects: " + bad.Replace("\0", "\\0").Replace("\n", "\\n"));
        }

        // Verify unsigned error explicitly states publisher signature failure
        var unsignedCheck = svc.VerifyTarget("codex", unsignedFake);
        Expect(Str(unsignedCheck, "verificationError").Contains("未通过发布者签名验证"),
            "D07 unsigned fake reports publisher signature failure");

        // Verify real NTFS junction specifically triggers path_reparse
        var junctionCheck = svc.VerifyTarget("codex", pathViaJunction);
        ExpectEqual(Str(junctionCheck, "code"), "path_reparse", "D07 real NTFS junction rejected as path_reparse");

        // Verify existing valid config remained byte-for-byte untouched!
        ExpectEqual(File.ReadAllText(configPath, Encoding.UTF8), validSnapshot, "D07 failed saves never clobber valid config");

        // File-level reparse point via hook
        var fileReparseEnv = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            CheckReparsePoint = p => String.Equals(p, validCodex, StringComparison.OrdinalIgnoreCase),
            VerifyAuthenticode = _ => OpenAiSig(),
            ReadFileVersion = _ => new FileVersionSnapshot { ProductName = "Codex" }
        };
        var fileReparseSvc = new DesktopBindingService(fileReparseEnv);
        ExpectEqual(Str(fileReparseSvc.VerifyTarget("codex", validCodex), "code"), "path_reparse", "D07 file-level reparse rejected");

        // Corrupt desktop-bindings.json must NOT be wiped by ScanAll, failed SaveBinding, or ResetToAuto!
        var corruptContent = "{ broken json not valid";
        File.WriteAllText(configPath, corruptContent, new UTF8Encoding(false));

        var corruptScan = svc.ScanAll(dataDir);
        Expect(!String.IsNullOrEmpty(Str(corruptScan, "configWarning")), "D07 corrupt config reports configWarning");
        ExpectEqual(File.ReadAllText(configPath, Encoding.UTF8), corruptContent, "D07 ScanAll preserves corrupt config untouched");

        var failedSaveOnCorrupt = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "path", unsignedFake } });
        Expect(!Bool(failedSaveOnCorrupt, "ok"), "D07 invalid save on corrupt config rejected");
        ExpectEqual(File.ReadAllText(configPath, Encoding.UTF8), corruptContent, "D07 failed save preserves corrupt config untouched");

        var resetOnCorrupt = svc.ResetToAuto(dataDir, "codex");
        Expect(!Bool(resetOnCorrupt, "ok") && Str(resetOnCorrupt, "code") == "config_corrupt", "D07 ResetToAuto does not silently wipe corrupt config");
        ExpectEqual(File.ReadAllText(configPath, Encoding.UTF8), corruptContent, "D07 ResetToAuto preserves corrupt config untouched");

        // Only explicit valid SaveBinding atomically replaces corrupt config!
        var recoverSave = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "codex" }, { "path", validCodex } });
        Expect(Bool(recoverSave, "ok"), "D07 explicit valid SaveBinding recovers from corrupt config");
        var cleanLoad = svc.LoadStore(dataDir);
        Expect(!cleanLoad.IsCorrupt && cleanLoad.Store.Codex.Mode == "manual" && cleanLoad.Store.Codex.ExecutablePath == validCodex,
            "D07 recovered config loads cleanly");
    }

    private static void TestClaudeCliAndWslRuntimeSwitch(string root)
    {
        var caseRoot = Path.Combine(root, "claude cli wsl");
        var dataDir = Path.Combine(caseRoot, "data");
        var projDir = Path.Combine(caseRoot, "测试 项目");
        Directory.CreateDirectory(projDir);

        var officialNpmDir = Path.Combine(caseRoot, "npm", "@anthropic-ai", "claude-code");
        var officialCliJs = WriteDummyFile(Path.Combine(officialNpmDir, "cli.js"), "#!/usr/bin/env node\nconsole.log('cli');");
        WriteDummyFile(Path.Combine(officialNpmDir, "package.json"), "{\"name\":\"@anthropic-ai/claude-code\",\"version\":\"1.0.42\"}");
        var randomCliJs = WriteDummyFile(Path.Combine(caseRoot, "random", "cli.js"), "console.log('untrusted');");
        var badCmd = WriteDummyFile(Path.Combine(caseRoot, "random", "claude.cmd"), "@echo off");

        var env = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            VerifyAuthenticode = _ => new SignatureCheckResult { Trusted = false },
            ReadFileVersion = _ => new FileVersionSnapshot(),
            QueryAppxPackages = _ => new List<AppxPackageRecord>(),
            QueryRunningProcesses = () => new List<RunningProcessRecord>(),
            ReadUninstallEntries = () => new List<UninstallAppRecord>(),
            ReadWslDistros = () => new List<string> { "Debian", "Ubuntu-24.04" },
            ReadAntigravityBridgeStatus = _ => new AntigravityBridgeProbe()
        };

        var svc = new DesktopBindingService(env);

        // Official @anthropic-ai/claude-code cli.js passes; random cli.js and .cmd fail
        Expect(Bool(svc.VerifyTarget("claudeCli", officialCliJs, null, null, null, "native"), "verified"),
            "Claude CLI accepts official @anthropic-ai/claude-code cli.js");
        Expect(!Bool(svc.VerifyTarget("claudeCli", randomCliJs, null, null, null, "native"), "verified"),
            "Claude CLI rejects arbitrary cli.js without official package.json");
        Expect(!Bool(svc.VerifyTarget("claudeCli", badCmd, null, null, null, "native"), "verified"),
            "Claude CLI rejects .cmd");

        // Configure native Claude CLI with an authorized project via ClaudeConfiguration
        var cfg = ClaudeConfiguration.Load(dataDir);
        cfg.Enabled = true;
        cfg.Runtime = "native";
        cfg.Executable = officialCliJs;
        cfg.Projects.Add(new ClaudeProject { Id = "p1", Name = "测试项目", Cwd = projDir });
        cfg.Save(dataDir);
        var claudeConfigPath = ClaudeConfiguration.ConfigPath(dataDir);
        var beforeSwitchBytes = File.ReadAllText(claudeConfigPath, Encoding.UTF8);

        // WSL rejects Windows paths
        var wslWinPath = svc.VerifyTarget("claudeCli", @"C:\Users\me\claude.exe", null, null, null, "wsl");
        Expect(!Bool(wslWinPath, "verified") && Str(wslWinPath, "code") == "wsl_windows_path_rejected",
            "WSL rejects Windows C:\\ path");
        var wslUncPath = svc.VerifyTarget("claudeCli", @"\\wsl.localhost\Ubuntu-24.04\home\me\.local\bin\claude", null, null, null, "wsl");
        Expect(!Bool(wslUncPath, "verified") && Str(wslUncPath, "code") == "wsl_windows_path_rejected",
            "WSL rejects UNC \\\\wsl.localhost path");
        Expect(Bool(svc.VerifyTarget("claudeCli", "/home/alice/.local/bin/claude", null, null, null, "wsl"), "verified"),
            "WSL accepts valid Linux absolute path");

        // Runtime switch native -> wsl WITHOUT confirmRuntimeSwitch MUST pause for confirmation & not mutate!
        var unconfirmed = svc.SaveBinding(dataDir, new Dictionary<string, object>
        {
            { "app", "claudeCli" },
            { "runtime", "wsl" },
            { "wslDistribution", "Ubuntu-24.04" },
            { "wslUser", "alice" },
            { "executablePath", "/home/alice/.local/bin/claude" }
        });
        Expect(!Bool(unconfirmed, "ok") && Bool(unconfirmed, "needsConfirmation"),
            "Claude native->wsl switch requires explicit confirmRuntimeSwitch");
        Expect(!String.IsNullOrEmpty(Str(unconfirmed, "warning")), "Runtime switch confirmation returns warning");
        ExpectEqual(File.ReadAllText(claudeConfigPath, Encoding.UTF8), beforeSwitchBytes,
            "Unconfirmed runtime switch does NOT mutate claude/config.json");

        // Confirmed switch with Windows path still fails cleanly without mutating!
        var badWslSave = svc.SaveBinding(dataDir, new Dictionary<string, object>
        {
            { "app", "claudeCli" },
            { "runtime", "wsl" },
            { "wslDistribution", "Ubuntu-24.04" },
            { "wslUser", "alice" },
            { "executablePath", @"C:\Users\alice\claude.exe" },
            { "confirmRuntimeSwitch", true }
        });
        Expect(!Bool(badWslSave, "ok") && Str(badWslSave, "code") == "wsl_windows_path_rejected",
            "Confirmed WSL save still rejects Windows executable path");
        ExpectEqual(File.ReadAllText(claudeConfigPath, Encoding.UTF8), beforeSwitchBytes,
            "Failed WSL save leaves claude/config.json untouched");

        // Confirmed valid switch succeeds and writes real ClaudeConfiguration!
        var confirmed = svc.SaveBinding(dataDir, new Dictionary<string, object>
        {
            { "app", "claudeCli" },
            { "runtime", "wsl" },
            { "wslDistribution", "Ubuntu-24.04" },
            { "wslUser", "alice" },
            { "wslNodeExecutable", "/usr/bin/node" },
            { "executablePath", "/home/alice/.local/bin/claude" },
            { "confirmRuntimeSwitch", true }
        });
        Expect(Bool(confirmed, "ok"), "Confirmed valid WSL switch succeeds");

        var reloaded = ClaudeConfiguration.Load(dataDir);
        Expect(reloaded.IsWsl && reloaded.WslDistribution == "Ubuntu-24.04" && reloaded.WslUser == "alice" &&
            reloaded.Executable == "/home/alice/.local/bin/claude" && reloaded.WslNodeExecutable == "/usr/bin/node",
            "WSL settings persisted to real claude/config.json via ClaudeConfiguration");

        // ScanAll reports read-only WSL distros and claudeEnv accurately, with independent claudeDesktop record
        var scan = svc.ScanAll(dataDir);
        var claudeEnv = Dict(scan, "claudeEnv");
        ExpectEqual(Str(claudeEnv, "runtime"), "wsl", "ScanAll reports WSL runtime");
        ExpectEqual(Str(claudeEnv, "wslDistribution"), "Ubuntu-24.04", "ScanAll reports WSL distro");
        ExpectEqual(List(claudeEnv, "wslDistrosAvailable").Count, 2, "ScanAll lists read-only WSL distros");
        var topClaudeDesktop = Dict(scan, "claudeDesktop");
        var envClaudeDesktop = Dict(claudeEnv, "desktopBinding");
        ExpectEqual(Str(topClaudeDesktop, "mode"), "auto", "Claude Desktop mode stays independent from Claude CLI WSL switch");
        ExpectEqual(Str(envClaudeDesktop, "mode"), "auto", "claudeEnv.desktopBinding mirrors independent Claude Desktop record");

        // Fresh service reload after switching reads back exact persisted WSL + independent Claude Desktop state
        var reloadedScan = new DesktopBindingService(env).ScanAll(dataDir);
        var reloadedEnv = Dict(reloadedScan, "claudeEnv");
        ExpectEqual(Str(reloadedEnv, "runtime"), "wsl", "Reload after restart preserves Claude CLI WSL runtime");
        ExpectEqual(Str(reloadedEnv, "wslExecutable"), "/home/alice/.local/bin/claude", "Reload after restart preserves WSL executable");
        ExpectEqual(Str(Dict(reloadedScan, "claudeDesktop"), "mode"), "auto", "Reload after restart keeps Claude Desktop independent");
    }

    private static void TestRealWinVerifyTrustAndReadOnlyProbes(string root)
    {
        // Use REAL NativeWinVerifyTrust (no mock VerifyAuthenticode!) against:
        // 1. An unsigned fake Codex.exe -> MUST be rejected!
        // 2. Real signed Microsoft Windows binary (notepad.exe) -> valid MS signature, WRONG publisher -> MUST be rejected for Codex/Antigravity/Claude!
        var realSvc = new DesktopBindingService(new DesktopBindingEnvironment { SkipDefaultDiscovery = true });
        var unsignedReal = WriteDummyFile(Path.Combine(root, "real-trust", "Codex.exe"), "unsigned PE fake");
        var unsignedRes = realSvc.VerifyTarget("codex", unsignedReal);
        Expect(!Bool(unsignedRes, "verified") && Str(unsignedRes, "code") == "signature_invalid",
            "Real WinVerifyTrust rejects unsigned fake Codex.exe");

        var notepad = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "notepad.exe");
        if (File.Exists(notepad))
        {
            Expect(!Bool(realSvc.VerifyTarget("antigravity", notepad), "verified"),
                "Real WinVerifyTrust rejects Microsoft-signed notepad.exe as Antigravity");
            Expect(!Bool(realSvc.VerifyTarget("claudeDesktop", notepad), "verified"),
                "Real WinVerifyTrust rejects Microsoft-signed notepad.exe as Claude Desktop");
        }
    }

    private static void TestLargeSnapshotCompactProviderProjectionAndOversizedGuard(string root)
    {
        var caseRoot = Path.Combine(root, "large-snapshot-307");
        var dataDir = Path.Combine(caseRoot, "data");
        var codexExe = WriteDummyFile(Path.Combine(caseRoot, "Codex", "Codex.exe"));
        var agExe = WriteDummyFile(Path.Combine(caseRoot, "Antigravity", "Antigravity.exe"));
        var claudeExe = WriteDummyFile(Path.Combine(caseRoot, "Claude", "Claude.exe"));

        var env = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            VerifyAuthenticode = p =>
            {
                if (p == codexExe) return OpenAiSig();
                if (p == agExe) return GoogleSig();
                if (p == claudeExe) return AnthropicSig();
                return new SignatureCheckResult { Trusted = false };
            },
            ReadFileVersion = p =>
            {
                if (p == codexExe) return new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", ProductVersion = "26.1" };
                if (p == agExe) return new FileVersionSnapshot { ProductName = "Antigravity", FileDescription = "Antigravity", FileVersion = "2.43" };
                if (p == claudeExe) return new FileVersionSnapshot { ProductName = "Claude", FileDescription = "Claude", ProductVersion = "18.1" };
                return new FileVersionSnapshot();
            },
            QueryAppxPackages = _ => new List<AppxPackageRecord>(),
            DiscoverStandardPaths = app =>
            {
                if (app == "codex") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = codexExe, Source = "常用目录" } };
                if (app == "antigravity") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = agExe, Source = "常用目录" } };
                if (app == "claudeDesktop") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = claudeExe, Source = "常用目录" } };
                return new List<DiscoveredPathEntry>();
            },
            QueryRunningProcesses = () => new List<RunningProcessRecord>
            {
                new RunningProcessRecord { ProcessId = 2001, Name = "Codex", ExecutablePath = codexExe },
                new RunningProcessRecord { ProcessId = 2002, Name = "Antigravity", ExecutablePath = agExe },
                new RunningProcessRecord { ProcessId = 2003, Name = "Claude", ExecutablePath = claudeExe }
            },
            ReadUninstallEntries = () => new List<UninstallAppRecord>(),
            ReadWslDistros = () => new List<string> { "Ubuntu-24.04" },
            ReadAntigravityBridgeStatus = _ => new AntigravityBridgeProbe { Registered = true, Enabled = true, Scope = "global", SidecarRunning = false }
        };

        var svc = new DesktopBindingService(env);

        // Build a synthetic 307-task (>300 KB) snapshot matching real /api/desktop-workbench/snapshot JSON shape.
        var tasks = new List<object>(307);
        var padSummary = new String('A', 750);
        for (int i = 0; i < 307; i++)
        {
            var agent = i < 220 ? "codex" : i < 270 ? "antigravity" : "claude";
            tasks.Add(new Dictionary<string, object>
            {
                { "identityKey", agent + "||thread-" + i },
                { "agent", agent },
                { "id", "thread-" + i },
                { "title", "Synthetic Thread #" + i + " — 回归测试长标题" },
                { "project", "AgentRelay" },
                { "state", i == 220 ? "background_running" : "unknown" },
                { "stateLabel", i == 220 ? "后台运行" : "未知" },
                { "group", i == 220 ? "running" : "idle" },
                { "summary", padSummary + "-" + i },
                { "updatedAt", "2026-12-29T12:00:00.000Z" },
                { "hasExplicitCompletion", false }
            });
        }
        var largeSnapshot = new Dictionary<string, object>
        {
            { "ok", true },
            { "generatedAt", "2026-12-29T12:00:00.000Z" },
            { "providers", new object[]
                {
                    new Dictionary<string, object>
                    {
                        { "agent", "codex" }, { "status", "ready" }, { "statusLabel", "已连接" },
                        { "totalLoaded", 220 }, { "runningCount", 1 }, { "backgroundCount", 0 }, { "needsMeCount", 0 },
                        { "partial", false }, { "capabilities", new Dictionary<string, object> { { "list", true } } }
                    },
                    new Dictionary<string, object>
                    {
                        { "agent", "antigravity" }, { "status", "ready" }, { "statusLabel", "已连接" },
                        { "totalLoaded", 50 }, { "runningCount", 0 }, { "backgroundCount", 1 }, { "needsMeCount", 0 },
                        { "partial", false }, { "capabilities", new Dictionary<string, object> { { "list", true } } }
                    },
                    new Dictionary<string, object>
                    {
                        { "agent", "claude" }, { "status", "ready" }, { "statusLabel", "已就绪" },
                        { "totalLoaded", 37 }, { "runningCount", 0 }, { "backgroundCount", 0 }, { "needsMeCount", 0 },
                        { "partial", false }, { "runtimeLabel", "WSL · Ubuntu-24.04" },
                        { "capabilities", new Dictionary<string, object> { { "list", true } } }
                    }
                }
            },
            { "tasks", tasks.ToArray() }
        };

        var rawLargeJson = new JavaScriptSerializer { MaxJsonLength = 2 * 1024 * 1024 }.Serialize(largeSnapshot);
        Expect(rawLargeJson.Length > 300 * 1024, "307-task synthetic snapshot exceeds 300 KB (" + rawLargeJson.Length + " chars)");

        // 1. Projecting via CompactGatewayProviderStatusJson drops the 307 tasks -> tiny compact JSON -> all 3 providers accurate!
        var compactJson = DesktopBindings.CompactGatewayProviderStatusJson(rawLargeJson);
        Expect(!String.IsNullOrEmpty(compactJson) && compactJson.Length < 4096,
            "CompactGatewayProviderStatusJson shrinks 307-task snapshot under 4 KB");
        Expect(!compactJson.Contains(padSummary), "Compact provider JSON excludes task bodies");

        var scanCompact = svc.ScanAll(dataDir, compactJson);
        Expect(Bool(scanCompact, "ok"), "ScanAll succeeds with compact provider JSON");
        var appsCompact = Dict(scanCompact, "apps");
        foreach (var appKey in new[] { "codex", "antigravity", "claude" })
        {
            var rec = Dict(appsCompact, appKey);
            Expect(Bool(rec, "bridgeConnected"), "Compact 307-task providers JSON marks " + appKey + " bridgeConnected=true");
            Expect(Bool(rec, "sessionsReadable"), "Compact 307-task providers JSON marks " + appKey + " sessionsReadable=true");
        }

        // 2. Passing raw >256 KB untrusted blob directly to ScanAll safely hits MaxJsonLength guard without throwing!
        var scanOversized = svc.ScanAll(dataDir, rawLargeJson);
        Expect(Bool(scanOversized, "ok"), "Oversized >256 KB raw blob does not throw unhandled exception");
        var appsOversized = Dict(scanOversized, "apps");
        foreach (var appKey in new[] { "codex", "antigravity", "claude" })
        {
            var rec = Dict(appsOversized, appKey);
            Expect(!Bool(rec, "bridgeConnected"), "Oversized raw blob >256 KB safely ignored for " + appKey + " bridgeConnected");
            Expect(!Bool(rec, "sessionsReadable"), "Oversized raw blob >256 KB safely ignored for " + appKey + " sessionsReadable");
        }

        // 3. Offline empty providers JSON cleanly resets bridgeConnected & sessionsReadable to false
        var scanOffline = svc.ScanAll(dataDir, "{\"ok\":false,\"providers\":[]}");
        Expect(!Bool(Dict(Dict(scanOffline, "apps"), "codex"), "bridgeConnected"), "Offline providers JSON reports codex bridgeConnected=false");
        Expect(!Bool(Dict(Dict(scanOffline, "apps"), "antigravity"), "bridgeConnected"), "Offline providers JSON reports antigravity bridgeConnected=false");
        Expect(!Bool(Dict(Dict(scanOffline, "apps"), "claude"), "sessionsReadable"), "Offline providers JSON reports claude sessionsReadable=false");
    }

    private static void TestHeavyDiscoveryCacheLiveOverlayAndInvalidation(string root)
    {
        var caseRoot = Path.Combine(root, "heavy-cache");
        var dataDir = Path.Combine(caseRoot, "data");
        var codexExe = WriteDummyFile(Path.Combine(caseRoot, "OpenAI", "Codex", "Codex.exe"));
        var agExe = WriteDummyFile(Path.Combine(caseRoot, "Antigravity", "Antigravity.exe"));
        var claudeExe = WriteDummyFile(Path.Combine(caseRoot, "Claude", "Claude.exe"));

        var nowUtc = new DateTime(2026, 12, 31, 6, 0, 0, DateTimeKind.Utc);
        int uninstallCalls = 0;
        int verifyCalls = 0;
        int wslCalls = 0;
        int processCalls = 0;
        int bridgeCalls = 0;
        var runningProcs = new List<RunningProcessRecord>();
        bool sidecarRunning = false;

        var env = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            UtcNow = () => nowUtc,
            VerifyAuthenticode = p =>
            {
                verifyCalls++;
                if (String.Equals(p, codexExe, StringComparison.OrdinalIgnoreCase)) return OpenAiSig();
                if (String.Equals(p, agExe, StringComparison.OrdinalIgnoreCase)) return GoogleSig();
                if (String.Equals(p, claudeExe, StringComparison.OrdinalIgnoreCase)) return AnthropicSig();
                return new SignatureCheckResult { Trusted = false };
            },
            ReadFileVersion = p =>
            {
                if (String.Equals(p, codexExe, StringComparison.OrdinalIgnoreCase))
                    return new FileVersionSnapshot { ProductName = "Codex", FileDescription = "Codex", ProductVersion = "26.2" };
                if (String.Equals(p, agExe, StringComparison.OrdinalIgnoreCase))
                    return new FileVersionSnapshot { ProductName = "Antigravity", FileDescription = "Antigravity", FileVersion = "2.44" };
                if (String.Equals(p, claudeExe, StringComparison.OrdinalIgnoreCase))
                    return new FileVersionSnapshot { ProductName = "Claude", FileDescription = "Claude", ProductVersion = "18.2" };
                return new FileVersionSnapshot();
            },
            QueryAppxPackages = _ => new List<AppxPackageRecord>(),
            DiscoverStandardPaths = app =>
            {
                if (app == "codex") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = codexExe, Source = "常用目录" } };
                if (app == "antigravity") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = agExe, Source = "常用目录" } };
                if (app == "claudeDesktop") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = claudeExe, Source = "常用目录" } };
                return new List<DiscoveredPathEntry>();
            },
            ReadUninstallEntries = () =>
            {
                uninstallCalls++;
                return new List<UninstallAppRecord>();
            },
            QueryRunningProcesses = () =>
            {
                processCalls++;
                return new List<RunningProcessRecord>(runningProcs);
            },
            ReadWslDistros = () =>
            {
                wslCalls++;
                return new List<string> { "Ubuntu-24.04" };
            },
            ReadAntigravityBridgeStatus = _ =>
            {
                bridgeCalls++;
                return new AntigravityBridgeProbe
                {
                    Registered = true,
                    Enabled = true,
                    Scope = "global",
                    SidecarRunning = sidecarRunning
                };
            }
        };

        var svc = new DesktopBindingService(env);

        // 1. Initial force=false populates the heavy discovery cache
        var first = svc.ScanAll(dataDir, null, false);
        Expect(Bool(first, "ok"), "Cache test: first force=false scan succeeds");
        ExpectEqual(uninstallCalls, 1, "Cache test: first scan calls ReadUninstallEntries once");
        ExpectEqual(wslCalls, 1, "Cache test: first scan calls ReadWslDistros once");
        ExpectEqual(processCalls, 1, "Cache test: first scan calls QueryRunningProcesses once");
        ExpectEqual(bridgeCalls, 1, "Cache test: first scan probes Antigravity bridge once");
        int verifyAfterFirst = verifyCalls;
        Expect(verifyAfterFirst >= 3, "Cache test: first scan verified discovered binaries");
        var firstScannedAt = Str(first, "scannedAt");
        Expect(!Bool(Dict(Dict(first, "apps"), "codex"), "processRunning"), "Cache test: codex initially not running");
        Expect(!Bool(Dict(Dict(first, "apps"), "antigravity"), "bridgeConnected"), "Cache test: antigravity bridge initially inactive");

        // 2. Processes start + gateway becomes ready -> force=false hits cache, skips heavy discovery, overlays live PIDs & gateway!
        runningProcs.Add(new RunningProcessRecord { ProcessId = 3001, Name = "Codex", ExecutablePath = codexExe });
        runningProcs.Add(new RunningProcessRecord { ProcessId = 3002, Name = "Antigravity", ExecutablePath = agExe });
        sidecarRunning = true;
        nowUtc = nowUtc.AddSeconds(30);
        const string gwReadyJson = "{\"ok\":true,\"providers\":[{\"agent\":\"codex\",\"status\":\"ready\",\"capabilities\":{\"list\":true}},{\"agent\":\"antigravity\",\"status\":\"ready\",\"capabilities\":{\"list\":true}}]}";

        var second = svc.ScanAll(dataDir, gwReadyJson, false);
        ExpectEqual(uninstallCalls, 1, "Cache test: force=false cache hit skips ReadUninstallEntries");
        ExpectEqual(verifyCalls, verifyAfterFirst, "Cache test: force=false cache hit skips VerifyAuthenticode");
        ExpectEqual(wslCalls, 1, "Cache test: force=false cache hit skips ReadWslDistros");
        ExpectEqual(processCalls, 2, "Cache test: force=false cache hit still runs live QueryRunningProcesses");
        ExpectEqual(bridgeCalls, 2, "Cache test: force=false cache hit still runs live ProbeAntigravityBridge");
        ExpectEqual(Str(second, "scannedAt"), firstScannedAt, "Cache test: cache hit preserves scannedAt timestamp");

        var codexSecond = Dict(Dict(second, "apps"), "codex");
        var agSecond = Dict(Dict(second, "apps"), "antigravity");
        Expect(Bool(codexSecond, "processRunning"), "Cache test: live started Codex process reflected on cache hit");
        Expect(Bool(codexSecond, "bridgeConnected") && Bool(codexSecond, "sessionsReadable"), "Cache test: live gateway ready reflected for Codex on cache hit");
        Expect(Bool(agSecond, "processRunning") && Bool(agSecond, "bridgeConnected"), "Cache test: live started Antigravity + bridge reflected on cache hit");
        var codexCandsSecond = List(codexSecond, "candidates");
        Expect(codexCandsSecond.Count == 1 && Bool((Dictionary<string, object>)codexCandsSecond[0], "running"),
            "Cache test: cached candidate running flag refreshes live without mutating cache");

        // 3. Process stops + gateway goes offline -> still cache hit, live state immediately reflects stop!
        runningProcs.Clear();
        sidecarRunning = false;
        nowUtc = nowUtc.AddSeconds(30);
        var third = svc.ScanAll(dataDir, "{\"ok\":false,\"providers\":[]}", false);
        ExpectEqual(uninstallCalls, 1, "Cache test: second force=false still hits cache");
        ExpectEqual(verifyCalls, verifyAfterFirst, "Cache test: second force=false still skips VerifyAuthenticode");
        ExpectEqual(processCalls, 3, "Cache test: second force=false still calls QueryRunningProcesses");
        Expect(!Bool(Dict(Dict(third, "apps"), "codex"), "processRunning"), "Cache test: stopped Codex process reflected live");
        Expect(!Bool(Dict(Dict(third, "apps"), "codex"), "bridgeConnected"), "Cache test: offline gateway reflected live");
        Expect(!Bool(Dict(Dict(third, "apps"), "antigravity"), "bridgeConnected"), "Cache test: stopped sidecar reflected live");

        // 4. ScanAllJson(dataDir, gwReadyJson, false) also hits heavy discovery cache
        var jsonThird = svc.ScanAllJson(dataDir, gwReadyJson, false);
        Expect(!String.IsNullOrEmpty(jsonThird) && jsonThird.Contains("\"ok\":true"), "Cache test: ScanAllJson(..., false) returns valid JSON");
        ExpectEqual(uninstallCalls, 1, "Cache test: ScanAllJson(..., false) hits heavy discovery cache");
        ExpectEqual(processCalls, 4, "Cache test: ScanAllJson(..., false) still queries live processes");

        // 5. force=true invalidates cache and re-runs heavy discovery
        nowUtc = nowUtc.AddSeconds(5);
        var forced = svc.ScanAll(dataDir, null, true);
        ExpectEqual(uninstallCalls, 2, "Cache test: force=true invalidates cache and re-calls ReadUninstallEntries");
        Expect(verifyCalls > verifyAfterFirst, "Cache test: force=true re-runs VerifyAuthenticode");
        ExpectEqual(wslCalls, 2, "Cache test: force=true re-calls ReadWslDistros");
        Expect(Str(forced, "scannedAt") != firstScannedAt, "Cache test: force=true updates scannedAt");

        // 6. SaveBinding invalidates cache so next force=false re-scans
        var saveRes = svc.SaveBinding(dataDir, new Dictionary<string, object> { { "app", "antigravity" }, { "path", agExe } });
        Expect(Bool(saveRes, "ok"), "Cache test: SaveBinding succeeds");
        svc.ScanAll(dataDir, null, false);
        ExpectEqual(uninstallCalls, 3, "Cache test: SaveBinding invalidates cache for next force=false scan");

        // 7. ResetToAuto invalidates cache so next force=false re-scans
        var resetRes = svc.ResetToAuto(dataDir, "antigravity");
        Expect(Bool(resetRes, "ok"), "Cache test: ResetToAuto succeeds");
        svc.ScanAll(dataDir, null, false);
        ExpectEqual(uninstallCalls, 4, "Cache test: ResetToAuto invalidates cache for next force=false scan");

        // 8. TTL expiry (>120s) invalidates cache automatically
        nowUtc = nowUtc.AddSeconds(121);
        svc.ScanAll(dataDir, null, false);
        ExpectEqual(uninstallCalls, 5, "Cache test: TTL > 120s expires heavy discovery cache");
    }
}
