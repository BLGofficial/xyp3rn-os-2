// XYP3RN OS double-click launcher.
// Runs scripts/start-os3.ps1 in a visible console (closing it stops the OS),
// then opens the UI in the default browser once it answers.
// Build: powershell -File launcher/build.ps1
using System;
using System.Diagnostics;
using System.IO;
using System.Net;
using System.Threading;
using System.Windows.Forms;

static class Launcher
{
    // Fallback when the exe is copied outside the repo (e.g. to the Desktop).
    const string BakedRepo = @"C:\Users\blago\Desktop\oss2\officialFolderofXYP3RNOS";

    [STAThread]
    static void Main()
    {
        string repo = FindRepo(AppDomain.CurrentDomain.BaseDirectory) ?? FindRepo(BakedRepo);
        if (repo == null)
        {
            MessageBox.Show("Cannot find scripts\\start-os3.ps1.\nKeep this exe inside the XYP3RN OS folder.",
                "XYP3RN OS", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        Process os = Process.Start(new ProcessStartInfo
        {
            FileName = "powershell.exe",
            Arguments = "-NoProfile -ExecutionPolicy Bypass -NoExit -File \"" +
                        Path.Combine(repo, @"scripts\start-os3.ps1") + "\"",
            WorkingDirectory = repo,
            UseShellExecute = true,
        });

        // Wait up to 3 min for the UI; fall back to the gateway if only it comes up.
        for (int i = 0; i < 180 && !os.HasExited; i++)
        {
            if (Up("http://127.0.0.1:3000")) { Open("http://127.0.0.1:3000"); return; }
            Thread.Sleep(1000);
        }
        if (Up("http://127.0.0.1:8077/api/health")) Open("http://127.0.0.1:8077");
    }

    static string FindRepo(string dir)
    {
        for (var d = new DirectoryInfo(dir); d != null; d = d.Parent)
            if (File.Exists(Path.Combine(d.FullName, @"scripts\start-os3.ps1"))) return d.FullName;
        return null;
    }

    static bool Up(string url)
    {
        try
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = 1000;
            using (var res = (HttpWebResponse)req.GetResponse()) return (int)res.StatusCode < 500;
        }
        catch (WebException e) { return e.Response != null; } // any HTTP answer = server is up
        catch { return false; }
    }

    static void Open(string url) { Process.Start(new ProcessStartInfo(url) { UseShellExecute = true }); }
}
