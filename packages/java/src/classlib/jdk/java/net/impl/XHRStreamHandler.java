package java.net.impl;

import java.io.IOException;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;

/** Replaces TeaVM's handler of http and https URLs, which uses XMLHttpRequest. */
public class XHRStreamHandler extends URLStreamHandler {
    @Override
    protected URLConnection openConnection(URL url) throws IOException {
        return new HttpConnection(url);
    }

    @Override
    protected int getDefaultPort() {
        return 80;
    }
}
