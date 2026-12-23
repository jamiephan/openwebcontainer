package owc.rt;

/** Runs a program's main method. The launcher generates a class that calls this. */
public final class Boot {
    private Boot() {
    }

    public interface Main {
        void run() throws Throwable;
    }

    public static void run(Main main) {
        try {
            main.run();
        } catch (Throwable e) {
            Host.failed();
            Thread thread = Thread.currentThread();
            thread.getUncaughtExceptionHandler().uncaughtException(thread, e);
        } finally {
            Host.userThreads(-1);
        }
    }
}
