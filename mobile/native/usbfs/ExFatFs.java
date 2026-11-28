package com.transfert.app.usbfs;

import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Calendar;
import java.util.HashMap;
import java.util.HashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;

/** exFAT, lecture et écriture (Allocation Bitmap, Up-case Table, NoFatChain et FAT). */
public final class ExFatFs implements FileSystemReader, ChainReader.Fat {
    private static final class DirMeta {
        final long parentCluster;
        final int entryOffsetInParent;
        long selfSize;
        int selfFlags;
        DirMeta(long parentCluster, int entryOffsetInParent, long selfSize, int selfFlags) {
            this.parentCluster = parentCluster;
            this.entryOffsetInParent = entryOffsetInParent;
            this.selfSize = selfSize;
            this.selfFlags = selfFlags;
        }
    }

    private final ByteSource src;
    private final long clusterBytes;
    private final long fatStart;
    private final long fatLengthBytes;
    private final int fatCount;
    private final long heapStart;
    private final long clusterCount;
    private final long rootCluster;
    private String label = "";

    private long bitmapCluster = 0;
    private long bitmapLength = 0;
    private boolean bitmapContiguous = true;
    private long allocHint = 2;
    private char[] upcaseTable = null;
    private final Map<Long, DirMeta> dirMetaMap = new HashMap<>();

    static boolean matches(byte[] v) {
        return v.length >= 11 && "EXFAT   ".equals(new String(v, 3, 8, StandardCharsets.ISO_8859_1));
    }

    public ExFatFs(ByteSource src, byte[] v) throws IOException {
        this.src = src;
        int bpsShift = Le.u8(v, 108);
        int spcShift = Le.u8(v, 109);
        if (bpsShift < 9 || bpsShift > 12 || spcShift > 25 - bpsShift) throw new IOException("Paramètres exFAT invalides");
        long bps = 1L << bpsShift;
        clusterBytes = bps << spcShift;
        fatStart = Le.u32(v, 80) * bps;
        fatLengthBytes = Le.u32(v, 84) * bps;
        fatCount = Math.max(1, Le.u8(v, 110));
        heapStart = Le.u32(v, 88) * bps;
        clusterCount = Le.u32(v, 92);
        rootCluster = Le.u32(v, 96);
        if (!valid(rootCluster)) throw new IOException("Racine exFAT invalide");
        try { scanSystemEntries(); } catch (IOException ignored) { /* le libellé / bitmap restent facultatifs en lecture */ }
    }

    @Override public String type() { return "exFAT"; }
    @Override public String label() { return label; }
    @Override public FsEntry root() { return new FsEntry("", true, 0, rootCluster, 0, 0); }
    @Override public boolean canWrite() { return !src.isReadOnly() && bitmapCluster >= 2 && bitmapLength > 0; }
    @Override public String writeNotice() {
        if (src.isReadOnly()) return "Le support USB est protégé en écriture.";
        if (bitmapCluster < 2) return "Table d'allocation exFAT absente : lecture seule.";
        return "Lecture et écriture prises en charge (exFAT).";
    }

    @Override public long next(long c) throws IOException { return Le.u32(src.readFully(fatStart + c * 4, 4), 0); }
    @Override public boolean valid(long c) { return c >= 2 && c < clusterCount + 2; }
    @Override public long offset(long c) { return heapStart + (c - 2) * clusterBytes; }

    private void scanSystemEntries() throws IOException {
        byte[] d = readDir(root());
        long upCluster = 0;
        long upLength = 0;
        for (int o = 0; o + 32 <= d.length; o += 32) {
            int t = d[o] & 0xff;
            if (t == 0x00) break;
            if (t == 0x83) {
                int chars = Math.min(11, d[o + 1] & 0xff);
                label = new String(d, o + 2, chars * 2, StandardCharsets.UTF_16LE);
            } else if (t == 0x81) {
                bitmapCluster = Le.u32(d, o + 20);
                bitmapLength = Le.u64(d, o + 24);
                try {
                    bitmapContiguous = bitmapLength <= clusterBytes || !valid(next(bitmapCluster));
                } catch (IOException ignored) {
                    bitmapContiguous = true;
                }
            } else if (t == 0x82) {
                upCluster = Le.u32(d, o + 20);
                upLength = Le.u64(d, o + 24);
            }
        }
        if (valid(upCluster) && upLength > 0 && upLength <= 512 * 1024) {
            try {
                byte[] raw = new byte[(int) upLength];
                ChainReader reader = new ChainReader(src, this, upCluster, clusterBytes, true);
                reader.read(0, raw, 0, raw.length);
                upcaseTable = decodeUpcaseTable(raw);
            } catch (IOException ignored) { /* repli sur Character.toUpperCase */ }
        }
    }

