package com.transfert.app.usbfs;

import java.io.IOException;

/** Périphérique de stockage en blocs (disque ou clé USB), lecture et écriture. */
public interface BlockDevice {
    int blockSize();
    long blockCount();
    void readBlocks(long lba, int count, byte[] dst, int off) throws IOException;
    default boolean isReadOnly() { return false; }
    default void writeBlocks(long lba, int count, byte[] src, int off) throws IOException {
        throw new IOException("Écriture non prise en charge sur ce périphérique.");
    }
    default void sync() throws IOException {}
}
