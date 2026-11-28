package com.transfert.app.usbfs;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.HashSet;
import java.util.List;
import java.util.Set;

/** FAT16 et FAT32, lecture et écriture (noms longs pris en charge). */
public final class FatFs implements FileSystemReader, ChainReader.Fat {
    private final ByteSource src;
    private final boolean fat32;
    private final int bps;
    private final int fats;
    private final int reserved;
    private final long fatStart;
    private final long fatSizeBytes;
    private final long dataStart;
    private final long clusterBytes;
    private final long clusterCount;
    private final long rootCluster;
    private final long rootDirStart;
    private final int rootDirBytes;
    private final int fsInfoSector;
    private long allocHint = 2;
    private String label;

    static boolean matches(byte[] v) {
        if (v.length < 512 || Le.u8(v, 510) != 0x55 || Le.u8(v, 511) != 0xAA) return false;
        int bps = Le.u16(v, 11);
        int spc = Le.u8(v, 13);
        int reserved = Le.u16(v, 14);
        int fats = Le.u8(v, 16);
        boolean bpsOk = bps == 512 || bps == 1024 || bps == 2048 || bps == 4096;
        return bpsOk && spc != 0 && (spc & (spc - 1)) == 0 && reserved > 0 && (fats == 1 || fats == 2);
    }

    public FatFs(ByteSource src, byte[] v) throws IOException {
        this.src = src;
        this.bps = Le.u16(v, 11);
        int spc = Le.u8(v, 13);
        this.reserved = Le.u16(v, 14);
        this.fats = Le.u8(v, 16);
        int rootEntries = Le.u16(v, 17);
        long total = Le.u16(v, 19) != 0 ? Le.u16(v, 19) : Le.u32(v, 32);
        long fatSize = Le.u16(v, 22) != 0 ? Le.u16(v, 22) : Le.u32(v, 36);
        long rootSectors = ((long) rootEntries * 32 + bps - 1) / bps;
        long dataSectors = total - (reserved + fats * fatSize + rootSectors);
        clusterCount = dataSectors / spc;
        if (dataSectors <= 0 || fatSize <= 0) throw new IOException("Paramètres FAT invalides");
        if (clusterCount < 4085) throw new IOException("FAT12 non pris en charge");
        fat32 = clusterCount >= 65525;
        clusterBytes = (long) bps * spc;
        fatStart = (long) reserved * bps;
        fatSizeBytes = fatSize * bps;
        rootDirStart = (reserved + fats * fatSize) * bps;
        rootDirBytes = rootEntries * 32;
        dataStart = (reserved + fats * fatSize + rootSectors) * bps;
        rootCluster = fat32 ? Le.u32(v, 44) : 0;
        fsInfoSector = fat32 ? Le.u16(v, 48) : 0;
        String bpb = new String(v, fat32 ? 71 : 43, 11, StandardCharsets.ISO_8859_1).trim();
        label = bpb.equalsIgnoreCase("NO NAME") ? "" : bpb;
    }

    @Override public String type() { return fat32 ? "FAT32" : "FAT16"; }
    @Override public String label() { return label; }
    @Override public FsEntry root() { return new FsEntry("", true, 0, rootCluster, 0, 0); }
    @Override public boolean canWrite() { return !src.isReadOnly(); }
    @Override public String writeNotice() {
        return src.isReadOnly()
                ? "Le support USB est protégé en écriture."
                : "Lecture et écriture prises en charge (" + type() + ").";
    }

    @Override public long next(long c) throws IOException {
        if (fat32) return Le.u32(src.readFully(fatStart + c * 4, 4), 0) & 0x0FFFFFFFL;
        return Le.u16(src.readFully(fatStart + c * 2, 2), 0);
    }
    @Override public boolean valid(long c) { return c >= 2 && c < clusterCount + 2; }
    @Override public long offset(long c) { return dataStart + (c - 2) * clusterBytes; }

    private void writeFatEntry(long c, long value) throws IOException {
        if (fat32) {
            byte[] buf = src.readFully(fatStart + c * 4, 4);
            long cur = Le.u32(buf, 0);
            long nextVal = (cur & 0xF0000000L) | (value & 0x0FFFFFFFL);
            put32le(buf, 0, nextVal);
            for (int k = 0; k < fats; k++) {
                src.write(fatStart + k * fatSizeBytes + c * 4, buf, 0, 4);
            }
        } else {
            byte[] buf = new byte[]{(byte) value, (byte) (value >> 8)};
            for (int k = 0; k < fats; k++) {
                src.write(fatStart + k * fatSizeBytes + c * 2, buf, 0, 2);
            }
        }
    }

