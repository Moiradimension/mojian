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
        private static int _reportedPort;
        private static readonly long StartedAt = DateTimeOffset.UtcNow.ToUnixTimeMilliseconds();
        private static string BaseUrl { get { return "http://127.0.0.1:" + _serverPort; } }

        private static Process _nodeProc;
        private static IntPtr _jobHandle = IntPtr.Zero;
        private static bool _ownsNode;
        private static NotifyIcon _tray;
        private static Form _uiControl;
        private static readonly Dictionary<int, string> LocalTokens = new Dictionary<int, string>();
        private static string _appDir;
        private static string _profileDir;
        private static string _mirrorDir;
        private static string _browserExe;
        private static ToolStripMenuItem _autostartItem;
        private static EventWaitHandle _showEvent;
        private static string _lastBeamId = null;
        private static string _handledUpdateId = "";
        private static volatile bool _exiting;

        [STAThread]
        private static void Main(string[] args)
        {
            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);

            bool startInTray = false;
            SetPreferredPort(Environment.GetEnvironmentVariable("MOJIAN_PREFERRED_PORT"));
            for (int i = 0; i < args.Length; i++)
            {
                if (string.Equals(args[i], "--tray", StringComparison.OrdinalIgnoreCase))
                    startInTray = true;
                else if (string.Equals(args[i], "--preferred-port", StringComparison.OrdinalIgnoreCase) && i + 1 < args.Length)
                    SetPreferredPort(args[i + 1]);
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

                _uiControl = new Form { ShowInTaskbar = false, TopMost = true, Opacity = 0, StartPosition = FormStartPosition.CenterScreen };
                // Create the handle here so Invoke always targets the STA thread.
                IntPtr uiHandle = _uiControl.Handle;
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
                _uiControl.Dispose();
            }
        }

        private static void SetPreferredPort(string value)
        {
            int port;
            if (int.TryParse(value, out port) && port >= 3780 && port <= 3790)
                _serverPort = port;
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

        private static string UpdateLogPath
        {
            get { return Path.Combine(Path.GetTempPath(), "mojian-update.log"); }
        }

        private static void LogUpdate(string msg)
        {
            try
            {
                string line = "[" + DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss") + "] [launcher] " + msg + Environment.NewLine;
                File.AppendAllText(UpdateLogPath, line, new UTF8Encoding(false));
            }
            catch { /* never fail on logging */ }
        }

        private static string ReadConfiguredMirrorUrl(Dictionary<string, object> statusDict)
        {
            string mirror = GetDictStr(statusDict, "updateMirrorUrl", "").Trim().TrimEnd('/');
            if (string.IsNullOrEmpty(mirror))
            {
                try
                {
                    string cfgPath = Path.Combine(_appDir, "data", "config.json");
                    if (File.Exists(cfgPath))
                    {
                        var cfg = Json.Deserialize<Dictionary<string, object>>(File.ReadAllText(cfgPath, Encoding.UTF8));
                        mirror = GetDictStr(cfg, "updateMirrorUrl", "").Trim().TrimEnd('/');
                    }
                }
                catch { /* optional */ }
            }
            if (string.IsNullOrEmpty(mirror)) return "";
            try
            {
                var u = new Uri(mirror);
                if (!string.Equals(u.Scheme, "https", StringComparison.OrdinalIgnoreCase)) return "";
                return mirror;
            }
            catch { return ""; }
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
                            object puObj;
                            if (dict.TryGetValue("pendingUpdate", out puObj) && puObj is Dictionary<string, object>)
                            {
                                var pu = (Dictionary<string, object>)puObj;
                                string puId = GetDictStr(pu, "id");
                                if (!string.IsNullOrEmpty(puId) && puId != _handledUpdateId)
                                {
                                    _handledUpdateId = puId;
                                    string zipPath = GetDictStr(pu, "zipPath");
                                    string sha = GetDictStr(pu, "sha256");
                                    string scriptPath = GetDictStr(pu, "scriptPath", Path.Combine(_appDir, "更新桌面端.ps1"));
                                    int port = _serverPort;
                                    object pObj;
                                    if (pu.TryGetValue("port", out pObj) && pObj != null)
                                    {
                                        int parsedP;
                                        if (int.TryParse(Convert.ToString(pObj), out parsedP) && parsedP > 0) port = parsedP;
                                    }
                                    bool cleanupZip = true;
                                    object czObj;
                                    if (pu.TryGetValue("cleanupZip", out czObj) && czObj is bool) cleanupZip = (bool)czObj;
                                    if (TriggerBreakawayUpdaterAndExit(scriptPath, zipPath, sha, port, cleanupZip))
                                    {
                                        return;
                                    }
                                }
                            }
                        }
                    }
                }
                catch { /* ignore transient offline ticks */ }
                for (int i = 0; i < 6 && !_exiting; i++) Thread.Sleep(500);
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

        private const int SW_RESTORE = 9;
        private delegate bool EnumWindowsProc(IntPtr hWnd, IntPtr lParam);

        [DllImport("user32.dll")]
        private static extern bool EnumWindows(EnumWindowsProc callback, IntPtr lParam);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetWindowText(IntPtr hWnd, StringBuilder text, int length);
        [DllImport("user32.dll", CharSet = CharSet.Unicode)]
        private static extern int GetClassName(IntPtr hWnd, StringBuilder name, int length);
        [DllImport("user32.dll")]
        private static extern bool IsWindowVisible(IntPtr hWnd);
        [DllImport("user32.dll")]
        private static extern bool ShowWindow(IntPtr hWnd, int command);
        [DllImport("user32.dll")]
        private static extern bool SetForegroundWindow(IntPtr hWnd);

        private static bool FocusExistingAppWindow()
        {
            IntPtr found = IntPtr.Zero;
            var buffer = new StringBuilder(256);
            EnumWindows((hWnd, unused) =>
            {
                if (!IsWindowVisible(hWnd) || GetWindowText(hWnd, buffer, buffer.Capacity) == 0) return true;
                // Ignore editors, Explorer and ordinary browser tabs with a browser suffix.
                if (buffer.ToString() != "墨笺") return true;
                if (GetClassName(hWnd, buffer, buffer.Capacity) == 0 ||
                    !buffer.ToString().StartsWith("Chrome_WidgetWin_", StringComparison.Ordinal)) return true;
                found = hWnd;
                return false;
            }, IntPtr.Zero);
            if (found == IntPtr.Zero) return false;
            ShowWindow(found, SW_RESTORE);
            SetForegroundWindow(found);
            return true;
        }

        private static void OpenAppWindow(string pathAndQuery = "/?desktop=1")
        {
            try
            {
                if (!EnsureServerRunning()) return;
                if (pathAndQuery == "/?desktop=1" && FocusExistingAppWindow()) return;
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
                    Dictionary<string, object> statusDict = null;
                    try
                    {
                        string stRaw = HttpGet(BaseUrl + "/api/desktop-status", 2000);
                        if (!string.IsNullOrEmpty(stRaw)) statusDict = Json.Deserialize<Dictionary<string, object>>(stRaw);
                    }
                    catch { /* fallback to config.json */ }

                    string mirrorUrl = ReadConfiguredMirrorUrl(statusDict);
                    string mirrorHost = "";
                    if (!string.IsNullOrEmpty(mirrorUrl))
                    {
                        try { mirrorHost = new Uri(mirrorUrl).Host.ToLowerInvariant(); } catch { mirrorUrl = ""; }
                    }

                    string checkUrl = BaseUrl + "/api/check-update?force=1";
                    if (!string.IsNullOrEmpty(mirrorUrl))
                    {
                        checkUrl += "&mirror=" + Uri.EscapeDataString(mirrorUrl);
                    }
                    LogUpdate("Tray CheckDesktopUpdate start: " + checkUrl);
                    string raw = HttpGet(checkUrl, 12000);
                    var dict = Json.Deserialize<Dictionary<string, object>>(raw);
                    object huObj;
                    bool hasUpdate = dict != null && dict.TryGetValue("hasUpdate", out huObj) && huObj is bool && (bool)huObj;
                    string cur = GetDictStr(dict, "currentVersion", "?");
                    string latest = GetDictStr(dict, "latestVersion", cur);
                    string htmlUrl = GetDictStr(dict, "htmlUrl", "https://github.com/Moiradimension/mojian/releases/latest");
                    string winUrl = "";
                    string winSha = "";
                    object winObj;
                    if (dict != null && dict.TryGetValue("winAsset", out winObj) && winObj is Dictionary<string, object>)
                    {
                        var wd = (Dictionary<string, object>)winObj;
                        winUrl = GetDictStr(wd, "url");
                        winSha = GetDictStr(wd, "sha256");
                    }
                    if (!hasUpdate)
                    {
                        ShowTip("已是最新版本", "当前桌面端 v" + cur + "。");
                        return;
                    }
                    string prompt = "发现墨笺新版本 v" + latest + "（当前 v" + cur + "）。\n\n"
                        + "点「是」立即自动下载校验并重启更新（自动备份 data/，不丢稿件）；\n"
                        + "点「否」打开 GitHub 下载页面；\n"
                        + "点「取消」暂不更新。";
                    DialogResult choice = (DialogResult)_uiControl.Invoke(new Func<DialogResult>(() =>
                    {
                        _uiControl.Show();
                        try
                        {
                            SetForegroundWindow(_uiControl.Handle);
                            return MessageBox.Show(_uiControl, prompt, "墨笺 · 发现新版本",
                                MessageBoxButtons.YesNoCancel, MessageBoxIcon.Information);
                        }
                        finally { _uiControl.Hide(); }
                    }));
                    if (choice == DialogResult.No)
                    {
                        Process.Start(new ProcessStartInfo(htmlUrl) { UseShellExecute = true });
                    }
                    else if (choice == DialogResult.Yes)
                    {
                        if (string.IsNullOrEmpty(winUrl))
                        {
                            Process.Start(new ProcessStartInfo(htmlUrl) { UseShellExecute = true });
                            return;
                        }
                        bool hasSha64 = System.Text.RegularExpressions.Regex.IsMatch(winSha ?? "", "^[a-fA-F0-9]{64}$");
                        bool useMirror = !string.IsNullOrEmpty(mirrorHost) && hasSha64;
                        if (!string.IsNullOrEmpty(mirrorHost) && !hasSha64)
                        {
                            LogUpdate("Mirror configured (" + mirrorHost + ") but sha256 missing; refusing insecure mirror auto-update.");
                        }
                        ShowTip("正在准备自动更新", "正在后台下载并校验 v" + latest + " 更新包…");
                        var reqBody = new Dictionary<string, object>
                        {
                            { "url", winUrl },
                            { "version", latest },
                            { "sha256", winSha },
                            { "allowMirror", useMirror },
                            { "mirrorHost", useMirror ? mirrorHost : "" },
                        };
                        try
                        {
                            LogUpdate("POST /api/apply-desktop-update v" + latest + " allowMirror=" + useMirror + " url=" + winUrl);
                            string applyRaw = HttpPostJson(BaseUrl + "/api/apply-desktop-update", Json.Serialize(reqBody), 130000);
                            var applyDict = Json.Deserialize<Dictionary<string, object>>(applyRaw);
                            object okObj;
                            bool ok = applyDict != null && applyDict.TryGetValue("ok", out okObj) && okObj is bool && (bool)okObj;
                            if (!ok)
                            {
                                string err = GetDictStr(applyDict, "error", "未知错误");
                                LogUpdate("apply-desktop-update returned error: " + err);
                                ShowTip("自动更新未成功", err + "，已打开下载页。");
                                Process.Start(new ProcessStartInfo(htmlUrl) { UseShellExecute = true });
                            }
                            else
                            {
                                LogUpdate("apply-desktop-update ok; waiting for breakaway trigger.");
                                ShowTip("校验通过，正在重启更新", "墨笺将自动退出并在几秒后重启到 v" + latest + "。");
                            }
                        }
                        catch (Exception ex)
                        {
                            LogUpdate("apply-desktop-update exception: " + ex.Message);
                            ShowTip("自动更新失败", ex.Message + "，正在打开下载页…");
                            Process.Start(new ProcessStartInfo(htmlUrl) { UseShellExecute = true });
                        }
                    }
                }
                catch (Exception ex)
                {
                    LogUpdate("CheckDesktopUpdate exception: " + ex.Message);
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

        // Win32 Job Object with KILL_ON_JOB_CLOSE + BREAKAWAY_OK so:
        // 1) node.exe never becomes an orphan if 墨笺.exe crashes or is killed;
        // 2) 更新桌面端.ps1 can cleanly break away via CREATE_BREAKAWAY_FROM_JOB and survive exit to replace 墨笺.exe!
        private const int JobObjectExtendedLimitInformation = 9;
        private const uint JOB_OBJECT_LIMIT_BREAKAWAY_OK = 0x00000800;
        private const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
        private const uint CREATE_NEW_CONSOLE = 0x00000010;
        private const uint CREATE_BREAKAWAY_FROM_JOB = 0x01000000;

        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        private struct STARTUPINFO
        {
            public int cb;
            public string lpReserved;
            public string lpDesktop;
            public string lpTitle;
            public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
            public short wShowWindow, cbReserved2;
            public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError;
        }

        [StructLayout(LayoutKind.Sequential)]
        private struct PROCESS_INFORMATION
        {
            public IntPtr hProcess, hThread;
            public int dwProcessId, dwThreadId;
        }

        [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
        private static extern bool CreateProcess(
            string lpApplicationName,
            StringBuilder lpCommandLine,
            IntPtr lpProcessAttributes,
            IntPtr lpThreadAttributes,
            bool bInheritHandles,
            uint dwCreationFlags,
            IntPtr lpEnvironment,
            string lpCurrentDirectory,
            ref STARTUPINFO lpStartupInfo,
            out PROCESS_INFORMATION lpProcessInformation
        );

        private static bool LaunchBreakawayProcess(string exePath, string args, string workDir, out int win32Error, out string fallbackError)
        {
            win32Error = 0;
            fallbackError = "";
            try
            {
                var si = new STARTUPINFO();
                si.cb = Marshal.SizeOf(typeof(STARTUPINFO));
                PROCESS_INFORMATION pi;
                var cmd = new StringBuilder("\"" + exePath + "\" " + args);
                bool ok = CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false,
                    CREATE_BREAKAWAY_FROM_JOB | CREATE_NEW_CONSOLE, IntPtr.Zero, workDir, ref si, out pi);
                if (ok)
                {
                    CloseHandle(pi.hThread);
                    CloseHandle(pi.hProcess);
                    return true;
                }
                win32Error = Marshal.GetLastWin32Error();
                LogUpdate("CreateProcess breakaway failed, Win32Error=" + win32Error);
            }
            catch (Exception ex)
            {
                win32Error = Marshal.GetLastWin32Error();
                LogUpdate("CreateProcess breakaway exception: " + ex.Message + " Win32Error=" + win32Error);
            }
            try
            {
                Process.Start(new ProcessStartInfo
                {
                    FileName = exePath,
                    Arguments = args,
                    WorkingDirectory = workDir,
                    UseShellExecute = true,
                });
                LogUpdate("Fallback Process.Start succeeded.");
                return true;
            }
            catch (Exception ex)
            {
                fallbackError = ex.Message;
                LogUpdate("Fallback Process.Start failed: " + ex.Message);
                return false;
            }
        }

        private static bool TriggerBreakawayUpdaterAndExit(string scriptPath, string zipPath, string sha256, int port, bool cleanupZip)
        {
            try
            {
                scriptPath = Path.GetFullPath(scriptPath);
                string expectedScript = Path.GetFullPath(Path.Combine(_appDir, "更新桌面端.ps1"));
                if (!string.Equals(scriptPath, expectedScript, StringComparison.OrdinalIgnoreCase) ||
                    !File.Exists(scriptPath) || (File.GetAttributes(scriptPath) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("不允许的更新脚本路径: " + scriptPath);

                zipPath = Path.GetFullPath(zipPath);
                string tempRoot = Path.GetFullPath(Path.GetTempPath()).TrimEnd(Path.DirectorySeparatorChar) + Path.DirectorySeparatorChar;
                if (!zipPath.StartsWith(tempRoot, StringComparison.OrdinalIgnoreCase) ||
                    !zipPath.EndsWith(".zip", StringComparison.OrdinalIgnoreCase) ||
                    zipPath.IndexOf(':', tempRoot.Length) >= 0 || !File.Exists(zipPath))
                    throw new InvalidDataException("不允许的更新包路径: " + zipPath);
                // GetFullPath normalizes '..' but does not resolve links or junctions.
                for (string path = zipPath; path.Length >= tempRoot.Length; path = Path.GetDirectoryName(path))
                {
                    if ((File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                        throw new InvalidDataException("更新包路径包含重解析点: " + path);
                }
                if (!string.IsNullOrEmpty(sha256) && !System.Text.RegularExpressions.Regex.IsMatch(sha256, @"\A[a-fA-F0-9]{64}\z"))
                    throw new InvalidDataException("无效的 SHA-256 参数");
            }
            catch (Exception ex)
            {
                LogUpdate("拒绝启动更新: " + ex.Message);
                return false;
            }
            int selfPid = Process.GetCurrentProcess().Id;
            string psArgs = "-NoProfile -ExecutionPolicy Bypass -File \"" + scriptPath + "\""
                + " -ZipPath \"" + zipPath + "\""
                + " -Port " + port
                + " -WaitPid " + selfPid;
            if (!string.IsNullOrEmpty(sha256)) psArgs += " -ExpectedSha256 \"" + sha256 + "\"";
            if (cleanupZip) psArgs += " -CleanupZip";
            string psExe = Path.Combine(Environment.SystemDirectory, @"WindowsPowerShell\v1.0\powershell.exe");
            if (!File.Exists(psExe)) psExe = "powershell.exe";
            LogUpdate("Launching updater: " + psExe + " " + psArgs);
            int win32Err;
            string fbErr;
            bool launched = LaunchBreakawayProcess(psExe, psArgs, _appDir, out win32Err, out fbErr);
            if (!launched)
            {
                string msg = "未能启动桌面更新脚本 更新桌面端.ps1。\n"
                    + "Win32 错误码: " + win32Err + "\n"
                    + (string.IsNullOrEmpty(fbErr) ? "" : ("回退启动错误: " + fbErr + "\n"))
                    + "日志文件: " + UpdateLogPath + "\n\n当前程序未退出，你的稿件不受影响。";
                LogUpdate("ABORT exit because updater launch failed.");
                try
                {
                    MessageBox.Show(msg, "墨笺 · 更新启动失败", MessageBoxButtons.OK, MessageBoxIcon.Error);
                }
                catch { ShowTip("更新启动失败", "请查看日志：" + UpdateLogPath); }
                return false;
            }
            LogUpdate("Updater launched successfully; exiting launcher.");
            _exiting = true;
            try
            {
                Cleanup();
                Environment.Exit(0);
            }
            catch { Application.Exit(); }
            return true;
        }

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
                        info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE | JOB_OBJECT_LIMIT_BREAKAWAY_OK;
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
                listener = new TcpListener(IPAddress.Any, port);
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
            if (!TryEnsureServerRunning(localVer)) return false;
            if (_reportedPort == _serverPort) return true;
            try
            {
                var status = new {
                    pid = Process.GetCurrentProcess().Id,
                    port = _serverPort,
                    version = localVer,
                    startedAt = StartedAt
                };
                string tempDir = Environment.GetEnvironmentVariable("TEMP") ?? Path.GetTempPath();
                File.WriteAllText(Path.Combine(tempDir, "mojian-desktop-port.json"),
                    Json.Serialize(status), new UTF8Encoding(false));
                _reportedPort = status.port;
            }
            catch (Exception ex) { LogUpdate("无法写入桌面端口信息: " + ex.Message); }
            return true;
        }

        private static bool TryEnsureServerRunning(string localVer)
        {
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

            // A preferred port may be busy after an update, including when 3780 is free again.
            int chosenPort = _serverPort;
            if (!IsPortFree(chosenPort))
            {
                int[] fallbacks = { 3780, 3782, 3783, 3784, 3785, 3786, 3787, 3788, 3789, 3790 };
                foreach (int cand in fallbacks)
                {
                    if (cand == _serverPort) continue;
                    string v;
                    if (TryPingMojian(cand, out v))
                    {
                        if (!string.IsNullOrEmpty(localVer) && !string.Equals(localVer, v, StringComparison.OrdinalIgnoreCase))
                            continue;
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
                psi.EnvironmentVariables["MOJIAN_DESKTOP_MANAGED"] = "1";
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
            req.AllowAutoRedirect = false;
            req.Timeout = timeoutMs;
            req.ReadWriteTimeout = timeoutMs;
            using (var resp = (HttpWebResponse)req.GetResponse())
            using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
            {
                return sr.ReadToEnd();
            }
        }

        private static string GetLocalCsrfToken(int port)
        {
            lock (LocalTokens)
            {
                string token;
                if (LocalTokens.TryGetValue(port, out token)) return token;
                string raw = HttpGet("http://127.0.0.1:" + port + "/api/local-session", 2000);
                token = GetDictStr(Json.Deserialize<Dictionary<string, object>>(raw), "localToken");
                if (string.IsNullOrWhiteSpace(token)) throw new InvalidDataException("缺少本机会话令牌");
                LocalTokens[port] = token;
                return token;
            }
        }

        private static string HttpPostJson(string url, string jsonBody, int timeoutMs = 3000)
        {
            var uri = new Uri(url);
            bool local = uri.Host == "127.0.0.1" || string.Equals(uri.Host, "localhost", StringComparison.OrdinalIgnoreCase);
            byte[] data = Encoding.UTF8.GetBytes(string.IsNullOrEmpty(jsonBody) ? "{}" : jsonBody);
            for (int attempt = 0; ; attempt++)
            {
                var req = (HttpWebRequest)WebRequest.Create(uri);
                req.Method = "POST";
                req.ContentType = "application/json; charset=utf-8";
                req.Timeout = timeoutMs;
                req.ReadWriteTimeout = timeoutMs;
                req.ContentLength = data.Length;
                if (local)
                {
                    req.AllowAutoRedirect = false;
                    req.Headers["X-Mojian-Local-Token"] = GetLocalCsrfToken(uri.Port);
                }
                try
                {
                    using (var os = req.GetRequestStream()) os.Write(data, 0, data.Length);
                    using (var resp = (HttpWebResponse)req.GetResponse())
                    using (var sr = new StreamReader(resp.GetResponseStream(), Encoding.UTF8))
                    {
                        return sr.ReadToEnd();
                    }
                }
                catch (WebException ex)
                {
                    using (var response = ex.Response as HttpWebResponse)
                    {
                        if (!local || response == null || response.StatusCode != HttpStatusCode.Forbidden) throw;
                        lock (LocalTokens) LocalTokens.Remove(uri.Port);
                        if (attempt != 0) throw;
                    }
                }
            }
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
