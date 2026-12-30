using System;
using System.IO;
using System.Text;
using System.Text.RegularExpressions;
using System.Collections.Generic;
using System.Globalization;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using System.Web.Script.Serialization;
using Microsoft.Win32.SafeHandles;

namespace DeskDuoTray
{
    internal sealed class EventStorageSession
    {
        private readonly BridgeEventStorage store = new BridgeEventStorage();
        private readonly bool sample;
        private string selectedPath;
        private string demoPath = @"E:\AgentRelayData\Antigravity\示例桥接\events";
        private int demoDays;
        private bool busy;

        internal EventStorageSession(bool preview) { sample = preview; }

        internal async System.Threading.Tasks.Task<object> Execute(
            System.Windows.Forms.Form owner, string action, Dictionary<string, object> args)
        {
            if (busy) throw new InvalidOperationException("正在处理事件设置，请稍候。");
            busy = true;
            try
            {
                if (action == "eventStorage.choose")
                {
                    if (sample)
                        selectedPath = demoPath.StartsWith("E:") ? @"D:\AgentRelayData\Antigravity\示例桥接\events" : @"E:\AgentRelayData\Antigravity\示例桥接\events";
                    else
                    {
                        using (var picker = new System.Windows.Forms.FolderBrowserDialog())
                        {
                            picker.Description = "选择本地存储位置，将在其中创建独立的 Antigravity 事件子目录。";
                            if (picker.ShowDialog(owner) != System.Windows.Forms.DialogResult.OK)
                                return new { ok=true, cancelled=true };
                            selectedPath = store.PickDestination(picker.SelectedPath);
                        }
                    }
                    return new { ok=true, path=selectedPath };
                }
                if (action == "eventStorage.status")
                {
                    if (sample) return new { ok=true, path=demoPath, days=demoDays, sample=true };
                    var info = await System.Threading.Tasks.Task.Run(() => store.Status());
                    return new { ok=true, path=info.Source, days=info.Days, sample=false, previous=info.Previous };
                }
                if (action != "eventStorage.save" && action != "eventStorage.inspect")
                    throw new InvalidOperationException("未知设置操作。");
                object daysObj, picked;
                if (args.Count != 2 || !args.TryGetValue("days",out daysObj) || !(daysObj is int)
                    || !BridgeEventStorage.ValidDays((int)daysObj)
                    || !args.TryGetValue("picked",out picked) || !(picked is bool))
                    throw new ArgumentException("保留设置无效，请重新选择。");
                var days = (int)daysObj;
                var change = (bool)picked;
                var target = change ? selectedPath : null;
                if (change && String.IsNullOrEmpty(target)) throw new InvalidOperationException("请先选择本地文件夹。");
                bool saving = action == "eventStorage.save";
                if (sample)
                {
                    int count = change ? 0 : 216;
                    int expires = days == 0 ? 0 : Math.Max(0,count-12*days);
                    if (saving) { demoDays=days; if (change) demoPath=target; selectedPath=null; }
                    return new { ok=true, path=target ?? demoPath, days=days, sample=true, count=count, bytes=count*4096,
                        expiring=expires, expiringBytes=expires*4096 };
                }
                var plan = await System.Threading.Tasks.Task.Run(() => store.Inspect(days,target));
                if (!saving) return new { ok=true, count=plan.Count, bytes=plan.Bytes, expiring=plan.Expiring, expiringBytes=plan.ExpiringBytes };
                if (owner.IsDisposed || !owner.Visible || owner.WindowState == System.Windows.Forms.FormWindowState.Minimized)
                    return new { ok=true, cancelled=true };
                string notice = "事件记录目录\r\n" + plan.Destination;
                if (plan.Moving) notice += "\r\n\r\n只有新记录写入新目录，旧记录会原样保留。";
                notice += days == 0 ? "\r\n\r\n永久保留，不删除文件。" :
                    "\r\n\r\n保留最近 " + days + " 天。当前目录将清理 " + plan.Expiring.ToString("N0") +
                    " 个过期事件，约 " + (plan.ExpiringBytes / 1048576.0).ToString("N1") +
                    " MB。托盘运行时每天检查。删除后无法恢复。";
                var answer=System.Windows.Forms.MessageBox.Show(owner,notice+"\r\n\r\n确认保存设置？","Antigravity 事件记录",
                    System.Windows.Forms.MessageBoxButtons.YesNo,System.Windows.Forms.MessageBoxIcon.Warning,
                    System.Windows.Forms.MessageBoxDefaultButton.Button2);
                if (answer != System.Windows.Forms.DialogResult.Yes) return new { ok=true, cancelled=true };
                await System.Threading.Tasks.Task.Run(() => store.Apply(plan));
                selectedPath=null;
                return new { ok=true, path=plan.Destination, days=days, previous=plan.Previous,
                    skipped=plan.Skipped, expiring=plan.Expiring, expiringBytes=plan.ExpiringBytes };
            }
            finally { busy=false; }
        }
    }