    private static void put16le(byte[] b, int o, int v) {
        b[o] = (byte) v;
        b[o + 1] = (byte) (v >> 8);
    }

    private static void put32le(byte[] b, int o, long v) {
        b[o] = (byte) v;
        b[o + 1] = (byte) (v >> 8);
        b[o + 2] = (byte) (v >> 16);
        b[o + 3] = (byte) (v >> 24);
    }

    @Override public long freeSpace() throws IOException {
        long free = 0;
        int entrySize = fat32 ? 4 : 2;
        long totalClusters = clusterCount + 2;
        byte[] chunk = new byte[64 * 1024];
        long c = 2;
        while (c < totalClusters) {
            int count = (int) Math.min(totalClusters - c, chunk.length / entrySize);
            int bytes = count * entrySize;
            src.read(fatStart + c * entrySize, chunk, 0, bytes);
            for (int i = 0; i < count; i++) {
                long v = fat32 ? (Le.u32(chunk, i * 4) & 0x0FFFFFFFL) : Le.u16(chunk, i * 2);
                if (v == 0) free++;
            }
            c += count;
        }
        return free * clusterBytes;
    }

    private List<Long> allocateClusters(int count) throws IOException {
        List<Long> allocated = new ArrayList<>(count);
        if (count <= 0) return allocated;
        int entrySize = fat32 ? 4 : 2;
        long maxCluster = clusterCount + 2;
        long start = Math.max(2L, Math.min(allocHint, maxCluster - 1));
        byte[] buf = new byte[64 * 1024];
        int perChunk = buf.length / entrySize;

        for (int pass = 0; pass < 2 && allocated.size() < count; pass++) {
            long from = pass == 0 ? start : 2;
            long to = pass == 0 ? maxCluster : start;
            long c = from;
            while (c < to && allocated.size() < count) {
                int n = (int) Math.min(to - c, perChunk);
                src.read(fatStart + c * entrySize, buf, 0, n * entrySize);
                for (int i = 0; i < n && allocated.size() < count; i++) {
                    long v = fat32 ? (Le.u32(buf, i * 4) & 0x0FFFFFFFL) : Le.u16(buf, i * 2);
                    if (v == 0) allocated.add(c + i);
                }
                c += n;
            }
        }
        if (allocated.size() < count) {
            throw new IOException("Espace insuffisant sur le support USB (" + allocated.size() + "/" + count + " clusters libres).");
        }
        allocHint = allocated.get(allocated.size() - 1) + 1;
        if (allocHint >= maxCluster) allocHint = 2;
        return allocated;
    }

    private void commitFatChain(List<Long> clusters) throws IOException {
        if (clusters.isEmpty()) return;
        long eoc = fat32 ? 0x0FFFFFFFL : 0xFFFFL;
        for (int i = 0; i < clusters.size(); i++) {
            long nextVal = i + 1 < clusters.size() ? clusters.get(i + 1) : eoc;
            writeFatEntry(clusters.get(i), nextVal);
        }
        updateFsInfo(-clusters.size());
    }

    private void updateFsInfo(int deltaClusters) {
        if (!fat32 || fsInfoSector <= 0 || fsInfoSector >= reserved) return;
        try {
            long pos = (long) fsInfoSector * bps;
            byte[] fsi = src.readFully(pos, 512);
            if (Le.u32(fsi, 0) != 0x41615252L || Le.u32(fsi, 484) != 0x61417272L) return;
            long freeCount = Le.u32(fsi, 488);
            if (freeCount != 0xFFFFFFFFL) {
                long updated = Math.max(0L, Math.min(clusterCount, freeCount + deltaClusters));
                put32le(fsi, 488, updated);
            }
            put32le(fsi, 492, allocHint);
            src.write(pos, fsi, 0, 512);
        } catch (IOException ignored) { /* FSInfo est facultatif */ }
    }