    private static char[] decodeUpcaseTable(byte[] raw) {
        char[] table = new char[65536];
        for (int i = 0; i < 65536; i++) table[i] = (char) i;
        int idx = 0;
        for (int o = 0; o + 2 <= raw.length && idx < 65536; o += 2) {
            int ch = Le.u16(raw, o);
            if (ch == 0xFFFF && o + 4 <= raw.length) {
                int run = Le.u16(raw, o + 2);
                idx += run;
                o += 2;
            } else {
                table[idx++] = (char) ch;
            }
        }
        return table;
    }

    private char upcaseChar(char ch) {
        if (upcaseTable != null) return upcaseTable[ch];
        return Character.toUpperCase(ch);
    }

    private long effectiveSize(FsEntry dir) {
        if (dir.id == rootCluster) return dir.size;
        DirMeta meta = dirMetaMap.get(dir.id);
        return meta != null ? meta.selfSize : dir.size;
    }

    private int effectiveFlags(FsEntry dir) {
        if (dir.id == rootCluster) return dir.flags;
        DirMeta meta = dirMetaMap.get(dir.id);
        return meta != null ? meta.selfFlags : dir.flags;
    }

    private byte[] readDir(FsEntry dir) throws IOException {
        ByteArrayOutputStream out = new ByteArrayOutputStream();
        boolean contiguous = effectiveFlags(dir) == 1;
        long esize = effectiveSize(dir);
        long limit = esize > 0 ? esize : Long.MAX_VALUE;
        long got = 0;
        long c = dir.id;
        long steps = 0;
        while (valid(c) && got < limit && steps++ <= clusterCount) {
            int n = (int) Math.min(clusterBytes, limit - got);
            out.write(src.readFully(offset(c), n));
            got += n;
            if (got > 64L * 1024 * 1024) throw new IOException("Dossier exFAT trop volumineux");
            c = contiguous ? c + 1 : next(c);
        }
        return out.toByteArray();
    }

    @Override public List<FsEntry> list(FsEntry dir) throws IOException {
        byte[] d = readDir(dir);
        List<FsEntry> out = new ArrayList<>();
        for (int o = 0; o + 32 <= d.length; o += 32) {
            int t = d[o] & 0xff;
            if (t == 0x00) break;
            if (t == 0x83) {
                int chars = Math.min(11, d[o + 1] & 0xff);
                label = new String(d, o + 2, chars * 2, StandardCharsets.UTF_16LE);
                continue;
            }
            if (t != 0x85) continue;
            int secondary = d[o + 1] & 0xff;
            int attr = Le.u16(d, o + 4);
            if (secondary < 2 || o + 32 * (secondary + 1) > d.length) continue;
            int s = o + 32;
            if ((d[s] & 0xff) != 0xC0) continue;
            int streamFlags = d[s + 1] & 0xff;
            int nameLen = d[s + 3] & 0xff;
            long valid = Le.u64(d, s + 8);
            long first = Le.u32(d, s + 20);
            long length = Le.u64(d, s + 24);
            StringBuilder name = new StringBuilder();
            for (int k = 2; k <= secondary && name.length() < nameLen; k++) {
                int e = o + 32 * k;
                if ((d[e] & 0xff) != 0xC1) break;
                int take = Math.min(15, nameLen - name.length());
                name.append(new String(d, e + 2, take * 2, StandardCharsets.UTF_16LE));
            }
            int entryOffset = o;
            o += 32 * secondary;
            boolean hiddenSystem = (attr & 0x06) == 0x06;
            if (hiddenSystem || name.length() == 0) continue;
            boolean isDir = (attr & 0x10) != 0;
            int flags = (streamFlags & 0x02) != 0 ? 1 : 0;
            if (isDir && valid(first)) {
                dirMetaMap.put(first, new DirMeta(dir.id, entryOffset, length, flags));
            }
            out.add(new FsEntry(name.toString(), isDir, length, first, valid, flags));
        }
        return out;
    }