    // Only the Windows host resolves locations. The WebView never supplies a filesystem path.
    internal sealed class BridgeEventStorage
    {
        private static readonly object Gate = new object();
        private static readonly Regex EventName = new Regex(
            @"^\d{8}_\d{6}\.\d{3}_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.json\z",
            RegexOptions.IgnoreCase | RegexOptions.CultureInvariant | RegexOptions.Compiled);

        private readonly string state;
        private readonly string sidecars;
        private readonly string preference;
        private static readonly UTF8Encoding Utf8 = new UTF8Encoding(false, true);
        internal BridgeEventStorage() : this(
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "DeskDuo", "AntigravityBridge"),
            Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".gemini", "antigravity", "sidecar_data")) {}

        internal BridgeEventStorage(string stateFolder, string root)
        {
            state = Path.GetFullPath(stateFolder);
            sidecars = Path.GetFullPath(root);
            preference = Path.Combine(state, "event-storage.json");
        }

        internal sealed class Policy
        {
            public string Id { get; set; }
            public string Directory { get; set; }
            public int Days { get; set; }
            public long CheckedUtc { get; set; }
            public string Previous { get; set; }
        }

        internal sealed class Review
        {
            internal string Id, Source, Link, Destination, Previous;
            internal int Days;
            internal long Count, Bytes, Expiring, ExpiringBytes, Skipped;
            internal bool Redirected;
            internal DateTime Cutoff;
            internal bool Moving { get { return !Same(Source, Destination); } }
        }

        internal static bool ValidDays(int days)
        {
            return days == 0 || days == 1 || days == 3 || days == 7 || days == 14 || days == 30 || days == 90;
        }

        private static bool Same(string a, string b)
        {
            return String.Equals(a, b, StringComparison.OrdinalIgnoreCase);
        }

        private static bool Within(string folder, string ancestor)
        {
            return Same(folder, ancestor) || folder.StartsWith(ancestor.TrimEnd('\\') + "\\", StringComparison.OrdinalIgnoreCase);
        }

        private static void CheckFolder(string path, bool mustExist)
        {
            if (String.IsNullOrEmpty(path) || !Regex.IsMatch(path, @"^[A-Za-z]:\\") ||
                !Same(path, Path.GetFullPath(path)) || path.IndexOf(':', 2) >= 0)
                throw new InvalidOperationException("请选择本机磁盘中的文件夹。");
            var drive = new DriveInfo(Path.GetPathRoot(path));
            if (drive.DriveType != DriveType.Fixed || !drive.IsReady || !Same(drive.DriveFormat, "NTFS"))
                throw new InvalidOperationException("请选择本机固定磁盘上的 NTFS 文件夹。");
            for (var d = new DirectoryInfo(path); d != null; d = d.Parent)
            {
                try
                {
                    var attr = File.GetAttributes(d.FullName);
                    if ((attr & (FileAttributes.Directory | FileAttributes.ReparsePoint)) != FileAttributes.Directory)
                        throw new InvalidOperationException("路径经过了链接或重定向文件夹，已停止。");
                }
                catch (FileNotFoundException) { if (mustExist) throw; }
                catch (DirectoryNotFoundException) { if (mustExist) throw; }
            }
        }

        private static T Read<T>(string path)
        {
            var item = new FileInfo(path);
            if (!item.Exists || item.Length > 65536 || (item.Attributes & FileAttributes.ReparsePoint) != 0)
                throw new InvalidOperationException("请先在托盘中启用 Antigravity 手机控制。");
            return new JavaScriptSerializer().Deserialize<T>(File.ReadAllText(path, Utf8));
        }

        private string RegisteredId()
        {
            CheckFolder(state, true);
            var reg = Read<Dictionary<string,object>>(Path.Combine(state, "registration.json"));
            var cfg = Read<Dictionary<string,object>>(Path.Combine(state, "config.json"));
            object id, registered, current;
            Guid guid;
            if (cfg == null || reg == null || !reg.TryGetValue("installationId", out id) ||
                !reg.TryGetValue("sidecar", out registered) || !cfg.TryGetValue("installationId", out current) ||
                !Guid.TryParseExact(id as string, "D", out guid) || guid == Guid.Empty ||
                !Same(id as string, current as string) || !Same("deskduo-bridge-" + guid.ToString("N"), registered as string))
                throw new InvalidOperationException("本机桥接注册已变化，请重新连接后再试。");
            return "deskduo-bridge-" + guid.ToString("N");
        }

        private static string RelativeFolder(string id)
        {
            return Path.Combine("Antigravity", id, "events");
        }

        internal string PickDestination(string parent)
        {
            CheckFolder(parent, true);
            var leaf = Path.Combine(parent, RelativeFolder(RegisteredId()));
            if (Within(leaf, sidecars) || Within(leaf, state) || leaf.Length > 185)
                throw new InvalidOperationException("请选择较短的路径，并避开桥接运行目录。");
            CheckFolder(leaf, false);
            return leaf;
        }

        // No configured path is used as a cleanup target. Resolve the current bridge every time.
        private Review Location()
        {
            var id = RegisteredId();
            var dir = Path.Combine(sidecars, id);
            CheckFolder(dir, true);
            var source = Path.Combine(dir, "events");
            var attr = File.GetAttributes(source);
            if ((attr & FileAttributes.Directory) == 0) throw new IOException("事件目录不可用。");
            var linked = (attr & FileAttributes.ReparsePoint) != 0;
            var physical = linked ? Junction.Target(source) : source;
            CheckFolder(physical, true);
            if (linked && (!physical.EndsWith("\\" + RelativeFolder(id), StringComparison.OrdinalIgnoreCase)
                || Within(physical, sidecars) || Within(physical, state)))
                throw new InvalidOperationException("当前目录不属于本机注册的事件目录，已停止。");
            var result = new Review { Id=id, Link=source, Source=physical, Destination=physical, Redirected=linked };
            if (File.Exists(preference))
            {
                var p = Read<Policy>(preference);
                if (p != null && p.Id == id && Same(p.Directory, physical) && ValidDays(p.Days))
                {
                    result.Days = p.Days;
                    result.Previous = p.Previous;
                }
            }
            return result;
        }

        internal Review Status() { lock (Gate) return Location(); }

        internal Review Inspect(int days, string destination)
        {
            if (!ValidDays(days)) throw new ArgumentException("不支持该保留期限。");
            lock (Gate)
            {
                var r = Location();
                r.Days = days;
                if (!String.IsNullOrEmpty(destination) && !Same(destination, r.Source))
                {
                    if (!destination.EndsWith("\\" + RelativeFolder(r.Id), StringComparison.OrdinalIgnoreCase)
                        || Within(destination, r.Source) || Within(r.Source, destination)
                        || Within(destination, sidecars) || Within(destination, state) || destination.Length > 185)
                        throw new InvalidOperationException("目标不能和当前事件目录或桥接目录嵌套。");
                    CheckFolder(destination, false);
                    if (Directory.Exists(destination) && !Same(destination, r.Previous) && HasContents(destination))
                        throw new IOException("目标已有其他文件，请选一个空目录。");
                    r.Destination = destination;
                }
                r.Cutoff = DateTime.UtcNow.AddDays(-days);
                if (Directory.Exists(r.Destination)) Scan(r, false);
                return r;
            }
        }

        private static bool HasContents(string folder)
        {
            using (var it = Directory.EnumerateFileSystemEntries(folder).GetEnumerator()) return it.MoveNext();
        }

        private static void Scan(Review r, bool remove)
        {
            CheckFolder(r.Destination, true);
            foreach (var f in new DirectoryInfo(r.Destination).EnumerateFiles("*.json", SearchOption.TopDirectoryOnly))
            {
                if (!EventName.IsMatch(f.Name) || (f.Attributes & FileAttributes.ReparsePoint) != 0) continue;
                if (!remove) { r.Count++; r.Bytes += f.Length; }
                if (r.Days == 0 || f.LastWriteTimeUtc >= r.Cutoff) continue;
                if (!remove) { r.Expiring++; r.ExpiringBytes += f.Length; continue; }
                try
                {
                    f.Refresh();
                    if (!f.Exists || f.LastWriteTimeUtc >= r.Cutoff ||
                        (f.Attributes & (FileAttributes.ReparsePoint | FileAttributes.ReadOnly)) != 0)
                    { r.Skipped++; continue; }
                    f.Delete();
                }
                catch (IOException) { r.Skipped++; }
                catch (UnauthorizedAccessException) { r.Skipped++; }
            }
        }

        private void Save(Review r)
        {
            var policy = new Policy { Id=r.Id, Directory=r.Destination, Days=r.Days,
                CheckedUtc=DateTime.UtcNow.Ticks, Previous=r.Previous };
            if (File.Exists(preference) && (File.GetAttributes(preference) & FileAttributes.ReparsePoint) != 0)
                throw new IOException("不能更新重定向的设置文件。");
            var temp = preference + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                File.WriteAllText(temp, new JavaScriptSerializer().Serialize(policy), Utf8);
                if (File.Exists(preference)) File.Replace(temp, preference, null);
                else File.Move(temp, preference);
            }
            finally { if (File.Exists(temp)) File.Delete(temp); }
        }

        internal void Apply(Review plan)
        {
            lock (Gate)
            {
                if (!ValidDays(plan.Days)) throw new ArgumentException("不支持该保留期限。");
                var live = Location();
                if (live.Id != plan.Id || !Same(live.Source, plan.Source) || live.Redirected != plan.Redirected)
                    throw new InvalidOperationException("目录已变更，请重新检查。");
                if (plan.Moving)
                {
                    if (!plan.Destination.EndsWith("\\" + RelativeFolder(live.Id), StringComparison.OrdinalIgnoreCase)
                        || Within(plan.Destination, live.Source) || Within(live.Source, plan.Destination)
                        || Within(plan.Destination, sidecars) || Within(plan.Destination, state))
                        throw new InvalidOperationException("目标路径不符合要求。");
                    CheckFolder(plan.Destination, false);
                    if (Directory.Exists(plan.Destination) && !Same(live.Previous, plan.Destination) && HasContents(plan.Destination))
                        throw new IOException("检查后目标目录已变化，请重新选择。");
                    MakePrivate(plan.Destination);
                    CheckFolder(plan.Destination, true);
                    Switch(plan);
                }
                try { Save(plan); }
                catch
                {
                    if (plan.Moving) Restore(plan);
                    throw;
                }
                if (plan.Days > 0 && plan.Expiring > 0) Scan(plan, true);
            }
        }

        // The tray calls this in a background timer. No policy (including on upgrade) means no cleanup.
        internal void Maintain()
        {
            lock (Gate)
            {
                if (!File.Exists(preference)) return;
                CheckFolder(state, true);
                var p = Read<Policy>(preference);
                if (p == null || !ValidDays(p.Days) || p.Days == 0 ||
                    DateTime.UtcNow.Ticks - p.CheckedUtc < TimeSpan.TicksPerDay) return;
                var r = Location();
                if (r.Days != p.Days || !Same(r.Source,p.Directory) || r.Id != p.Id) return;
                r.Cutoff = DateTime.UtcNow.AddDays(-p.Days);
                Scan(r,true);
                Save(r);
            }
        }

        private static void MakePrivate(string dest)
        {
            if (Directory.Exists(dest)) return;
            var security = new DirectorySecurity();
            security.SetAccessRuleProtection(true,false);
            foreach (var sid in new[] { WindowsIdentity.GetCurrent().User,
                new SecurityIdentifier(WellKnownSidType.LocalSystemSid,null),
                new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid,null) })
                security.AddAccessRule(new FileSystemAccessRule(sid,FileSystemRights.FullControl,
                    InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit,PropagationFlags.None,AccessControlType.Allow));
            Directory.CreateDirectory(dest,security);
        }

        private static void Switch(Review plan)
        {
            string stage = plan.Link + ".new-" + Guid.NewGuid().ToString("N");
            // Leave room for the host's 61-character event names on .NET Framework.
            string keep = plan.Link + ".previous-" + Guid.NewGuid().ToString("N").Substring(0,12);
            if (!plan.Redirected && keep.Length > 195)
                throw new IOException("原目录路径过长，无法安全保留旧记录。");
            Junction.Create(stage, plan.Destination);
            try
            {
                if (!Same(Junction.Target(stage), plan.Destination)) throw new IOException("新目录无法验证。");
                Directory.Move(plan.Link, keep);
                try { Directory.Move(stage, plan.Link); }
                catch
                {
                    if (!Directory.Exists(plan.Link)) Directory.Move(keep,plan.Link);
                    throw;
                }
                plan.Previous = plan.Redirected ? plan.Source : keep;
                if (plan.Redirected) Junction.Unlink(keep);
            }
            finally { Junction.Unlink(stage); }
        }

        private static void Restore(Review plan)
        {
            if (!Same(Junction.Target(plan.Link), plan.Destination)) return;
            string original = plan.Previous;
            if (plan.Redirected)
            {
                original = plan.Link + ".restore-" + Guid.NewGuid().ToString("N");
                Junction.Create(original,plan.Source);
            }
            string staged = plan.Link + ".roll-" + Guid.NewGuid().ToString("N");
            Directory.Move(plan.Link, staged);
            try { Directory.Move(original,plan.Link); }
            catch
            {
                if (!Directory.Exists(plan.Link)) Directory.Move(staged,plan.Link);
                throw;
            }
            Junction.Unlink(staged);
        }

        // Local NTFS directory junctions, no shell and no recursive deletion of a link target.
        private static class Junction
        {
            [DllImport("kernel32.dll", EntryPoint="CreateFileW", CharSet=CharSet.Unicode, SetLastError=true)]
            private static extern SafeFileHandle Open(string path, uint access, uint share, IntPtr sa, uint creation, uint flags, IntPtr template);
            [DllImport("kernel32.dll", EntryPoint="GetFinalPathNameByHandleW", CharSet=CharSet.Unicode, SetLastError=true)]
            private static extern uint FinalPath(SafeFileHandle handle, StringBuilder path, uint capacity, uint flags);
            [DllImport("kernel32.dll", SetLastError=true)]
            private static extern bool DeviceIoControl(SafeFileHandle handle, uint code, byte[] input, int size,
                IntPtr output, int outputSize, out int returned, IntPtr overlapped);

            internal static string Target(string dir)
            {
                using(var handle=Open(dir,0,7,IntPtr.Zero,3,0x02000000,IntPtr.Zero))
                {
                    var buf = new StringBuilder(1024);
                    uint n = handle.IsInvalid ? 0 : FinalPath(handle,buf,1024,0);
                    if(n==0 || n>=1024 || !buf.ToString().StartsWith(@"\\?\",StringComparison.Ordinal))
                        throw new IOException("无法访问事件记录目录，请检查磁盘连接。");
                    return buf.ToString().Substring(4);
                }
            }

            internal static void Unlink(string dir)
            {
                try
                {
                    if ((File.GetAttributes(dir) & FileAttributes.ReparsePoint) != 0) Directory.Delete(dir,false);
                }
                catch (IOException) {}
                catch (UnauthorizedAccessException) {}
            }

            internal static void Create(string dir,string dest)
            {
                byte[] sub = Encoding.Unicode.GetBytes(@"\??\" + dest);
                byte[] display = Encoding.Unicode.GetBytes(dest);
                byte[] bytes;
                using (var mem = new MemoryStream())
                using (var writer = new BinaryWriter(mem))
                {
                    writer.Write(0xa0000003U); // IO_REPARSE_TAG_MOUNT_POINT
                    writer.Write((ushort)(12 + sub.Length + display.Length));
                    writer.Write((ushort)0);
                    writer.Write((ushort)0); writer.Write((ushort)sub.Length);
                    writer.Write((ushort)(sub.Length + 2)); writer.Write((ushort)display.Length);
                    writer.Write(sub); writer.Write((ushort)0);
                    writer.Write(display); writer.Write((ushort)0);
                    bytes = mem.ToArray();
                }
                if (Directory.Exists(dir) || File.Exists(dir)) throw new IOException("临时路径已占用。");
                Directory.CreateDirectory(dir);
                try
                {
                    using (var handle=Open(dir,0x40000000,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero))
                    {
                        int returned;
                        if (handle.IsInvalid || !DeviceIoControl(handle,0x900A4,bytes,bytes.Length,IntPtr.Zero,0,out returned,IntPtr.Zero))
                            throw new IOException("无法创建本地目录联接，原有记录保持不变。");
                    }
                }
                catch { Directory.Delete(dir, false); throw; }
            }
        }
    }
}
