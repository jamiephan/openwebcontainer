package owc.rt;

import java.io.IOException;
import java.util.ArrayList;
import java.util.List;
import org.teavm.runtime.fs.VirtualFile;
import org.teavm.runtime.fs.VirtualFileAccessor;
import org.teavm.runtime.fs.VirtualFileSystem;

/** The container's file system, under java.io.File, java.nio.file.Files and the file streams. */
public final class HostFileSystem implements VirtualFileSystem {
    @Override
    public String getUserDir() {
        return Host.property("user.dir");
    }

    @Override
    public VirtualFile getFile(String path) {
        return new HostFile(path.isEmpty() ? "." : path);
    }

    @Override
    public boolean isWindows() {
        return false;
    }

    @Override
    public String canonicalize(String path) {
        String real = Host.realpath(path);
        if (real != null) {
            return real;
        }
        // Does not exist (yet): resolve what can be resolved without looking.
        List<String> parts = new ArrayList<>();
        for (String part : (path.startsWith("/") ? path : getUserDir() + "/" + path).split("/")) {
            if (part.equals("..")) {
                if (!parts.isEmpty()) {
                    parts.remove(parts.size() - 1);
                }
            } else if (!part.isEmpty() && !part.equals(".")) {
                parts.add(part);
            }
        }
        return "/" + String.join("/", parts);
    }

    @Override
    public String[] getRoots() {
        return new String[] { "/" };
    }

    private static final class HostFile implements VirtualFile {
        private final String path;

        HostFile(String path) {
            this.path = path;
        }

        private int kind() {
            return Host.stat(Host.js(path));
        }

        private String child(String name) {
            return path.endsWith("/") ? path + name : path + "/" + name;
        }

        @Override
        public String getName() {
            return path.substring(path.lastIndexOf('/') + 1);
        }

        @Override
        public boolean isDirectory() {
            return kind() == 2;
        }

        @Override
        public boolean isFile() {
            return kind() == 1;
        }

        @Override
        public boolean exists() {
            return kind() != 0;
        }

        @Override
        public String[] listFiles() {
            return Host.list(path);
        }

        @Override
        public VirtualFileAccessor createAccessor(boolean readable, boolean writable, boolean append) {
            int fd = Host.open(Host.js(path), readable, writable, append);
            return fd < 0 ? null : new Accessor(fd, append ? Host.size(fd) : 0);
        }

        @Override
        public boolean createFile(String fileName) throws IOException {
            int created = Host.createFile(Host.js(child(fileName)));
            if (created < 0) {
                throw Host.ioException();
            }
            return created > 0;
        }

        @Override
        public boolean createDirectory(String fileName) {
            return Host.mkdir(Host.js(child(fileName)));
        }

        @Override
        public boolean delete() {
            return Host.remove(Host.js(path));
        }

        @Override
        public boolean adopt(VirtualFile file, String fileName) {
            return Host.rename(Host.js(((HostFile) file).path), Host.js(child(fileName)));
        }

        @Override
        public boolean canRead() {
            return Host.access(Host.js(path), 4);
        }

        @Override
        public boolean canWrite() {
            return Host.access(Host.js(path), 2);
        }

        @Override
        public long lastModified() {
            return kind() == 0 ? 0 : (long) Host.statTime();
        }

        @Override
        public boolean setLastModified(long lastModified) {
            return Host.setTime(Host.js(path), lastModified);
        }

        @Override
        public boolean setReadOnly(boolean readOnly) {
            return Host.setReadOnly(Host.js(path), readOnly);
        }

        @Override
        public int length() {
            return kind() == 0 ? 0 : (int) Host.statSize();
        }
    }

    private static final class Accessor implements VirtualFileAccessor {
        private final int fd;
        private int position;

        Accessor(int fd, int position) {
            this.fd = fd;
            this.position = position;
        }

        @Override
        public int read(byte[] buffer, int offset, int limit) throws IOException {
            byte[] data = Host.bytes(Host.read(fd, position, limit));
            if (data == null) {
                throw Host.ioException();
            }
            System.arraycopy(data, 0, buffer, offset, data.length);
            position += data.length;
            return data.length;
        }

        @Override
        public void write(byte[] buffer, int offset, int limit) throws IOException {
            if (Host.write(fd, position, Host.js(buffer, offset, limit)) < 0) {
                throw Host.ioException();
            }
            position += limit;
        }

        @Override
        public int tell() {
            return position;
        }

        @Override
        public void seek(int target) {
            position = target;
        }

        @Override
        public void skip(int amount) {
            position += amount;
        }

        @Override
        public int size() {
            return Host.size(fd);
        }

        @Override
        public void resize(int size) throws IOException {
            if (!Host.resize(fd, size)) {
                throw Host.ioException();
            }
        }

        @Override
        public void close() {
            Host.close(fd);
        }

        @Override
        public void flush() {
        }
    }
}
