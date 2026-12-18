using System;
using System.IO;
using System.Linq;
using System.Text;

internal static class ClaudeConfigRegression
{
    private static void Expect(bool value, string label) { if (!value) throw new Exception(label); }
    private static void Refuses(Action action, string label) {
        try { action(); } catch (IOException) { return; }
        throw new Exception(label);
    }

    private static int Main()
    {
        var root = Path.Combine(Path.GetTempPath(), "agentrelay-claude-config-" + Guid.NewGuid().ToString("N"));
        var data = Path.Combine(root, "数据 with spaces");
        var project = Path.Combine(root, "project with spaces");
        var exe = Path.Combine(root, "claude.exe");
        Directory.CreateDirectory(project);
        File.WriteAllText(exe, "synthetic executable; never executed");
        try
        {
            var first = ClaudeConfiguration.Load(data);
            var second = ClaudeConfiguration.Load(data);
            Expect(!first.Enabled && first.PermissionMode == "default", "safe first-run defaults");
            first.Enabled = true;
            first.Executable = exe;
            Refuses(() => first.Save(data), "must have a project before enabling");
            first.Projects.Add(new ClaudeProject { Id = Guid.NewGuid().ToString("N"), Name = "synthetic", Cwd = project });
            first.Save(data);
            var saved = ClaudeConfiguration.Load(data);
            Expect(saved.Enabled && saved.Projects.Count == 1 && saved.Executable == exe, "real JSON roundtrip");
            Refuses(() => second.Save(data), "stale editor cannot overwrite config");
            saved.PermissionMode = "bypassPermissions";
            Refuses(() => saved.Save(data), "no bypass permission mode");
            saved.PermissionMode = "default";
            var cmd = Path.Combine(root, "claude.cmd"); File.WriteAllText(cmd, "fixture");
            Expect(!ClaudeConfiguration.ValidExecutable(cmd), "reject cmd");
            Expect(!ClaudeConfiguration.ValidExecutable("claude.exe"), "reject relative executable");
            saved.Executable = exe + " --something";
            Refuses(() => saved.Save(data), "reject command string");
            saved.Executable = exe;
            var filename = ClaudeConfiguration.ConfigPath(data);
            var text = File.ReadAllText(filename);
            File.WriteAllText(filename, text.TrimEnd().Substring(0, text.TrimEnd().Length - 1) + ",\"future\":\"preserve\"}", new UTF8Encoding(false));
            saved = ClaudeConfiguration.Load(data); saved.Enabled = false; saved.Save(data);
            Expect(File.ReadAllText(filename).Contains("preserve"), "preserve unknown configuration");
            var node = Path.Combine(root, "runtime", "node.exe");
            var launcher = Path.Combine(root, "gateway", "dist-server", "server", "providers", "claude", "login.js");
            Directory.CreateDirectory(Path.GetDirectoryName(node));
            Directory.CreateDirectory(Path.GetDirectoryName(launcher));
            File.WriteAllText(node, "fixture"); File.WriteAllText(launcher, "fixture");
            var login = TrayManager.ClaudeLoginProcess(root, saved);
            Expect(!login.UseShellExecute && login.FileName == node &&
                login.Arguments.StartsWith(TrayManager.QuoteClaudeArgument(launcher)), "native login uses the shared guarded JS entry");
            var npm = Path.Combine(root, "official npm"); Directory.CreateDirectory(npm);
            var js = Path.Combine(npm, "cli.js"); File.WriteAllText(js, "fixture");
            saved.Executable = js;
            var jsLogin = TrayManager.ClaudeLoginProcess(root, saved);
            Expect(jsLogin.FileName == node && jsLogin.Arguments.StartsWith(TrayManager.QuoteClaudeArgument(launcher)), "npm login uses the guarded entry");
            Expect(TrayManager.QuoteClaudeArgument(@"C:\with spaces\") == "\"C:\\with spaces\\\\\"", "trailing backslash is quoted safely");
            var wslData = Path.Combine(root, "wsl-data");
            var wsl = ClaudeConfiguration.Load(wslData);
            wsl.Runtime = "wsl"; wsl.Enabled = true;
            wsl.WslDistribution = "Ubuntu-24.04";
            wsl.Projects.Add(new ClaudeProject { Id = "case-upper", Name = "App", Cwd = "/home/alice/项目 with spaces/App/" });
            wsl.Projects.Add(new ClaudeProject { Id = "case-lower", Name = "app", Cwd = "/home/alice/项目 with spaces/app" });
            Refuses(() => wsl.Save(wslData), "WSL requires explicit Linux user");
            wsl.WslUser = "alice";
            wsl.WslNodeExecutable = "/opt/Node 24/bin/node";
            wsl.ClaudeHome = "/home/alice/.claude";
            Refuses(() => wsl.Save(wslData), "WSL requires the account default Claude home");
            wsl.ClaudeHome = "";
            wsl.Save(wslData);
            var wslSaved = ClaudeConfiguration.Load(wslData);
            Expect(wslSaved.IsWsl && wslSaved.WslDistribution == "Ubuntu-24.04" && wslSaved.WslUser == "alice", "WSL identity roundtrip");
            Expect(wslSaved.Projects.Count == 2 && wslSaved.Projects[0].Cwd == "/home/alice/项目 with spaces/App", "Linux paths stay case-sensitive and need not exist on host");
            var wslFilename = ClaudeConfiguration.ConfigPath(wslData);
            File.WriteAllText(wslFilename, File.ReadAllText(wslFilename).Replace("\"user\":\"alice\"", "\"futureWsl\":true,\"user\":\"alice\""));
            wslSaved = ClaudeConfiguration.Load(wslData); wslSaved.Save(wslData);
            Expect(File.ReadAllText(wslFilename).Contains("futureWsl"), "preserve unknown nested WSL options");
            Expect(!ClaudeConfiguration.ValidLinuxPath(@"C:\work") && !ClaudeConfiguration.ValidLinuxPath("~/work") &&
                !ClaudeConfiguration.ValidLinuxPath("/home/alice/../bob") && !ClaudeConfiguration.ValidLinuxPath("/home/a\nrun"), "reject ambiguous Linux paths");
            wslSaved.Executable = "/mnt/c/claude.exe";
            Refuses(() => wslSaved.Save(wslData), "cannot start Windows Claude in WSL mode");
            wslSaved.Executable = "/home/alice/.local/bin/claude";
            var wslLogin = TrayManager.ClaudeLoginProcess(root, wslSaved);
            Expect(!wslLogin.UseShellExecute && !wslLogin.CreateNoWindow && wslLogin.FileName == node, "WSL login uses the shared guarded Node entry");
            Expect(wslLogin.Arguments.StartsWith(TrayManager.QuoteClaudeArgument(launcher)) &&
                wslLogin.Arguments.Contains("Ubuntu-24.04") && wslLogin.Arguments.Contains("/opt/Node 24/bin/node"), "the guarded entry receives explicit WSL settings");
            wslSaved.Projects.Clear();
            wslSaved.Save(wslData);
            Expect(ClaudeConfiguration.Load(wslData).Enabled && ClaudeConfiguration.Load(wslData).Projects.Count == 0, "WSL permits discovery without manually authorized projects");
            wslSaved.WslUser = "alice; echo unsafe";
            Refuses(() => TrayManager.ClaudeLoginProcess(root, wslSaved), "reject invalid WSL identity before spawning");
            File.Delete(exe); Directory.Delete(project);
            saved = ClaudeConfiguration.Load(data); saved.Enabled = false; saved.Save(data);
            Expect(!ClaudeConfiguration.Load(data).Enabled, "can disable after removing CLI or project");
            File.WriteAllText(filename, "not JSON");
            var failed = false;
            try { ClaudeConfiguration.Load(data); } catch (ArgumentException) { failed = true; }
            Expect(failed && File.ReadAllText(filename) == "not JSON", "malformed config is not silently replaced");
            Console.WriteLine("PASS: C# native/WSL defaults, schema, atomic persistence, concurrent edit guard, Linux case-sensitive paths, explicit WSL identity, safe login arguments.");
            return 0;
        }
        finally { Directory.Delete(root, true); }
    }
}
