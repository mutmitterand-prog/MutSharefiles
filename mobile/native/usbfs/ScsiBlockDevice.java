package com.transfert.app.usbfs;

import java.io.IOException;

/** Support de stockage USB « Bulk-Only » (clés, disques durs) lu et écrit par commandes SCSI. */
public final class ScsiBlockDevice implements BlockDevice {
    private static final int CHUNK = 16384;
    private static final int MAX_TRANSFER_BYTES = 120 * 1024;
    private static final int INIT_TIMEOUT_MS = 5000;
    private static final int IO_TIMEOUT_MS = 15000;
    private static final long READY_WAIT_MS = 40000;

    /** Reçoit l'étape en cours (affichée à l'écran pendant le démarrage du disque). */
    public interface StatusListener { void onStatus(String text); }

    private final BulkTransport t;
    private final StatusListener listener;
    private volatile int timeoutMs = INIT_TIMEOUT_MS;
    private int lun = 0;
    private int blockSize;
    private long blockCount;
    private volatile boolean readOnly = false;
    private int tag = 0x1000;

    public ScsiBlockDevice(BulkTransport transport) throws IOException { this(transport, null); }

    public ScsiBlockDevice(BulkTransport transport, StatusListener listener) throws IOException {
        this.t = transport;
        this.listener = listener;
        init();
    }

    private void status(String text) { if (listener != null) listener.onStatus(text); }

    private static String describeSense(int[] s) {
        String[] keys = {"aucune erreur", "erreur récupérée", "pas prêt", "erreur du support", "erreur matérielle", "commande refusée", "changement d'état", "protégé"};
        String key = s[0] < keys.length ? keys[s[0]] : "clé " + s[0];
        return key + String.format(" (SCSI %02X/%02X/%02X)", s[0], s[1], s[2]);
    }

    @Override public int blockSize() { return blockSize; }
    @Override public long blockCount() { return blockCount; }
    @Override public boolean isReadOnly() { return readOnly; }

    private static final class ScsiFailure extends IOException {
        ScsiFailure(String m) { super(m); }
    }

    private void init() throws IOException {
        status("Initialisation du support USB…");
        int maxLun = Math.max(0, Math.min(7, t.getMaxLun()));
        IOException lastError = null;
        for (int candidateLun = 0; candidateLun <= maxLun; candidateLun++) {
            this.lun = candidateLun;
            try {
                initLun(maxLun);
                return;
            } catch (IOException e) {
                lastError = e;
            }
        }
        throw lastError != null ? lastError : new IOException("Aucun volume détecté sur ce support USB.");
    }

    private void initLun(int maxLun) throws IOException {
        timeoutMs = INIT_TIMEOUT_MS;
        // INQUIRY réveille les ponts USB-NVMe/SATA (ex : RTL9201/RTL9210) avant TEST UNIT READY.
        for (int i = 0; i < 3; i++) {
            if (!t.isConnected()) {
                throw new IOException("Le support USB s'est déconnecté (manque d'alimentation OTG ou câble instable). Un SSD NVMe/disque dur exige souvent un boîtier ou hub USB alimenté.");
            }
            try {
                byte[] inq = new byte[36];
                command(new byte[]{0x12, 0, 0, 0, 36, 0}, inq, 0, 36, true);
                break;
            } catch (ScsiFailure ignored) {
                try { requestSense(); } catch (IOException ignored2) { /* non bloquant */ }
                break;
            } catch (IOException ignored) {
                sleep(300);
            }
        }

        long deadline = System.currentTimeMillis() + READY_WAIT_MS;
        String diag = "aucune réponse du support";
        boolean ready = false;
        boolean startSent = false;
        while (!ready && System.currentTimeMillis() < deadline) {
            if (!t.isConnected()) {
                throw new IOException("Le support USB s'est déconnecté (manque d'alimentation OTG ou câble instable). Un SSD NVMe/disque dur exige souvent un boîtier ou hub USB alimenté.");
            }
            try {
                command(new byte[6], null, 0, 0, false);
                ready = true;
            } catch (ScsiFailure e) {
                diag = "support pas prêt";
                int[] sense = null;
                try {
                    sense = requestSense();
                    diag = describeSense(sense);
                } catch (IOException ignored) {
                    diag += " (détail indisponible)";
                }
                if (maxLun > 0 && sense != null && sense[0] == 0x02 && sense[1] == 0x3A) {
                    throw new IOException("Lecteur vide (LUN " + lun + ")");
                }
                if (sense != null && sense[0] == 0x06) {
                    // UNIT ATTENTION (changement d'état normal au branchement) : réessayer rapidement.
                    sleep(150);
                    continue;
                }
                if (!startSent && sense != null && sense[0] == 0x02 && sense[1] == 0x04 && (sense[2] == 0x02 || sense[2] == 0x00)) {
                    // Disque dur en veille : envoyer START STOP UNIT (Start = 1) pour lancer la rotation.
                    startSent = true;
                    status("Démarrage du moteur du disque dur…");
                    try {
                        command(new byte[]{0x1B, 0, 0, 0, 0x01, 0}, null, 0, 0, false);
                    } catch (IOException ignored) { /* sera revérifié par TEST UNIT READY */ }
                    sleep(800);
                    continue;
                }
                status("Démarrage du disque… " + diag);
                sleep(800);
            } catch (IOException e) {
                diag = e.getMessage();
                status("Le support ne répond pas encore… " + diag);
                sleep(500);
            }
        }
        if (!ready) {
            throw new IOException("le support ne répond pas (" + diag + "). Un disque dur ou SSD a souvent besoin de sa propre alimentation (boîtier alimenté ou hub USB alimenté) ; vérifiez aussi le câble puis rebranchez");
        }
        status("Lecture de la capacité du support…");
        timeoutMs = IO_TIMEOUT_MS;

        byte[] cap = new byte[8];
        runWithRetry(new byte[]{0x25, 0, 0, 0, 0, 0, 0, 0, 0, 0}, cap, 0, 8, true);
        long last10 = Le.be32(cap, 0);
        blockSize = (int) Le.be32(cap, 4);
        if (last10 == 0xFFFFFFFFL) {
            byte[] cap16 = new byte[32];
            byte[] cdb = new byte[16];
            cdb[0] = (byte) 0x9E;
            cdb[1] = 0x10;
            cdb[13] = 32;
            runWithRetry(cdb, cap16, 0, 32, true);
            blockCount = Le.be64(cap16, 0) + 1;
            blockSize = (int) Le.be32(cap16, 8);
        } else {
            blockCount = last10 + 1;
        }
        if (blockCount <= 0 || blockSize < 512 || blockSize > 65536 || (blockSize & (blockSize - 1)) != 0) {
            throw new IOException("Capacité ou taille de bloc USB inattendue : " + blockSize);
        }

        // Vérification facultative de la protection en écriture (MODE SENSE 6).
        try {
            byte[] mode = new byte[4];
            command(new byte[]{0x1A, 0, 0x3F, 0, 4, 0}, mode, 0, 4, true);
            readOnly = (mode[2] & 0x80) != 0;
        } catch (IOException ignored) {
            readOnly = false;
        }
    }

