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
if (!manifest.includes('usesCleartextTraffic')) {
  manifest = mustReplace(manifest, '<application', '<application\n        android:usesCleartextTraffic="true"', 'cleartext');
}
fs.writeFileSync(manifestPath, manifest);

// --- MainActivity.java : les téléchargements du WebView passent par le gestionnaire de téléchargement d'Android
fs.mkdirSync(javaDir, { recursive: true });
fs.writeFileSync(
  path.join(javaDir, 'MainActivity.java'),
  `package com.transfert.app;

import android.app.DownloadManager;
import android.content.Context;
import android.net.Uri;
import android.os.Environment;
import android.webkit.URLUtil;
import android.widget.Toast;
import com.getcapacitor.BridgeActivity;

public class MainActivity extends BridgeActivity {
    @Override
    public void onCreate(android.os.Bundle savedInstanceState) {
        registerPlugin(UsbStoragePlugin.class);
        registerPlugin(UsbDirectPlugin.class);
        registerPlugin(LanPlugin.class);
        super.onCreate(savedInstanceState);
        WifiBinder.start(getApplicationContext());
    }
    @Override
    public void onStart() {
        super.onStart();
        getBridge().getWebView().setDownloadListener((url, userAgent, contentDisposition, mimeType, contentLength) -> {
            if (url.startsWith("blob:") || url.startsWith("data:")) {
                Toast.makeText(MainActivity.this, "Ce type de téléchargement n'est pas pris en charge.", Toast.LENGTH_LONG).show();
                return;
            }
            String fileName = URLUtil.guessFileName(url, contentDisposition, mimeType);
            DownloadManager.Request request = new DownloadManager.Request(Uri.parse(url));
            request.setTitle(fileName);
            request.setAllowedOverMetered(true);
            request.setAllowedOverRoaming(true);
            request.setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED);
            request.setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, fileName);
            DownloadManager manager = (DownloadManager) getSystemService(Context.DOWNLOAD_SERVICE);
            manager.enqueue(request);
            Toast.makeText(MainActivity.this, "Téléchargement : " + fileName + " (dossier Téléchargements)", Toast.LENGTH_LONG).show();
        });
    }
}
`,
);

// --- Plugin SAF : navigation et copie en flux des fichiers sur un support USB (en arrière-plan, avec sous-dossiers).
const pluginPath = path.join(javaDir, 'UsbStoragePlugin.java');
fs.writeFileSync(pluginPath, `package com.transfert.app;

import android.app.Activity;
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
import androidx.activity.result.ActivityResult;
import androidx.documentfile.provider.DocumentFile;
import com.getcapacitor.*;
import com.getcapacitor.annotation.ActivityCallback;
import com.getcapacitor.annotation.CapacitorPlugin;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.List;

@CapacitorPlugin(name = "UsbStorage")
public class UsbStoragePlugin extends Plugin {
    private String pendingTargetUri;

    private Uri resolveTargetFolderUri(String currentRaw, String treeRaw) {
        String raw = currentRaw != null && !currentRaw.isEmpty() ? currentRaw : treeRaw;
        if (raw == null || raw.isEmpty()) return null;
        Uri u = Uri.parse(raw);
        if (raw.contains("/document/")) return u;
        return DocumentsContract.buildDocumentUriUsingTree(u, DocumentsContract.getTreeDocumentId(u));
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

            DocumentFile docDir = DocumentFile.fromSingleUri(getContext(), resolveTargetFolderUri(raw, treeRaw));
            boolean writable = docDir != null && docDir.canWrite();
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
                    ContentValues values = new ContentValues();
                    values.put(MediaStore.Downloads.DISPLAY_NAME, name);
                    values.put(MediaStore.Downloads.MIME_TYPE, "application/octet-stream");
                    values.put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/TRANSFERT-USB");
                    values.put(MediaStore.Downloads.IS_PENDING, 1);
                    target = cr.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
                    if (target == null) throw new IOException("Impossible de créer le fichier dans Téléchargements");
                    out = cr.openOutputStream(target);
                } else {
                    File dir = new File(Environment.getExternalStoragePublicDirectory(Environment.DIRECTORY_DOWNLOADS), "TRANSFERT-USB");
                    if (!dir.exists() && !dir.mkdirs()) throw new IOException("Impossible de créer le dossier TRANSFERT-USB");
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

        new Thread(() -> {
            ContentResolver cr = getContext().getContentResolver();
            String treeRaw = getContext().getSharedPreferences("usb_storage", 0).getString("tree", null);
            Uri parentDocUri = resolveTargetFolderUri(pendingTargetUri != null ? pendingTargetUri : call.getString("uri"), call.getString("treeUri") != null ? call.getString("treeUri") : treeRaw);
            if (parentDocUri == null) { call.reject("Dossier USB introuvable"); return; }

            DocumentFile parentDoc = DocumentFile.fromSingleUri(getContext(), parentDocUri);
            if (parentDoc == null || !parentDoc.canWrite()) {
                call.reject("Le support USB est en lecture seule ou débranché");
                return;
            }

            try {
                String lastName = "";
                for (Uri source : sources) {
                    String name = "fichier";
                    try (Cursor c = cr.query(source, null, null, null, null)) {
                        if (c != null && c.moveToFirst()) {
                            int i = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                            if (i >= 0 && !c.isNull(i)) name = c.getString(i);
                        }
                    }
                    String mime = cr.getType(source);
                    if (mime == null) mime = "application/octet-stream";
                    Uri destUri = DocumentsContract.createDocument(cr, parentDocUri, mime, name);
                    if (destUri == null) throw new IOException("Impossible de créer « " + name + " » sur le support USB");
                    try (InputStream in = cr.openInputStream(source); OutputStream out = cr.openOutputStream(destUri)) {
                        if (in == null || out == null) throw new IOException("Flux indisponible");
                        byte[] buffer = new byte[1024 * 1024];
                        int n;
                        while ((n = in.read(buffer)) >= 0) out.write(buffer, 0, n);
                        out.flush();
                    } catch (Exception e) {
                        try { DocumentsContract.deleteDocument(cr, destUri); } catch (Exception ignored) { /* ignoré */ }
                        throw e;
                    }
                    lastName = name;
                }
                JSObject resultJson = new JSObject();
                resultJson.put("count", sources.size());
                resultJson.put("name", sources.size() == 1 ? lastName : sources.size() + " fichiers");
                call.resolve(resultJson);
            } catch (Exception e) {
                call.reject("Échec de copie vers USB : " + e.getMessage());
            }
        }, "saf-copy-up").start();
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

// --- build.gradle : version
let gradle = fs.readFileSync(gradlePath, 'utf8');
const versionName = process.env.APP_VERSION || '1.0.16';
const versionCode = process.env.APP_VERSION_CODE || '16';
gradle = mustReplace(gradle, /versionCode \d+/, `versionCode ${versionCode}`, 'versionCode');
gradle = mustReplace(gradle, /versionName "[^"]*"/, `versionName "${versionName}"`, 'versionName');
fs.writeFileSync(gradlePath, gradle);

console.log(`Projet Android adapté : version ${versionName} (code ${versionCode}).`);
