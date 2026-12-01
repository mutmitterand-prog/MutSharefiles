// Adapte le projet Android généré par « npx cap add android » :
// permissions, trafic HTTP local, téléchargements natifs, USB OTG (SAF + pilotes directs) et numéro de version.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const androidDir = path.join(root, 'android');
const manifestPath = path.join(androidDir, 'app/src/main/AndroidManifest.xml');
const gradlePath = path.join(androidDir, 'app/build.gradle');
const javaDir = path.join(androidDir, 'app/src/main/java/com/transfert/app');

function mustReplace(text, search, replacement, label) {
  const found = search instanceof RegExp ? search.test(text) : text.includes(search);
  if (!found) {
    throw new Error(`Patch Android impossible (${label}) : le modèle Capacitor a changé.`);
  }
  return text.replace(search, replacement);
}

// --- AndroidManifest.xml
let manifest = fs.readFileSync(manifestPath, 'utf8');
const wantedManifestLines = [
  ['android.permission.CAMERA', '<uses-permission android:name="android.permission.CAMERA" />'],
  ['android.permission.WRITE_EXTERNAL_STORAGE', '<uses-permission android:name="android.permission.WRITE_EXTERNAL_STORAGE" android:maxSdkVersion="28" />'],
  ['android.permission.ACCESS_NETWORK_STATE', '<uses-permission android:name="android.permission.ACCESS_NETWORK_STATE" />'],
  ['android.permission.ACCESS_WIFI_STATE', '<uses-permission android:name="android.permission.ACCESS_WIFI_STATE" />'],
  ['android.permission.FOREGROUND_SERVICE', '<uses-permission android:name="android.permission.FOREGROUND_SERVICE" />'],
  ['android.permission.FOREGROUND_SERVICE_DATA_SYNC', '<uses-permission android:name="android.permission.FOREGROUND_SERVICE_DATA_SYNC" />'],
  ['android.permission.WAKE_LOCK', '<uses-permission android:name="android.permission.WAKE_LOCK" />'],
  ['android.permission.POST_NOTIFICATIONS', '<uses-permission android:name="android.permission.POST_NOTIFICATIONS" />'],
  ['android.permission.REQUEST_INSTALL_PACKAGES', '<uses-permission android:name="android.permission.REQUEST_INSTALL_PACKAGES" />'],
  ['android.hardware.camera', '<uses-feature android:name="android.hardware.camera" android:required="false" />'],
  ['android.hardware.usb.host', '<uses-feature android:name="android.hardware.usb.host" android:required="false" />'],
];
for (const [needle, line] of wantedManifestLines) {
  if (!manifest.includes(needle)) manifest = mustReplace(manifest, '</manifest>', `    ${line}\n</manifest>`, needle);
}
// Android propose d'ouvrir TRANSFERT au branchement d'un support USB (et accorde alors l'accès à ce support).
if (!manifest.includes('USB_DEVICE_ATTACHED')) {
  manifest = mustReplace(
    manifest,
    '</activity>',
    `    <intent-filter>
                <action android:name="android.hardware.usb.action.USB_DEVICE_ATTACHED" />
            </intent-filter>
            <meta-data android:name="android.hardware.usb.action.USB_DEVICE_ATTACHED" android:resource="@xml/usb_device_filter" />
        </activity>`,
    'usb intent-filter',
  );
}
if (!manifest.includes('android:scheme="transfert"')) {
  manifest = mustReplace(
    manifest,
    '</activity>',
    `    <intent-filter>
                <action android:name="android.intent.action.VIEW" />
                <category android:name="android.intent.category.DEFAULT" />
                <category android:name="android.intent.category.BROWSABLE" />
                <data android:scheme="transfert" android:host="open" />
            </intent-filter>
        </activity>`,
    'transfert deep link intent-filter',
  );
}
if (!manifest.includes('android.intent.action.SEND')) {
  manifest = mustReplace(
    manifest,
    '</activity>',
    `    <intent-filter>
                <action android:name="android.intent.action.SEND" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="*/*" />
            </intent-filter>
            <intent-filter>
                <action android:name="android.intent.action.SEND_MULTIPLE" />
                <category android:name="android.intent.category.DEFAULT" />
                <data android:mimeType="*/*" />
            </intent-filter>
        </activity>`,
    'share intent-filters',
  );
}
if (!manifest.includes('.UsbTransferService')) {
  manifest = mustReplace(
    manifest,
    '</application>',
    `    <service
            android:name=".UsbTransferService"
            android:foregroundServiceType="dataSync"
            android:exported="false" />
    </application>`,
    'usb foreground service',
  );
}
if (!manifest.includes('transfert.files')) {
  manifest = mustReplace(
    manifest,
    '</application>',
    `    <provider
            android:name="androidx.core.content.FileProvider"
            android:authorities="\${applicationId}.transfert.files"
            android:exported="false"
            android:grantUriPermissions="true">
            <meta-data
                android:name="android.support.FILE_PROVIDER_PATHS"
                android:resource="@xml/transfert_file_paths" />
        </provider>
    </application>`,
    'transfert fileprovider',
  );
}
if (!manifest.includes('usesCleartextTraffic')) {
  manifest = mustReplace(manifest, '<application', '<application\n        android:usesCleartextTraffic="true"', 'cleartext');
}
fs.writeFileSync(manifestPath, manifest);

