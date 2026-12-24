package java.net;

import java.io.Closeable;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import owc.rt.Host;
import owc.rt.Park;

/** A TCP connection inside the container. Waiting for data suspends the thread, not the program. */
public class Socket implements Closeable {
    private int id = -1;
    private InetSocketAddress remote;
    private int localPort;
    private int timeout;
    private boolean closed;
    private boolean outputShutdown;
    private boolean inputShutdown;

    public Socket() {
    }

    public Socket(String host, int port) throws IOException {
        connect(new InetSocketAddress(InetAddress.getByName(host), port));
    }

    public Socket(InetAddress address, int port) throws IOException {
        connect(new InetSocketAddress(address, port));
    }

    /** An accepted connection. */
    Socket(int id, int localPort, int remotePort) {
        this.id = id;
        this.localPort = localPort;
        this.remote = new InetSocketAddress(InetAddress.getLoopbackAddress(), remotePort);
    }

    public void connect(SocketAddress endpoint) throws IOException {
        connect(endpoint, 0);
    }

    public void connect(SocketAddress endpoint, int timeout) throws IOException {
        if (closed) {
            throw new SocketException("Socket is closed");
        }
        if (id >= 0) {
            throw new SocketException("already connected");
        }
        InetSocketAddress address = (InetSocketAddress) endpoint;
        if (address.isUnresolved()) {
            throw new UnknownHostException(address.getHostName());
        }
        int socket = Host.connect(address.getPort());
        if (socket < 0) {
            throw new ConnectException("Connection refused");
        }
        id = socket;
        remote = address;
    }

    private void ensureOpen() throws SocketException {
        if (closed) {
            throw new SocketException("Socket closed");
        }
        if (id < 0) {
            throw new SocketException("Socket is not connected");
        }
    }

    private int receive(byte[] b, int offset, int length) throws IOException {
        if (length == 0) {
            return 0;
        }
        ensureOpen();
        if (inputShutdown) {
            return -1;
        }
        while (true) {
            byte[] data = Host.receive(id, length);
            if (data != null) {
                if (data.length == 0) {
                    ensureOpen();
                    return -1;
                }
                System.arraycopy(data, 0, b, offset, data.length);
                return data.length;
            }
            if (!Park.await(Park.SOCKET, id, timeout)) {
                throw new SocketTimeoutException("Read timed out");
            }
            ensureOpen();
        }
    }

    public InputStream getInputStream() throws IOException {
        ensureOpen();
        return new InputStream() {
            @Override
            public int read() throws IOException {
                byte[] one = new byte[1];
                return receive(one, 0, 1) < 0 ? -1 : one[0] & 0xFF;
            }

            @Override
            public int read(byte[] b, int offset, int length) throws IOException {
                return receive(b, offset, length);
            }

            @Override
            public void close() throws IOException {
                Socket.this.close();
            }
        };
    }

    public OutputStream getOutputStream() throws IOException {
        ensureOpen();
        return new OutputStream() {
            @Override
            public void write(int b) throws IOException {
                write(new byte[] { (byte) b }, 0, 1);
            }

            @Override
            public void write(byte[] b, int offset, int length) throws IOException {
                ensureOpen();
                if (outputShutdown) {
                    throw new SocketException("Socket output is shutdown");
                }
                if (length > 0 && !Host.send(id, b, offset, length)) {
                    throw new SocketException("Broken pipe");
                }
            }

            @Override
            public void close() throws IOException {
                Socket.this.close();
            }
        };
    }

    public void shutdownOutput() throws IOException {
        ensureOpen();
        outputShutdown = true;
        Host.shutdown(id);
    }

    public void shutdownInput() throws IOException {
        ensureOpen();
        inputShutdown = true;
    }

    @Override
    public void close() throws IOException {
        if (!closed) {
            closed = true;
            if (id >= 0) {
                Host.closeSocket(id);
            }
        }
    }

    public boolean isClosed() {
        return closed;
    }

    public boolean isConnected() {
        return id >= 0;
    }

    public boolean isBound() {
        return id >= 0;
    }

    public boolean isOutputShutdown() {
        return outputShutdown;
    }

    public boolean isInputShutdown() {
        return inputShutdown;
    }

    public int getPort() {
        return remote == null ? 0 : remote.getPort();
    }

    public int getLocalPort() {
        return id < 0 ? -1 : localPort;
    }

    public InetAddress getInetAddress() {
        return remote == null ? null : remote.getAddress();
    }

    public InetAddress getLocalAddress() {
        return InetAddress.getLoopbackAddress();
    }

    public SocketAddress getRemoteSocketAddress() {
        return remote;
    }

    public SocketAddress getLocalSocketAddress() {
        return new InetSocketAddress(getLocalAddress(), localPort);
    }

    public void setSoTimeout(int timeout) {
        this.timeout = timeout;
    }

    public int getSoTimeout() {
        return timeout;
    }

    /** Options of the network stack, which have no meaning here. */
    public void setTcpNoDelay(boolean on) {
    }

    public void setKeepAlive(boolean on) {
    }

    public void setReuseAddress(boolean on) {
    }

    public void setSoLinger(boolean on, int seconds) {
    }

    @Override
    public String toString() {
        return id < 0 ? "Socket[unconnected]"
                : "Socket[addr=" + getInetAddress() + ",port=" + getPort() + ",localport=" + localPort + "]";
    }
}
