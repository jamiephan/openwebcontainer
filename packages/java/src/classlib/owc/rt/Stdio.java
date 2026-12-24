package owc.rt;

import java.io.IOException;
import java.io.InputStream;

/** Standard streams. Output is buffered by the launcher, which flushes before the program waits or ends. */
public final class Stdio {
    private Stdio() {
    }

    public static void print(int fd, String text) {
        Host.print(fd, Host.js(text));
    }

    public static void write(int fd, byte[] b, int offset, int length) {
        Host.writeStdio(fd, Host.js(b, offset, length));
    }

    /** System.in: reading suspends the current thread, not the program. */
    public static final class Input extends InputStream {
        @Override
        public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
        }

        @Override
        public int read(byte[] b, int offset, int length) throws IOException {
            if (length == 0) {
                return 0;
            }
            if (Host.stdinAvailable() == 0) {
                Park.await(Park.STDIN, 0, 0);
            }
            byte[] data = Host.bytes(Host.readStdin(length));
            if (data.length == 0) {
                return -1;
            }
            System.arraycopy(data, 0, b, offset, data.length);
            return data.length;
        }

        @Override
        public int available() {
            return Math.max(0, Host.stdinAvailable());
        }
    }
}
