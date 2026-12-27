// AI-Toolkit DUAL tray launcher. Does Start-Dual.bat's job without a console: starts the server
// hidden, relaunches it after a Restart or a crash, and opens the app in its own window.
// Built by Build-Launcher.bat with the C# compiler that ships with Windows (C# 5 syntax only).
//
// Closing the app window, or this program dying, never stops the server or a training. Only
// Shutdown does, through the app's own shutdown (a training runs to its next checkpoint first).
using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Management;
using System.Net;
using System.Net.NetworkInformation;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Windows.Forms;

static class Program
{
    public const int Port = 8676;

    [DllImport("user32.dll")] static extern bool SetProcessDPIAware();

    [STAThread]
    static void Main()
    {
        SetProcessDPIAware();
        Application.EnableVisualStyles();

        string root = FindRoot(AppDomain.CurrentDomain.BaseDirectory);
        if (root == null)
        {
            MessageBox.Show("This program has to stay in the AI-Toolkit folder (dual\\AI-Toolkit-Dual.exe).\n\n" +
                "To start it from somewhere else, make a shortcut to it.", "AI-Toolkit", MessageBoxButtons.OK, MessageBoxIcon.Error);
            return;
        }

        // one launcher at a time: a second start only asks the first to show the window
        string id = "AITK-Dual-Launcher-" + Port;
        bool first;
        using (var mutex = new Mutex(true, id, out first))
        using (var showSignal = new EventWaitHandle(false, EventResetMode.AutoReset, id + "-show"))
        {
            if (!first) { showSignal.Set(); return; }
            Application.Run(new Launcher(root, showSignal));
            GC.KeepAlive(mutex);
        }
    }

    static string FindRoot(string dir)
    {
        for (var d = new DirectoryInfo(dir); d != null; d = d.Parent)
            if (File.Exists(Path.Combine(d.FullName, "ui", "package.json")) && Directory.Exists(Path.Combine(d.FullName, "dual")))
                return d.FullName.TrimEnd('\\');
        return null;
    }
}

enum State { Starting, Running, ShuttingDown, Stopped }

class Launcher : ApplicationContext
{
    static readonly string Base = "http://localhost:" + Program.Port;
    const int QuickExitSeconds = 20;   // a run shorter than this counts as a failed start
    const int MaxQuickExits = 3;
    const int TakeOverSeconds = 25;    // how long another supervisor gets to bring the server back

    readonly string root, uiDir, logPath, shutdownFlag, restartFlag;
    readonly EventWaitHandle showSignal;
    readonly NotifyIcon tray;
    readonly ToolStripMenuItem statusItem, openItem, startItem, restartItem, shutdownItem, exitItem;
    readonly Control ui = new Control();
    readonly Thread worker;

    volatile bool quitting;
    volatile bool openWhenUp = true;
    volatile bool startRequested;
    State state = State.Starting;

    public Launcher(string root, EventWaitHandle showSignal)
    {
        this.root = root;
        this.showSignal = showSignal;
        uiDir = Path.Combine(root, "ui");
        logPath = Path.Combine(root, "dual", "logs", "ai-toolkit.log");
        shutdownFlag = Path.Combine(root, ".dual_shutdown");
        restartFlag = Path.Combine(root, ".dual_restart");
        ui.CreateControl();
        var handle = ui.Handle; // made on this thread, so the worker can post to it

        statusItem = new ToolStripMenuItem("Starting...") { Enabled = false };
        openItem = Item("Open", delegate { ShowApp(); });
        openItem.Font = new Font(openItem.Font, FontStyle.Bold);
        startItem = Item("Start", delegate { openWhenUp = true; startRequested = true; });
        restartItem = Item("Restart", delegate { InBackground(Restart); });
        shutdownItem = Item("Shutdown", delegate { InBackground(Shutdown); });
        exitItem = Item("Exit", delegate { Quit(); });
        var menu = new ContextMenuStrip();
        menu.Items.AddRange(new ToolStripItem[] {
            statusItem, new ToolStripSeparator(), openItem, startItem, restartItem, shutdownItem,
            new ToolStripSeparator(), Item("View log", delegate { ViewLog(); }), exitItem });

        tray = new NotifyIcon {
            Icon = Icon.ExtractAssociatedIcon(Application.ExecutablePath), ContextMenuStrip = menu, Visible = true };
        tray.MouseClick += delegate(object s, MouseEventArgs e) { if (e.Button == MouseButtons.Left) ShowApp(); };
        Render("");

        worker = new Thread(Supervise) { IsBackground = true };
        worker.Start();
        new Thread(WaitForSecondStart) { IsBackground = true }.Start();
    }

    static ToolStripMenuItem Item(string text, EventHandler onClick) { return new ToolStripMenuItem(text, null, onClick); }

