using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using System.Threading;
using System.Windows.Forms;

// Only synthetic callbacks. No desktop process, network, profile, or menu click.
internal sealed partial class TrayManager
{
    private static void Require(bool ok, string reason)
    {
        if (!ok) throw new Exception(reason);
    }

    private static void PumpUntil(Func<bool> condition, string step)
    {
        var elapsed = Stopwatch.StartNew();
        do {
            Application.DoEvents();
            if (condition()) return;
            Thread.Sleep(8);
        } while (elapsed.ElapsedMilliseconds < 4500);
        throw new TimeoutException(step);
    }

    private static RecoveryInspection Sample()
    {
        return new RecoveryInspection {
            Instance = "synthetic-instance", StartedAt = "2026-12-01T00:00:00Z",
            Tasks = new List<RecoveryTask> { new RecoveryTask { Key = "synthetic-id", Label = "示例任务" } }
        };
    }

    private static RecoveryWindow Fixture(Func<RecoveryInspection> inspect, Func<RecoveryInspection, string> restart,
        int timeout = 3000)
    {
        var view = new RecoveryWindow(inspect, restart, ignored => {}, timeout) {
            Opacity = 0, ShowInTaskbar = false, TopMost = false
        };
        view.Show();
        return view;
    }

    [DllImport("user32.dll", EntryPoint = "IsWindowVisible")]
    private static extern bool NativeVisible(IntPtr hwnd);

    [DllImport("user32.dll", EntryPoint = "ShowWindow")]
    private static extern bool SetOwnTestVisibility(IntPtr hwnd, int command);

    // Run in a fresh WinExe with SW_HIDE, just like a tray started by pre-0.6.68
    // updaters. A hidden owner, a preceding form or Opacity=0 can mask this bug.
    public static int FirstRecoveryWindow()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        int checks = 0;
        using (var dispatcher = new Control())
        using (var view = new RecoveryWindow(() => {
            Interlocked.Increment(ref checks);
            return new RecoveryInspection { Message = "窗口自检完成" };
        }, null, ignored => {}))
        {
            var handle = dispatcher.Handle;
            view.Text = "AgentRelay 窗口自检（不会重启）";
            view.Present();
            Require(view.Visible && NativeVisible(view.Handle), "first window was hidden at native level");
            var primary = view.Controls.OfType<Button>().First();
            PumpUntil(() => primary.Enabled, "inspection did not complete");
            var original = view.Handle;
            SetOwnTestVisibility(original, 0);
            Require(!NativeVisible(original), "failed to prepare hidden window");
            view.Present();
            Application.DoEvents();
            Require(view.Handle == original && NativeVisible(original), "repeated menu click did not restore the same window");
            Require(checks == 1, "restoring the window reran inspection");
            view.Close();
        }
        return 0;
    }

    [STAThread]
    public static int RecoveryRegression()
    {
        Application.EnableVisualStyles();
        Application.SetCompatibleTextRenderingDefault(false);
        int restarts = 0, checks = 0;
        using (var gate = new ManualResetEventSlim(false))
        using (var view = Fixture(() => {
            int step = Interlocked.Increment(ref checks);
            if (step == 1) { gate.Wait(3500); throw new InvalidOperationException("fixture"); }
            if (step == 2) return new RecoveryInspection { Message = "检查失败" };
            return Sample();
        }, snapshot => {
            Interlocked.Increment(ref restarts);
            if (snapshot.Instance != "synthetic-instance") return "wrong instance";
            return "接入结果待核实";
        }))
        {
            var primary = view.Controls.OfType<Button>().First();
            var message = view.Controls.OfType<Label>().Single();
            var list = view.Controls.OfType<ListBox>().Single();
            PumpUntil(() => checks == 1, "inspection did not start");
            Require(view.Visible && !primary.Enabled && message.Text.Contains("正在检查"), "view must open before inspection");
            primary.PerformClick();
            Require(restarts == 0, "inspection cannot authorize a restart");
            gate.Set();
            PumpUntil(() => primary.Enabled, "exception wedged the button");
            Require(primary.Text == "重新检查" && message.Text.Contains("异常"), "exception was hidden");
            primary.PerformClick();
            PumpUntil(() => primary.Enabled, "retry");
            Require(message.Text == "检查失败" && restarts == 0, "unavailable task list must not restart");
            primary.PerformClick();
            PumpUntil(() => primary.Enabled, "second retry");
            Require(list.Items.Count == 1 && primary.Text == "确认重启" && restarts == 0, "review before confirmation");
            Require(view.AcceptButton != primary, "Enter should not default to restarting");
            primary.PerformClick();
            primary.PerformClick();
            PumpUntil(() => primary.Enabled, "restart response");
            Require(restarts == 1 && message.Text == "接入结果待核实", "double dispatch or optimistic success");
            view.Close();
        }

        using (var gate = new ManualResetEventSlim(false))
        {
            int attempts = 0;
            using (var view = Fixture(() => {
                if (Interlocked.Increment(ref attempts) == 1) gate.Wait(3000);
                return Sample();
            }, s => { Interlocked.Increment(ref restarts); return ""; }, 180))
            {
                var primary = view.Controls.OfType<Button>().First();
                PumpUntil(() => primary.Enabled, "timeout");
                Require(view.Controls.OfType<Label>().Single().Text.Contains("超时"), "timeout must be reported");
                primary.PerformClick();
                PumpUntil(() => primary.Enabled, "timeout retry");
                Require(primary.Text == "确认重启" && restarts == 1, "retry must be read only");
                view.Controls.OfType<Button>().Last().PerformClick();
                Require(view.IsDisposed, "cancel did not dismiss the view");
                gate.Set();
            }
        }

        using (var gate = new ManualResetEventSlim(false))
        {
            int entered = 0;
            using (var view = Fixture(() => {
                Interlocked.Increment(ref entered);
                gate.Wait(3000);
                Interlocked.Increment(ref entered);
                return Sample();
            }, s => { Interlocked.Increment(ref restarts); return ""; }))
            {
                PumpUntil(() => entered == 1, "start before cancellation");
                view.Close();
                gate.Set();
                PumpUntil(() => entered == 2, "late return");
                Application.DoEvents();
                Require(view.IsDisposed && restarts == 1, "closed window cannot restart");
            }
        }
        Console.WriteLine("PASS: window before inspection, error, retry, timeout, cancel, stale checks, explicit single confirmation");
        return 0;
    }
}

internal static class CodexRecoveryRegression
{
    [STAThread] private static int Main(string[] args)
    {
        if (args.Length == 0) return TrayManager.RecoveryRegression();
        try { return TrayManager.FirstRecoveryWindow(); }
        catch (Exception error)
        {
            System.IO.File.WriteAllText(args[0], error.ToString());
            return 1;
        }
    }
}
