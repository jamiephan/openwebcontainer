package owc.rt;

import java.io.IOException;
import org.teavm.interop.Import;
import org.teavm.jso.JSObject;
import org.teavm.jso.core.JSString;
import org.teavm.jso.typedarrays.Int8Array;

/**
 * The container, as seen by the class library: functions of the `owc` import module, implemented in
 * src/runtime.js. Those that can fail return -1, false or null and leave a message in error().
 */
public final class Host {
    private Host() {
    }

    @Import(module = "owc", name = "print")
    static native void print(int fd, JSObject text);

    @Import(module = "owc", name = "writeStdio")
    static native void writeStdio(int fd, JSObject bytes);

    @Import(module = "owc", name = "flush")
    public static native void flush();

    @Import(module = "owc", name = "readStdin")
    static native JSObject readStdin(int length);

    @Import(module = "owc", name = "stdinAvailable")
    static native int stdinAvailable();

    @Import(module = "owc", name = "park")
    static native void park(int event, int kind, int handle, int timeout);

    @Import(module = "owc", name = "woken")
    static native boolean woken(int event);

    @Import(module = "owc", name = "property")
    private static native JSObject property0(JSObject name);

    @Import(module = "owc", name = "environment")
    private static native JSObject environment0();

    @Import(module = "owc", name = "userThreads")
    public static native void userThreads(int change);

    @Import(module = "owc", name = "failed")
    static native void failed();

    @Import(module = "owc", name = "error")
    private static native JSObject error0();

    @Import(module = "owc", name = "stat")
    static native int stat(JSObject path);

    @Import(module = "owc", name = "statSize")
    static native double statSize();

    @Import(module = "owc", name = "statTime")
    static native double statTime();

    @Import(module = "owc", name = "list")
    private static native JSObject list0(JSObject path);

    @Import(module = "owc", name = "access")
    static native boolean access(JSObject path, int mode);

    @Import(module = "owc", name = "realpath")
    private static native JSObject realpath0(JSObject path);

    @Import(module = "owc", name = "createFile")
    static native int createFile(JSObject path);

    @Import(module = "owc", name = "mkdir")
    static native boolean mkdir(JSObject path);

    @Import(module = "owc", name = "remove")
    static native boolean remove(JSObject path);

    @Import(module = "owc", name = "rename")
    static native boolean rename(JSObject from, JSObject to);

    @Import(module = "owc", name = "setTime")
    static native boolean setTime(JSObject path, double millis);

    @Import(module = "owc", name = "setReadOnly")
    static native boolean setReadOnly(JSObject path, boolean readOnly);

    @Import(module = "owc", name = "open")
    static native int open(JSObject path, boolean readable, boolean writable, boolean append);

    @Import(module = "owc", name = "read")
    static native JSObject read(int fd, int position, int length);

    @Import(module = "owc", name = "write")
    static native int write(int fd, int position, JSObject bytes);

    @Import(module = "owc", name = "size")
    static native int size(int fd);

    @Import(module = "owc", name = "resize")
    static native boolean resize(int fd, int size);

    @Import(module = "owc", name = "close")
    static native void close(int fd);

    @Import(module = "owc", name = "listen")
    public static native int listen(int port);

    @Import(module = "owc", name = "accept")
    public static native int accept(int port);

    @Import(module = "owc", name = "acceptedPort")
    public static native int acceptedPort();

    @Import(module = "owc", name = "unlisten")
    public static native void unlisten(int port);

    @Import(module = "owc", name = "connect")
    public static native int connect(int port);

    @Import(module = "owc", name = "receive")
    private static native JSObject receive0(int socket, int length);

    @Import(module = "owc", name = "send")
    private static native boolean send0(int socket, JSObject bytes);

    @Import(module = "owc", name = "shutdown")
    public static native void shutdown(int socket);

    @Import(module = "owc", name = "closeSocket")
    public static native void closeSocket(int socket);

    @Import(module = "owc", name = "fetch")
    private static native int fetch0(JSObject url, JSObject method, JSObject headers, JSObject body);

