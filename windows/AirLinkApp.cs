using System;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

[assembly: AssemblyTitle("轻传 AirLink")]
[assembly: AssemblyDescription("轻量化局域网与无网热点无损互传及无线文件管理软件")]
[assembly: AssemblyProduct("轻传 AirLink")]
[assembly: AssemblyVersion("1.6.0.0")]
[assembly: AssemblyFileVersion("1.6.0.0")]

namespace AirLinkDesktop
{
    internal static class Program
    {
        private const int DefaultPort = 52384;
        private static Mutex _singleInstanceMutex;
        private static Process _engineProcess;
        private static NotifyIcon _trayIcon;
        private static int _activePort = DefaultPort;
        private static string _appDir;
        private static bool _multiMode;

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            _appDir = AppDomain.CurrentDomain.BaseDirectory;
            _multiMode = Array.Exists(args, a => a.Equals("--multi", StringComparison.OrdinalIgnoreCase));

            if (!_multiMode)
            {
                bool createdNew;
                _singleInstanceMutex = new Mutex(true, "Local\\AirLinkTransferWindowsApp_v1", out createdNew);
                if (!createdNew)
                {
                    // Already running: just open the UI window for the running instance
                    int runningPort = DetectRunningPort(DefaultPort);
                    OpenAppWindow("http://127.0.0.1:" + runningPort);
                    return;
                }
            }

            if (!StartEngine(args))
            {
                MessageBox.Show(
                    "未能启动轻传核心引擎（airlink-engine.exe）。请确认安装包文件完整。",
                    "轻传 AirLink",
                    MessageBoxButtons.OK,
                    MessageBoxIcon.Error
                );
                return;
            }

            // Wait for engine to bind HTTP port (up to 8 seconds)
            int detected = WaitForEngineReady(_multiMode ? 52385 : DefaultPort, 8000);
            if (detected > 0) _activePort = detected;

            SetupTray();
            OpenAppWindow("http://127.0.0.1:" + _activePort);

            Application.ApplicationExit += delegate { StopEngine(); };
            Application.Run();
        }

        private static bool StartEngine(string[] userArgs)
        {
            string engineExe = Path.Combine(_appDir, "airlink-engine.exe");
            string fileName;
            string arguments;

            if (File.Exists(engineExe))
            {
                fileName = engineExe;
                arguments = BuildEngineArgs(userArgs);
            }
            else
            {
                // Fallback for running directly from source tree
                string script = Path.GetFullPath(Path.Combine(_appDir, "..", "..", "server", "index.mjs"));
                if (!File.Exists(script)) return false;
                fileName = "node.exe";
                arguments = "\"" + script + "\" " + BuildEngineArgs(userArgs);
            }

            var psi = new ProcessStartInfo
            {
                FileName = fileName,
                Arguments = arguments,
                WorkingDirectory = _appDir,
                UseShellExecute = false,
                CreateNoWindow = true,
                WindowStyle = ProcessWindowStyle.Hidden,
                RedirectStandardOutput = true,
                RedirectStandardError = true,
                StandardOutputEncoding = Encoding.UTF8
            };

            try
            {
                _engineProcess = new Process { StartInfo = psi, EnableRaisingEvents = true };
                _engineProcess.OutputDataReceived += (s, e) =>
                {
                    if (string.IsNullOrEmpty(e.Data)) return;
                    // Parse "AIRLINK_PORT=52384" emitted by SEA engine
                    if (e.Data.StartsWith("AIRLINK_PORT=", StringComparison.Ordinal))
                    {
                        int p;
                        if (int.TryParse(e.Data.Substring("AIRLINK_PORT=".Length).Trim(), out p) && p > 0)
                        {
                            _activePort = p;
                        }
                    }
                };
                _engineProcess.Start();
                _engineProcess.BeginOutputReadLine();
                _engineProcess.BeginErrorReadLine();
                return true;
            }
            catch
            {
                return false;
            }
        }

