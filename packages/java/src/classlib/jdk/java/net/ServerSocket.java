package java.net;

import java.io.Closeable;
import java.io.IOException;
import owc.rt.Host;
import owc.rt.Park;

public class ServerSocket implements Closeable {
    private int port = -1;
    private InetAddress address;
    private int timeout;
    private boolean closed;

    public ServerSocket() {
    }

    public ServerSocket(int port) throws IOException {
        bind(new InetSocketAddress(port));
    }

    public ServerSocket(int port, int backlog) throws IOException {
        this(port);
    }

    public ServerSocket(int port, int backlog, InetAddress address) throws IOException {
        bind(new InetSocketAddress(address, port));
    }

    public void bind(SocketAddress endpoint) throws IOException {
        if (closed) {
            throw new SocketException("Socket is closed");
        }
        if (port >= 0) {
            throw new SocketException("Already bound");
        }
        InetSocketAddress local = endpoint != null ? (InetSocketAddress) endpoint : new InetSocketAddress(0);
        int bound = Host.listen(local.getPort());
        if (bound < 0) {
            throw new BindException("Address already in use");
        }
        port = bound;
        address = local.getAddress();
    }

    public void bind(SocketAddress endpoint, int backlog) throws IOException {
        bind(endpoint);
    }

    public Socket accept() throws IOException {
        while (true) {
            if (closed) {
                throw new SocketException("Socket closed");
            }
            if (port < 0) {
                throw new SocketException("Socket is not bound yet");
            }
            int socket = Host.accept(port);
            if (socket > 0) {
                return new Socket(socket, port, Host.acceptedPort());
            }
            if (socket < 0) {
                throw new SocketException(Host.error());
            }
            if (!Park.await(Park.PORT, port, timeout)) {
                throw new SocketTimeoutException("Accept timed out");
            }
        }
    }

    @Override
    public void close() throws IOException {
        if (!closed) {
            closed = true;
            if (port >= 0) {
                Host.unlisten(port);
            }
        }
    }

    public boolean isClosed() {
        return closed;
    }

    public boolean isBound() {
        return port >= 0;
    }

    public int getLocalPort() {
        return port;
    }

    public InetAddress getInetAddress() {
        return address;
    }

    public SocketAddress getLocalSocketAddress() {
        return port < 0 ? null : new InetSocketAddress(address, port);
    }

    public void setSoTimeout(int timeout) {
        this.timeout = timeout;
    }

    public int getSoTimeout() {
        return timeout;
    }

    public void setReuseAddress(boolean on) {
    }

    @Override
    public String toString() {
        return "ServerSocket[" + (port < 0 ? "unbound" : "addr=" + address + ",localport=" + port) + "]";
    }
}