    // ------------------------------------------------------------------ supervision

    void Supervise()
    {
        try { SuperviseLoop(); }
        catch (Exception e) { Log("launcher error: " + e); Balloon("The launcher hit an error. Right-click > View log.", ToolTipIcon.Error); SetState(State.Stopped, ""); }
    }

    void SuperviseLoop()
    {
        Process child = null;
        DateTime childStart = DateTime.MinValue, downSince = DateTime.MinValue;
        int quickExits = 0;
        bool everUp = false, viaBat = false, shutdownSeen = false, failed = false;

        while (!quitting)
        {
            string phase = GetPhase(); // null = not answering
            bool up = phase != null;
            if (up)
            {
                everUp = true; failed = false; startRequested = false;
                downSince = DateTime.MinValue;
                shutdownSeen = phase == "requested" || phase == "waiting" || phase == "stopping";
                SetState(shutdownSeen ? State.ShuttingDown : State.Running, phase == "waiting" ? "waiting for the training's next checkpoint" : "");
                if (openWhenUp && !shutdownSeen) { openWhenUp = false; Post(OpenWindow); }
                Thread.Sleep(2000);
                continue;
            }
            if (downSince == DateTime.MinValue) downSince = DateTime.Now;

            // our own server process
            if (child != null)
            {
                if (!child.HasExited) { SetState(shutdownSeen ? State.ShuttingDown : State.Starting, ""); Thread.Sleep(700); continue; }
                double ran = (DateTime.Now - childStart).TotalSeconds;
                child.Dispose(); child = null;
                if (File.Exists(shutdownFlag)) { TryDelete(shutdownFlag); Log("shut down"); Quit(); return; }
                bool asked = File.Exists(restartFlag);
                TryDelete(restartFlag);
                quickExits = asked || ran >= QuickExitSeconds ? 0 : quickExits + 1;
                Log((asked ? "restart requested" : "server exited after " + (int)ran + "s") + "; relaunching");
                if (quickExits >= MaxQuickExits)
                {
                    failed = true;
                    Log("giving up after " + quickExits + " failed starts");
                    Balloon("AI-Toolkit couldn't start. Right-click the icon > View log to see why.", ToolTipIcon.Error);
                }
                else { SetState(State.Starting, ""); Thread.Sleep(2000); }
            }

            if (failed)
            {
                SetState(State.Stopped, "");
                if (!startRequested) { Thread.Sleep(500); continue; }
                failed = false; quickExits = 0;
            }

            // Start-Dual.bat / Rebuild-Dual.bat is looking after the server (or building it): leave it to it
            if (BatRunning())
            {
                viaBat = true;
                SetState(shutdownSeen ? State.ShuttingDown : State.Starting, "");
                Thread.Sleep(1500);
                continue;
            }
            // the .bat ends only after a shutdown, or when its window is closed: then we're done too
            if (viaBat && !startRequested) { Log("the .bat that ran the server has ended"); Quit(); return; }
            if (shutdownSeen && !startRequested) { TryDelete(shutdownFlag); Log("shut down"); Quit(); return; }
            // a server we didn't start went away: give whoever runs it time to bring it back
            if (everUp && childStart == DateTime.MinValue && !startRequested && (DateTime.Now - downSince).TotalSeconds < TakeOverSeconds)
            {
                SetState(State.Starting, "");
                Thread.Sleep(1000);
                continue;
            }

            startRequested = false; viaBat = false; shutdownSeen = false;
            string problem = Problem();
            if (problem != null) { failed = true; Log(problem); Balloon(problem, ToolTipIcon.Error); continue; }
            TryDelete(restartFlag); TryDelete(shutdownFlag);
            SetState(State.Starting, "");
            child = StartServer();
            childStart = DateTime.Now;
        }
    }

    string Problem()
    {
        if (!Directory.Exists(PythonDir())) return "The python_embeded_dual_v3 folder is missing next to the AI-Toolkit folder.";
        if (!Directory.Exists(Path.Combine(uiDir, ".next"))) return "The app hasn't been built yet. Run dual\\Rebuild-Dual.bat first.";
        return null;
    }

    string PythonDir() { return Path.Combine(Path.GetDirectoryName(root) ?? root, "python_embeded_dual_v3"); }

