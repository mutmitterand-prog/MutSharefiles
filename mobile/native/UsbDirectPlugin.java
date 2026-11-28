package com.transfert.app;

import android.app.Activity;
import android.app.PendingIntent;
import android.content.ActivityNotFoundException;
import android.content.BroadcastReceiver;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.content.IntentFilter;
import android.content.res.AssetFileDescriptor;
import android.database.Cursor;
import android.hardware.usb.UsbConstants;
import android.hardware.usb.UsbDevice;
import android.hardware.usb.UsbDeviceConnection;
import android.hardware.usb.UsbEndpoint;
import android.hardware.usb.UsbInterface;
import android.hardware.usb.UsbManager;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.MimeTypeMap;
import androidx.activity.result.ActivityResult;
import androidx.core.content.FileProvider;
import com.getcapacitor.JSArray;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.transfert.app.usbfs.BulkTransport;
import com.transfert.app.usbfs.FileSystemReader;
import com.transfert.app.usbfs.FsEntry;
import com.transfert.app.usbfs.FsFile;
import com.transfert.app.usbfs.ScsiBlockDevice;
import com.transfert.app.usbfs.VolumeScanner;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Accès direct aux clés USB et disques durs branchés en OTG (API USB Host d'Android).
 * Pilotes intégrés : lecture FAT16/FAT32, exFAT et NTFS ; écriture directe sur FAT16/FAT32 et exFAT.
 */
@CapacitorPlugin(name = "UsbDirect")
public class UsbDirectPlugin extends Plugin {
    private static final String ACTION_PERMISSION = "com.transfert.app.USB_PERMISSION";

    private static final class Node {
        final FsEntry entry;
        final int volume;
        Node(FsEntry entry, int volume) { this.entry = entry; this.volume = volume; }
    }

    private UsbDeviceConnection connection;
    private UsbInterface claimed;
    private volatile String activeDeviceName;
    private BroadcastReceiver usbEventsReceiver;
    private final List<VolumeScanner.Volume> volumes = new ArrayList<>();
    private final Map<String, Node> nodes = new HashMap<>();
    private int nodeSeq = 0;

    private volatile boolean copying;
    private volatile boolean cancelRequested;
    private volatile long copyDone;
    private volatile long copyTotal;
    private volatile String copyName = "";
    private volatile String phase = "";
    private String pendingUploadToken;

    @Override
    public void load() {
        usbEventsReceiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (intent == null) return;
                String action = intent.getAction();
                UsbDevice d = Build.VERSION.SDK_INT >= 33
                    ? intent.getParcelableExtra(UsbManager.EXTRA_DEVICE, UsbDevice.class)
                    : intent.getParcelableExtra(UsbManager.EXTRA_DEVICE);
                if (UsbManager.ACTION_USB_DEVICE_ATTACHED.equals(action)) {
                    if (d != null && massStorageInterface(d) != null) {
                        UsbManager m = manager();
                        JSObject o = new JSObject();
                        o.put("id", d.getDeviceName());
                        o.put("name", deviceLabel(d));
                        o.put("permission", m != null && m.hasPermission(d));
                        notifyListeners("usbAttached", o);
                    }
                } else if (UsbManager.ACTION_USB_DEVICE_DETACHED.equals(action)) {
                    if (d != null && d.getDeviceName().equals(activeDeviceName)) {
                        cancelRequested = true;
                        closeInternal();
                        JSObject o = new JSObject();
                        o.put("id", d.getDeviceName());
                        o.put("name", deviceLabel(d));
                        notifyListeners("usbDetached", o);
                    }
                }
            }
        };
        IntentFilter filter = new IntentFilter();
        filter.addAction(UsbManager.ACTION_USB_DEVICE_ATTACHED);
        filter.addAction(UsbManager.ACTION_USB_DEVICE_DETACHED);
        if (Build.VERSION.SDK_INT >= 33) {
            getContext().registerReceiver(usbEventsReceiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            getContext().registerReceiver(usbEventsReceiver, filter);
        }
    }

    // ---- détection --------------------------------------------------------------------------

    private UsbManager manager() { return (UsbManager) getContext().getSystemService(Context.USB_SERVICE); }

    private static boolean hasBulkPair(UsbInterface in) {
        boolean hasIn = false;
        boolean hasOut = false;
        for (int i = 0; i < in.getEndpointCount(); i++) {
            UsbEndpoint ep = in.getEndpoint(i);
            if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
            if (ep.getDirection() == UsbConstants.USB_DIR_IN) hasIn = true;
            else hasOut = true;
        }
        return hasIn && hasOut;
    }

    /** Interface « Bulk-Only » (classe 8, protocole 0x50) d'un périphérique de stockage, ou null. */
    private static UsbInterface massStorageInterface(UsbDevice d) {
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface in = d.getInterface(i);
            if (in.getInterfaceClass() == UsbConstants.USB_CLASS_MASS_STORAGE
                    && in.getInterfaceSubclass() == 6
                    && in.getInterfaceProtocol() == 0x50
                    && hasBulkPair(in)) {
                return in;
            }
        }
        for (int i = 0; i < d.getInterfaceCount(); i++) {
            UsbInterface in = d.getInterface(i);
            if (in.getInterfaceClass() == UsbConstants.USB_CLASS_MASS_STORAGE
                    && in.getInterfaceProtocol() == 0x50
                    && hasBulkPair(in)) {
                return in;
            }
        }
        return null;
    }

    private static String deviceLabel(UsbDevice d) {
        String name = null;
        try { name = d.getProductName(); } catch (Exception ignored) { /* indisponible */ }
        return name == null || name.trim().isEmpty() ? String.format("USB %04x:%04x", d.getVendorId(), d.getProductId()) : name.trim();
    }

    @PluginMethod
    public void scan(PluginCall call) {
        UsbManager m = manager();
        JSArray devices = new JSArray();
        JSArray others = new JSArray();
        if (m != null) {
            for (UsbDevice d : m.getDeviceList().values()) {
                if (massStorageInterface(d) == null) { others.put(deviceLabel(d)); continue; }
                JSObject o = new JSObject();
                o.put("id", d.getDeviceName());
                o.put("name", deviceLabel(d));
                o.put("permission", m.hasPermission(d));
                o.put("vendorId", d.getVendorId());
                o.put("productId", d.getProductId());
                devices.put(o);
            }
        }
        JSObject r = new JSObject();
        r.put("devices", devices);
        r.put("others", others);
        call.resolve(r);
    }

    // ---- ouverture ---------------------------------------------------------------------------

    @PluginMethod
    public void open(final PluginCall call) {
        final UsbManager m = manager();
        String id = call.getString("id");
        UsbDevice target = null;
        if (m != null) {
            for (UsbDevice d : m.getDeviceList().values()) {
                if (massStorageInterface(d) != null && (id == null || id.equals(d.getDeviceName()))) { target = d; break; }
            }
        }
        if (target == null) { call.reject("Aucun support USB détecté. Rebranchez l'adaptateur OTG."); return; }
        final UsbDevice dev = target;
        if (m.hasPermission(dev)) { startOpen(call, dev); return; }

        final AtomicBoolean handled = new AtomicBoolean(false);
        BroadcastReceiver receiver = new BroadcastReceiver() {
            @Override public void onReceive(Context context, Intent intent) {
                if (!ACTION_PERMISSION.equals(intent.getAction())) return;
                if (!handled.compareAndSet(false, true)) return;
                try { getContext().unregisterReceiver(this); } catch (Exception ignored) { /* déjà retiré */ }
                boolean granted = intent.getBooleanExtra(UsbManager.EXTRA_PERMISSION_GRANTED, false) || m.hasPermission(dev);
                if (granted) startOpen(call, dev);
                else call.reject("Accès USB refusé. Acceptez la demande d'Android pour accéder au support.");
            }
        };
        IntentFilter filter = new IntentFilter(ACTION_PERMISSION);
        if (Build.VERSION.SDK_INT >= 33) {
            getContext().registerReceiver(receiver, filter, Context.RECEIVER_EXPORTED);
        } else {
            getContext().registerReceiver(receiver, filter);
        }
        Intent intent = new Intent(ACTION_PERMISSION);
        intent.setPackage(getContext().getPackageName());
        int flags = PendingIntent.FLAG_UPDATE_CURRENT | (Build.VERSION.SDK_INT >= 31 ? PendingIntent.FLAG_MUTABLE : 0);
        m.requestPermission(dev, PendingIntent.getBroadcast(getContext(), dev.getDeviceId(), intent, flags));
    }

    private UsbDevice findMatchingPermittedDevice(int vendorId, int productId) {
        UsbManager m = manager();
        if (m == null) return null;
        for (UsbDevice candidate : m.getDeviceList().values()) {
            if (massStorageInterface(candidate) != null
                    && candidate.getVendorId() == vendorId
                    && candidate.getProductId() == productId
                    && m.hasPermission(candidate)) {
                return candidate;
            }
        }
        return null;
    }

    private JSObject openDeviceOnce(UsbDevice dev) throws IOException {
        phase = "Ouverture du support…";
        closeInternal();
        UsbInterface iface = massStorageInterface(dev);
        if (iface == null) throw new IOException("Interface de stockage USB introuvable.");
        UsbDeviceConnection c = manager().openDevice(dev);
        if (c == null) throw new IOException("Android n'a pas pu ouvrir le périphérique USB.");
        synchronized (UsbDirectPlugin.this) {
            connection = c;
            activeDeviceName = dev.getDeviceName();
        }
        if (!c.claimInterface(iface, true)) throw new IOException("Impossible de prendre le contrôle du support de stockage USB.");
        synchronized (UsbDirectPlugin.this) { claimed = iface; }
        // Indispensable pour les ponts UASP/BOT (ex : Realtek RTL9201/RTL9210) afin de repasser de l'alt-setting 1 (UASP) à 0 (BOT).
        c.setInterface(iface);
        UsbEndpoint in = null;
        UsbEndpoint out = null;
        for (int i = 0; i < iface.getEndpointCount(); i++) {
            UsbEndpoint ep = iface.getEndpoint(i);
            if (ep.getType() != UsbConstants.USB_ENDPOINT_XFER_BULK) continue;
            if (ep.getDirection() == UsbConstants.USB_DIR_IN) in = ep; else out = ep;
        }
        if (in == null || out == null) throw new IOException("Le support n'expose pas les canaux de transfert attendus.");
        AndroidTransport transport = new AndroidTransport(manager(), dev, c, iface, in, out);
        transport.clearHalt(true);
        transport.clearHalt(false);
        try { Thread.sleep(300); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
        phase = "Support ouvert, démarrage…";
        ScsiBlockDevice block = new ScsiBlockDevice(transport, new ScsiBlockDevice.StatusListener() {
            @Override public void onStatus(String text) { phase = text; }
        });
        phase = "Analyse des partitions…";
        List<String> notes = new ArrayList<>();
        List<VolumeScanner.Volume> found = VolumeScanner.scan(block, notes);
        JSArray vols = new JSArray();
        synchronized (UsbDirectPlugin.this) {
            volumes.clear();
            volumes.addAll(found);
            nodes.clear();
            nodeSeq = 0;
        }
        for (int i = 0; i < found.size(); i++) {
            FileSystemReader fs = found.get(i).fs;
            long free = -1;
            try { free = fs.freeSpace(); } catch (Exception ignored) { /* facultatif */ }
            JSObject o = new JSObject();
            o.put("index", i);
            o.put("title", found.get(i).title);
            o.put("type", fs.type());
            o.put("label", fs.label());
            o.put("size", found.get(i).sizeBytes);
            o.put("free", free);
            o.put("writable", fs.canWrite());
            o.put("writeNotice", fs.writeNotice());
            vols.put(o);
        }
        JSArray noteArray = new JSArray();
        for (String n : notes) noteArray.put(n);
        JSObject r = new JSObject();
        r.put("volumes", vols);
        r.put("notes", noteArray);
        r.put("capacity", block.blockCount() * (long) block.blockSize());
        return r;
    }

    private void startOpen(final PluginCall call, final UsbDevice dev) {
        new Thread(new Runnable() {
            @Override public void run() {
                final int vid = dev.getVendorId();
                final int pid = dev.getProductId();
                try {
                    call.resolve(openDeviceOnce(dev));
                } catch (Exception firstError) {
                    closeInternal();
                    // Certains ponts USB-NVMe (RTL9201/RTL9210) se ré-énumèrent brièvement au basculement UASP->BOT au premier branchement.
                    try { Thread.sleep(700); } catch (InterruptedException ignored) { Thread.currentThread().interrupt(); }
                    UsbDevice reattached = findMatchingPermittedDevice(vid, pid);
                    if (reattached != null) {
                        try {
                            phase = "Reconnexion automatique au support…";
                            call.resolve(openDeviceOnce(reattached));
                            return;
                        } catch (Exception secondError) {
                            closeInternal();
                            call.reject("Lecture directe impossible : " + secondError.getMessage());
                            return;
                        }
                    }
                    call.reject("Lecture directe impossible : " + firstError.getMessage());
                }
            }
        }, "usb-open").start();
    }

    private synchronized void closeInternal() {
        if (connection != null) {
            try { if (claimed != null) connection.releaseInterface(claimed); } catch (Exception ignored) { /* ignoré */ }
            try { connection.close(); } catch (Exception ignored) { /* ignoré */ }
        }
        connection = null;
        claimed = null;
        activeDeviceName = null;
        volumes.clear();
        nodes.clear();
    }

    private void wipePreviewDir() {
        File dir = new File(getContext().getCacheDir(), "usb-preview");
        if (!dir.exists()) return;
        File[] files = dir.listFiles();
        if (files != null) {
            for (File f : files) f.delete();
        }
    }

    /** Étape en cours pendant l'ouverture (pour l'afficher à l'écran). */
    @PluginMethod
    public void status(PluginCall call) {
        JSObject r = new JSObject();
        r.put("phase", phase);
        call.resolve(r);
    }

    @PluginMethod
    public void close(PluginCall call) {
        cancelRequested = true;
        closeInternal();
        wipePreviewDir();
        call.resolve();
    }

    @Override
    protected void handleOnDestroy() {
        if (usbEventsReceiver != null) {
            try { getContext().unregisterReceiver(usbEventsReceiver); } catch (Exception ignored) { /* déjà retiré */ }
            usbEventsReceiver = null;
        }
        closeInternal();
        wipePreviewDir();
    }

    // ---- navigation --------------------------------------------------------------------------

    private synchronized Node resolveNode(String token) {
        if (token == null) return null;
        if (token.startsWith("v")) {
            try {
                int index = Integer.parseInt(token.substring(1));
                if (index < 0 || index >= volumes.size()) return null;
                return new Node(volumes.get(index).fs.root(), index);
            } catch (NumberFormatException e) { return null; }
        }
        return nodes.get(token);
    }

    private synchronized String register(Node node) {
        String token = "e" + (++nodeSeq);
        nodes.put(token, node);
        return token;
    }

    @PluginMethod
    public void list(final PluginCall call) {
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    Node node = resolveNode(call.getString("token"));
                    if (node == null || !node.entry.directory) throw new IOException("Dossier introuvable : reconnectez le support.");
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    List<FsEntry> entries = fs.list(node.entry);
                    Collections.sort(entries, new Comparator<FsEntry>() {
                        @Override public int compare(FsEntry a, FsEntry b) {
                            if (a.directory != b.directory) return a.directory ? -1 : 1;
                            return a.name.compareToIgnoreCase(b.name);
                        }
                    });
                    JSArray items = new JSArray();
                    for (FsEntry e : entries) {
                        JSObject o = new JSObject();
                        o.put("name", e.name);
                        o.put("uri", register(new Node(e, node.volume)));
                        o.put("directory", e.directory);
                        o.put("size", e.directory ? 0L : e.size);
                        items.put(o);
                    }
                    String folderTitle = node.entry.name.isEmpty()
                            ? (fs.label().isEmpty() ? fs.type() : fs.label())
                            : node.entry.name;
                    JSObject r = new JSObject();
                    r.put("name", folderTitle);
                    r.put("type", fs.type());
                    r.put("writable", fs.canWrite());
                    r.put("writeNotice", fs.writeNotice());
                    r.put("items", items);
                    call.resolve(r);
                } catch (Exception e) {
                    call.reject("Dossier illisible : " + e.getMessage());
                }
            }
        }, "usb-list").start();
    }

    @PluginMethod
    public void createDirectory(final PluginCall call) {
        final String token = call.getString("token");
        final String name = call.getString("name");
        if (name == null || name.trim().isEmpty()) {
            call.reject("Indiquez un nom de dossier.");
            return;
        }
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    Node node = resolveNode(token);
                    if (node == null || !node.entry.directory) throw new IOException("Dossier introuvable : reconnectez le support.");
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    if (!fs.canWrite()) throw new IOException(fs.writeNotice());
                    FsEntry created = fs.createDirectory(node.entry, name.trim());
                    JSObject r = new JSObject();
                    r.put("name", created.name);
                    r.put("uri", register(new Node(created, node.volume)));
                    call.resolve(r);
                } catch (Exception e) {
                    call.reject("Création de dossier impossible : " + e.getMessage());
                }
            }
        }, "usb-mkdir").start();
    }

    // ---- copie vers Téléchargements -----------------------------------------------------------

    private static String safeName(String name) {
        String n = name.replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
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

    private static final class FolderItem {
        final FsEntry entry;
        final String relDir;
        FolderItem(FsEntry entry, String relDir) { this.entry = entry; this.relDir = relDir; }
    }

    private void collectFolderEntries(FileSystemReader fs, FsEntry dir, String relDir, List<FolderItem> out) throws IOException {
        List<FsEntry> children = fs.list(dir);
        for (FsEntry child : children) {
            if (cancelRequested) throw new IOException("Copie annulée");
            String cleanName = safeName(child.name);
            if (child.directory) {
                collectFolderEntries(fs, child, relDir + "/" + cleanName, out);
            } else {
                out.add(new FolderItem(child, relDir));
            }
        }
    }

    private long copyEntryToDownloads(FileSystemReader fs, FsEntry entry, String subFolder, long baseDone) throws IOException {
        ContentResolver cr = getContext().getContentResolver();
        Uri target = null;
        File legacy = null;
        FsFile src = fs.open(entry);
        String name = safeName(entry.name);
        try {
            OutputStream out;
            if (Build.VERSION.SDK_INT >= 29) {
                ContentValues v = new ContentValues();
                v.put(MediaStore.Downloads.DISPLAY_NAME, name);
                v.put(MediaStore.Downloads.MIME_TYPE, mimeFor(name));
                v.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/TRANSFERT-USB" + (subFolder.isEmpty() ? "" : "/" + subFolder));
                v.put(MediaStore.Downloads.IS_PENDING, 1);
                target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, v);
                if (target == null) throw new IOException("Impossible de créer le fichier dans Téléchargements");
                out = cr.openOutputStream(target);
            } else {
                File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT-USB" + (subFolder.isEmpty() ? "" : "/" + subFolder));
                if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier TRANSFERT-USB");
                legacy = uniqueFile(dir, name);
                out = new FileOutputStream(legacy);
            }
            if (out == null) throw new IOException("Flux de sortie indisponible");
            long pos = 0;
            try {
                byte[] buf = new byte[1024 * 1024];
                int n;
                while ((n = src.read(pos, buf, 0, buf.length)) > 0) {
                    if (cancelRequested) throw new IOException("Copie annulée");
                    out.write(buf, 0, n);
                    pos += n;
                    copyDone = baseDone + pos;
                }
                out.flush();
            } finally {
                out.close();
            }
            if (target != null) {
                ContentValues done = new ContentValues();
                done.put(MediaStore.Downloads.IS_PENDING, 0);
                cr.update(target, done, null, null);
            }
            return pos;
        } catch (Exception e) {
            if (target != null) { try { cr.delete(target, null, null); } catch (Exception ignored) { /* ignoré */ } }
            if (legacy != null) legacy.delete();
            if (e instanceof IOException) throw (IOException) e;
            throw new IOException(e.getMessage(), e);
        }
    }

    @PluginMethod
    public void copyToDownloads(final PluginCall call) {
        if (copying) { call.reject("Une copie est déjà en cours."); return; }
        final Node node = resolveNode(call.getString("token"));
        if (node == null || node.entry.directory) { call.reject("Fichier introuvable : rouvrez le dossier."); return; }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = node.entry.size;
        copyName = node.entry.name;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    copyTotal = Math.max(copyTotal, node.entry.size);
                    long written = copyEntryToDownloads(fs, node.entry, "", 0);
                    JSObject r = new JSObject();
                    r.put("name", safeName(node.entry.name));
                    r.put("bytes", written);
                    call.resolve(r);
                } catch (Exception e) {
                    call.reject("Échec de copie : " + e.getMessage());
                } finally {
                    copying = false;
                }
            }
        }, "usb-copy").start();
    }

    @PluginMethod
    public void copyFolderToDownloads(final PluginCall call) {
        if (copying) { call.reject("Une copie est déjà en cours."); return; }
        final Node node = resolveNode(call.getString("token"));
        if (node == null || !node.entry.directory) { call.reject("Dossier introuvable : rouvrez le répertoire parent."); return; }
        final String folderName = safeName(node.entry.name);
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = folderName;
        new Thread(new Runnable() {
            @Override public void run() {
                try {
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    List<FolderItem> items = new ArrayList<>();
                    collectFolderEntries(fs, node.entry, folderName, items);
                    long totalBytes = 0;
                    for (FolderItem item : items) totalBytes += Math.max(0L, item.entry.size);
                    copyTotal = totalBytes;
                    long accumulated = 0;
                    for (FolderItem item : items) {
                        if (cancelRequested) throw new IOException("Copie annulée");
                        copyName = item.entry.name;
                        accumulated += copyEntryToDownloads(fs, item.entry, item.relDir, accumulated);
                        copyDone = accumulated;
                    }
                    JSObject r = new JSObject();
                    r.put("name", folderName);
                    r.put("files", items.size());
                    r.put("bytes", accumulated);
                    call.resolve(r);
                } catch (Exception e) {
                    call.reject("Échec de copie du dossier : " + e.getMessage());
                } finally {
                    copying = false;
                }
            }
        }, "usb-copy-folder").start();
    }

    @PluginMethod
    public void previewFile(final PluginCall call) {
        if (copying) { call.reject("Une opération est déjà en cours."); return; }
        final Node node = resolveNode(call.getString("token"));
        if (node == null || node.entry.directory) { call.reject("Fichier introuvable."); return; }
        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = node.entry.size;
        copyName = node.entry.name;
        new Thread(new Runnable() {
            @Override public void run() {
                File outFile = null;
                try {
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    wipePreviewDir();
                    File previewDir = new File(getContext().getCacheDir(), "usb-preview");
                    if (!previewDir.exists() && !previewDir.mkdirs()) throw new IOException("Cache temporaire indisponible.");
                    String name = safeName(node.entry.name);
                    outFile = new File(previewDir, name);
                    FsFile src = fs.open(node.entry);
                    copyTotal = src.size();
                    long pos = 0;
                    try (FileOutputStream out = new FileOutputStream(outFile)) {
                        byte[] buf = new byte[1024 * 1024];
                        int n;
                        while ((n = src.read(pos, buf, 0, buf.length)) > 0) {
                            if (cancelRequested) throw new IOException("Ouverture annulée");
                            out.write(buf, 0, n);
                            pos += n;
                            copyDone = pos;
                        }
                        out.flush();
                    }
                    String mime = mimeFor(name);
                    Uri contentUri = FileProvider.getUriForFile(getContext(), getContext().getPackageName() + ".transfert.files", outFile);
                    JSObject r = new JSObject();
                    r.put("name", name);
                    r.put("mimeType", mime);
                    r.put("filePath", outFile.getAbsolutePath());
                    r.put("contentUri", contentUri.toString());
                    call.resolve(r);
                } catch (Exception e) {
                    if (outFile != null) outFile.delete();
                    call.reject("Impossible d'ouvrir le fichier : " + e.getMessage());
                } finally {
                    copying = false;
                }
            }
        }, "usb-preview").start();
    }

    @PluginMethod
    public void openExternal(PluginCall call) {
        String rawUri = call.getString("contentUri", "");
        String mime = call.getString("mimeType", "application/octet-stream");
        if (rawUri == null || rawUri.isEmpty()) { call.reject("Fichier introuvable."); return; }
        try {
            Intent intent = new Intent(Intent.ACTION_VIEW);
            intent.setDataAndType(Uri.parse(rawUri), mime);
            intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION | Intent.FLAG_ACTIVITY_NEW_TASK);
            getContext().startActivity(intent);
            call.resolve();
        } catch (ActivityNotFoundException e) {
            call.reject("Aucune application sur ce téléphone ne sait ouvrir ce type de fichier.");
        } catch (Exception e) {
            call.reject("Ouverture impossible : " + e.getMessage());
        }
    }

    @PluginMethod
    public void clearPreviewCache(PluginCall call) {
        wipePreviewDir();
        call.resolve();
    }

    // ---- copie depuis téléphone vers support USB ----------------------------------------------

    @PluginMethod
    public void copyFromPhone(final PluginCall call) {
        if (copying) { call.reject("Une copie est déjà en cours."); return; }
        String token = call.getString("token");
        Node node = resolveNode(token);
        if (node == null || !node.entry.directory) {
            call.reject("Dossier de destination introuvable : rouvrez le dossier.");
            return;
        }
        FileSystemReader fs;
        synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
        if (!fs.canWrite()) {
            call.reject(fs.writeNotice());
            return;
        }
        pendingUploadToken = token;
        Intent intent = new Intent(Intent.ACTION_OPEN_DOCUMENT);
        intent.addCategory(Intent.CATEGORY_OPENABLE);
        intent.setType("*/*");
        intent.putExtra(Intent.EXTRA_ALLOW_MULTIPLE, true);
        startActivityForResult(call, intent, "phoneFilesPicked");
    }

    private static final class SourceMeta {
        final String name;
        final long size;
        SourceMeta(String name, long size) { this.name = name; this.size = size; }
    }

    private SourceMeta querySourceMeta(ContentResolver cr, Uri uri) {
        String name = "fichier";
        long size = -1;
        Cursor c = cr.query(uri, null, null, null, null);
        if (c != null) {
            try {
                if (c.moveToFirst()) {
                    int nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                    int sizeIdx = c.getColumnIndex(OpenableColumns.SIZE);
                    if (nameIdx >= 0 && !c.isNull(nameIdx)) name = c.getString(nameIdx);
                    if (sizeIdx >= 0 && !c.isNull(sizeIdx)) size = c.getLong(sizeIdx);
                }
            } finally {
                c.close();
            }
        }
        if (size < 0) {
            try (AssetFileDescriptor afd = cr.openAssetFileDescriptor(uri, "r")) {
                if (afd != null && afd.getLength() >= 0) size = afd.getLength();
            } catch (Exception ignored) { /* ignoré */ }
        }
        return new SourceMeta(name, size);
    }

    @ActivityCallback
    private void phoneFilesPicked(final PluginCall call, ActivityResult result) {
        if (call == null) return;
        if (result.getResultCode() != Activity.RESULT_OK || result.getData() == null) {
            call.reject("Sélection annulée");
            return;
        }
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

        final String targetToken = pendingUploadToken != null ? pendingUploadToken : call.getString("token");
        final Node node = resolveNode(targetToken);
        if (node == null || !node.entry.directory) {
            call.reject("Dossier de destination introuvable : reconnectez le support.");
            return;
        }

        copying = true;
        cancelRequested = false;
        copyDone = 0;
        copyTotal = 0;
        copyName = "";

        new Thread(new Runnable() {
            @Override public void run() {
                ContentResolver cr = getContext().getContentResolver();
                try {
                    FileSystemReader fs;
                    synchronized (UsbDirectPlugin.this) { fs = volumes.get(node.volume).fs; }
                    if (!fs.canWrite()) throw new IOException(fs.writeNotice());

                    long totalBytes = 0;
                    String lastName = "";
                    for (Uri srcUri : sources) {
                        if (cancelRequested) throw new IOException("Copie annulée");
                        SourceMeta meta = querySourceMeta(cr, srcUri);
                        copyName = meta.name;
                        copyDone = 0;
                        File tempFile = null;
                        try {
                            long exactSize = meta.size;
                            InputStream in;
                            if (exactSize < 0) {
                                // Taille inconnue : mise en cache temporaire pour connaître la taille exacte.
                                tempFile = File.createTempFile("usb-up-", ".tmp", getContext().getCacheDir());
                                try (InputStream raw = cr.openInputStream(srcUri); FileOutputStream tmpOut = new FileOutputStream(tempFile)) {
                                    if (raw == null) throw new IOException("Impossible de lire le fichier sélectionné.");
                                    byte[] buf = new byte[256 * 1024];
                                    int n;
                                    while ((n = raw.read(buf)) >= 0) {
                                        if (cancelRequested) throw new IOException("Copie annulée");
                                        tmpOut.write(buf, 0, n);
                                    }
                                }
                                exactSize = tempFile.length();
                                in = new FileInputStream(tempFile);
                            } else {
                                in = cr.openInputStream(srcUri);
                                if (in == null) throw new IOException("Impossible de lire le fichier sélectionné.");
                            }
                            copyTotal = exactSize;
                            try (InputStream srcStream = in) {
                                FsEntry written = fs.writeFile(node.entry, meta.name, srcStream, exactSize, new FileSystemReader.WriteProgress() {
                                    @Override public void onProgress(long writtenBytes) {
                                        copyDone = writtenBytes;
                                        if (cancelRequested) throw new RuntimeException("CANCELLED");
                                    }
                                });
                                lastName = written.name;
                                totalBytes += exactSize;
                            }
                        } catch (RuntimeException re) {
                            if ("CANCELLED".equals(re.getMessage())) throw new IOException("Copie annulée");
                            throw re;
                        } finally {
                            if (tempFile != null) tempFile.delete();
                        }
                    }

                    JSObject r = new JSObject();
                    r.put("count", sources.size());
                    r.put("name", sources.size() == 1 ? lastName : sources.size() + " fichiers");
                    r.put("bytes", totalBytes);
                    call.resolve(r);
                } catch (Exception e) {
                    call.reject("Échec d'envoi vers le support USB : " + e.getMessage());
                } finally {
                    copying = false;
                }
            }
        }, "usb-write").start();
    }

    @PluginMethod
    public void progress(PluginCall call) {
        JSObject r = new JSObject();
        r.put("copying", copying);
        r.put("done", copyDone);
        r.put("total", copyTotal);
        r.put("name", copyName);
        call.resolve(r);
    }

    @PluginMethod
    public void cancel(PluginCall call) {
        cancelRequested = true;
        call.resolve();
    }

    // ---- transport USB ------------------------------------------------------------------------

    private static final class AndroidTransport implements BulkTransport {
        private final UsbManager m;
        private final UsbDevice dev;
        private final UsbDeviceConnection c;
        private final UsbInterface iface;
        private final UsbEndpoint in;
        private final UsbEndpoint out;

        AndroidTransport(UsbManager m, UsbDevice dev, UsbDeviceConnection c, UsbInterface iface, UsbEndpoint in, UsbEndpoint out) {
            this.m = m; this.dev = dev; this.c = c; this.iface = iface; this.in = in; this.out = out;
        }
        @Override public int bulkOut(byte[] buf, int off, int len, int timeoutMs) { return c.bulkTransfer(out, buf, off, len, timeoutMs); }
        @Override public int bulkIn(byte[] buf, int off, int len, int timeoutMs) { return c.bulkTransfer(in, buf, off, len, timeoutMs); }
        @Override public void clearHalt(boolean isIn) {
            UsbEndpoint ep = isIn ? in : out;
            c.controlTransfer(0x02, 0x01, 0, ep.getAddress(), null, 0, 1000);
        }
        @Override public boolean resetRecovery() {
            boolean ok = c.controlTransfer(0x21, 0xFF, 0, iface.getId(), null, 0, 2000) >= 0;
            try { Thread.sleep(100); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
            return ok;
        }
        @Override public int maxPacket(boolean isIn) { return (isIn ? in : out).getMaxPacketSize(); }
        @Override public int getMaxLun() {
            byte[] b = new byte[1];
            int r = c.controlTransfer(0xA1, 0xFE, 0, iface.getId(), b, 1, 1000);
            if (r != 1) clearHalt(true);
            return r == 1 ? (b[0] & 0x0F) : 0;
        }
        @Override public boolean isConnected() {
            if (m == null || dev == null) return true;
            return m.getDeviceList().containsKey(dev.getDeviceName());
        }
    }
}
