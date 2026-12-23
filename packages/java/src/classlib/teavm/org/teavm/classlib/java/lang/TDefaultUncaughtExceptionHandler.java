package org.teavm.classlib.java.lang;

/** Replaces TeaVM's handler, which does not print the thread. */
public class TDefaultUncaughtExceptionHandler implements TThread.UncaughtExceptionHandler {
    @Override
    public void uncaughtException(TThread t, Throwable e) {
        System.err.print("Exception in thread \"" + t.getName() + "\" ");
        e.printStackTrace();
    }
}