    @Override public FsFile open(FsEntry e) throws IOException {
        final long size = e.size;
        final long valid = Math.min(e.aux, e.size);
        final ChainReader chain = new ChainReader(src, this, e.id, clusterBytes, e.flags == 1);
        return new FsFile() {
            @Override public long size() { return size; }
            @Override public int read(long pos, byte[] dst, int off, int len) throws IOException {
                if (pos >= size) return -1;
                int n = (int) Math.min((long) len, size - pos);
                if (n <= 0) return 0;
                if (pos >= valid) { Arrays.fill(dst, off, off + n, (byte) 0); return n; }
                int real = (int) Math.min((long) n, valid - pos);
                chain.read(pos, dst, off, real);
                if (real < n) Arrays.fill(dst, off + real, off + n, (byte) 0);
                return n;
            }
        };
    }

    // ---- écriture exFAT ---------------------------------------------------------------------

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

    private static void put64le(byte[] b, int o, long v) {
        put32le(b, o, v);
        put32le(b, o + 4, v >>> 32);
    }

    private byte[] loadBitmap() throws IOException {
        if (!valid(bitmapCluster) || bitmapLength <= 0) throw new IOException("Bitmap exFAT introuvable.");
        int bytesNeeded = (int) Math.min(bitmapLength, (clusterCount + 7) / 8);
        byte[] bm = new byte[bytesNeeded];
        ChainReader reader = new ChainReader(src, this, bitmapCluster, clusterBytes, bitmapContiguous);
        try {
            reader.read(0, bm, 0, bytesNeeded);
        } catch (IOException e) {
            if (bitmapContiguous) {
                bitmapContiguous = false;
                new ChainReader(src, this, bitmapCluster, clusterBytes, false).read(0, bm, 0, bytesNeeded);
            } else {
                throw e;
            }
        }
        return bm;
    }

    private void saveBitmapRange(byte[] bm, int minByte, int maxByte) throws IOException {
        List<Long> chain = chainFor(bitmapCluster, bitmapContiguous, bm.length);
        int pos = minByte;
        while (pos <= maxByte) {
            int cIdx = (int) (pos / clusterBytes);
            int inCl = (int) (pos % clusterBytes);
            int n = (int) Math.min(maxByte - pos + 1, clusterBytes - inCl);
            src.write(offset(chain.get(cIdx)) + inCl, bm, pos, n);
            pos += n;
        }
    }

    private List<Long> chainFor(long first, boolean contiguous, long byteLen) throws IOException {
        List<Long> chain = new ArrayList<>();
        long limit = byteLen > 0 ? byteLen : Long.MAX_VALUE;
        long got = 0;
        long c = first;
        long steps = 0;
        while (valid(c) && got < limit && steps++ <= clusterCount) {
            chain.add(c);
            got += clusterBytes;
            c = contiguous ? c + 1 : next(c);
        }
        return chain;
    }

    @Override public long freeSpace() throws IOException {
        if (!canWrite()) return -1;
        byte[] bm = loadBitmap();
        long free = 0;
        for (long idx = 0; idx < clusterCount; idx++) {
            int bi = (int) (idx >> 3);
            int bit = (int) (idx & 7);
            if (bi >= bm.length) break;
            if ((bm[bi] & (1 << bit)) == 0) free++;
        }
        return free * clusterBytes;
    }

