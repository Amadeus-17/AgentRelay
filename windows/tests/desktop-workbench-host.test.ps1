[CmdletBinding()]
param(
    [string]$TempRoot,
    [string]$WebView2Sdk,
    [switch]$KeepArtifacts
)

$ErrorActionPreference = 'Stop'
if ($env:OS -ne 'Windows_NT') {
    Write-Output 'SKIP: desktop-workbench-host.test.ps1 requires Windows and .NET Framework 4.x.'
    exit 0
}

$repo = (Resolve-Path -LiteralPath (Join-Path $PSScriptRoot '..\..')).Path
$net = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319'
$compiler = Join-Path $net 'csc.exe'
$brandIcon = Join-Path $repo 'docs\brand\agentrelay.ico'
$nodeExe = (Get-Command node.exe -ErrorAction Stop).Source

$webview2Args = @{}
if ($WebView2Sdk) { $webview2Args['SdkPath'] = $WebView2Sdk }
$webview2 = & (Join-Path $repo 'windows\Resolve-WebView2Sdk.ps1') @webview2Args

$baseTemp = if (-not [string]::IsNullOrWhiteSpace($TempRoot)) {
    [IO.Path]::GetFullPath($TempRoot)
} elseif (-not [string]::IsNullOrWhiteSpace($env:AGENTRELAY_TEST_TEMP)) {
    [IO.Path]::GetFullPath($env:AGENTRELAY_TEST_TEMP)
} else {
    [IO.Path]::GetTempPath()
}
[void][IO.Directory]::CreateDirectory($baseTemp)
$runRoot = Join-Path $baseTemp ('host-test-' + [Guid]::NewGuid().ToString('N'))
[void][IO.Directory]::CreateDirectory($runRoot)

$utf8NoBom = [Text.UTF8Encoding]::new($false)

function Assert-True([bool]$Condition, [string]$Message) {
    if (-not $Condition) { throw "ASSERTION FAILED: $Message" }
}

function Snapshot-DirectoryState([string]$DirPath) {
    if (-not (Test-Path -LiteralPath $DirPath -PathType Container)) { return @{} }
    $map = @{}
    foreach ($item in Get-ChildItem -LiteralPath $DirPath -Force -ErrorAction SilentlyContinue) {
        $map[$item.Name] = '{0}|{1}' -f $item.LastWriteTimeUtc.Ticks, $(if ($item.PSIsContainer) { 'D' } else { $item.Length })
    }
    return $map
}

function Assert-NoDirectoryChanges([hashtable]$Before, [hashtable]$After, [string]$Label) {
    foreach ($key in $After.Keys) {
        if (-not $Before.ContainsKey($key)) {
            throw "Live directory $Label gained unexpected entry: $key"
        }
        if ($Before[$key] -ne $After[$key]) {
            throw "Live directory $Label entry changed unexpectedly: $key"
        }
    }
}

