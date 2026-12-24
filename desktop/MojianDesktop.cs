using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Web.Script.Serialization;
using System.Windows.Forms;
using Microsoft.Win32;

namespace MoJianDesktop
{
    internal static class Program
    {
        private const string MutexName = @"Local\MoJianDesktopMutex";
        private const string ShowEventName = @"Local\MoJianDesktopShowEvent";
        private const string RunRegPath = @"Software\Microsoft\Windows\CurrentVersion\Run";
        private const string RunRegName = "MoJianSync";
        private static int _serverPort = 3780;
        private static string BaseUrl { get { return "http://127.0.0.1:" + _serverPort; } }

        private static Process _nodeProc;
        private static IntPtr _jobHandle = IntPtr.Zero;
        private static bool _ownsNode;
        private static NotifyIcon _tray;
        private static string _appDir;
        private static string _profileDir;
        private static string _mirrorDir;
        private static string _browserExe;
        private static ToolStripMenuItem _autostartItem;
        private static EventWaitHandle _showEvent;
        private static string _lastBeamId = null;
        private static volatile bool _exiting;

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool startInTray = false;
            foreach (string a in args)
            {
                if (string.Equals(a, "--tray", StringComparison.OrdinalIgnoreCase))
                    startInTray = true;
            }

            bool createdNew;
            using (var mutex = new Mutex(true, MutexName, out createdNew))
            {
                if (!createdNew)
                {
                    try
                    {
                        using (var ev = EventWaitHandle.OpenExisting(ShowEventName))
                        {
                            ev.Set();
                        }
                    }
                    catch { /* ignore */ }
                    return;
                }

                _showEvent = new EventWaitHandle(false, EventResetMode.AutoReset, ShowEventName);
                _appDir = AppDomain.CurrentDomain.BaseDirectory.TrimEnd('\\');
                _mirrorDir = Path.Combine(_appDir, "data", "作品文件");
                _profileDir = Path.Combine(
                    Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),
                    "MoJian",
                    "DesktopProfile"
                );
                _browserExe = FindChromiumBrowser();

                if (!EnsureServerRunning())
                {
                    MessageBox.Show(
                        "未能启动墨笺本地同步服务，请确认已安装 Node.js 18+ 且当前目录存在 server.mjs。",
                        "墨笺",
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                    return;
                }

                SetupTray();

                var listener = new Thread(ListenForShowSignal);
                listener.IsBackground = true;
                listener.Start();

                var beamWatcher = new Thread(WatchIncomingBeams);
                beamWatcher.IsBackground = true;
                beamWatcher.Start();

                if (!startInTray)
                {
                    OpenAppWindow();
                }
                else
                {
                    ShowTip("墨笺已在后台运行", "局域网同步与手机自动发现已就绪，点击托盘图标打开。");
                }

                Application.ApplicationExit += (s, e) => Cleanup();
                Application.Run();
            }
        }

        private static void ListenForShowSignal()
        {
            while (!_exiting)
            {
                try
                {
                    if (_showEvent.WaitOne(500) && !_exiting)
                    {
                        OpenAppWindow();
                    }
                }
                catch { break; }
            }
        }

        private static readonly JavaScriptSerializer Json = new JavaScriptSerializer { MaxJsonLength = 8 * 1024 * 1024 };

        private static string GetDictStr(Dictionary<string, object> d, string key, string fallback = "")
        {
            object v;
            if (d != null && d.TryGetValue(key, out v) && v != null) return Convert.ToString(v);
            return fallback;
        }

        private static void WatchIncomingBeams()
        {
            while (!_exiting)
            {
                try
                {
                    string raw = HttpGet(BaseUrl + "/api/desktop-status", 1500);
                    if (!string.IsNullOrEmpty(raw))
                    {
                        var dict = Json.Deserialize<Dictionary<string, object>>(raw);
                        object okVal;
                        bool isOk = dict != null && dict.TryGetValue("ok", out okVal) && okVal is bool && (bool)okVal;
                        if (isOk)
                        {
                            string id = GetDictStr(dict, "latestBeamId");
                            string devId = GetDictStr(dict, "latestBeamDeviceId");
                            string dev = GetDictStr(dict, "latestBeamDevice", "手机");
                            string txt = GetDictStr(dict, "latestBeamText").Replace("\r", "").Replace("\n", " ");
                            if (_lastBeamId == null)
                            {
                                _lastBeamId = id; // seed initial state without spamming on launch
                            }
                            else if (!string.IsNullOrEmpty(id) && id != _lastBeamId)
                            {
                                _lastBeamId = id;
                                if (!string.Equals(devId, "desktop-tray", StringComparison.OrdinalIgnoreCase))
                                {
                                    string preview = txt.Length > 48 ? txt.Substring(0, 48) + "…" : txt;
                                    ShowTip("收到快传 · " + dev, preview);
                                }
                            }
                        }
                    }
                }
                catch { /* ignore transient offline ticks */ }
                for (int i = 0; i < 10 && !_exiting; i++) Thread.Sleep(500);
            }
        }