    private List<Long> allocateClusters(int count) throws IOException {
        List<Long> allocated = new ArrayList<>(count);
        if (count <= 0) return allocated;
        byte[] bm = loadBitmap();
        long startIdx = Math.max(0L, Math.min(allocHint - 2, clusterCount - 1));

        // 1. Essayer une plage contiguë d'abord (meilleure compatibilité + NoFatChain).
        long runStart = -1;
        long runLen = 0;
        for (long i = 0; i < clusterCount; i++) {
            long idx = (startIdx + i) % clusterCount;
            if (idx == 0 && i > 0) { runStart = -1; runLen = 0; }
            int bi = (int) (idx >> 3);
            int bit = (int) (idx & 7);
            if (bi < bm.length && (bm[bi] & (1 << bit)) == 0) {
                if (runStart < 0) runStart = idx;
                runLen++;
                if (runLen == count) {
                    for (int k = 0; k < count; k++) allocated.add(runStart + k + 2);
                    break;
                }
            } else {
                runStart = -1;
                runLen = 0;
            }
        }

        // 2. Sinon allouer des clusters non contigus.
        if (allocated.isEmpty()) {
            for (long i = 0; i < clusterCount && allocated.size() < count; i++) {
                long idx = (startIdx + i) % clusterCount;
                int bi = (int) (idx >> 3);
                int bit = (int) (idx & 7);
                if (bi < bm.length && (bm[bi] & (1 << bit)) == 0) {
                    allocated.add(idx + 2);
                }
            }
        }

        if (allocated.size() < count) {
            throw new IOException("Espace insuffisant sur le support exFAT (" + allocated.size() + "/" + count + " clusters libres).");
        }
        allocHint = allocated.get(allocated.size() - 1) + 1;
        if (allocHint >= clusterCount + 2) allocHint = 2;
        return allocated;
    }

    private void markClustersAllocated(List<Long> clusters) throws IOException {
        if (clusters.isEmpty()) return;
        byte[] bm = loadBitmap();
        int minByte = Integer.MAX_VALUE;
        int maxByte = -1;
        for (long c : clusters) {
            long idx = c - 2;
            int bi = (int) (idx >> 3);
            int bit = (int) (idx & 7);
            if (bi >= bm.length) throw new IOException("Dépassement du bitmap exFAT");
            bm[bi] |= (byte) (1 << bit);
            if (bi < minByte) minByte = bi;
            if (bi > maxByte) maxByte = bi;
        }
        if (maxByte >= minByte) saveBitmapRange(bm, minByte, maxByte);
    }

    private void writeFatEntry(long c, long nextVal) throws IOException {
        if (c * 4 + 4 > fatLengthBytes) throw new IOException("Dépassement de la table FAT exFAT");
        byte[] b = new byte[4];
        put32le(b, 0, nextVal);
        src.write(fatStart + c * 4, b, 0, 4);
    }

    private static boolean isContiguous(List<Long> clusters) {
        for (int i = 1; i < clusters.size(); i++) {
            if (clusters.get(i) != clusters.get(i - 1) + 1) return false;
        }
        return true;
    }

