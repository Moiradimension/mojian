package com.mojian.notes;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.content.pm.Signature;
import android.database.Cursor;
import android.graphics.Color;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.ConnectivityManager;
import android.net.LinkAddress;
import android.net.LinkProperties;
import android.net.Network;
import android.net.NetworkCapabilities;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Environment;
import android.os.Handler;
import android.os.Looper;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.security.keystore.KeyGenParameterSpec;
import android.security.keystore.KeyProperties;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.util.Base64;
import android.view.HapticFeedbackConstants;
import android.view.View;
import android.view.Window;
import android.view.WindowInsets;
import android.view.WindowInsetsController;
import android.view.WindowManager;
import android.view.inputmethod.InputMethodManager;
import android.webkit.JavascriptInterface;
import android.webkit.RenderProcessGoneDetail;
import android.webkit.ValueCallback;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.FrameLayout;
import android.widget.Toast;
import android.window.OnBackInvokedCallback;
import android.window.OnBackInvokedDispatcher;

import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.Inet4Address;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.InterfaceAddress;
import java.net.NetworkInterface;
import java.net.Socket;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.security.MessageDigest;
import java.text.SimpleDateFormat;
import java.util.ArrayList;
import java.util.Date;
import java.util.Enumeration;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Set;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import org.json.JSONArray;
import org.json.JSONObject;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;
import javax.net.ssl.HostnameVerifier;
import javax.net.ssl.HttpsURLConnection;
import javax.net.ssl.SSLSocket;
import javax.net.ssl.SSLSocketFactory;

public class MainActivity extends Activity {
    private static final String ASSET_HOST = "appassets.androidplatform.net";
    private static final String START_URL = "https://" + ASSET_HOST + "/index.html";
    private static final int FILE_CHOOSER_REQ = 4001;
    private static final int BACKUP_DIR_REQ = 4002;
    private static final String SAF_PREFS = "mojian_saf";
    private static final String SAF_URI_KEY = "tree_uri";

