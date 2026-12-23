package org.teavm.classlib.impl.console;

import owc.rt.Stdio;

/** Replaces TeaVM's stream, which writes to the browser console. */
public class JSStdoutPrintStream extends JsConsolePrintStream {
    @Override
    public void print(String s) {
        Stdio.print(1, String.valueOf(s));
    }

    @Override
    public void write(int b) {
        write(new byte[] { (byte) b }, 0, 1);
    }

    @Override
    public void write(byte[] b, int off, int len) {
        Stdio.write(1, b, off, len);
    }

    @Override
    public void flush() {
        owc.rt.Host.flush();
    }
}