// --- MainActivity.java : téléchargements WebView, liens transfert:// et réception Share Sheet Android
fs.mkdirSync(javaDir, { recursive: true });
fs.writeFileSync(
  path.join(javaDir, 'MainActivity.java'),
  `package com.transfert.app;

import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import android.webkit.URLUtil;
import android.webkit.WebView;
import android.widget.Toast;
import androidx.activity.OnBackPressedCallback;
import com.getcapacitor.BridgeActivity;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public class MainActivity extends BridgeActivity {
    private static final Pattern CD_UTF8 = Pattern.compile("filename\\\\*\\\\s*=\\\\s*UTF-8''([^;\\\\s]+)", Pattern.CASE_INSENSITIVE);
    private static final Pattern CD_PLAIN = Pattern.compile("filename\\\\s*=\\\\s*\\"([^\\"]+)\\"|filename\\\\s*=\\\\s*([^;\\\\s]+)", Pattern.CASE_INSENSITIVE);

    private static String extractDownloadFileName(String url, String contentDisposition, String mimeType) {
        if (contentDisposition != null && !contentDisposition.isEmpty()) {
            Matcher mUtf8 = CD_UTF8.matcher(contentDisposition);
            if (mUtf8.find()) {
                String decoded = Uri.decode(mUtf8.group(1));
                if (decoded != null && !decoded.trim().isEmpty()) return safeShareName(decoded);
            }
            Matcher mPlain = CD_PLAIN.matcher(contentDisposition);
            if (mPlain.find()) {
                String raw = mPlain.group(1) != null ? mPlain.group(1) : mPlain.group(2);
                if (raw != null && !raw.trim().isEmpty()) return safeShareName(raw);
            }
        }
        return safeShareName(URLUtil.guessFileName(url, contentDisposition, mimeType));
    }
    private static boolean isAllowedLocalHttpUrl(String raw) {
        if (raw == null || raw.isEmpty()) return false;
        Uri u = Uri.parse(raw);
        if (!"http".equalsIgnoreCase(u.getScheme())) return false;
        String host = u.getHost();
        if (host == null || host.isEmpty()) return false;
        if (host.endsWith(".local")) return true;
        String[] parts = host.split("\\\\.");
        if (parts.length != 4) return false;
        try {
            int a = Integer.parseInt(parts[0]);
            int b = Integer.parseInt(parts[1]);
            int c = Integer.parseInt(parts[2]);
            int d = Integer.parseInt(parts[3]);
            if (a < 0 || a > 255 || b < 0 || b > 255 || c < 0 || c > 255 || d < 0 || d > 255) return false;
            return a == 10
                || (a == 192 && b == 168)
                || (a == 172 && b >= 16 && b <= 31)
                || (a == 169 && b == 254);
        } catch (NumberFormatException e) {
            return false;
        }
    }

    private static String safeShareName(String name) {
        String n = (name == null ? "fichier-partage" : name).replaceAll("[\\\\\\\\/:*?\\"<>|\\\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "fichier-partage";
        return n.length() > 160 ? n.substring(0, 160) : n;
    }

    private static File uniqueShareFile(File dir, String name) {
        File f = new File(dir, name);
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int k = 1; f.exists(); k++) f = new File(dir, base + " (" + k + ")" + ext);
        return f;
    }

    private void stageSharedIntent(Intent intent) {
        String action = intent.getAction();
        final List<Uri> uris = new ArrayList<>();
        if (Intent.ACTION_SEND.equals(action)) {
            Uri stream = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableExtra(Intent.EXTRA_STREAM);
            if (stream != null) uris.add(stream);
        } else if (Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            ArrayList<Uri> list = Build.VERSION.SDK_INT >= 33
                ? intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM, Uri.class)
                : intent.getParcelableArrayListExtra(Intent.EXTRA_STREAM);
            if (list != null) uris.addAll(list);
        }
        if (uris.isEmpty() && intent.getClipData() != null) {
            android.content.ClipData clip = intent.getClipData();
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) uris.add(u);
            }
        }
        final String sharedText = intent.getStringExtra(Intent.EXTRA_TEXT);
        setIntent(new Intent(Intent.ACTION_MAIN));
        if (uris.isEmpty() && (sharedText == null || sharedText.isEmpty())) return;

        new Thread(() -> {
            File dir = new File(getCacheDir(), "shared-incoming");
            if (dir.exists()) {
                File[] old = dir.listFiles();
                if (old != null) { for (File f : old) f.delete(); }
            } else {
                dir.mkdirs();
            }
            ContentResolver cr = getContentResolver();
            int staged = 0;
            for (Uri u : uris) {
                String name = "fichier-partage";
                try (Cursor c = cr.query(u, null, null, null, null)) {
                    if (c != null && c.moveToFirst()) {
                        int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                        if (i >= 0 && !c.isNull(i)) name = c.getString(i);
                    }
                } catch (Exception ignored) { /* ignoré */ }
                File outFile = uniqueShareFile(dir, safeShareName(name));
                try (InputStream in = cr.openInputStream(u); FileOutputStream out = new FileOutputStream(outFile)) {
                    if (in == null) continue;
                    byte[] buf = new byte[256 * 1024];
                    int n;
                    while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
                    out.flush();
                    staged++;
                } catch (Exception ignored) {
                    outFile.delete();
                }
            }
            if (staged == 0 && sharedText != null && !sharedText.isEmpty()) {
                File txtFile = uniqueShareFile(dir, "note-partagee.txt");
                try (FileOutputStream out = new FileOutputStream(txtFile)) {
                    out.write(sharedText.getBytes(StandardCharsets.UTF_8));
                    staged++;
                } catch (Exception ignored) {
                    txtFile.delete();
                }
            }
            if (staged > 0 && getBridge() != null && getBridge().getWebView() != null) {
                String baseUrl = getBridge().getLocalUrl();
                if (baseUrl == null || baseUrl.isEmpty()) baseUrl = "https://localhost";
                final String shareUrl = baseUrl + "/index.html?action=share";
                getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(shareUrl));
            }
        }, "stage-share").start();
    }

    private void handleTransfertIntent(Intent intent) {
        if (intent == null) return;
        String action = intent.getAction();
        if (Intent.ACTION_SEND.equals(action) || Intent.ACTION_SEND_MULTIPLE.equals(action)) {
            stageSharedIntent(intent);
            return;
        }
        Uri data = intent.getData();
        if (data == null || !"transfert".equals(data.getScheme()) || !"open".equals(data.getHost())) return;
        final String target = data.getQueryParameter("url");
        setIntent(new Intent(Intent.ACTION_MAIN));
        if (!isAllowedLocalHttpUrl(target)) return;
        if (getBridge() != null && getBridge().getWebView() != null) {
            getBridge().getWebView().post(() -> getBridge().getWebView().loadUrl(target));
        }
    }

    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(UsbStoragePlugin.class);
        registerPlugin(UsbDirectPlugin.class);
        registerPlugin(LanPlugin.class);
        super.onCreate(savedInstanceState);
        WifiBinder.start(getApplicationContext());
        final OnBackPressedCallback backCallback = new OnBackPressedCallback(true) {
            @Override
            public void handleOnBackPressed() {
                final OnBackPressedCallback self = this;
                if (getBridge() == null || getBridge().getWebView() == null) {
                    self.setEnabled(false);
                    getOnBackPressedDispatcher().onBackPressed();
                    self.setEnabled(true);
                    return;
                }
                final WebView webView = getBridge().getWebView();
                webView.evaluateJavascript(
                    "(function(){try{return window.__transfertHandleBack ? Boolean(window.__transfertHandleBack()) : false;}catch(e){return false;}})()",
                    value -> {
                        if ("true".equals(value)) {
                            return;
                        }
                        runOnUiThread(() -> {
                            self.setEnabled(false);
                            getOnBackPressedDispatcher().onBackPressed();
                            self.setEnabled(true);
                        });
                    }
                );
            }
        };
        getOnBackPressedDispatcher().addCallback(this, backCallback);
    }

    @Override
    protected void onNewIntent(Intent intent) {
        super.onNewIntent(intent);
        setIntent(intent);
        handleTransfertIntent(intent);
    }

    @Override
    public void onStart() {
        super.onStart();
        getBridge().getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                Toast.makeText(MainActivity.this, "Ce type de téléchargement n'est pas pris en charge.", Toast.LENGTH_LONG).show();
                return;
            }
            String webUrl = getBridge() != null && getBridge().getWebView() != null ? getBridge().getWebView().getUrl() : null;
            String currentHost = webUrl != null ? Uri.parse(webUrl).getHost() : null;
            String targetHost = Uri.parse(url).getHost();
            boolean sameHost = currentHost != null && currentHost.equalsIgnoreCase(targetHost);
            if (!sameHost && !isAllowedLocalHttpUrl(url)) {
                Toast.makeText(MainActivity.this, "Adresse de téléchargement non autorisée.", Toast.LENGTH_LONG).show();
                return;
            }
            final String fileName = extractDownloadFileName(url, contentDisposition, mimeType);
            Toast.makeText(MainActivity.this, "Téléchargement démarré : " + fileName, Toast.LENGTH_SHORT).show();
            new Thread(() -> {
                ContentResolver cr = getContentResolver();
                Uri target = null;
                File legacy = null;
                HttpURLConnection conn = null;
                WifiManager.WifiLock wifiLock = null;
                PowerManager.WakeLock wakeLock = null;
                UsbTransferService.start(getApplicationContext(), "Téléchargement", fileName);
                try {
                    try {
                        WifiManager wm = (WifiManager) getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                        if (wm != null) {
                            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "transfert:webview-dl");
                            wifiLock.setReferenceCounted(false);
                            wifiLock.acquire();
                        }
                    } catch (Exception ignored) {}
                    try {
                        PowerManager pm = (PowerManager) getApplicationContext().getSystemService(Context.POWER_SERVICE);
                        if (pm != null) {
                            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "transfert:webview-dl");
                            wakeLock.setReferenceCounted(false);
                            wakeLock.acquire(60L * 60L * 1000L);
                        }
                    } catch (Exception ignored) {}

                    URL parsed = new URL(url);
                    if (!"http".equals(parsed.getProtocol()) && !"https".equals(parsed.getProtocol())) {
                        throw new IOException("Protocole invalide");
                    }
                    conn = (HttpURLConnection) parsed.openConnection();
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setUseCaches(false);
                    conn.setInstanceFollowRedirects(false);
                    int status = conn.getResponseCode();
                    if (status < 200 || status >= 300) {
                        throw new IOException("HTTP " + status);
                    }

                    OutputStream out;
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, fileName);
                        int dot = fileName.lastIndexOf('.');
                        String ext = dot > 0 && dot < fileName.length() - 1 ? fileName.substring(dot + 1).toLowerCase() : "";
                        String sysMime = !ext.isEmpty() ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) : null;
                        if (sysMime != null && !sysMime.isEmpty() && !"application/octet-stream".equalsIgnoreCase(sysMime)) {
                            values.put(MediaStore.Downloads.MIME_TYPE, sysMime);
                        }
                        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/TRANSFERT");
                        values.put(MediaStore.Downloads.IS_PENDING, 1);
                        try {
                            target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        } catch (IllegalArgumentException ignored) {
                            target = null;
                        }
                        if (target == null && values.containsKey(MediaStore.Downloads.MIME_TYPE)) {
                            values.remove(MediaStore.Downloads.MIME_TYPE);
                            target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        }
                        if (target == null) throw new IOException("Création impossible dans Téléchargements");
                        out = cr.openOutputStream(target);
                    } else {
                        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT");
                        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Dossier TRANSFERT inaccessible");
                        legacy = uniqueShareFile(dir, fileName);
                        out = new FileOutputStream(legacy);
                    }
                    if (out == null) throw new IOException("Flux d'écriture indisponible");

                    try (InputStream in = conn.getInputStream(); OutputStream closeOut = out) {
                        byte[] buf = new byte[1024 * 1024];
                        int n;
                        while ((n = in.read(buf)) >= 0) closeOut.write(buf, 0, n);
                        closeOut.flush();
                    }
                    if (target != null) {
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        cr.update(target, done, null, null);
                    }
                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Enregistré dans Téléchargements/TRANSFERT : " + fileName,
                        Toast.LENGTH_LONG
                    ).show());
                } catch (Exception e) {
                    if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) {} }
                    if (legacy != null) legacy.delete();
                    final String msg = e.getMessage() != null ? e.getMessage() : "Erreur";
                    runOnUiThread(() -> Toast.makeText(
                        MainActivity.this,
                        "Échec du téléchargement : " + msg,
                        Toast.LENGTH_LONG
                    ).show());
                } finally {
                    if (conn != null) conn.disconnect();
                    UsbTransferService.stop(getApplicationContext());
                    if (wifiLock != null && wifiLock.isHeld()) { try { wifiLock.release(); } catch (Exception ignored) {} }
                    if (wakeLock != null && wakeLock.isHeld()) { try { wakeLock.release(); } catch (Exception ignored) {} }
                }
            }, "webview-dl").start();
        });
        handleTransfertIntent(getIntent());
    }
}
`,
);

