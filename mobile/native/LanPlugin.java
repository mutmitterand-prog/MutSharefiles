package com.transfert.app;

import android.Manifest;
import android.app.DownloadManager;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentUris;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.net.Uri;
import android.net.wifi.WifiManager;
import android.os.Build;
import android.os.Environment;
import android.os.PowerManager;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.PermissionState;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.getcapacitor.annotation.Permission;
import com.getcapacitor.annotation.PermissionCallback;
import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

/** Sonde réseau, navigation locale, session partagée et téléchargement avec reprise natifs (WifiBinder, sans Internet). */
@CapacitorPlugin(
    name = "Lan",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class LanPlugin extends Plugin {
    private static final String PREF_PAIRED = "transfert_paired_pc";

    private volatile boolean downloading;
    private volatile boolean downloadCancelled;
    private volatile long downloadDone;
    private volatile long downloadTotal;
    private volatile long downloadSpeed;
    private volatile String downloadName = "";

    private volatile boolean sharing;
    private volatile boolean shareCancelled;
    private volatile long shareDone;
    private volatile long shareTotal;
    private volatile String shareName = "";

    @PluginMethod
    public void ensureCameraPermission(PluginCall call) {
        if (getPermissionState("camera") == PermissionState.GRANTED) {
            JSObject out = new JSObject();
            out.put("granted", true);
            call.resolve(out);
            return;
        }
        requestPermissionForAlias("camera", call, "cameraPermissionCallback");
    }

    @PermissionCallback
    private void cameraPermissionCallback(PluginCall call) {
        if (call == null) return;
        JSObject out = new JSObject();
        out.put("granted", getPermissionState("camera") == PermissionState.GRANTED);
        call.resolve(out);
    }

    @PluginMethod
    public void openLauncher(final PluginCall call) {
        final String action = call.getString("action", "");
        String baseUrl = getBridge().getLocalUrl();
        if (baseUrl == null || baseUrl.isEmpty()) baseUrl = "https://localhost";
        String query = "";
        if ("scan".equals(action) || "usb".equals(action) || "share".equals(action) || "home".equals(action)) {
            query = "?action=" + action;
        }
        final String targetUrl = baseUrl + "/index.html" + query;
        getBridge().getWebView().post(new Runnable() {
            @Override public void run() {
                getBridge().getWebView().loadUrl(targetUrl);
            }
        });
        call.resolve();
    }

    @PluginMethod
    public void savePairedPc(PluginCall call) {
        String origin = call.getString("origin", "");
        String token = call.getString("token", "");
        String computerName = call.getString("computerName", "");
        if (origin == null || origin.isEmpty() || token == null || token.isEmpty()) {
            call.reject("Informations du PC incomplètes.");
            return;
        }
        SharedPreferences prefs = getContext().getSharedPreferences(PREF_PAIRED, Context.MODE_PRIVATE);
        prefs.edit()
            .putString("origin", origin)
            .putString("token", token)
            .putString("computerName", computerName == null ? "" : computerName)
            .apply();
        call.resolve();
    }

    @PluginMethod
    public void getPairedPc(PluginCall call) {
        SharedPreferences prefs = getContext().getSharedPreferences(PREF_PAIRED, Context.MODE_PRIVATE);
        String origin = prefs.getString("origin", "");
        String token = prefs.getString("token", "");
        String computerName = prefs.getString("computerName", "");
        JSObject out = new JSObject();
        boolean has = !origin.isEmpty() && !token.isEmpty();
        out.put("paired", has);
        if (has) {
            out.put("origin", origin);
            out.put("token", token);
            out.put("computerName", computerName);
        }
        call.resolve(out);
    }

    @PluginMethod
    public void clearPairedPc(PluginCall call) {
        getContext().getSharedPreferences(PREF_PAIRED, Context.MODE_PRIVATE).edit().clear().apply();
        call.resolve();
    }

    @PluginMethod
    public void getPendingShares(PluginCall call) {
        File dir = new File(getContext().getCacheDir(), "shared-incoming");
        JSArray items = new JSArray();
        if (dir.exists() && dir.isDirectory()) {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) {
                    if (!f.isFile()) continue;
                    JSObject item = new JSObject();
                    item.put("name", f.getName());
                    item.put("size", f.length());
                    item.put("mimeType", mimeFor(f.getName()));
                    item.put("filePath", f.getAbsolutePath());
                    items.put(item);
                }
            }
        }
        JSObject out = new JSObject();
        out.put("items", items);
        call.resolve(out);
    }

    @PluginMethod
    public void clearPendingShares(PluginCall call) {
        File dir = new File(getContext().getCacheDir(), "shared-incoming");
        if (dir.exists()) {
            File[] files = dir.listFiles();
            if (files != null) {
                for (File f : files) f.delete();
            }
        }
        call.resolve();
    }

    @PluginMethod
    public void shareProgress(PluginCall call) {
        JSObject out = new JSObject();
        out.put("sharing", sharing);
        out.put("done", shareDone);
        out.put("total", shareTotal);
        out.put("name", shareName);
        call.resolve(out);
    }

    @PluginMethod
    public void cancelShareUpload(PluginCall call) {
        shareCancelled = true;
        call.resolve();
    }

    private static String httpJson(String rawUrl, String method, String token, String jsonBody) throws IOException {
        HttpURLConnection c = (HttpURLConnection) new URL(rawUrl).openConnection();
        try {
            c.setRequestMethod(method);
            c.setConnectTimeout(15000);
            c.setReadTimeout(30000);
            c.setUseCaches(false);
            if (token != null && !token.isEmpty()) c.setRequestProperty("Authorization", "Bearer " + token);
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

    @PluginMethod
    public void sendSharedFilesToPc(final PluginCall call) {
        if (sharing) { call.reject("Un envoi est déjà en cours."); return; }
        final String origin = call.getString("origin", "");
        final String deviceToken = call.getString("deviceToken", "");
        final String requestedRootId = call.getString("rootId", "");
        if (origin.isEmpty() || deviceToken.isEmpty()) {
            call.reject("PC non associé.");
            return;
        }
        File dir = new File(getContext().getCacheDir(), "shared-incoming");
        final java.util.List<File> files = new java.util.ArrayList<>();
        long total = 0;
        if (dir.exists() && dir.isDirectory()) {
            File[] raw = dir.listFiles();
            if (raw != null) {
                for (File f : raw) {
                    if (f.isFile()) { files.add(f); total += f.length(); }
                }
            }
        }
        if (files.isEmpty()) { call.reject("Aucun fichier partagé à envoyer."); return; }

        sharing = true;
        shareCancelled = false;
        shareDone = 0;
        shareTotal = total;
        shareName = files.get(0).getName();
        UsbTransferService.start(getContext(), "Envoi vers le PC", files.size() + " fichier(s)");

        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String rootId = requestedRootId;
                    if (rootId == null || rootId.isEmpty()) {
                        org.json.JSONObject rootsJson = new org.json.JSONObject(httpJson(origin + "/api/device/roots", "GET", deviceToken, null));
                        org.json.JSONArray arr = rootsJson.optJSONArray("items");
                        if (arr == null || arr.length() == 0) throw new IOException("Aucun dossier partagé sur le PC.");
                        rootId = arr.getJSONObject(0).getString("id");
                    }
                    long accumulated = 0;
                    byte[] buf = new byte[4 * 1024 * 1024];
                    for (File f : files) {
                        if (shareCancelled) throw new IOException("Envoi annulé");
                        shareName = f.getName();
                        long fileSize = f.length();
                        MessageDigest sha = MessageDigest.getInstance("SHA-256");

                        org.json.JSONObject body = new org.json.JSONObject();
                        body.put("name", safeName(f.getName()));
                        body.put("size", fileSize);
                        body.put("deferredHash", true);
                        body.put("rootId", rootId);
                        body.put("policy", "rename");

                        org.json.JSONObject session = new org.json.JSONObject(httpJson(origin + "/api/device/uploads", "POST", deviceToken, body.toString()));
                        String uploadId = session.getString("id");
                        long offset = session.optLong("offset", 0L);

                        try (java.io.RandomAccessFile raf = new java.io.RandomAccessFile(f, "r")) {
                            if (offset > 0) {
                                long pos = 0;
                                while (pos < offset) {
                                    if (shareCancelled) throw new IOException("Envoi annulé");
                                    int want = (int) Math.min(buf.length, offset - pos);
                                    int r = raf.read(buf, 0, want);
                                    if (r <= 0) break;
                                    sha.update(buf, 0, r);
                                    pos += r;
                                }
                            }
                            while (offset < fileSize) {
                                if (shareCancelled) throw new IOException("Envoi annulé");
                                int want = (int) Math.min(buf.length, fileSize - offset);
                                int read = raf.read(buf, 0, want);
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
                                    if (st < 200 || st >= 300) throw new IOException("Bloc refusé par le PC (HTTP " + st + ")");
                                    sha.update(buf, 0, read);
                                    offset += read;
                                    shareDone = accumulated + offset;
                                } finally {
                                    up.disconnect();
                                }
                            }
                        }
                        org.json.JSONObject completePayload = new org.json.JSONObject();
                        completePayload.put("sha256", toHex(sha.digest()));
                        httpJson(origin + "/api/device/uploads/" + uploadId + "/complete", "POST", deviceToken, completePayload.toString());
                        accumulated += fileSize;
                        shareDone = accumulated;
                        f.delete();
                    }
                    JSObject res = new JSObject();
                    res.put("files", files.size());
                    res.put("bytes", accumulated);
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("Envoi vers le PC impossible : " + e.getMessage());
                } finally {
                    sharing = false;
                    UsbTransferService.stop(getContext());
                }
            }
        }, "lan-send-shared").start();
    }

    @PluginMethod
    public void pcRequest(final PluginCall call) {
        final String rawUrl = call.getString("url");
        final String method = call.getString("method", "GET");
        final String token = call.getString("token", "");
        final String body = call.getString("body", null);
        if (rawUrl == null || rawUrl.isEmpty()) { call.reject("URL manquante"); return; }
        new Thread(new Runnable() {
            @Override public void run() {
                HttpURLConnection c = null;
                try {
                    URL url = new URL(rawUrl);
                    if (!"http".equals(url.getProtocol()) && !"https".equals(url.getProtocol())) {
                        throw new IllegalArgumentException("Protocole invalide");
                    }
                    c = (HttpURLConnection) url.openConnection();
                    c.setRequestMethod(method);
                    c.setConnectTimeout(8000);
                    c.setReadTimeout(15000);
                    c.setUseCaches(false);
                    if (token != null && !token.isEmpty()) {
                        c.setRequestProperty("Authorization", "Bearer " + token);
                    }
                    if (body != null) {
                        byte[] bytes = body.getBytes(StandardCharsets.UTF_8);
                        c.setDoOutput(true);
                        c.setRequestProperty("Content-Type", "application/json; charset=utf-8");
                        try (OutputStream os = c.getOutputStream()) { os.write(bytes); }
                    }
                    int status = c.getResponseCode();
                    InputStream in = status >= 400 ? c.getErrorStream() : c.getInputStream();
                    String respBody = "";
                    if (in != null) {
                        ByteArrayOutputStream baos = new ByteArrayOutputStream();
                        byte[] buf = new byte[8192];
                        int n;
                        while ((n = in.read(buf)) > 0 && baos.size() < 2 * 1024 * 1024) baos.write(buf, 0, n);
                        in.close();
                        respBody = baos.toString("UTF-8");
                    }
                    JSObject out = new JSObject();
                    out.put("status", status);
                    out.put("body", respBody);
                    call.resolve(out);
                } catch (Exception e) {
                    call.reject(e.getMessage() != null ? e.getMessage() : "Erreur réseau PC");
                } finally {
                    if (c != null) c.disconnect();
                }
            }
        }, "lan-pc-req").start();
    }

    @PluginMethod
    public void probe(final PluginCall call) {
        final String raw = call.getString("url");
        final int timeout = Math.max(1000, Math.min(20000, call.getInt("timeoutMs", 5000)));
        new Thread(new Runnable() {
            @Override public void run() {
                JSObject out = new JSObject();
                HttpURLConnection c = null;
                try {
                    URL url = new URL(raw);
                    if (!"http".equals(url.getProtocol()) && !"https".equals(url.getProtocol())) throw new IllegalArgumentException("Adresse invalide");
                    c = (HttpURLConnection) url.openConnection();
                    c.setConnectTimeout(timeout);
                    c.setReadTimeout(timeout);
                    c.setUseCaches(false);
                    c.setInstanceFollowRedirects(false);
                    int status = c.getResponseCode();
                    out.put("status", status);
                    if (status == 200) {
                        InputStream in = c.getInputStream();
                        ByteArrayOutputStream body = new ByteArrayOutputStream();
                        byte[] buf = new byte[1024];
                        int n;
                        while ((n = in.read(buf)) > 0 && body.size() < 8192) body.write(buf, 0, n);
                        in.close();
                        out.put("body", body.toString("UTF-8"));
                    }
                    out.put("ok", true);
                } catch (SocketTimeoutException e) {
                    out.put("ok", false);
                    out.put("reason", "timeout");
                    out.put("message", String.valueOf(e.getMessage()));
                } catch (NoRouteToHostException | UnknownHostException e) {
                    out.put("ok", false);
                    out.put("reason", "unreachable");
                    out.put("message", String.valueOf(e.getMessage()));
                } catch (Exception e) {
                    String m = String.valueOf(e.getMessage());
                    String reason = "error";
                    if (m.contains("ECONNREFUSED") || m.contains("refused")) reason = "refused";
                    else if (m.contains("ETIMEDOUT") || m.contains("timed out")) reason = "timeout";
                    else if (m.contains("EHOSTUNREACH") || m.contains("ENETUNREACH") || m.contains("No route") || m.contains("unreachable")) reason = "unreachable";
                    out.put("ok", false);
                    out.put("reason", reason);
                    out.put("message", m);
                } finally {
                    if (c != null) c.disconnect();
                }
                call.resolve(out);
            }
        }, "lan-probe").start();
    }

    static String safeName(String name) {
        String n = (name == null ? "fichier" : name).replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "fichier";
        return n.length() > 200 ? n.substring(0, 200) : n;
    }

    private static String safeSubFolder(String rawSub) {
        if (rawSub == null || rawSub.trim().isEmpty()) return "";
        String[] rawParts = rawSub.split("[/\\\\]+");
        StringBuilder sb = new StringBuilder();
        for (String p : rawParts) {
            String trimmed = p.trim();
            if (trimmed.isEmpty() || trimmed.equals(".") || trimmed.equals("..")) continue;
            if (sb.length() > 0) sb.append('/');
            sb.append(safeName(trimmed));
        }
        return sb.toString();
    }

    static String mimeFor(String name) {
        int dot = name.lastIndexOf('.');
        String ext = dot > 0 ? name.substring(dot + 1).toLowerCase() : "";
        switch (ext) {
            case "pdf": return "application/pdf";
            case "doc": return "application/msword";
            case "docx": return "application/vnd.openxmlformats-officedocument.wordprocessingml.document";
            case "xls": return "application/vnd.ms-excel";
            case "xlsx": return "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
            case "ppt": return "application/vnd.ms-powerpoint";
            case "pptx": return "application/vnd.openxmlformats-officedocument.presentationml.presentation";
            case "txt": case "log": case "md": return "text/plain";
            case "csv": return "text/csv";
            case "json": return "application/json";
            case "mp4": case "m4v": return "video/mp4";
            case "mkv": return "video/x-matroska";
            case "avi": return "video/x-msvideo";
            case "mov": return "video/quicktime";
            case "webm": return "video/webm";
            case "3gp": return "video/3gpp";
            case "mp3": return "audio/mpeg";
            case "m4a": return "audio/mp4";
            case "wav": return "audio/wav";
            case "ogg": return "audio/ogg";
            case "flac": return "audio/flac";
            case "jpg": case "jpeg": return "image/jpeg";
            case "png": return "image/png";
            case "webp": return "image/webp";
            case "heic": return "image/heic";
            case "gif": return "image/gif";
            case "bmp": return "image/bmp";
            case "zip": return "application/zip";
            case "rar": return "application/vnd.rar";
            case "7z": return "application/x-7z-compressed";
            case "apk": return "application/vnd.android.package-archive";
            default: {
                String mime = !ext.isEmpty() ? MimeTypeMap.getSingleton().getMimeTypeFromExtension(ext) : null;
                return mime == null ? "application/octet-stream" : mime;
            }
        }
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
        if (target == null) throw new IOException("Impossible de créer le fichier dans Téléchargements.");
        return target;
    }

    private static String queryDisplayName(ContentResolver cr, Uri uri, String fallback) {
        try (Cursor c = cr.query(uri, new String[]{OpenableColumns.DISPLAY_NAME}, null, null, null)) {
            if (c != null && c.moveToFirst() && !c.isNull(0)) {
                String n = c.getString(0);
                if (n != null && !n.isEmpty()) return n;
            }
        } catch (Exception ignored) { /* repli */ }
        return fallback;
    }

    private static File uniqueFile(File dir, String name) {
        File f = new File(dir, name);
        int dot = name.lastIndexOf('.');
        String base = dot > 0 ? name.substring(0, dot) : name;
        String ext = dot > 0 ? name.substring(dot) : "";
        for (int k = 1; f.exists(); k++) f = new File(dir, base + " (" + k + ")" + ext);
        return f;
    }

    private static String toHex(byte[] bytes) {
        StringBuilder sb = new StringBuilder(bytes.length * 2);
        for (byte b : bytes) {
            sb.append(Character.forDigit((b >> 4) & 0xF, 16));
            sb.append(Character.forDigit(b & 0xF, 16));
        }
        return sb.toString();
    }

    @PluginMethod
    public void download(final PluginCall call) {
        if (downloading) {
            call.reject("Un téléchargement est déjà en cours.");
            return;
        }
        final String rawUrl = call.getString("url");
        final String name = safeName(call.getString("fileName", "fichier"));
        final String subFolder = safeSubFolder(call.getString("subFolder", ""));
        final long expectedSize = call.getData().optLong("expectedSize", -1L);
        final String expectedSha = call.getString("expectedSha256", "");
        if (rawUrl == null || rawUrl.isEmpty()) {
            call.reject("Adresse de téléchargement manquante.");
            return;
        }

        downloading = true;
        downloadCancelled = false;
        downloadDone = 0;
        downloadTotal = Math.max(0L, expectedSize);
        downloadSpeed = 0;
        downloadName = name;
        UsbTransferService.start(getContext(), "Réception depuis le PC", name);

        new Thread(new Runnable() {
            @Override public void run() {
                ContentResolver cr = getContext().getContentResolver();
                Uri target = null;
                File legacy = null;
                WifiManager.WifiLock wifiLock = null;
                PowerManager.WakeLock wakeLock = null;
                try {
                    try {
                        WifiManager wm = (WifiManager) getContext().getApplicationContext().getSystemService(Context.WIFI_SERVICE);
                        if (wm != null) {
                            wifiLock = wm.createWifiLock(WifiManager.WIFI_MODE_FULL_HIGH_PERF, "transfert:lan-dl");
                            wifiLock.setReferenceCounted(false);
                            wifiLock.acquire();
                        }
                    } catch (Exception ignored) { /* verrou Wi-Fi facultatif */ }
                    try {
                        PowerManager pm = (PowerManager) getContext().getApplicationContext().getSystemService(Context.POWER_SERVICE);
                        if (pm != null) {
                            wakeLock = pm.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "transfert:lan-dl");
                            wakeLock.setReferenceCounted(false);
                            wakeLock.acquire(60L * 60L * 1000L);
                        }
                    } catch (Exception ignored) { /* verrou CPU facultatif */ }

                    URL url = new URL(rawUrl);
                    if (!"http".equals(url.getProtocol()) && !"https".equals(url.getProtocol())) {
                        throw new IOException("Protocole de téléchargement invalide");
                    }

                    String mime = mimeFor(name);
                    String relFolder = subFolder.isEmpty() ? "TRANSFERT" : "TRANSFERT/" + subFolder;
                    if (Build.VERSION.SDK_INT >= 29) {
                        target = createDownloadMediaStoreEntry(cr, name, relFolder);
                    } else {
                        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), relFolder);
                        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier Téléchargements/" + relFolder);
                        legacy = uniqueFile(dir, name);
                    }

                    boolean verifySha = expectedSha != null && !expectedSha.isEmpty();
                    MessageDigest sha = verifySha ? MessageDigest.getInstance("SHA-256") : null;
                    byte[] buf = new byte[1024 * 1024];

                    long received = 0;
                    int retries = 0;
                    final int maxRetries = 5;
                    long lastTick = System.currentTimeMillis();
                    long lastBytes = 0;

                    while (true) {
                        if (downloadCancelled) throw new IOException("Téléchargement annulé.");
                        HttpURLConnection conn = null;
                        try {
                            conn = (HttpURLConnection) url.openConnection();
                            conn.setConnectTimeout(15000);
                            conn.setReadTimeout(30000);
                            conn.setUseCaches(false);
                            if (received > 0) {
                                conn.setRequestProperty("Range", "bytes=" + received + "-");
                            }
                            int status = conn.getResponseCode();
                            if (status == 404) {
                                throw new IOException("Lien de téléchargement expiré. Relancez le transfert.");
                            }
                            if (status < 200 || status >= 300) {
                                throw new IOException("Le PC a refusé le téléchargement (HTTP " + status + ").");
                            }
                            boolean append = received > 0 && status == 206;
                            if (received > 0 && status == 200) {
                                received = 0;
                                downloadDone = 0;
                                lastBytes = 0;
                                if (sha != null) sha.reset();
                            }
                            if (!append) {
                                long cl = conn.getContentLengthLong();
                                if (downloadTotal <= 0 && cl > 0) downloadTotal = cl;
                            }

                            OutputStream out;
                            try {
                                if (target != null) {
                                    out = cr.openOutputStream(target, append ? "wa" : "wt");
                                } else {
                                    out = new FileOutputStream(legacy, append);
                                }
                            } catch (UnsupportedOperationException | IllegalArgumentException appendUnsupported) {
                                if (append) {
                                    // Certains appareils refusent le mode « wa » sur MediaStore : reprise propre depuis 0.
                                    received = 0;
                                    downloadDone = 0;
                                    lastBytes = 0;
                                    if (sha != null) sha.reset();
                                    continue;
                                }
                                throw new IOException("Flux d'écriture indisponible.", appendUnsupported);
                            }
                            if (out == null) throw new IOException("Flux d'écriture indisponible.");

                            try (InputStream in = conn.getInputStream(); OutputStream closeOut = out) {
                                int n;
                                while ((n = in.read(buf)) >= 0) {
                                    if (downloadCancelled) throw new IOException("Téléchargement annulé.");
                                    closeOut.write(buf, 0, n);
                                    if (sha != null) sha.update(buf, 0, n);
                                    received += n;
                                    downloadDone = received;
                                    retries = 0;
                                    long now = System.currentTimeMillis();
                                    if (now - lastTick >= 250) {
                                        downloadSpeed = ((received - lastBytes) * 1000L) / Math.max(1L, now - lastTick);
                                        lastTick = now;
                                        lastBytes = received;
                                    }
                                }
                                closeOut.flush();
                            }
                            if (expectedSize >= 0 && received < expectedSize) {
                                throw new IOException("Flux interrompu avant la fin (" + received + "/" + expectedSize + ")");
                            }
                            break;
                        } catch (IOException ioErr) {
                            if (downloadCancelled) throw ioErr;
                            if (ioErr.getMessage() != null && (ioErr.getMessage().contains("HTTP ") || ioErr.getMessage().contains("expiré"))) {
                                throw ioErr;
                            }
                            retries++;
                            downloadSpeed = 0;
                            if (retries > maxRetries) {
                                throw new IOException("Connexion Wi-Fi perdue pendant le transfert.", ioErr);
                            }
                            try { Thread.sleep(Math.min(1000L * retries, 4000L)); } catch (InterruptedException ie) { Thread.currentThread().interrupt(); throw new IOException("Téléchargement annulé."); }
                        } finally {
                            if (conn != null) conn.disconnect();
                        }
                    }

                    if (expectedSize >= 0 && received != expectedSize) {
                        throw new IOException("Fichier reçu incomplet (" + received + "/" + expectedSize + " octets).");
                    }

                    if (sha != null) {
                        String actualSha = toHex(sha.digest());
                        if (!expectedSha.equalsIgnoreCase(actualSha)) {
                            throw new IOException("La vérification SHA-256 a échoué. Le fichier n'a pas été enregistré.");
                        }
                    }

                    String savedName = name;
                    if (target != null) {
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        cr.update(target, done, null, null);
                        savedName = queryDisplayName(cr, target, name);
                    }

                    String contentUri = target != null
                        ? target.toString()
                        : FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".transfert.files", legacy).toString();

                    JSObject result = new JSObject();
                    result.put("name", savedName);
                    result.put("bytes", received);
                    result.put("path", "Téléchargements/" + relFolder);
                    result.put("contentUri", contentUri);
                    result.put("mimeType", mime);
                    call.resolve(result);
                } catch (Exception e) {
                    if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
                    if (legacy != null) legacy.delete();
                    call.reject(e.getMessage() != null ? e.getMessage() : "Le téléchargement a échoué.");
                } finally {
                    downloadDone = 0;
                    downloadTotal = 0;
                    downloadSpeed = 0;
                    downloading = false;
                    UsbTransferService.stop(getContext());
                    if (wifiLock != null && wifiLock.isHeld()) { try { wifiLock.release(); } catch (Exception ignored) {} }
                    if (wakeLock != null && wakeLock.isHeld()) { try { wakeLock.release(); } catch (Exception ignored) {} }
                }
            }
        }, "lan-download").start();
    }

    @PluginMethod
    public void downloadProgress(PluginCall call) {
        JSObject out = new JSObject();
        out.put("downloading", downloading);
        out.put("done", downloadDone);
        out.put("total", downloadTotal);
        out.put("speed", downloadSpeed);
        out.put("name", downloadName);
        call.resolve(out);
    }

    @PluginMethod
    public void cancelDownload(PluginCall call) {
        downloadCancelled = true;
        call.resolve();
    }

    @PluginMethod
    public void openDownloadedFile(PluginCall call) {
        String rawUri = call.getString("contentUri", "");
        String mimeType = call.getString("mimeType", "");
        if (rawUri == null || rawUri.isEmpty()) {
            call.reject("Fichier introuvable.");
            return;
        }
        try {
            Uri uri = Uri.parse(rawUri);
            if (mimeType == null || mimeType.isEmpty() || "application/octet-stream".equalsIgnoreCase(mimeType)) {
                String detected = getContext().getContentResolver().getType(uri);
                if (detected != null && !detected.isEmpty() && !"application/octet-stream".equalsIgnoreCase(detected)) {
                    mimeType = detected;
                } else {
                    String display = queryDisplayName(getContext().getContentResolver(), uri, "");
                    String guessed = display.isEmpty() ? "application/octet-stream" : mimeFor(display);
                    mimeType = "application/octet-stream".equalsIgnoreCase(guessed) ? "*/*" : guessed;
                }
            }
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(uri, mimeType);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Aucune application sur ce téléphone ne sait ouvrir ce type de fichier.");
        } catch (Exception e) {
            call.reject("Ouverture impossible : " + e.getMessage());
        }
    }

    private void collectLegacyDownloads(File root, File dir, List<JSObject> out) {
        File[] list = dir.listFiles();
        if (list == null) return;
        String authority = getContext().getPackageName() + ".transfert.files";
        for (File f : list) {
            if (f.isDirectory()) {
                collectLegacyDownloads(root, f, out);
                continue;
            }
            if (!f.isFile()) continue;
            String relParent = "";
            try {
                File parent = f.getParentFile();
                if (parent != null && !parent.equals(root)) {
                    String rootPath = root.getCanonicalPath();
                    String parentPath = parent.getCanonicalPath();
                    if (parentPath.startsWith(rootPath + File.separator)) {
                        relParent = parentPath.substring(rootPath.length() + 1).replace(File.separatorChar, '/');
                    }
                }
            } catch (IOException ignored) { /* repli */ }
            JSObject item = new JSObject();
            item.put("name", f.getName());
            item.put("size", f.length());
            item.put("modifiedAt", f.lastModified());
            item.put("mimeType", mimeFor(f.getName()));
            item.put("subFolder", relParent);
            item.put("contentUri", FileProvider.getUriForFile(getContext(), authority, f).toString());
            out.add(item);
        }
    }

    @PluginMethod
    public void listLocalDownloads(final PluginCall call) {
        new Thread(new Runnable() {
            @Override public void run() {
                List<JSObject> itemsList = new ArrayList<>();
                try {
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentResolver cr = getContext().getContentResolver();
                        String baseRel = Environment.DIRECTORY_DOWNLOADS + "/TRANSFERT";
                        String[] cols = new String[]{
                            MediaStore.Downloads._ID,
                            MediaStore.Downloads.DISPLAY_NAME,
                            MediaStore.Downloads.SIZE,
                            MediaStore.Downloads.DATE_MODIFIED,
                            MediaStore.Downloads.MIME_TYPE,
                            MediaStore.Downloads.RELATIVE_PATH
                        };
                        String sel = MediaStore.Downloads.IS_PENDING + " = 0 AND ("
                            + MediaStore.Downloads.RELATIVE_PATH + " = ? OR "
                            + MediaStore.Downloads.RELATIVE_PATH + " = ? OR "
                            + MediaStore.Downloads.RELATIVE_PATH + " LIKE ?)";
                        String[] args = new String[]{ baseRel, baseRel + "/", baseRel + "/%" };
                        try (Cursor c = cr.query(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cols, sel, args, MediaStore.Downloads.DATE_MODIFIED + " DESC")) {
                            if (c != null) {
                                int idCol = c.getColumnIndexOrThrow(MediaStore.Downloads._ID);
                                int nameCol = c.getColumnIndexOrThrow(MediaStore.Downloads.DISPLAY_NAME);
                                int sizeCol = c.getColumnIndexOrThrow(MediaStore.Downloads.SIZE);
                                int modCol = c.getColumnIndexOrThrow(MediaStore.Downloads.DATE_MODIFIED);
                                int mimeCol = c.getColumnIndexOrThrow(MediaStore.Downloads.MIME_TYPE);
                                int relCol = c.getColumnIndexOrThrow(MediaStore.Downloads.RELATIVE_PATH);
                                while (c.moveToNext()) {
                                    long id = c.getLong(idCol);
                                    String name = c.isNull(nameCol) ? "fichier" : c.getString(nameCol);
                                    long size = c.isNull(sizeCol) ? 0L : Math.max(0L, c.getLong(sizeCol));
                                    long modSec = c.isNull(modCol) ? 0L : Math.max(0L, c.getLong(modCol));
                                    String mime = c.isNull(mimeCol) ? "" : c.getString(mimeCol);
                                    if (mime == null || mime.isEmpty() || "application/octet-stream".equalsIgnoreCase(mime)) {
                                        mime = mimeFor(name);
                                    }
                                    String rel = c.isNull(relCol) ? "" : c.getString(relCol);
                                    String sub = "";
                                    if (rel.startsWith(baseRel + "/")) {
                                        sub = rel.substring((baseRel + "/").length());
                                        while (sub.endsWith("/")) sub = sub.substring(0, sub.length() - 1);
                                    }
                                    Uri itemUri = ContentUris.withAppendedId(MediaStore.Downloads.EXTERNAL_CONTENT_URI, id);
                                    JSObject row = new JSObject();
                                    row.put("name", name);
                                    row.put("size", size);
                                    row.put("modifiedAt", modSec * 1000L);
                                    row.put("mimeType", mime);
                                    row.put("subFolder", sub);
                                    row.put("contentUri", itemUri.toString());
                                    itemsList.add(row);
                                }
                            }
                        }
                    } else {
                        File rootDir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT");
                        if (rootDir.exists() && rootDir.isDirectory()) {
                            collectLegacyDownloads(rootDir, rootDir, itemsList);
                            Collections.sort(itemsList, new Comparator<JSObject>() {
                                @Override public int compare(JSObject a, JSObject b) {
                                    return Long.compare(b.optLong("modifiedAt", 0L), a.optLong("modifiedAt", 0L));
                                }
                            });
                        }
                    }
                    JSArray items = new JSArray();
                    for (JSObject item : itemsList) items.put(item);
                    JSObject out = new JSObject();
                    out.put("folder", "Téléchargements/TRANSFERT");
                    out.put("items", items);
                    call.resolve(out);
                } catch (Exception e) {
                    call.reject("Impossible de lister Téléchargements/TRANSFERT : " + e.getMessage());
                }
            }
        }, "lan-list-downloads").start();
    }

    @PluginMethod
    public void openDownloadsFolder(PluginCall call) {
        try {
            Uri folderUri = Uri.parse("content://com.android.externalstorage.documents/document/primary%3ADownload%2FTRANSFERT");
            Intent dirIntent = new Intent(Intent.ACTION_VIEW);
            dirIntent.setDataAndType(folderUri, "vnd.android.document/directory");
            dirIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_GRANT_READ_URI_PERMISSION);
            getContext().startActivity(dirIntent);
            call.resolve();
            return;
        } catch (Exception ignored) { /* repli sur le gestionnaire de téléchargements */ }
        try {
            Intent dlIntent = new Intent(DownloadManager.ACTION_VIEW_DOWNLOADS);
            dlIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(dlIntent);
            call.resolve();
        } catch (Exception e) {
            call.reject("Impossible d'ouvrir le gestionnaire de fichiers Android.");
        }
    }

    @PluginMethod
    public void sendLocalFilesToPc(final PluginCall call) {
        if (sharing) { call.reject("Un envoi est déjà en cours."); return; }
        final String origin = call.getString("origin", "");
        final String deviceToken = call.getString("deviceToken", "");
        final String requestedRootId = call.getString("rootId", "");
        final String requestedFolder = safeSubFolder(call.getString("folder", ""));
        final JSArray urisArr = call.getArray("uris");
        final JSArray namesArr = call.getArray("names");

        if (origin == null || origin.isEmpty() || deviceToken == null || deviceToken.isEmpty()) {
            call.reject("PC non associé.");
            return;
        }
        try {
            URL parsed = new URL(origin);
            if (!"http".equals(parsed.getProtocol()) && !"https".equals(parsed.getProtocol())) {
                call.reject("Adresse du PC invalide.");
                return;
            }
        } catch (Exception e) {
            call.reject("Adresse du PC invalide.");
            return;
        }
        if (urisArr == null || urisArr.length() == 0) {
            call.reject("Aucun fichier sélectionné.");
            return;
        }

        final ContentResolver cr = getContext().getContentResolver();
        final List<Uri> uriList = new ArrayList<>();
        final List<String> nameList = new ArrayList<>();
        final List<Long> sizeList = new ArrayList<>();
        long total = 0;
        for (int i = 0; i < urisArr.length(); i++) {
            String rawUri = urisArr.optString(i, "");
            if (rawUri.isEmpty()) continue;
            Uri u = Uri.parse(rawUri);
            if (!"content".equalsIgnoreCase(u.getScheme())) continue;
            String preferredName = namesArr != null ? namesArr.optString(i, "") : "";
            String finalName = safeName(preferredName.isEmpty() ? queryDisplayName(cr, u, "fichier") : preferredName);
            long sz = -1L;
            try (Cursor c = cr.query(u, new String[]{OpenableColumns.SIZE}, null, null, null)) {
                if (c != null && c.moveToFirst() && !c.isNull(0)) {
                    sz = Math.max(0L, c.getLong(0));
                }
            } catch (Exception ignored) { /* recalculé à la lecture */ }
            uriList.add(u);
            nameList.add(finalName);
            sizeList.add(sz);
            if (sz > 0) total += sz;
        }
        if (uriList.isEmpty()) {
            call.reject("Fichiers introuvables sur le téléphone.");
            return;
        }

        sharing = true;
        shareCancelled = false;
        shareDone = 0;
        shareTotal = total;
        shareName = nameList.get(0);
        UsbTransferService.start(getContext(), "Envoi vers le PC", uriList.size() + " fichier(s)");

        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    String rootId = requestedRootId;
                    if (rootId == null || rootId.isEmpty()) {
                        org.json.JSONObject rootsJson = new org.json.JSONObject(httpJson(origin + "/api/device/roots", "GET", deviceToken, null));
                        org.json.JSONArray arr = rootsJson.optJSONArray("items");
                        if (arr == null || arr.length() == 0) throw new IOException("Aucun dossier partagé sur le PC.");
                        rootId = arr.getJSONObject(0).getString("id");
                    }
                    long accumulated = 0;
                    byte[] buf = new byte[4 * 1024 * 1024];
                    for (int idx = 0; idx < uriList.size(); idx++) {
                        if (shareCancelled) throw new IOException("Envoi annulé");
                        Uri u = uriList.get(idx);
                        String fname = nameList.get(idx);
                        shareName = fname;

                        MessageDigest sha = MessageDigest.getInstance("SHA-256");
                        long exactSize = sizeList.get(idx);
                        boolean knownSize = exactSize >= 0;
                        org.json.JSONObject body = new org.json.JSONObject();
                        body.put("name", fname);
                        if (knownSize) {
                            body.put("size", exactSize);
                            body.put("deferredHash", true);
                        } else {
                            exactSize = 0;
                            try (InputStream in = cr.openInputStream(u)) {
                                if (in == null) throw new IOException("Impossible de lire « " + fname + " »");
                                int n;
                                while ((n = in.read(buf)) >= 0) {
                                    if (shareCancelled) throw new IOException("Envoi annulé");
                                    sha.update(buf, 0, n);
                                    exactSize += n;
                                }
                            }
                            shareTotal += exactSize;
                            body.put("size", exactSize);
                            body.put("sha256", toHex(sha.digest()));
                        }
                        body.put("rootId", rootId);
                        if (!requestedFolder.isEmpty()) body.put("folder", requestedFolder);
                        body.put("policy", "rename");

                        org.json.JSONObject session = new org.json.JSONObject(httpJson(origin + "/api/device/uploads", "POST", deviceToken, body.toString()));
                        String uploadId = session.getString("id");
                        long offset = session.optLong("offset", 0L);

                        try (InputStream upIn = cr.openInputStream(u)) {
                            if (upIn == null) throw new IOException("Flux de lecture indisponible");
                            long hashedPos = 0;
                            while (hashedPos < offset) {
                                if (shareCancelled) throw new IOException("Envoi annulé");
                                int r = upIn.read(buf, 0, (int) Math.min(buf.length, offset - hashedPos));
                                if (r <= 0) break;
                                if (knownSize) sha.update(buf, 0, r);
                                hashedPos += r;
                            }
                            while (offset < exactSize) {
                                if (shareCancelled) throw new IOException("Envoi annulé");
                                int want = (int) Math.min(buf.length, exactSize - offset);
                                int filled = 0;
                                while (filled < want) {
                                    int r = upIn.read(buf, filled, want - filled);
                                    if (r <= 0) break;
                                    filled += r;
                                }
                                if (filled <= 0) break;
                                HttpURLConnection up = (HttpURLConnection) new URL(origin + "/api/device/uploads/" + uploadId + "/chunk?offset=" + offset).openConnection();
                                try {
                                    up.setRequestMethod("PATCH");
                                    up.setConnectTimeout(15000);
                                    up.setReadTimeout(30000);
                                    up.setDoOutput(true);
                                    up.setFixedLengthStreamingMode(filled);
                                    up.setRequestProperty("Authorization", "Bearer " + deviceToken);
                                    up.setRequestProperty("Content-Type", "application/octet-stream");
                                    try (OutputStream os = up.getOutputStream()) { os.write(buf, 0, filled); }
                                    int st = up.getResponseCode();
                                    if (st < 200 || st >= 300) throw new IOException("Bloc refusé par le PC (HTTP " + st + ")");
                                    if (knownSize) sha.update(buf, 0, filled);
                                    offset += filled;
                                    shareDone = accumulated + offset;
                                } finally {
                                    up.disconnect();
                                }
                            }
                        }
                        org.json.JSONObject completePayload = new org.json.JSONObject();
                        if (knownSize) completePayload.put("sha256", toHex(sha.digest()));
                        httpJson(origin + "/api/device/uploads/" + uploadId + "/complete", "POST", deviceToken, completePayload.toString());
                        accumulated += exactSize;
                        shareDone = accumulated;
                    }
                    JSObject res = new JSObject();
                    res.put("files", uriList.size());
                    res.put("bytes", accumulated);
                    call.resolve(res);
                } catch (Exception e) {
                    call.reject("Envoi vers le PC impossible : " + e.getMessage());
                } finally {
                    sharing = false;
                    UsbTransferService.stop(getContext());
                }
            }
        }, "lan-send-local").start();
    }
}
