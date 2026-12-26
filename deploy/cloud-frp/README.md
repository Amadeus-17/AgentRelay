# 选项 A · PC 端终止 HTTPS

手机连接 VPS TCP 18443，经 frps 和 frpc 透明转发到 PC 回环 4546。手机用扫码取得的叶证书指纹验证 PC。VPS 只持有隧道服务证书。frpc 另用私有 CA 和 IP SAN 验证 frps，控制端口默认为 TCP 17000。无需 Nginx。

## VPS

在 Debian 或 Ubuntu 上只为此服务开放上述两个 TCP 端口。能限制来源时将控制端口限制到 PC 出口。先设置 PUBLIC_IP 为实际公网 IPv4。

    sudo bash server/setup-vps.sh --ip "$PUBLIC_IP"
    sudo cat /etc/agentrelay-frp/summary.env

仅在可信终端查看摘要。通过可信通道复制 FRPS_CA_CERT 指向的公有证书到 PC。不要复制私钥或把摘要上传到仓库。脚本移除旧 AgentRelay 站点并重载正在运行的 Nginx，保留其他站点。在专用 VPS 确认没有其他站点时，可为安装命令追加 --disable-nginx yes，移除旧站点后同时停用 Nginx。

## Windows 登录自启

先安装 Node、OpenSSL 3（也可随 Git for Windows 安装）。在 gateway 目录运行 npm.cmd run build。停止原先独立运行的 Gateway，避免端口冲突。在本目录打开 PowerShell，执行以下命令。

    $server = Read-Host 'VPS IPv4'
    $ca = Read-Host 'frps-ca.crt path'
    $secret = Read-Host 'FRP_TOKEN' -AsSecureString
    .\windows\setup-pc-frpc.ps1 -ServerIp $server -FrpsCaCertPath $ca -Token ([Net.NetworkCredential]::new('', $secret).Password)
    .\windows\setup-pc-gateway-autostart.ps1
    Get-ScheduledTask -TaskName AgentRelayFrpc,AgentRelayGateway

首次安装会在 %LOCALAPPDATA%\DeskDuo\relay 生成十年期 P-256 证书、私钥、frpc 配置与 relay.env。重复安装复用证书。更换公网地址时先备份并移出旧证书和密钥，重跑两条安装命令并重新扫码。两个任务都以当前用户隐藏运行，失败后每分钟重试，最多 999 次。保留本目录脚本。日志位于 %LOCALAPPDATA%\DeskDuo\logs\gateway-autostart.log 和 relay 目录的 frpc.log。

只在 PC 上打开 http://127.0.0.1:4545/deskduo 配对。公网根路径应返回 404，管理和终端入口应返回 403。请在手机切换到移动网络后验证扫码、历史和 WebSocket。不要把普通 HTTP 端口映射到公网。
