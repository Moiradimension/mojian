using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.IO;
using System.Net;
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
        private const int ServerPort = 3780;
        private static readonly string BaseUrl = "http://127.0.0.1:" + ServerPort;

        private static Process _nodeProc;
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

        private static bool EnsureServerRunning()
        {
            if (IsServerAlive()) return true;
            string serverJs = Path.Combine(_appDir, "server.mjs");
            if (!File.Exists(serverJs)) return false;

            string nodeExe = FindNodeExe();
            if (string.IsNullOrEmpty(nodeExe)) return false;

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
                _nodeProc = Process.Start(psi);
                _ownsNode = true;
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
            try
            {
                string body = HttpGet(BaseUrl + "/api/ping", 600);
                return body != null && body.Contains("\"mojian\"");
            }
            catch { return false; }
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
                    _nodeProc.Kill();
                    _nodeProc.WaitForExit(1500);
                }
            }
            catch { /* ignore */ }
        }
    }
}