    Process StartServer()
    {
        Directory.CreateDirectory(Path.GetDirectoryName(logPath));
        try { if (File.Exists(logPath) && new FileInfo(logPath).Length > 5000000) { TryDelete(logPath + ".old"); File.Move(logPath, logPath + ".old"); } }
        catch (IOException) { }
        Log("starting the server");
        // cmd writes the log itself, so the server keeps running if this program goes away
        var psi = new ProcessStartInfo(Path.Combine(Environment.SystemDirectory, "cmd.exe"),
            "/d /s /c \"npm run start_dual >> \"" + logPath + "\" 2>&1\"") {
            WorkingDirectory = uiDir, UseShellExecute = false, CreateNoWindow = true };
        var env = psi.EnvironmentVariables; // same environment as Start-Dual.bat
        foreach (string name in new[] { "PYTHONPATH", "PYTHONHOME", "PYTHON", "PYTHONSTARTUP", "PYTHONUSERBASE", "PIP_CONFIG_FILE",
            "PIP_REQUIRE_VIRTUALENV", "VIRTUAL_ENV", "CONDA_PREFIX", "CONDA_DEFAULT_ENV", "PYENV_ROOT", "PYENV_VERSION" })
            env.Remove(name);
        env["GIT_LFS_SKIP_SMUDGE"] = "1";
        env["PATH"] = Path.Combine(Environment.SystemDirectory, "WindowsPowerShell\\v1.0") + ";" + PythonDir() + ";" +
            Path.Combine(PythonDir(), "Scripts") + ";" + env["PATH"];
        return Process.Start(psi);
    }

    // is this folder's Start-Dual.bat or Rebuild-Dual.bat running?
    bool BatRunning()
    {
        try
        {
            using (var search = new ManagementObjectSearcher("SELECT CommandLine FROM Win32_Process WHERE Name = 'cmd.exe'"))
            using (var found = search.Get())
                foreach (ManagementBaseObject p in found)
                {
                    string line = (p["CommandLine"] as string ?? "").Replace('/', '\\');
                    if (Regex.IsMatch(line, Regex.Escape(root + "\\dual\\") + "(Start|Rebuild)-Dual\\.bat", RegexOptions.IgnoreCase)) return true;
                }
        }
        catch (ManagementException e) { Log("could not list processes: " + e.Message); }
        return false;
    }

    // ------------------------------------------------------------------ the app's own API

    static string Request(string method, string path, int timeoutMs)
    {
        var r = (HttpWebRequest)WebRequest.Create(Base + path);
        r.Method = method; r.Timeout = timeoutMs; r.ReadWriteTimeout = timeoutMs; r.Proxy = null; r.KeepAlive = false;
        if (method == "POST") { r.ContentLength = 0; r.Headers["Origin"] = Base; } // the same origin as the app's page
        string token = Environment.GetEnvironmentVariable("AI_TOOLKIT_AUTH");
        if (!string.IsNullOrEmpty(token)) r.Headers["Authorization"] = "Bearer " + token;
        using (var res = r.GetResponse())
        using (var reader = new StreamReader(res.GetResponseStream(), Encoding.UTF8)) return reader.ReadToEnd();
    }

    // the shutdown phase ('idle' normally); null when the server isn't answering
    static string GetPhase()
    {
        // a refused connection takes Windows seconds to report, which looks like a busy server: check the port first
        if (!Array.Exists(IPGlobalProperties.GetIPGlobalProperties().GetActiveTcpListeners(), e => e.Port == Program.Port)) return null;
        try { var m = Regex.Match(Request("GET", "/api/system/shutdown", 4000), "\"phase\"\\s*:\\s*\"(\\w+)\""); return m.Success ? m.Groups[1].Value : "idle"; }
        catch (WebException e)
        {
            if (e.Status == WebExceptionStatus.Timeout) return "idle"; // busy, not gone
            var res = e.Response as HttpWebResponse;
            // the front server answers 502/503 while the app behind it is still starting
            return res != null && (int)res.StatusCode < 500 ? "idle" : null;
        }
        catch (IOException) { return null; }
    }

    void Restart()
    {
        try { openWhenUp = false; Request("GET", "/api/system/restart", 5000); SetState(State.Starting, ""); }
        catch (WebException e) { Tell("Couldn't restart: " + e.Message); }
    }

    void Shutdown()
    {
        try
        {
            string jobs = Request("GET", "/api/jobs?only_active=true", 5000);
            if (Regex.IsMatch(jobs, "\"status\"\\s*:\\s*\"(running|stopping)\"") && !Ask(
                "A job is running.\n\nA training keeps going until its next checkpoint, saves, and then AI-Toolkit closes. Other jobs stop now.\n\nShut down?")) return;
            Request("POST", "/api/system/shutdown", 5000);
        }
        catch (WebException e) { Tell("Couldn't shut down: " + e.Message); }
    }

    // ------------------------------------------------------------------ window

    void ShowApp()
    {
        if (state == State.Running || state == State.ShuttingDown) OpenWindow();
        else { openWhenUp = true; if (state == State.Stopped) startRequested = true; }
    }