    @Import(module = "owc", name = "spawn")
    private static native int spawn0(JSObject command, JSObject directory, JSObject environment, JSObject input, int inherit);

    @Import(module = "owc", name = "resultText")
    private static native JSObject resultText0();

    @Import(module = "owc", name = "resultBytes")
    private static native JSObject resultBytes0(int index);

    @Import(module = "owc", name = "digest")
    private static native JSObject digest0(JSObject algorithm, JSObject bytes);

    @Import(module = "owc", name = "httpDate")
    private static native JSObject httpDate0();

    @Import(module = "owc", name = "resource")
    private static native JSObject resource0(JSObject name);

    /** Contents of a file on the class path, or null. */
    public static byte[] resource(String name) {
        return bytes(resource0(js(name)));
    }

    static JSObject js(String s) {
        return s == null ? null : JSString.valueOf(s);
    }

    static JSObject js(byte[] b, int offset, int length) {
        byte[] exact = b;
        if (offset != 0 || length != b.length) {
            exact = new byte[length];
            System.arraycopy(b, offset, exact, 0, length);
        }
        return Int8Array.copyFromJavaArray(exact);
    }

    static String string(JSObject s) {
        return s == null ? null : ((JSString) s).stringValue();
    }

    static byte[] bytes(JSObject b) {
        return b == null ? null : ((Int8Array) b).copyToJavaArray();
    }

    /** Message of the last operation that failed. */
    public static String error() {
        return string(error0());
    }

    public static IOException ioException() {
        return new IOException(error());
    }

    /** A system property set by the launcher (-D, user.dir, ...), or null. */
    public static String property(String name) {
        return string(property0(js(name)));
    }

    /** NAME=value strings. */
    public static String[] environment() {
        return split(string(environment0()));
    }

    static String[] list(String path) {
        return split(string(list0(js(path))));
    }

    static String realpath(String path) {
        return string(realpath0(js(path)));
    }

    /** Received bytes: empty at end of stream, null when there are none yet. */
    public static byte[] receive(int socket, int length) {
        return bytes(receive0(socket, length));
    }

    public static boolean send(int socket, byte[] b, int offset, int length) {
        return send0(socket, js(b, offset, length));
    }

    /** HTTP request to the outside world. Returns the status or -1; see resultHeaders() and resultBytes(0). */
    public static int fetch(String url, String method, String headers, byte[] body) {
        return fetch0(js(url), js(method), js(headers), body == null ? null : js(body, 0, body.length));
    }

    /** Run a process to its end. Returns the exit code, or -1 if it did not start; output in resultBytes(0) and (1). */
    public static int spawn(String[] command, String directory, String[] environment, byte[] input, int inherit) {
        return spawn0(js(join(command)), js(directory), js(join(environment)), js(input, 0, input.length), inherit);
    }

    /** Names and values of the response headers, in turn. */
    public static String[] resultHeaders() {
        return split(string(resultText0()));
    }

    public static byte[] resultBytes(int index) {
        return bytes(resultBytes0(index));
    }

    /** Digest of the bytes, or null if the algorithm is unknown. */
    public static byte[] digest(String algorithm, byte[] b) {
        return bytes(digest0(js(algorithm), js(b, 0, b.length)));
    }

    public static String httpDate() {
        return string(httpDate0());
    }

    private static String join(String[] parts) {
        StringBuilder sb = new StringBuilder();
        for (String part : parts) {
            sb.append(part).append('\0');
        }
        return sb.toString();
    }

    /** The parts of a string in which every part ends with NUL. */
    private static String[] split(String s) {
        if (s == null) {
            return null;
        }
        int count = 0;
        for (int i = 0; i < s.length(); i++) {
            if (s.charAt(i) == '\0') {
                count++;
            }
        }
        String[] result = new String[count];
        int start = 0;
        for (int i = 0; i < count; i++) {
            int end = s.indexOf('\0', start);
            result[i] = s.substring(start, end);
            start = end + 1;
        }
        return result;
    }
}