    private List<Long> dirClusterChain(long first) throws IOException {
        List<Long> chain = new ArrayList<>();
        long c = first;
        long steps = 0;
        while (valid(c) && steps++ <= clusterCount) {
            chain.add(c);
            c = next(c);
        }
        return chain;
    }

    private byte[] readDir(long first) throws IOException {
        if (!fat32 && first == 0) return src.readFully(rootDirStart, rootDirBytes);
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        long c = first;
        long steps = 0;
        while (valid(c) && steps++ <= clusterCount) {
            out.write(src.readFully(offset(c), (int) clusterBytes));
            if (out.size() > 32 * 1024 * 1024) throw new IOException("Dossier FAT trop volumineux");
            c = next(c);
        }
        return out.toByteArray();
    }

    @Override public List<FsEntry> list(FsEntry dir) throws IOException {
        byte[] d = readDir(dir.id);
        List<FsEntry> out = new ArrayList<>();
        char[] lfn = null;
        int lfnSeqs = 0;
        for (int o = 0; o + 32 <= d.length; o += 32) {
            int first = d[o] & 0xff;
            if (first == 0x00) break;
            if (first == 0xE5) { lfn = null; continue; }
            int attr = d[o + 11] & 0xff;
            if (attr == 0x0F) {
                int seq = first & 0x1F;
                if ((first & 0x40) != 0) {
                    lfnSeqs = seq;
                    lfn = new char[Math.max(1, seq) * 13];
                    Arrays.fill(lfn, '\uffff');
                }
                if (lfn == null || seq < 1 || seq > lfnSeqs) { lfn = null; continue; }
                int base = (seq - 1) * 13;
                int k = 0;
                for (int i = 1; i < 11; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                for (int i = 14; i < 26; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                for (int i = 28; i < 32; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                continue;
            }
            if ((attr & 0x08) != 0) {
                if ((attr & 0x10) == 0 && label.isEmpty()) {
                    label = new String(d, o, 11, StandardCharsets.ISO_8859_1).trim();
                }
                lfn = null;
                continue;
            }
            String name;
            if (lfn != null) {
                int n = 0;
                while (n < lfn.length && lfn[n] != 0 && lfn[n] != '\uffff') n++;
                name = new String(lfn, 0, n);
            } else {
                byte[] b = new byte[11];
                System.arraycopy(d, o, b, 0, 11);
                if ((b[0] & 0xff) == 0x05) b[0] = (byte) 0xE5;
                String base = new String(b, 0, 8, StandardCharsets.ISO_8859_1).trim();
                String ext = new String(b, 8, 3, StandardCharsets.ISO_8859_1).trim();
                int caseFlags = d[o + 12] & 0xff;
                if ((caseFlags & 0x08) != 0) base = base.toLowerCase();
                if ((caseFlags & 0x10) != 0) ext = ext.toLowerCase();
                name = ext.isEmpty() ? base : base + "." + ext;
            }
            lfn = null;
            if (name.equals(".") || name.equals("..") || name.isEmpty()) continue;
            long cluster = ((long) Le.u16(d, o + 20) << 16) | Le.u16(d, o + 26);
            long size = Le.u32(d, o + 28);
            boolean isDir = (attr & 0x10) != 0;
            out.add(new FsEntry(name, isDir, isDir ? 0 : size, cluster, 0, 0));
        }
        return out;
    }

    @Override public FsFile open(FsEntry e) throws IOException {
        final long size = e.size;
        final ChainReader chain = new ChainReader(src, this, e.id, clusterBytes, false);
        return new FsFile() {
            @Override public long size() { return size; }
            @Override public int read(long pos, byte[] dst, int off, int len) throws IOException {
                if (pos >= size) return -1;
                int n = (int) Math.min((long) len, size - pos);
                if (n <= 0) return 0;
                return chain.read(pos, dst, off, n);
            }
        };
    }

    // ---- écriture FAT16 / FAT32 ---------------------------------------------------------------

    private static String sanitizeName(String name) {
        String n = String.valueOf(name == null ? "" : name).replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        while (n.endsWith(".") || n.endsWith(" ")) n = n.substring(0, n.length() - 1);
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "fichier";
        return n.length() > 200 ? n.substring(0, 200) : n;
    }

    private String uniqueName(FsEntry dir, String rawName) throws IOException {
        String clean = sanitizeName(rawName);
        Set<String> existing = new HashSet<>();
        for (FsEntry e : list(dir)) existing.add(e.name.toLowerCase());
        if (!existing.contains(clean.toLowerCase())) return clean;
        int dot = clean.lastIndexOf('.');
        String base = dot > 0 ? clean.substring(0, dot) : clean;
        String ext = dot > 0 ? clean.substring(dot) : "";
        for (int i = 1; i < 10000; i++) {
            String cand = base + " (" + i + ")" + ext;
            if (!existing.contains(cand.toLowerCase())) return cand;
        }
        return base + "_" + System.currentTimeMillis() + ext;
    }

    private static Set<String> collectShortNames(byte[] dirBytes) {
        Set<String> set = new HashSet<>();
        for (int o = 0; o + 32 <= dirBytes.length; o += 32) {
            int first = dirBytes[o] & 0xff;
            if (first == 0x00) break;
            if (first == 0xE5) continue;
            int attr = dirBytes[o + 11] & 0xff;
            if (attr == 0x0F || (attr & 0x08) != 0) continue;
            set.add(new String(dirBytes, o, 11, StandardCharsets.ISO_8859_1));
        }
        return set;
    }

    private static String cleanShortPart(String s) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            char ch = Character.toUpperCase(s.charAt(i));
            if ((ch >= 'A' && ch <= 'Z') || (ch >= '0' && ch <= '9') || ch == '_' || ch == '-' || ch == '$') {
                sb.append(ch);
            }
        }
        return sb.toString();
    }

    private static byte[] buildShortName(String name, Set<String> usedShortNames, boolean[] needsLfn) {
        int dot = name.lastIndexOf('.');
        String rawBase = dot > 0 ? name.substring(0, dot) : name;
        String rawExt = dot > 0 ? name.substring(dot + 1) : "";
        String cBase = cleanShortPart(rawBase);
        String cExt = cleanShortPart(rawExt);
        if (cBase.isEmpty()) cBase = "FILE";
        if (cExt.length() > 3) cExt = cExt.substring(0, 3);

        boolean exact83 = rawBase.equals(cBase) && rawExt.equals(cExt)
                && cBase.length() >= 1 && cBase.length() <= 8 && rawExt.length() <= 3;

        String extPad = (cExt + "   ").substring(0, 3);
        String chosen = null;
        if (exact83) {
            String cand = (cBase + "        ").substring(0, 8) + extPad;
            if (!usedShortNames.contains(cand)) {
                chosen = cand;
                needsLfn[0] = false;
            }
        }
        if (chosen == null) {
            needsLfn[0] = true;
            for (int n = 1; n < 99999; n++) {
                String suffix = "~" + n;
                int keep = Math.max(1, 8 - suffix.length());
                String prefix = cBase.length() > keep ? cBase.substring(0, keep) : cBase;
                String basePad = (prefix + suffix + "        ").substring(0, 8);
                String cand = basePad + extPad;
                if (!usedShortNames.contains(cand)) {
                    chosen = cand;
                    break;
                }
            }
        }
        if (chosen == null) {
            String num = Long.toString(10000000L + (System.currentTimeMillis() % 9000000L));
            chosen = "F" + num.substring(1) + extPad;
        }
        return chosen.getBytes(StandardCharsets.ISO_8859_1);
    }

    private static int shortChecksum(byte[] short11) {
        int sum = 0;
        for (int i = 0; i < 11; i++) {
            sum = (((sum & 1) << 7) | ((sum & 0xFF) >> 1)) + (short11[i] & 0xFF);
            sum &= 0xFF;
        }
        return sum;
    }

    private static byte[] buildDirEntries(String name, int attr, long firstCluster, long size, Set<String> usedShortNames) {
        boolean[] needsLfn = new boolean[1];
        byte[] short11 = buildShortName(name, usedShortNames, needsLfn);
        int lfnCount = needsLfn[0] ? (name.length() + 12) / 13 : 0;
        byte[] entries = new byte[(lfnCount + 1) * 32];

        if (lfnCount > 0) {
            int ck = shortChecksum(short11);
            char[] padded = new char[lfnCount * 13];
            Arrays.fill(padded, '\uffff');
            for (int i = 0; i < name.length(); i++) padded[i] = name.charAt(i);
            if (name.length() < padded.length) padded[name.length()] = '\0';

            for (int seq = lfnCount; seq >= 1; seq--) {
                int eo = (lfnCount - seq) * 32;
                entries[eo] = (byte) (seq | (seq == lfnCount ? 0x40 : 0));
                entries[eo + 11] = 0x0F;
                entries[eo + 13] = (byte) ck;
                int base = (seq - 1) * 13;
                int k = 0;
                for (int i = 1; i < 11; i += 2) put16le(entries, eo + i, padded[base + k++]);
                for (int i = 14; i < 26; i += 2) put16le(entries, eo + i, padded[base + k++]);
                for (int i = 28; i < 32; i += 2) put16le(entries, eo + i, padded[base + k++]);
            }
        }

        int so = lfnCount * 32;
        System.arraycopy(short11, 0, entries, so, 11);
        entries[so + 11] = (byte) attr;

        Calendar cal = Calendar.getInstance();
        int year = Math.max(1980, cal.get(Calendar.YEAR));
        int dosDate = ((year - 1980) << 9) | ((cal.get(Calendar.MONTH) + 1) << 5) | cal.get(Calendar.DAY_OF_MONTH);
        int dosTime = (cal.get(Calendar.HOUR_OF_DAY) << 11) | (cal.get(Calendar.MINUTE) << 5) | (cal.get(Calendar.SECOND) / 2);
        put16le(entries, so + 14, dosTime);
        put16le(entries, so + 16, dosDate);
        put16le(entries, so + 18, dosDate);
        put16le(entries, so + 20, (int) (firstCluster >>> 16));
        put16le(entries, so + 22, dosTime);
        put16le(entries, so + 24, dosDate);
        put16le(entries, so + 26, (int) (firstCluster & 0xFFFF));
        put32le(entries, so + 28, size);
        return entries;
    }

    private void insertDirEntries(FsEntry dir, byte[] entries) throws IOException {
        int neededSlots = entries.length / 32;
        byte[] d = readDir(dir.id);
        int totalSlots = d.length / 32;
        int runStart = -1;
        int runLen = 0;
        boolean hitEnd = false;

        for (int s = 0; s < totalSlots; s++) {
            int b = d[s * 32] & 0xFF;
            if (b == 0x00) {
                if (runStart < 0) runStart = s;
                runLen = totalSlots - runStart;
                hitEnd = true;
                break;
            }
            if (b == 0xE5) {
                if (runStart < 0) runStart = s;
                runLen++;
                if (runLen >= neededSlots) break;
            } else {
                runStart = -1;
                runLen = 0;
            }
        }

        List<Long> chain = (!fat32 && dir.id == 0) ? null : dirClusterChain(dir.id);
        if (runLen < neededSlots) {
            if (chain == null) {
                throw new IOException("Le dossier racine FAT16 est plein.");
            }
            int missingSlots = neededSlots - (hitEnd ? runLen : 0);
            int slotsPerCluster = (int) (clusterBytes / 32);
            int extraClusters = (missingSlots + slotsPerCluster - 1) / slotsPerCluster;
            List<Long> extra = allocateClusters(extraClusters);
            byte[] zeros = new byte[(int) clusterBytes];
            for (long ec : extra) src.write(offset(ec), zeros, 0, zeros.length);
            List<Long> linkList = new ArrayList<>(extra.size() + 1);
            if (!chain.isEmpty()) linkList.add(chain.get(chain.size() - 1));
            linkList.addAll(extra);
            commitFatChain(linkList);
            if (!hitEnd) runStart = totalSlots;
            chain.addAll(extra);
        }

        for (int i = 0; i < neededSlots; i++) {
            int slot = runStart + i;
            long pos;
            if (chain == null) {
                pos = rootDirStart + (long) slot * 32;
            } else {
                int cIdx = (int) (((long) slot * 32) / clusterBytes);
                int inCl = (int) (((long) slot * 32) % clusterBytes);
                pos = offset(chain.get(cIdx)) + inCl;
            }
            src.write(pos, entries, i * 32, 32);
        }
        if (hitEnd) {
            int afterSlot = runStart + neededSlots;
            int maxSlots = chain == null ? rootDirBytes / 32 : (int) ((chain.size() * clusterBytes) / 32);
            if (afterSlot < maxSlots) {
                long pos = chain == null
                        ? rootDirStart + (long) afterSlot * 32
                        : offset(chain.get((int) (((long) afterSlot * 32) / clusterBytes))) + (((long) afterSlot * 32) % clusterBytes);
                src.write(pos, new byte[32], 0, 32);
            }
        }
    }

    @Override public synchronized FsEntry writeFile(FsEntry dir, String rawName, InputStream in, long size, WriteProgress progress) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("La cible n'est pas un dossier.");
        if (size < 0) throw new IOException("Taille de fichier invalide.");

        String finalName = uniqueName(dir, rawName);
        int needClusters = size == 0 ? 0 : (int) ((size + clusterBytes - 1) / clusterBytes);
        List<Long> clusters = allocateClusters(needClusters);

        byte[] clusterBuf = new byte[(int) clusterBytes];
        long written = 0;
        for (int i = 0; i < clusters.size(); i++) {
            Arrays.fill(clusterBuf, (byte) 0);
            int want = (int) Math.min(clusterBytes, size - written);
            int filled = 0;
            while (filled < want) {
                int r = in.read(clusterBuf, filled, want - filled);
                if (r < 0) throw new IOException("Fin inattendue du fichier source (" + (written + filled) + "/" + size + ").");
                filled += r;
            }
            src.write(offset(clusters.get(i)), clusterBuf, 0, clusterBuf.length);
            written += filled;
            if (progress != null) progress.onProgress(written);
        }

        commitFatChain(clusters);
        long firstCluster = clusters.isEmpty() ? 0 : clusters.get(0);
        Set<String> usedShortNames = collectShortNames(readDir(dir.id));
        byte[] entries = buildDirEntries(finalName, 0x20, firstCluster, size, usedShortNames);
        insertDirEntries(dir, entries);
        src.flush();
        return new FsEntry(finalName, false, size, firstCluster, 0, 0);
    }