    delegate bool EnumProc(IntPtr hwnd, IntPtr l);
    [DllImport("user32.dll")] static extern bool EnumWindows(EnumProc cb, IntPtr l);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowText(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassName(IntPtr h, StringBuilder s, int n);
    [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
    [DllImport("user32.dll")] static extern bool IsIconic(IntPtr h);
    [DllImport("user32.dll")] static extern bool ShowWindow(IntPtr h, int cmd);
    [DllImport("user32.dll")] static extern bool SetForegroundWindow(IntPtr h);

    // the app's own window: the page's title alone (a normal browser window adds the browser's name)
    static IntPtr FindAppWindow()
    {
        IntPtr hit = IntPtr.Zero;
        EnumWindows(delegate(IntPtr h, IntPtr l) {
            if (!IsWindowVisible(h)) return true;
            var cls = new StringBuilder(64); GetClassName(h, cls, 64);
            if (cls.ToString() != "Chrome_WidgetWin_1") return true;
            var title = new StringBuilder(256); GetWindowText(h, title, 256);
            if (!Regex.IsMatch(title.ToString(), "^(AI Toolkit - )?Ostris - AI Toolkit$")) return true;
            hit = h; return false;
        }, IntPtr.Zero);
        return hit;
    }

    void OpenWindow()
    {
        IntPtr h = FindAppWindow();
        if (h != IntPtr.Zero) { if (IsIconic(h)) ShowWindow(h, 9); SetForegroundWindow(h); return; }
        string browser = AppBrowser();
        try { if (browser != null) Process.Start(browser, "--app=" + Base + "/"); else Process.Start(Base); }
        catch (Exception e) { Tell("Couldn't open a window: " + e.Message + "\n\nThe app is at " + Base); }
    }

    // Chrome, else Edge: both can show a page as an app window. null = neither, use the default browser
    static string AppBrowser()
    {
        foreach (string exe in new[] { "chrome.exe", "msedge.exe" })
            foreach (var hive in new[] { Microsoft.Win32.Registry.CurrentUser, Microsoft.Win32.Registry.LocalMachine })
                using (var key = hive.OpenSubKey("SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\" + exe))
                {
                    string path = key == null ? null : key.GetValue(null) as string;
                    if (path != null && File.Exists(path.Trim('"'))) return path.Trim('"');
                }
        return null;
    }

    void WaitForSecondStart()
    {
        while (!quitting) if (showSignal.WaitOne(1000)) Post(ShowApp);
    }

    // ------------------------------------------------------------------ tray

    void SetState(State s, string detail) { Post(delegate { if (state == s && (tray.Tag as string) == detail) return; state = s; Render(detail); }); }

    void Render(string detail)
    {
        tray.Tag = detail;
        string text = state == State.Running ? "Running" : state == State.Starting ? "Starting..." : state == State.ShuttingDown ? "Shutting down" : "Stopped";
        statusItem.Text = detail.Length > 0 ? text + ": " + detail : text;
        tray.Text = "AI-Toolkit: " + text;
        openItem.Enabled = state != State.Stopped;
        startItem.Visible = exitItem.Visible = state == State.Stopped;
        restartItem.Enabled = shutdownItem.Enabled = state == State.Running;
        Log("state: " + statusItem.Text);
    }

    void ViewLog()
    {
        if (File.Exists(logPath)) Process.Start("notepad.exe", "\"" + logPath + "\"");
        else Tell("There's no log yet. It starts when this launcher starts the server; until then the messages are in the .bat window.");
    }

    void Balloon(string text, ToolTipIcon icon) { Post(delegate { tray.ShowBalloonTip(8000, "AI-Toolkit", text, icon); }); }
    void Tell(string text) { Post(delegate { MessageBox.Show(text, "AI-Toolkit", MessageBoxButtons.OK, MessageBoxIcon.Information); }); }
    bool Ask(string text) { return (DialogResult)ui.Invoke(new Func<DialogResult>(delegate { return MessageBox.Show(text, "AI-Toolkit", MessageBoxButtons.OKCancel, MessageBoxIcon.Warning); })) == DialogResult.OK; }

    void Post(Action a) { if (!quitting) try { ui.BeginInvoke(a); } catch (InvalidOperationException) { } }
    static void InBackground(Action a) { ThreadPool.QueueUserWorkItem(delegate { a(); }); }
    static void TryDelete(string path) { try { File.Delete(path); } catch (IOException) { } catch (UnauthorizedAccessException) { } }

    // the launcher's own lines go to a separate file: cmd holds the server's log open while it runs
    void Log(string line)
    {
        try
        {
            string path = Path.Combine(root, "dual", "logs", "launcher.log");
            Directory.CreateDirectory(Path.GetDirectoryName(path));
            lock (showSignal) File.AppendAllText(path, DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + line + Environment.NewLine);
        }
        catch (IOException) { } catch (UnauthorizedAccessException) { }
    }

    void Quit()
    {
        Post(delegate { quitting = true; tray.Visible = false; tray.Dispose(); ExitThread(); });
    }
}
