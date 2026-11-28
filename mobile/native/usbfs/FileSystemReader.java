package com.transfert.app.usbfs;

import java.io.IOException;
import java.io.InputStream;
import java.util.List;

/** Accès direct à un système de fichiers (FAT16/FAT32, exFAT, NTFS). */
public interface FileSystemReader {
    interface WriteProgress {
        void onProgress(long writtenBytes);
    }

    String type();
    String label();
    FsEntry root();
    List<FsEntry> list(FsEntry dir) throws IOException;
    FsFile open(FsEntry file) throws IOException;

    default boolean canWrite() { return false; }
    default String writeNotice() { return "Ce système de fichiers est en lecture seule."; }
    default long freeSpace() throws IOException { return -1; }

    default FsEntry writeFile(FsEntry dir, String name, InputStream in, long size, WriteProgress progress) throws IOException {
        throw new IOException(writeNotice());
    }

    default FsEntry createDirectory(FsEntry dir, String name) throws IOException {
        throw new IOException(writeNotice());
    }

    default void deleteEntry(FsEntry dir, FsEntry entry) throws IOException {
        throw new IOException(writeNotice());
    }

    default FsEntry renameEntry(FsEntry dir, FsEntry entry, String newName) throws IOException {
        throw new IOException(writeNotice());
    }
}