        private static string BuildEngineArgs(string[] userArgs)
        {
            var sb = new StringBuilder();
            if (_multiMode)
            {
                string extraDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "AirLink",
                    "peer-" + Process.GetCurrentProcess().Id
                );
                sb.Append("--port 52386 --name \"Windows 节点-2\" --data-dir \"" + extraDir + "\" ");
            }
            foreach (var a in userArgs)
            {
                if (a.Equals("--multi", StringComparison.OrdinalIgnoreCase)) continue;
                sb.Append(a.Contains(" ") ? ("\"" + a + "\" ") : (a + " "));
            }
            return sb.ToString().Trim();
        }

        private static int DetectRunningPort(int startPort)
        {
            for (int p = startPort; p < startPort + 10; p++)
            {
                if (PingPort(p)) return p;
            }
            return startPort;
        }

        private static int WaitForEngineReady(int startPort, int timeoutMs)
        {
            var sw = Stopwatch.StartNew();
            while (sw.ElapsedMilliseconds < timeoutMs)
            {
                if (_activePort > 0 && PingPort(_activePort)) return _activePort;
                for (int p = startPort; p < startPort + 6; p++)
                {
                    if (PingPort(p)) return p;
                }
                if (_engineProcess != null && _engineProcess.HasExited) break;
                Thread.Sleep(120);
            }
            return _activePort;
        }

        private static bool PingPort(int port)
        {
            try
            {
                var req = (HttpWebRequest)WebRequest.Create("http://127.0.0.1:" + port + "/api/v1/info");
                req.Timeout = 400;
                req.Method = "GET";
                using (var resp = (HttpWebResponse)req.GetResponse())
                {
                    return resp.StatusCode == HttpStatusCode.OK;
                }
            }
            catch
            {
                return false;
            }
        }

        private static void SetupTray()
        {
            Icon appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath) ?? SystemIcons.Application;
            var menu = new ContextMenuStrip();

            var openItem = new ToolStripMenuItem("打开轻传主界面");
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            openItem.Click += (s, e) => OpenAppWindow("http://127.0.0.1:" + _activePort);
            menu.Items.Add(openItem);

            var recvItem = new ToolStripMenuItem("打开无损接收文件夹");
            recvItem.Click += (s, e) => OpenReceiveFolder();
            menu.Items.Add(recvItem);

            var hotspotItem = new ToolStripMenuItem("打开 Windows 移动热点设置");
            hotspotItem.Click += (s, e) =>
            {
                try { Process.Start(new ProcessStartInfo("ms-settings:network-mobilehotspot") { UseShellExecute = true }); } catch { }
            };
            menu.Items.Add(hotspotItem);

            menu.Items.Add(new ToolStripSeparator());

            var exitItem = new ToolStripMenuItem("退出轻传 AirLink");
            exitItem.Click += (s, e) =>
            {
                if (_trayIcon != null) _trayIcon.Visible = false;
                StopEngine();
                Application.Exit();
            };
            menu.Items.Add(exitItem);

            _trayIcon = new NotifyIcon
            {
                Icon = appIcon,
                Text = "轻传 AirLink · 运行中 (端口 " + _activePort + ")",
                ContextMenuStrip = menu,
                Visible = true
            };
            _trayIcon.DoubleClick += (s, e) => OpenAppWindow("http://127.0.0.1:" + _activePort);
            _trayIcon.ShowBalloonTip(
                2200,
                "轻传 AirLink 已在后台就绪",
                "关闭窗口后仍可在托盘保持无线文件服务，右键图标可随时退出。",
                ToolTipIcon.Info
            );
        }

        private static void OpenReceiveFolder()
        {
            string dl = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.UserProfile),
                "Downloads",
                "AirLink 轻传接收"
            );
            try
            {
                Directory.CreateDirectory(dl);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + dl + "\"") { UseShellExecute = true });
            }
            catch { }
        }

        private static void OpenAppWindow(string url)
        {
            string[] candidates =
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe"
            };
            string profileDir = Path.Combine(
                Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                "AirLink",
                "WindowProfile_v2"
            );
            foreach (string browser in candidates)
            {
                if (File.Exists(browser))
                {
                    try
                    {
                        Process.Start(new ProcessStartInfo
                        {
                            FileName = browser,
                            Arguments = "--app=" + url + " --window-size=1220,800 --user-data-dir=\"" + profileDir + "\"",
                            UseShellExecute = false
                        });
                        return;
                    }
                    catch { }
                }
            }
            try
            {
                Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
            }
            catch { }
        }

        private static void StopEngine()
        {
            try
            {
                if (_engineProcess != null && !_engineProcess.HasExited)
                {
                    _engineProcess.Kill();
                    _engineProcess.WaitForExit(2000);
                }
            }
            catch { }
            try
            {
                if (_singleInstanceMutex != null)
                {
                    _singleInstanceMutex.ReleaseMutex();
                    _singleInstanceMutex.Dispose();
                    _singleInstanceMutex = null;
                }
            }
            catch { }
        }
    }
}
