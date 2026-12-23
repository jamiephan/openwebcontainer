package org.teavm.runtime.fs;

import owc.rt.HostFileSystem;

/** Replaces TeaVM's provider, whose files live in memory. */
public final class VirtualFileSystemProvider {
    private static VirtualFileSystem instance;

    private VirtualFileSystemProvider() {
    }

    public static VirtualFileSystem getInstance() {
        if (instance == null) {
            instance = new HostFileSystem();
        }
        return instance;
    }

    public static void setInstance(VirtualFileSystem instance) {
        VirtualFileSystemProvider.instance = instance;
    }
}