        private static void SetupTray()
        {
            Icon appIcon = null;
            try
            {
                string icoPath = Path.Combine(_appDir, "desktop", "mojian.ico");
                if (File.Exists(icoPath)) appIcon = new Icon(icoPath);
                else appIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
            }
            catch { appIcon = SystemIcons.Application; }

            var menu = new ContextMenuStrip();
            var openItem = new ToolStripMenuItem("打开墨笺", null, (s, e) => OpenAppWindow());
            openItem.Font = new Font(openItem.Font, FontStyle.Bold);
            menu.Items.Add(openItem);
            menu.Items.Add(new ToolStripMenuItem("打开最近章节", null, (s, e) => OpenAppWindow("/?desktop=1&open=latest")));
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("发送剪贴板到手机快传", null, (s, e) => SendClipboardBeam()));
            menu.Items.Add(new ToolStripMenuItem("复制手机连接地址与 PIN", null, (s, e) => CopyLanConnectInfo()));
            menu.Items.Add(new ToolStripMenuItem("打开文稿镜像目录 (TXT)", null, (s, e) => OpenMirrorFolder()));
            menu.Items.Add(new ToolStripMenuItem("检查桌面更新", null, (s, e) => CheckDesktopUpdate()));
            menu.Items.Add(new ToolStripSeparator());
            _autostartItem = new ToolStripMenuItem("开机自动静默同步", null, (s, e) => ToggleAutostart());
            _autostartItem.Checked = IsAutostartEnabled();
            menu.Items.Add(_autostartItem);
            menu.Items.Add(new ToolStripSeparator());
            menu.Items.Add(new ToolStripMenuItem("彻底退出墨笺", null, (s, e) => ExitApp()));

