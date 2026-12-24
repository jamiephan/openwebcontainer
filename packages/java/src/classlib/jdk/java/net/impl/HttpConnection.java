package java.net.impl;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URI;
import java.net.URL;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import owc.net.HttpCall;

public class HttpConnection extends HttpURLConnection {
    private final Map<String, List<String>> request = new LinkedHashMap<>();
    private ByteArrayOutputStream content;
    private HttpCall response;
    private List<String> headerNames;

    public HttpConnection(URL url) {
        super(url);
    }

    @Override
    public void connect() throws IOException {
        if (connected) {
            return;
        }
        connected = true;
        if (content != null && method.equals("GET")) {
            method = "POST";
        }
        response = HttpCall.send(URI.create(url.toString()), method, request, content == null ? null : content.toByteArray(),
                instanceFollowRedirects, getReadTimeout());
        responseCode = response.status;
        responseMessage = "";
        headerNames = new ArrayList<>(response.headers.keySet());
    }

    @Override
    public void disconnect() {
    }

    @Override
    public OutputStream getOutputStream() throws IOException {
        if (!doOutput) {
            throw new IOException("cannot write to a URLConnection if doOutput=false - call setDoOutput(true)");
        }
        if (content == null) {
            content = new ByteArrayOutputStream();
        }
        return content;
    }

    @Override
    public InputStream getInputStream() throws IOException {
        connect();
        if (responseCode == 404 || responseCode == 410) {
            throw new FileNotFoundException(url.toString());
        }
        if (responseCode >= 400) {
            throw new IOException("Server returned HTTP response code: " + responseCode + " for URL: " + url);
        }
        return new ByteArrayInputStream(response.body);
    }

    @Override
    public InputStream getErrorStream() {
        return response != null && responseCode >= 400 ? new ByteArrayInputStream(response.body) : null;
    }

    private HttpCall connected() {
        try {
            connect();
        } catch (IOException e) {
            return null;
        }
        return response;
    }

    @Override
    public String getHeaderField(String name) {
        HttpCall call = connected();
        List<String> values = call == null || name == null ? null : call.headers.get(name);
        return values == null ? null : values.get(values.size() - 1);
    }

    @Override
    public String getHeaderFieldKey(int index) {
        // The first header is the status line, which has no name.
        return connected() == null || index < 1 || index > headerNames.size() ? null : headerNames.get(index - 1);
    }

    @Override
    public String getHeaderField(int index) {
        return index == 0 ? "HTTP/1.1 " + responseCode : getHeaderField(getHeaderFieldKey(index));
    }

    @Override
    public Map<String, List<String>> getHeaderFields() {
        HttpCall call = connected();
        return call == null ? Map.of() : call.headers;
    }

    @Override
    public void setRequestProperty(String name, String value) {
        List<String> values = new ArrayList<>();
        values.add(value);
        request.put(name, values);
    }

    @Override
    public void addRequestProperty(String name, String value) {
        request.computeIfAbsent(name, key -> new ArrayList<>()).add(value);
    }

    @Override
    public String getRequestProperty(String name) {
        List<String> values = request.get(name);
        return values == null ? null : values.get(values.size() - 1);
    }

    @Override
    public Map<String, List<String>> getRequestProperties() {
        return request;
    }
}
