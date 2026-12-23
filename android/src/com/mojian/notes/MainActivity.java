package com.mojian.notes;

import android.app.Activity;
import android.app.KeyguardManager;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageInfo;
import android.content.pm.PackageManager;
import android.database.Cursor;
import android.graphics.Color;
import android.hardware.biometrics.BiometricManager;
import android.hardware.biometrics.BiometricPrompt;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.CancellationSignal;
import android.os.Environment;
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

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.DatagramPacket;
import java.net.DatagramSocket;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.KeyStore;
import java.util.HashMap;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;
import javax.crypto.Cipher;
import javax.crypto.KeyGenerator;
import javax.crypto.SecretKey;
import javax.crypto.spec.GCMParameterSpec;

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
    private TextToSpeech tts = null;
    private boolean ttsReady = false;
    private String pendingTtsText = null;
    private float pendingTtsRate = 1.0f;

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
        if (tts != null) {
            try { tts.stop(); tts.shutdown(); } catch (Exception ignored) {}
            tts = null;
        }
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

    private Uri findChildDocument(Uri treeUri, String parentDocId, String name) {
        Uri childrenUri = DocumentsContract.buildChildDocumentsUriUsingTree(treeUri, parentDocId);
        String[] proj = new String[]{
                DocumentsContract.Document.COLUMN_DOCUMENT_ID,
                DocumentsContract.Document.COLUMN_DISPLAY_NAME,
                DocumentsContract.Document.COLUMN_MIME_TYPE
        };
        try (Cursor c = getContentResolver().query(childrenUri, proj, null, null, null)) {
            if (c != null) {
                while (c.moveToNext()) {
                    if (name.equals(c.getString(1))) {
                        String docId = c.getString(0);
                        return DocumentsContract.buildDocumentUriUsingTree(treeUri, docId);
                    }
                }
            }
        } catch (Exception ignored) {}
        return null;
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
            Uri fileUri = findChildDocument(treeUri, curDocId, fileName);
            if (fileUri == null) {
                Uri parentUri = DocumentsContract.buildDocumentUriUsingTree(treeUri, curDocId);
                fileUri = DocumentsContract.createDocument(
                        getContentResolver(), parentUri, mimeType == null ? "text/plain" : mimeType, fileName
                );
            }
            if (fileUri == null) return false;

            byte[] bytes = (content == null ? "" : content).getBytes(StandardCharsets.UTF_8);
            try (OutputStream os = getContentResolver().openOutputStream(fileUri, "wt")) {
                if (os == null) return false;
                os.write(bytes);
                os.flush();
            }
            return true;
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
        if (lower.endsWith(".ttf")) return "font/ttf";
        if (lower.endsWith(".otf")) return "font/otf";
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
        if (tts == null) {
            pendingTtsText = text;
            pendingTtsRate = rate;
            tts = new TextToSpeech(this, status -> {
                if (status == TextToSpeech.SUCCESS) {
                    int r = tts.setLanguage(Locale.SIMPLIFIED_CHINESE);
                    if (r == TextToSpeech.LANG_MISSING_DATA || r == TextToSpeech.LANG_NOT_SUPPORTED) {
                        r = tts.setLanguage(Locale.CHINESE);
                    }
                    ttsReady = (r != TextToSpeech.LANG_MISSING_DATA && r != TextToSpeech.LANG_NOT_SUPPORTED);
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
                    if (pendingTtsText != null && ttsReady) {
                        String t = pendingTtsText;
                        float rt = pendingTtsRate;
                        pendingTtsText = null;
                        enqueueTtsChunks(t, rt);
                    } else if (!ttsReady) {
                        evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('unavailable',0,0)");
                    }
                } else {
                    evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('unavailable',0,0)");
                }
            });
            return;
        }
        if (!ttsReady) {
            evalJs("window.__mojianTtsEvent && window.__mojianTtsEvent('unavailable',0,0)");
            return;
        }
        enqueueTtsChunks(text, rate);
    }

    private void enqueueTtsChunks(String text, float rate) {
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
            if (ASSET_HOST.equalsIgnoreCase(uri.getHost())) return false;
            try {
                startActivity(new Intent(Intent.ACTION_VIEW, uri));
                return true;
            } catch (Exception e) {
                return false;
            }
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
                intent.setType("*/*");
                intent.putExtra(Intent.EXTRA_MIME_TYPES, new String[]{"application/json", "text/plain", "text/markdown", "application/msword", "application/vnd.openxmlformats-officedocument.wordprocessingml.document", "font/*", "*/*"});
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
            new Thread(() -> {
                boolean ok = writeSafFile(relPath, content, mimeType);
                evalJs("(function(){var cb=window.__mojianSafCallbacks&&window.__mojianSafCallbacks["
                        + jsQuote(reqId) + "];if(cb)cb(" + ok + ");})()");
            }).start();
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
                pendingTtsText = null;
                if (tts != null) { try { tts.stop(); } catch (Exception ignored) {} }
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

        // Zero-config UDP LAN auto-discovery (finds PC running 墨笺桌面版 / server.mjs on same Wi-Fi)
        @JavascriptInterface
        public void discoverLanServers(String reqId) {
            new Thread(() -> {
                Map<String, String> found = new LinkedHashMap<>();
                DatagramSocket socket = null;
                try {
                    socket = new DatagramSocket();
                    socket.setBroadcast(true);
                    socket.setSoTimeout(350);
                    byte[] probe = "MOJIAN_DISCOVER_V1".getBytes(StandardCharsets.UTF_8);
                    DatagramPacket out = new DatagramPacket(
                            probe, probe.length, InetAddress.getByName("255.255.255.255"), 3781);
                    socket.send(out);
                    long deadline = System.currentTimeMillis() + 1200;
                    byte[] buf = new byte[2048];
                    while (System.currentTimeMillis() < deadline) {
                        try {
                            DatagramPacket in = new DatagramPacket(buf, buf.length);
                            socket.receive(in);
                            String text = new String(in.getData(), in.getOffset(), in.getLength(), StandardCharsets.UTF_8).trim();
                            if (text.contains("\"mojian\"")) {
                                String ip = in.getAddress().getHostAddress();
                                found.put(ip, text);
                            }
                        } catch (java.net.SocketTimeoutException ignored) {
                            // continue until deadline
                        }
                    }
                } catch (Exception ignored) {
                } finally {
                    if (socket != null) socket.close();
                }
                StringBuilder sb = new StringBuilder("[");
                boolean first = true;
                for (String item : found.values()) {
                    if (!first) sb.append(',');
                    sb.append(item);
                    first = false;
                }
                sb.append(']');
                String jsonArr = sb.toString();
                runOnUiThread(() -> {
                    if (webView == null) return;
                    evalJs("(function(){var cb=window.__mojianDiscoverCb&&window.__mojianDiscoverCb["
                            + jsQuote(reqId) + "];if(cb)cb(" + jsQuote(jsonArr) + ");})()");
                });
            }).start();
        }

        // Direct native HTTP WebDAV client — works on 5G with zero CORS & zero PC needed!
        @JavascriptInterface
        public void webdavFetch(String reqId, String method, String urlStr, String username, String password, String body) {
            new Thread(new WebdavTask(reqId, method, urlStr, username, password, body)).start();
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
                return "{\"version\":\"1.6.0\",\"versionCode\":30}";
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
            new Thread(new DownloadUpdateTask(reqId, urlStr, expectedSize)).start();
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
        if ("localhost".equals(h) || "127.0.0.1".equals(h)) return true;
        if (h.startsWith("192.168.") || h.startsWith("10.")) return true;
        if (h.startsWith("172.")) {
            String[] p = h.split("\\.");
            if (p.length >= 2) {
                try { int n = Integer.parseInt(p[1]); return n >= 16 && n <= 31; } catch (Exception ignored) {}
            }
        }
        return false;
    }

    private static boolean isAllowedUpdateUrl(String urlStr) {
        try {
            URL u = new URL(urlStr);
            String h = u.getHost() == null ? "" : u.getHost().toLowerCase(Locale.US);
            if ("http".equalsIgnoreCase(u.getProtocol()) && isPrivateLanHost(h) && urlStr.contains("/download/mojian.apk")) {
                return true;
            }
            if (!"https".equalsIgnoreCase(u.getProtocol())) return false;
            return "github.com".equals(h) || "api.github.com".equals(h) || h.endsWith(".githubusercontent.com");
        } catch (Exception e) {
            return false;
        }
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
        private final String reqId, initialUrl;
        private final long expectedSize;

        DownloadUpdateTask(String reqId, String urlStr, long expectedSize) {
            this.reqId = reqId;
            this.initialUrl = urlStr;
            this.expectedSize = expectedSize;
        }

        @Override
        public void run() {
            HttpURLConnection conn = null;
            File outFile = UpdateFileProvider.getUpdateApkFile(MainActivity.this);
            File partFile = new File(outFile.getParentFile(), UpdateFileProvider.APK_NAME + ".part");
            try {
                if (partFile.exists()) partFile.delete();
                String curUrl = initialUrl;
                int redirects = 0;
                while (true) {
                    if (!isAllowedUpdateUrl(curUrl)) {
                        throw new IOException("拒绝非 GitHub HTTPS 下载地址");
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

                long received = 0;
                long lastEmit = 0;
                byte[] buf = new byte[16384];
                try (InputStream is = conn.getInputStream();
                     FileOutputStream fos = new FileOutputStream(partFile)) {
                    int n;
                    while ((n = is.read(buf)) != -1) {
                        fos.write(buf, 0, n);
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
                // Verify ZIP/APK signature magic bytes (PK\x03\x04)
                try (InputStream chk = new java.io.FileInputStream(partFile)) {
                    byte[] magic = new byte[4];
                    if (chk.read(magic) != 4 || magic[0] != 0x50 || magic[1] != 0x4B || magic[2] != 0x03 || magic[3] != 0x04) {
                        throw new IOException("安装包格式异常");
                    }
                }
                // Verify APK package matches com.mojian.notes
                PackageInfo archive = getPackageManager().getPackageArchiveInfo(partFile.getAbsolutePath(), 0);
                if (archive == null || !getPackageName().equals(archive.packageName)) {
                    throw new IOException("安装包签名包名不匹配");
                }
                if (outFile.exists()) outFile.delete();
                if (!partFile.renameTo(outFile)) {
                    throw new IOException("写入更新缓存失败");
                }
                runOnUiThread(() -> triggerApkInstall(reqId));
            } catch (Exception e) {
                if (partFile.exists()) partFile.delete();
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

    private final class WebdavTask implements Runnable {
        private final String reqId, method, urlStr, username, password, body;

        WebdavTask(String reqId, String method, String urlStr, String username, String password, String body) {
            this.reqId = reqId;
            this.method = method;
            this.urlStr = urlStr;
            this.username = username;
            this.password = password;
            this.body = body;
        }

        @Override
        public void run() {
            int status = 0;
            String respBody = "";
            String errMsg = null;
            HttpURLConnection conn = null;
            try {
                URL url = new URL(urlStr);
                conn = (HttpURLConnection) url.openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(25000);
                conn.setInstanceFollowRedirects(true);
                try {
                    conn.setRequestMethod(method);
                } catch (Exception e) {
                    boolean patched = false;
                    try {
                        java.lang.reflect.Field f = HttpURLConnection.class.getDeclaredField("method");
                        f.setAccessible(true);
                        f.set(conn, method);
                        patched = true;
                    } catch (Exception ignored2) {
                    }
                    if (!patched) {
                        conn.setRequestMethod("GET");
                    }
                }
                String creds = (username == null ? "" : username) + ":" + (password == null ? "" : password);
                String auth = Base64.encodeToString(creds.getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
                conn.setRequestProperty("Authorization", "Basic " + auth);
                if ("PROPFIND".equalsIgnoreCase(method)) {
                    conn.setRequestProperty("Depth", "0");
                }
                if (body != null && !body.isEmpty() && ("PUT".equalsIgnoreCase(method) || "POST".equalsIgnoreCase(method))) {
                    byte[] data = body.getBytes(StandardCharsets.UTF_8);
                    conn.setDoOutput(true);
                    conn.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                    conn.setFixedLengthStreamingMode(data.length);
                    try (OutputStream os = conn.getOutputStream()) {
                        os.write(data);
                    }
                }
                status = conn.getResponseCode();
                InputStream is = status >= 400 ? conn.getErrorStream() : conn.getInputStream();
                if (is != null) {
                    ByteArrayOutputStream baos = new ByteArrayOutputStream();
                    byte[] buf = new byte[4096];
                    int n;
                    int totalBytes = 0;
                    int maxBytes = 50 * 1024 * 1024;
                    while ((n = is.read(buf)) != -1) {
                        totalBytes += n;
                        if (totalBytes > maxBytes) throw new IOException("远端文件过大 (>50MB)");
                        baos.write(buf, 0, n);
                    }
                    respBody = baos.toString(StandardCharsets.UTF_8.name());
                }
            } catch (Exception e) {
                errMsg = e.getMessage() == null ? e.toString() : e.getMessage();
            } finally {
                if (conn != null) conn.disconnect();
            }
            final int fStatus = status;
            final String fBody = respBody;
            final String fErr = errMsg;
            runOnUiThread(() -> {
                if (webView == null) return;
                String js = "(function(){var cb=window.__mojianWebdavCallbacks&&window.__mojianWebdavCallbacks["
                        + jsQuote(reqId) + "];if(cb)cb(" + fStatus + "," + jsQuote(fBody) + "," + jsQuote(fErr) + ");})();";
                webView.evaluateJavascript(js, null);
            });
        }
    }
}