// --- Plugin SAF : navigation et copie en flux des fichiers sur un support USB (en arrière-plan, avec sous-dossiers).
const pluginPath = path.join(javaDir, 'UsbStoragePlugin.java');
fs.writeFileSync(pluginPath, `package com.transfert.app;

import android.app.Activity;
import android.content.ActivityNotFoundException;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.*;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;
import org.json.JSONObject;

@CapacitorPlugin(name = "UsbStorage")
public class UsbStoragePlugin extends Plugin {
    private String pendingTargetUri;
    private volatile boolean copying;
    private volatile boolean cancelRequested;
    private volatile long copyDone;
    private volatile long copyTotal;
    private volatile String copyName = "";

    private Uri resolveTargetFolderUri(String currentRaw, String treeRaw) {
        String raw = currentRaw != null && !currentRaw.isEmpty() ? currentRaw : treeRaw;
        if (raw == null || raw.isEmpty()) return null;
        Uri u = Uri.parse(raw);
        if (raw.contains("/document/")) return u;
        return DocumentsContract.buildDocumentUriUsingTree(u, DocumentsContract.getTreeDocumentId(u));
    }

    private boolean isSafDirectoryWritable(ContentResolver cr, Uri treeUri, Uri dirUri) {
        if (dirUri != null) {
            try (Cursor c = cr.query(dirUri, new String[]{DocumentsContract.Document.COLUMN_FLAGS}, null, null, null)) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) {
                    int flags = c.getInt(0);
                    int writeFlags = DocumentsContract.Document.FLAG_DIR_SUPPORTS_CREATE | DocumentsContract.Document.FLAG_SUPPORTS_WRITE;
                    if ((flags & writeFlags) != 0) return true;
                    return false;
                }
            } catch (Exception ignored) { /* repli */ }
        }
        if (treeUri != null) {
            DocumentFile treeDoc = DocumentFile.fromTreeUri(getContext(), treeUri);
            if (treeDoc != null && treeDoc.canWrite()) return true;
        }
        if (dirUri != null) {
            DocumentFile singleDoc = DocumentFile.fromSingleUri(getContext(), dirUri);
            if (singleDoc != null && singleDoc.canWrite()) return true;
        }
        return false;
    }

    private static String mediaStoreMimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot > 0 && dot < name.length() - 1 ? name.substring(dot + 1).toLowerCase() : "";
        if (ext.isEmpty()) return null;
        String sysMime = MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext);
        if (sysMime != null && !sysMime.isEmpty() && !"application/octet-stream".equalsIgnoreCase(sysMime)) {
            return sysMime;
        }
        return null;
    }

    private static Uri createDownloadMediaStoreEntry(ContentResolver cr, String name, String relFolder) throws IOException {
        String relPath = Environment.DIRECTORY_DOWNLOADS + "/" + relFolder;
        String safeMime = mediaStoreMimeFor(name);
        ContentValues values = new ContentValues();
        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
        if (safeMime != null) {
            values.put(MediaStore.Downloads.MIME_TYPE, safeMime);
        }
        values.put(MediaStore.Downloads.RELATIVE_PATH, relPath);
        values.put(MediaStore.Downloads.IS_PENDING, 1);
        Uri target = null;
        try {
            target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        } catch (IllegalArgumentException ignored) {
            target = null;
        }
        if (target == null && safeMime != null) {
            values.remove(MediaStore.Downloads.MIME_TYPE);
            target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
        }
        if (target == null) throw new IOException("Impossible de créer " + name);
        return target;
    }

    @PluginMethod public void pickUsb(PluginCall call) {
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT_TREE);
        intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION | Intent.FLAG_GRANT_PERSISTABLE_URI_PERMISSION);
        startActivityForResult(call, intent, "treePicked");
    }

    @ActivityCallback private void treePicked(PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) { call.reject("Sélection annulée"); return; }
        Uri uri = result.getData().getData();
        if (uri == null) { call.reject("Sélection invalide"); return; }
        try {
            int flags = result.getData().getFlags() & (Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION);
            if (flags == 0) flags = Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_GRANT_WRITE_URI_PERMISSION;
            getContext().getContentResolver().takePersistableUriPermission(uri, flags);
            getContext().getSharedPreferences("usb_storage", 0).edit().putString("tree", uri.toString()).apply();
            JSObject out = new JSObject();
            out.put("uri", uri.toString());
            call.resolve(out);
        } catch (Exception e) { call.reject("Permission USB non conservable : " + e.getMessage()); }
    }

    @PluginMethod public void list(final PluginCall call) {
        new Thread(() -> {
            String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
            String raw = call.getString("uri");
            if (raw == null || raw.isEmpty()) raw = treeRaw;
            if (raw == null || treeRaw == null) { call.reject("Aucun support USB sélectionné"); return; }
            Uri current = Uri.parse(raw);
            Uri tree = Uri.parse(treeRaw);
            String documentId;
            try { documentId = current.toString().contains("/document/") ? DocumentsContract.getDocumentId(current) : DocumentsContract.getTreeDocumentId(current); }
            catch (Exception e) { documentId = DocumentsContract.getTreeDocumentId(tree); }

            ContentResolver cr = getContext().getContentResolver();
            String folderName = "Support USB";
            try {
                Uri selfDoc = DocumentsContract.buildDocumentUriUsingTree(tree, documentId);
                try (Cursor sc = cr.query(selfDoc, new String[]{DocumentsContract.Document.COLUMN_DISPLAY_NAME}, null, null, null)) {
                    if (sc != null && sc.moveToFirst() && !sc.isNull(0)) folderName = sc.getString(0);
                }
            } catch (Exception ignored) { /* repli */ }

            Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, documentId);
            List<JSObject> entries = new ArrayList<>();
            try (Cursor cursor = cr.query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE, DocumentsContract.Document.COLUMN_SIZE}, null, null, null)) {
                if (cursor == null) throw new IOException("Le système ne répond pas au support USB");
                int idCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
                int nameCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
                int mimeCol = cursor.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE);
                int sizeCol = cursor.getColumnIndex(DocumentsContract.Document.COLUMN_SIZE);
                while (cursor.moveToNext()) {
                    String childId = cursor.getString(idCol);
                    String childName = cursor.getString(nameCol);
                    String mime = cursor.getString(mimeCol);
                    JSObject item = new JSObject();
                    item.put("name", childName == null ? "Sans nom" : childName);
                    item.put("uri", DocumentsContract.buildDocumentUriUsingTree(tree, childId).toString());
                    item.put("directory", DocumentsContract.Document.MIME_TYPE_DIR.equals(mime));
                    item.put("size", sizeCol >= 0 && !cursor.isNull(sizeCol) ? cursor.getLong(sizeCol) : 0);
                    entries.add(item);
                }
            } catch (Exception e) { call.reject("Dossier USB inaccessible ou support débranché : " + e.getMessage()); return; }

            Collections.sort(entries, new Comparator<JSObject>() {
                @Override public int compare(JSObject a, JSObject b) {
                    boolean ad = a.optBoolean("directory", false);
                    boolean bd = b.optBoolean("directory", false);
                    if (ad != bd) return ad ? -1 : 1;
                    return a.optString("name", "").compareToIgnoreCase(b.optString("name", ""));
                }
            });
            JSArray items = new JSArray();
            for (JSObject item : entries) items.put(item);

            Uri targetDirUri = resolveTargetFolderUri(raw, treeRaw);
            boolean writable = isSafDirectoryWritable(cr, tree, targetDirUri);
            JSObject out = new JSObject();
            out.put("name", folderName);
            out.put("writable", writable);
            out.put("writeNotice", writable ? "Lecture et écriture prises en charge (SAF)." : "Ce support est monté en lecture seule par Android.");
            out.put("items", items);
            call.resolve(out);
        }, "saf-list").start();
    }

    @PluginMethod public void createDirectory(final PluginCall call) {
        final String name = call.getString("name");
        if (name == null || name.trim().isEmpty()) { call.reject("Indiquez un nom de dossier."); return; }
        new Thread(() -> {
            String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
            String curRaw = call.getString("uri");
            Uri parentUri = resolveTargetFolderUri(curRaw, treeRaw);
            if (parentUri == null) { call.reject("Support USB manquant"); return; }
            try {
                Uri created = DocumentsContract.createDocument(getContext().getContentResolver(), parentUri, DocumentsContract.Document.MIME_TYPE_DIR, name.trim());
                if (created == null) throw new IOException("Impossible de créer le dossier sur le support USB");
                JSObject r = new JSObject();
                r.put("name", name.trim());
                r.put("uri", created.toString());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Création de dossier impossible : " + e.getMessage());
            }
        }, "saf-mkdir").start();
    }

    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int k = 1; f.exists(); k++) f = new File(dir, base + " (" + k + ")" + ext);
        return f;
    }

    @PluginMethod public void copyToDownloads(final PluginCall call) {
        new Thread(() -> {
            String raw = call.getString("uri");
            if (raw == null) { call.reject("Fichier USB manquant"); return; }
            Uri source = Uri.parse(raw);
            String name = call.getString("name", "fichier-usb");
            ContentResolver cr = getContext().getContentResolver();
            Uri target = null;
            File legacy = null;
            try {
                OutputStream out;
                if (Build.VERSION.SDK_INT >= 29) {
                    target = createDownloadMediaStoreEntry(cr, name, "TRANSFERT");
                    out = cr.openOutputStream(target);
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT");
                    if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier TRANSFERT");
                    legacy = uniqueFile(dir, name);
                    out = new FileOutputStream(legacy);
                }
                if (out == null) throw new IOException("Flux de sortie indisponible");
                try (InputStream in = cr.openInputStream(source); OutputStream closeOut = out) {
                    if (in == null) throw new IOException("Flux source indisponible");
                    byte[] buffer = new byte[1024 * 1024];
                    int n;
                    while ((n = in.read(buffer)) >= 0) closeOut.write(buffer, 0, n);
                    closeOut.flush();
                }
                if (target != null) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    cr.update(target, done, null, null);
                }
                JSObject result = new JSObject();
                result.put("name", name);
                result.put("uri", target != null ? target.toString() : Uri.fromFile(legacy).toString());
                call.resolve(result);
            } catch (Exception e) {
                if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
                if (legacy != null) legacy.delete();
                call.reject("Échec de copie USB : " + e.getMessage());
            }
        }, "saf-copy-down").start();
    }

    private void copySafTreeRecursive(ContentResolver cr, Uri tree, String docId, String relDir, int[] countOut, long[] bytesOut) throws IOException {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        List<String[]> dirs = new ArrayList<>();
        List<String[]> files = new ArrayList<>();
        try (Cursor c = cr.query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
            if (c == null) return;
            int idCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int nameCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int mimeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE);
            while (c.moveToNext()) {
                String cid = c.getString(idCol);
                String cname = c.getString(nameCol);
                String cmime = c.getString(mimeCol);
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(cmime)) dirs.add(new String[]{cid, cname});
                else files.add(new String[]{cid, cname, cmime});
            }
        }
        for (String[] f : files) {
            Uri srcUri = DocumentsContract.buildDocumentUriUsingTree(tree, f[0]);
            String fname = (f[1] == null || f[1].isEmpty()) ? "fichier" : f[1];
            String fmime = (f[2] == null || f[2].isEmpty()) ? "application/octet-stream" : f[2];
            Uri target = null;
            File legacy = null;
            try {
                OutputStream out;
                if (Build.VERSION.SDK_INT >= 29) {
                    target = createDownloadMediaStoreEntry(cr, fname, "TRANSFERT/" + relDir);
                    out = cr.openOutputStream(target);
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT/" + relDir);
                    if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier");
                    legacy = uniqueFile(dir, fname);
                    out = new FileOutputStream(legacy);
                }
                if (out == null) throw new IOException("Flux de sortie indisponible");
                try (InputStream in = cr.openInputStream(srcUri); OutputStream closeOut = out) {
                    if (in == null) throw new IOException("Flux source indisponible");
                    byte[] buf = new byte[1024 * 1024];
                    int n;
                    while ((n = in.read(buf)) >= 0) {
                        closeOut.write(buf, 0, n);
                        bytesOut[0] += n;
                    }
                    closeOut.flush();
                }
                if (target != null) {
                    ContentValues done = new ContentValues();
                    done.put(MediaStore.Downloads.IS_PENDING, 0);
                    cr.update(target, done, null, null);
                }
                countOut[0] += 1;
            } catch (Exception e) {
                if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
                if (legacy != null) legacy.delete();
                throw e instanceof IOException ? (IOException) e : new IOException(e.getMessage(), e);
            }
        }
        for (String[] d : dirs) {
            String subName = (d[1] == null || d[1].isEmpty()) ? "dossier" : d[1];
            copySafTreeRecursive(cr, tree, d[0], relDir + "/" + subName, countOut, bytesOut);
        }
    }

    @PluginMethod public void copyFolderToDownloads(final PluginCall call) {
        new Thread(() -> {
            String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
            String raw = call.getString("uri");
            if (raw == null || treeRaw == null) { call.reject("Dossier USB manquant"); return; }
            Uri folderUri = Uri.parse(raw);
            Uri tree = Uri.parse(treeRaw);
            String docId = raw.contains("/document/") ? DocumentsContract.getDocumentId(folderUri) : DocumentsContract.getTreeDocumentId(folderUri);
            String folderName = call.getString("name", "dossier-usb");
            int[] countOut = new int[]{0};
            long[] bytesOut = new long[]{0L};
            try {
                copySafTreeRecursive(getContext().getContentResolver(), tree, docId, folderName, countOut, bytesOut);
                JSObject r = new JSObject();
                r.put("name", folderName);
                r.put("files", countOut[0]);
                r.put("bytes", bytesOut[0]);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Échec de copie du dossier : " + e.getMessage());
            }
        }, "saf-copy-folder").start();
    }

    @PluginMethod public void previewFile(final PluginCall call) {
        new Thread(() -> {
            String raw = call.getString("uri");
            if (raw == null) { call.reject("Fichier USB manquant"); return; }
            Uri source = Uri.parse(raw);
            String name = call.getString("name", "fichier-usb");
            ContentResolver cr = getContext().getContentResolver();
            String mime = cr.getType(source);
            if (mime == null || mime.isEmpty()) {
                int dot = name.lastIndexOf('.');
                String ext = dot > 0 ? name.substring(dot + 1).toLowerCase() : "";
                mime = !ext.isEmpty() ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) : null;
            }
            if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
            File previewDir = new File(getContext().getCacheDir(), "usb-preview");
            if (!previewDir.exists()) previewDir.mkdirs();
            File[] old = previewDir.listFiles();
            if (old != null) { for (File f : old) f.delete(); }
            File outFile = new File(previewDir, name.replaceAll("[\\\\\\\\/:*?\\"<>|]", "_"));
            try (InputStream in = cr.openInputStream(source); FileOutputStream out = new FileOutputStream(outFile)) {
                if (in == null) throw new IOException("Flux source indisponible");
                byte[] buf = new byte[1024 * 1024];
                int n;
                while ((n = in.read(buf)) >= 0) out.write(buf, 0, n);
                out.flush();
                Uri contentUri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".transfert.files", outFile);
                JSObject r = new JSObject();
                r.put("name", name);
                r.put("mimeType", mime);
                r.put("filePath", outFile.getAbsolutePath());
                r.put("contentUri", contentUri.toString());
                call.resolve(r);
            } catch (Exception e) {
                outFile.delete();
                call.reject("Ouverture impossible : " + e.getMessage());
            }
        }, "saf-preview").start();
    }

    @PluginMethod public void openExternal(PluginCall call) {
        String rawUri = call.getString("contentUri", "");
        String mime = call.getString("mimeType", "");
        if (rawUri == null || rawUri.isEmpty()) { call.reject("Fichier introuvable"); return; }
        try {
            Uri uri = Uri.parse(rawUri);
            if (mime == null || mime.isEmpty() || "application/octet-stream".equalsIgnoreCase(mime)) {
                String detected = getContext().getContentResolver().getType(uri);
                mime = (detected != null && !detected.isEmpty() && !"application/octet-stream".equalsIgnoreCase(detected)) ? detected : "*/*";
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Aucune application sur ce téléphone ne sait ouvrir ce type de fichier.");
        } catch (Exception e) {
            call.reject("Ouverture impossible : " + e.getMessage());
        }
    }

    @PluginMethod public void copyFromPhone(PluginCall call) {
        String cur = call.getString("uri");
        String tree = call.getString("treeUri");
        if ((cur == null || cur.isEmpty()) && (tree == null || tree.isEmpty())) { call.reject("Support USB manquant"); return; }
        pendingTargetUri = (cur != null && !cur.isEmpty()) ? cur : tree;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, intent, "phoneFilePicked");
    }

    @ActivityCallback private void phoneFilePicked(final PluginCall call, final ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) { call.reject("Sélection annulée"); return; }
        final List<Uri> sources = new ArrayList<>();
        Intent data = result.getData();
        ClipData clip = data.getClipData();
        if (clip != null) {
            for (int i = 0; i < clip.getItemCount(); i++) {
                Uri u = clip.getItemAt(i).getUri();
                if (u != null) sources.add(u);
            }
        } else if (data.getData() != null) {
            sources.add(data.getData());
        }
        if (sources.isEmpty()) { call.reject("Aucun fichier sélectionné"); return; }

        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = sources.size() + " fichier(s)";
        UsbTransferService.start(getContext(), "Envoi vers support USB", copyName);

        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
            String effectiveTree = call.getString("treeUri") != null ? call.getString("treeUri") : treeRaw;
            Uri parentDocUri = resolveTargetFolderUri(pendingTargetUri != null ? pendingTargetUri : call.getString("uri"), effectiveTree);
            if (parentDocUri == null) {
                copying = false;
                UsbTransferService.stop(getContext());
                call.reject("Dossier USB introuvable");
                return;
            }

            try {
                long totalBytes = 0;
                List<String> names = new ArrayList<>();
                List<String> mimes = new ArrayList<>();
                for (Uri source : sources) {
                    String name = "fichier";
                    try (Cursor c = cr.query(source, null, null, null, null)) {
                        if (c != null && c.moveToFirst()) {
                            int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                            int sIdx = c.getColumnIndex(OpenableColumns.SIZE);
                            if (i >= 0 && !c.isNull(i)) name = c.getString(i);
                            if (sIdx >= 0 && !c.isNull(sIdx)) totalBytes += Math.max(0L, c.getLong(sIdx));
                        }
                    } catch (Exception ignored) { /* repli */ }
                    names.add(name);
                    String mime = cr.getType(source);
                    if (mime == null || mime.isEmpty()) {
                        int dot = name.lastIndexOf('.');
                        String ext = dot > 0 && dot < name.length() - 1 ? name.substring(dot + 1).toLowerCase() : "";
                        mime = !ext.isEmpty() ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) : null;
                    }
                    if (mime == null || mime.isEmpty()) mime = "application/octet-stream";
                    mimes.add(mime);
                }
                copyTotal = totalBytes;

                String lastName = "";
                long accumulated = 0;
                for (int idx = 0; idx < sources.size(); idx++) {
                    if (cancelRequested) throw new IOException("Copie annulée");
                    Uri source = sources.get(idx);
                    String name = names.get(idx);
                    String mime = mimes.get(idx);
                    copyName = name;
                    Uri destUri = DocumentsContract.createDocument(cr, parentDocUri, mime, name);
                    if (destUri == null) throw new IOException("Impossible de créer « " + name + " » sur le support USB (lecture seule ou permissions insuffisantes).");
                    try (InputStream in = cr.openInputStream(source); OutputStream out = cr.openOutputStream(destUri)) {
                        if (in == null || out == null) throw new IOException("Flux indisponible");
                        byte[] buffer = new byte[1024 * 1024];
                        int n;
                        while ((n = in.read(buffer)) >= 0) {
                            if (cancelRequested) throw new IOException("Copie annulée");
                            out.write(buffer, 0, n);
                            accumulated += n;
                            copyDone = accumulated;
                        }
                        out.flush();
                    } catch (Exception e) {
                        try { DocumentsContract.deleteDocument(cr, destUri); } catch (Exception ignored) { /* ignoré */ }
                        throw e;
                    }
                    lastName = name;
                }
                JSObject resultJson = new JSObject();
                resultJson.put("count", sources.size());
                resultJson.put("bytes", accumulated);
                resultJson.put("name", sources.size() == 1 ? lastName : sources.size() + " fichiers");
                call.resolve(resultJson);
            } catch (Exception e) {
                call.reject("Échec de copie vers USB : " + e.getMessage());
            } finally {
                copying = false;
                UsbTransferService.stop(getContext());
            }
        }, "saf-copy-up").start();
    }

    @PluginMethod public void progress(PluginCall call) {
        JSObject r = new JSObject();
        r.put("copying", copying);
        r.put("done", copyDone);
        r.put("total", copyTotal);
        r.put("name", copyName);
        call.resolve(r);
    }

    @PluginMethod public void cancel(PluginCall call) {
        cancelRequested = true;
        call.resolve();
    }

    @PluginMethod public void copyEntriesToDownloads(final PluginCall call) {
        if (copying) { call.reject("Une copie est déjà en cours."); return; }
        final JSArray urisArr = call.getArray("uris");
        final JSArray namesArr = call.getArray("names");
        final JSArray dirsArr = call.getArray("dirs");
        final String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
        if (urisArr == null || urisArr.length() == 0 || treeRaw == null) { call.reject("Sélection ou support USB manquant."); return; }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = urisArr.length() + " élément(s)";
        UsbTransferService.start(getContext(), "Copie multiple USB", copyName);
        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            Uri tree = Uri.parse(treeRaw);
            int[] countOut = new int[]{0};
            long[] bytesOut = new long[]{0L};
            try {
                for (int i = 0; i < urisArr.length(); i++) {
                    if (cancelRequested) throw new IOException("Copie annulée");
                    String raw = urisArr.optString(i, "");
                    String nm = namesArr != null ? namesArr.optString(i, "fichier") : "fichier";
                    boolean isDir = dirsArr != null && dirsArr.optBoolean(i, false);
                    copyName = nm;
                    if (isDir) {
                        Uri u = Uri.parse(raw);
                        String docId = raw.contains("/document/") ? DocumentsContract.getDocumentId(u) : DocumentsContract.getTreeDocumentId(u);
                        copySafTreeRecursive(cr, tree, docId, nm, countOut, bytesOut);
                        copyDone = bytesOut[0];
                    } else {
                        Uri srcUri = Uri.parse(raw);
                        Uri target = null;
                        File legacy = null;
                        try {
                            OutputStream out;
                            if (Build.VERSION.SDK_INT >= 29) {
                                target = createDownloadMediaStoreEntry(cr, nm, "TRANSFERT");
                                out = cr.openOutputStream(target);
                            } else {
                                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT");
                                if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer TRANSFERT");
                                legacy = uniqueFile(dir, nm);
                                out = new FileOutputStream(legacy);
                            }
                            if (out == null) throw new IOException("Flux de sortie indisponible");
                            try (InputStream in = cr.openInputStream(srcUri); OutputStream closeOut = out) {
                                if (in == null) throw new IOException("Flux source indisponible");
                                byte[] buf = new byte[1024 * 1024];
                                int n;
                                while ((n = in.read(buf)) >= 0) {
                                    if (cancelRequested) throw new IOException("Copie annulée");
                                    closeOut.write(buf, 0, n);
                                    bytesOut[0] += n;
                                    copyDone = bytesOut[0];
                                }
                                closeOut.flush();
                            }
                            if (target != null) {
                                ContentValues done = new ContentValues();
                                done.put(MediaStore.Downloads.IS_PENDING, 0);
                                cr.update(target, done, null, null);
                            }
                            countOut[0] += 1;
                        } catch (Exception ex) {
                            if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
                            if (legacy != null) legacy.delete();
                            throw ex;
                        }
                    }
                }
                JSObject r = new JSObject();
                r.put("files", countOut[0]);
                r.put("bytes", bytesOut[0]);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Échec de copie : " + e.getMessage());
            } finally {
                copying = false;
                UsbTransferService.stop(getContext());
            }
        }, "saf-copy-batch").start();
    }

    @PluginMethod public void deleteEntries(final PluginCall call) {
        final JSArray urisArr = call.getArray("uris");
        if (urisArr == null || urisArr.length() == 0) { call.reject("Aucun élément sélectionné."); return; }
        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            int deleted = 0;
            try {
                for (int i = 0; i < urisArr.length(); i++) {
                    String raw = urisArr.optString(i, "");
                    if (raw.isEmpty()) continue;
                    if (!DocumentsContract.deleteDocument(cr, Uri.parse(raw))) {
                        throw new IOException("Android a refusé la suppression d'un élément.");
                    }
                    deleted++;
                }
                JSObject r = new JSObject();
                r.put("deleted", deleted);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Suppression impossible : " + e.getMessage());
            }
        }, "saf-delete").start();
    }

    @PluginMethod public void renameEntry(final PluginCall call) {
        final String rawUri = call.getString("uri", "");
        final String newName = call.getString("name", "").trim();
        if (rawUri.isEmpty() || newName.isEmpty()) { call.reject("Paramètres de renommage manquants."); return; }
        new Thread(() -> {
            try {
                Uri renamed = DocumentsContract.renameDocument(getContext().getContentResolver(), Uri.parse(rawUri), newName);
                if (renamed == null) throw new IOException("Renommage refusé par Android.");
                JSObject r = new JSObject();
                r.put("name", newName);
                r.put("uri", renamed.toString());
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Renommage impossible : " + e.getMessage());
            }
        }, "saf-rename").start();
    }

    private static String safToHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    private static String safHttpJson(String rawUrl, String method, String deviceToken, String jsonBody) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(rawUrl).openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setUseCaches(false);
            if (deviceToken != null && !deviceToken.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + deviceToken);
            if (jsonBody != null) {
                byte[] bytes = jsonBody.getBytes(StandardCharsets.UTF_8);
                c.setDoOutput(true);
                c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                try (OutputStream os = c.getOutputStream()) { os.write(bytes); }
            }
            int status = c.getResponseCode();
            InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
            ByteArrayOutputStream baos = new ByteArrayOutputStream();
            if (in != null) {
                byte[] buf = new byte[8192];
                int n;
                while ((n = in.read(buf)) >= 0) baos.write(buf, 0, n);
                in.close();
            }
            String resp = baos.toString("UTF-8");
            if (status < 200 || status >= 300) throw new IOException("Erreur PC (HTTP " + status + ")");
            return resp;
        } finally {
            c.disconnect();
        }
    }

    private static final class SafItem {
        final Uri uri;
        final String name;
        final String relDir;
        SafItem(Uri uri, String name, String relDir) { this.uri = uri; this.name = name; this.relDir = relDir; }
    }

    private void collectSafTreeForPc(ContentResolver cr, Uri tree, String docId, String relDir, List<SafItem> out) {
        Uri children = DocumentsContract.buildChildDocumentsUriUsingTree(tree, docId);
        try (Cursor c = cr.query(children, new String[]{DocumentsContract.Document.COLUMN_DOCUMENT_ID, DocumentsContract.Document.COLUMN_DISPLAY_NAME, DocumentsContract.Document.COLUMN_MIME_TYPE}, null, null, null)) {
            if (c == null) return;
            int idCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DOCUMENT_ID);
            int nameCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_DISPLAY_NAME);
            int mimeCol = c.getColumnIndexOrThrow(DocumentsContract.Document.COLUMN_MIME_TYPE);
            while (c.moveToNext()) {
                String cid = c.getString(idCol);
                String cname = c.getString(nameCol);
                String cmime = c.getString(mimeCol);
                if (cname == null || cname.isEmpty()) cname = "fichier";
                if (DocumentsContract.Document.MIME_TYPE_DIR.equals(cmime)) {
                    collectSafTreeForPc(cr, tree, cid, relDir.isEmpty() ? cname : relDir + "/" + cname, out);
                } else {
                    out.add(new SafItem(DocumentsContract.buildDocumentUriUsingTree(tree, cid), cname, relDir));
                }
            }
        }
    }

    @PluginMethod public void sendEntriesToPc(final PluginCall call) {
        if (copying) { call.reject("Une opération est déjà en cours."); return; }
        final JSArray urisArr = call.getArray("uris");
        final JSArray namesArr = call.getArray("names");
        final JSArray dirsArr = call.getArray("dirs");
        final String origin = call.getString("origin", "");
        final String deviceToken = call.getString("deviceToken", "");
        final String requestedRootId = call.getString("rootId", "");
        final String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
        if (urisArr == null || urisArr.length() == 0 || origin.isEmpty() || deviceToken.isEmpty() || treeRaw == null) {
            call.reject("Paramètres manquants pour l'envoi vers le PC.");
            return;
        }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = "Préparation vers PC…";
        UsbTransferService.start(getContext(), "Envoi USB vers PC", urisArr.length() + " élément(s)");
        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            Uri tree = Uri.parse(treeRaw);
            try {
                String rootId = requestedRootId;
                if (rootId == null || rootId.isEmpty()) {
                    JSONObject rootsJson = new JSONObject(safHttpJson(origin + "/api/device/roots", "GET", deviceToken, null));
                    org.json.JSONArray arr = rootsJson.optJSONArray("items");
                    if (arr == null || arr.length() == 0) throw new IOException("Aucun dossier partagé sur le PC.");
                    rootId = arr.getJSONObject(0).getString("id");
                }
                List<SafItem> items = new ArrayList<>();
                for (int i = 0; i < urisArr.length(); i++) {
                    String raw = urisArr.optString(i, "");
                    String nm = namesArr != null ? namesArr.optString(i, "fichier") : "fichier";
                    boolean isDir = dirsArr != null && dirsArr.optBoolean(i, false);
                    Uri u = Uri.parse(raw);
                    if (isDir) {
                        String docId = raw.contains("/document/") ? DocumentsContract.getDocumentId(u) : DocumentsContract.getTreeDocumentId(u);
                        collectSafTreeForPc(cr, tree, docId, nm, items);
                    } else {
                        items.add(new SafItem(u, nm, ""));
                    }
                }
                long accumulated = 0;
                byte[] buf = new byte[1024 * 1024];
                for (SafItem item : items) {
                    if (cancelRequested) throw new IOException("Envoi annulé");
                    copyName = item.name;
                    long fileSize = 0;
                    MessageDigest sha = MessageDigest.getInstance("SHA-256");
                    try (InputStream in = cr.openInputStream(item.uri)) {
                        if (in == null) throw new IOException("Impossible de lire " + item.name);
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (cancelRequested) throw new IOException("Envoi annulé");
                            sha.update(buf, 0, n);
                            fileSize += n;
                        }
                    }
                    if (copyTotal < accumulated + fileSize) copyTotal = accumulated + fileSize;
                    JSONObject body = new JSONObject();
                    body.put("name", item.name);
                    body.put("size", fileSize);
                    body.put("sha256", safToHex(sha.digest()));
                    body.put("rootId", rootId);
                    body.put("folder", item.relDir);
                    body.put("policy", "rename");

                    JSONObject session = new JSONObject(safHttpJson(origin + "/api/device/uploads", "POST", deviceToken, body.toString()));
                    String uploadId = session.getString("id");
                    long offset = session.optLong("offset", 0L);

                    try (InputStream in = cr.openInputStream(item.uri)) {
                        if (in == null) throw new IOException("Flux source indisponible");
                        long skipped = 0;
                        while (skipped < offset) {
                            long s = in.skip(offset - skipped);
                            if (s <= 0) break;
                            skipped += s;
                        }
                        while (offset < fileSize) {
                            if (cancelRequested) throw new IOException("Envoi annulé");
                            int want = (int) Math.min(buf.length, fileSize - offset);
                            int read = in.read(buf, 0, want);
                            if (read <= 0) break;
                            HttpURLConnection up = (HttpURLConnection) new URL(origin + "/api/device/uploads/" + uploadId + "/chunk?offset=" + offset).openConnection();
                            try {
                                up.setRequestMethod("PATCH");
                                up.setConnectTimeout(15000);
                                up.setReadTimeout(30000);
                                up.setDoOutput(true);
                                up.setFixedLengthStreamingMode(read);
                                up.setRequestProperty("Authorization", "Bearer " + deviceToken);
                                up.setRequestProperty("Content-Type", "application/octet-stream");
                                try (OutputStream os = up.getOutputStream()) { os.write(buf, 0, read); }
                                int st = up.getResponseCode();
                                if (st < 200 || st >= 300) throw new IOException("Bloc refusé (HTTP " + st + ")");
                                offset += read;
                                copyDone = accumulated + offset;
                            } finally {
                                up.disconnect();
                            }
                        }
                    }
                    safHttpJson(origin + "/api/device/uploads/" + uploadId + "/complete", "POST", deviceToken, "{}");
                    accumulated += fileSize;
                    copyDone = accumulated;
                }
                JSObject r = new JSObject();
                r.put("files", items.size());
                r.put("bytes", accumulated);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Envoi vers le PC impossible : " + e.getMessage());
            } finally {
                copying = false;
                UsbTransferService.stop(getContext());
            }
        }, "saf-send-pc").start();
    }

    @PluginMethod public void downloadFromPcToUsb(final PluginCall call) {
        if (copying) { call.reject("Une opération est déjà en cours."); return; }
        final String curRaw = call.getString("uri");
        final String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
        final String origin = call.getString("origin", "");
        final String deviceToken = call.getString("deviceToken", "");
        final String source = call.getString("source", "");
        final String root = call.getString("root", "");
        final String path = call.getString("path", "");
        final String itemId = call.getString("id", "");
        final Uri parentDocUri = resolveTargetFolderUri(curRaw, treeRaw);
        if (parentDocUri == null || origin.isEmpty() || deviceToken.isEmpty()) {
            call.reject("Dossier USB cible ou PC introuvable.");
            return;
        }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = "Préparation…";
        UsbTransferService.start(getContext(), "PC vers support USB", "Téléchargement direct sur USB");
        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            Uri destUri = null;
            try {
                JSONObject req = new JSONObject();
                req.put("source", source);
                if ("outbox".equals(source)) req.put("id", itemId);
                else { req.put("root", root); req.put("path", path); }
                JSONObject ticket = new JSONObject(safHttpJson(origin + "/api/device/downloads", "POST", deviceToken, req.toString()));
                String dlUrl = origin + ticket.getString("url");
                String fileName = ticket.getString("fileName");
                long fileSize = ticket.getLong("size");
                copyName = fileName;
                copyTotal = fileSize;

                destUri = DocumentsContract.createDocument(cr, parentDocUri, "application/octet-stream", fileName);
                if (destUri == null) throw new IOException("Impossible de créer « " + fileName + " » sur le support USB");
                HttpURLConnection conn = (HttpURLConnection) new URL(dlUrl).openConnection();
                conn.setConnectTimeout(15000);
                conn.setReadTimeout(30000);
                try {
                    int st = conn.getResponseCode();
                    if (st < 200 || st >= 300) throw new IOException("Le PC a refusé le téléchargement (HTTP " + st + ")");
                    try (InputStream in = conn.getInputStream(); OutputStream out = cr.openOutputStream(destUri)) {
                        if (out == null) throw new IOException("Flux USB indisponible");
                        byte[] buf = new byte[1024 * 1024];
                        long written = 0;
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (cancelRequested) throw new IOException("Copie annulée");
                            out.write(buf, 0, n);
                            written += n;
                            copyDone = written;
                        }
                        out.flush();
                    }
                } finally {
                    conn.disconnect();
                }
                JSObject r = new JSObject();
                r.put("name", fileName);
                r.put("bytes", fileSize);
                call.resolve(r);
            } catch (Exception e) {
                if (destUri != null) { try { DocumentsContract.deleteDocument(cr, destUri); } catch (Exception ignored) { /* ignoré */ } }
                call.reject("Échec PC vers USB : " + e.getMessage());
            } finally {
                copying = false;
                UsbTransferService.stop(getContext());
            }
        }, "saf-pc-to-usb").start();
    }

    @PluginMethod public void copyLocalFilesToUsb(final PluginCall call) {
        if (copying) { call.reject("Une opération est déjà en cours."); return; }
        final String curRaw = call.getString("uri");
        final String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
        final JSArray pathsArr = call.getArray("paths");
        final Uri parentDocUri = resolveTargetFolderUri(curRaw, treeRaw);
        if (parentDocUri == null || pathsArr == null || pathsArr.length() == 0) {
            call.reject("Dossier USB cible ou fichiers manquants.");
            return;
        }
        final List<File> files = new ArrayList<>();
        try {
            File shareRoot = new File(getContext().getCacheDir(), "shared-incoming").getCanonicalFile();
            String prefix = shareRoot.getPath() + File.separator;
            for (int i = 0; i < pathsArr.length(); i++) {
                String rawPath = pathsArr.optString(i, "");
                if (rawPath.isEmpty()) continue;
                File f = new File(rawPath).getCanonicalFile();
                if (f.getPath().startsWith(prefix) && f.exists() && f.isFile()) files.add(f);
            }
        } catch (IOException e) {
            call.reject("Chemin de partage invalide.");
            return;
        }
        if (files.isEmpty()) { call.reject("Fichiers partagés introuvables."); return; }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        long total = 0;
        for (File f : files) total += f.length();
        copyTotal = total;
        copyName = files.get(0).getName();
        UsbTransferService.start(getContext(), "Copie vers support USB", files.size() + " fichier(s)");
        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            try {
                long done = 0;
                byte[] buf = new byte[1024 * 1024];
                for (File f : files) {
                    if (cancelRequested) throw new IOException("Copie annulée");
                    copyName = f.getName();
                    Uri destUri = DocumentsContract.createDocument(cr, parentDocUri, "application/octet-stream", f.getName());
                    if (destUri == null) throw new IOException("Impossible de créer " + f.getName());
                    try (FileInputStream in = new FileInputStream(f); OutputStream out = cr.openOutputStream(destUri)) {
                        if (out == null) throw new IOException("Flux USB indisponible");
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (cancelRequested) throw new IOException("Copie annulée");
                            out.write(buf, 0, n);
                            done += n;
                            copyDone = done;
                        }
                        out.flush();
                    } catch (Exception e) {
                        try { DocumentsContract.deleteDocument(cr, destUri); } catch (Exception ignored) { /* ignoré */ }
                        throw e;
                    }
                }
                JSObject r = new JSObject();
                r.put("count", files.size());
                r.put("bytes", done);
                call.resolve(r);
            } catch (Exception e) {
                call.reject("Copie vers USB impossible : " + e.getMessage());
            } finally {
                copying = false;
                UsbTransferService.stop(getContext());
            }
        }, "saf-local-copy").start();
    }
}
`);

