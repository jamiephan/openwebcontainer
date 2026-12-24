/*
 *  Copyright 2013 Alexey Andreev.
 *
 *  Licensed under the Apache License, Version 2.0 (the "License");
 *  you may not use this file except in compliance with the License.
 *  You may obtain a copy of the License at
 *
 *       http://www.apache.org/licenses/LICENSE-2.0
 *
 *  Unless required by applicable law or agreed to in writing, software
 *  distributed under the License is distributed on an "AS IS" BASIS,
 *  WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 *  See the License for the specific language governing permissions and
 *  limitations under the License.
 *
 *  Modified for OpenWebContainer, see the comments marked "OWC"; code for other TeaVM targets removed.
 */
package org.teavm.classlib.java.lang;

import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.Map;
import java.util.Properties;
import java.util.ResourceBundle;
import java.util.function.Supplier;
import org.teavm.classlib.impl.console.JSStderrPrintStream;
import org.teavm.classlib.impl.console.JSStdoutPrintStream;
import org.teavm.classlib.java.io.TConsole;
import org.teavm.classlib.java.io.TInputStream;
import org.teavm.classlib.java.io.TPrintStream;
import org.teavm.classlib.java.lang.reflect.TArray;
import org.teavm.interop.Intrinsified;
import org.teavm.interop.NoSideEffects;
import org.teavm.jso.browser.Performance;
import org.teavm.runtime.fs.VirtualFileSystemProvider;
import owc.rt.Host;
import owc.rt.Stdio;

public final class TSystem extends TObject {
    private static TPrintStream outCache;
    private static TPrintStream errCache;
    private static TInputStream inCache;
    private static Map<String, String> environment;
    private static Properties properties;

    private TSystem() {
    }

    public static TPrintStream out() {
        if (outCache == null) {
            outCache = (TPrintStream) (Object) new JSStdoutPrintStream();
        }
        return outCache;
    }

    public static TPrintStream err() {
        if (errCache == null) {
            errCache = (TPrintStream) (Object) new JSStderrPrintStream();
        }
        return errCache;
    }

    public static TInputStream in() {
        if (inCache == null) {
            inCache = (TInputStream) (Object) new Stdio.Input(); // OWC: the process' stdin
        }
        return inCache;
    }

    // OWC
    public static void setIn(TInputStream in) {
        inCache = in;
    }

    public static TConsole console() {
        return null;
    }

    public static TSecurityManager getSecurityManager() {
        return new TSecurityManager();
    }

    public static void arraycopy(TObject src, int srcPos, TObject dest, int destPos, int length) {
        if (src == null || dest == null) {
            throw new TNullPointerException("Either src or dest is null");
        }
        if (srcPos < 0 || destPos < 0 || length < 0 || srcPos + length > TArray.getLength(src)
                || destPos + length > TArray.getLength(dest)) {
            throw new TIndexOutOfBoundsException();
        }
        if (src != dest) {
            Class<?> srcType = src.getClass().getComponentType();
            Class<?> targetType = dest.getClass().getComponentType();
            if (srcType == null || targetType == null) {
                throw new TArrayStoreException();
            }
            if (srcType != targetType) {
                if (!srcType.isPrimitive() && !targetType.isPrimitive()) {
                    Object[] srcArray = (Object[]) (Object) src;
                    int pos = srcPos;
                    for (int i = 0; i < length; ++i) {
                        Object elem = srcArray[pos++];
                        if (!targetType.isInstance(elem)) {
                            doArrayCopy(src, srcPos, dest, destPos, i);
                            throw new TArrayStoreException();
                        }
                    }
                    doArrayCopy(src, srcPos, dest, destPos, length);
                    return;
                } else if (!srcType.isPrimitive() || !targetType.isPrimitive()) {
                    throw new TArrayStoreException();
                }
            }
        }
        doArrayCopy(src, srcPos, dest, destPos, length);
    }

    static void fastArraycopy(Object src, int srcPos, Object dest, int destPos, int length) {
        if (srcPos < 0 || destPos < 0 || length < 0 || srcPos + length > fastArrayLength(src)
                || destPos + length > fastArrayLength(dest)) {
            throw new TIndexOutOfBoundsException();
        }
        doArrayCopy(src, srcPos, dest, destPos, length);
    }

    private static int fastArrayLength(Object obj) {
        return TObject.getObjectClassInfo(obj).arrayLength(obj);
    }

    @NoSideEffects
    static native void doArrayCopy(Object src, int srcPos, Object dest, int destPos, int length);

    @NoSideEffects
    @Intrinsified
    public static native long currentTimeMillis();

