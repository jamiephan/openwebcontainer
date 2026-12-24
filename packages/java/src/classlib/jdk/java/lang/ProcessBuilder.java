package java.lang;

import java.io.File;
import java.io.IOException;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;

public final class ProcessBuilder {
    public enum Redirect {
        PIPE, INHERIT
    }

    private List<String> command;
    private File directory;
    private Map<String, String> environment;
    private boolean merge;
    /** Bit per stream: 1 stdin, 2 stdout, 4 stderr. */
    private int inherit;

    public ProcessBuilder(String... command) {
        command(command);
    }

    public ProcessBuilder(List<String> command) {
        this.command = command;
    }

    public ProcessBuilder command(String... command) {
        this.command = new ArrayList<>(List.of(command));
        return this;
    }

    public ProcessBuilder command(List<String> command) {
        this.command = command;
        return this;
    }

    public List<String> command() {
        return command;
    }

    public Map<String, String> environment() {
        if (environment == null) {
            environment = new LinkedHashMap<>(System.getenv());
        }
        return environment;
    }

    public File directory() {
        return directory;
    }

    public ProcessBuilder directory(File directory) {
        this.directory = directory;
        return this;
    }

    public boolean redirectErrorStream() {
        return merge;
    }

    public ProcessBuilder redirectErrorStream(boolean merge) {
        this.merge = merge;
        return this;
    }

    private ProcessBuilder redirect(int bit, Redirect redirect) {
        inherit = redirect == Redirect.INHERIT ? inherit | bit : inherit & ~bit;
        return this;
    }

    public ProcessBuilder redirectInput(Redirect redirect) {
        return redirect(1, redirect);
    }

    public ProcessBuilder redirectOutput(Redirect redirect) {
        return redirect(2, redirect);
    }

    public ProcessBuilder redirectError(Redirect redirect) {
        return redirect(4, redirect);
    }

    public ProcessBuilder inheritIO() {
        inherit = 7;
        return this;
    }

    public Process start() throws IOException {
        if (command.isEmpty()) {
            throw new IndexOutOfBoundsException();
        }
        if (!exists(command.get(0))) {
            throw new IOException("Cannot run program \"" + command.get(0) + "\": error=2, No such file or directory");
        }
        List<String> variables = new ArrayList<>();
        environment().forEach((name, value) -> variables.add(name + "=" + value));
        Process process = new Process(command.toArray(new String[0]), directory == null ? null : directory.getPath(),
                variables.toArray(new String[0]), inherit, merge);
        if ((inherit & 2) != 0) {
            process.run(); // nothing to wait for: its output is on the terminal
        } else {
            // For a program that never looks at the result: this gets its turn when the program waits or ends.
            new Thread(process::run, "process reaper").start();
        }
        return process;
    }

    private boolean exists(String program) {
        if (program.indexOf('/') >= 0) {
            return new File(program.startsWith("/") || directory == null ? "" : directory.getPath(), program).exists()
                    || new File(program).exists();
        }
        String path = environment().get("PATH");
        for (String entry : (path == null ? "/usr/local/bin:/usr/bin:/bin" : path).split(":")) {
            if (new File(entry, program).isFile()) {
                return true;
            }
        }
        return false;
    }
}