    private synchronized void runWithRetry(byte[] cdb, byte[] data, int off, int len, boolean in) throws IOException {
        IOException failure = null;
        for (int attempt = 0; attempt < 5; attempt++) {
            try {
                command(cdb, data, off, len, in);
                return;
            } catch (ScsiFailure e) {
                failure = e;
                try {
                    int[] s = requestSense();
                    if (s[0] == 0x07) {
                        readOnly = true;
                        throw new IOException("Le support USB est protégé en écriture.");
                    }
                } catch (IOException senseErr) {
                    if (readOnly) throw senseErr;
                }
            } catch (IOException e) {
                failure = e;
            }
            sleep(200);
        }
        throw failure;
    }

    private static void sleep(long ms) {
        try { Thread.sleep(ms); } catch (InterruptedException e) { Thread.currentThread().interrupt(); }
    }

    private int[] requestSense() throws IOException {
        byte[] s = new byte[18];
        command(new byte[]{0x03, 0, 0, 0, 18, 0}, s, 0, 18, true);
        return new int[]{s[2] & 0x0f, s[12] & 0xff, s[13] & 0xff};
    }

    private static void put32le(byte[] b, int o, long v) {
        b[o] = (byte) v; b[o + 1] = (byte) (v >> 8); b[o + 2] = (byte) (v >> 16); b[o + 3] = (byte) (v >> 24);
    }

    private void recover() {
        t.resetRecovery();
        t.clearHalt(true);
        t.clearHalt(false);
    }

    private static boolean looksLikeCsw(byte[] b, int off, int len, int tag) {
        return len >= 4 && b[off] == 'U' && b[off + 1] == 'S' && b[off + 2] == 'B' && b[off + 3] == 'S'
                && (len < 8 || Le.u32(b, off + 4) == (tag & 0xFFFFFFFFL));
    }

