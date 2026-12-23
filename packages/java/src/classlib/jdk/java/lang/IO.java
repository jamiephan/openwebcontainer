package java.lang;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.UncheckedIOException;

/** Replaces TeaVM's class, which has no readln. */
public final class IO {
    private static BufferedReader in;

    private IO() {
    }

    public static void println(Object obj) {
        System.out.println(obj);
    }

    public static void println() {
        System.out.println();
    }

    public static void print(Object obj) {
        System.out.print(obj);
        System.out.flush();
    }

    public static String readln() {
        if (in == null) {
            in = new BufferedReader(new InputStreamReader(System.in));
        }
        try {
            return in.readLine();
        } catch (IOException e) {
            throw new UncheckedIOException(e);
        }
    }

    public static String readln(String prompt) {
        print(prompt);
        return readln();
    }
}
