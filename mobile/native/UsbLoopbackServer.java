package com.transfert.app;

import com.transfert.app.usbfs.FsEntry;
import com.transfert.app.usbfs.FsFile;
import com.transfert.app.usbfs.FileSystemReader;
import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.InetAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.security.MessageDigest;
import java.security.SecureRandom;
import java.util.Locale;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;

/** Mini serveur HTTP local (127.0.0.1 uniquement) pour diffuser des médias USB par plages d'octets sans copie cache. */
final class UsbLoopbackServer {
    private final SecureRandom random = new SecureRandom();
    private ServerSocket serverSocket;
    private ExecutorService executor;
    private volatile boolean running;

    private volatile String activeToken;
    private volatile FileSystemReader activeFs;
    private volatile FsEntry activeEntry;
    private volatile String activeMime = "application/octet-stream";

    private String nextToken() {
        byte[] b = new byte[16];
        random.nextBytes(b);
        StringBuilder sb = new StringBuilder(32);
        for (byte x : b) {
            sb.append(Character.forDigit((x >> 4) & 0xF, 16));
            sb.append(Character.forDigit(x & 0xF, 16));
        }
        return sb.toString();
    }

    private synchronized void ensureStarted() throws IOException {
        if (running && serverSocket != null && !serverSocket.isClosed()) return;
        serverSocket = new ServerSocket(0, 8, InetAddress.getByAddress(new byte[]{127, 0, 0, 1}));
        executor = Executors.newCachedThreadPool();
        running = true;
        final ServerSocket ss = serverSocket;
        Thread acceptThread = new Thread(new Runnable() {
            @Override public void run() {
                while (running && !ss.isClosed()) {
                    try {
                        final Socket client = ss.accept();
                        ExecutorService ex = executor;
                        if (ex != null && !ex.isShutdown()) {
                            ex.execute(new Runnable() {
                                @Override public void run() { handleClient(client); }
                            });
                        } else {
                            try { client.close(); } catch (IOException ignored) { /* ignoré */ }
                        }
                    } catch (IOException e) {
                        if (running) break;
                    }
                }
            }
        }, "usb-loopback-accept");
        acceptThread.setDaemon(true);
        acceptThread.start();
    }

    synchronized String register(FileSystemReader fs, FsEntry entry, String mime) throws IOException {
        ensureStarted();
        String token = nextToken();
        this.activeFs = fs;
        this.activeEntry = entry;
        this.activeMime = (mime == null || mime.isEmpty()) ? "application/octet-stream" : mime;
        this.activeToken = token;
        String encodedName = URLEncoder.encode(entry.name, "UTF-8").replace("+", "%20");
        return "http://127.0.0.1:" + serverSocket.getLocalPort() + "/" + token + "/" + encodedName;
    }

    synchronized void clearStream() {
        activeToken = null;
        activeFs = null;
        activeEntry = null;
    }

    synchronized void stop() {
        running = false;
        clearStream();
        if (serverSocket != null) {
            try { serverSocket.close(); } catch (IOException ignored) { /* ignoré */ }
            serverSocket = null;
        }
        if (executor != null) {
            executor.shutdownNow();
            executor = null;
        }
    }

