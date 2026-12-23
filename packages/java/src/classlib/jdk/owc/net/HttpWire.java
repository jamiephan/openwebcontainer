package owc.net;

import java.io.ByteArrayOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;

/** The parts of HTTP/1.1 that its client and server share. */
public final class HttpWire {
    private HttpWire() {
    }

    /** A line of a message head without its CRLF, or null at end of stream. */
    public static String readLine(InputStream in) throws IOException {
        ByteArrayOutputStream line = new ByteArrayOutputStream();
        int c = in.read();
        if (c < 0) {
            return null;
        }
        while (c >= 0 && c != '\n') {
            line.write(c);
            c = in.read();
        }
        byte[] b = line.toByteArray();
        int length = b.length > 0 && b[b.length - 1] == '\r' ? b.length - 1 : b.length;
        return new String(b, 0, length, StandardCharsets.UTF_8);
    }

    /** A body of a known length. */
    public static final class FixedInput extends InputStream {
        private final InputStream in;
        private long left;

        public FixedInput(InputStream in, long length) {
            this.in = in;
            this.left = length;
        }

        @Override
        public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
        }

        @Override
        public int read(byte[] b, int offset, int length) throws IOException {
            if (left <= 0) {
                return -1;
            }
            int n = in.read(b, offset, (int) Math.min(length, left));
            if (n < 0) {
                throw new EOFException("connection closed in the middle of a body");
            }
            left -= n;
            return n;
        }
    }

    /** A body in chunks. */
    public static final class ChunkedInput extends InputStream {
        private final InputStream in;
        private FixedInput chunk;
        private boolean ended;

        public ChunkedInput(InputStream in) {
            this.in = in;
        }

        @Override
        public int read() throws IOException {
            byte[] one = new byte[1];
            return read(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
        }

        @Override
        public int read(byte[] b, int offset, int length) throws IOException {
            while (!ended) {
                if (chunk == null) {
                    String size = readLine(in);
                    if (size == null) {
                        throw new EOFException("connection closed in the middle of a body");
                    }
                    int extension = size.indexOf(';');
                    long n = Long.parseLong((extension < 0 ? size : size.substring(0, extension)).trim(), 16);
                    if (n == 0) {
                        String trailer = readLine(in);
                        while (trailer != null && !trailer.isEmpty()) {
                            trailer = readLine(in);
                        }
                        ended = true;
                        return -1;
                    }
                    chunk = new FixedInput(in, n);
                }
                int n = chunk.read(b, offset, length);
                if (n >= 0) {
                    return n;
                }
                readLine(in);
                chunk = null;
            }
            return -1;
        }
    }

    /** Writes a body in chunks; closing it ends the body and leaves the connection open. */
    public static final class ChunkedOutput extends OutputStream {
        private final OutputStream out;
        private boolean closed;

        public ChunkedOutput(OutputStream out) {
            this.out = out;
        }

        @Override
        public void write(int b) throws IOException {
            write(new byte[] { (byte) b }, 0, 1);
        }

        @Override
        public void write(byte[] b, int offset, int length) throws IOException {
            if (closed) {
                throw new IOException("stream closed");
            }
            if (length > 0) {
                out.write((Integer.toHexString(length) + "\r\n").getBytes(StandardCharsets.UTF_8));
                out.write(b, offset, length);
                out.write(new byte[] { '\r', '\n' });
            }
        }

        @Override
        public void flush() throws IOException {
            out.flush();
        }

        @Override
        public void close() throws IOException {
            if (!closed) {
                closed = true;
                out.write("0\r\n\r\n".getBytes(StandardCharsets.UTF_8));
                out.flush();
            }
        }
    }
}