    private synchronized void command(byte[] cdb, byte[] data, int off, int len, boolean in) throws IOException {
        byte[] cbw = new byte[31];
        int myTag = ++tag;
        put32le(cbw, 0, 0x43425355L);
        put32le(cbw, 4, myTag);
        put32le(cbw, 8, len);
        cbw[12] = (byte) (in ? 0x80 : 0x00);
        cbw[13] = (byte) lun;
        cbw[14] = (byte) cdb.length;
        System.arraycopy(cdb, 0, cbw, 15, cdb.length);
        if (t.bulkOut(cbw, 0, cbw.length, timeoutMs) != cbw.length) {
            recover();
            throw new IOException("Envoi de la commande USB impossible");
        }
        int transferred = 0;
        byte[] earlyCsw = null;
        if (len > 0) {
            boolean stalled = false;
            int packet = Math.max(64, t.maxPacket(in));
            while (transferred < len) {
                int chunk = Math.min(CHUNK, len - transferred);
                int r = in ? t.bulkIn(data, off + transferred, chunk, timeoutMs) : t.bulkOut(data, off + transferred, chunk, timeoutMs);
                if (r < 0) { stalled = true; break; }
                if (r == 0) break;
                // Certains ponts USB envoient directement le CSW (13 o) sans phase de données en cas d'erreur SCSI.
                if (in && transferred == 0 && r <= 13 && looksLikeCsw(data, off, r, myTag)) {
                    earlyCsw = new byte[13];
                    System.arraycopy(data, off, earlyCsw, 0, r);
                    if (r < 13) {
                        int rem = t.bulkIn(earlyCsw, r, 13 - r, timeoutMs);
                        if (rem != 13 - r) earlyCsw = null;
                    }
                    break;
                }
                transferred += r;
                if (in && r < chunk && r % packet != 0) break;
            }
            if (stalled) t.clearHalt(in);
        }
        byte[] csw;
        if (earlyCsw != null) {
            csw = earlyCsw;
        } else {
            csw = new byte[13];
            int r = t.bulkIn(csw, 0, 13, timeoutMs);
            if (r != 13) {
                t.clearHalt(true);
                r = t.bulkIn(csw, 0, 13, timeoutMs);
            }
            if (r != 13) { recover(); throw new IOException("Réponse USB invalide"); }
        }
        if (Le.u32(csw, 0) != 0x53425355L) { recover(); throw new IOException("Réponse USB invalide"); }
        if (Le.u32(csw, 4) != (myTag & 0xFFFFFFFFL)) { recover(); throw new IOException("Désynchronisation USB"); }
        int status = csw[12] & 0xff;
        if (status == 2) { recover(); throw new IOException("Erreur de protocole USB"); }
        if (status != 0) throw new ScsiFailure("Commande SCSI refusée par le support");
        long residue = Le.u32(csw, 8);
        long expected = Math.max(0L, (long) len - residue);
        if (len > 0 && transferred < expected && in) throw new IOException("Données USB incomplètes (" + transferred + "/" + expected + ")");
    }

    @Override public synchronized void readBlocks(long lba, int count, byte[] dst, int off) throws IOException {
        if (lba < 0 || count <= 0 || lba + count > blockCount) throw new IOException("Lecture hors du support");
        int maxPerCmd = Math.min(240, Math.max(1, MAX_TRANSFER_BYTES / blockSize));
        int done = 0;
        while (done < count) {
            int n = Math.min(count - done, maxPerCmd);
            long cur = lba + done;
            byte[] cdb = buildRwCdb(false, cur, n);
            try {
                runWithRetry(cdb, dst, off + done * blockSize, n * blockSize, true);
            } catch (IOException e) {
                throw new IOException("Erreur de lecture du support (secteur " + cur + ") : " + e.getMessage(), e);
            }
            done += n;
        }
    }

    @Override public synchronized void writeBlocks(long lba, int count, byte[] src, int off) throws IOException {
        if (readOnly) throw new IOException("Le support USB est protégé en écriture.");
        if (lba < 0 || count <= 0 || lba + count > blockCount) throw new IOException("Écriture hors du support");
        int maxPerCmd = Math.min(240, Math.max(1, MAX_TRANSFER_BYTES / blockSize));
        int done = 0;
        while (done < count) {
            int n = Math.min(count - done, maxPerCmd);
            long cur = lba + done;
            byte[] cdb = buildRwCdb(true, cur, n);
            try {
                runWithRetry(cdb, src, off + done * blockSize, n * blockSize, false);
            } catch (IOException e) {
                throw new IOException("Erreur d'écriture sur le support (secteur " + cur + ") : " + e.getMessage(), e);
            }
            done += n;
        }
    }

    @Override public synchronized void sync() throws IOException {
        if (readOnly) return;
        try {
            command(new byte[]{0x35, 0, 0, 0, 0, 0, 0, 0, 0, 0}, null, 0, 0, false);
        } catch (ScsiFailure ignored) {
            try { requestSense(); } catch (IOException ignored2) { /* certaines clés USB ne gèrent pas SYNCHRONIZE CACHE */ }
        }
    }

    private static byte[] buildRwCdb(boolean write, long lba, int count) {
        if (lba + count <= 0xFFFFFFFFL && count <= 65535) {
            return new byte[]{
                (byte) (write ? 0x2A : 0x28), 0,
                (byte) (lba >> 24), (byte) (lba >> 16), (byte) (lba >> 8), (byte) lba,
                0, (byte) (count >> 8), (byte) count, 0
            };
        }
        byte[] cdb = new byte[16];
        cdb[0] = (byte) (write ? 0x8A : 0x88);
        for (int i = 0; i < 8; i++) cdb[2 + i] = (byte) (lba >> (56 - 8 * i));
        cdb[10] = (byte) (count >> 24); cdb[11] = (byte) (count >> 16); cdb[12] = (byte) (count >> 8); cdb[13] = (byte) count;
        return cdb;
    }
}