    private void handleClient(Socket sock) {
        try (Socket s = sock) {
            s.setSoTimeout(15000);
            BufferedReader in = new BufferedReader(new InputStreamReader(s.getInputStream(), StandardCharsets.US_ASCII));
            OutputStream out = s.getOutputStream();
            String requestLine = in.readLine();
            if (requestLine == null || requestLine.isEmpty()) return;

            String rangeHeader = null;
            String line;
            while ((line = in.readLine()) != null && !line.isEmpty()) {
                if (line.toLowerCase(Locale.US).startsWith("range:")) {
                    rangeHeader = line.substring(6).trim();
                }
            }

            String[] parts = requestLine.split(" ");
            if (parts.length < 2) { writeError(out, 400, "Bad Request"); return; }
            String method = parts[0].toUpperCase(Locale.US);
            if (!"GET".equals(method) && !"HEAD".equals(method)) { writeError(out, 405, "Method Not Allowed"); return; }

            String rawPath = parts[1];
            int q = rawPath.indexOf('?');
            if (q >= 0) rawPath = rawPath.substring(0, q);
            if (rawPath.startsWith("/")) rawPath = rawPath.substring(1);
            int slash = rawPath.indexOf('/');
            String reqToken = slash >= 0 ? rawPath.substring(0, slash) : rawPath;

            String expectedToken = this.activeToken;
            FileSystemReader fs = this.activeFs;
            FsEntry entry = this.activeEntry;
            String mime = this.activeMime;
            if (expectedToken == null || fs == null || entry == null
                    || !MessageDigest.isEqual(reqToken.getBytes(StandardCharsets.US_ASCII), expectedToken.getBytes(StandardCharsets.US_ASCII))) {
                writeError(out, 404, "Not Found");
                return;
            }

            FsFile file = fs.open(entry);
            long size = file.size();
            long start = 0;
            long end = size > 0 ? size - 1 : 0;
            boolean partial = false;

            if (size > 0 && rangeHeader != null && rangeHeader.toLowerCase(Locale.US).startsWith("bytes=")) {
                String spec = rangeHeader.substring(6).trim();
                int comma = spec.indexOf(',');
                if (comma >= 0) spec = spec.substring(0, comma).trim();
                int dash = spec.indexOf('-');
                if (dash >= 0) {
                    String sStart = spec.substring(0, dash).trim();
                    String sEnd = spec.substring(dash + 1).trim();
                    if (sStart.isEmpty() && !sEnd.isEmpty()) {
                        long suffix = Long.parseLong(sEnd);
                        start = Math.max(0L, size - suffix);
                        end = size - 1;
                        partial = true;
                    } else if (!sStart.isEmpty()) {
                        start = Long.parseLong(sStart);
                        end = sEnd.isEmpty() ? size - 1 : Math.min(size - 1, Long.parseLong(sEnd));
                        partial = true;
                    }
                }
                if (start < 0 || start >= size || end < start) {
                    String resp = "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */" + size + "\r\nConnection: close\r\n\r\n";
                    out.write(resp.getBytes(StandardCharsets.US_ASCII));
                    out.flush();
                    return;
                }
            }

            long contentLength = size == 0 ? 0 : (end - start + 1);
            StringBuilder hdr = new StringBuilder();
            hdr.append(partial ? "HTTP/1.1 206 Partial Content\r\n" : "HTTP/1.1 200 OK\r\n");
            hdr.append("Content-Type: ").append(mime).append("\r\n");
            hdr.append("Accept-Ranges: bytes\r\n");
            hdr.append("Cache-Control: no-store\r\n");
            hdr.append("X-Content-Type-Options: nosniff\r\n");
            hdr.append("Content-Length: ").append(contentLength).append("\r\n");
            if (partial) {
                hdr.append("Content-Range: bytes ").append(start).append("-").append(end).append("/").append(size).append("\r\n");
            }
            hdr.append("Connection: close\r\n\r\n");
            out.write(hdr.toString().getBytes(StandardCharsets.US_ASCII));

            if (!"HEAD".equals(method) && contentLength > 0) {
                byte[] buf = new byte[256 * 1024];
                long pos = start;
                long remaining = contentLength;
                while (remaining > 0) {
                    int want = (int) Math.min(buf.length, remaining);
                    int n = file.read(pos, buf, 0, want);
                    if (n <= 0) break;
                    out.write(buf, 0, n);
                    pos += n;
                    remaining -= n;
                }
            }
            out.flush();
        } catch (Exception ignored) { /* client fermé ou coupure */ }
    }

    private static void writeError(OutputStream out, int code, String msg) throws IOException {
        String resp = "HTTP/1.1 " + code + " " + msg + "\r\nContent-Length: 0\r\nConnection: close\r\n\r\n";
        out.write(resp.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }
}