try {
    # -------------------------------------------------------------------------
    # 1. WebView2 SDK clean-source manifest & SHA-256 tamper rejection tests
    # -------------------------------------------------------------------------
    Assert-True (Test-Path -LiteralPath $webview2.CoreDll -PathType Leaf) 'Resolved CoreDll exists'
    Assert-True (Test-Path -LiteralPath $webview2.WinFormsDll -PathType Leaf) 'Resolved WinFormsDll exists'
    Assert-True (Test-Path -LiteralPath $webview2.LoaderDll -PathType Leaf) 'Resolved LoaderDll exists'
    Assert-True (Test-Path -LiteralPath $webview2.LicenseFile -PathType Leaf) 'Resolved LicenseFile exists'
    Assert-True (Test-Path -LiteralPath $webview2.NoticeFile -PathType Leaf) 'Resolved NoticeFile exists'

    $tamperSdk = Join-Path $runRoot 'tampered-sdk'
    foreach ($entry in $webview2.Files.Values) {
        $dest = Join-Path $tamperSdk $entry.RelativePath
        [void][IO.Directory]::CreateDirectory((Split-Path -Parent $dest))
        Copy-Item -LiteralPath $entry.Path -Destination $dest -Force
    }
    # Verify untampered copy passes
    $copyRes = & (Join-Path $repo 'windows\Resolve-WebView2Sdk.ps1') -SdkPath $tamperSdk
    Assert-True ($copyRes.Version -eq '1.0.2903.40') 'Untampered SDK copy resolves cleanly'

    # Flip 1 byte in WebView2Loader.dll and assert strict SHA-256 failure
    $tamperedLoader = Join-Path $tamperSdk 'runtimes\win-x64\native\WebView2Loader.dll'
    $bytes = [IO.File]::ReadAllBytes($tamperedLoader)
    $bytes[0] = $bytes[0] -bxor 0xFF
    [IO.File]::WriteAllBytes($tamperedLoader, $bytes)
    $rejected = $false
    try {
        $null = & (Join-Path $repo 'windows\Resolve-WebView2Sdk.ps1') -SdkPath $tamperSdk
    } catch {
        if ($_.Exception.Message -match 'SHA-256 mismatch') { $rejected = $true }
    }
    Assert-True $rejected 'Tampered WebView2Loader.dll must be rejected by SHA-256 check'

    # Restore loader, remove NOTICE.txt, assert missing file rejected
    Copy-Item -LiteralPath $webview2.LoaderDll -Destination $tamperedLoader -Force
    Remove-Item -LiteralPath (Join-Path $tamperSdk 'NOTICE.txt') -Force
    $missingRejected = $false
    try {
        $null = & (Join-Path $repo 'windows\Resolve-WebView2Sdk.ps1') -SdkPath $tamperSdk
    } catch {
        if ($_.Exception.Message -match 'Missing required WebView2 SDK file') { $missingRejected = $true }
    }
    Assert-True $missingRejected 'Missing NOTICE.txt must be rejected'
    Write-Output 'PASS [1/5]: WebView2 SDK manifest verification and SHA-256 tamper rejection.'

    # -------------------------------------------------------------------------
    # 2. C# Host Security Lockdown, Schema Adapter, Wake Event & Close Behavior
    # -------------------------------------------------------------------------
    $unitDir = Join-Path $runRoot 'unit'
    [void][IO.Directory]::CreateDirectory($unitDir)
    Copy-Item -LiteralPath $webview2.CoreDll -Destination (Join-Path $unitDir 'Microsoft.Web.WebView2.Core.dll')
    Copy-Item -LiteralPath $webview2.WinFormsDll -Destination (Join-Path $unitDir 'Microsoft.Web.WebView2.WinForms.dll')
    Copy-Item -LiteralPath $webview2.LoaderDll -Destination (Join-Path $unitDir 'WebView2Loader.dll')

    $unitCs = Join-Path $unitDir 'HostUnitProbe.cs'
    [IO.File]::WriteAllText($unitCs, @'
using DeskDuoTray;
using System;
using System.Collections;
using System.Collections.Generic;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Web.Script.Serialization;
using System.Windows.Forms;

internal static class HostUnitProbe
{
    [System.Runtime.InteropServices.DllImport("dwmapi.dll")]
    private static extern int DwmGetWindowAttribute(IntPtr h, int attr, out int value, int size);

    private static void RequireChrome(DesktopWorkbenchForm window, bool dark)
    {
        if (SystemInformation.HighContrast) return;
        try {
            int caption, border, ink, corners, immersive;
            int shade = dark ? 0x002B221E : 0x00FDF1EC;
            // Some DWM versions accept the color setters but return E_INVALIDARG on color reads.
            // Exercise each independently so unsupported getters do not mask the other checks.
            Require(window.BackColor.ToArgb() == ColorTranslator.FromWin32(shade).ToArgb(), "workbench native background follows theme");
            if (DwmGetWindowAttribute(window.Handle, 35, out caption, sizeof(int)) == 0)
                Require(caption == shade, "DWM caption follows workbench theme");
            if (DwmGetWindowAttribute(window.Handle, 34, out border, sizeof(int)) == 0)
                Require(border == shade, "DWM border");
            if (DwmGetWindowAttribute(window.Handle, 36, out ink, sizeof(int)) == 0)
                Require(ink == (dark ? 0x00F6F2EE : 0x00332720), "DWM title text");
            if (DwmGetWindowAttribute(window.Handle, 33, out corners, sizeof(int)) == 0)
                Require(corners == 2, "DWM round corners");
            if (DwmGetWindowAttribute(window.Handle,20,out immersive,sizeof(int)) == 0)
                Require((immersive != 0) == dark, "DWM native caption buttons");
            Console.WriteLine("DWM: dark={0} native surface={1:X6} corner={2}",dark,shade,corners);
        }
        catch (DllNotFoundException) {} catch(EntryPointNotFoundException) {}
    }

    private static void Require(bool cond, string msg)
    {
        if (!cond) throw new Exception("FAIL: " + msg);
    }

    private static void RequireWindowEvent(DesktopWorkbenchForm form, string expected)
    {
        var deadline = DateTime.UtcNow.AddSeconds(8);
        while (DateTime.UtcNow < deadline)
        {
            Application.DoEvents();
            foreach (Control c in form.Controls)
            {
                var browser = c as Microsoft.Web.WebView2.WinForms.WebView2;
                if (browser != null && browser.CoreWebView2 != null && browser.CoreWebView2.DocumentTitle == expected) return;
            }
            Thread.Sleep(20);
        }
        Require(false,"native WebView2 event timed out: " + expected);
    }

    // Exercise the same non-preview transport as the shipped tray. Only an
    // ephemeral loopback listener and a temporary token exist for this form.
    private static void CheckNetworkTransport()
    {
        var server = new TcpListener(IPAddress.Loopback, 0);
        server.Start();
        try
        {
            var directory = Directory.CreateDirectory(Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "isolated-control")).FullName;
            var port = ((IPEndPoint)server.LocalEndpoint).Port;
            string token = Guid.NewGuid().ToString("N");
            var serializer = new JavaScriptSerializer();
            File.WriteAllText(Path.Combine(directory,"desktop-workbench.token"), serializer.Serialize(new {token,port}));
            var network = new Dictionary<string,object> {
                {"revision",1},{"lanEnabled",true},{"tailscaleEnabled",true},{"relayEnabled",true},{"discoveryEnabled",true},{"preferred","relay"} };
            var opts = new DesktopWorkbenchOptions {
                IsPreviewMode=false, SmokeHidden=true, DataDirectory=directory, ClientDirectory=directory, GatewayPort=port
            };
            using (var form = new DesktopWorkbenchForm(opts,null))
            {
                foreach (var op in new [] {"read","probe","validate","apply","device","conflict","badreply"})
                {
                    var request = new Dictionary<string, object>();
                    var method = op;
                    if (op == "validate" || op == "apply" || op == "conflict") request = new Dictionary<string,object>(network);
                    if (op == "apply") request["confirmDisconnect"] = true;
                    if (op == "conflict") method = "apply";
                    if (op == "badreply") method = "read";
                    if (op == "device") { request["id"] = new string('b',64); request["access"] = "readonly"; }
                    var endpoint = method;
                    var task = Task.Run(() => form.PostNetwork("network." + endpoint, request));
                    var accept = server.AcceptTcpClientAsync();
                    Require(accept.Wait(4000), "network request delivered to private loopback port");
                    using (var client = accept.Result)
                    using (var stream = client.GetStream())
                    using (var reader = new StreamReader(stream, Encoding.ASCII))
                    {
                        stream.ReadTimeout = 4000;
                        Require(reader.ReadLine() == "POST /api/desktop-workbench/network/" + method + " HTTP/1.1", "fixed network endpoint");
                        var hdr = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
                        string line;
                        while (!String.IsNullOrEmpty(line = reader.ReadLine()))
                        {
                            int sep = line.IndexOf(':');
                            hdr[line.Substring(0,sep)] = line.Substring(sep+1).Trim();
                        }
                        Require(hdr["X-AgentRelay-Desktop-Token"] == token && !hdr.ContainsKey("Origin") &&
                            !hdr.ContainsKey("Cookie") && hdr["Content-Type"].StartsWith("application/json"), "native control header isolation");
                        if (hdr.ContainsKey("Expect"))
                        {
                            var reply100 = Encoding.ASCII.GetBytes("HTTP/1.1 100 Continue\r\n\r\n");
                            stream.Write(reply100,0,reply100.Length);
                        }
                        var chars = new char[Int32.Parse(hdr["Content-Length"])];
                        Require(reader.ReadBlock(chars,0,chars.Length) == chars.Length &&
                            new string(chars) == serializer.Serialize(request), "only validated settings forwarded");
                        var response = serializer.Serialize(new {
                            ok=op!="conflict", code="revision_conflict", network, access="readonly", affectedDevices=1, requiresConfirmation=op=="validate",
                            gateway=new { hostname="mock", relayReady=true, relayConnectedCount=1, connections=new {mobile=1,total=1}, lanUrls=new string[0], tailscaleUrls=new string[0]},
                            relayNodes=new [] { new { id="node-1", name="HK", host="relay.example.com", port=443, fingerprint=new string('a',64), gatewayId=new string('b',32), hasSecret=true, enabled=true, connected=true, statusLabel="connected", lastVerifiedAt=1767000000000L, lastVerifyRttMs=38, gatewaySecret="DROP" } },
                            providers=new object[0], devices=new [] { new {id=new string('b',64), access="readonly",path="relay",relayRegion="mock",secret="DROP"} },
                            diagnostics=new {lanReady=true,tailscaleReady=true,relayReady=true,discoveryActive=true,checkedAt=1},
                            tasks=new[]{"DROP"}, ignored=op=="badreply"?token:"DROP"
                        });
                        var bytes = Encoding.ASCII.GetBytes("HTTP/1.1 " + (op=="conflict"?"409 Conflict":"200 OK") +
                            "\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: " + response.Length + "\r\n\r\n" + response);
                        stream.Write(bytes,0,bytes.Length);
                    }
                    Require(task.Wait(4000), "network request finished");
                    if (op=="conflict") Require(!task.Result.Ok && task.Result.Code=="revision_conflict","safe conflict message");
                    else if (op=="badreply") Require(!task.Result.Ok && task.Result.Data==null,"credential echo suppressed");
                    else
                    {
                        Require(task.Result.Ok && task.Result.Data!=null, "valid network response " + op);
                        Require(!serializer.Serialize(task.Result.Data).Contains("DROP"), "non-summary data and gatewaySecret never forwarded");
                        if (op=="read" || op=="probe")
                        {
                            var gwMap = (Dictionary<string,object>)task.Result.Data["gateway"];
                            Require((bool)gwMap["relayReady"] && (int)gwMap["relayConnectedCount"] == 1, "gateway relayReady and relayConnectedCount preserved");
                            var nodes = (IList)task.Result.Data["relayNodes"];
                            Require(nodes.Count == 1, "sanitized relayNodes preserved");
                            var n0 = (Dictionary<string,object>)nodes[0];
                            Require((bool)n0["hasSecret"] && !n0.ContainsKey("gatewaySecret"), "relayNode keeps hasSecret and strips gatewaySecret");
                        }
                        if (op=="probe") Require(task.Result.Data.ContainsKey("diagnostics"),"probe diagnostics preserved");
                    }
                }

                // Live gateway-backed relay.* routing over PostControl
                string sampleFp = new string('a', 64);
                string sampleGid = new string('c', 32);
                string sampleSecret = "Secret_Token_For_Host_Test_Only_1234567890A";
                Require(!form.PostRelay("relay.save", new Dictionary<string,object>{
                    {"name","BadPort"},{"host","relay.example.com"},{"port",22},{"fingerprint",sampleFp},{"gatewayId",sampleGid},{"gatewaySecret",sampleSecret}
                }).Ok, "PostRelay rejects port 22 locally");
                Require(!form.PostRelay("relay.save", new Dictionary<string,object>{
                    {"name","BadKey"},{"host","relay.example.com"},{"port",443},{"fingerprint",sampleFp},{"gatewayId",sampleGid},{"gatewaySecret",sampleSecret},{"extra","nope"}
                }).Ok, "PostRelay rejects unknown fields locally");

                var relayCases = new[] {
                    new { Action="relay.list", Endpoint="network/read", Body=new Dictionary<string,object>(), Fail=false, EchoSecret=false },
                    new { Action="relay.save", Endpoint="network/relay/save", Body=new Dictionary<string,object>{{"name","HK"},{"host","Relay.Example.COM"},{"port",443},{"fingerprint",sampleFp},{"gatewayId",sampleGid},{"gatewaySecret",sampleSecret}}, Fail=false, EchoSecret=false },
                    new { Action="relay.save", Endpoint="network/relay/save", Body=new Dictionary<string,object>{{"id","node-1"},{"name","HK-Renamed"},{"host","relay2.example.com"},{"port",8443},{"fingerprint",sampleFp},{"gatewayId",sampleGid}}, Fail=false, EchoSecret=false },
                    new { Action="relay.save", Endpoint="network/relay/save", Body=new Dictionary<string,object>{{"name","EchoTest"},{"host","198.51.100.10"},{"port",443},{"fingerprint",sampleFp},{"gatewayId",sampleGid},{"gatewaySecret",sampleSecret}}, Fail=false, EchoSecret=true },
                    new { Action="relay.toggle", Endpoint="network/relay/toggle", Body=new Dictionary<string,object>{{"id","node-1"},{"enabled",false}}, Fail=false, EchoSecret=false },
                    new { Action="relay.verify", Endpoint="network/relay/verify", Body=new Dictionary<string,object>{{"id","node-1"}}, Fail=false, EchoSecret=false },
                    new { Action="relay.verify", Endpoint="network/relay/verify", Body=new Dictionary<string,object>{{"id","node-1"}}, Fail=true, EchoSecret=false },
                    new { Action="relay.remove", Endpoint="network/relay/remove", Body=new Dictionary<string,object>{{"id","node-1"}}, Fail=false, EchoSecret=false }
                };
                foreach (var rc in relayCases)
                {
                    var task = Task.Run(() => form.PostRelay(rc.Action, rc.Body));
                    var accept = server.AcceptTcpClientAsync();
                    Require(accept.Wait(4000), "relay control request delivered: " + rc.Action);
                    using (var client = accept.Result)
                    using (var stream = client.GetStream())
                    using (var reader = new StreamReader(stream, Encoding.ASCII))
                    {
                        stream.ReadTimeout = 4000;
                        Require(reader.ReadLine() == "POST /api/desktop-workbench/" + rc.Endpoint + " HTTP/1.1", "fixed relay endpoint " + rc.Endpoint);
                        var hdr = new Dictionary<string,string>(StringComparer.OrdinalIgnoreCase);
                        string line;
                        while (!String.IsNullOrEmpty(line = reader.ReadLine()))
                        {
                            int sep = line.IndexOf(':');
                            hdr[line.Substring(0,sep)] = line.Substring(sep+1).Trim();
                        }
                        Require(hdr["X-AgentRelay-Desktop-Token"] == token, "relay desktop token header");
                        if (hdr.ContainsKey("Expect"))
                        {
                            var reply100 = Encoding.ASCII.GetBytes("HTTP/1.1 100 Continue\r\n\r\n");
                            stream.Write(reply100,0,reply100.Length);
                        }
                        var chars = new char[Int32.Parse(hdr["Content-Length"])];
                        Require(reader.ReadBlock(chars,0,chars.Length) == chars.Length, "read relay request body");
                        var nodeRow = new { id="node-1", name="HK", host="relay.example.com", port=443, fingerprint=sampleFp, gatewayId=sampleGid, hasSecret=true, enabled=true, connected=!rc.Fail, statusLabel=rc.Fail?"failed":"connected", lastError=rc.Fail?"timeout":null, gatewaySecret="DROP" };
                        string response = rc.EchoSecret
                            ? serializer.Serialize(new { ok=true, relayNodes=new[]{ nodeRow }, leaked=sampleSecret })
                            : rc.Fail
                                ? serializer.Serialize(new { ok=false, code="ETIMEDOUT", error="relay timeout", relayNodes=new[]{ nodeRow } })
                                : serializer.Serialize(new { ok=true, relayNodes=new[]{ nodeRow }, result=new { elapsedMs=41, outerTlsVerified=true, innerTlsVerified=true, revocationVerified=true, checkedAt=1767000000123L } });
                        var bytes = Encoding.UTF8.GetBytes("HTTP/1.1 200 OK\r\nContent-Type: application/json; charset=utf-8\r\nConnection: close\r\nContent-Length: " + Encoding.UTF8.GetByteCount(response) + "\r\n\r\n" + response);
                        stream.Write(bytes,0,bytes.Length);
                    }
                    Require(task.Wait(4000), "relay request finished: " + rc.Action);
                    if (rc.EchoSecret)
                    {
                        Require(!task.Result.Ok && task.Result.Data == null, "gatewaySecret echo suppressed");
                    }
                    else if (rc.Fail)
                    {
                        Require(!task.Result.Ok && task.Result.Code == "ETIMEDOUT" && task.Result.Error == "relay timeout" && task.Result.Data != null, "verify failure preserves error and relayNodes");
                        Require(!serializer.Serialize(task.Result.Data).Contains("DROP"), "verify failure strips gatewaySecret");
                    }
                    else
                    {
                        Require(task.Result.Ok && task.Result.Data != null, "relay ok: " + rc.Action);
                        Require(!serializer.Serialize(task.Result.Data).Contains("DROP"), "relay ok strips gatewaySecret");
                        if (rc.Action == "relay.verify")
                        {
                            var resMap = (Dictionary<string,object>)task.Result.Data["result"];
                            Require((bool)resMap["outerTlsVerified"] && (bool)resMap["innerTlsVerified"] && (bool)resMap["revocationVerified"], "verify result fields preserved");
                        }
                    }
                }

                File.WriteAllText(Path.Combine(directory,"desktop-workbench.token"), serializer.Serialize(new {token,port=0}));
                Require(form.PostNetwork("network.read",new Dictionary<string,object>()).Code=="gateway_offline" &&
                    !server.Pending(),"reject old port token before connection");
            }
        }
        finally { server.Stop(); }
        Console.WriteLine("PASS: Network controls, authenticated loopback transport, strict response fields and credential isolation.");
    }

    [STAThread]
    private static int Main()
    {
        try
        {
            return RunAll();
        }
        catch (Exception ex)
        {
            Console.Error.WriteLine("UNIT PROBE ERROR: " + ex.GetType().FullName + ": " + ex.Message);
            return 1;
        }
    }

    private static int RunAll()
    {
        var guard = new TrayManager.GatewayRecovery();
        var t = DateTime.UtcNow;
        guard.Failed(t, false);
        Require(!guard.Pending, "external gateway is never adopted");
        guard.StartRequested();
        guard.ObserveHealth(false, t);
        Require(!guard.Pending, "missed health request does not duplicate child");
        foreach (int seconds in new[] { 4,12,30,60 }) {
            guard.Failed(t, false);
            Require(guard.Pending && !guard.TakeRetry(t.AddSeconds(seconds - 1), false, false), "respects retry backoff");
            t = t.AddSeconds(seconds);
            Require(guard.TakeRetry(t, false, false) && !guard.TakeRetry(t, false, false), "single launch per retry");
        }
        guard.Failed(t, false);
        Require(guard.Exhausted && !guard.TakeRetry(t.AddHours(1), false, false), "bounded restart budget");
        guard.StartRequested();
        guard.Failed(t, false);
        Require(guard.TakeRetry(t.AddSeconds(4), false, false), "manual start resets budget");
        guard.ObserveHealth(true, t.AddSeconds(5));
        guard.ObserveHealth(true, t.AddSeconds(125));
        t = t.AddSeconds(126);
        guard.Failed(t, false);
        Require(guard.TakeRetry(t.AddSeconds(4), false, false), "stable child resets retry count");
        guard.Failed(t, false);
        guard.StopRequested();
        guard.Failed(t, false);
        Require(!guard.Pending && !guard.TakeRetry(t.AddHours(1), false, false), "manual stop or tray exit cancels retries");
        guard.StartRequested();
        guard.Failed(t, true);
        Require(!guard.Pending, "upgrade stop is intentional");
        guard.StartRequested();
        guard.Failed(t, false);
        Require(!guard.TakeRetry(t.AddMinutes(1), true, false) && !guard.Pending, "another listener takes precedence");
        guard.StartRequested();
        guard.Failed(t, false);
        Require(!guard.TakeRetry(t.AddMinutes(1), false, true) && !guard.Pending, "upgrade during backoff blocks old instance");
        var testDir = AppDomain.CurrentDomain.BaseDirectory;
        var noticePath = Path.Combine(testDir, "gateway-restart-notice.json");
        File.WriteAllText(noticePath, "{}");
        var stamp = File.GetLastWriteTimeUtc(noticePath);
        Require(TrayManager.UpgradeInProgress(testDir, 8888, stamp.AddMinutes(-1), stamp), "old tray sees upgrade notice");
        Require(!TrayManager.UpgradeInProgress(testDir, 8888, stamp.AddSeconds(1), stamp.AddSeconds(2)), "new tray can start during upgrade readiness check");
        Require(!TrayManager.UpgradeInProgress(testDir, 8888, stamp.AddMinutes(-1), stamp.AddMinutes(6)), "stale notice does not disable recovery");
        File.Delete(noticePath);
        File.WriteAllText(Path.Combine(testDir, ".agentrelay-stop-8888.json"), "{}");
        Require(TrayManager.UpgradeInProgress(testDir, 8888, stamp.AddMinutes(-1), DateTime.UtcNow), "updater pid-specific stop");
        Require(!TrayManager.UpgradeInProgress(testDir, 9999, stamp.AddMinutes(-1), DateTime.UtcNow), "other pid cannot cancel recovery");

        // 1. Local workbench URI lockdown & Flutter/Legacy entry URL selection
        Require(DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/desktop-ui/index.html"), "allow primary Flutter desktop-ui index");
        Require(DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/desktop-ui/"), "allow primary Flutter desktop-ui base-href");
        Require(DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/desktop-ui/index.html#apps"), "allow desktop-ui hash fragment");
        Require(DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/workbench.html"), "allow canonical fallback workbench URL");
        Require(DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/workbench.html#apps"), "allow hash fragment");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("http://agentrelay.local/desktop-ui/index.html"), "reject http desktop-ui");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("http://agentrelay.local/workbench.html"), "reject http virtual host");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/index.html"), "reject non-workbench page");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/desktop-ui/../index.html"), "reject desktop-ui traversal");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://agentrelay.local/../workbench.html"), "reject traversal");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://evil.example/workbench.html"), "reject remote host");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("https://evil.example/desktop-ui/index.html"), "reject remote desktop-ui host");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("file:///C:/Windows/win.ini"), "reject file scheme");
        Require(!DesktopWorkbenchForm.IsAllowedLocalWorkbenchUri("javascript:alert(1)"), "reject javascript scheme");

        // 1b. ResolveStartUrl primary vs --legacy-ui fallback selection
        string probeClient = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "resolve-url-probe");
        string probeFlutterDir = System.IO.Path.Combine(probeClient, "desktop-ui");
        System.IO.Directory.CreateDirectory(probeFlutterDir);
        Require(DesktopWorkbenchForm.ResolveStartUrl(probeClient, false) == null, "null when neither UI exists");
        System.IO.File.WriteAllText(System.IO.Path.Combine(probeClient, "workbench.html"), "legacy");
        Require(DesktopWorkbenchForm.ResolveStartUrl(probeClient, false) == DesktopWorkbenchForm.WorkbenchStartUrl, "fallback to workbench.html when desktop-ui absent");
        System.IO.File.WriteAllText(System.IO.Path.Combine(probeFlutterDir, "index.html"), "flutter");
        Require(DesktopWorkbenchForm.ResolveStartUrl(probeClient, false) == DesktopWorkbenchForm.PrimaryDesktopUiUrl, "prefer desktop-ui/index.html when present");
        Require(DesktopWorkbenchForm.ResolveStartUrl(probeClient, true) == DesktopWorkbenchForm.WorkbenchStartUrl, "--legacy-ui forces workbench.html even when desktop-ui present");
        System.IO.File.Delete(System.IO.Path.Combine(probeClient, "workbench.html"));
        Require(DesktopWorkbenchForm.ResolveStartUrl(probeClient, false) == DesktopWorkbenchForm.PrimaryDesktopUiUrl, "desktop-ui works without workbench.html");
        System.IO.Directory.Delete(probeClient, true);

        // 1c. ResolveUiEngine & offline subresource allowlist (zero external CDN)
        Require(DesktopWorkbenchForm.ResolveUiEngine(DesktopWorkbenchForm.PrimaryDesktopUiUrl) == "flutter-dsh", "uiEngine flutter-dsh");
        Require(DesktopWorkbenchForm.ResolveUiEngine(DesktopWorkbenchForm.WorkbenchStartUrl) == "react-fallback", "uiEngine react-fallback");
        Require(DesktopWorkbenchForm.ResolveUiEngine(null) == "none", "uiEngine none");
        string[] allowedAssets = new[] {
            "https://agentrelay.local/desktop-ui/canvaskit/canvaskit.wasm",
            "https://agentrelay.local/desktop-ui/main.dart.js",
            "https://agentrelay.local/desktop-ui/assets/AssetManifest.json",
            "https://agentrelay.local/desktop-ui/assets/fonts/MaterialIcons-Regular.otf",
            "https://agentrelay.local/desktop-ui/assets/fonts/fallback.ttf",
            "https://agentrelay.local/desktop-ui/icons/logo.png",
            "https://agentrelay.local/desktop-ui/icons/mark.svg",
            "blob:https://agentrelay.local/1234-5678",
            "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4="
        };
        foreach (var asset in allowedAssets)
            Require(DesktopWorkbenchForm.IsAllowedSubresourceUri(asset), "allow local offline asset " + asset);
        string[] blockedAssets = new[] {
            "https://fonts.googleapis.com/css2?family=Inter",
            "https://fonts.gstatic.com/s/roboto/v30/font.woff2",
            "https://unpkg.com/canvaskit-wasm/bin/canvaskit.wasm",
            "http://agentrelay.local/desktop-ui/main.dart.js",
            "blob:https://evil.example/1234",
            "file:///C:/Windows/win.ini",
            "https://agentrelay.local/desktop-ui/../secret.json"
        };
        foreach (var bad in blockedAssets)
            Require(!DesktopWorkbenchForm.IsAllowedSubresourceUri(bad), "block external/unsafe subresource " + bad);

        // 2. WebMessage source verification
        Require(DesktopWorkbenchForm.IsTrustedWebMessageSource("https://agentrelay.local/workbench.html"), "trust virtual host origin");
        Require(!DesktopWorkbenchForm.IsTrustedWebMessageSource("https://evil.example/"), "reject remote source");
        Require(!DesktopWorkbenchForm.IsTrustedWebMessageSource("http://agentrelay.local/workbench.html"), "reject insecure http source");
        Require(!DesktopWorkbenchForm.IsTrustedWebMessageSource("file:///C:/test.html"), "reject file source");
        Require(!DesktopWorkbenchForm.IsTrustedWebMessageSource(""), "reject empty source");

        // 3. Action allowlist
        string[] allowed = new[] {
            "host.info","workbench.snapshot","workbench.taskDetail","workbench.logs",
            "host.theme","pairing.offer","pairing.status","pairing.cancel","pairing.revoke",
            "network.read","network.probe","network.validate","network.apply","network.device",
            "relay.list","relay.add","relay.test","relay.remove","relay.save","relay.toggle","relay.verify",
            "workbench.send","workbench.stop",
            "eventStorage.status","eventStorage.choose","eventStorage.inspect","eventStorage.save",
            "apps.scan","apps.verify","apps.browse","apps.saveBinding","apps.resetAuto",
            "apps.launch","apps.openClaudeDialog","gateway.start","gateway.stop",
            "gateway.openManager","gateway.openLogsFolder","gateway.openPhonePreview",
            "host.copyText","host.openExternal"
        };
        foreach (var a in allowed) Require(DesktopWorkbenchForm.IsAllowedAction(a), "allow action " + a);
        Require(!DesktopWorkbenchForm.IsAllowedAction("workbench.approve"), "reject workbench.approve");
        Require(!DesktopWorkbenchForm.IsAllowedAction("workbench.respond"), "reject workbench.respond");
        Require(!DesktopWorkbenchForm.IsAllowedAction("workbench.newThread"), "reject workbench.newThread");
        Require(!DesktopWorkbenchForm.IsAllowedAction("shell.exec"), "reject shell.exec");
        Require(!DesktopWorkbenchForm.IsAllowedAction("fs.read"), "reject fs.read");
        Require(!DesktopWorkbenchForm.IsAllowedAction("eventStorage.delete"), "no general event removal action");
        Require(!DesktopWorkbenchForm.IsAllowedAction("gateway.eval"), "reject gateway.eval");
        Require(!DesktopWorkbenchForm.IsAllowedAction(""), "reject empty action");

        // 3b. UUID v4 & strict workbench.send / workbench.stop payload validation
        Require(DesktopWorkbenchForm.IsValidUuidV4("11111111-2222-4333-8444-555555555555"), "valid lowercase UUID v4");
        Require(DesktopWorkbenchForm.IsValidUuidV4("ABCDEF01-2345-4678-9ABC-DEF012345678"), "valid uppercase UUID v4");
        Require(DesktopWorkbenchForm.IsValidUuidV4("a1b2c3d4-e5f6-4a7b-b8c9-d0e1f2a3b4c5"), "valid variant-b UUID v4");
        Require(!DesktopWorkbenchForm.IsValidUuidV4("11111111-2222-1333-8444-555555555555"), "reject UUID v1");
        Require(!DesktopWorkbenchForm.IsValidUuidV4("11111111-2222-4333-0444-555555555555"), "reject invalid variant 0");
        Require(!DesktopWorkbenchForm.IsValidUuidV4("11111111-2222-4333-c444-555555555555"), "reject invalid variant c");
        Require(!DesktopWorkbenchForm.IsValidUuidV4("11111111222243338444555555555555"), "reject non-hyphenated UUID");
        Require(!DesktopWorkbenchForm.IsValidUuidV4("not-a-uuid"), "reject garbage opId");
        Require(!DesktopWorkbenchForm.IsValidUuidV4(""), "reject empty opId");
        Require(!DesktopWorkbenchForm.IsValidUuidV4(null), "reject null opId");

        string validOp = "12345678-9abc-4def-8123-456789abcdef";
        Require(DesktopWorkbenchForm.ValidPairingRequest("pairing.offer", new Dictionary<string,object>()), "new pairing uses empty body");
        Require(!DesktopWorkbenchForm.ValidPairingRequest("pairing.offer", new Dictionary<string,object>{{"token","sample"}}), "no token forwarding");
        Require(!DesktopWorkbenchForm.ValidPairingRequest("pairing.status", new Dictionary<string,object>{{"offerId","stale"}}), "invalid pairing metadata");
        Require(!DesktopWorkbenchForm.ValidPairingRequest("pairing.cancel", new Dictionary<string,object>{{"offerId",validOp},{"path","/deskduo"}}), "no arbitrary paths");
        Require(!DesktopWorkbenchForm.ValidPairingRequest("pairing.revoke", new Dictionary<string,object>{{"id",validOp}}), "no confusion between offer and device IDs");
        Require(DesktopWorkbenchForm.ValidPairingRequest("pairing.status", new Dictionary<string,object>{{"offerId",validOp}}), "status by offer id");
        Require(DesktopWorkbenchForm.ValidPairingRequest("pairing.cancel", new Dictionary<string,object>{{"offerId",validOp}}), "cancel by offer id");
        Require(DesktopWorkbenchForm.ValidPairingRequest("pairing.revoke", new Dictionary<string,object>{{"id",new string('a',64)}}), "revoke by device id");
        Require(!DesktopWorkbenchForm.IsAllowedAction("pairing.list"), "only named pairing actions");
        Require(!DesktopWorkbenchForm.IsAllowedAction("network.config"), "network action allowlist");
        var networkDraft = new Dictionary<string,object> {
            {"revision", 1}, {"lanEnabled",true}, {"tailscaleEnabled",false}, {"discoveryEnabled",true}, {"preferred","auto"} };
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.validate", networkDraft), "validate networkDraft (backward compat without relayEnabled)");
        var networkDraftRelay = new Dictionary<string,object> {
            {"revision", 1}, {"lanEnabled",true}, {"tailscaleEnabled",false}, {"relayEnabled",true}, {"discoveryEnabled",true}, {"preferred","relay"} };
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.validate", networkDraftRelay), "validate networkDraft with relayEnabled and preferred=relay");
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.read", new Dictionary<string,object>()), "empty read");
        Require(!DesktopWorkbenchForm.ValidNetworkRequest("network.probe", networkDraft), "probe cannot change settings");
        networkDraft["confirmDisconnect"] = true;
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.apply", networkDraft), "confirmed apply");
        networkDraftRelay["confirmDisconnect"] = true;
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.apply", networkDraftRelay), "confirmed apply with relayEnabled");
        foreach (var bad in new Dictionary<string,object> {
            {"revision",0}, {"lanEnabled","yes"}, {"relayEnabled","yes"}, {"preferred","elsewhere"}, {"token","unexpected"}, {"confirmDisconnect",1} })
        {
            var testDraft = new Dictionary<string,object>(networkDraft);
            testDraft[bad.Key] = bad.Value;
            Require(!DesktopWorkbenchForm.ValidNetworkRequest("network.apply", testDraft), "reject invalid field " + bad.Key);
        }
        string normHost, normHostErr;
        Require(DesktopWorkbenchForm.TryNormalizeRelayHost("Relay.Example.COM", out normHost, out normHostErr) && normHost == "relay.example.com", "accept domain host");
        Require(DesktopWorkbenchForm.TryNormalizeRelayHost("198.51.100.20", out normHost, out normHostErr) && normHost == "198.51.100.20", "accept unicast ipv4");
        Require(DesktopWorkbenchForm.TryNormalizeRelayHost("2001:db8::1", out normHost, out normHostErr) && normHost == "2001:db8::1", "accept unicast ipv6");
        foreach (var badHost in new[] {
            "", "   ", "https://relay.example.com", "relay.example.com/path", "relay example.com",
            "relay.example.com:443", "[2001:db8::1]", "fe80::1%eth0", "localhost", "singlelabel", "bad.123",
            "0.0.0.0", "0.1.2.3", "127.0.0.1", "127.255.255.254", "169.254.4.3",
            "224.0.0.1", "240.0.0.1", "255.255.255.255",
            "::", "::1", "0:0:0:0:0:0:0:1", "fe80::1", "febf::1", "ff02::1",
            "::ffff:127.0.0.1", "::ffff:192.0.2.1", "::ffff:c000:201"
        })
            Require(!DesktopWorkbenchForm.TryNormalizeRelayHost(badHost, out normHost, out normHostErr), "reject invalid relay host " + badHost);
        Require(DesktopWorkbenchForm.PairingFailure("phone_unavailable").Error == "局域网、Tailscale 或自建中继手机入口暂不可用，请检查网关。", "phone_unavailable copy mentions self-hosted relay");
        var policy = new Dictionary<string,object> {{"id",new string('a',64)},{"access","readonly"}};
        Require(DesktopWorkbenchForm.ValidNetworkRequest("network.device", policy), "device access");
        policy["access"] = "admin";
        Require(!DesktopWorkbenchForm.ValidNetworkRequest("network.device", policy), "reject arbitrary access");
        policy["access"] = "paused";
        policy["id"] = "bad";
        Require(!DesktopWorkbenchForm.ValidNetworkRequest("network.device", policy), "reject invalid device");
        Dictionary<string, object> cleanSend;
        string sendCode, sendErr;
        Require(DesktopWorkbenchForm.IsAllowedSubresourceUri("https://agentrelay.local/desktop-ui/composer-images.js"), "local image chooser may load");
        var tinyPng = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
        Func<string, string, Dictionary<string, object>> media = (mime, data) =>
            new Dictionary<string, object> { { "mimeType", mime }, { "data", data } };
        var png = media("image/png", tinyPng);
        var draft = new Dictionary<string,object> {
            { "agent", "codex" }, { "id", "t-img" }, { "opId", validOp }, { "text", "" },
            { "images", new object[] { png } }
        };
        Require(DesktopWorkbenchForm.TryValidateSendPayload(draft, out cleanSend, out sendCode, out sendErr) &&
            ((IList)cleanSend["images"]).Count == 1 && (string)cleanSend["text"] == "", "image-only draft");
        draft["images"] = new object[] { png, png, png, png, png, png, png, png };
        Require(DesktopWorkbenchForm.TryValidateSendPayload(draft, out cleanSend, out sendCode, out sendErr) &&
            ((IList)cleanSend["images"]).Count == 8, "eight images permitted");
        var sized = new byte[640 * 1024];
        Convert.FromBase64String(tinyPng).CopyTo(sized,0);
        var full = media("image/png",Convert.ToBase64String(sized));
        draft["images"] = new object[]{full};
        Require(DesktopWorkbenchForm.TryValidateSendPayload(draft, out cleanSend, out sendCode, out sendErr), "640 KiB total permitted");
        draft["text"] = "图片不能被悄悄忽略";
        foreach (object invalid in new object[] {
            null, "not an array", new object[0], new object[] { png,png,png,png,png,png,png,png,png },
            new object[]{full,png}, new object[]{media("image/svg+xml",tinyPng)}, new object[]{media("image/jpeg",tinyPng)},
            new object[]{media("image/webp",tinyPng)}, new object[]{media("image/png","abc$")}, new object[]{media("image/png","AAAA")},
            new object[]{new Dictionary<string,object>{{"mimeType","image/png"},{"data",tinyPng},{"path","C:\\ignored.png"}}},
            new object[]{new Dictionary<string,object>{{"mimeType","image/png"},{"path","C:\\ignored.png"}}}
        }) {
            draft["images"] = invalid;
            Require(!DesktopWorkbenchForm.TryValidateSendPayload(draft, out cleanSend, out sendCode, out sendErr)
                && sendCode == "invalid_image" && cleanSend == null, "reject malformed/oversized images, including attachments paired with text");
        }
        draft["images"] = new object[]{png};
        Require(!DesktopWorkbenchForm.TryValidateStopPayload(draft, out cleanSend, out sendCode, out sendErr), "stop may not carry image data");
        Require(DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "claude" },
            { "id", "cl-thread-1" },
            { "opId", validOp },
            { "text", "  第一行指令\n第二行细节  " },
            { "scope", "wsl:Ubuntu" },
            { "mode", "steer" },
            { "expectedTurnId", "turn-1" },
            { "expectedRevision", "rev-9" },
            { "cliTurn", "cli-t1" },
            { "desktopBinding", "bind-1" },
            { "desktopTurn", "dturn-1" },
            { "url", "http://evil.example/pwn" },
            { "method", "DELETE" },
            { "endpoint", "/api/admin" },
            { "headers", new Dictionary<string, object> { { "X-Evil", "1" } } },
            { "approve", true }
        }, out cleanSend, out sendCode, out sendErr), "valid send payload passes and strips extra fields");
        Require(cleanSend.Count == 11, "cleanSend contains ONLY the 11 allowlisted fields (got " + cleanSend.Count + ")");
        Require((string)cleanSend["text"] == "第一行指令\n第二行细节", "cleanSend trims outer whitespace while preserving multiline newline");
        Require(!cleanSend.ContainsKey("url") && !cleanSend.ContainsKey("method") && !cleanSend.ContainsKey("endpoint") && !cleanSend.ContainsKey("headers") && !cleanSend.ContainsKey("approve"), "arbitrary URL/method/extra fields stripped from cleanSend");

        foreach (var m in new[] { "idle", "native", "steer", "queue" })
        {
            Require(DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
            {
                { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", "ok" }, { "mode", m }
            }, out cleanSend, out sendCode, out sendErr), "allow valid send mode " + m);
        }

        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "unknown_ai" }, { "id", "t-1" }, { "opId", validOp }, { "text", "hi" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject unknown agent on send");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "bad\nid" }, { "opId", validOp }, { "text", "hi" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject control char id on send");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", new string('a', 257) }, { "opId", validOp }, { "text", "hi" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject >256 id on send");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", "bad-op-id" }, { "text", "hi" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject bad opId on send");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", "   \n\t  " }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject empty trimmed text on send");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", "hello\0world" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject NUL byte in text");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", new string('x', 16001) }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject >16000 char text");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", "hi" }, { "mode", "approve" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject invalid send mode");
        Require(!DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", validOp }, { "text", "hi" }, { "cliTurn", "bad\rturn" }
        }, out cleanSend, out sendCode, out sendErr) && sendCode == "invalid_request", "reject control char in cliTurn");

        Dictionary<string, object> cleanStop;
        string stopCode, stopErr;
        Require(DesktopWorkbenchForm.TryValidateStopPayload(new Dictionary<string, object>
        {
            { "agent", "claude" },
            { "id", "cl-thread-1" },
            { "opId", validOp },
            { "scope", "wsl:Ubuntu" },
            { "expectedTurnId", "turn-1" },
            { "expectedRevision", "rev-9" },
            { "cliTurn", "cli-t1" },
            { "desktopBinding", "bind-1" },
            { "desktopTurn", "dturn-1" },
            { "text", "should-be-stripped" },
            { "mode", "steer" },
            { "url", "http://evil.example/stop" },
            { "method", "GET" }
        }, out cleanStop, out stopCode, out stopErr), "valid stop payload passes and strips extra fields");
        Require(cleanStop.Count == 9, "cleanStop contains ONLY the 9 allowlisted fields (got " + cleanStop.Count + ")");
        Require(!cleanStop.ContainsKey("text") && !cleanStop.ContainsKey("mode") && !cleanStop.ContainsKey("url") && !cleanStop.ContainsKey("method"), "extra fields stripped from cleanStop");
        Require(!DesktopWorkbenchForm.TryValidateStopPayload(new Dictionary<string, object>
        {
            { "agent", "invalid" }, { "id", "t-1" }, { "opId", validOp }
        }, out cleanStop, out stopCode, out stopErr) && stopCode == "invalid_request", "reject invalid agent on stop");
        Require(!DesktopWorkbenchForm.TryValidateStopPayload(new Dictionary<string, object>
        {
            { "agent", "codex" }, { "id", "t-1" }, { "opId", "11111111-2222-3333-8444-555555555555" }
        }, out cleanStop, out stopCode, out stopErr) && stopCode == "invalid_request", "reject non-v4 opId on stop");
        Require(!DesktopWorkbenchForm.TryValidateStopPayload(new Dictionary<string, object>
        {
            { "agent", "claude" }, { "id", "t-1" }, { "opId", validOp }, { "desktopBinding", 12345 }
        }, out cleanStop, out stopCode, out stopErr) && stopCode == "invalid_request", "reject non-string desktopBinding on stop");

        // 4. External URL allowlist
        Require(DesktopWorkbenchForm.IsAllowedExternalUrl("https://developer.microsoft.com/en-us/microsoft-edge/webview2/", 4545, false), "allow official https");
        Require(DesktopWorkbenchForm.IsAllowedExternalUrl("http://127.0.0.1:4545/deskduo", 4545, false), "allow exact local manager");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("http://127.0.0.1:4545/deskduo", 4545, true), "block manager in preview mode");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("http://127.0.0.1:4545/api/desktop-workbench/snapshot", 4545, false), "block arbitrary loopback API");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("http://example.com/", 4545, false), "block plain http external");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("file:///C:/Windows/notepad.exe", 4545, false), "block file url");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("javascript:alert(1)", 4545, false), "block javascript url");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl(@"\\server\share\evil.exe", 4545, false), "block UNC path");
        Require(!DesktopWorkbenchForm.IsAllowedExternalUrl("cmd:/c calc", 4545, false), "block cmd scheme");

        // 5. Discovery & snapshot UI schema adapters
        var rawDiscovery = new Dictionary<string, object>
        {
            { "ok", true },
            { "apps", new Dictionary<string, object>
                {
                    { "codex", new Dictionary<string, object>
                        {
                            { "app", "codex" }, { "mode", "manual" }, { "selectedPath", @"D:\Apps\Codex\ChatGPT.exe" },
                            { "selectedKind", "exe" }, { "selectedPackageFamilyName", null }, { "selectedAumid", null }
                        }
                    },
                    { "claude", new Dictionary<string, object>
                        {
                            { "app", "claude" }, { "mode", "manual" }, { "bindingSaved", true }, { "selectedPath", "" }
                        }
                    }
                }
            },
            { "claudeEnv", new Dictionary<string, object>
                {
                    { "runtime", "wsl" },
                    { "desktopBindingMode", "auto" },
                    { "desktopBindingStatus", "not_found" },
                    { "desktopSelectedPath", "" },
                    { "desktopCandidates", new object[0] },
                    { "nativeProjects", new object[] { new Dictionary<string, object> { { "id", "p1" }, { "name", "Demo" }, { "cwd", @"C:\work\demo" } } } },
                    { "wslProjects", new object[] { new Dictionary<string, object> { { "id", "w1" }, { "name", "WslDemo" }, { "cwd", "/home/u/demo" } } } }
                }
            }
        };
        var adapted = DesktopWorkbenchForm.AdaptDiscoveryForUi(rawDiscovery);
        var apps = (Dictionary<string, object>)adapted["apps"];
        var codex = (Dictionary<string, object>)apps["codex"];
        Require((string)codex["boundPath"] == @"D:\Apps\Codex\ChatGPT.exe", "codex boundPath mapped");
        Require((string)codex["resolvedPath"] == @"D:\Apps\Codex\ChatGPT.exe", "codex resolvedPath mapped");
        var claudeDesktop = (Dictionary<string, object>)adapted["claudeDesktop"];
        Require((string)claudeDesktop["mode"] == "auto" && (bool)claudeDesktop["bindingSaved"] == false, "claudeDesktop mode/bindingSaved stays independent from claudeCli");
        var claudeEnv = (Dictionary<string, object>)adapted["claudeEnv"];
        var wslProjects = (string[])claudeEnv["wslProjects"];
        Require(wslProjects.Length == 1 && wslProjects[0] == "/home/u/demo", "wslProjects flattened to string[]");

        var rawSnap = new Dictionary<string, object>
        {
            { "ok", true },
            { "gateway", new Dictionary<string, object>
                {
                    { "version", "0.7.8" },
                    { "connections", new Dictionary<string, object> { { "total", 3 }, { "mobile", 1 } } }
                }
            },
            { "devices", new object[]
                {
                    new Dictionary<string, object> { { "id", "d1" }, { "name", "Phone" }, { "lastSeenAt", 1767000000000L } }
                }
            }
        };
        var normSnap = DesktopWorkbenchForm.NormalizeSnapshotForUi(rawSnap);
        var gw = (Dictionary<string, object>)normSnap["gateway"];
        Require((int)gw["connections"] == 3, "gateway.connections normalized to integer");
        var devs = (object[])normSnap["devices"];
        var dev0 = (Dictionary<string, object>)devs[0];
        Require(dev0["lastSeenAt"] is string && ((string)dev0["lastSeenAt"]).Contains("T"), "device lastSeenAt normalized to ISO string");

        var saveNorm = DesktopWorkbenchForm.NormalizeSaveBindingRequest(new Dictionary<string, object>
        {
            { "app", "claudeCli" }, { "runtime", "wsl" }, { "wslExecutable", "/home/u/.local/bin/claude" }
        });
        Require((string)saveNorm["executablePath"] == "/home/u/.local/bin/claude", "wslExecutable mapped to executablePath");

        // 5b. 307-task (~310 KB) snapshot projection stays < 4 KB and feeds real bridgeConnected/sessionsReadable into DesktopBindingService
        var bigTasks = new List<object>();
        for (int i = 0; i < 307; i++)
        {
            bigTasks.Add(new Dictionary<string, object>
            {
                { "identityKey", "codex||thread-" + i },
                { "agent", "codex" },
                { "id", "thread-" + i },
                { "title", "Synthetic Thread Title #" + i + " " + new string('X', 220) },
                { "project", "AgentRelay" },
                { "summary", "Task body summary payload " + new string('Y', 650) },
                { "state", "unknown" },
                { "stateLabel", "未知" },
                { "group", "idle" },
                { "hasExplicitCompletion", false }
            });
        }
        var bigSnapshot = new Dictionary<string, object>
        {
            { "ok", true },
            { "providers", new object[]
                {
                    new Dictionary<string, object> { { "agent", "codex" }, { "status", "ready" }, { "statusLabel", "已连接" }, { "totalLoaded", 307 }, { "runningCount", 1 }, { "backgroundCount", 0 }, { "needsMeCount", 0 }, { "partial", false }, { "capabilities", new Dictionary<string, object> { { "list", true } } } },
                    new Dictionary<string, object> { { "agent", "antigravity" }, { "status", "ready" }, { "statusLabel", "已连接" }, { "totalLoaded", 5 }, { "runningCount", 0 }, { "backgroundCount", 1 }, { "needsMeCount", 0 }, { "partial", false }, { "capabilities", new Dictionary<string, object> { { "list", true } } } },
                    new Dictionary<string, object> { { "agent", "claude" }, { "status", "ready" }, { "statusLabel", "已就绪" }, { "runtimeLabel", "WSL" }, { "totalLoaded", 4 }, { "runningCount", 0 }, { "backgroundCount", 0 }, { "needsMeCount", 0 }, { "partial", false }, { "capabilities", new Dictionary<string, object> { { "list", true } } } }
                }
            },
            { "tasks", bigTasks.ToArray() }
        };
        string rawBigJson = new System.Web.Script.Serialization.JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 }.Serialize(bigSnapshot);
        Require(System.Text.Encoding.UTF8.GetByteCount(rawBigJson) > 262144, "synthetic 307-task snapshot exceeds 256 KB (" + System.Text.Encoding.UTF8.GetByteCount(rawBigJson) + ")");
        string compactJson = DesktopWorkbenchForm.BuildCompactProviderStatusJson(bigSnapshot);
        int compactBytes = System.Text.Encoding.UTF8.GetByteCount(compactJson);
        Require(compactBytes > 100 && compactBytes < 4096, "compact providers JSON must stay < 4 KB (got " + compactBytes + ")");
        Require(!compactJson.Contains("Task body summary payload"), "compact providers JSON must exclude task bodies");

        string fakeRoot = System.IO.Path.Combine(AppDomain.CurrentDomain.BaseDirectory, "compact-scan-probe");
        System.IO.Directory.CreateDirectory(fakeRoot);
        string fakeCodex = System.IO.Path.Combine(fakeRoot, "ChatGPT.exe");
        string fakeAg = System.IO.Path.Combine(fakeRoot, "Antigravity.exe");
        string fakeClaude = System.IO.Path.Combine(fakeRoot, "Claude.exe");
        System.IO.File.WriteAllText(fakeCodex, "stub");
        System.IO.File.WriteAllText(fakeAg, "stub");
        System.IO.File.WriteAllText(fakeClaude, "stub");
        var testEnv = new DesktopBindingEnvironment
        {
            SkipDefaultDiscovery = true,
            CheckReparsePoint = p => false,
            DiscoverStandardPaths = app =>
            {
                if (app == "codex") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = fakeCodex, Source = "test" } };
                if (app == "antigravity") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = fakeAg, Source = "test" } };
                if (app == "claudeDesktop") return new List<DiscoveredPathEntry> { new DiscoveredPathEntry { Path = fakeClaude, Source = "test" } };
                return new List<DiscoveredPathEntry>();
            },
            VerifyAuthenticode = p =>
            {
                if (p.EndsWith("ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                    return new SignatureCheckResult { Trusted = true, HasCodeSigningEku = true, SimpleName = "OpenAI OpCo, LLC", Subject = "CN=\"OpenAI OpCo, LLC\", O=\"OpenAI OpCo, LLC\"" };
                if (p.EndsWith("Antigravity.exe", StringComparison.OrdinalIgnoreCase))
                    return new SignatureCheckResult { Trusted = true, HasCodeSigningEku = true, SimpleName = "Google LLC", Subject = "CN=Google LLC, O=Google LLC" };
                return new SignatureCheckResult { Trusted = true, HasCodeSigningEku = true, SimpleName = "Anthropic, PBC", Subject = "CN=\"Anthropic, PBC\", O=\"Anthropic, PBC\"" };
            },
            ReadFileVersion = p =>
            {
                if (p.EndsWith("ChatGPT.exe", StringComparison.OrdinalIgnoreCase))
                    return new FileVersionSnapshot { ProductName = "Codex", OriginalFilename = "chrome.exe", ProductVersion = "1.0" };
                if (p.EndsWith("Antigravity.exe", StringComparison.OrdinalIgnoreCase))
                    return new FileVersionSnapshot { ProductName = "Antigravity", ProductVersion = "2.0" };
                return new FileVersionSnapshot { ProductName = "Claude", ProductVersion = "1.0" };
            }
        };
        var bindSvc = new DesktopBindingService(testEnv);
        var scanOnline = bindSvc.ScanAll(fakeRoot, compactJson);
        var onlineApps = (Dictionary<string, object>)scanOnline["apps"];
        foreach (var k in new[] { "codex", "antigravity", "claude" })
        {
            var rec = (Dictionary<string, object>)onlineApps[k];
            Require((bool)rec["bridgeConnected"] && (bool)rec["sessionsReadable"], "307-task compact JSON sets bridgeConnected & sessionsReadable true for " + k);
        }
        var scanOffline = bindSvc.ScanAll(fakeRoot, DesktopWorkbenchForm.BuildCompactProviderStatusJson(null));
        var offlineApps = (Dictionary<string, object>)scanOffline["apps"];
        foreach (var k in new[] { "codex", "antigravity", "claude" })
        {
            var rec = (Dictionary<string, object>)offlineApps[k];
            Require(!(bool)rec["bridgeConnected"] && !(bool)rec["sessionsReadable"], "offline cleared providers JSON resets bridgeConnected & sessionsReadable false for " + k);
        }
        System.IO.Directory.Delete(fakeRoot, true);

        // 6. Single-instance wake event roundtrip
        string wakeName = TrayManager.WorkbenchWakeEventName("S-1-5-21-TEST-" + Guid.NewGuid().ToString("N"));
        Require(wakeName.StartsWith(@"Local\AgentRelay.WorkbenchWake."), "per-user Local wake event name");
        using (var ev = new EventWaitHandle(false, EventResetMode.AutoReset, wakeName))
        {
            Require(TrayManager.SignalWorkbenchWake(wakeName), "signal wake event succeeds");
            Require(ev.WaitOne(1000), "wake event received by holder");
        }

        // 7. Non-preview UserClosing hides window instead of disposing it + MaximumSize unconstrained + Normal startup
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        CheckNetworkTransport();
        var formOpts = new DesktopWorkbenchOptions
        {
            IsPreviewMode = false,
            SmokeHidden = true,
            DataDirectory = AppDomain.CurrentDomain.BaseDirectory,
            ClientDirectory = AppDomain.CurrentDomain.BaseDirectory,
            GatewayPort = 0
        };
        // No listening port. The local page reports just the observed landing
        // page / push events in its document title. No actual tray instance.
        var pageDir = Directory.CreateDirectory(Path.Combine(formOpts.ClientDirectory,"desktop-ui"));
        File.WriteAllText(Path.Combine(pageDir.FullName,"index.html"),@"<!doctype html><title>loading</title><script>
          let count = 0;
          chrome.webview.addEventListener('message',e=>{
            const m=e.data;
            if(m.id==='init') document.title=m.data.defaultGateway ? 'gateway' : m.data.openDevices ? 'devices' : 'bad-start';
            if(m.event==='open_devices' || m.event==='open_gateway') document.title=m.event + (++count);
            if(m.event==='host_status' && m.data.gatewayOwned) document.title='owned';
          });
          chrome.webview.postMessage({id:'init',action:'host.info',payload:{}});
        </script>");
        using (var form = new DesktopWorkbenchForm(formOpts, null))
        {
            Require(form.MaximumSize == Size.Empty, "MaximumSize must remain unconstrained (Size.Empty) for 2K/QHD resize & maximize");
            Require(form.WindowState == FormWindowState.Normal, "WindowState must start Normal (never forced fullscreen/maximized)");
            form.Show();
            RequireWindowEvent(form,"gateway");
            Require(!form.TakeHostInfo().ContainsKey("defaultGateway"),"gateway landing flag consumed once");
            form.NotifyTrayGatewayStatus(false, true, null, "test");
            RequireWindowEvent(form,"owned");
            Require((bool)form.TakeHostInfo()["gatewayOwned"], "host exposes managed process");
            form.ApplyChrome(true);
            RequireChrome(form, true);
            form.ApplyChrome(false);
            RequireChrome(form, false);
            form.RequestTrayPage(false); // merely focusing an open window must not reset navigation
            form.RequestTrayPage(true);
            RequireWindowEvent(form,"open_devices1");
            form.Close();
            Application.DoEvents();
            Require(!form.IsDisposed && !form.Visible, "UserClosing hides workbench form without disposing");
            form.RequestTrayPage(false);
            form.Show();
            RequireWindowEvent(form,"open_gateway2");
            form.Close();
            form.RequestTrayPage(true);
            form.Show();
            RequireWindowEvent(form,"open_devices3");
            form.ForceCloseFromHost();
            Application.DoEvents();
            Require(form.IsDisposed, "ForceCloseFromHost closes and disposes workbench form cleanly");
        }
        using (var form = new DesktopWorkbenchForm(formOpts, null))
        {
            form.RequestTrayPage(true);
            form.Show();
            RequireWindowEvent(form,"devices");
            Require(!form.TakeHostInfo().ContainsKey("openDevices"), "cold devices request consumed once");
            form.ForceCloseFromHost();
        }

        // 8. 2560x1440 (100%/125%/150% DPI) + 1280x800 + 1024x680 DPI-aware window geometry & cross-DPI transition probes
        var displayProfiles = new[]
        {
            new { Name = "1024x680@96",  Area = new Rectangle(0, 0, 1024, 640),  Dpi = 96  },
            new { Name = "1280x800@96",  Area = new Rectangle(0, 0, 1280, 760),  Dpi = 96  },
            new { Name = "2560x1440@96", Area = new Rectangle(0, 0, 2560, 1400), Dpi = 96  },
            new { Name = "2560x1440@120",Area = new Rectangle(0, 0, 2560, 1390), Dpi = 120 },
            new { Name = "2560x1440@144",Area = new Rectangle(0, 0, 2560, 1380), Dpi = 144 },
            new { Name = "Secondary2K@120", Area = new Rectangle(2560, 0, 2560, 1390), Dpi = 120 }
        };
        foreach (var prof in displayProfiles)
        {
            Size minSz = DesktopWorkbenchForm.ComputeMinimumWindowSize(prof.Area, prof.Dpi);
            Rectangle defRect = DesktopWorkbenchForm.ComputeDefaultWindowBounds(prof.Area, prof.Dpi);
            Require(prof.Area.Contains(defRect), prof.Name + " default bounds must fit strictly inside WorkingArea (no taskbar overlap)");
            Require(defRect.Width < prof.Area.Width && defRect.Height < prof.Area.Height, prof.Name + " must NOT start fullscreen/edge-to-edge");
            Require(minSz.Width <= defRect.Width && minSz.Height <= defRect.Height, prof.Name + " minSize <= default size");
            Require(minSz.Width <= prof.Area.Width && minSz.Height <= prof.Area.Height, prof.Name + " minSize <= WorkingArea");
        }
        // Assert exact comfortable QHD logical/physical proportions
        var qhd100 = DesktopWorkbenchForm.ComputeDefaultWindowBounds(new Rectangle(0, 0, 2560, 1400), 96);
        Require(qhd100.Width >= 1600 && qhd100.Width <= 1760 && qhd100.Height >= 960 && qhd100.Height <= 1080, "2560x1440@100% comfortable ~1680x1020 (got " + qhd100.Width + "x" + qhd100.Height + ")");
        var qhd125 = DesktopWorkbenchForm.ComputeDefaultWindowBounds(new Rectangle(0, 0, 2560, 1390), 120);
        double qhd125LogW = qhd125.Width / 1.25;
        double qhd125LogH = qhd125.Height / 1.25;
        Require(qhd125LogW >= 1480 && qhd125LogW <= 1640 && qhd125LogH >= 880 && qhd125LogH <= 1000, "2560x1440@125% comfortable ~1560x940 logical (got " + qhd125LogW + "x" + qhd125LogH + ")");
        var qhd150 = DesktopWorkbenchForm.ComputeDefaultWindowBounds(new Rectangle(0, 0, 2560, 1380), 144);
        double qhd150LogW = qhd150.Width / 1.5;
        double qhd150LogH = qhd150.Height / 1.5;
        Require(qhd150LogW >= 1340 && qhd150LogW <= 1500 && qhd150LogH >= 800 && qhd150LogH <= 900, "2560x1440@150% comfortable ~1400x840 logical (got " + qhd150LogW + "x" + qhd150LogH + ")");

        // Cross-DPI transition chain: 96 -> 120 -> 144 -> 96
        var step96 = qhd100;
        var area120 = new Rectangle(0, 0, 2560, 1390);
        var step120 = DesktopWorkbenchForm.AdaptBoundsForDpiChange(step96, area120, 96, 120);
        var min120 = DesktopWorkbenchForm.ComputeMinimumWindowSize(area120, 120);
        Require(area120.Contains(step120) && step120.Width >= min120.Width && step120.Height >= min120.Height, "cross-DPI 96->120 valid");

        var area144 = new Rectangle(0, 0, 2560, 1380);
        var step144 = DesktopWorkbenchForm.AdaptBoundsForDpiChange(step120, area144, 120, 144);
        var min144 = DesktopWorkbenchForm.ComputeMinimumWindowSize(area144, 144);
        Require(area144.Contains(step144) && step144.Width >= min144.Width && step144.Height >= min144.Height, "cross-DPI 120->144 valid");

        var area96Small = new Rectangle(0, 0, 1280, 760);
        var step96Back = DesktopWorkbenchForm.AdaptBoundsForDpiChange(step144, area96Small, 144, 96);
        var min96Small = DesktopWorkbenchForm.ComputeMinimumWindowSize(area96Small, 96);
        Require(area96Small.Contains(step96Back) && step96Back.Width >= min96Small.Width && step96Back.Height >= min96Small.Height, "cross-DPI 144->96 (small screen) valid");

        // 8b. 64-hex Claude desktopBinding passes workbench.send validation cleanly
        string hex64Binding = new string('a', 64);
        Require(DesktopWorkbenchForm.TryValidateSendPayload(new Dictionary<string, object>
        {
            { "agent", "claude" },
            { "id", "cl-direct-1" },
            { "opId", validOp },
            { "text", "desktop direct send" },
            { "desktopBinding", hex64Binding }
        }, out cleanSend, out sendCode, out sendErr) && (string)cleanSend["desktopBinding"] == hex64Binding, "workbench.send accepts and preserves 64-hex desktopBinding");

        Console.WriteLine("PASS: Host unit probes (security lockdown, adapters, DPI 2K geometry, wake handle, close-hides-window).");
        return 0;
    }
}
'@, $utf8NoBom)

    $unitExe = Join-Path $unitDir 'HostUnitProbe.exe'
    $sources = @(
        'windows\DeskDuoTray.cs',
        'windows\DesktopBindings.cs',
        'windows\DesktopWorkbenchForm.cs',
        'windows\BridgeEventStorage.cs',
        'windows\CodexRecoveryTray.cs',
        'windows\ClaudeConfig.cs',
        'windows\ClaudeTray.cs',
        'tools\antigravity\AntigravityTray.cs',
        'tools\antigravity\AutoUpdateTray.cs'
    ) | ForEach-Object { Join-Path $repo $_ }
    $refs = @(
        "/reference:$(Join-Path $net 'System.Windows.Forms.dll')"
        "/reference:$(Join-Path $net 'System.Drawing.dll')"
        "/reference:$(Join-Path $net 'System.Web.Extensions.dll')"
        "/reference:$($webview2.CoreDll)"
        "/reference:$($webview2.WinFormsDll)"
    )
    & $compiler '/nologo' '/codepage:65001' '/target:exe' '/platform:x64' '/main:HostUnitProbe' "/out:$unitExe" @refs @sources $unitCs
    if ($LASTEXITCODE -ne 0) { throw 'HostUnitProbe compilation failed.' }
    & $unitExe
    if ($LASTEXITCODE -ne 0) { throw 'HostUnitProbe execution failed.' }
    Write-Output 'PASS [2/5]: C# host security lockdown, schema adapters, wake event, and close-hides-window.'

    # -------------------------------------------------------------------------
    # 3. Real DeskDuo.exe isolated stage build & --check validation
    # -------------------------------------------------------------------------
    $stage = Join-Path $runRoot 'stage'
    $stageRuntime = Join-Path $stage 'runtime'
    $stageGwServer = Join-Path $stage 'gateway\dist-server\server'
    $stageGwClient = Join-Path $stage 'gateway\dist\client'
    [void][IO.Directory]::CreateDirectory($stageRuntime)
    [void][IO.Directory]::CreateDirectory($stageGwServer)
    [void][IO.Directory]::CreateDirectory($stageGwClient)

    Copy-Item -LiteralPath $nodeExe -Destination (Join-Path $stageRuntime 'node.exe')
    Copy-Item -LiteralPath (Join-Path $repo 'windows\managed-gateway.mjs') -Destination (Join-Path $stage 'managed-gateway.mjs')
    Copy-Item -LiteralPath $webview2.CoreDll -Destination (Join-Path $stage 'Microsoft.Web.WebView2.Core.dll')
    Copy-Item -LiteralPath $webview2.WinFormsDll -Destination (Join-Path $stage 'Microsoft.Web.WebView2.WinForms.dll')
    Copy-Item -LiteralPath $webview2.LoaderDll -Destination (Join-Path $stage 'WebView2Loader.dll')
    Copy-Item -LiteralPath $webview2.LicenseFile -Destination (Join-Path $stage 'WebView2-LICENSE.txt')
    Copy-Item -LiteralPath $webview2.NoticeFile -Destination (Join-Path $stage 'WebView2-NOTICE.txt')
    [IO.File]::WriteAllText((Join-Path $stageGwServer 'index.js'), "// staged placeholder for --check`n", $utf8NoBom)

    $realClientDir = Join-Path $repo 'gateway\dist\client'
    $usingRealClient = Test-Path -LiteralPath (Join-Path $realClientDir 'workbench.html') -PathType Leaf
    if ($usingRealClient) {
        Remove-Item -LiteralPath $stageGwClient -Recurse -Force
        Copy-Item -LiteralPath $realClientDir -Destination (Join-Path $stage 'gateway\dist') -Recurse -Force
    } else {
        # Minimal self-contained workbench page exercising the real WebView2 postMessage bridge
        [IO.File]::WriteAllText((Join-Path $stageGwClient 'workbench.html'), @'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><title>AgentRelay Workbench Smoke</title></head>
<body><main id="app">Loading...</main><script>
(function(){
  if (!window.chrome || !window.chrome.webview) return;
  window.chrome.webview.postMessage({ id: 'smoke-1', action: 'host.info', payload: {} });
  window.chrome.webview.postMessage({ id: 'smoke-2', action: 'workbench.snapshot', payload: { fresh: false } });
  window.chrome.webview.postMessage({ id: 'smoke-3', action: 'apps.scan', payload: { force: false } });
  window.chrome.webview.postMessage({ id: 'smoke-4', action: 'forbidden.probe', payload: {} });
})();
</script></body></html>
'@, $utf8NoBom)
    }

    $verCs = Join-Path $runRoot 'SmokeVersion.cs'
    [IO.File]::WriteAllText($verCs, @'
using System.Reflection;
[assembly: AssemblyTitle("AgentRelay")]
[assembly: AssemblyProduct("AgentRelay")]
[assembly: AssemblyVersion("0.7.8.0")]
[assembly: AssemblyFileVersion("0.7.8.0")]
[assembly: AssemblyInformationalVersion("0.7.8")]
'@, $utf8NoBom)

    $deskDuoExe = Join-Path $stage 'DeskDuo.exe'
    & $compiler '/nologo' '/codepage:65001' '/target:winexe' '/platform:x64' "/out:$deskDuoExe" "/win32icon:$brandIcon" @refs @sources $verCs
    if ($LASTEXITCODE -ne 0) { throw 'Real DeskDuo.exe compilation failed.' }

    $checkPass = Start-Process -FilePath $deskDuoExe -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru
    Assert-True ($checkPass.ExitCode -eq 0) "DeskDuo.exe --check must exit 0 on complete stage (got $($checkPass.ExitCode))"

    # Verify --check rejects missing WebView2Loader.dll
    $stagedLoader = Join-Path $stage 'WebView2Loader.dll'
    Move-Item -LiteralPath $stagedLoader -Destination ($stagedLoader + '.bak')
    $checkMissingLoader = Start-Process -FilePath $deskDuoExe -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru
    Move-Item -LiteralPath ($stagedLoader + '.bak') -Destination $stagedLoader
    Assert-True ($checkMissingLoader.ExitCode -ne 0) 'DeskDuo.exe --check must fail when WebView2Loader.dll is missing'

    # Verify --check accepts desktop-ui/index.html alone, workbench.html alone, and rejects when both are missing
    $stagedHtml = Join-Path $stageGwClient 'workbench.html'
    $stagedFlutterDir = Join-Path $stageGwClient 'desktop-ui'
    $stagedFlutterIndex = Join-Path $stagedFlutterDir 'index.html'
    $hadRealFlutter = Test-Path -LiteralPath $stagedFlutterIndex -PathType Leaf
    if ($hadRealFlutter) { Move-Item -LiteralPath $stagedFlutterIndex -Destination ($stagedFlutterIndex + '.bak') }
    Move-Item -LiteralPath $stagedHtml -Destination ($stagedHtml + '.bak')
    $checkMissingBoth = Start-Process -FilePath $deskDuoExe -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru
    Assert-True ($checkMissingBoth.ExitCode -ne 0) 'DeskDuo.exe --check must fail when both desktop-ui/index.html and workbench.html are missing'

    # Create temporary desktop-ui/index.html without workbench.html -> --check must pass
    [void][IO.Directory]::CreateDirectory($stagedFlutterDir)
    [IO.File]::WriteAllText($stagedFlutterIndex, '<!doctype html><html><body>flutter-check</body></html>', $utf8NoBom)
    $checkFlutterOnly = Start-Process -FilePath $deskDuoExe -ArgumentList '--check' -WindowStyle Hidden -Wait -PassThru
    Assert-True ($checkFlutterOnly.ExitCode -eq 0) 'DeskDuo.exe --check must pass when desktop-ui/index.html exists'
    Remove-Item -LiteralPath $stagedFlutterIndex -Force
    if ($hadRealFlutter) {
        Move-Item -LiteralPath ($stagedFlutterIndex + '.bak') -Destination $stagedFlutterIndex
    } else {
        Remove-Item -LiteralPath $stagedFlutterDir -Recurse -Force
    }
    Move-Item -LiteralPath ($stagedHtml + '.bak') -Destination $stagedHtml

    Write-Output "PASS [3/5]: Real DeskDuo.exe compiled and --check validated (usingRealClient=$usingRealClient)."

    # -------------------------------------------------------------------------
    # 4. Isolated --workbench-preview with synthetic mock fixture + live dir check
    # -------------------------------------------------------------------------
    # Must refuse --workbench-preview without --data-dir
    $missingDataDirRun = Start-Process -FilePath $deskDuoExe -ArgumentList '--workbench-preview' -WindowStyle Hidden -Wait -PassThru
    Assert-True ($missingDataDirRun.ExitCode -ne 0) '--workbench-preview without --data-dir must fail cleanly'

    $liveGatewayData = Join-Path $env:LOCALAPPDATA 'DeskDuo\GatewayData'
    $liveBefore = Snapshot-DirectoryState $liveGatewayData

    $previewData = Join-Path $runRoot 'preview-data'
    $mockFile = Join-Path $runRoot 'preview-mock.json'
    [IO.File]::WriteAllText($mockFile, @'
{
  "snapshot": {
    "ok": true,
    "generatedAt": "2026-12-29T12:00:00.000Z",
    "gateway": {
      "version": "0.7.8",
      "startedAt": "2026-12-29T11:30:00.000Z",
      "hostname": "preview-host",
      "port": 0,
      "phoneLanReady": false,
      "lanUrls": [],
      "tailscaleUrls": [],
      "connections": { "total": 0, "mobile": 0, "web": 0, "foreground": 0, "providerRpc": false },
      "passwordConfigured": false
    },
    "providers": [
      { "agent": "codex", "label": "Codex", "status": "ready", "statusLabel": "已连接", "runningCount": 1, "backgroundCount": 0, "needsMeCount": 1, "completedCount": 0, "failedCount": 0, "totalLoaded": 1, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } },
      { "agent": "antigravity", "label": "Antigravity", "status": "ready", "statusLabel": "已连接", "runningCount": 1, "backgroundCount": 1, "needsMeCount": 0, "completedCount": 0, "failedCount": 0, "totalLoaded": 1, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } },
      { "agent": "claude", "label": "Claude", "status": "ready", "statusLabel": "已就绪", "runtimeLabel": "WSL", "runningCount": 0, "backgroundCount": 0, "needsMeCount": 0, "completedCount": 1, "failedCount": 0, "totalLoaded": 1, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } }
    ],
    "tasks": [
      {
        "identityKey": "codex||cx-preview-1",
        "agent": "codex",
        "id": "cx-preview-1",
        "title": "预览任务 <script>window.__xss=1</script> 审批校验",
        "project": "AgentRelay",
        "state": "waiting_approval",
        "stateLabel": "待审批",
        "group": "needs_me",
        "waitReason": "等待命令执行审批",
        "pendingApprovals": 1,
        "summary": "正在等待用户在 Codex 中确认执行命令。",
        "latestStep": "command/exec approval",
        "updatedAt": "2026-12-29T11:59:30.000Z",
        "hasExplicitCompletion": false,
        "openHint": { "app": "codex", "label": "在 Codex 中查看", "actionNote": "请前往 Codex 桌面端处理审批。" }
      },
      {
        "identityKey": "antigravity||ag-preview-1",
        "agent": "antigravity",
        "id": "ag-preview-1",
        "title": "后台子任务汇总",
        "project": "AgentRelay",
        "state": "background_running",
        "stateLabel": "后台运行",
        "group": "running",
        "summary": "前台回复已结束，后台检索仍在运行。",
        "updatedAt": "2026-12-29T11:58:00.000Z",
        "backgroundRunning": true,
        "backgroundState": "active",
        "hasExplicitCompletion": false,
        "openHint": { "app": "antigravity", "label": "在 Antigravity 中查看", "actionNote": "后台任务进行中。" }
      },
      {
        "identityKey": "claude|wsl:Ubuntu|cl-preview-1",
        "agent": "claude",
        "id": "cl-preview-1",
        "scope": "wsl:Ubuntu",
        "runtimeLabel": "WSL · Ubuntu",
        "title": "回归测试报告生成",
        "project": "demo-wsl",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "全部回归断言已完成。",
        "updatedAt": "2026-12-29T11:50:00.000Z",
        "hasExplicitCompletion": true,
        "openHint": { "app": "claude", "label": "在 Claude 中查看", "actionNote": "已完成。" }
      }
    ],
    "counts": { "needsMe": 1, "running": 1, "completed": 1, "total": 3 },
    "partial": false,
    "warnings": [],
    "devices": [],
    "optionalCapabilities": { "dshAvailable": false, "dshLabel": "未检测到 DSH（可选）", "usageAvailable": true, "butlerAvailable": true }
  }
}
'@, $utf8NoBom)

    $previewProc = Start-Process -FilePath $deskDuoExe -ArgumentList @(
        '--workbench-preview',
        '--smoke-hidden',
        '--legacy-ui',
        '--data-dir', ('"' + $previewData + '"'),
        '--mock-file', ('"' + $mockFile + '"'),
        '--exit-after-ms', '3500'
    ) -PassThru -Wait
    Assert-True ($previewProc.ExitCode -eq 0) "Real --workbench-preview --legacy-ui must exit 0 (got $($previewProc.ExitCode))"

    $diagPath = Join-Path $previewData 'preview-diagnostics.json'
    Assert-True (Test-Path -LiteralPath $diagPath -PathType Leaf) 'Preview diagnostics JSON was written inside isolated --data-dir'
    $diag = Get-Content -LiteralPath $diagPath -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($diag.previewMode -eq $true) 'Preview diagnostics confirms previewMode=true'
    Assert-True ($diag.useLegacyUi -eq $true -and $diag.uiEngine -eq 'react-fallback' -and $diag.startUrl -eq 'https://agentrelay.local/workbench.html') "Preview --legacy-ui navigated to workbench.html with uiEngine=react-fallback (got $($diag.uiEngine) / $($diag.startUrl))"
    Assert-True ($diag.navigationCompleted -eq $true -and $diag.navigationSuccess -eq $true) 'WebView2 navigated cleanly to https://agentrelay.local/workbench.html'
    Assert-True ($diag.fallbackShown -eq $false) 'WebView2 rendered without fallback error'
    Assert-True (Test-Path -LiteralPath (Join-Path $previewData 'webview2-userdata') -PathType Container) 'WebView2 user data folder isolated inside --data-dir'
    $observed = @($diag.actionsObserved)
    Assert-True ($observed -contains 'host.info') "WebView2 bridge observed host.info (observed: $($observed -join ','))"
    Assert-True ($observed -contains 'workbench.snapshot') "WebView2 bridge observed workbench.snapshot (observed: $($observed -join ','))"
    Assert-True ($observed -contains 'apps.scan') "WebView2 bridge observed apps.scan (observed: $($observed -join ','))"
    Assert-True ($observed -notcontains 'forbidden.probe') 'Forbidden action was rejected before dispatch'

    $liveAfter = Snapshot-DirectoryState $liveGatewayData
    Assert-NoDirectoryChanges $liveBefore $liveAfter $liveGatewayData

    # 4b. Verify primary Flutter desktop-ui/index.html route loads local .wasm/.js/.json/.ttf/.otf/.png/.svg offline AND blocks external CDN
    $flutterClientDir = Join-Path $runRoot 'flutter-client-probe'
    $flutterUiDir = Join-Path $flutterClientDir 'desktop-ui'
    [void][IO.Directory]::CreateDirectory($flutterUiDir)
    [IO.File]::WriteAllText((Join-Path $flutterClientDir 'workbench.html'), '<!doctype html><html><body>legacy</body></html>', $utf8NoBom)
    [IO.File]::WriteAllBytes((Join-Path $flutterUiDir 'sample.wasm'), [byte[]]@(0x00,0x61,0x73,0x6D,0x01,0x00,0x00,0x00))
    [IO.File]::WriteAllText((Join-Path $flutterUiDir 'sample.js'), 'window.__assetOk = true;', $utf8NoBom)
    [IO.File]::WriteAllText((Join-Path $flutterUiDir 'sample.json'), '{"ok":true}', $utf8NoBom)
    [IO.File]::WriteAllBytes((Join-Path $flutterUiDir 'sample.ttf'), [byte[]]@(0x00,0x01,0x00,0x00))
    [IO.File]::WriteAllBytes((Join-Path $flutterUiDir 'sample.otf'), [byte[]]@(0x4F,0x54,0x54,0x4F))
    [IO.File]::WriteAllBytes((Join-Path $flutterUiDir 'sample.png'), [byte[]]@(0x89,0x50,0x4E,0x47,0x0D,0x0A,0x1A,0x0A))
    [IO.File]::WriteAllText((Join-Path $flutterUiDir 'sample.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>', $utf8NoBom)
    [IO.File]::WriteAllText((Join-Path $flutterUiDir 'index.html'), @'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><base href="/desktop-ui/"><title>Desktop UI Primary Probe</title></head>
<body><main>Desktop UI</main><script>
(async function(){
  if (!window.chrome || !window.chrome.webview) return;
  window.chrome.webview.postMessage({ id: 'fl-1', action: 'host.info', payload: {} });
  const localFiles = ['sample.wasm','sample.js','sample.json','sample.ttf','sample.otf','sample.png','sample.svg'];
  let allLocalOk = true;
  for (const name of localFiles) {
    const r = await fetch('/desktop-ui/' + name);
    if (!r.ok) allLocalOk = false;
  }
  let cdnBlocked = false;
  try {
    const ext = await fetch('https://fonts.gstatic.com/probe.woff2');
    if (ext.status === 403 || !ext.ok) cdnBlocked = true;
  } catch (e) {
    cdnBlocked = true;
  }
  if (allLocalOk && cdnBlocked) {
    window.chrome.webview.postMessage({ id: 'fl-2', action: 'workbench.snapshot', payload: { fresh: false } });
  }
})();
</script></body></html>
'@, $utf8NoBom)
    $flutterData = Join-Path $runRoot 'preview-flutter-data'
    $flutterProc = Start-Process -FilePath $deskDuoExe -ArgumentList @(
        '--workbench-preview',
        '--smoke-hidden',
        '--data-dir', ('"' + $flutterData + '"'),
        '--client-dir', ('"' + $flutterClientDir + '"'),
        '--mock-file', ('"' + $mockFile + '"'),
        '--exit-after-ms', '3000'
    ) -PassThru -Wait
    Assert-True ($flutterProc.ExitCode -eq 0) "Primary desktop-ui --workbench-preview must exit 0 (got $($flutterProc.ExitCode))"
    $flutterDiag = Get-Content -LiteralPath (Join-Path $flutterData 'preview-diagnostics.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    Assert-True ($flutterDiag.useLegacyUi -eq $false -and $flutterDiag.uiEngine -eq 'flutter-dsh' -and $flutterDiag.startUrl -eq 'https://agentrelay.local/desktop-ui/index.html') "Primary route must load desktop-ui/index.html with uiEngine=flutter-dsh (got $($flutterDiag.uiEngine) / $($flutterDiag.startUrl))"
    Assert-True ($flutterDiag.navigationCompleted -eq $true -and $flutterDiag.navigationSuccess -eq $true -and $flutterDiag.fallbackShown -eq $false) 'Primary desktop-ui route navigated cleanly in WebView2'
    Assert-True ($flutterDiag.blockedExternalRequests -ge 1) "WebView2 must block external CDN fetch (blockedExternalRequests=$($flutterDiag.blockedExternalRequests))"
    Assert-True (@($flutterDiag.actionsObserved) -contains 'host.info' -and @($flutterDiag.actionsObserved) -contains 'workbench.snapshot') 'Primary desktop-ui route loaded all 7 offline asset types (.wasm/.js/.json/.ttf/.otf/.png/.svg), blocked external CDN, and bridged host.info + workbench.snapshot'

    $liveAfterFlutter = Snapshot-DirectoryState $liveGatewayData
    Assert-NoDirectoryChanges $liveBefore $liveAfterFlutter $liveGatewayData

    # 4c. When the real built Flutter Web bundle exists under gateway/dist/client/desktop-ui, verify it silently in real WebView2
    $realFlutterBundle = Join-Path $stageGwClient 'desktop-ui\index.html'
    if (Test-Path -LiteralPath $realFlutterBundle -PathType Leaf) {
        $realFlutterData = Join-Path $runRoot 'preview-real-flutter-data'
        $realFlutterProc = Start-Process -FilePath $deskDuoExe -ArgumentList @(
            '--workbench-preview',
            '--smoke-hidden',
            '--data-dir', ('"' + $realFlutterData + '"'),
            '--mock-file', ('"' + $mockFile + '"'),
            '--exit-after-ms', '5000'
        ) -PassThru -Wait
        Assert-True ($realFlutterProc.ExitCode -eq 0) "Real Flutter desktop-ui --workbench-preview must exit 0 (got $($realFlutterProc.ExitCode))"
        $realFlutterDiag = Get-Content -LiteralPath (Join-Path $realFlutterData 'preview-diagnostics.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($realFlutterDiag.useLegacyUi -eq $false -and $realFlutterDiag.uiEngine -eq 'flutter-dsh' -and $realFlutterDiag.startUrl -eq 'https://agentrelay.local/desktop-ui/index.html') "Real Flutter bundle must report uiEngine=flutter-dsh (got $($realFlutterDiag.uiEngine) / $($realFlutterDiag.startUrl))"
        Assert-True ($realFlutterDiag.navigationCompleted -eq $true -and $realFlutterDiag.navigationSuccess -eq $true -and $realFlutterDiag.fallbackShown -eq $false) 'Real Flutter bundle loaded cleanly in WebView2 without fallback'
        Assert-True ($realFlutterDiag.blockedExternalRequests -eq 0) "Real Flutter bundle must make ZERO external CDN requests (blockedExternalRequests=$($realFlutterDiag.blockedExternalRequests))"
        $realObs = @($realFlutterDiag.actionsObserved)
        Assert-True ($realObs -contains 'host.info' -and $realObs -contains 'network.read') "Real Flutter bundle opened gateway dashboard (observed: $($realObs -join ','))"
        foreach ($action in @('workbench.snapshot','workbench.taskDetail','apps.scan')) {
            Assert-True ($realObs -notcontains $action) "No automatic task history or app scan at gateway startup ($action)"
        }
        $liveAfterRealFlutter = Snapshot-DirectoryState $liveGatewayData
        Assert-NoDirectoryChanges $liveBefore $liveAfterRealFlutter $liveGatewayData
        Write-Output "PASS [4/5]: Real built Flutter desktop-ui (uiEngine=flutter-dsh, 0 external CDN hits, bridged [$($realObs -join ', ')]) + synthetic offline CDN-block probe + --legacy-ui workbench.html ALL passed in real WebView2 ($($diag.browserVersion)), zero live profile changes."
    } else {
        Write-Output "PASS [4/5]: Isolated --workbench-preview verified BOTH primary desktop-ui/index.html AND --legacy-ui workbench.html in real WebView2 ($($diag.browserVersion)), bridged [$($observed -join ', ')], zero live profile changes."
    }

    # 4d. Round 3 isolated --mock-file preview: workbench.send / workbench.stop / opId dedup & full-fingerprint conflict / turn-bound stop / pending+unknown+failed scenarios + 0 gateway hits canary
    $r3CanaryReport = Join-Path $runRoot 'r3-canary-report.json'
    $r3CanaryScript = Join-Path $runRoot 'r3-canary-server.mjs'
    [IO.File]::WriteAllText($r3CanaryScript, @'
import http from 'node:http';
import fs from 'node:fs';
const reportPath = process.argv[2];
const stats = { hits: 0, paths: [] };
const server = http.createServer((req, res) => {
  stats.hits++;
  stats.paths.push(req.method + ' ' + req.url);
  fs.writeFileSync(reportPath, JSON.stringify(stats));
  res.writeHead(500, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, error: 'mock mode must never contact gateway' }));
});
server.listen(0, '127.0.0.1', () => {
  fs.writeFileSync(reportPath, JSON.stringify(stats));
  process.stdout.write(String(server.address().port) + '\n');
});
setTimeout(() => { fs.writeFileSync(reportPath, JSON.stringify(stats)); server.close(); process.exit(0); }, 12000);
'@, $utf8NoBom)

    $r3MockFile = Join-Path $runRoot 'r3-mock-actions.json'
    [IO.File]::WriteAllText($r3MockFile, @'
{
  "snapshot": {
    "ok": true,
    "generatedAt": "2026-12-29T12:00:00.000Z",
    "gateway": {
      "version": "0.7.8",
      "startedAt": "2026-12-29T11:30:00.000Z",
      "hostname": "r3-mock-host",
      "port": 0,
      "phoneLanReady": false,
      "lanUrls": [],
      "tailscaleUrls": [],
      "connections": { "total": 0, "mobile": 0, "web": 0, "foreground": 0, "providerRpc": false },
      "passwordConfigured": false
    },
    "providers": [
      { "agent": "codex", "label": "Codex", "status": "ready", "statusLabel": "已连接", "runningCount": 0, "backgroundCount": 0, "needsMeCount": 1, "completedCount": 0, "failedCount": 0, "totalLoaded": 2, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } },
      { "agent": "antigravity", "label": "Antigravity", "status": "ready", "statusLabel": "已连接", "runningCount": 0, "backgroundCount": 0, "needsMeCount": 0, "completedCount": 0, "failedCount": 0, "totalLoaded": 3, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } },
      { "agent": "claude", "label": "Claude", "status": "ready", "statusLabel": "已就绪", "runtimeLabel": "WSL", "runningCount": 2, "backgroundCount": 0, "needsMeCount": 0, "completedCount": 0, "failedCount": 0, "totalLoaded": 2, "partial": false, "lastSuccessAt": "2026-12-29T12:00:00.000Z", "capabilities": { "list": true } }
    ],
    "tasks": [
      {
        "identityKey": "codex||cx-idle-1",
        "agent": "codex",
        "id": "cx-idle-1",
        "title": "Codex 空闲可发送任务",
        "project": "AgentRelay",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "上一轮已完成。",
        "updatedAt": "2026-12-29T11:50:00.000Z",
        "hasExplicitCompletion": true,
        "progress": { "active": false, "mode": "done" },
        "composer": { "canSend": true, "sendMode": "idle", "canStop": false, "expectedTurnId": null },
        "openHint": { "app": "codex", "label": "在 Codex 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "codex||cx-wait-1",
        "agent": "codex",
        "id": "cx-wait-1",
        "title": "Codex 待审批不可发送任务",
        "project": "AgentRelay",
        "state": "waiting_approval",
        "stateLabel": "待审批",
        "group": "needs_me",
        "summary": "等待审批。",
        "updatedAt": "2026-12-29T11:55:00.000Z",
        "hasExplicitCompletion": false,
        "progress": { "active": true, "mode": "waiting", "currentStep": "等待审批" },
        "composer": { "canSend": false, "sendDisabledReason": "当前有待审批操作，请先在 Codex Desktop 处理。", "canStop": true, "stopMode": "interrupt", "expectedTurnId": "turn-wait-1" },
        "openHint": { "app": "codex", "label": "在 Codex 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "claude|wsl:Ubuntu|cl-run-1",
        "agent": "claude",
        "id": "cl-run-1",
        "scope": "wsl:Ubuntu",
        "runtimeLabel": "WSL · Ubuntu",
        "title": "Claude CLI 运行中任务",
        "project": "demo-wsl",
        "state": "running",
        "stateLabel": "运行中",
        "group": "running",
        "summary": "执行测试中。",
        "updatedAt": "2026-12-29T11:58:00.000Z",
        "hasExplicitCompletion": false,
        "progress": { "active": true, "mode": "indeterminate", "currentStep": "运行命令", "startedAt": "2026-12-29T11:57:00.000Z" },
        "composer": { "canSend": false, "sendDisabledReason": "Claude 运行中暂不支持插话。", "canStop": true, "stopMode": "stop", "runtimeKey": "wsl:Ubuntu", "cliTurn": "cli-turn-42" },
        "openHint": { "app": "claude", "label": "在 Claude 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "claude|desktop|cl-desk-1",
        "agent": "claude",
        "id": "cl-desk-1",
        "scope": "desktop",
        "runtimeLabel": "Desktop",
        "title": "Claude Desktop 运行中任务",
        "project": "demo-desk",
        "state": "running",
        "stateLabel": "运行中",
        "group": "running",
        "summary": "桌面轮次运行中。",
        "updatedAt": "2026-12-29T11:58:30.000Z",
        "hasExplicitCompletion": false,
        "progress": { "active": true, "mode": "indeterminate", "currentStep": "整理结论", "startedAt": "2026-12-29T11:57:30.000Z" },
        "composer": { "canSend": false, "canStop": true, "stopMode": "stop", "runtimeKey": "desktop", "desktopBinding": "bind-7", "desktopTurn": "dturn-9" },
        "openHint": { "app": "claude", "label": "在 Claude 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "antigravity||ag-unk-1",
        "agent": "antigravity",
        "id": "ag-unk-1",
        "title": "Antigravity Unknown Receipt 场景",
        "project": "AgentRelay",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "空闲。",
        "updatedAt": "2026-12-29T11:40:00.000Z",
        "hasExplicitCompletion": true,
        "composer": { "canSend": true, "sendMode": "idle", "canStop": false, "expectedRevision": "rev-10" },
        "mockSendOutcome": "unknown",
        "openHint": { "app": "antigravity", "label": "在 Antigravity 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "antigravity||ag-fail-1",
        "agent": "antigravity",
        "id": "ag-fail-1",
        "title": "Antigravity Failed Receipt 场景",
        "project": "AgentRelay",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "空闲。",
        "updatedAt": "2026-12-29T11:41:00.000Z",
        "hasExplicitCompletion": true,
        "composer": { "canSend": true, "sendMode": "idle", "canStop": false, "expectedRevision": "rev-20" },
        "mockSendOutcome": { "status": "failed", "code": "provider_rejected", "error": "模拟失败：草稿已保留" },
        "openHint": { "app": "antigravity", "label": "在 Antigravity 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "antigravity||ag-pend-1",
        "agent": "antigravity",
        "id": "ag-pend-1",
        "title": "Antigravity Pending Receipt 场景",
        "project": "AgentRelay",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "空闲。",
        "updatedAt": "2026-12-29T11:42:00.000Z",
        "hasExplicitCompletion": true,
        "composer": { "canSend": true, "sendMode": "idle", "canStop": false, "expectedRevision": "rev-30" },
        "mockSendOutcome": "pending",
        "openHint": { "app": "antigravity", "label": "在 Antigravity 中查看", "actionNote": "测试" }
      },
      {
        "identityKey": "codex||cx-no-composer",
        "agent": "codex",
        "id": "cx-no-composer",
        "title": "无 composer 元数据的只读任务",
        "project": "AgentRelay",
        "state": "completed",
        "stateLabel": "已完成",
        "group": "completed",
        "summary": "缺少 composer 字段时必须 fail-closed。",
        "updatedAt": "2026-12-29T11:43:00.000Z",
        "hasExplicitCompletion": true,
        "openHint": { "app": "codex", "label": "在 Codex 中查看", "actionNote": "测试" }
      }
    ],
    "counts": { "needsMe": 1, "running": 2, "completed": 5, "total": 8 },
    "partial": false,
    "warnings": [],
    "devices": [{"id":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","platform":"Android",
      "connected":true,"transport":"Tailscale","access":"full","path":"direct","privateField":"must-not-leak"}]
  }
}
'@, $utf8NoBom)

    $r3MockClientDir = Join-Path $runRoot 'r3-mock-client'
    $r3MockUiDir = Join-Path $r3MockClientDir 'desktop-ui'
    [void][IO.Directory]::CreateDirectory($r3MockUiDir)
    [IO.File]::WriteAllText((Join-Path $r3MockUiDir 'index.html'), @'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><base href="/desktop-ui/"><title>R3 Mock IPC Probe</title></head>
<body><main id="out">Running...</main><script>
(async function(){
  if (!window.chrome || !window.chrome.webview) return;
  const pending = Object.create(null);
  const pushEvents = [];
  let seq = 1;
  window.chrome.webview.addEventListener('message', (ev) => {
    let msg = ev.data;
    if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch (_) { return; } }
    if (!msg || typeof msg !== 'object') return;
    if (msg.event) { pushEvents.push(msg); return; }
    if (msg.id && pending[msg.id]) {
      const resolve = pending[msg.id];
      delete pending[msg.id];
      resolve(msg);
    }
  });
  function rpc(action, payload) {
    return new Promise((resolve) => {
      const id = 'r3m_' + (seq++);
      pending[id] = resolve;
      window.chrome.webview.postMessage({ id, action, payload: payload || {} });
    });
  }
  function assert(cond, label) {
    if (!cond) throw new Error('R3 MOCK ASSERT FAIL: ' + label);
  }
  try {
    assert((await rpc('network.read')).code === 'forbidden_action', 'network control before host handshake blocked');
    const first = await rpc('host.info');
    assert(first.ok && first.data.previewMode && !first.data.defaultGateway, 'preview does not force gateway landing');
    const summary = await rpc('network.read');
    assert(summary.ok && summary.data.gateway.connections.total === 0 && summary.data.devices[0].path === 'direct' &&
      !summary.data.tasks && !summary.data.devices[0].privateField, 'network summary omits tasks and private fields');
    const network = {...summary.data.network, tailscaleEnabled:false};
    assert((await rpc('network.validate',network)).code === 'preview_disabled','preview cannot validate changes');
    assert((await rpc('network.apply',{...network,confirmDisconnect:true})).code === 'preview_disabled','preview cannot apply changes');
    assert((await rpc('network.device',{id:'a'.repeat(64),access:'readonly'})).code === 'preview_disabled','preview cannot update permissions');
    const probe = await rpc('network.probe');
    assert(probe.data.devices[0].access === 'full' && probe.data.diagnostics.tailscaleReady,'mock data untouched');
    assert((await rpc('network.read',{path:'/admin'})).code === 'invalid_request','control injection blocked');
    // 1. Forbidden action rejected
    const forb = await rpc('workbench.approve', { id: 'cx-wait-1' });
    assert(forb.ok === false && forb.code === 'forbidden_action', 'workbench.approve -> forbidden_action');

    // 2. Invalid payloads rejected before mock execution
    const badOp = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: 'not-uuid', text: 'hi' });
    assert(badOp.ok === false && badOp.code === 'invalid_request', 'bad opId -> invalid_request');
    const badNul = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: '11111111-1111-4111-8111-111111111111', text: 'hi\u0000x' });
    assert(badNul.ok === false && badNul.code === 'invalid_request', 'NUL text -> invalid_request');

    // 3. Disabled composer rejects send cleanly
    const dis = await rpc('workbench.send', { agent: 'codex', id: 'cx-wait-1', opId: '11111111-1111-4111-8111-111111111112', text: 'hello' });
    assert(dis.ok === false && dis.code === 'unsupported', 'canSend=false -> unsupported');

    // 4. Valid synthetic send on cx-idle-1
    const opSend1 = '22222222-2222-4222-8222-222222222221';
    const s1 = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: opSend1, text: '第一行\n第二行', mode: 'idle' });
    assert(s1.ok === true && s1.data && s1.data.ok === true && s1.data.receipt && s1.data.receipt.status === 'accepted', 'valid mock send accepted');
    const turnId1 = s1.data.receipt.turnId;
    assert(typeof turnId1 === 'string' && turnId1.length > 0, 'receipt carries turnId');
    await new Promise((r) => setTimeout(r, 80));
    assert(pushEvents.some((e) => e.event === 'gateway_changed' && e.data && e.data.reason === 'mock_send' && e.data.threadId === 'cx-idle-1'), 'mock_send push event received');

    // 5. Detail reflects appended message, trace, progress, composer
    const det1 = await rpc('workbench.taskDetail', { agent: 'codex', id: 'cx-idle-1' });
    assert(det1.ok === true && det1.data.state === 'running', 'detail state=running');
    assert(det1.data.progress && det1.data.progress.active === true && det1.data.progress.mode === 'indeterminate', 'detail progress active/indeterminate');
    assert(det1.data.composer && det1.data.composer.canStop === true && det1.data.composer.expectedTurnId === turnId1, 'detail composer updated with canStop & expectedTurnId');
    const msgCount1 = det1.data.messages.length;
    assert(det1.data.messages[msgCount1 - 1].role === 'user' && det1.data.messages[msgCount1 - 1].text === '第一行\n第二行', 'appended user message matches');
    assert(Array.isArray(det1.data.trace) && det1.data.trace.length >= 1 && det1.data.trace[det1.data.trace.length - 1].status === 'running', 'synthetic running trace step appended');

    // 6. Repeat same opId + exact same payload dedupes without duplicating message
    const s1Dup = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: opSend1, text: '第一行\n第二行', mode: 'idle' });
    assert(s1Dup.ok === true && s1Dup.data.receipt.turnId === turnId1, 'duplicate opId returns cached receipt');
    const det1AfterDup = await rpc('workbench.taskDetail', { agent: 'codex', id: 'cx-idle-1' });
    assert(det1AfterDup.data.messages.length === msgCount1, 'duplicate opId did NOT duplicate user message');

    // 7. Same opId + different text OR different mode -> operation_conflict
    const s1ConfText = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: opSend1, text: '不同内容', mode: 'idle' });
    assert(s1ConfText.ok === false && s1ConfText.code === 'operation_conflict', 'opId text conflict rejected');
    const s1ConfMode = await rpc('workbench.send', { agent: 'codex', id: 'cx-idle-1', opId: opSend1, text: '第一行\n第二行', mode: 'steer' });
    assert(s1ConfMode.ok === false && s1ConfMode.code === 'operation_conflict', 'opId mode conflict rejected (full fingerprint)');

    // 8. Stop without expectedTurnId (id-only) -> missing_turn_binding; wrong expectedTurnId -> state_changed
    const stopNoTurn = await rpc('workbench.stop', { agent: 'codex', id: 'cx-idle-1', opId: '33333333-3333-4333-8333-333333333331' });
    assert(stopNoTurn.ok === false && stopNoTurn.code === 'missing_turn_binding', 'id-only stop rejected');
    const stopWrongTurn = await rpc('workbench.stop', { agent: 'codex', id: 'cx-idle-1', opId: '33333333-3333-4333-8333-333333333332', expectedTurnId: 'wrong-turn-999' });
    assert(stopWrongTurn.ok === false && stopWrongTurn.code === 'state_changed', 'wrong expectedTurnId stop rejected');

    // 9. Stop with matching expectedTurnId succeeds and transitions to interrupted
    const opStop1 = '33333333-3333-4333-8333-333333333333';
    const stopOk = await rpc('workbench.stop', { agent: 'codex', id: 'cx-idle-1', opId: opStop1, expectedTurnId: turnId1 });
    assert(stopOk.ok === true && stopOk.data.receipt.status === 'stopped', 'matching expectedTurnId stop succeeded');
    await new Promise((r) => setTimeout(r, 80));
    assert(pushEvents.some((e) => e.event === 'gateway_changed' && e.data && e.data.reason === 'mock_stop' && e.data.threadId === 'cx-idle-1'), 'mock_stop push event received');
    const detStopped = await rpc('workbench.taskDetail', { agent: 'codex', id: 'cx-idle-1' });
    assert(detStopped.data.state === 'interrupted' && detStopped.data.progress.active === false && detStopped.data.progress.mode === 'interrupted', 'detail transitioned to interrupted');
    assert(detStopped.data.composer.canStop === false, 'composer.canStop=false after stop');
    assert(detStopped.data.trace[detStopped.data.trace.length - 1].status === 'interrupted', 'interrupted trace step appended');

    // 10. Claude cliTurn & desktopBinding+desktopTurn turn-bound stops
    const clWrong = await rpc('workbench.stop', { agent: 'claude', id: 'cl-run-1', scope: 'wsl:Ubuntu', opId: '44444444-4444-4444-8444-444444444441', cliTurn: 'stale-cli-turn' });
    assert(clWrong.ok === false && clWrong.code === 'state_changed', 'claude stale cliTurn rejected');
    const clOk = await rpc('workbench.stop', { agent: 'claude', id: 'cl-run-1', scope: 'wsl:Ubuntu', opId: '44444444-4444-4444-8444-444444444442', cliTurn: 'cli-turn-42' });
    assert(clOk.ok === true && clOk.data.receipt.status === 'stopped', 'claude matching cliTurn stop succeeded');

    const clDeskPartial = await rpc('workbench.stop', { agent: 'claude', id: 'cl-desk-1', scope: 'desktop', opId: '44444444-4444-4444-8444-444444444443', desktopBinding: 'bind-7' });
    assert(clDeskPartial.ok === false && clDeskPartial.code === 'missing_turn_binding', 'claude partial desktopBinding without desktopTurn rejected');
    const clDeskOk = await rpc('workbench.stop', { agent: 'claude', id: 'cl-desk-1', scope: 'desktop', opId: '44444444-4444-4444-8444-444444444444', desktopBinding: 'bind-7', desktopTurn: 'dturn-9' });
    assert(clDeskOk.ok === true && clDeskOk.data.receipt.status === 'stopped', 'claude desktopBinding+desktopTurn stop succeeded');

    // 11. Mock unknown / failed / pending receipt scenarios
    const agUnk = await rpc('workbench.send', { agent: 'antigravity', id: 'ag-unk-1', opId: '55555555-5555-4555-8555-555555555551', text: 'test unk', expectedRevision: 'rev-10' });
    assert(agUnk.ok === false && agUnk.uncertain === true && agUnk.code === 'operation_unknown' && agUnk.receipt && agUnk.receipt.status === 'unknown', 'mock unknown receipt surfaced with uncertain=true');
    const agFail = await rpc('workbench.send', { agent: 'antigravity', id: 'ag-fail-1', opId: '55555555-5555-4555-8555-555555555552', text: 'test fail', expectedRevision: 'rev-20' });
    assert(agFail.ok === false && agFail.code === 'provider_rejected' && agFail.receipt && agFail.receipt.status === 'failed', 'mock failed receipt surfaced');
    const agPend = await rpc('workbench.send', { agent: 'antigravity', id: 'ag-pend-1', opId: '55555555-5555-4555-8555-555555555553', text: 'test pend', expectedRevision: 'rev-30' });
    assert(agPend.ok === true && agPend.data && agPend.data.receipt && agPend.data.receipt.status === 'pending', 'mock pending receipt surfaced');

    // 12. Missing composer metadata fails closed on both send and stop
    const noCompSend = await rpc('workbench.send', { agent: 'codex', id: 'cx-no-composer', opId: '55555555-5555-4555-8555-555555555554', text: 'should fail closed' });
    assert(noCompSend.ok === false && noCompSend.code === 'unsupported', 'missing composer fails closed on send');
    const noCompStop = await rpc('workbench.stop', { agent: 'codex', id: 'cx-no-composer', opId: '55555555-5555-4555-8555-555555555555', expectedTurnId: 't-1' });
    assert(noCompStop.ok === false && noCompStop.code === 'missing_turn_binding', 'missing composer fails closed on stop');

    // Image-only sends must be identifiable in history, without echoing any image bytes.
    const image = {mimeType:'image/png', data:'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII='};
    const imgSend = {agent:'codex', id:'cx-idle-1', opId:'88888888-3333-4333-8333-333333333333', text:'',images:[image]};
    const sImg = await rpc('workbench.send',imgSend);
    assert(sImg.ok && sImg.data.receipt.status === 'accepted','mock image-only accepted');
    const sClone = await rpc('workbench.send',imgSend);
    assert(sClone.ok && sClone.data.receipt.turnId === sImg.data.receipt.turnId,'identical retry');
    const clash = await rpc('workbench.send',{...imgSend,images:[image,image]});
    assert(!clash.ok && clash.code === 'operation_conflict','different images are different attempts');
    const dImg = await rpc('workbench.taskDetail',{agent:'codex',id:imgSend.id});
    const lastImg = dImg.data.messages.at(-1);
    assert(lastImg.imageCount === 1 && lastImg.text === '[图片]' && !JSON.stringify(dImg).includes(image.data),'image history summary');
    // Reach the sentinel only after all mock IPC assertions pass.
    await rpc('workbench.logs', {});
  } catch (err) {
    document.getElementById('out').textContent = String(err);
  }
})();
</script></body></html>
'@, $utf8NoBom)

    $canaryPsi = [Diagnostics.ProcessStartInfo]::new($nodeExe, ('"' + $r3CanaryScript + '" "' + $r3CanaryReport + '"'))
    $canaryPsi.UseShellExecute = $false
    $canaryPsi.CreateNoWindow = $true
    $canaryPsi.RedirectStandardOutput = $true
    $canaryPsi.RedirectStandardError = $true
    $canaryProc = [Diagnostics.Process]::Start($canaryPsi)
    try {
        $canaryPort = [int]($canaryProc.StandardOutput.ReadLine().Trim())
        Assert-True ($canaryPort -ge 1024) "Canary server bound port $canaryPort"

        $r3MockData = Join-Path $runRoot 'preview-r3-mock-data'
        $r3MockProc = Start-Process -FilePath $deskDuoExe -ArgumentList @(
            '--workbench-preview',
            '--smoke-hidden',
            '--data-dir', ('"' + $r3MockData + '"'),
            '--client-dir', ('"' + $r3MockClientDir + '"'),
            '--mock-file', ('"' + $r3MockFile + '"'),
            '--gateway-port', $canaryPort.ToString(),
            '--exit-after-ms', '4500'
        ) -PassThru -Wait
        Assert-True ($r3MockProc.ExitCode -eq 0) "Round 3 --mock-file IPC preview must exit 0 (got $($r3MockProc.ExitCode))"

        $r3MockDiag = Get-Content -LiteralPath (Join-Path $r3MockData 'preview-diagnostics.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $r3MockObs = @($r3MockDiag.actionsObserved)
        Assert-True ($r3MockObs -contains 'workbench.send') "Mock IPC observed workbench.send (observed: $($r3MockObs -join ','))"
        Assert-True ($r3MockObs -contains 'workbench.stop') "Mock IPC observed workbench.stop (observed: $($r3MockObs -join ','))"
        Assert-True ($r3MockObs -contains 'workbench.taskDetail') "Mock IPC observed workbench.taskDetail"
        Assert-True ($r3MockObs -contains 'workbench.logs') "Mock IPC reached final workbench.logs sentinel (all 11 WebView2 JS assertions passed!)"
        Assert-True ($r3MockObs -notcontains 'workbench.approve') "Mock IPC rejected workbench.approve before dispatch"

        $canaryStats = Get-Content -LiteralPath $r3CanaryReport -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($canaryStats.hits -eq 0) "Mock mode MUST make 0 calls to gateway (canary hits=$($canaryStats.hits): $($canaryStats.paths -join ','))"
    } finally {
        if ($canaryProc -and -not $canaryProc.HasExited) { try { $canaryProc.Kill() } catch {} }
        if ($canaryProc) { $canaryProc.Dispose() }
    }
    $liveAfterR3Mock = Snapshot-DirectoryState $liveGatewayData
    Assert-NoDirectoryChanges $liveBefore $liveAfterR3Mock $liveGatewayData

    # -------------------------------------------------------------------------
    # 5. Ephemeral Loopback Token-Auth Gateway Proxy + SSE Clean Teardown Check
    # -------------------------------------------------------------------------
    $protoData = Join-Path $runRoot 'proto-data'
    [void][IO.Directory]::CreateDirectory($protoData)
    $protoReport = Join-Path $runRoot 'proto-report.json'
    $protoServerScript = Join-Path $runRoot 'proto-gateway.mjs'
    [IO.File]::WriteAllText($protoServerScript, @'
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const dataDir = process.argv[2];
const reportPath = process.argv[3];
const token = 'test-desktop-token-' + 'a'.repeat(40);
const stats = { snapshotAuthed: 0, sseConnected: 0, sseClosed: 0, badTokenHits: 0 };

const server = http.createServer((req, res) => {
  const hdr = req.headers['x-agentrelay-desktop-token'];
  if (hdr !== token) {
    stats.badTokenHits++;
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'unauthorized' }));
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (url.pathname === '/api/desktop-workbench/snapshot') {
    stats.snapshotAuthed++;
    const largeTasks = [];
    for (let i = 0; i < 307; i++) {
      largeTasks.push({
        identityKey: 'codex||bulk-' + i,
        agent: 'codex',
        id: 'bulk-' + i,
        title: 'Bulk Thread #' + i + ' ' + 'T'.repeat(220),
        project: 'AgentRelay',
        state: 'unknown',
        stateLabel: '未知',
        group: 'idle',
        summary: 'Summary payload ' + 'S'.repeat(650),
        updatedAt: new Date().toISOString(),
        hasExplicitCompletion: false,
        openHint: { app: 'codex', label: '在 Codex 中查看', actionNote: '只读预览' }
      });
    }
    const payload = JSON.stringify({
      ok: true,
      generatedAt: new Date().toISOString(),
      gateway: { version: '0.7.8', startedAt: new Date().toISOString(), hostname: 'loopback-test', port: server.address().port, phoneLanReady: false, lanUrls: [], tailscaleUrls: [], connections: { total: 1, mobile: 0, web: 1, foreground: 1, providerRpc: false }, passwordConfigured: false },
      providers: [
        { agent: 'codex', label: 'Codex', status: 'ready', statusLabel: '已连接', runningCount: 0, backgroundCount: 0, needsMeCount: 0, completedCount: 0, failedCount: 0, totalLoaded: 307, partial: false, lastSuccessAt: new Date().toISOString(), capabilities: { list: true } },
        { agent: 'antigravity', label: 'Antigravity', status: 'ready', statusLabel: '已连接', runningCount: 0, backgroundCount: 0, needsMeCount: 0, completedCount: 0, failedCount: 0, totalLoaded: 0, partial: false, lastSuccessAt: new Date().toISOString(), capabilities: { list: true } },
        { agent: 'claude', label: 'Claude', status: 'ready', statusLabel: '已就绪', runningCount: 0, backgroundCount: 0, needsMeCount: 0, completedCount: 0, failedCount: 0, totalLoaded: 0, partial: false, lastSuccessAt: new Date().toISOString(), capabilities: { list: true } }
      ],
      tasks: largeTasks,
      counts: { needsMe: 0, running: 0, completed: 0, total: 307 },
      partial: false,
      warnings: [],
      devices: []
    });
    stats.lastSnapshotBytes = Buffer.byteLength(payload, 'utf8');
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(payload);
    return;
  }
  if (url.pathname === '/api/desktop-workbench/events') {
    stats.sseConnected++;
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
    res.write('event: ready\ndata: {"ok":true}\n\n');
    const t = setTimeout(() => {
      if (!res.writableEnded) res.write('event: changed\ndata: {"reason":"synthetic_update"}\n\n');
    }, 300);
    req.on('close', () => {
      clearTimeout(t);
      stats.sseClosed++;
      fs.writeFileSync(reportPath, JSON.stringify(stats));
    });
    return;
  }
  res.writeHead(404);
  res.end();
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(
    path.join(dataDir, 'desktop-workbench.token'),
    JSON.stringify({ token, port, pid: process.pid, startedAt: new Date().toISOString() })
  );
  process.stdout.write(String(port) + '\n');
});