    private static String sanitizeName(String name) {
        String n = String.valueOf(name == null ? "" : name).replaceAll("[\\\\/:*?\"<>|\\p{Cntrl}]", "_").trim();
        if (n.isEmpty() || n.equals(".") || n.equals("..")) n = "fichier";
        return n.length() > 255 ? n.substring(0, 255) : n;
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

    private int hashName(String name) {
        int h = 0;
        for (int i = 0; i < name.length(); i++) {
            char uc = upcaseChar(name.charAt(i));
            int lo = uc & 0xFF;
            int hi = (uc >>> 8) & 0xFF;
            h = (((h & 1) << 15) | (h >>> 1)) + lo;
            h &= 0xFFFF;
            h = (((h & 1) << 15) | (h >>> 1)) + hi;
            h &= 0xFFFF;
        }
        return h;
    }

    private static int exfatChecksum(byte[] entrySet) {
        int ck = 0;
        for (int i = 0; i < entrySet.length; i++) {
            if (i == 2 || i == 3) continue;
            ck = (((ck & 1) << 15) | (ck >>> 1)) + (entrySet[i] & 0xFF);
            ck &= 0xFFFF;
        }
        return ck;
    }

    private static int dosTimestamp() {
        Calendar cal = Calendar.getInstance();
        int year = Math.max(1980, cal.get(Calendar.YEAR));
        int d = ((year - 1980) << 9) | ((cal.get(Calendar.MONTH) + 1) << 5) | cal.get(Calendar.DAY_OF_MONTH);
        int t = (cal.get(Calendar.HOUR_OF_DAY) << 11) | (cal.get(Calendar.MINUTE) << 5) | (cal.get(Calendar.SECOND) / 2);
        return (d << 16) | (t & 0xFFFF);
    }

    private byte[] buildEntrySet(String name, int attr, long firstCluster, long size, boolean contiguous) {
        int nameSlots = (name.length() + 14) / 15;
        int secondaryCount = 1 + nameSlots;
        byte[] set = new byte[(1 + secondaryCount) * 32];

        int ts = dosTimestamp();
        set[0] = (byte) 0x85;
        set[1] = (byte) secondaryCount;
        put16le(set, 4, attr);
        put32le(set, 8, ts);
        put32le(set, 12, ts);
        put32le(set, 16, ts);

        set[32] = (byte) 0xC0;
        set[33] = (byte) (0x01 | (contiguous && firstCluster >= 2 ? 0x02 : 0x00));
        set[35] = (byte) name.length();
        put16le(set, 36, hashName(name));
        put64le(set, 40, size);
        put32le(set, 52, firstCluster);
        put64le(set, 56, size);

        for (int k = 0; k < nameSlots; k++) {
            int o = (2 + k) * 32;
            set[o] = (byte) 0xC1;
            int start = k * 15;
            int end = Math.min(name.length(), start + 15);
            for (int i = start; i < end; i++) {
                put16le(set, o + 2 + (i - start) * 2, name.charAt(i));
            }
        }
        put16le(set, 2, exfatChecksum(set));
        return set;
    }

    private void insertDirEntrySet(FsEntry dir, byte[] entrySet) throws IOException {
        int needed = entrySet.length / 32;
        byte[] d = readDir(dir);
        int totalSlots = d.length / 32;
        int runStart = -1;
        int runLen = 0;
        boolean hitEnd = false;

        for (int s = 0; s < totalSlots; s++) {
            int t = d[s * 32] & 0xFF;
            if (t == 0x00) {
                if (runStart < 0) runStart = s;
                runLen = totalSlots - runStart;
                hitEnd = true;
                break;
            }
            if ((t & 0x80) == 0) {
                if (runStart < 0) runStart = s;
                runLen++;
                if (runLen >= needed) break;
            } else {
                runStart = -1;
                runLen = 0;
            }
        }

        int effFlags = effectiveFlags(dir);
        long effSize = effectiveSize(dir);
        List<Long> chain = chainFor(dir.id, effFlags == 1, effSize);
        if (runLen < needed) {
            int missing = needed - (hitEnd ? runLen : 0);
            int slotsPerCluster = (int) (clusterBytes / 32);
            int extraCount = (missing + slotsPerCluster - 1) / slotsPerCluster;
            List<Long> extra = allocateClusters(extraCount);
            byte[] zeros = new byte[(int) clusterBytes];
            for (long ec : extra) src.write(offset(ec), zeros, 0, zeros.length);
            markClustersAllocated(extra);

            // S'assurer que la chaîne du dossier est matérialisée dans la FAT si elle était contiguë (NoFatChain).
            boolean nowContiguous = effFlags == 1 && !chain.isEmpty() && extra.get(0) == chain.get(chain.size() - 1) + 1 && isContiguous(extra);
            if (effFlags == 1 && !nowContiguous) {
                for (int i = 0; i < chain.size(); i++) {
                    long nx = i + 1 < chain.size() ? chain.get(i + 1) : extra.get(0);
                    writeFatEntry(chain.get(i), nx);
                }
            } else if (!chain.isEmpty() && effFlags != 1) {
                writeFatEntry(chain.get(chain.size() - 1), extra.get(0));
            }
            if (effFlags != 1 || !nowContiguous) {
                for (int i = 0; i < extra.size(); i++) {
                    long nx = i + 1 < extra.size() ? extra.get(i + 1) : 0xFFFFFFFFL;
                    writeFatEntry(extra.get(i), nx);
                }
            }

            if (!hitEnd) runStart = totalSlots;
            chain.addAll(extra);

            // Mettre à jour DataLength / ValidDataLength / NoFatChain de ce sous-dossier dans son dossier parent.
            if (dir.id != rootCluster) {
                updateSubdirSizeInParent(dir.id, (long) chain.size() * clusterBytes, nowContiguous);
            }
        }

        for (int i = 0; i < needed; i++) {
            int slot = runStart + i;
            int cIdx = (int) (((long) slot * 32) / clusterBytes);
            int inCl = (int) (((long) slot * 32) % clusterBytes);
            src.write(offset(chain.get(cIdx)) + inCl, entrySet, i * 32, 32);
        }
        if (hitEnd) {
            int afterSlot = runStart + needed;
            int maxSlots = (int) ((chain.size() * clusterBytes) / 32);
            if (afterSlot < maxSlots) {
                int cIdx = (int) (((long) afterSlot * 32) / clusterBytes);
                int inCl = (int) (((long) afterSlot * 32) % clusterBytes);
                src.write(offset(chain.get(cIdx)) + inCl, new byte[32], 0, 32);
            }
        }
    }

    private void updateSubdirSizeInParent(long dirCluster, long newSize, boolean contiguous) throws IOException {
        DirMeta meta = dirMetaMap.get(dirCluster);
        if (meta == null) return;
        meta.selfSize = newSize;
        meta.selfFlags = contiguous ? 1 : 0;
        DirMeta parentMeta = meta.parentCluster == rootCluster ? null : dirMetaMap.get(meta.parentCluster);
        boolean parentContig = parentMeta != null && parentMeta.selfFlags == 1;
        long parentSize = parentMeta != null ? parentMeta.selfSize : 0;
        List<Long> parentChain = chainFor(meta.parentCluster, parentContig, parentSize);
        int fileOffset = meta.entryOffsetInParent;
        int cIdx0 = (int) (fileOffset / clusterBytes);
        int inCl0 = (int) (fileOffset % clusterBytes);
        byte[] fEntry = src.readFully(offset(parentChain.get(cIdx0)) + inCl0, 32);
        int secondary = fEntry[1] & 0xFF;
        int setBytesLen = (1 + secondary) * 32;
        byte[] fullSet = new byte[setBytesLen];
        for (int i = 0; i <= secondary; i++) {
            long pos = fileOffset + i * 32L;
            int ci = (int) (pos / clusterBytes);
            int ic = (int) (pos % clusterBytes);
            byte[] part = src.readFully(offset(parentChain.get(ci)) + ic, 32);
            System.arraycopy(part, 0, fullSet, i * 32, 32);
        }
        fullSet[33] = (byte) (contiguous ? 0x03 : 0x01);
        put64le(fullSet, 40, newSize);
        put64le(fullSet, 56, newSize);
        put16le(fullSet, 2, exfatChecksum(fullSet));
        for (int i = 0; i <= secondary; i++) {
            long pos = fileOffset + i * 32L;
            int ci = (int) (pos / clusterBytes);
            int ic = (int) (pos % clusterBytes);
            src.write(offset(parentChain.get(ci)) + ic, fullSet, i * 32, 32);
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

        boolean contiguous = isContiguous(clusters);
        markClustersAllocated(clusters);
        if (!clusters.isEmpty() && !contiguous) {
            for (int i = 0; i < clusters.size(); i++) {
                writeFatEntry(clusters.get(i), i + 1 < clusters.size() ? clusters.get(i + 1) : 0xFFFFFFFFL);
            }
        }

        long firstCluster = clusters.isEmpty() ? 0 : clusters.get(0);
        byte[] set = buildEntrySet(finalName, 0x0020, firstCluster, size, contiguous);
        insertDirEntrySet(dir, set);
        src.flush();
        return new FsEntry(finalName, false, size, firstCluster, size, contiguous ? 1 : 0);
    }

    @Override public synchronized FsEntry createDirectory(FsEntry dir, String rawName) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("La cible n'est pas un dossier.");

        String finalName = uniqueName(dir, rawName);
        List<Long> clusters = allocateClusters(1);
        long newCluster = clusters.get(0);
        byte[] zeros = new byte[(int) clusterBytes];
        src.write(offset(newCluster), zeros, 0, zeros.length);
        markClustersAllocated(clusters);
        writeFatEntry(newCluster, 0xFFFFFFFFL);

        byte[] set = buildEntrySet(finalName, 0x0010, newCluster, clusterBytes, true);
        insertDirEntrySet(dir, set);
        src.flush();
        list(dir); // met à jour dirMetaMap pour ce nouveau sous-dossier
        return new FsEntry(finalName, true, clusterBytes, newCluster, clusterBytes, 1);
    }

    private void clearClustersAllocated(List<Long> clusters) throws IOException {
        if (clusters.isEmpty()) return;
        byte[] bm = loadBitmap();
        int minByte = Integer.MAX_VALUE;
        int maxByte = -1;
        for (long c : clusters) {
            if (!valid(c)) continue;
            long idx = c - 2;
            int bi = (int) (idx >> 3);
            int bit = (int) (idx & 7);
            if (bi < bm.length) {
                bm[bi] &= (byte) ~(1 << bit);
                if (bi < minByte) minByte = bi;
                if (bi > maxByte) maxByte = bi;
            }
        }
        if (maxByte >= minByte) saveBitmapRange(bm, minByte, maxByte);
    }

    private void freeEntryChain(FsEntry entry) throws IOException {
        if (!valid(entry.id)) return;
        boolean contiguous = entry.flags == 1;
        long len = entry.directory ? effectiveSize(entry) : entry.size;
        List<Long> chain = chainFor(entry.id, contiguous, len);
        clearClustersAllocated(chain);
        if (!contiguous) {
            for (long c : chain) {
                writeFatEntry(c, 0L);
            }
        }
    }

    private int[] findEntrySetSpan(byte[] d, String targetName) {
        for (int o = 0; o + 32 <= d.length; o += 32) {
            int t = d[o] & 0xff;
            if (t == 0x00) break;
            if (t != 0x85) continue;
            int secondary = d[o + 1] & 0xff;
            if (secondary < 2 || o + 32 * (secondary + 1) > d.length) continue;
            int s = o + 32;
            if ((d[s] & 0xff) != 0xC0) continue;
            int nameLen = d[s + 3] & 0xff;
            StringBuilder name = new StringBuilder();
            for (int k = 2; k <= secondary && name.length() < nameLen; k++) {
                int e = o + 32 * k;
                if ((d[e] & 0xff) != 0xC1) break;
                int take = Math.min(15, nameLen - name.length());
                name.append(new String(d, e + 2, take * 2, StandardCharsets.UTF_16LE));
            }
            if (name.toString().equals(targetName)) {
                return new int[]{o / 32, (o / 32) + secondary};
            }
            o += 32 * secondary;
        }
        return null;
    }

    private void markEntrySetDeleted(FsEntry dir, byte[] d, int startSlot, int endSlotInclusive) throws IOException {
        int effFlags = effectiveFlags(dir);
        long effSize = effectiveSize(dir);
        List<Long> chain = chainFor(dir.id, effFlags == 1, effSize);
        for (int slot = startSlot; slot <= endSlotInclusive; slot++) {
            int cIdx = (int) (((long) slot * 32) / clusterBytes);
            int inCl = (int) (((long) slot * 32) % clusterBytes);
            if (cIdx >= chain.size()) break;
            byte clearedType = (byte) (d[slot * 32] & 0x7F);
            src.write(offset(chain.get(cIdx)) + inCl, new byte[]{clearedType}, 0, 1);
        }
    }

    @Override public synchronized void deleteEntry(FsEntry dir, FsEntry entry) throws IOException {
        if (!canWrite()) throw new IOException(writeNotice());
        if (!dir.directory) throw new IOException("Le parent n'est pas un dossier.");
        if (entry.directory) {
            for (FsEntry child : list(entry)) {
                deleteEntry(entry, child);
            }
        }
        byte[] d = readDir(dir);
        int[] span = findEntrySetSpan(d, entry.name);
        if (span == null) throw new IOException("Élément introuvable : " + entry.name);
        markEntrySetDeleted(dir, d, span[0], span[1]);
        freeEntryChain(entry);
        dirMetaMap.remove(entry.id);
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
        byte[] d = readDir(dir);
        int[] span = findEntrySetSpan(d, entry.name);
        if (span == null) throw new IOException("Élément introuvable : " + entry.name);
        markEntrySetDeleted(dir, d, span[0], span[1]);
        long sizeForEntry = entry.directory ? effectiveSize(entry) : entry.size;
        boolean contig = entry.flags == 1;
        byte[] newSet = buildEntrySet(clean, entry.directory ? 0x0010 : 0x0020, entry.id, sizeForEntry, contig);
        insertDirEntrySet(dir, newSet);
        src.flush();
        list(dir);
        return new FsEntry(clean, entry.directory, sizeForEntry, entry.id, sizeForEntry, contig ? 1 : 0);
    }
}