// --- Sources natives (pilotes USB FAT32/exFAT/NTFS, sonde réseau, liaison Wi-Fi) et ressources.
const nativeDir = path.join(root, 'native');
function copyJava(from, to) {
  fs.mkdirSync(to, { recursive: true });
  for (const file of fs.readdirSync(from)) {
    if (file.endsWith('.java')) fs.copyFileSync(path.join(from, file), path.join(to, file));
  }
}
copyJava(nativeDir, javaDir);
copyJava(path.join(nativeDir, 'usbfs'), path.join(javaDir, 'usbfs'));
const xmlDir = path.join(androidDir, 'app/src/main/res/xml');
fs.mkdirSync(xmlDir, { recursive: true });
fs.copyFileSync(path.join(nativeDir, 'res/usb_device_filter.xml'), path.join(xmlDir, 'usb_device_filter.xml'));
fs.writeFileSync(
  path.join(xmlDir, 'transfert_file_paths.xml'),
  `<?xml version="1.0" encoding="utf-8"?>
<paths>
    <cache-path name="usb_preview" path="usb-preview/" />
    <cache-path name="cache" path="." />
    <external-path name="external" path="." />
</paths>
`,
);

// --- jsQR (lecture du QR code dans le lanceur) : fichier absent du dossier www, donc copié depuis node_modules.
const jsqrSource = path.join(root, 'node_modules/jsqr/dist/jsQR.js');
if (!fs.existsSync(jsqrSource)) throw new Error('jsQR introuvable : lancez « npm install » dans mobile/ avant ce script.');
fs.copyFileSync(jsqrSource, path.join(root, 'www/jsQR.js'));