setTimeout(() => {
  fs.writeFileSync(reportPath, JSON.stringify(stats));
  server.close();
  process.exit(0);
}, 10000);
'@, $utf8NoBom)

    $srvPsi = [Diagnostics.ProcessStartInfo]::new($nodeExe, ('"' + $protoServerScript + '" "' + $protoData + '" "' + $protoReport + '"'))
    $srvPsi.UseShellExecute = $false
    $srvPsi.CreateNoWindow = $true
    $srvPsi.RedirectStandardOutput = $true
    $srvPsi.RedirectStandardError = $true
    $srvProc = [Diagnostics.Process]::Start($srvPsi)
    try {
        $portLine = $srvProc.StandardOutput.ReadLine()
        $ephemeralPort = [int]$portLine.Trim()
        Assert-True ($ephemeralPort -ge 1024) "Ephemeral loopback test gateway bound port $ephemeralPort"

        # 4c above proves the real dashboard never fetches a task list on startup.
        # The large authenticated snapshot test needs an explicit task-list consumer.
        $protoPreview = Start-Process -FilePath $deskDuoExe -ArgumentList @(
            '--workbench-preview',
            '--legacy-ui',
            '--smoke-hidden',
            '--data-dir', ('"' + $protoData + '"'),
            '--gateway-port', $ephemeralPort.ToString(),
            '--exit-after-ms', '3200'
        ) -PassThru -Wait
        Assert-True ($protoPreview.ExitCode -eq 0) "Token-authed --workbench-preview exited 0 (got $($protoPreview.ExitCode))"

        # Allow SSE socket FIN to flush cleanly to local Node server
        Start-Sleep -Milliseconds 600
        if (-not $srvProc.HasExited) {
            # Wait briefly for report or read if already flushed on SSE close
            $waitUntil = [DateTime]::UtcNow.AddSeconds(3)
            while (-not (Test-Path -LiteralPath $protoReport) -and [DateTime]::UtcNow -lt $waitUntil) {
                Start-Sleep -Milliseconds 100
            }
        }
        Assert-True (Test-Path -LiteralPath $protoReport -PathType Leaf) 'Ephemeral gateway recorded SSE close report'
        $protoStats = Get-Content -LiteralPath $protoReport -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($protoStats.badTokenHits -eq 0) 'Zero unauthorized requests to loopback gateway'
        Assert-True ($protoStats.snapshotAuthed -ge 1) "Host proxied authenticated snapshot ($($protoStats.snapshotAuthed) calls)"
        Assert-True ($protoStats.lastSnapshotBytes -gt 262144) "Loopback snapshot exceeded 256 KB ($($protoStats.lastSnapshotBytes) bytes)"
        Assert-True ($protoStats.sseConnected -ge 1 -and $protoStats.sseClosed -ge $protoStats.sseConnected) "Host opened ($($protoStats.sseConnected)) and cleanly closed ($($protoStats.sseClosed)) SSE listener on window exit"
        $protoDiag = Get-Content -LiteralPath (Join-Path $protoData 'preview-diagnostics.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($protoDiag.cachedProvidersBytes -gt 100 -and $protoDiag.cachedProvidersBytes -lt 4096) "Host cached compact providers-only JSON (< 4 KB) from 307-task snapshot (got $($protoDiag.cachedProvidersBytes) bytes)"
    } finally {
        if ($srvProc -and -not $srvProc.HasExited) {
            try { $srvProc.Kill() } catch {}
        }
        if ($srvProc) { $srvProc.Dispose() }
    }

    $liveFinal = Snapshot-DirectoryState $liveGatewayData
    Assert-NoDirectoryChanges $liveBefore $liveFinal $liveGatewayData

    # 5b. Ephemeral loopback token-auth POST /api/desktop-workbench/send & /stop proxy verification (strict allowlisted body, 409/504/202 passthrough, 0 auto-retry, 0 token leak)
    $protoActData = Join-Path $runRoot 'proto-action-data'
    [void][IO.Directory]::CreateDirectory($protoActData)
    $protoActReport = Join-Path $runRoot 'proto-action-report.json'
    $protoActServerScript = Join-Path $runRoot 'proto-action-gateway.mjs'
    [IO.File]::WriteAllText($protoActServerScript, @'
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const dataDir = process.argv[2];
const reportPath = process.argv[3];
const token = 'secret-desktop-token-' + 'b'.repeat(40);
const allowedSendKeys = new Set(['agent','id','opId','text','scope','mode','expectedTurnId','expectedRevision','cliTurn','desktopBinding','desktopTurn','images']);
const allowedStopKeys = new Set(['agent','id','opId','scope','expectedTurnId','expectedRevision','cliTurn','desktopBinding','desktopTurn']);
const stats = {
  badTokenHits: 0,
  badContentTypeHits: 0,
  injectedKeysSeen: 0,
  sendAuthed: 0,
  mediaBytes: 0,
  imageOnly: false,
  stopAuthed: 0,
  logsAuthed: 0,
  sseConnected: 0,
  sseClosed: 0,
  claudeTurnFieldsForwarded: false,
  claudeDesktopBindingSendForwarded: false,
  unknownSendHits: 0,
  conflictSendHits: 0,
  conflictStopHits: 0
};

function flush() {
  try { fs.writeFileSync(reportPath, JSON.stringify(stats)); } catch {}
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); }
    });
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  const hdr = req.headers['x-agentrelay-desktop-token'];
  if (hdr !== token) {
    stats.badTokenHits++;
    flush();
    res.writeHead(401, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'gateway_unauthorized', error: 'unauthorized' }));
    return;
  }
  const url = new URL(req.url, 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/api/desktop-workbench/send') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) stats.badContentTypeHits++;
    const body = await readJson(req);
    for (const k of Object.keys(body)) {
      if (!allowedSendKeys.has(k)) stats.injectedKeysSeen++;
    }
    stats.sendAuthed++;
    const nowIso = new Date().toISOString();
    if (body.id === 'cx-gw-ok') {
      if(body.images) {
        const [a,b,c] = body.images;
        if(body.images.length !== 3 || body.images.some(item=>Object.keys(item).sort().join(',')!=='data,mimeType')
          || a.mimeType!=='image/png'||b.mimeType!=='image/jpeg'||c.mimeType!=='image/webp'
          || !Buffer.from(a.data,'base64').subarray(1,4).equals(Buffer.from('PNG'))
          || Buffer.from(b.data,'base64').readUInt16BE(0)!==0xffd8
          || Buffer.from(c.data,'base64').toString('ascii',8,12)!=='WEBP') stats.injectedKeysSeen++;
        stats.mediaBytes=body.images.reduce((n,img)=>n+Buffer.from(img.data,'base64').length,0);
        stats.imageOnly=body.text==='';
      }
      if (body.desktopBinding === 'a'.repeat(64)) {
        stats.claudeDesktopBindingSendForwarded = true;
      }
      flush();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        receipt: { opId: body.opId, agent: body.agent, id: body.id, mode: body.mode || 'idle', status: 'accepted', turnId: 'gw-turn-1', at: nowIso }
      }));
      return;
    }
    if (body.id === 'ag-gw-pend') {
      flush();
      res.writeHead(202, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        receipt: { opId: body.opId, agent: body.agent, id: body.id, status: 'pending', at: nowIso }
      }));
      return;
    }
    if (body.id === 'cx-gw-409') {
      stats.conflictSendHits++;
      flush();
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        code: 'approval_pending',
        error: '当前有待审批操作，消息未发送（草稿已保留）。'
      }));
      return;
    }
    if (body.id === 'cl-gw-unk') {
      stats.unknownSendHits++;
      flush();
      res.writeHead(504, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        uncertain: true,
        code: 'operation_unknown',
        error: '未收到执行确认，请刷新原会话核对，消息不会自动重发（草稿已保留）。',
        receipt: { opId: body.opId, agent: body.agent, id: body.id, status: 'unknown', at: nowIso }
      }));
      return;
    }
    if (body.id === 'cl-gw-fail') {
      flush();
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        code: 'provider_failed',
        error: '助手执行失败，草稿已保留。',
        receipt: { opId: body.opId, agent: body.agent, id: body.id, status: 'failed', at: nowIso }
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'not_found', error: 'unknown test id' }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/api/desktop-workbench/stop') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (!ct.startsWith('application/json')) stats.badContentTypeHits++;
    const body = await readJson(req);
    for (const k of Object.keys(body)) {
      if (!allowedStopKeys.has(k)) stats.injectedKeysSeen++;
    }
    stats.stopAuthed++;
    const nowIso = new Date().toISOString();
    if (body.id === 'cl-gw-stop') {
      if (body.cliTurn === 'cli-t-99' && body.desktopBinding === 'desk-bind-99' && body.desktopTurn === 'desk-t-99' && body.scope === 'wsl:Ubuntu') {
        stats.claudeTurnFieldsForwarded = true;
      }
      flush();
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: true,
        receipt: { opId: body.opId, agent: body.agent, id: body.id, scope: body.scope, status: 'stopped', turnId: body.cliTurn, at: nowIso }
      }));
      return;
    }
    if (body.id === 'cx-gw-stop-409') {
      stats.conflictStopHits++;
      flush();
      res.writeHead(409, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        ok: false,
        code: 'state_changed',
        error: '当前执行轮次已变化，已取消停止。'
      }));
      return;
    }
    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, code: 'not_found', error: 'unknown stop id' }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/desktop-workbench/logs') {
    stats.logsAuthed++;
    flush();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, lines: ['ok'], files: [] }));
    return;
  }

  if (req.method === 'GET' && url.pathname === '/api/desktop-workbench/events') {
    stats.sseConnected++;
    flush();
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8', 'Cache-Control': 'no-store' });
    res.write('event: ready\ndata: {"ok":true}\n\n');
    req.on('close', () => {
      stats.sseClosed++;
      flush();
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ ok: false, code: 'not_found', error: 'not found' }));
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.writeFileSync(
    path.join(dataDir, 'desktop-workbench.token'),
    JSON.stringify({ token, port, pid: process.pid, startedAt: new Date().toISOString() })
  );
  process.stdout.write(String(port) + '\n');
});