    private FrameLayout rootLayout;
    private WebView webView;
    private ValueCallback<Uri[]> filePathCallback;
    private boolean pageLoaded = false;
    private String pendingDeepLink = null;
    private String pendingShareSubject = null;
    private String pendingShareText = null;
    private CancellationSignal bioCancel = null;
    private final AtomicBoolean lanDiscovering = new AtomicBoolean(false);
    private final Object ttsLock = new Object();
    private static final int TTS_IDLE = 0, TTS_INITING = 1, TTS_READY = 2, TTS_FAILED = 3;
    private volatile int ttsState = TTS_IDLE;
    private TextToSpeech tts = null;
    private boolean ttsReady = false;
    private String pendingTtsText = null;
    private float pendingTtsRate = 1.0f;
    private final ExecutorService safExecutor = Executors.newSingleThreadExecutor();

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);

        int uiNight = getResources().getConfiguration().uiMode & android.content.res.Configuration.UI_MODE_NIGHT_MASK;
        int initBg = uiNight == android.content.res.Configuration.UI_MODE_NIGHT_YES
                ? Color.parseColor("#181817") : Color.parseColor("#F7F5F0");
        rootLayout = new FrameLayout(this);
        rootLayout.setBackgroundColor(initBg);
        webView = new WebView(this);
        webView.setBackgroundColor(initBg);
        rootLayout.addView(webView, new FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
        ));

        // Edge-to-edge WindowInsets applied to the PARENT FrameLayout (never directly on WebView)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            getWindow().setDecorFitsSystemWindows(false);
            rootLayout.setOnApplyWindowInsetsListener((v, insets) -> {
                android.graphics.Insets sys = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                );
                android.graphics.Insets ime = insets.getInsets(WindowInsets.Type.ime());
                int bottom = Math.max(sys.bottom, ime.bottom);
                v.setPadding(sys.left, sys.top, sys.right, bottom);
                return WindowInsets.CONSUMED;
            });
        } else {
            rootLayout.setFitsSystemWindows(true);
        }

        setContentView(rootLayout);

        WebSettings settings = webView.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(true);
        settings.setTextZoom(100);
        settings.setCacheMode(WebSettings.LOAD_DEFAULT);

        webView.addJavascriptInterface(new AndroidBridge(), "AndroidBridge");
        webView.setWebViewClient(new MojianWebViewClient());
        webView.setWebChromeClient(new MojianChromeClient());

        // Predictive back callback for Android 13+ / HyperOS 4
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            getOnBackInvokedDispatcher().registerOnBackInvokedCallback(
                    OnBackInvokedDispatcher.PRIORITY_DEFAULT,
                    new MojianBackCallback()
            );
        }

        captureIntentData(getIntent());

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        } else {
            webView.loadUrl(START_URL);
        }
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        captureIntentData(intent);
        deliverPendingIfReady();
    }

    @Override
    protected void onDestroy() {
        if (bioCancel != null) {
            try { bioCancel.cancel(); } catch (Exception ignored) {}
            bioCancel = null;
        }
        synchronized (ttsLock) {
            releaseTtsLocked(TTS_IDLE);
        }
        try { safExecutor.shutdownNow(); } catch (Exception ignored) {}
        if (webView != null) {
            try {
                if (rootLayout != null) rootLayout.removeView(webView);
                webView.stopLoading();
                webView.setWebChromeClient(null);
                webView.setWebViewClient(null);
                webView.destroy();
            } catch (Exception ignored) {}
            webView = null;
        }
        super.onDestroy();
    }

    private void captureIntentData(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action) && "text/plain".equals(intent.getType())) {
            String txt = intent.getStringExtra(Intent.EXTRA_TEXT);
            String subj = intent.getStringExtra(Intent.EXTRA_SUBJECT);
            if (txt != null && !txt.trim().isEmpty()) {
                pendingShareSubject = subj == null ? "" : subj;
                pendingShareText = txt;
            }
            return;
        }
        Uri data = intent.getData();
        if (data != null && "mojian".equalsIgnoreCase(data.getScheme())) {
            pendingDeepLink = data.toString();
        }
    }

    private void deliverPendingIfReady() {
        if (!pageLoaded || webView == null) return;
        if (pendingDeepLink != null) {
            String url = pendingDeepLink;
            pendingDeepLink = null;
            String escaped = jsQuote(url);
            webView.evaluateJavascript(
                    "(function(){if(window.__mojianDeepLink){window.__mojianDeepLink(" + escaped + ");}else{window.__pendingMojianDeepLink=" + escaped + ";}})()",
                    null
            );
        }
        if (pendingShareText != null) {
            String subj = pendingShareSubject == null ? "" : pendingShareSubject;
            String txt = pendingShareText;
            pendingShareSubject = null;
            pendingShareText = null;
            String js = "(function(){if(window.__mojianShareText){window.__mojianShareText("
                    + jsQuote(subj) + "," + jsQuote(txt) + ");}else{window.__pendingMojianShare={subject:"
                    + jsQuote(subj) + ",text:" + jsQuote(txt) + "};}})()";
            webView.evaluateJavascript(js, null);
        }
    }

    private static String jsQuote(String s) {
        if (s == null) return "null";
        StringBuilder sb = new StringBuilder("\"");
        for (int i = 0; i < s.length(); i++) {
            char c = s.charAt(i);
            switch (c) {
                case '\\': sb.append("\\\\"); break;
                case '"': sb.append("\\\""); break;
                case '\n': sb.append("\\n"); break;
                case '\r': sb.append("\\r"); break;
                case '\t': sb.append("\\t"); break;
                case '\u2028': sb.append("\\u2028"); break;
                case '\u2029': sb.append("\\u2029"); break;
                default: sb.append(c);
            }
        }
        sb.append("\"");
        return sb.toString();
    }

    private void evalJs(String script) {
        runOnUiThread(() -> {
            if (isDestroyed() || isFinishing() || webView == null) return;
            try { webView.evaluateJavascript(script, null); } catch (Exception ignored) {}
        });
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        super.onSaveInstanceState(outState);
        if (webView != null) webView.saveState(outState);
    }

    @Override
    protected void onActivityResult(int requestCode, int resultCode, Intent data) {
        if (requestCode == FILE_CHOOSER_REQ) {
            if (filePathCallback != null) {
                Uri[] results = null;
                if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                    results = new Uri[]{data.getData()};
                }
                filePathCallback.onReceiveValue(results);
                filePathCallback = null;
            }
            return;
        }
        if (requestCode == BACKUP_DIR_REQ) {
            if (resultCode == RESULT_OK && data != null && data.getData() != null) {
                Uri treeUri = data.getData();
                try {
                    int flags = data.getFlags()
                            & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
                    if (flags == 0) {
                        flags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
                    }
                    getContentResolver().takePersistableUriPermission(treeUri, flags);
                    getSharedPreferences(SAF_PREFS, Context.MODE_PRIVATE)
                            .edit()
                            .putString(SAF_URI_KEY, treeUri.toString())
                            .apply();
                    String label = formatTreeUriLabel(treeUri);
                    evalJs("window.__mojianBackupDirChanged && window.__mojianBackupDirChanged(" + jsQuote(label) + ")");
                } catch (Exception e) {
                    Toast.makeText(this, "无法持久化目录权限：" + e.getMessage(), Toast.LENGTH_LONG).show();
                }
            }
            return;
        }
        super.onActivityResult(requestCode, resultCode, data);
    }

    private String getSavedTreeUriStr() {
        return getSharedPreferences(SAF_PREFS, Context.MODE_PRIVATE).getString(SAF_URI_KEY, "");
    }

    private static String formatTreeUriLabel(Uri uri) {
        if (uri == null) return "";
        try {
            String id = DocumentsContract.getTreeDocumentId(uri);
            if (id != null && !id.isEmpty()) {
                return id.replace("primary:", "内部存储/");
            }
        } catch (Exception ignored) {}
        String last = uri.getLastPathSegment();
        return last == null ? uri.toString() : last;
    }

    private Uri findChildDocument(Uri treeUri, String parentDocId, String name) throws IOException {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] proj = new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor c = getContentResolver().query(childrenUri, proj, null, null, null)) {
            if (c == null) throw new IOException("无法读取备份目录");
            while (c.moveToNext()) {
                if (name.equals(c.getString(1))) {
                    String docId = c.getString(0);
                    return DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                }
            }
        }
        return null;
    }

    // A provider can report success on flush but commit only part of the file on close.
    private void writeVerifiedSafDocument(Uri destination, InputStream source) throws Exception {
        byte[] buffer = new byte[16384];
        MessageDigest sha = MessageDigest.getInstance("SHA-256");
        try (InputStream in = source) {
            if (in == null || destination == null) throw new IOException("无法打开备份文件");
            try (OutputStream out = getContentResolver().openOutputStream(destination, "wt")) {
                if (out == null) throw new IOException("无法写入备份文件");
                int n;
                while ((n = in.read(buffer)) != -1) {
                    out.write(buffer, 0, n);
                    sha.update(buffer, 0, n);
                }
                out.flush();
            }
        }
        byte[] expected = sha.digest();
        try (InputStream check = getContentResolver().openInputStream(destination)) {
            if (check == null) throw new IOException("无法读取备份文件");
            int n;
            while ((n = check.read(buffer)) != -1) sha.update(buffer, 0, n);
        }
        if (!MessageDigest.isEqual(expected, sha.digest())) throw new IOException("备份写入校验失败");
    }

    private boolean writeSafFile(String relPath, String content, String mimeType) {
        String uriStr = getSavedTreeUriStr();
        if (uriStr == null || uriStr.isEmpty()) return false;
        try {
            Uri treeUri = Uri.parse(uriStr);
            String curDocId = DocumentsContract.getTreeDocumentId(treeUri);
            String cleaned = relPath.replace('\\', '/').replaceAll("^/+", "");
            String[] parts = cleaned.split("/");
            if (parts.length == 0) return false;

            for (int i = 0; i < parts.length - 1; i++) {
                String seg = parts[i].trim().replaceAll("[\\\\/:*?\"<>|]", "_");
                if (seg.isEmpty()) continue;
                Uri existing = findChildDocument(treeUri, curDocId, seg);
                if (existing != null) {
                    curDocId = DocumentsContract.getDocumentId(existing);
                } else {
                    Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, curDocId);
                    Uri created = DocumentsContract.createDocument(
                            getContentResolver(), parentUri, DocumentsContract.Document.MIME_TYPE_DIR, seg
                    );
                    if (created == null) return false;
                    curDocId = DocumentsContract.getDocumentId(created);
                }
            }

            String fileName = parts[parts.length - 1].trim().replaceAll("[\\\\/:*?\"<>|]", "_");
            if (fileName.isEmpty()) fileName = "mojian-backup.txt";
            Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, curDocId);
            Uri fileUri = findChildDocument(treeUri, curDocId, fileName);
            byte[] bytes = (content == null ? "" : content).getBytes(StandardCharsets.UTF_8);
            boolean json = fileName.toLowerCase(Locale.US).endsWith(".json");
            if (json && bytes.length == 0) return false;
            Uri temp = DocumentsContract.createDocument(getContentResolver(), parentUri,
                    "application/octet-stream", fileName + ".tmp");
            if (temp == null || temp.equals(fileUri)) return false;
            boolean keepTemp = false;
            try {
                writeVerifiedSafDocument(temp, new ByteArrayInputStream(bytes));
                Uri backup = null;
                if (fileUri == null) {
                    Uri renamed = null;
                    try {
                        renamed = DocumentsContract.renameDocument(getContentResolver(), temp, fileName);
                    } catch (Exception ignored) {
                        // Providers without rename support need a separate final document.
                    }
                    if (renamed != null) {
                        keepTemp = true; // Some providers retain the same document ID after rename.
                        return true;
                    }
                    fileUri = DocumentsContract.createDocument(getContentResolver(), parentUri,
                            mimeType == null ? "text/plain" : mimeType, fileName);
                    if (fileUri == null || fileUri.equals(temp)) return false;
                } else if (json) {
                    backup = findChildDocument(treeUri, curDocId, fileName + ".bak");
                    if (backup == null) {
                        backup = DocumentsContract.createDocument(getContentResolver(), parentUri,
                                "application/octet-stream", fileName + ".bak");
                    }
                    if (backup == null || backup.equals(fileUri) || backup.equals(temp)) return false;
                    writeVerifiedSafDocument(backup, getContentResolver().openInputStream(fileUri));
                }
                try {
                    writeVerifiedSafDocument(fileUri, new ByteArrayInputStream(bytes));
                    return true;
                } catch (Exception failure) {
                    // Keep the staged copy for recovery even if restoring the previous JSON fails.
                    keepTemp = true;
                    if (backup != null) {
                        writeVerifiedSafDocument(fileUri, getContentResolver().openInputStream(backup));
                    }
                    return false;
                }
            } finally {
                if (!keepTemp) {
                    try { DocumentsContract.deleteDocument(getContentResolver(), temp); } catch (Exception ignored) {}
                }
            }
        } catch (Exception e) {
            return false;
        }
    }

    private void handleBackAction() {
        if (webView == null) { finish(); return; }
        webView.evaluateJavascript(
                "(function(){try{return window.__mojianBack ? window.__mojianBack() : false;}catch(e){return false;}})()",
                value -> {
                    if (!"true".equals(value)) {
                        finish();
                    }
                }
        );
    }

    @Override
    @SuppressWarnings("deprecation")
    public void onBackPressed() {
        handleBackAction();
    }

    private WebResourceResponse notFound() {
        return new WebResourceResponse("text/plain", "UTF-8", 404, "Not Found", null,
                new ByteArrayInputStream("Not Found".getBytes(StandardCharsets.UTF_8)));
    }

    private static String guessMime(String path) {
        String lower = path.toLowerCase(Locale.ROOT);
        if (lower.endsWith(".html")) return "text/html";
        if (lower.endsWith(".css")) return "text/css";
        if (lower.endsWith(".js") || lower.endsWith(".mjs")) return "text/javascript";
        if (lower.endsWith(".json")) return "application/json";
        if (lower.endsWith(".webmanifest")) return "application/manifest+json";
        if (lower.endsWith(".svg")) return "image/svg+xml";
        if (lower.endsWith(".png")) return "image/png";
        if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg";
        if (lower.endsWith(".webp")) return "image/webp";
        if (lower.endsWith(".ttf")) return "font/ttf";
        if (lower.endsWith(".otf")) return "font/otf";
        if (lower.endsWith(".woff")) return "font/woff";
        if (lower.endsWith(".woff2")) return "font/woff2";
        if (lower.endsWith(".txt")) return "text/plain";
        if (lower.endsWith(".md")) return "text/markdown";
        return "application/octet-stream";
    }

    private void applySystemBarTheme(String hexColor, boolean isDark) {
        try {
            int color = Color.parseColor(hexColor);
            Window window = getWindow();
            window.setStatusBarColor(color);
            window.setNavigationBarColor(color);
            if (rootLayout != null) rootLayout.setBackgroundColor(color);
            webView.setBackgroundColor(color);
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                WindowInsetsController ctrl = window.getInsetsController();
                if (ctrl != null) {
                    int mask = WindowInsetsController.APPEARANCE_LIGHT_STATUS_BARS
                            | WindowInsetsController.APPEARANCE_LIGHT_NAVIGATION_BARS;
                    ctrl.setSystemBarsAppearance(isDark ? 0 : mask, mask);
                }
            } else {
                View decor = window.getDecorView();
                int flags = decor.getSystemUiVisibility();
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                flags &= ~View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                if (!isDark) {
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_STATUS_BAR;
                    flags |= View.SYSTEM_UI_FLAG_LIGHT_NAVIGATION_BAR;
                }
                decor.setSystemUiVisibility(flags);
            }
        } catch (Exception ignored) {
        }
    }

    private void saveBytesToDownloads(String filename, byte[] bytes, String mimeType, String fallbackText) {
        String safeName = filename.replaceAll("[\\\\/:*?\"<>|]", "_");
        if (safeName.isEmpty()) safeName = "mojian-export.txt";
        boolean saved = false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ContentValues cv = new ContentValues();
                cv.put(MediaStore.Downloads.DISPLAY_NAME, safeName);
                cv.put(MediaStore.Downloads.MIME_TYPE, mimeType == null ? "application/octet-stream" : mimeType);
                cv.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/墨笺");
                Uri uri = getContentResolver().insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv);
                if (uri != null) {
                    try (OutputStream os = getContentResolver().openOutputStream(uri)) {
                        if (os != null) { os.write(bytes); saved = true; }
                    }
                }
            } else {
                File dir = new File(getExternalFilesDir(Environment.DIRECTORY_DOCUMENTS), "墨笺");
                if (!dir.exists()) dir.mkdirs();
                try (FileOutputStream fos = new FileOutputStream(new File(dir, safeName))) {
                    fos.write(bytes); saved = true;
                }
            }
        } catch (Exception ignored) {
        }

        if (saved) {
            Toast.makeText(MainActivity.this, "已保存到 下载/墨笺/" + safeName, Toast.LENGTH_LONG).show();
        } else if (fallbackText != null) {
            Intent share = new Intent(Intent.ACTION_SEND);
            share.setType("text/plain");
            share.putExtra(Intent.EXTRA_SUBJECT, safeName);
            share.putExtra(Intent.EXTRA_TEXT, fallbackText);
            startActivity(Intent.createChooser(share, "导出：" + safeName));
        } else {
            Toast.makeText(MainActivity.this, "保存失败，请检查存储权限", Toast.LENGTH_SHORT).show();
        }
    }

    private boolean isBiometricSupported() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return false;
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                BiometricManager bm = getSystemService(BiometricManager.class);
                if (bm != null) {
                    int auth = Build.VERSION.SDK_INT >= Build.VERSION_CODES.R
                            ? bm.canAuthenticate(BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.BIOMETRIC_WEAK)
                            : bm.canAuthenticate();
                    return auth == BiometricManager.BIOMETRIC_SUCCESS;
                }
            }
            PackageManager pm = getPackageManager();
            KeyguardManager km = (KeyguardManager) getSystemService(Context.KEYGUARD_SERVICE);
            return km != null && km.isDeviceSecure() && (pm.hasSystemFeature(PackageManager.FEATURE_FINGERPRINT));
        } catch (Exception e) {
            return false;
        }
    }

    private void startBiometricPrompt(String title, String subtitle) {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) {
            evalJs("window.__mojianBiometricResult && window.__mojianBiometricResult(false,'系统版本低于 Android 9')");
            return;
        }
        try {
            if (bioCancel != null) { try { bioCancel.cancel(); } catch (Exception ignored) {} }
            bioCancel = new CancellationSignal();
            BiometricPrompt.Builder builder = new BiometricPrompt.Builder(this)
                    .setTitle(title == null || title.isEmpty() ? "解锁墨笺" : title)
                    .setSubtitle(subtitle == null ? "验证指纹或面容" : subtitle)
                    .setNegativeButton("使用密码", getMainExecutor(), (dialog, which) ->
                            evalJs("window.__mojianBiometricResult && window.__mojianBiometricResult(false,'cancel')"));
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                builder.setAllowedAuthenticators(
                        BiometricManager.Authenticators.BIOMETRIC_STRONG | BiometricManager.Authenticators.BIOMETRIC_WEAK
                );
            }
            builder.build().authenticate(bioCancel, getMainExecutor(), new BiometricPrompt.AuthenticationCallback() {
                @Override
                public void onAuthenticationSucceeded(BiometricPrompt.AuthenticationResult result) {
                    evalJs("window.__mojianBiometricResult && window.__mojianBiometricResult(true,'')");
                }

                @Override
                public void onAuthenticationError(int errorCode, CharSequence errString) {
                    evalJs("window.__mojianBiometricResult && window.__mojianBiometricResult(false,"
                            + jsQuote(errString == null ? "canceled" : errString.toString()) + ")");
                }

                @Override
                public void onAuthenticationFailed() {
                    // Prompt stays open automatically for retry
                }
            });
        } catch (Exception e) {
            evalJs("window.__mojianBiometricResult && window.__mojianBiometricResult(false," + jsQuote(e.getMessage()) + ")");
        }
    }

    private void speakTts(String text, float rate) {
        if (text == null || text.trim().isEmpty()) {
            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('done',0,0)");
            return;
        }
        if (isDestroyed() || isFinishing()) return;
        synchronized (ttsLock) {
            if (ttsState == TTS_READY && ttsReady) {
                enqueueTtsChunksLocked(text, rate);
                return;
            }
            pendingTtsText = text;
            pendingTtsRate = rate;
            if (ttsState == TTS_IDLE || ttsState == TTS_FAILED) {
                ttsState = TTS_INITING;
                try {
                    // Some engines report failure before their constructor returns.
                    Handler main = new Handler(Looper.getMainLooper());
                    tts = new TextToSpeech(this, status -> main.post(() -> finishTtsInit(status)));
                } catch (RuntimeException e) {
                    releaseTtsLocked(TTS_FAILED);
                }
            }
        }
    }

    private void releaseTtsLocked(int state) {
        if (tts != null) {
            try { tts.stop(); } catch (RuntimeException ignored) {}
            try { tts.shutdown(); } catch (RuntimeException ignored) {}
            tts = null;
        }
        pendingTtsText = null;
        pendingTtsRate = 1.0f;
        ttsReady = false;
        ttsState = state;
        if (state == TTS_FAILED) {
            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('unavailable',0,0)");
        }
    }

    private void finishTtsInit(int status) {
        synchronized (ttsLock) {
            if (ttsState != TTS_INITING || tts == null) return;
            try {
                if (status == TextToSpeech.SUCCESS
                        && (tts.setLanguage(Locale.SIMPLIFIED_CHINESE) >= TextToSpeech.LANG_AVAILABLE
                        || tts.setLanguage(Locale.CHINESE) >= TextToSpeech.LANG_AVAILABLE)) {
                    tts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                        @Override public void onStart(String utteranceId) {
                            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('start',0,0)");
                        }
                        @Override public void onDone(String utteranceId) {
                            if (utteranceId != null && utteranceId.endsWith("_LAST")) {
                                evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('done',0,0)");
                            }
                        }
                        @Override public void onError(String utteranceId) {
                            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('error',0,0)");
                        }
                    });
                    ttsReady = true;
                    ttsState = TTS_READY;
                    if (pendingTtsText != null) {
                        String t = pendingTtsText;
                        pendingTtsText = null;
                        enqueueTtsChunksLocked(t, pendingTtsRate);
                    }
                    return;
                }
            } catch (RuntimeException ignored) {}
            releaseTtsLocked(TTS_FAILED);
        }
    }

    private void enqueueTtsChunksLocked(String text, float rate) {
        try {
            tts.stop();
            tts.setSpeechRate(Math.max(0.5f, Math.min(2.5f, rate)));
            String clean = text.replace('\r', '\n');
            int maxChunk = 1800;
            int idx = 0;
            int part = 0;
            while (idx < clean.length()) {
                int end = Math.min(clean.length(), idx + maxChunk);
                if (end < clean.length()) {
                    int nl = clean.lastIndexOf('\n', end);
                    int punc = clean.lastIndexOf('。', end);
                    int cut = Math.max(nl, punc);
                    if (cut > idx + 200) end = cut + 1;
                }
                String seg = clean.substring(idx, end).trim();
                idx = end;
                if (seg.isEmpty()) continue;
                boolean isLast = idx >= clean.length();
                String uid = "mj_tts_" + (++part) + (isLast ? "_LAST" : "");
                tts.speak(seg, part == 1 ? TextToSpeech.QUEUE_FLUSH : TextToSpeech.QUEUE_ADD, null, uid);
            }
            if (part == 0) {
                evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('done',0,0)");
            }
        } catch (Exception e) {
            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('error',0,0)");
        }
    }

    private final class MojianBackCallback implements OnBackInvokedCallback {
        @Override
        public void onBackInvoked() {
            runOnUiThread(MainActivity.this::handleBackAction);
        }
    }

    private final class MojianWebViewClient extends WebViewClient {
        @Override
        public WebResourceResponse shouldInterceptRequest(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            if (ASSET_HOST.equalsIgnoreCase(uri.getHost())) {
                String path = uri.getPath();
                if (path == null || path.equals("/") || path.isEmpty()) path = "/index.html";
                String rel = path.startsWith("/") ? path.substring(1) : path;
                if (rel.contains("..")) return notFound();
                try {
                    InputStream is = getAssets().open("www/" + rel);
                    Map<String, String> headers = new HashMap<>();
                    headers.put("Cache-Control", rel.startsWith("fonts/") ? "public, max-age=31536000" : "no-store");
                    return new WebResourceResponse(guessMime(rel), "UTF-8", 200, "OK", headers, is);
                } catch (IOException ignored) {
                    if (!rel.contains(".")) {
                        try {
                            return new WebResourceResponse("text/html", "UTF-8", 200, "OK", null, getAssets().open("www/index.html"));
                        } catch (IOException e2) {
                            return notFound();
                        }
                    }
                    return notFound();
                }
            }
            return super.shouldInterceptRequest(view, request);
        }

        @Override
        public void onPageFinished(WebView view, String url) {
            pageLoaded = true;
            deliverPendingIfReady();
        }

        @Override
        public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            Uri uri = request.getUrl();
            String scheme = uri.getScheme();
            if ("mojian".equalsIgnoreCase(scheme)) {
                if (request.isForMainFrame()) {
                    pendingDeepLink = uri.toString();
                    deliverPendingIfReady();
                }
                return true;
            }
            if (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme)) return true;
            if (ASSET_HOST.equalsIgnoreCase(uri.getHost())) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
            } catch (Exception ignored) {}
            return true;
        }

        // Prevent Android from killing the whole app if the WebView GPU/renderer process hiccups (e.g. ColorOS)
        @Override
        public boolean onRenderProcessGone(WebView view, RenderProcessGoneDetail detail) {
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) return;
                try {
                    if (rootLayout != null && view != null) rootLayout.removeView(view);
                    if (view != null) view.destroy();
                } catch (Exception ignored) {}
                Toast.makeText(MainActivity.this, "界面渲染已恢复", Toast.LENGTH_SHORT).show();
                recreate();
            });
            return true;
        }
    }

    private final class MojianChromeClient extends WebChromeClient {
        @Override
        public boolean onShowFileChooser(WebView view, ValueCallback<Uri[]> callback, FileChooserParams params) {
            if (filePathCallback != null) filePathCallback.onReceiveValue(null);
            filePathCallback = callback;
            try {
                Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
                intent.addCategory(Intent.CATEGORY_OPENABLE);
                String[] accept = params != null ? params.getAcceptTypes() : null;
                boolean hasAny = false;
                boolean allImages = true;
                if (accept != null) {
                    for (String raw : accept) {
                        if (raw == null) continue;
                        for (String part : raw.split(",")) {
                            String t = part.trim().toLowerCase(Locale.US);
                            if (t.isEmpty()) continue;
                            hasAny = true;
                            if (!(t.startsWith("image/") || t.equals(".jpg") || t.equals(".jpeg") || t.equals(".png") || t.equals(".webp"))) {
                                allImages = false;
                            }
                        }
                    }
                }
                if (hasAny && allImages) {
                    intent.setType("image/*");
                    intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"image/jpeg", "image/png", "image/webp"});
                } else {
                    intent.setType("*/*");
                }
                startActivityForResult(intent, FILE_CHOOSER_REQ);
                return true;
            } catch (Exception e) {
                filePathCallback = null;
                return false;
            }
        }
    }

    public final class AndroidBridge {
        @JavascriptInterface
        public void setTheme(String hexColor, boolean isDark) {
            runOnUiThread(() -> applySystemBarTheme(hexColor, isDark));
        }

        @JavascriptInterface
        public void setKeepScreenOn(boolean on) {
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing()) return;
                Window w = getWindow();
                if (w == null) return;
                if (on) w.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
                else w.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON);
            });
        }

        @JavascriptInterface
        public void haptic(String style) {
            runOnUiThread(() -> {
                if (isDestroyed() || isFinishing() || webView == null) return;
                try {
                    int code = "strong".equals(style) ? HapticFeedbackConstants.LONG_PRESS : HapticFeedbackConstants.KEYBOARD_TAP;
                    webView.performHapticFeedback(code);
                } catch (Exception ignored) {}
            });
        }

        @JavascriptInterface
        public void hideKeyboard() {
            runOnUiThread(() -> {
                InputMethodManager imm = (InputMethodManager) getSystemService(Context.INPUT_METHOD_SERVICE);
                View target = getCurrentFocus();
                if (target == null) target = webView;
                if (target == null) target = rootLayout;
                if (webView != null) {
                    webView.evaluateJavascript(
                        "(function(){var a=document.activeElement;if(a&&a.blur)a.blur();})();",
                        null
                    );
                }
                if (imm != null && target != null) {
                    imm.hideSoftInputFromWindow(target.getWindowToken(), 0);
                }
                if (imm != null && rootLayout != null) {
                    imm.hideSoftInputFromWindow(rootLayout.getWindowToken(), 0);
                }
            });
        }

        @JavascriptInterface
        public void saveAndShare(String filename, String content, String mimeType) {
            byte[] bytes = (content == null ? "" : content).getBytes(StandardCharsets.UTF_8);
            runOnUiThread(() -> saveBytesToDownloads(filename, bytes, mimeType, content));
        }

        @JavascriptInterface
        public void saveBinaryFile(String filename, String base64Data, String mimeType) {
            try {
                byte[] bytes = Base64.decode(base64Data, Base64.DEFAULT);
                runOnUiThread(() -> saveBytesToDownloads(filename, bytes, mimeType, null));
            } catch (Exception e) {
                runOnUiThread(() -> Toast.makeText(MainActivity.this, "导出失败", Toast.LENGTH_SHORT).show());
            }
        }

        // Home screen widget live stats update
        @JavascriptInterface
        public void updateWidgetStats(int words, int goal, int streak, String lastTitle) {
            getSharedPreferences(MojianWidgetProvider.PREFS_NAME, Context.MODE_PRIVATE)
                    .edit()
                    .putInt("words", words)
                    .putInt("goal", goal)
                    .putInt("streak", streak)
                    .putString("dayKey", new SimpleDateFormat("yyyy-MM-dd", Locale.US).format(new Date()))
                    .putString("lastTitle", lastTitle == null ? "" : lastTitle)
                    .apply();
            runOnUiThread(() -> MojianWidgetProvider.refreshAll(MainActivity.this));
        }

        // SAF local folder auto-backup bridge
        @JavascriptInterface
        public void chooseBackupDir() {
            runOnUiThread(() -> {
                try {
                    Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
                    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION
                            | Intent.FLAG_GRANT_WRITE_URI_PERMISSION
                            | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
                    startActivityForResult(intent, BACKUP_DIR_REQ);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "无法打开目录选择器", Toast.LENGTH_SHORT).show();
                }
            });
        }

        @JavascriptInterface
        public void clearBackupDir() {
            getSharedPreferences(SAF_PREFS, Context.MODE_PRIVATE).edit().remove(SAF_URI_KEY).apply();
            evalJs("window.__mojianBackupDirChanged && window.__mojianBackupDirChanged('')");
        }

        @JavascriptInterface
        public String getBackupDirLabel() {
            String s = getSavedTreeUriStr();
            if (s == null || s.isEmpty()) return "";
            try { return formatTreeUriLabel(Uri.parse(s)); } catch (Exception e) { return ""; }
        }

        @JavascriptInterface
        public void writeBackupFile(String reqId, String relPath, String content, String mimeType) {
            safExecutor.execute(() -> {
                boolean ok = writeSafFile(relPath, content, mimeType);
                evalJs("(function(){var cb=window.__mojianSafCallbacks&&window.__mojianSafCallbacks["
                        + jsQuote(reqId) + "];if(cb)cb(" + ok + ");})()");
            });
        }

        // Native biometric unlock (fingerprint / face)
        @JavascriptInterface
        public boolean canUseBiometric() {
            return isBiometricSupported();
        }

        @JavascriptInterface
        public void promptBiometric(String title, String subtitle) {
            runOnUiThread(() -> startBiometricPrompt(title, subtitle));
        }

        // Native offline TTS proofreading
        @JavascriptInterface
        public void ttsSpeak(String text, float rate) {
            runOnUiThread(() -> speakTts(text, rate));
        }

        @JavascriptInterface
        public void ttsStop() {
            runOnUiThread(() -> {
                synchronized (ttsLock) {
                    pendingTtsText = null;
                    if (tts != null) { try { tts.stop(); } catch (Exception ignored) {} }
                }
            });
        }

        // Native hardware-backed Android Keystore AES-256-GCM secret vault
        @JavascriptInterface
        public boolean secureSet(String key, String value) {
            if (key == null || key.isEmpty()) return false;
            try {
                SharedPreferences sp = getSharedPreferences("mojian_secure", Context.MODE_PRIVATE);
                if (value == null || value.isEmpty()) {
                    sp.edit().remove(key).apply();
                    return true;
                }
                SecretKey sk = getOrCreateMasterKey();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.ENCRYPT_MODE, sk);
                byte[] iv = cipher.getIV();
                byte[] ct = cipher.doFinal(value.getBytes(StandardCharsets.UTF_8));
                String blob = Base64.encodeToString(iv, Base64.NO_WRAP) + ":" + Base64.encodeToString(ct, Base64.NO_WRAP);
                sp.edit().putString(key, blob).apply();
                return true;
            } catch (Exception e) {
                return false;
            }
        }

        @JavascriptInterface
        public String secureGet(String key) {
            if (key == null || key.isEmpty()) return "";
            try {
                String blob = getSharedPreferences("mojian_secure", Context.MODE_PRIVATE).getString(key, "");
                if (blob == null || !blob.contains(":")) return "";
                String[] parts = blob.split(":", 2);
                byte[] iv = Base64.decode(parts[0], Base64.NO_WRAP);
                byte[] ct = Base64.decode(parts[1], Base64.NO_WRAP);
                SecretKey sk = getOrCreateMasterKey();
                Cipher cipher = Cipher.getInstance("AES/GCM/NoPadding");
                cipher.init(Cipher.DECRYPT_MODE, sk, new GCMParameterSpec(128, iv));
                return new String(cipher.doFinal(ct), StandardCharsets.UTF_8);
            } catch (Exception e) {
                return "";
            }
        }

        @JavascriptInterface
        public void secureDelete(String key) {
            if (key == null || key.isEmpty()) return;
            getSharedPreferences("mojian_secure", Context.MODE_PRIVATE).edit().remove(key).apply();
        }

        // Zero-config LAN & Personal Hotspot auto-discovery (v2.0.2):
        // - Separates hotspot/USB-tether interfaces (ap*/swlan*/softap*/rndis*/ncm*/usb*/bt-pan*) strictly from wlan*/eth*
        // - Binds a dedicated DatagramSocket(0, ia.getAddress()) per private interface so broadcasts leave SoftAP instead of rmnet/tun0
        // - Falls back to /24 broadcast when OEM returns null broadcast and invalid prefixLen <= 0
        // - Prefers reachable responder source IP in UDP reply while keeping alternate URLs
        // - Bounded HTTP /api/ping fallback scan: 550ms connect / 700ms read, no redirects, tries lastUrl IP & .1 gateway first, probes fallback ports on priority hosts
        // - Detects active VPN (TRANSPORT_VPN) and reports explicit diagnostic info when discovery finds nothing
        @JavascriptInterface
        public void discoverLanServers(String reqId) {
            discoverLanServersInternal(reqId, "", false);
        }

        @JavascriptInterface
        public void discoverLanServersEx(String reqId, String hintJson) {
            discoverLanServersInternal(reqId, hintJson == null ? "" : hintJson, true);
        }

        private boolean isVpnTransportActive() {
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm == null) return false;
                Network[] nets = cm.getAllNetworks();
                if (nets == null) return false;
                for (Network net : nets) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps != null && caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) {
                        return true;
                    }
                }
            } catch (Exception ignored) {
            }
            return false;
        }

        private Map<String, Network> getLanNetworksByPrefix(List<Network> lanNetworksOut) {
            Map<String, Network> byPrefix = new LinkedHashMap<>();
            try {
                ConnectivityManager cm = (ConnectivityManager) getSystemService(Context.CONNECTIVITY_SERVICE);
                if (cm == null) return byPrefix;
                Network[] nets = cm.getAllNetworks();
                if (nets == null) return byPrefix;
                for (Network net : nets) {
                    NetworkCapabilities caps = cm.getNetworkCapabilities(net);
                    if (caps == null) continue;
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_VPN)) continue;
                    if (caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR)) continue;
                    boolean isLanTransport = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI)
                            || caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET);
                    if (!isLanTransport && Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                        isLanTransport = caps.hasTransport(NetworkCapabilities.TRANSPORT_USB);
                    }
                    LinkProperties lp = cm.getLinkProperties(net);
                    if (lp != null) {
                        for (LinkAddress la : lp.getLinkAddresses()) {
                            InetAddress a = la.getAddress();
                            if (a instanceof Inet4Address && !a.isLoopbackAddress()) {
                                String ip = a.getHostAddress();
                                if (isPrivateLanHost(ip)) {
                                    String[] oct = ip.split("\\.");
                                    if (oct.length == 4) {
                                        String pfx = oct[0] + "." + oct[1] + "." + oct[2] + ".";
                                        byPrefix.put(pfx, net);
                                        isLanTransport = true;
                                    }
                                }
                            }
                        }
                    }
                    if (isLanTransport && !lanNetworksOut.contains(net)) {
                        lanNetworksOut.add(net);
                    }
                }
            } catch (Exception ignored) {
            }
            return byPrefix;
        }

        private void discoverLanServersInternal(String reqId, String hintJson, boolean wrappedResult) {
            if (!lanDiscovering.compareAndSet(false, true)) {
                deliverLanResult(reqId, wrappedResult ? "{\"servers\":[],\"diag\":\"局域网扫描正在进行中\"}" : "[]");
                return;
            }
            Runnable scan = () -> {
                String lastHost = "";
                int lastPort = 0;
                List<Integer> extraPorts = new ArrayList<>();
                try {
                    if (!hintJson.isEmpty()) {
                        JSONObject hint = new JSONObject(hintJson);
                        String lastUrl = hint.optString("lastUrl", "").trim();
                        if (!lastUrl.isEmpty()) {
                            URL lu = new URL(lastUrl.startsWith("http") ? lastUrl : ("http://" + lastUrl));
                            String lh = lu.getHost();
                            if (lh != null && isPrivateLanHost(lh)) {
                                lastHost = lh;
                                int lp = lu.getPort();
                                if (lp > 0 && lp < 65536) lastPort = lp;
                            }
                        }
                        JSONArray pa = hint.optJSONArray("ports");
                        if (pa != null) {
                            for (int i = 0; i < pa.length() && extraPorts.size() < 12; i++) {
                                int p = pa.optInt(i, 0);
                                if (p > 0 && p < 65536 && !extraPorts.contains(p)) extraPorts.add(p);
                            }
                        }
                    }
                } catch (Exception ignored) {
                }

                Map<String, String> foundByUrl = new LinkedHashMap<>();
                // Strictly separated priority groups: hotspot/USB-tether FIRST, then wlan/eth, then other private NICs
                Map<String, InetAddress> hotspotBindMap = new LinkedHashMap<>();
                Map<String, InetAddress> wifiBindMap = new LinkedHashMap<>();
                Map<String, InetAddress> otherBindMap = new LinkedHashMap<>();
                Set<String> hotspotPrefixes = new LinkedHashSet<>();
                Set<String> wifiPrefixes = new LinkedHashSet<>();
                Set<String> otherPrefixes = new LinkedHashSet<>();
                Set<String> selfIps = new LinkedHashSet<>();
                boolean vpnActive = isVpnTransportActive();
                List<Network> lanNetworks = new ArrayList<>();
                Map<String, Network> subnetNetworks = getLanNetworksByPrefix(lanNetworks);

                try {
                    Enumeration<NetworkInterface> ifaces = NetworkInterface.getNetworkInterfaces();
                    while (ifaces != null && ifaces.hasMoreElements()) {
                        NetworkInterface nif = ifaces.nextElement();
                        if (!nif.isUp() || nif.isLoopback()) continue;
                        String nLower = nif.getName() == null ? "" : nif.getName().toLowerCase(Locale.US);
                        if (nLower.startsWith("rmnet") || nLower.startsWith("ccmni") || nLower.startsWith("pdp")
                                || nLower.startsWith("tun") || nLower.startsWith("ppp") || nLower.startsWith("wg")
                                || nLower.startsWith("dummy") || nLower.startsWith("lo")) {
                            continue;
                        }
                        boolean isHotspot = nLower.startsWith("ap") || nLower.startsWith("swlan")
                                || nLower.startsWith("softap") || nLower.startsWith("rndis")
                                || nLower.startsWith("ncm") || nLower.startsWith("usb")
                                || nLower.startsWith("bt-pan")
                                || nLower.startsWith("wlan1") || nLower.startsWith("wlan2");
                        boolean isWifiOrEth = !isHotspot && (nLower.startsWith("wlan") || nLower.startsWith("eth"));
                        for (InterfaceAddress ia : nif.getInterfaceAddresses()) {
                            InetAddress addr = ia.getAddress();
                            if (!(addr instanceof Inet4Address) || addr.isLoopbackAddress()) continue;
                            String ipStr = addr.getHostAddress();
                            if (!isPrivateLanHost(ipStr)) continue;
                            selfIps.add(ipStr);

                            // Directed broadcast address (fallback to /24 if OEM returns null AND prefixLen <= 0 or invalid)
                            InetAddress bcast = ia.getBroadcast();
                            int prefixLen = ia.getNetworkPrefixLength();
                            String bcStr;
                            if (bcast != null) {
                                bcStr = bcast.getHostAddress();
                            } else {
                                int effectivePrefix = (prefixLen >= 16 && prefixLen <= 30) ? prefixLen : 24;
                                byte[] ipBytes = addr.getAddress();
                                int ipInt = ((ipBytes[0] & 0xff) << 24) | ((ipBytes[1] & 0xff) << 16)
                                        | ((ipBytes[2] & 0xff) << 8) | (ipBytes[3] & 0xff);
                                int mask = -1 << (32 - effectivePrefix);
                                int bcInt = ipInt | (~mask);
                                bcStr = ((bcInt >>> 24) & 0xff) + "." + ((bcInt >>> 16) & 0xff)
                                        + "." + ((bcInt >>> 8) & 0xff) + "." + (bcInt & 0xff);
                            }

                            if (isHotspot) {
                                if (!hotspotBindMap.containsKey(bcStr)) hotspotBindMap.put(bcStr, addr);
                            } else if (isWifiOrEth) {
                                if (!wifiBindMap.containsKey(bcStr)) wifiBindMap.put(bcStr, addr);
                            } else {
                                if (!otherBindMap.containsKey(bcStr)) otherBindMap.put(bcStr, addr);
                            }

                            if (prefixLen <= 0 || (prefixLen >= 20 && prefixLen <= 29)) {
                                String[] oct = ipStr.split("\\.");
                                if (oct.length == 4) {
                                    String pfx = oct[0] + "." + oct[1] + "." + oct[2] + ".";
                                    if (isHotspot) hotspotPrefixes.add(pfx);
                                    else if (isWifiOrEth) wifiPrefixes.add(pfx);
                                    else otherPrefixes.add(pfx);
                                }
                            }
                        }
                    }
                } catch (Exception ignored) {
                }

                // 1) Interface-bound UDP directed broadcast (hotspot first, then wlan/eth, then other), plus unbound 255.255.255.255
                byte[] probe = "MOJIAN_DISCOVER_V1".getBytes(StandardCharsets.UTF_8);
                Map<String, InetAddress> orderedBcast = new LinkedHashMap<>();
                orderedBcast.putAll(hotspotBindMap);
                orderedBcast.putAll(wifiBindMap);
                orderedBcast.putAll(otherBindMap);

                for (Map.Entry<String, InetAddress> entry : orderedBcast.entrySet()) {
                    if (!foundByUrl.isEmpty()) break;
                    String targetBc = entry.getKey();
                    InetAddress srcAddr = entry.getValue();
                    DatagramSocket boundSock = null;
                    try {
                        boundSock = new DatagramSocket(0, srcAddr);
                        boundSock.setBroadcast(true);
                        boundSock.setSoTimeout(260);
                        DatagramPacket out = new DatagramPacket(
                                probe, probe.length, InetAddress.getByName(targetBc), 3781);
                        boundSock.send(out);
                        long waitUntil = System.currentTimeMillis() + 520;
                        byte[] buf = new byte[2048];
                        while (System.currentTimeMillis() < waitUntil) {
                            try {
                                DatagramPacket in = new DatagramPacket(buf, buf.length);
                                boundSock.receive(in);
                                recordUdpReply(in, foundByUrl);
                            } catch (java.net.SocketTimeoutException ignored) {
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        if (boundSock != null) boundSock.close();
                    }
                }

                if (foundByUrl.isEmpty()) {
                    DatagramSocket globalSock = null;
                    try {
                        globalSock = new DatagramSocket();
                        globalSock.setBroadcast(true);
                        globalSock.setSoTimeout(260);
                        for (String bc : new String[]{"255.255.255.255"}) {
                            try {
                                globalSock.send(new DatagramPacket(probe, probe.length, InetAddress.getByName(bc), 3781));
                            } catch (Exception ignored) {}
                        }
                        long waitUntil = System.currentTimeMillis() + 520;
                        byte[] buf = new byte[2048];
                        while (System.currentTimeMillis() < waitUntil) {
                            try {
                                DatagramPacket in = new DatagramPacket(buf, buf.length);
                                globalSock.receive(in);
                                recordUdpReply(in, foundByUrl);
                            } catch (java.net.SocketTimeoutException ignored) {
                            }
                        }
                    } catch (Exception ignored) {
                    } finally {
                        if (globalSock != null) globalSock.close();
                    }
                }

                // 2) Fallback bounded HTTP /api/ping scan (hotspot prefixes strictly ahead of wlan/eth)
                List<String> scannedSubnets = new ArrayList<>();
                if (foundByUrl.isEmpty()) {
                    Set<Integer> priorityPorts = new LinkedHashSet<>();
                    if (lastPort > 0) priorityPorts.add(lastPort);
                    priorityPorts.add(3780);
                    priorityPorts.addAll(extraPorts);
                    for (int fb = 3782; fb <= 3785; fb++) priorityPorts.add(fb);

                    Set<Integer> bulkPorts = new LinkedHashSet<>();
                    if (lastPort > 0) bulkPorts.add(lastPort);
                    bulkPorts.add(3780);

                    // Fast probe on last saved IP across priority ports BEFORE full subnet scan
                    if (!lastHost.isEmpty()) {
                        Network lastNet = null;
                        String[] loct = lastHost.split("\\.");
                        if (loct.length == 4) lastNet = subnetNetworks.get(loct[0] + "." + loct[1] + "." + loct[2] + ".");
                        for (int p : priorityPorts) {
                            if (probeHttpPing(lastHost, p, foundByUrl, lastNet)) break;
                        }
                    }

                    List<String> orderedPrefixes = new ArrayList<>();
                    orderedPrefixes.addAll(hotspotPrefixes);
                    for (String p : wifiPrefixes) if (!orderedPrefixes.contains(p)) orderedPrefixes.add(p);
                    for (String p : otherPrefixes) if (!orderedPrefixes.contains(p)) orderedPrefixes.add(p);

                    int scannedCount = 0;
                    int maxSubnets = Math.min(orderedPrefixes.size(), 6);
                    long perSubnetBudgetMs = maxSubnets > 2 ? 3200 : 4500;
                    for (String pfx : orderedPrefixes) {
                        if (!foundByUrl.isEmpty() || ++scannedCount > maxSubnets) break;
                        scannedSubnets.add(pfx + "0/24");
                        final Network boundNet = subnetNetworks.get(pfx);

                        // Priority probe gateway .1 across all priority ports
                        String gwIp = pfx + "1";
                        if (!selfIps.contains(gwIp)) {
                            for (int p : priorityPorts) {
                                if (probeHttpPing(gwIp, p, foundByUrl, boundNet)) break;
                            }
                        }
                        if (!foundByUrl.isEmpty()) break;

                        ExecutorService pool = Executors.newFixedThreadPool(28);
                        AtomicInteger nextHost = new AtomicInteger(2);
                        long deadline = System.currentTimeMillis() + perSubnetBudgetMs;
                        final String curPfx = pfx;
                        final String skipLast = lastHost;
                        final List<Integer> curBulkPorts = new ArrayList<>(bulkPorts);
                        for (int t = 0; t < 28; t++) {
                            pool.execute(() -> {
                                while (System.currentTimeMillis() < deadline && foundByUrl.isEmpty()) {
                                    int h = nextHost.getAndIncrement();
                                    if (h > 254) break;
                                    String ip = curPfx + h;
                                    if (selfIps.contains(ip) || ip.equals(skipLast)) continue;
                                    for (int p : curBulkPorts) {
                                        if (probeHttpPing(ip, p, foundByUrl, boundNet)) break;
                                    }
                                }
                            });
                        }
                        pool.shutdown();
                        try {
                            pool.awaitTermination(perSubnetBudgetMs + 250, TimeUnit.MILLISECONDS);
                        } catch (InterruptedException ignored) {
                        }
                        pool.shutdownNow();
                    }
                }

                JSONArray arr = new JSONArray();
                for (String item : foundByUrl.values()) {
                    try { arr.put(new JSONObject(item)); } catch (Exception ignored) {}
                }
                String payloadStr;
                if (wrappedResult) {
                    JSONObject wrap = new JSONObject();
                    try {
                        wrap.put("servers", arr);
                        wrap.put("vpnActive", vpnActive);
                        JSONArray subArr = new JSONArray();
                        for (String s : scannedSubnets) subArr.put(s);
                        wrap.put("scannedSubnets", subArr);
                        if (foundByUrl.isEmpty() && vpnActive) {
                            wrap.put("diag", "检测到手机已开启 VPN，可能拦截了热点或局域网连接；请将墨笺或局域网网段设为绕过 VPN 后重试。");
                        }
                    } catch (Exception ignored) {}
                    payloadStr = wrap.toString();
                } else {
                    payloadStr = arr.toString();
                }
                deliverLanResult(reqId, payloadStr);
            };
            try {
                new Thread(() -> {
                    try {
                        scan.run();
                    } finally {
                        lanDiscovering.set(false);
                    }
                }).start();
            } catch (RuntimeException | Error e) {
                lanDiscovering.set(false);
                throw e;
            }
        }

        private void deliverLanResult(String reqId, String payloadStr) {
            evalJs("(function(){var cb=window.__mojianDiscoverCb&&window.__mojianDiscoverCb["
                    + jsQuote(reqId) + "];if(cb)cb(" + jsQuote(payloadStr) + ");})()");
        }

        private void recordUdpReply(DatagramPacket in, Map<String, String> foundByUrl) {
            try {
                String text = new String(in.getData(), in.getOffset(), in.getLength(), StandardCharsets.UTF_8).trim();
                if (!text.contains("\"mojian\"")) return;
                JSONObject obj = new JSONObject(text);
                int port = obj.optInt("port", 3780);
                String srcIp = in.getAddress() != null ? in.getAddress().getHostAddress() : "";
                String altUrls = "";
                JSONArray urlsArr = obj.optJSONArray("urls");
                if (urlsArr != null) altUrls = urlsArr.toString();
                String preferredUrl;
                if (srcIp != null && isPrivateLanHost(srcIp)) {
                    // Always prefer the actual reachable UDP responder source address when private LAN
                    preferredUrl = "http://" + srcIp + ":" + port;
                } else {
                    preferredUrl = obj.optString("url", "");
                }
                if (preferredUrl.isEmpty()) return;
                obj.put("url", preferredUrl);
                if (!altUrls.isEmpty()) obj.put("altUrls", new JSONArray(altUrls));
                obj.put("via", "udp");
                synchronized (foundByUrl) {
                    foundByUrl.put(preferredUrl, obj.toString());
                }
            } catch (Exception ignored) {
            }
        }

        private boolean probeHttpPing(String ip, int port, Map<String, String> foundByUrl, Network boundNet) {
            HttpURLConnection conn = null;
            try {
                String candUrl = "http://" + ip + ":" + port;
                URL url = new URL(candUrl + "/api/ping");
                if (boundNet != null) {
                    try {
                        conn = (HttpURLConnection) boundNet.openConnection(url);
                    } catch (Exception ignored) {
                        conn = (HttpURLConnection) url.openConnection();
                    }
                } else {
                    conn = (HttpURLConnection) url.openConnection();
                }
                conn.setInstanceFollowRedirects(false);
                conn.setConnectTimeout(550);
                conn.setReadTimeout(700);
                conn.setRequestMethod("GET");
                if (conn.getResponseCode() == 200) {
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    try (InputStream is = conn.getInputStream()) {
                        byte[] b = new byte[512];
                        int n;
                        while ((n = is.read(b)) != -1 && baos.size() < 4096) baos.write(b, 0, n);
                    }
                    String respText = baos.toString(StandardCharsets.UTF_8.name());
                    if (respText.contains("\"mojian\"")) {
                        JSONObject pingObj = new JSONObject(respText);
                        JSONObject outObj = new JSONObject();
                        outObj.put("app", "mojian");
                        outObj.put("version", pingObj.optString("version", ""));
                        outObj.put("hostname", pingObj.optString("hostname", "电脑"));
                        outObj.put("port", port);
                        outObj.put("url", candUrl);
                        outObj.put("via", "scan");
                        synchronized (foundByUrl) {
                            foundByUrl.put(candUrl, outObj.toString());
                        }
                        return true;
                    }
                }
            } catch (Exception ignored) {
            } finally {
                if (conn != null) conn.disconnect();
            }
            return false;
        }

        // Direct native HTTP WebDAV client — zero reflection, HTTPS-enforced for public hosts, supports If-Match / ETag!
        @JavascriptInterface
        public void webdavFetch(String reqId, String method, String urlStr, String username, String password, String body) {
            webdavFetchEx(reqId, method, urlStr, username, password, body, "");
        }

        @JavascriptInterface
        public void webdavFetchEx(String reqId, String method, String urlStr, String username, String password, String body, String ifMatch) {
            new Thread(new WebdavTask(reqId, method, urlStr, username, password, body, ifMatch)).start();
        }

        @JavascriptInterface
        public String getDiagnosticInfo() {
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? pi.getLongVersionCode() : pi.versionCode;
                String wvInfo = "";
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                    PackageInfo wv = WebView.getCurrentWebViewPackage();
                    if (wv != null) wvInfo = wv.packageName + " " + wv.versionName;
                }
                return "{\"versionName\":" + jsQuote(pi.versionName)
                        + ",\"versionCode\":" + code
                        + ",\"manufacturer\":" + jsQuote(Build.MANUFACTURER)
                        + ",\"model\":" + jsQuote(Build.MODEL)
                        + ",\"release\":" + jsQuote(Build.VERSION.RELEASE)
                        + ",\"sdk\":" + Build.VERSION.SDK_INT
                        + ",\"webview\":" + jsQuote(wvInfo) + "}";
            } catch (Exception e) {
                return "{}";
            }
        }

        @JavascriptInterface
        public String getAppVersion() {
            try {
                PackageInfo pi = getPackageManager().getPackageInfo(getPackageName(), 0);
                long code = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? pi.getLongVersionCode() : pi.versionCode;
                return "{\"version\":" + jsQuote(pi.versionName) + ",\"versionCode\":" + code + "}";
            } catch (Exception e) {
                return "{\"version\":\"2.1.0\",\"versionCode\":36}";
            }
        }

        @JavascriptInterface
        public boolean canInstallPackages() {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                return getPackageManager().canRequestPackageInstalls();
            }
            return true;
        }

        @JavascriptInterface
        public void downloadAndInstallApk(String reqId, String urlStr, long expectedSize) {
            downloadAndInstallApkEx(reqId, urlStr, expectedSize, "", "");
        }

        @JavascriptInterface
        public void downloadAndInstallApkEx(String reqId, String urlStr, long expectedSize, String expectedSha256, String allowMirrorHost) {
            new Thread(new DownloadUpdateTask(reqId, urlStr, expectedSize, expectedSha256, allowMirrorHost)).start();
        }

        @JavascriptInterface
        public void installPendingApk(String reqId) {
            runOnUiThread(() -> triggerApkInstall(reqId));
        }

        @JavascriptInterface
        public void openExternalUrl(String urlStr) {
            runOnUiThread(() -> {
                try {
                    if (urlStr == null || (!urlStr.startsWith("https://") && !urlStr.startsWith("http://"))) return;
                    Intent intent = new Intent(Intent.ACTION_VIEW, Uri.parse(urlStr));
                    intent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                    startActivity(intent);
                } catch (Exception e) {
                    Toast.makeText(MainActivity.this, "无法打开链接", Toast.LENGTH_SHORT).show();
                }
            });
        }
    }

    private static boolean isPrivateLanHost(String h) {
        if (h == null) return false;
        if ("localhost".equalsIgnoreCase(h) || "127.0.0.1".equals(h)) return true;
        String[] octets = h.split("\\.", -1);
        if (octets.length != 4) return false;
        for (String octet : octets) {
            if (octet.isEmpty() || octet.length() > 3 || (octet.length() > 1 && octet.charAt(0) == '0')) return false;
            for (int i = 0; i < octet.length(); i++) {
                if (octet.charAt(i) < '0' || octet.charAt(i) > '9') return false;
            }
            if (Integer.parseInt(octet) > 255) return false;
        }
        int second = Integer.parseInt(octets[1]);
        return "10".equals(octets[0]) || ("192".equals(octets[0]) && second == 168)
                || ("172".equals(octets[0]) && second >= 16 && second <= 31);
    }

    private static boolean isValidSha256Hex(String s) {
        if (s == null || s.length() != 64) return false;
        for (int i = 0; i < 64; i++) {
            char c = s.charAt(i);
            boolean hex = (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F');
            if (!hex) return false;
        }
        return true;
    }

    private static boolean isAllowedUpdateUrl(String urlStr, String allowMirrorHost, boolean hasSha256) {
        try {
            URL u = new URL(urlStr);
            String h = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.US);
            if (u.getUserInfo() != null) return false;
            if ("http".equalsIgnoreCase(u.getProtocol())) {
                return hasSha256 && isPrivateLanHost(h) && "/download/mojian.apk".equals(u.getPath());
            }
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            if ("github.com".equals(h) || "api.github.com".equals(h) || h.endsWith(".githubusercontent.com")) {
                return true;
            }
            if (hasSha256 && allowMirrorHost != null && !allowMirrorHost.trim().isEmpty()) {
                String mh = allowMirrorHost.trim().toLowerCase(Locale.US);
                if (h.equals(mh)) return true;
            }
            return false;
        } catch (Exception e) {
            return false;
        }
    }

    private static String bytesToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(String.format(Locale.US, "%02x", b & 0xff));
        }
        return sb.toString();
    }

    private static Set<String> signerDigests(PackageInfo info) throws java.security.NoSuchAlgorithmException {
        Set<String> digests = new LinkedHashSet<>();
        if (info == null) return digests;
        Signature[] signers;
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            signers = info.signingInfo == null ? null : info.signingInfo.getApkContentsSigners();
        } else {
            signers = info.signatures;
        }
        if (signers != null) {
            MessageDigest sha = MessageDigest.getInstance("SHA-256");
            for (Signature signer : signers) {
                digests.add(bytesToHex(sha.digest(signer.toByteArray())));
            }
        }
        return digests;
    }

    private void emitUpdateProgress(String reqId, int percent, long received, long total, String status, String errMsg) {
        runOnUiThread(() -> {
            if (webView == null) return;
            String js = "(function(){if(window.__mojianUpdateProgress){window.__mojianUpdateProgress("
                    + jsQuote(reqId) + "," + percent + "," + received + "," + total + ","
                    + jsQuote(status) + "," + jsQuote(errMsg) + ");}})();";
            webView.evaluateJavascript(js, null);
        });
    }

    private void triggerApkInstall(String reqId) {
        File apk = UpdateFileProvider.getUpdateApkFile(this);
        if (!apk.exists() || apk.length() < 100000) {
            emitUpdateProgress(reqId, 0, 0, 0, "error", "安装包不存在，请重新下载");
            return;
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !getPackageManager().canRequestPackageInstalls()) {
            emitUpdateProgress(reqId, 100, apk.length(), apk.length(), "needs-permission", "请在系统设置中允许「墨笺」安装应用");
            try {
                Intent perm = new Intent(android.provider.Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES,
                        Uri.parse("package:" + getPackageName()));
                perm.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
                startActivity(perm);
            } catch (Exception ignored) {}
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(UpdateFileProvider.getUpdateApkUri(), "application/vnd.android.package-archive");
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            startActivity(intent);
            emitUpdateProgress(reqId, 100, apk.length(), apk.length(), "installing", null);
        } catch (Exception e) {
            emitUpdateProgress(reqId, 100, apk.length(), apk.length(), "error", "拉起安装器失败：" + e.getMessage());
        }
    }

    private final class DownloadUpdateTask implements Runnable {
        private final String reqId, initialUrl, expectedSha256, allowMirrorHost;
        private final long expectedSize;

        DownloadUpdateTask(String reqId, String urlStr, long expectedSize, String expectedSha256, String allowMirrorHost) {
            this.reqId = reqId;
            this.initialUrl = urlStr;
            this.expectedSize = expectedSize;
            this.expectedSha256 = expectedSha256 == null ? "" : expectedSha256.trim().toLowerCase(Locale.US);
            this.allowMirrorHost = allowMirrorHost == null ? "" : allowMirrorHost.trim().toLowerCase(Locale.US);
        }

        @Override
        public void run() {
            HttpURLConnection conn = null;
            File outFile = UpdateFileProvider.getUpdateApkFile(MainActivity.this);
            File partFile = null;
            try {
                // Concurrent downloads must never replace each other's verified input.
                partFile = File.createTempFile("mojian-update-", ".apk", outFile.getParentFile());
                boolean hasSha = isValidSha256Hex(expectedSha256);
                String curUrl = initialUrl;
                int redirects = 0;
                while (true) {
                    if (!isAllowedUpdateUrl(curUrl, allowMirrorHost, hasSha)) {
                        throw new IOException("拒绝不受信任的更新下载地址（镜像源和局域网下载需提供 SHA-256 校验值）");
                    }
                    conn = (HttpURLConnection) new URL(curUrl).openConnection();
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestProperty("User-Agent", "Mojian-Android-Updater");
                    int code = conn.getResponseCode();
                    if (code == 301 || code == 302 || code == 303 || code == 307 || code == 308) {
                        String loc = conn.getHeaderField("Location");
                        conn.disconnect();
                        conn = null;
                        if (loc == null || ++redirects > 6) throw new IOException("下载重定向异常");
                        curUrl = new URL(new URL(curUrl), loc).toString();
                        continue;
                    }
                    if (code < 200 || code >= 300) {
                        throw new IOException("下载失败 (HTTP " + code + ")");
                    }
                    break;
                }

                long total = conn.getContentLengthLong();
                if (total <= 0 && expectedSize > 0) total = expectedSize;

                MessageDigest sha = MessageDigest.getInstance("SHA-256");
                long received = 0;
                long lastEmit = 0;
                byte[] buf = new byte[16384];
                try (InputStream is = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(partFile)) {
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        fos.write(buf, 0, n);
                        sha.update(buf, 0, n);
                        received += n;
                        long now = System.currentTimeMillis();
                        if (now - lastEmit >= 120) {
                            int pct = total > 0 ? (int) Math.min(99, (received * 100) / total) : 0;
                            emitUpdateProgress(reqId, pct, received, total, "downloading", null);
                            lastEmit = now;
                        }
                    }
                    fos.getFD().sync();
                }

                emitUpdateProgress(reqId, 100, received, total > 0 ? total : received, "verifying", null);
                if (expectedSize > 0 && partFile.length() != expectedSize) {
                    throw new IOException("安装包校验失败（大小不一致）");
                }
                if (partFile.length() < 100000) {
                    throw new IOException("下载文件过小，可能已损坏");
                }
                if (hasSha) {
                    String actualSha = bytesToHex(sha.digest());
                    if (!actualSha.equalsIgnoreCase(expectedSha256)) {
                        throw new IOException("安装包 SHA-256 校验失败，已拒绝安装");
                    }
                }
                // Verify ZIP/APK signature magic bytes (PK\x03\x04)
                try (InputStream chk = new java.io.FileInputStream(partFile)) {
                    byte[] magic = new byte[4];
                    if (chk.read(magic) != 4 || magic[0] != 0x50 || magic[1] != 0x4B || magic[2] != 0x03 || magic[3] != 0x04) {
                        throw new IOException("安装包格式异常");
                    }
                }
                // Verify APK package matches com.mojian.notes AND enforce anti-rollback versionCode check
                int flags = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P
                        ? PackageManager.GET_SIGNING_CERTIFICATES : PackageManager.GET_SIGNATURES;
                PackageInfo archive = getPackageManager().getPackageArchiveInfo(partFile.getAbsolutePath(), flags);
                PackageInfo installed = getPackageManager().getPackageInfo(getPackageName(), flags);
                Set<String> archiveSigners = signerDigests(archive);
                if (archiveSigners.isEmpty() || !archiveSigners.equals(signerDigests(installed))) {
                    throw new IOException("安装包签名证书与当前应用不一致，已拒绝安装");
                }
                if (!getPackageName().equals(archive.packageName)) {
                    throw new IOException("安装包包名不匹配");
                }
                long curCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? installed.getLongVersionCode() : installed.versionCode;
                long newCode = Build.VERSION.SDK_INT >= Build.VERSION_CODES.P ? archive.getLongVersionCode() : archive.versionCode;
                if (newCode < curCode) {
                    throw new IOException("拒绝降级安装旧版本（v" + newCode + " < v" + curCode + "）");
                }
                if (outFile.exists()) outFile.delete();
                if (!partFile.renameTo(outFile)) {
                    throw new IOException("写入更新缓存失败");
                }
                runOnUiThread(() -> triggerApkInstall(reqId));
            } catch (Exception e) {
                if (partFile != null && partFile.exists()) partFile.delete();
                emitUpdateProgress(reqId, 0, 0, 0, "error", e.getMessage() == null ? "下载失败" : e.getMessage());
            } finally {
                if (conn != null) conn.disconnect();
            }
        }
    }

    private SecretKey getOrCreateMasterKey() throws Exception {
        KeyStore ks = KeyStore.getInstance("AndroidKeyStore");
        ks.load(null);
        String alias = "mojian_master_aes";
        if (ks.containsAlias(alias)) {
            return (SecretKey) ks.getKey(alias, null);
        }
        KeyGenerator kg = KeyGenerator.getInstance(KeyProperties.KEY_ALGORITHM_AES, "AndroidKeyStore");
        KeyGenParameterSpec spec = new KeyGenParameterSpec.Builder(
                alias,
                KeyProperties.PURPOSE_ENCRYPT | KeyProperties.PURPOSE_DECRYPT)
                .setBlockModes(KeyProperties.BLOCK_MODE_GCM)
                .setEncryptionPaddings(KeyProperties.ENCRYPTION_PADDING_NONE)
                .setKeySize(256)
                .build();
        kg.init(spec);
        return kg.generateKey();
    }

    private static int effectivePort(URL url) {
        return url.getPort() == -1 ? url.getDefaultPort() : url.getPort();
    }

    private static boolean sameOrigin(URL initial, URL target) {
        return initial.getProtocol().equalsIgnoreCase(target.getProtocol())
                && initial.getHost().equalsIgnoreCase(target.getHost())
                && effectivePort(initial) == effectivePort(target);
    }

    private static void validateWebdavUrl(URL url) throws IOException {
        String proto = url.getProtocol();
        if (!"https".equalsIgnoreCase(proto) && !"http".equalsIgnoreCase(proto)) {
            throw new IOException("不支持的协议: " + proto);
        }
        if (url.getHost().isEmpty() || url.getUserInfo() != null
                || effectivePort(url) < 1 || effectivePort(url) > 65535) {
            throw new IOException("WebDAV 地址无效");
        }
        if ("http".equalsIgnoreCase(proto) && !isPrivateLanHost(url.getHost())) {
            throw new IOException("公网 WebDAV 必须使用 https://（仅局域网私网 IP 允许明文 http://）");
        }
    }

    private static URL webdavRedirect(URL url, String location) throws IOException {
        if (location == null || location.trim().isEmpty()) throw new IOException("WebDAV 重定向地址缺失");
        URL nextUrl = new URL(url, location);
        if ("https".equalsIgnoreCase(url.getProtocol()) && "http".equalsIgnoreCase(nextUrl.getProtocol())) {
            throw new IOException("拒绝 HTTPS 降级重定向至 HTTP");
        }
        validateWebdavUrl(nextUrl);
        return nextUrl;
    }

    private static final int WEBDAV_MAX_BYTES = 24 * 1024 * 1024;
    // Leave room for JS escaping and UTF-16 encoding in each WebView transaction.
    private static final int WEBDAV_CHUNK_CHARS = 64 * 1024;
    private static final String WEBDAV_TOO_LARGE = "云端备份文件过大（超过 24MB），建议开启封面附件分离或在电脑端导出";

    private static final class WebdavResult {
        int status;
        final List<String> chunks = new ArrayList<>();
        String etag = "";
        String error;

        void readBody(InputStream stream, int maxBytes) throws IOException {
            if (stream == null) return;
            // Count actual bytes, including when the server omits Content-Length or uses gzip.
            InputStream limited = new FilterInputStream(stream) {
                int remaining = maxBytes;

                @Override public int read(byte[] b, int off, int len) throws IOException {
                    int n = super.read(b, off, Math.min(len, remaining + 1));
                    if (n > remaining) throw new IOException(maxBytes == WEBDAV_MAX_BYTES
                            ? WEBDAV_TOO_LARGE : "WebDAV 目录响应过大");
                    if (n > 0) remaining -= n;
                    return n;
                }
            };
            try (InputStreamReader reader = new InputStreamReader(limited, StandardCharsets.UTF_8)) {
                char[] buf = new char[WEBDAV_CHUNK_CHARS];
                int used = 0, n;
                while ((n = reader.read(buf, used, buf.length - used)) != -1) {
                    used += n;
                    if (used == buf.length) {
                        // Never pass half a surrogate pair through evaluateJavascript.
                        int end = Character.isHighSurrogate(buf[used - 1]) ? used - 1 : used;
                        chunks.add(new String(buf, 0, end));
                        used -= end;
                        if (used != 0) buf[0] = buf[end];
                    }
                }
                if (used != 0) chunks.add(new String(buf, 0, used));
            }
        }
    }

    // Called on the UI thread. Wait for each evaluation before quoting the next chunk.
    private void deliverWebdavResult(String id, WebdavResult result, int index) {
        if (webView == null || isDestroyed() || isFinishing()) return;
        String start = "(function(id){var cb=window.__mojianWebdavCallbacks&&window.__mojianWebdavCallbacks[id];";
        String end = "})(" + jsQuote(id) + ");";
        String body;
        if (result.chunks.size() <= 1) {
            body = result.chunks.isEmpty() ? "\"\"" : jsQuote(result.chunks.get(0));
        } else {
            start += "var buf=window.__mojianWebdavBuf||(window.__mojianWebdavBuf=Object.create(null));"
                    + "if(!cb){delete buf[id];return false;}";
            if (index < result.chunks.size()) {
                String chunk = result.chunks.set(index, null);
                String js = start + (index == 0 ? "buf[id]=[];" : "if(!buf[id])return false;")
                        + "buf[id].push(" + jsQuote(chunk) + ");return true;" + end;
                webView.evaluateJavascript(js, ok -> {
                    if ("true".equals(ok)) deliverWebdavResult(id, result, index + 1);
                });
                return;
            }
            start += "var parts=buf[id];delete buf[id];if(!parts)return;";
            body = "parts.join('')";
        }
        webView.evaluateJavascript(start + "if(cb)cb(" + result.status + "," + body + ","
                + jsQuote(result.error) + "," + jsQuote(result.etag) + ");" + end, null);
    }

    // Zero-reflection HTTP/1.1 WebDAV helper for MKCOL & PROPFIND (safe on Android 14/15/16+)
    private static WebdavResult executeRawWebdavHttp(String method, String initialUrl, String authHeader, String ifMatch) throws IOException {
        URL origin = new URL(initialUrl);
        URL url = origin;
        for (int redirect = 0; redirect <= 3; redirect++) {
            validateWebdavUrl(url);
            String host = url.getHost();
            boolean isHttps = "https".equalsIgnoreCase(url.getProtocol());
            int port = effectivePort(url);
            String path = url.getFile();
            if (path == null || path.isEmpty()) path = "/";

            Socket sock = null;
            try {
                if (isHttps) {
                    SSLSocketFactory sf = (SSLSocketFactory) SSLSocketFactory.getDefault();
                    SSLSocket ssl = (SSLSocket) sf.createSocket();
                    sock = ssl;
                    ssl.connect(new InetSocketAddress(host, port), 15000);
                    ssl.setSoTimeout(25000);
                    ssl.startHandshake();
                    HostnameVerifier hv = HttpsURLConnection.getDefaultHostnameVerifier();
                    if (!hv.verify(host, ssl.getSession())) {
                        throw new IOException("HTTPS 主机名证书校验失败: " + host);
                    }
                } else {
                    sock = new Socket();
                    sock.connect(new InetSocketAddress(host, port), 15000);
                    sock.setSoTimeout(25000);
                }

                String hostHeader = (url.getPort() > 0) ? (host + ":" + port) : host;
                StringBuilder req = new StringBuilder();
                req.append(method.toUpperCase(Locale.US)).append(' ').append(path).append(" HTTP/1.1\r\n");
                req.append("Host: ").append(hostHeader).append("\r\n");
                req.append("User-Agent: Mojian-WebDAV/2.0\r\n");
                if (sameOrigin(origin, url)) {
                    req.append("Authorization: Basic ").append(authHeader).append("\r\n");
                }
                if ("PROPFIND".equalsIgnoreCase(method)) {
                    req.append("Depth: 0\r\n");
                }
                if (ifMatch != null && !ifMatch.isEmpty()) {
                    req.append("If-Match: ").append(ifMatch).append("\r\n");
                }
                req.append("Content-Length: 0\r\n");
                req.append("Connection: close\r\n\r\n");

                OutputStream os = sock.getOutputStream();
                os.write(req.toString().getBytes(StandardCharsets.ISO_8859_1));
                os.flush();

                BufferedInputStream bis = new BufferedInputStream(sock.getInputStream());
                ByteArrayOutputStream headerBuf = new ByteArrayOutputStream();
                int prev3 = 0, prev2 = 0, prev1 = 0, b;
                while ((b = bis.read()) != -1) {
                    headerBuf.write(b);
                    if (prev3 == '\r' && prev2 == '\n' && prev1 == '\r' && b == '\n') break;
                    if (headerBuf.size() > 65536) throw new IOException("响应头过大");
                    prev3 = prev2; prev2 = prev1; prev1 = b;
                }
                String headerStr = headerBuf.toString(StandardCharsets.ISO_8859_1.name());
                String[] lines = headerStr.split("\r\n");
                if (lines.length == 0 || !lines[0].startsWith("HTTP/")) {
                    throw new IOException("WebDAV 响应格式异常");
                }
                String[] statusParts = lines[0].split(" ");
                int status = statusParts.length >= 2 ? Integer.parseInt(statusParts[1].trim()) : 0;
                String location = null;
                String etag = "";
                for (int i = 1; i < lines.length; i++) {
                    int col = lines[i].indexOf(':');
                    if (col <= 0) continue;
                    String k = lines[i].substring(0, col).trim().toLowerCase(Locale.US);
                    String v = lines[i].substring(col + 1).trim();
                    if ("location".equals(k)) location = v;
                    else if ("etag".equals(k)) etag = v;
                }
                if (status == 301 || status == 302 || status == 307 || status == 308) {
                    url = webdavRedirect(url, location);
                    continue;
                }
                WebdavResult r = new WebdavResult();
                r.status = status;
                r.readBody(bis, 2 * 1024 * 1024);
                r.etag = etag;
                return r;
            } finally {
                if (sock != null) { try { sock.close(); } catch (Exception ignored) {} }
            }
        }
        throw new IOException("WebDAV 重定向次数过多");
    }

    private final class WebdavTask implements Runnable {
        private final String reqId, method, urlStr, username, password, body, ifMatch;

        WebdavTask(String reqId, String method, String urlStr, String username, String password, String body, String ifMatch) {
            this.reqId = reqId;
            this.method = method == null ? "GET" : method.trim().toUpperCase(Locale.US);
            this.urlStr = urlStr;
            this.username = username;
            this.password = password;
            this.body = body;
            this.ifMatch = ifMatch == null ? "" : ifMatch.trim();
        }

        @Override
        public void run() {
            WebdavResult result;
            try {
                String creds = (username == null ? "" : username) + ":" + (password == null ? "" : password);
                String auth = Base64.encodeToString(creds.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
                if ("MKCOL".equals(method) || "PROPFIND".equals(method)) {
                    result = executeRawWebdavHttp(method, urlStr, auth, ifMatch);
                } else {
                    result = executeHttp(auth);
                }
            } catch (Exception e) {
                result = new WebdavResult();
                result.error = e.getMessage() == null ? e.toString() : e.getMessage();
            }
            WebdavResult response = result;
            runOnUiThread(() -> deliverWebdavResult(reqId, response, 0));
        }

        private WebdavResult executeHttp(String auth) throws IOException {
            URL origin = new URL(urlStr);
            validateWebdavUrl(origin);
            URL url = origin;
            boolean readOnly = "GET".equals(method) || "HEAD".equals(method);
            byte[] data = body != null && !body.isEmpty() && ("PUT".equals(method) || "POST".equals(method))
                    ? body.getBytes(StandardCharsets.UTF_8) : null;
            for (int redirects = 0; redirects <= 5; redirects++) {
                HttpURLConnection conn = (HttpURLConnection) url.openConnection();
                try {
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(25000);
                    conn.setInstanceFollowRedirects(false);
                    conn.setRequestMethod(method);
                    if (sameOrigin(origin, url)) {
                        conn.setRequestProperty("Authorization", "Basic " + auth);
                    }
                    if (!ifMatch.isEmpty()) conn.setRequestProperty("If-Match", ifMatch);
                    if (data != null) {
                        conn.setDoOutput(true);
                        conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                        conn.setFixedLengthStreamingMode(data.length);
                        try (OutputStream os = conn.getOutputStream()) {
                            os.write(data);
                        }
                    }
                    int status = conn.getResponseCode();
                    if (status == 301 || status == 302 || status == 303 || status == 307 || status == 308) {
                        URL nextUrl = webdavRedirect(url, conn.getHeaderField("Location"));
                        if (!readOnly && status != 307 && status != 308) {
                            throw new IOException("拒绝 " + method + " 的不安全重定向 (HTTP " + status + ")");
                        }
                        url = nextUrl;
                        continue;
                    }
                    WebdavResult result = new WebdavResult();
                    result.status = status;
                    String etag = conn.getHeaderField("ETag");
                    if (etag != null) result.etag = etag;
                    if (!"HEAD".equals(method)) {
                        if (conn.getContentLengthLong() > WEBDAV_MAX_BYTES) throw new IOException(WEBDAV_TOO_LARGE);
                        result.readBody(status >= 400 ? conn.getErrorStream() : conn.getInputStream(), WEBDAV_MAX_BYTES);
                    }
                    return result;
                } finally {
                    conn.disconnect();
                }
            }
            throw new IOException("WebDAV 重定向次数过多");
        }
    }
}
