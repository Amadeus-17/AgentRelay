# 三款 Agent Skill 云端备份与按需共享指南（阿里云 VPS 裸 Git 方案）

本方案在现有阿里云 VPS 上建立一个私有裸 Git 仓库（复用已有 SSH，不新开任何公网端口、不跑新后台进程）：
- **本机 Skill 路径保持原位不动**（不做移动、不做软链接）。
- **完整覆盖三端所有自建与下载安装的 Skill**：
  - `antigravity/`：包含 `%USERPROFILE%\.gemini\config\skills\` 与已装插件 `%USERPROFILE%\.gemini\config\plugins\*\skills\`（自动排除 `_backup`）。
  - `codex/`：包含 `%USERPROFILE%\.codex\skills\`（自动排除 `.system/`）与 `%USERPROFILE%\.agents\skills\`。
  - `claude/`：包含 WSL `~/.claude/skills/`、已装插件 `~/.claude/plugins/*/skills/` 与自定义斜杠指令 `~/.claude/commands/*.md`（存入 `claude/_commands/`）。
- **上传前内置敏感信息拦截**：自动阻断 `.env`、`*.pem`、`*.key`、私钥头与常见 API Token 格式。
- **其他电脑按需拉取**：可先 `list` 查看云端清单，再只拉取需要的单个或多个 Skill，不覆盖本机其他无关 Skill。

---

## 第一步：在阿里云 VPS 上初始化一次（仅需执行 1 次）

登录阿里云 VPS 后执行（将 `<你的SSH用户名>` 改为实际登录名，如 `root` 或普通用户）：

```bash
sudo bash setup-vps-skills.sh --user <你的SSH用户名> --repo /srv/agent-skills.git
```

成功后会初始化 `/srv/agent-skills.git`（权限 `700`），远端地址为：
`ssh://<你的SSH用户名>@<你的VPS公网IP>/srv/agent-skills.git`

---

## 第二步：在主电脑上备份当前三款 Agent 的 Skill 到云端

在仓库 `deploy\cloud-frp\windows\` 目录打开 PowerShell，首次指定 `-Remote`（之后会自动记住地址，无需重复填写；不存任何密码或私钥）：

```powershell
# 预览将要备份的内容（不写入、不推送）
.\sync-skills.ps1 -Action backup -Remote 'ssh://<user>@<vps-ip>/srv/agent-skills.git' -DryRun

# 正式备份三款 Agent 的 Skill 到云端（原本地目录完全不动）
.\sync-skills.ps1 -Action backup
```

> 仅备份其中某一家时可加 `-Agents antigravity,codex`；如 WSL 发行版或用户名非默认，可加 `-WslDistro Decodo-WSL -WslUser <name>`。

---

## 第三步：在其他电脑上按需查看与拉取 Skill

```powershell
# 1. 首次绑定云端地址并查看所有已备份的 Skill 清单
.\sync-skills.ps1 -Action list -Remote 'ssh://<user>@<vps-ip>/srv/agent-skills.git'

# 2. 按需只拉取指定 Skill（例如仅拉取 codex 下的 taobao-product-search）
.\sync-skills.ps1 -Action pull -Agents codex -Skills taobao-product-search

# 3. 也可以先用 -DryRun 确认目标路径，再拉取多个或全部
.\sync-skills.ps1 -Action pull -All -DryRun
.\sync-skills.ps1 -Action pull -All

# 4. 查看本机与云端差异
.\sync-skills.ps1 -Action status
```

---

## 附：第二台电脑共用阿里云 VPS 做 AgentRelay 远程控制

当前 `server/setup-vps.sh` 默认在 `/etc/agentrelay-frp/frps.toml` 中设置 `allowPorts = [{ single = 18443 }]`。接入第二台电脑时，只需在 VPS 上把该行改为端口段并重启 `agentrelay-frps`：

```toml
allowPorts = [{ start = 18443, end = 18450 }]
```

然后给第二台电脑分配端口 `18444` 运行 `setup-pc-frpc.ps1`，在手机端顶部「我的电脑 -> 扫码添加电脑」即可单台手机控制多台电脑。
