package com.transfert.app;

import android.Manifest;
import android.content.ActivityNotFoundException;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.webkit.MimeTypeMap;
import androidx.core.content.FileProvider;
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
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.NoRouteToHostException;
import java.net.SocketTimeoutException;
import java.net.URL;
import java.net.UnknownHostException;
import java.security.MessageDigest;

/** Sonde réseau, navigation locale et téléchargement natifs dans le processus de l'app (avec WifiBinder, sans Internet). */
@CapacitorPlugin(
    name = "Lan",
    permissions = {
        @Permission(alias = "camera", strings = { Manifest.permission.CAMERA })
    }
)
public class LanPlugin extends Plugin {
    private volatile boolean downloading;
    private volatile boolean downloadCancelled;
    private volatile long downloadDone;
    private volatile long downloadTotal;
    private volatile long downloadSpeed;
    private volatile String downloadName = "";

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
        if ("scan".equals(action) || "usb".equals(action)) {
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
                } catch (NoRouteToHostException e) {
                    out.put("ok", false);
                    out.put("reason", "unreachable");
                    out.put("message", String.valueOf(e.getMessage()));
                } catch (UnknownHostException e) {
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

    private static String safeName(String name) {
        String n = (name == null ? "fichier" : name).replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "fichier";
        return n.length() > 200 ? n.substring(0, 200) : n;
    }

    private static String mimeFor(String name) {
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

        new Thread(new Runnable() {
            @Override public void run() {
                HttpURLConnection conn = null;
                ContentResolver cr = getContext().getContentResolver();
                Uri target = null;
                File legacy = null;
                try {
                    URL url = new URL(rawUrl);
                    if (!"http".equals(url.getProtocol()) && !"https".equals(url.getProtocol())) {
                        throw new IOException("Protocole de téléchargement invalide");
                    }
                    conn = (HttpURLConnection) url.openConnection();
                    conn.setConnectTimeout(15000);
                    conn.setReadTimeout(30000);
                    conn.setUseCaches(false);
                    int status = conn.getResponseCode();
                    if (status < 200 || status >= 300) {
                        throw new IOException("Le PC a refusé le téléchargement (HTTP " + status + ").");
                    }
                    long contentLength = conn.getContentLengthLong();
                    if (downloadTotal <= 0 && contentLength > 0) {
                        downloadTotal = contentLength;
                    }

                    String mime = mimeFor(name);
                    OutputStream out;
                    if (Build.VERSION.SDK_INT >= 29) {
                        ContentValues values = new ContentValues();
                        values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                        values.put(MediaStore.Downloads.MIME_TYPE, mime);
                        values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/TRANSFERT");
                        values.put(MediaStore.Downloads.IS_PENDING, 1);
                        target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                        if (target == null) throw new IOException("Impossible de créer le fichier dans Téléchargements.");
                        out = cr.openOutputStream(target);
                    } else {
                        File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT");
                        if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier Téléchargements/TRANSFERT.");
                        legacy = uniqueFile(dir, name);
                        out = new FileOutputStream(legacy);
                    }
                    if (out == null) throw new IOException("Flux d'écriture indisponible.");

                    MessageDigest sha = MessageDigest.getInstance("SHA-256");
                    long received = 0;
                    long lastTick = System.currentTimeMillis();
                    long lastBytes = 0;
                    try (InputStream in = conn.getInputStream(); OutputStream closeOut = out) {
                        byte[] buf = new byte[256 * 1024];
                        int n;
                        while ((n = in.read(buf)) >= 0) {
                            if (downloadCancelled) throw new IOException("Téléchargement annulé.");
                            closeOut.write(buf, 0, n);
                            sha.update(buf, 0, n);
                            received += n;
                            downloadDone = received;
                            long now = System.currentTimeMillis();
                            if (now - lastTick >= 350) {
                                downloadSpeed = ((received - lastBytes) * 1000L) / Math.max(1L, now - lastTick);
                                lastTick = now;
                                lastBytes = received;
                            }
                        }
                        closeOut.flush();
                    }

                    if (expectedSize >= 0 && received != expectedSize) {
                        throw new IOException("Fichier reçu incomplet (" + received + "/" + expectedSize + " octets).");
                    }
                    if (expectedSha != null && !expectedSha.isEmpty()) {
                        String actualSha = toHex(sha.digest());
                        if (!expectedSha.equalsIgnoreCase(actualSha)) {
                            throw new IOException("La vérification SHA-256 a échoué. Le fichier n'a pas été enregistré.");
                        }
                    }

                    if (target != null) {
                        ContentValues done = new ContentValues();
                        done.put(MediaStore.Downloads.IS_PENDING, 0);
                        cr.update(target, done, null, null);
                    }

                    String contentUri = target != null
                        ? target.toString()
                        : FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".transfert.files", legacy).toString();

                    JSObject result = new JSObject();
                    result.put("name", name);
                    result.put("bytes", received);
                    result.put("path", "Téléchargements/TRANSFERT");
                    result.put("contentUri", contentUri);
                    result.put("mimeType", mime);
                    call.resolve(result);
                } catch (Exception e) {
                    if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
                    if (legacy != null) legacy.delete();
                    call.reject(e.getMessage() != null ? e.getMessage() : "Le téléchargement a échoué.");
                } finally {
                    if (conn != null) conn.disconnect();
                    downloading = false;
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
        String mimeType = call.getString("mimeType", "application/octet-stream");
        if (rawUri == null || rawUri.isEmpty()) {
            call.reject("Fichier introuvable.");
            return;
        }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(Uri.parse(rawUri), mimeType);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Aucune application sur ce téléphone ne sait ouvrir ce type de fichier.");
        } catch (Exception e) {
            call.reject("Ouverture impossible : " + e.getMessage());
        }
    }
}