setTimeout(() => { flush(); server.close(); process.exit(0); }, 14000);
'@, $utf8NoBom)

    $protoActClientDir = Join-Path $runRoot 'proto-action-client'
    $protoActUiDir = Join-Path $protoActClientDir 'desktop-ui'
    [void][IO.Directory]::CreateDirectory($protoActUiDir)
    Copy-Item -LiteralPath (Join-Path $repo 'desktop-ui\web\composer-images.js') -Destination $protoActUiDir
    [IO.File]::WriteAllText((Join-Path $protoActUiDir 'index.html'), @'
<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><base href="/desktop-ui/"><title>R3 Gateway Proxy Probe</title></head>
<body><main id="out">Running...</main><script>
(async function(){
  if (!window.chrome || !window.chrome.webview) return;
  const pending = Object.create(null);
  let seq = 1;
  window.chrome.webview.addEventListener('message', (ev) => {
    let msg = ev.data;
    if (typeof msg === 'string') { try { msg = JSON.parse(msg); } catch (_) { return; } }
    if (!msg || typeof msg !== 'object') return;
    if (msg.id && pending[msg.id]) {
      const resolve = pending[msg.id];
      delete pending[msg.id];
      resolve(msg);
    }
  });
  function rpc(action, payload) {
    return new Promise((resolve) => {
      const id = 'r3gw_' + (seq++);
      pending[id] = resolve;
      window.chrome.webview.postMessage({ id, action, payload: payload || {} });
    });
  }
  function assert(cond, label) {
    if (!cond) throw new Error('R3 GW ASSERT FAIL: ' + label);
  }
  try {
    await rpc('host.info');
    for (const name of ['read','probe','apply','validate','device']) {
      const arg = name === 'device' ? {id:'a'.repeat(64),access:'paused'} :
        ['apply','validate'].includes(name) ? {revision:1,lanEnabled:true,tailscaleEnabled:false,discoveryEnabled:false,preferred:'auto'} : {};
      assert((await rpc('network.'+name,arg)).code === 'preview_disabled','preview cannot control real network '+name);
    }
    // Pairing must never hit the native gateway in --workbench-preview, even with a token on disk.
    for (const [name,fields] of Object.entries({offer:{},status:{offerId:'66666666-6666-4666-8666-666666666661'},
      cancel:{offerId:'66666666-6666-4666-8666-666666666661'},revoke:{id:'a'.repeat(64)}})) {
      const disabled = await rpc('pairing.'+name,fields);
      assert(!disabled.ok && disabled.code === 'preview_disabled','preview pairing disabled');
    }
    assert(!(await rpc('host.theme',{dark:'yes'})).ok, 'reject non-boolean theme');
    assert(!(await rpc('host.theme',{dark:true,color:'arbitrary'})).ok, 'reject arbitrary theme colors');
    assert((await rpc('host.theme',{dark:true})).ok && (await rpc('host.theme',{dark:false})).ok,'apply light and dark chrome');
    // 1. Accepted send with 64-hex desktopBinding + extra injected fields (stripped by host)
    const rOk = await rpc('workbench.send', {
      agent: 'codex', id: 'cx-gw-ok', opId: '66666666-6666-4666-8666-666666666661',
      text: '你好，网关测试\n第二行', mode: 'idle',
      desktopBinding: 'a'.repeat(64),
      url: 'http://evil.example/hijack', method: 'DELETE', extraInjected: 'must-strip'
    });
    assert(rOk.ok === true && rOk.data && rOk.data.receipt && rOk.data.receipt.status === 'accepted' && rOk.data.receipt.turnId === 'gw-turn-1', 'gateway send 200 accepted');
    assert(JSON.stringify(rOk).indexOf('secret-desktop-token') === -1, 'token never leaked');

    // 2. HTTP 202 pending receipt
    const rPend = await rpc('workbench.send', {
      agent: 'antigravity', id: 'ag-gw-pend', opId: '66666666-6666-4666-8666-666666666662',
      text: '等待确认', expectedRevision: 'rev-5'
    });
    assert(rPend.ok === true && rPend.data && rPend.data.receipt && rPend.data.receipt.status === 'pending', 'gateway send 202 pending');

    // 3. HTTP 409 conflict preserves exact code + Chinese error
    const r409 = await rpc('workbench.send', {
      agent: 'codex', id: 'cx-gw-409', opId: '66666666-6666-4666-8666-666666666663',
      text: '保留草稿'
    });
    assert(r409.ok === false && r409.code === 'approval_pending' && r409.error === '当前有待审批操作，消息未发送（草稿已保留）。', 'gateway send 409 code+error preserved');

    // 4. HTTP 504 unknown receipt preserves uncertain=true + receipt.status=unknown without auto-retry
    const rUnk = await rpc('workbench.send', {
      agent: 'claude', id: 'cl-gw-unk', opId: '66666666-6666-4666-8666-666666666664',
      text: '未知确认测试', scope: 'wsl:Ubuntu'
    });
    assert(rUnk.ok === false && rUnk.uncertain === true && rUnk.code === 'operation_unknown' && rUnk.receipt && rUnk.receipt.status === 'unknown', 'gateway send 504 unknown preserved');

    // 5. HTTP 409 failed receipt preserves receipt.status=failed + error
    const rFail = await rpc('workbench.send', {
      agent: 'claude', id: 'cl-gw-fail', opId: '66666666-6666-4666-8666-666666666665',
      text: '失败测试', scope: 'wsl:Ubuntu'
    });
    assert(rFail.ok === false && rFail.code === 'provider_failed' && rFail.receipt && rFail.receipt.status === 'failed', 'gateway send 409 failed receipt preserved');

    // 6. Claude stop forwards cliTurn + desktopBinding + desktopTurn and strips injected fields
    const rStopOk = await rpc('workbench.stop', {
      agent: 'claude', id: 'cl-gw-stop', scope: 'wsl:Ubuntu',
      opId: '77777777-7777-4777-8777-777777777771',
      cliTurn: 'cli-t-99', desktopBinding: 'desk-bind-99', desktopTurn: 'desk-t-99',
      url: 'http://evil.example/stop', text: 'strip-me'
    });
    assert(rStopOk.ok === true && rStopOk.data && rStopOk.data.receipt && rStopOk.data.receipt.status === 'stopped', 'gateway stop 200 succeeded');

    // 7. Stop 409 state_changed surfaced cleanly
    const rStop409 = await rpc('workbench.stop', {
      agent: 'codex', id: 'cx-gw-stop-409',
      opId: '77777777-7777-4777-8777-777777777772',
      expectedTurnId: 'stale-turn'
    });
    assert(rStop409.ok === false && rStop409.code === 'state_changed' && rStop409.error === '当前执行轮次已变化，已取消停止。', 'gateway stop 409 preserved');

    // Test browser input events on the installed WebView2 engine, using only synthetic
    // PNG/JPEG/WebP files. Never read or write the OS clipboard.
    await new Promise((resolve,reject)=>{
      const script=document.createElement('script');script.onload=resolve;script.onerror=reject;
      script.src='composer-images.js';document.head.append(script);
    });
    const canvas=document.createElement('canvas');
    canvas.width=230;canvas.height=160;
    const ctx=canvas.getContext('2d'), raster=ctx.createImageData(canvas.width,canvas.height);
    let salt=17;
    for(let i=0;i<raster.data.length;i++) {
      salt=(Math.imul(1664525,salt)+1013904223)>>>0;
      raster.data[i]=i%4===3?255:salt>>>24;
    }
    ctx.putImageData(raster,0,0);
    const transfer=async (type,mimes)=>{
      const dt=new DataTransfer();
      for(const mime of mimes) {
        const blob=await new Promise(done=>canvas.toBlob(done,mime));
        dt.items.add(new File([blob],'图片.'+mime.split('/')[1],{type:mime}));
      }
      const images=await new Promise((resolve,reject)=>{
        const cb=value=>{
          const data=JSON.parse(value);
          if(data.error)reject(new Error(data.error));
          if(data.images){window.arComposerImages.unbind(cb);resolve(data.images);}
        };
        window.arComposerImages.bind(cb);
        const ev=type==='paste'?new ClipboardEvent(type,{clipboardData:dt,bubbles:true,cancelable:true})
           :new DragEvent(type,{dataTransfer:dt,bubbles:true,cancelable:true});
        document.dispatchEvent(ev);
        if(!ev.defaultPrevented)reject(new Error('event not handled'));
      });
      return images;
    };
    const media=[...await transfer('paste',['image/png']), ...await transfer('drop',['image/jpeg','image/webp'])];
    const payload={agent:'codex',id:'cx-gw-ok',opId:'66666666-6666-4666-8666-666666666666',text:'',images:media};
    const invalid=await rpc('workbench.send',{...payload,images:[{...media[0],path:'C:\\ignored.png'}]});
    assert(!invalid.ok && invalid.code==='invalid_image','reject image path');
    const withImages=await rpc('workbench.send',payload);
    assert(withImages.ok && withImages.data.receipt.status==='accepted','paste and drop reached authenticated gateway');
    // Only reaching this point sends the final logs sentinel.
    const rLog = await rpc('workbench.logs', {});
    assert(rLog.ok === true, 'final logs sentinel ok');
  } catch (err) {
    document.getElementById('out').textContent = String(err);
  }
})();
</script></body></html>
'@, $utf8NoBom)

    $actSrvPsi = [Diagnostics.ProcessStartInfo]::new($nodeExe, ('"' + $protoActServerScript + '" "' + $protoActData + '" "' + $protoActReport + '"'))
    $actSrvPsi.UseShellExecute = $false
    $actSrvPsi.CreateNoWindow = $true
    $actSrvPsi.RedirectStandardOutput = $true
    $actSrvPsi.RedirectStandardError = $true
    $actSrvProc = [Diagnostics.Process]::Start($actSrvPsi)
    try {
        $actPortLine = $actSrvProc.StandardOutput.ReadLine()
        $actPort = [int]$actPortLine.Trim()
        Assert-True ($actPort -ge 1024) "Ephemeral action gateway bound port $actPort"

        $actPreview = Start-Process -FilePath $deskDuoExe -ArgumentList @(
            '--workbench-preview',
            '--smoke-hidden',
            '--data-dir', ('"' + $protoActData + '"'),
            '--client-dir', ('"' + $protoActClientDir + '"'),
            '--gateway-port', $actPort.ToString(),
            '--exit-after-ms', '4500'
        ) -PassThru -Wait
        Assert-True ($actPreview.ExitCode -eq 0) "Token-authed send/stop --workbench-preview exited 0 (got $($actPreview.ExitCode))"

        Start-Sleep -Milliseconds 600
        Assert-True (Test-Path -LiteralPath $protoActReport -PathType Leaf) 'Ephemeral action gateway wrote report'
        $actStats = Get-Content -LiteralPath $protoActReport -Raw -Encoding UTF8 | ConvertFrom-Json
        Assert-True ($actStats.badTokenHits -eq 0) 'Zero unauthorized send/stop requests'
        Assert-True ($actStats.badContentTypeHits -eq 0) 'All send/stop requests carried application/json Content-Type'
        Assert-True ($actStats.injectedKeysSeen -eq 0) "Host stripped ALL non-allowlisted fields (injectedKeysSeen=$($actStats.injectedKeysSeen))"
        Assert-True ($actStats.sendAuthed -eq 6) "Expected exactly 6 POST /send calls (zero auto-retry on 504/409, got $($actStats.sendAuthed))"
        Assert-True ($actStats.imageOnly -and $actStats.mediaBytes -gt 65536 -and $actStats.mediaBytes -le 655360) 'Image-only send forwards the full PNG/JPEG/WebP payload beyond the old 64 KiB limit'
        Assert-True ($actStats.unknownSendHits -eq 1) "504 unknown send called exactly ONCE (got $($actStats.unknownSendHits))"
        Assert-True ($actStats.conflictSendHits -eq 1) "409 conflict send surfaced cleanly (got $($actStats.conflictSendHits))"
        Assert-True ($actStats.stopAuthed -eq 2) "Expected exact 2 POST /stop calls (got $($actStats.stopAuthed))"
        Assert-True ($actStats.conflictStopHits -eq 1) "409 conflict stop surfaced cleanly (got $($actStats.conflictStopHits))"
        Assert-True ($actStats.claudeTurnFieldsForwarded -eq $true) 'Host forwarded cliTurn + desktopBinding + desktopTurn faithfully to POST /stop'
        Assert-True ($actStats.claudeDesktopBindingSendForwarded -eq $true) 'Host forwarded 64-hex desktopBinding faithfully to POST /send'
        Assert-True ($actStats.logsAuthed -ge 1) "WebView2 text and image proxy assertions passed (logsAuthed=$($actStats.logsAuthed))"
        Assert-True ($actStats.sseConnected -ge 1 -and $actStats.sseClosed -ge $actStats.sseConnected) 'Action preview SSE opened and closed cleanly'
    } finally {
        if ($actSrvProc -and -not $actSrvProc.HasExited) { try { $actSrvProc.Kill() } catch {} }
        if ($actSrvProc) { $actSrvProc.Dispose() }
    }

    $liveFinal2 = Snapshot-DirectoryState $liveGatewayData
    Assert-NoDirectoryChanges $liveBefore $liveFinal2 $liveGatewayData
    Write-Output "PASS [5/5]: Token-authenticated loopback HTTP proxy (snapshot=$($protoStats.snapshotAuthed), send=$($actStats.sendAuthed), stop=$($actStats.stopAuthed), injectedKeys=0, sseOpen=$($protoStats.sseConnected), sseClose=$($protoStats.sseClosed)) verified."
    Write-Output "ALL 5/5 DESKTOP WORKBENCH HOST TEST SUITES PASSED."
} finally {
    if (-not $KeepArtifacts -and (Test-Path -LiteralPath $runRoot -PathType Container)) {
        Remove-Item -LiteralPath $runRoot -Recurse -Force -ErrorAction SilentlyContinue
    } elseif ($KeepArtifacts) {
        Write-Output "Kept host test artifacts at: $runRoot"
    }
}