    @Override public synchronized FsEntry createDirectory(FsEntry dir, String rawName) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("La cible n'est pas un dossier.");

        String finalName = uniqueName(dir, rawName);
        List<Long> clusters = allocateClusters(1);
        long newCluster = clusters.get(0);

        byte[] clusterBuf = new byte[(int) clusterBytes];
        byte[] dotEntry = buildDotEntry(".          ", newCluster);
        byte[] dotDotEntry = buildDotEntry("..         ", (!fat32 && dir.id == 0) || dir.id == rootCluster ? 0 : dir.id);
        System.arraycopy(dotEntry, 0, clusterBuf, 0, 32);
        System.arraycopy(dotDotEntry, 0, clusterBuf, 32, 32);
        src.write(offset(newCluster), clusterBuf, 0, clusterBuf.length);

        commitFatChain(clusters);
        Set<String> usedShortNames = collectShortNames(readDir(dir.id));
        byte[] entries = buildDirEntries(finalName, 0x10, newCluster, 0, usedShortNames);
        insertDirEntries(dir, entries);
        src.flush();
        return new FsEntry(finalName, true, 0, newCluster, 0, 0);
    }

    private static byte[] buildDotEntry(String name11, long cluster) {
        byte[] e = new byte[32];
        byte[] nm = name11.getBytes(StandardCharsets.ISO_8859_1);
        System.arraycopy(nm, 0, e, 0, 11);
        e[11] = 0x10;
        put16le(e, 20, (int) (cluster >>> 16));
        put16le(e, 26, (int) (cluster & 0xFFFF));
        return e;
    }

    private void freeFatChain(long firstCluster) throws IOException {
        if (!valid(firstCluster)) return;
        List<Long> chain = dirClusterChain(firstCluster);
        for (long c : chain) {
            writeFatEntry(c, 0L);
        }
        updateFsInfo(chain.size());
    }

    private void markDirSlotsDeleted(FsEntry dir, int startSlot, int endSlotInclusive) throws IOException {
        List<Long> chain = (!fat32 && dir.id == 0) ? null : dirClusterChain(dir.id);
        for (int slot = startSlot; slot <= endSlotInclusive; slot++) {
            long pos;
            if (chain == null) {
                pos = rootDirStart + (long) slot * 32;
            } else {
                int cIdx = (int) (((long) slot * 32) / clusterBytes);
                int inCl = (int) (((long) slot * 32) % clusterBytes);
                if (cIdx >= chain.size()) break;
                pos = offset(chain.get(cIdx)) + inCl;
            }
            src.write(pos, new byte[]{(byte) 0xE5}, 0, 1);
        }
    }

    private int[] findDirEntrySlots(byte[] d, String targetName) {
        char[] lfn = null;
        int lfnSeqs = 0;
        int lfnStartSlot = -1;
        for (int o = 0; o + 32 <= d.length; o += 32) {
            int slot = o / 32;
            int first = d[o] & 0xff;
            if (first == 0x00) break;
            if (first == 0xE5) { lfn = null; lfnStartSlot = -1; continue; }
            int attr = d[o + 11] & 0xff;
            if (attr == 0x0F) {
                int seq = first & 0x1F;
                if ((first & 0x40) != 0) {
                    lfnSeqs = seq;
                    lfn = new char[Math.max(1, seq) * 13];
                    Arrays.fill(lfn, '\uffff');
                    lfnStartSlot = slot;
                }
                if (lfn == null || seq < 1 || seq > lfnSeqs) { lfn = null; lfnStartSlot = -1; continue; }
                int base = (seq - 1) * 13;
                int k = 0;
                for (int i = 1; i < 11; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                for (int i = 14; i < 26; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                for (int i = 28; i < 32; i += 2) lfn[base + k++] = (char) Le.u16(d, o + i);
                continue;
            }
            if ((attr & 0x08) != 0) { lfn = null; lfnStartSlot = -1; continue; }
            String name;
            if (lfn != null) {
                int n = 0;
                while (n < lfn.length && lfn[n] != 0 && lfn[n] != '\uffff') n++;
                name = new String(lfn, 0, n);
            } else {
                byte[] b = new byte[11];
                System.arraycopy(d, o, b, 0, 11);
                if ((b[0] & 0xff) == 0x05) b[0] = (byte) 0xE5;
                String base = new String(b, 0, 8, StandardCharsets.ISO_8859_1).trim();
                String ext = new String(b, 8, 3, StandardCharsets.ISO_8859_1).trim();
                int caseFlags = d[o + 12] & 0xff;
                if ((caseFlags & 0x08) != 0) base = base.toLowerCase();
                if ((caseFlags & 0x10) != 0) ext = ext.toLowerCase();
                name = ext.isEmpty() ? base : base + "." + ext;
            }
            int spanStart = (lfn != null && lfnStartSlot >= 0) ? lfnStartSlot : slot;
            lfn = null;
            lfnStartSlot = -1;
            if (name.equals(targetName)) return new int[]{spanStart, slot};
        }
        return null;
    }

    @Override public synchronized void deleteEntry(FsEntry dir, FsEntry entry) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("Le parent n'est pas un dossier.");
        if (entry.name.equals(".") || entry.name.equals("..")) throw new IOException("Suppression interdite.");
        if (entry.directory) {
            for (FsEntry child : list(entry)) {
                deleteEntry(entry, child);
            }
        }
        byte[] d = readDir(dir.id);
        int[] span = findDirEntrySlots(d, entry.name);
        if (span == null) throw new IOException("Élément introuvable : " + entry.name);
        markDirSlotsDeleted(dir, span[0], span[1]);
        freeFatChain(entry.id);
        src.flush();
    }

    @Override public synchronized FsEntry renameEntry(FsEntry dir, FsEntry entry, String rawName) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("Le parent n'est pas un dossier.");
        String clean = sanitizeName(rawName);
        if (clean.equals(entry.name)) return entry;
        for (FsEntry other : list(dir)) {
            if (!other.name.equals(entry.name) && other.name.equalsIgnoreCase(clean)) {
                throw new IOException("Un élément nommé « " + clean + " » existe déjà.");
            }
        }
        byte[] d = readDir(dir.id);
        int[] span = findDirEntrySlots(d, entry.name);
        if (span == null) throw new IOException("Élément introuvable : " + entry.name);
        markDirSlotsDeleted(dir, span[0], span[1]);
        Set<String> usedShortNames = collectShortNames(readDir(dir.id));
        byte[] newEntries = buildDirEntries(clean, entry.directory ? 0x10 : 0x20, entry.id, entry.directory ? 0 : entry.size, usedShortNames);
        insertDirEntries(dir, newEntries);
        src.flush();
        return new FsEntry(clean, entry.directory, entry.size, entry.id, entry.aux, entry.flags);
    }
}