// --- build.gradle : dépendance AndroidX DocumentFile pour le Storage Access Framework
let gradleDeps = fs.readFileSync(gradlePath, 'utf8');
if (!gradleDeps.includes('androidx.documentfile:documentfile')) {
  gradleDeps = mustReplace(gradleDeps, /dependencies\s*\{/, match => `${match}\n    implementation 'androidx.documentfile:documentfile:1.0.1'`, 'documentfile dependency');
  fs.writeFileSync(gradlePath, gradleDeps);
}

// --- build.gradle : version et signature release persistante (si configurée par variables d'environnement)
let gradle = fs.readFileSync(gradlePath, 'utf8');
const versionName = process.env.APP_VERSION || '1.0.20';
const versionCode = process.env.APP_VERSION_CODE || '20';
gradle = mustReplace(gradle, /versionCode \d+/, `versionCode ${versionCode}`, 'versionCode');
gradle = mustReplace(gradle, /versionName "[^"]*"/, `versionName "${versionName}"`, 'versionName');

if (process.env.ANDROID_KEYSTORE_PATH && !gradle.includes('signingConfigs')) {
  gradle = mustReplace(
    gradle,
    /buildTypes\s*\{\s*\r?\n(\s*)release\s*\{/,
    (_, indent) => `buildTypes {\n${indent}release {\n${indent}    signingConfig signingConfigs.release`,
    'release signingConfig',
  );
  gradle = mustReplace(
    gradle,
    /(\s*)buildTypes\s*\{/,
    (_, indent) => `${indent}signingConfigs {
${indent}    release {
${indent}        storeFile file(System.getenv("ANDROID_KEYSTORE_PATH"))
${indent}        storePassword System.getenv("ANDROID_KEYSTORE_PASSWORD")
${indent}        keyAlias System.getenv("ANDROID_KEY_ALIAS")
${indent}        keyPassword System.getenv("ANDROID_KEY_PASSWORD")
${indent}        enableV1Signing true
${indent}        enableV2Signing true
${indent}    }
${indent}}${indent}buildTypes {`,
    'signingConfigs block',
  );
}
fs.writeFileSync(gradlePath, gradle);

console.log(`Projet Android adapté : version ${versionName} (code ${versionCode}).`);