    private static void initPropertiesIfNeeded() {
        if (properties == null) {
            Properties defaults = new Properties();
            // OWC: what the launcher knows about the container, and -D options.
            for (String name : new String[] { "java.version", "java.specification.version", "java.vendor", "java.vm.name",
                    "java.home", "java.class.path", "os.name", "os.arch", "os.version", "user.name", "user.dir",
                    "file.encoding", "native.encoding", "stdout.encoding" }) {
                String value = Host.property(name);
                if (value != null) {
                    defaults.put(name, value);
                }
            }
            defaults.put("file.separator", VirtualFileSystemProvider.getInstance().isWindows() ? "\\" : "/");
            defaults.put("path.separator", VirtualFileSystemProvider.getInstance().isWindows() ? ";" : ":");
            defaults.put("line.separator", lineSeparator());
            defaults.put("java.io.tmpdir", getTempDir());
            defaults.put("user.home", Host.property("user.home"));
            properties = new Properties(defaults);
            String defined = Host.property("owc.defined");
            if (!defined.isEmpty()) {
                for (String name : defined.split("\0")) {
                    properties.put(name, Host.property(name));
                }
            }
        }
    }

    public static String getTempDir() {
        return "/tmp";
    }

    public static String getProperty(@SuppressWarnings("unused") String key) {
        initPropertiesIfNeeded();
        return properties.getProperty(key);
    }

    public static String getProperty(String key, String def) {
        String value = getProperty(key);
        return value != null ? value : def;
    }

    public static Properties getProperties() {
        initPropertiesIfNeeded();
        Properties result = new Properties();
        copyProperties(properties, result);
        return result;
    }

    public static void setProperties(Properties props) {
        initPropertiesIfNeeded();
        copyProperties(props, properties);
    }

    private static void copyProperties(Properties from, Properties to) {
        to.clear();
        if (from != null) {
            Enumeration<?> e = from.propertyNames();
            while (e.hasMoreElements()) {
                String key = (String) e.nextElement();
                to.setProperty(key, from.getProperty(key));
            }
        }
    }

    public static String setProperty(String key, String value) {
        initPropertiesIfNeeded();
        return (String) properties.put(key, value);
    }

    public static String clearProperty(String key) {
        return (String) properties.remove(key);
    }

    public static void setErr(TPrintStream err) {
        errCache = err;
    }

    public static void setOut(TPrintStream out) {
        outCache = out;
    }

    @Intrinsified
    public static native void exit(int code);

    public static void gc() {
        // Do nothing
    }

    public static void runFinalization() {
        // Do nothing
    }

    public static long nanoTime() {
        return (long) (Performance.now() * 1000000);
    }

    public static int identityHashCode(Object x) {
        return x == null ? 0 : ((TObject) x).identity();
    }

    public static String lineSeparator() {
        return "\n";
    }
    
    // OWC: the process' environment.
    public static String getenv(String name) {
        return getenv().get(name);
    }

    public static Map<String, String> getenv() {
        if (environment == null) {
            Map<String, String> map = new LinkedHashMap<>();
            for (String entry : Host.environment()) {
                int eq = entry.indexOf('=');
                map.put(entry.substring(0, eq), entry.substring(eq + 1));
            }
            environment = Collections.unmodifiableMap(map);
        }
        return environment;
    }

    public static Logger getLogger(String name) {
        return ConsoleLogger.INSTANCE;
    }

    public static Logger getLogger(String name, ResourceBundle bundle) {
        return ConsoleLogger.INSTANCE;
    }

    public interface Logger {

        enum Level {
            ALL(Integer.MIN_VALUE),
            TRACE(400),
            DEBUG(500),
            INFO(800),
            WARNING(900),
            ERROR(1000),
            OFF(Integer.MAX_VALUE);

            private final int severity;

            private Level(int severity) {
                this.severity = severity;
            }

            public final String getName() {
                return name();
            }

            public final int getSeverity() {
                return severity;
            }
        }

        String getName();

        boolean isLoggable(Level level);

        default void log(Level level, String msg) {
            log(level, (ResourceBundle) null, msg, (Object[]) null);
        }

        default void log(Level level, Supplier<String> msgSupplier) {
            if (isLoggable(level)) {
                log(level, (ResourceBundle) null, msgSupplier.get(), (Object[]) null);
            }
        }

        default void log(Level level, Object obj) {
            if (isLoggable(level)) {
                log(level, (ResourceBundle) null, obj.toString(), (Object[]) null);
            }
        }

        default void log(Level level, String msg, Throwable thrown) {
            log(level, null, msg, thrown);
        }

        default void log(Level level, Supplier<String> msgSupplier, Throwable thrown) {
            if (isLoggable(level)) {
                log(level, null, msgSupplier.get(), thrown);
            }
        }

        void log(Level level, ResourceBundle bundle, String msg, Throwable thrown);

        void log(Level level, ResourceBundle bundle, String format, Object... params);
    }

    private static class ConsoleLogger implements Logger {

        private static final ConsoleLogger INSTANCE = new ConsoleLogger();

        @Override
        public String getName() {
            return "ConsoleLogger";
        }

        @Override
        public boolean isLoggable(Level level) {
            return level.getSeverity() >= Level.INFO.getSeverity();
        }

        @Override
        public void log(Level level, ResourceBundle bundle, String msg, Throwable thrown) {
            System.err.println(level.getName() + ": " + msg);
            if (thrown != null) {
                thrown.printStackTrace(System.err);
            }
        }

        @Override
        public void log(Level level, ResourceBundle bundle, String format, Object... params) {
            log(level, bundle, format, (Throwable) null);
        }
    }
}
