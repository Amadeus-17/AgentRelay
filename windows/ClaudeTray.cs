using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal sealed partial class TrayManager
{
    private ToolStripMenuItem claudeMenu;
    private ToolStripMenuItem claudeLogin;
    private bool claudeChecking;

    private void AddClaudeControl(ContextMenuStrip menu)
    {
        claudeMenu = new ToolStripMenuItem("Claude CLI 配置：未启用");
        var configure = new ToolStripMenuItem("设置 Claude CLI 与允许的项目…", null, (_, __) => ConfigureClaude());
        claudeLogin = new ToolStripMenuItem("打开 Claude CLI 登录…", null, (_, __) => LoginClaude());
        var install = new ToolStripMenuItem("查看官方安装说明", null, (_, __) => OpenClaudeInstallHelp());
        var check = new ToolStripMenuItem("检查已保存的 WSL 环境（不发送消息）…", null, (_, __) => CheckClaudeEnvironment());
        claudeMenu.DropDownItems.AddRange(new ToolStripItem[] { configure, check, claudeLogin, install });
        menu.Items.Insert(menu.Items.IndexOf(antigravityToggle) + 1, claudeMenu);
        menu.Opening += (_, __) => RefreshClaudeControl();
        RefreshClaudeControl();
    }

    private void RefreshClaudeControl()
    {
        try
        {
            var config = ClaudeConfiguration.Load(ResolveGatewayDataDirectory(root));
            var available = config.IsWsl
                ? ClaudeConfiguration.ValidWslDistribution(config.WslDistribution) && ClaudeConfiguration.ValidWslUser(config.WslUser)
                : config.ResolveExecutable().Length > 0;
            claudeMenu.Text = "Claude CLI 配置：" + (!config.Enabled ? "未启用" :
                !available ? "需要配置" : (config.IsWsl ? "WSL · " + config.WslDistribution : "Windows 本机") + " · " +
                (config.IsWsl && config.Projects.Count == 0 ? "自动发现项目" : config.Projects.Count + " 个项目"));
            claudeLogin.Enabled = config.Enabled && available && config.ValidProxy();
            claudeMenu.ToolTipText = config.IsWsl ? "已保存的 WSL 配置；使用“检查 WSL 环境”确认发行版、用户、Node 和 CLI。" :
                "本机配置状态；登录和实际会话状态请在 Claude CLI 或手机中查看。";
        }
        catch (Exception error)
        {
            if (!ClaudeConfigurationError(error)) throw;
            claudeMenu.Text = "Claude CLI 配置：需要检查";
            claudeMenu.ToolTipText = error.Message;
            claudeLogin.Enabled = false;
        }
    }

    private static bool ClaudeConfigurationError(Exception error)
    {
        return error is IOException || error is UnauthorizedAccessException || error is ArgumentException ||
            error is InvalidOperationException || error is NotSupportedException || error is System.Security.SecurityException;
    }

    private void ConfigureClaude()
    {
        try
        {
            var dataDirectory = ResolveGatewayDataDirectory(root);
            var config = ClaudeConfiguration.Load(dataDirectory);
            using (var form = new Form {
                Text = "Claude CLI 设置", StartPosition = FormStartPosition.CenterScreen,
                ClientSize = new Size(800, 760), MinimumSize = new Size(700, 680),
                MaximizeBox = false, MinimizeBox = false, ShowIcon = false, AutoScaleMode = AutoScaleMode.Font
            })
            {
                var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(16), ColumnCount = 1, RowCount = 13 };
                layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                for (var i = 0; i < 13; i++) layout.RowStyles.Add(new RowStyle(i == 7 ? SizeType.Percent : SizeType.AutoSize, i == 7 ? 100 : 0));
                var enabled = new CheckBox { Text = "允许已配对手机使用 Claude CLI", Checked = config.Enabled, AutoSize = true, Margin = new Padding(0, 0, 0, 10) };
                var runtime = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 290 };
                runtime.Items.AddRange(new object[] { "Windows 本机 Claude CLI", "WSL 内 Claude Desktop / CLI" });
                runtime.SelectedIndex = config.IsWsl ? 1 : 0;
                var runtimeRow = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, Margin = new Padding(0, 0, 0, 6) };
                runtimeRow.Controls.Add(new Label { Text = "运行环境", AutoSize = true, Padding = new Padding(0, 6, 8, 0) });
                runtimeRow.Controls.Add(runtime);
                var checkEnvironment = new Button { Text = "检查已保存的 WSL 环境", AutoSize = true };
                checkEnvironment.Click += (_, __) => CheckClaudeEnvironment();
                runtimeRow.Controls.Add(checkEnvironment);
                var intro = new Label { AutoSize = true, MaximumSize = new Size(740, 0) };
                var distribution = new TextBox { Text = config.WslDistribution, Dock = DockStyle.Fill };
                var linuxUser = new TextBox { Text = config.WslUser, Dock = DockStyle.Fill };
                var node = new TextBox { Text = config.WslNodeExecutable, Dock = DockStyle.Fill };
                var wslFields = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, RowCount = 3, Margin = new Padding(0, 5, 0, 0) };
                wslFields.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                wslFields.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                wslFields.Controls.Add(new Label { Text = "WSL 发行版（如 Ubuntu-24.04）", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 0);
                wslFields.Controls.Add(distribution, 1, 0);
                wslFields.Controls.Add(new Label { Text = "运行 Desktop 的 Linux 用户名", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 1);
                wslFields.Controls.Add(linuxUser, 1, 1);
                wslFields.Controls.Add(new Label { Text = "Linux Node（留空使用安装包内运行时）", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 2);
                wslFields.Controls.Add(node, 1, 2);
                var executable = new TextBox { Text = config.Executable, Dock = DockStyle.Fill };
                var chooseExecutable = new Button { Text = "选择程序…", AutoSize = true };
                var detectExecutable = new Button { Text = "自动查找", AutoSize = true };
                var executableRow = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 3, Margin = new Padding(0, 5, 0, 5) };
                executableRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                executableRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                executableRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                executableRow.Controls.Add(executable, 0, 0);
                executableRow.Controls.Add(chooseExecutable, 1, 0);
                executableRow.Controls.Add(detectExecutable, 2, 0);
                chooseExecutable.Click += (_, __) => {
                    using (var dialog = new OpenFileDialog { Title = "选择 Claude CLI", Filter = "Claude CLI (claude.exe / cli.js)|*.exe;cli.js", CheckFileExists = true })
                        if (dialog.ShowDialog(form) == DialogResult.OK) executable.Text = dialog.FileName;
                };
                detectExecutable.Click += (_, __) => {
                    var found = ClaudeConfiguration.DiscoverExecutable();
                    if (found.Length > 0) executable.Text = found;
                    else MessageBox.Show(form, "未找到 Claude CLI。请按官方说明安装后重试，或选择现有的 claude.exe / cli.js。", "Claude CLI");
                };
                var projects = new ListBox { Dock = DockStyle.Fill, IntegralHeight = false, HorizontalScrollbar = true, MinimumSize = new Size(100, 140) };
                foreach (var project in config.Projects) projects.Items.Add(project);
                var buttons = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Top, Margin = new Padding(0) };
                var add = new Button { Text = "添加项目目录…", AutoSize = true };
                var remove = new Button { Text = "移除所选", AutoSize = true };
                buttons.Controls.AddRange(new Control[] { add, remove });
                add.Click += (_, __) => {
                    if (runtime.SelectedIndex == 1)
                    {
                        var directory = AskClaudeLinuxProject(form);
                        if (directory == null) return;
                        if (projects.Items.Cast<ClaudeProject>().Any(p => String.Equals(p.Cwd.TrimEnd('/'), directory.TrimEnd('/'), StringComparison.Ordinal))) return;
                        var label = directory.TrimEnd('/').Split('/').Last();
                        projects.Items.Add(new ClaudeProject { Id = Guid.NewGuid().ToString("N"), Name = label.Length > 0 ? label : directory, Cwd = directory });
                        return;
                    }
                    using (var dialog = new FolderBrowserDialog { Description = "选择允许手机新建、继续 Claude 会话的项目目录", ShowNewFolderButton = true })
                    {
                        if (dialog.ShowDialog(form) != DialogResult.OK) return;
                        var directory = Path.GetFullPath(dialog.SelectedPath);
                        if (projects.Items.Cast<ClaudeProject>().Any(p => String.Equals(Path.GetFullPath(p.Cwd).TrimEnd('\\', '/'), directory.TrimEnd('\\', '/'), StringComparison.OrdinalIgnoreCase))) return;
                        var label = Path.GetFileName(directory.TrimEnd('\\', '/'));
                        projects.Items.Add(new ClaudeProject { Id = Guid.NewGuid().ToString("N"), Name = label.Length > 0 ? label : directory, Cwd = directory });
                    }
                };
                remove.Click += (_, __) => { if (projects.SelectedIndex >= 0) projects.Items.RemoveAt(projects.SelectedIndex); };
                var mode = new ComboBox { DropDownStyle = ComboBoxStyle.DropDownList, Width = 380 };
                mode.Items.AddRange(new object[] { "默认：遵循 CLI 权限，需要时在手机确认", "接受编辑：自动允许文件编辑", "计划：使用 Claude CLI 的 plan 模式" });
                mode.SelectedIndex = config.PermissionMode == "acceptEdits" ? 1 : config.PermissionMode == "plan" ? 2 : 0;
                var home = new TextBox { Text = config.ClaudeHome, Dock = DockStyle.Fill };
                var proxy = new TextBox { Text = config.Proxy, Dock = DockStyle.Fill };
                var homeRow = new TableLayoutPanel { Dock = DockStyle.Top, AutoSize = true, ColumnCount = 2, Margin = new Padding(0, 6, 0, 6) };
                homeRow.ColumnStyles.Add(new ColumnStyle(SizeType.AutoSize));
                homeRow.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
                homeRow.Controls.Add(new Label { Text = "Claude 配置目录（可留空）", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 0);
                homeRow.Controls.Add(home, 1, 0);
                homeRow.Controls.Add(new Label { Text = "代理（必填）", AutoSize = true, Anchor = AnchorStyles.Left }, 0, 1);
                homeRow.Controls.Add(proxy, 1, 1);
                var footer = new FlowLayoutPanel { Dock = DockStyle.Fill, AutoSize = true, FlowDirection = FlowDirection.RightToLeft, Margin = new Padding(0, 8, 0, 0) };
                var cancel = new Button { Text = "取消", AutoSize = true, DialogResult = DialogResult.Cancel };
                var save = new Button { Text = "保存", AutoSize = true };
                footer.Controls.AddRange(new Control[] { cancel, save });
                save.Click += (_, __) => {
                    try
                    {
                        config.Enabled = enabled.Checked;
                        config.Runtime = runtime.SelectedIndex == 1 ? "wsl" : "native";
                        config.WslDistribution = distribution.Text.Trim();
                        config.WslUser = linuxUser.Text.Trim();
                        config.WslNodeExecutable = node.Text.Trim();
                        config.Executable = executable.Text.Trim();
                        config.ClaudeHome = config.IsWsl ? "" : home.Text.Trim();
                        config.Proxy = String.IsNullOrWhiteSpace(proxy.Text) ? ClaudeConfiguration.DefaultProxy : proxy.Text.Trim();
                        config.PermissionMode = mode.SelectedIndex == 1 ? "acceptEdits" : mode.SelectedIndex == 2 ? "plan" : "default";
                        config.Projects.Clear();
                        config.Projects.AddRange(projects.Items.Cast<ClaudeProject>());
                        config.Save(dataDirectory);
                        form.DialogResult = DialogResult.OK;
                        form.Close();
                    }
                    catch (Exception error) {
                        if (!ClaudeConfigurationError(error)) throw;
                        MessageBox.Show(form, error.Message, "无法保存 Claude 设置", MessageBoxButtons.OK, MessageBoxIcon.Warning);
                    }
                };
                var executableLabel = new Label { AutoSize = true, Margin = new Padding(0, 12, 0, 0) };
                Action refreshRuntime = () => {
                    var isWsl = runtime.SelectedIndex == 1;
                    wslFields.Visible = isWsl;
                    checkEnvironment.Enabled = isWsl;
                    chooseExecutable.Enabled = detectExecutable.Enabled = home.Enabled = !isWsl;
                    add.Text = isWsl ? "添加 Linux 项目目录…" : "添加项目目录…";
                    executableLabel.Text = isWsl ? "WSL Claude 隔离包装（留空使用 ~/.local/bin/claude）" :
                        "Windows Claude 程序路径（可留空自动查找，不接受命令参数）";
                    intro.Text = isWsl ?
                        "Desktop 和 CLI 必须使用同一 WSL 发行版、Linux 用户、Claude 配置目录及实际项目 / worktree。\r\n" +
                        "只通过 MonoCloud 隔离包装启动。请先释放桌面会话，再在手机使用原 Session ID 接续。\r\n" +
                        "切换环境后请替换下方路径；修改运行环境或移除项目会停止相应任务。\r\n" +
                        "检查只读取已保存设置，不调用模型或发送校验消息。" :
                        "网关使用当前 Windows 用户的官方 Claude CLI 登录，不读取登录密钥。\r\n" +
                        "继续外部会话前请先释放原会话。修改程序、配置目录或移除项目会停止相应任务。";
                };
                runtime.SelectedIndexChanged += (_, __) => refreshRuntime();
                refreshRuntime();
                layout.Controls.Add(enabled, 0, 0);
                layout.Controls.Add(runtimeRow, 0, 1);
                layout.Controls.Add(intro, 0, 2);
                layout.Controls.Add(wslFields, 0, 3);
                layout.Controls.Add(executableLabel, 0, 4);
                layout.Controls.Add(executableRow, 0, 5);
                layout.Controls.Add(new Label { Text = "允许的项目（WSL 留空时从原生会话自动发现）", AutoSize = true }, 0, 6);
                layout.Controls.Add(projects, 0, 7);
                layout.Controls.Add(buttons, 0, 8);
                layout.Controls.Add(mode, 0, 9);
                layout.Controls.Add(homeRow, 0, 10);
                layout.Controls.Add(footer, 0, 11);
                form.Controls.Add(layout);
                form.AcceptButton = save;
                form.CancelButton = cancel;
                form.ShowDialog();
            }
            RefreshClaudeControl();
            Refresh();
        }
        catch (Exception error)
        {
            if (!ClaudeConfigurationError(error)) throw;
            MessageBox.Show(error.Message, "Claude CLI 设置", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    internal static string QuoteClaudeArgument(string value)
    {
        if (value == null || value.IndexOfAny(new[] { '\r', '\n', '\0' }) >= 0) throw new ArgumentException("无效的 Claude 程序路径。");
        var result = new StringBuilder("\"");
        var slashes = 0;
        foreach (var c in value)
        {
            if (c == '\\') { slashes++; continue; }
            if (c == '"') { result.Append('\\', slashes * 2 + 1); result.Append(c); slashes = 0; continue; }
            result.Append('\\', slashes); slashes = 0; result.Append(c);
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }

    private static string AskClaudeLinuxProject(IWin32Window owner)
    {
        using (var dialog = new Form {
            Text = "添加 WSL 项目", StartPosition = FormStartPosition.CenterParent,
            ClientSize = new Size(640, 160), FormBorderStyle = FormBorderStyle.FixedDialog,
            MaximizeBox = false, MinimizeBox = false, ShowIcon = false
        })
        {
            var layout = new TableLayoutPanel { Dock = DockStyle.Fill, Padding = new Padding(12), RowCount = 3, ColumnCount = 1 };
            layout.ColumnStyles.Add(new ColumnStyle(SizeType.Percent, 100));
            layout.Controls.Add(new Label { AutoSize = true, Text = "输入 Desktop 会话实际使用的 Linux cwd / worktree，如 /home/me/projects/demo。\r\n使用 / 路径；不填写 \\wsl.localhost、C:\\、~ 或 shell 命令。" }, 0, 0);
            var input = new TextBox { Dock = DockStyle.Fill };
            layout.Controls.Add(input, 0, 1);
            var actions = new FlowLayoutPanel { AutoSize = true, Dock = DockStyle.Fill, FlowDirection = FlowDirection.RightToLeft };
            var cancel = new Button { Text = "取消", DialogResult = DialogResult.Cancel, AutoSize = true };
            var add = new Button { Text = "添加", AutoSize = true };
            string result = null;
            add.Click += (_, __) => {
                try { result = ClaudeConfiguration.LinuxPath(input.Text.Trim()); dialog.DialogResult = DialogResult.OK; dialog.Close(); }
                catch (IOException error) { MessageBox.Show(dialog, error.Message, "Linux 项目路径"); }
            };
            actions.Controls.AddRange(new Control[] { cancel, add });
            layout.Controls.Add(actions, 0, 2);
            dialog.Controls.Add(layout); dialog.AcceptButton = add; dialog.CancelButton = cancel;
            return dialog.ShowDialog(owner) == DialogResult.OK ? result : null;
        }
    }

    private async void CheckClaudeEnvironment()
    {
        if (claudeChecking) return;
        claudeChecking = true;
        try
        {
            var dataDirectory = ResolveGatewayDataDirectory(root);
            var config = ClaudeConfiguration.Load(dataDirectory);
            if (!config.IsWsl || !config.Enabled) throw new IOException("请先保存并启用 WSL 设置；环境检查读取已保存的配置。");
            config.ValidateWslIdentity();
            var output = await Task.Run(() => RunClaudeEnvironmentCheck(root, dataDirectory));
            MessageBox.Show(output, "Claude WSL 环境检查（未发送消息）", MessageBoxButtons.OK, MessageBoxIcon.Information);
        }
        catch (Exception error)
        {
            if (!ClaudeConfigurationError(error) && !(error is System.ComponentModel.Win32Exception)) throw;
            MessageBox.Show(error.Message, "Claude WSL 环境检查", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
        finally { claudeChecking = false; }
    }

    internal static string RunClaudeEnvironmentCheck(string folder, string dataDirectory)
    {
        var node = Path.Combine(folder, "runtime", "node.exe");
        var script = Path.Combine(folder, "tools", "claude", "check-wsl.mjs");
        if (!File.Exists(node) || !File.Exists(script)) throw new IOException("缺少 WSL 检查组件，请重新安装当前完整版本。");
        var info = new ProcessStartInfo(node, QuoteClaudeArgument(script) + " --data-dir " + QuoteClaudeArgument(dataDirectory)) {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
            StandardOutputEncoding = Encoding.UTF8, StandardErrorEncoding = Encoding.UTF8, WorkingDirectory = folder
        };
        using (var child = Process.Start(info))
        {
            if (child == null) throw new IOException("无法启动 WSL 环境检查。");
            var stdout = child.StandardOutput.ReadToEndAsync();
            var stderr = child.StandardError.ReadToEndAsync();
            if (!child.WaitForExit(45000))
            {
                try { child.Kill(); } catch (InvalidOperationException) { }
                throw new IOException("WSL 环境检查超时；请确认所选发行版、Linux 用户和 Node 路径可用。");
            }
            if (!Task.WaitAll(new Task[] { stdout, stderr }, 3000)) throw new IOException("环境检查已退出，但输出尚未完成。");
            var text = (stdout.Result + "\r\n" + stderr.Result).Trim();
            if (text.Length > 16000) text = text.Substring(0, 16000);
            if (child.ExitCode != 0) throw new IOException(text.Length > 0 ? text : "WSL 环境检查失败。");
            return text.Length > 0 ? text : "检查已完成。";
        }
    }

    internal static ProcessStartInfo ClaudeLoginProcess(string folder, ClaudeConfiguration config)
    {
        if (!config.ValidProxy()) throw new IOException("代理未配置，Claude CLI 登录未启动。");
        if (config.IsWsl)
        {
            config.ValidateWslIdentity();
            if (config.ClaudeHome.Length > 0) throw new IOException("WSL 隔离模式统一使用当前 Linux 用户的 ~/.claude。");
        }
        var node = Path.Combine(folder, "runtime", "node.exe");
        var launcher = Path.Combine(folder, "gateway", "dist-server", "server", "providers", "claude", "login.js");
        if (!File.Exists(node) || !File.Exists(launcher)) throw new IOException("缺少 Claude 安全启动组件，请重新安装完整版本。");
        var payload = new JavaScriptSerializer().Serialize(new {
            runtime = config.Runtime, enabled = true, executable = config.Executable,
            claudeHome = config.ClaudeHome, proxy = config.Proxy, projects = new object[0],
            wsl = new { distribution = config.WslDistribution, user = config.WslUser, nodeExecutable = config.WslNodeExecutable }
        });
        return new ProcessStartInfo(node, QuoteClaudeArgument(launcher) + " " + QuoteClaudeArgument(payload) + " --keep-open") {
            UseShellExecute = false, CreateNoWindow = false,
            WorkingDirectory = !config.IsWsl && config.Projects.Count > 0 && Directory.Exists(config.Projects[0].Cwd)
                ? config.Projects[0].Cwd : Environment.GetFolderPath(Environment.SpecialFolder.UserProfile)
        };
    }

    private async void LoginClaude()
    {
        try
        {
            var config = ClaudeConfiguration.Load(ResolveGatewayDataDirectory(root));
            // Explicit local menu action. Authentication and any browser handoff stay in the official CLI.
            var start = await Task.Run(() => ClaudeLoginProcess(root, config));
            var process = Process.Start(start);
            if (process != null) process.Dispose();
        }
        catch (Exception error)
        {
            if (!ClaudeConfigurationError(error) && !(error is System.ComponentModel.Win32Exception)) throw;
            MessageBox.Show(error.Message, "Claude CLI 登录", MessageBoxButtons.OK, MessageBoxIcon.Warning);
        }
    }

    private static void OpenClaudeInstallHelp()
    {
        const string url = "https://code.claude.com/docs/en/setup";
        try { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
        catch (System.ComponentModel.Win32Exception) { MessageBox.Show("请打开 " + url, "Claude CLI 安装"); }
    }
}