            _tray = new NotifyIcon
            {
                Icon = appIcon,
                Text = "墨笺 · 写作与局域网同步",
                ContextMenuStrip = menu,
                Visible = true,
            };
            _tray.MouseDoubleClick += (s, e) =>
            {
                if (e.Button == MouseButtons.Left) OpenAppWindow();
            };
            _tray.BalloonTipClicked += (s, e) => OpenAppWindow();
        }

        private static void OpenAppWindow(string pathAndQuery = "/?desktop=1")
        {
            try
            {
                if (!EnsureServerRunning()) return;
                string url = BaseUrl + pathAndQuery;
                if (!string.IsNullOrEmpty(_browserExe))
                {
                    Directory.CreateDirectory(_profileDir);
                    var psi = new ProcessStartInfo
                    {
                        FileName = _browserExe,
                        Arguments = "--app=\"" + url + "\" --user-data-dir=\"" + _profileDir + "\" --no-first-run --no-default-browser-check",
                        UseShellExecute = false,
                    };
                    Process.Start(psi);
                }
                else
                {
                    Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
                }
            }
            catch (Exception ex)
            {
                ShowTip("打开窗口失败", ex.Message);
            }
        }

        private static void SendClipboardBeam()
        {
            try
            {
                string text = "";
                if (Clipboard.ContainsText()) text = (Clipboard.GetText() ?? "").Trim();
                if (string.IsNullOrEmpty(text))
                {
                    ShowTip("剪贴板为空", "先在电脑上复制文字或链接，再点「发送剪贴板到手机快传」。");
                    return;
                }
                var body = new Dictionary<string, object>
                {
                    { "text", text },
                    { "deviceLabel", Environment.MachineName + " · 电脑托盘" },
                    { "deviceId", "desktop-tray" },
                };
                HttpPostJson(BaseUrl + "/api/beam", Json.Serialize(body));
                string preview = text.Length > 36 ? text.Substring(0, 36) + "…" : text;
                ShowTip("已发送至手机快传板", preview);
            }
            catch (Exception ex)
            {
                ShowTip("快传失败", ex.Message);
            }
        }

        private static void CopyLanConnectInfo()
        {
            try
            {
                string raw = HttpGet(BaseUrl + "/api/info", 2000);
                var dict = Json.Deserialize<Dictionary<string, object>>(raw);
                string url = BaseUrl;
                object lanObj;
                if (dict != null && dict.TryGetValue("lanUrls", out lanObj))
                {
                    var arr = lanObj as System.Collections.ArrayList;
                    if (arr != null && arr.Count > 0)
                    {
                        var first = arr[0] as Dictionary<string, object>;
                        string u = GetDictStr(first, "url");
                        if (!string.IsNullOrEmpty(u)) url = u;
                    }
                }
                string pin = GetDictStr(dict, "pairPin", "----");
                string text = url + "  (PIN: " + pin + ")";
                Clipboard.SetText(text);
                ShowTip("已复制手机连接信息", text);
            }
            catch (Exception ex)
            {
                ShowTip("获取连接信息失败", ex.Message);
            }
        }

        private static void CheckDesktopUpdate()
        {
            new Thread(() =>
            {
                try
                {
                    string raw = HttpGet(BaseUrl + "/api/check-update?force=1", 9000);
                    var dict = Json.Deserialize<Dictionary<string, object>>(raw);
                    object huObj;
                    bool hasUpdate = dict != null && dict.TryGetValue("hasUpdate", out huObj) && huObj is bool && (bool)huObj;
                    string cur = GetDictStr(dict, "currentVersion", "?");
                    string latest = GetDictStr(dict, "latestVersion", cur);
                    string htmlUrl = GetDictStr(dict, "htmlUrl", "https://github.com/Moiradimension/mojian/releases/latest");
                    if (hasUpdate)
                    {
                        ShowTip("发现新版本 v" + latest, "当前 v" + cur + "，正在打开下载页面…");
                        Process.Start(new ProcessStartInfo(htmlUrl) { UseShellExecute = true });
                    }
                    else
                    {
                        ShowTip("已是最新版本", "当前桌面端 v" + cur + "。");
                    }
                }
                catch (Exception ex)
                {
                    ShowTip("检查更新失败", ex.Message);
                }
            }) { IsBackground = true }.Start();
        }

        private static void OpenMirrorFolder()
        {
            try
            {
                Directory.CreateDirectory(_mirrorDir);
                Process.Start(new ProcessStartInfo("explorer.exe", "\"" + _mirrorDir + "\"") { UseShellExecute = true });
            }
            catch (Exception ex)
            {
                ShowTip("打开目录失败", ex.Message);
            }
        }

        private static bool IsAutostartEnabled()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegPath, false))
                {
                    var val = key != null ? key.GetValue(RunRegName) as string : null;
                    return !string.IsNullOrEmpty(val);
                }
            }
            catch { return false; }
        }

        private static void ToggleAutostart()
        {
            try
            {
                using (var key = Registry.CurrentUser.OpenSubKey(RunRegPath, true))
                {
                    if (key == null) return;
                    if (IsAutostartEnabled())
                    {
                        key.DeleteValue(RunRegName, false);
                        _autostartItem.Checked = false;
                        ShowTip("墨笺", "已关闭开机自动静默同步。");
                    }
                    else
                    {
                        string cmd = "\"" + Application.ExecutablePath + "\" --tray";
                        key.SetValue(RunRegName, cmd);
                        _autostartItem.Checked = true;
                        ShowTip("墨笺", "已开启开机静默同步（仅驻留托盘）。");
                    }
                }
            }
            catch (Exception ex)
            {
                ShowTip("设置失败", ex.Message);
            }
        }

        // Win32 Job Object with KILL_ON_JOB_CLOSE so node.exe never becomes an orphan if 墨笺.exe crashes or is killed
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;

        [StructLayout(LayoutKind.Sequential)]
        private struct IO_COUNTERS
        {
            public ulong ReadOperationCount;
            public ulong WriteOperationCount;
            public ulong OtherOperationCount;
            public ulong ReadTransferCount;
            public ulong WriteTransferCount;
            public ulong OtherTransferCount;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_BASIC_LIMIT_INFORMATION
        {
            public long PerProcessUserTimeLimit;
            public long PerJobUserTimeLimit;
            public uint LimitFlags;
            public UIntPtr MinimumWorkingSetSize;
            public UIntPtr MaximumWorkingSetSize;
            public uint ActiveProcessLimit;
            public UIntPtr Affinity;
            public uint PriorityClass;
            public uint SchedulingClass;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct JOBOBJECT_EXTENDED_LIMIT_INFORMATION
        {
            public JOBOBJECT_BASIC_LIMIT_INFORMATION BasicLimitInformation;
            public IO_COUNTERS IoInfo;
            public UIntPtr ProcessMemoryLimit;
            public UIntPtr JobMemoryLimit;
            public UIntPtr PeakProcessMemoryUsed;
            public UIntPtr PeakJobMemoryUsed;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern IntPtr CreateJobObject(IntPtr lpJobAttributes, string lpName);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool SetInformationJobObject(IntPtr hJob, int infoType, IntPtr lpJobObjectInfo, uint cbJobObjectInfoLength);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool AssignProcessToJobObject(IntPtr hJob, IntPtr hProcess);

        [DllImport("kernel32.dll", SetLastError = true)]
        private static extern bool CloseHandle(IntPtr hObject);

        private static void AttachChildToKillJob(Process proc)
        {
            try
            {
                if (_jobHandle == IntPtr.Zero)
                {
                    _jobHandle = CreateJobObject(IntPtr.Zero, null);
                    if (_jobHandle != IntPtr.Zero)
                    {
                        var info = new JOBOBJECT_EXTENDED_LIMIT_INFORMATION();
                        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
                        int length = Marshal.SizeOf(typeof(JOBOBJECT_EXTENDED_LIMIT_INFORMATION));
                        IntPtr ptr = Marshal.AllocHGlobal(length);
                        try
                        {
                            Marshal.StructureToPtr(info, ptr, false);
                            SetInformationJobObject(_jobHandle, JobObjectExtendedLimitInformation, ptr, (uint)length);
                        }
                        finally
                        {
                            Marshal.FreeHGlobal(ptr);
                        }
                    }
                }
                if (_jobHandle != IntPtr.Zero && proc != null && !proc.HasExited)
                {
                    AssignProcessToJobObject(_jobHandle, proc.Handle);
                }
            }
            catch { /* best-effort */ }
        }

        private static string GetLocalPackageVersion()
        {
            try
            {
                string pkg = Path.Combine(_appDir, "package.json");
                if (!File.Exists(pkg)) return "";
                var dict = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(pkg, Encoding.UTF8));
                return GetDictStr(dict, "version", "");
            }
            catch { return ""; }
        }

        private static bool TryPingMojian(int port, out string version)
        {
            version = "";
            try
            {
                string body = HttpGet("http://127.0.0.1:" + port + "/api/ping", 600);
                if (body == null || !body.Contains("\"mojian\"")) return false;
                var dict = Json.Deserialize<Dictionary<string, object>>(body);
                version = GetDictStr(dict, "version", "");
                return true;
            }
            catch { return false; }
        }

        private static bool IsPortFree(int port)
        {
            TcpListener listener = null;
            try
            {
                listener = new TcpListener(IPAddress.Loopback, port);
                listener.Start();
                return true;
            }
            catch { return false; }
            finally
            {
                if (listener != null) { try { listener.Stop(); } catch { } }
            }
        }

        private static bool EnsureServerRunning()
        {
            string localVer = GetLocalPackageVersion();
            string runningVer;
            if (TryPingMojian(_serverPort, out runningVer))
            {
                if (string.IsNullOrEmpty(localVer) || string.IsNullOrEmpty(runningVer) || string.Equals(localVer, runningVer, StringComparison.OrdinalIgnoreCase))
                {
                    return true;
                }
                // Version mismatch (stale background node server after update): gracefully shut it down and restart!
                try { HttpPostJson("http://127.0.0.1:" + _serverPort + "/api/shutdown", "{}"); } catch { }
                for (int w = 0; w < 20; w++)
                {
                    Thread.Sleep(150);
                    string dummy;
                    if (!TryPingMojian(_serverPort, out dummy)) break;
                }
            }

            string serverJs = Path.Combine(_appDir, "server.mjs");
            if (!File.Exists(serverJs)) return false;

            string nodeExe = FindNodeExe();
            if (string.IsNullOrEmpty(nodeExe)) return false;

            // Choose port 3780 if free; otherwise fall back to 3782..3790 if another app occupies 3780
            int chosenPort = _serverPort;
            if (!IsPortFree(chosenPort))
            {
                int[] fallbacks = { 3782, 3783, 3784, 3785, 3786, 3787, 3788, 3789, 3790 };
                foreach (int cand in fallbacks)
                {
                    string v;
                    if (TryPingMojian(cand, out v))
                    {
                        _serverPort = cand;
                        return true;
                    }
                    if (IsPortFree(cand))
                    {
                        chosenPort = cand;
                        break;
                    }
                }
            }
            _serverPort = chosenPort;

            try
            {
                var psi = new ProcessStartInfo
                {
                    FileName = nodeExe,
                    Arguments = "\"" + serverJs + "\"",
                    WorkingDirectory = _appDir,
                    CreateNoWindow = true,
                    UseShellExecute = false,
                    WindowStyle = ProcessWindowStyle.Hidden,
                };
                psi.EnvironmentVariables["PORT"] = _serverPort.ToString();
                _nodeProc = Process.Start(psi);
                _ownsNode = true;
                AttachChildToKillJob(_nodeProc);
            }
            catch { return false; }

            for (int i = 0; i < 40; i++)
            {
                if (IsServerAlive()) return true;
                Thread.Sleep(150);
            }
            return IsServerAlive();
        }

        private static bool IsServerAlive()
        {
            string dummy;
            return TryPingMojian(_serverPort, out dummy);
        }

        private static string HttpGet(string url, int timeoutMs)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        private static void HttpPostJson(string url, string jsonBody)
        {
            var req = (HttpWebRequest)WebRequest.Create(url);
            req.Method = "POST";
            req.ContentType = "application/json; charset=utf-8";
            req.Timeout = 3000;
            byte[] data = Encoding.UTF8.GetBytes(jsonBody);
            req.ContentLength = data.Length;
            using (var os = req.GetRequestStream()) os.Write(data, 0, data.Length);
            using (var resp = (HttpWebResponse)req.GetResponse()) { /* drain */ }
        }

        private static string FindNodeExe()
        {
            string[] candidates =
            {
                @"C:\Program Files\nodejs\node.exe",
                @"C:\Program Files (x86)\nodejs\node.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Programs\nodejs\node.exe"),
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            foreach (string dir in pathEnv.Split(';'))
            {
                try
                {
                    string trimmed = dir.Trim();
                    if (trimmed.Length == 0) continue;
                    string p = Path.Combine(trimmed, "node.exe");
                    if (File.Exists(p)) return p;
                }
                catch { /* ignore invalid PATH entry */ }
            }
            return null;
        }

        private static string FindChromiumBrowser()
        {
            string[] candidates =
            {
                @"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
                @"C:\Program Files\Google\Chrome\Application\chrome.exe",
                @"C:\Program Files (x86)\Google\Chrome\Application\chrome.exe",
                Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), @"Google\Chrome\Application\chrome.exe"),
            };
            foreach (string c in candidates)
            {
                if (File.Exists(c)) return c;
            }
            return null;
        }

        private static void ShowTip(string title, string text)
        {
            try
            {
                if (_tray != null) _tray.ShowBalloonTip(2600, title, text, ToolTipIcon.Info);
            }
            catch { /* ignore */ }
        }

        private static void ExitApp()
        {
            _exiting = true;
            Cleanup();
            Application.Exit();
        }

        private static void Cleanup()
        {
            try
            {
                if (_tray != null)
                {
                    _tray.Visible = false;
                    _tray.Dispose();
                    _tray = null;
                }
            }
            catch { /* ignore */ }

            try
            {
                if (_ownsNode && _nodeProc != null && !_nodeProc.HasExited)
                {
                    try { HttpPostJson(BaseUrl + "/api/shutdown", "{}"); } catch { }
                    if (!_nodeProc.WaitForExit(1500))
                    {
                        _nodeProc.Kill();
                        _nodeProc.WaitForExit(1500);
                    }
                }
            }
            catch { /* ignore */ }

            try
            {
                if (_jobHandle != IntPtr.Zero)
                {
                    CloseHandle(_jobHandle);
                    _jobHandle = IntPtr.Zero;
                }
            }
            catch { /* ignore */ }
        }
    }
}
