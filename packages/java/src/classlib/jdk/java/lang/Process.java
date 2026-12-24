package java.lang;

import java.io.BufferedReader;
import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.util.concurrent.TimeUnit;
import owc.rt.Host;

/**
 * A child process. It runs when its result is needed (output, exit code or waitFor), or else as soon
 * as the program waits or ends: to its end, with what was written to it so far as its stdin.
 */
public class Process {
    private final String[] command;
    private final String directory;
    private final String[] environment;
    private final int inherit;
    private final boolean merge;
    private final ByteArrayOutputStream input = new ByteArrayOutputStream();
    private byte[] output;
    private byte[] errors;
    private int exitCode;

    Process(String[] command, String directory, String[] environment, int inherit, boolean merge) {
        this.command = command;
        this.directory = directory;
        this.environment = environment;
        this.inherit = inherit;
        this.merge = merge;
    }

    void run() {
        if (output != null) {
            return;
        }
        exitCode = Host.spawn(command, directory, environment, input.toByteArray(), inherit);
        output = exitCode < 0 ? new byte[0] : Host.resultBytes(0);
        errors = exitCode < 0 ? new byte[0] : Host.resultBytes(1);
        if (merge && errors.length > 0) {
            byte[] both = new byte[output.length + errors.length];
            System.arraycopy(output, 0, both, 0, output.length);
            System.arraycopy(errors, 0, both, output.length, errors.length);
            output = both;
            errors = new byte[0];
        }
    }

    /** Runs the process when it is first read. */
    private InputStream lazy(boolean error) {
        return new InputStream() {
            private InputStream in;

            private InputStream in() {
                if (in == null) {
                    run();
                    in = new ByteArrayInputStream(error ? errors : output);
                }
                return in;
            }

            @Override
            public int read() throws IOException {
                return in().read();
            }

            @Override
            public int read(byte[] b, int offset, int length) throws IOException {
                return in().read(b, offset, length);
            }

            @Override
            public int available() throws IOException {
                return in().available();
            }
        };
    }

    public OutputStream getOutputStream() {
        return input;
    }

    public InputStream getInputStream() {
        return lazy(false);
    }

    public InputStream getErrorStream() {
        return lazy(true);
    }

    public BufferedReader inputReader() {
        return new BufferedReader(new InputStreamReader(getInputStream()));
    }

    public BufferedReader errorReader() {
        return new BufferedReader(new InputStreamReader(getErrorStream()));
    }

    public int waitFor() throws InterruptedException {
        run();
        return exitCode;
    }

    public boolean waitFor(long timeout, TimeUnit unit) throws InterruptedException {
        run();
        return true;
    }

    public int exitValue() {
        run();
        return exitCode;
    }

    public boolean isAlive() {
        return output == null;
    }

    public void destroy() {
    }

    public Process destroyForcibly() {
        return this;
    }
}
