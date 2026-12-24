package java.net;

public class InetSocketAddress extends SocketAddress {
    private final String host;
    private final InetAddress address;
    private final int port;

    public InetSocketAddress(int port) {
        this(InetAddress.getByAddress(new byte[4]), port);
    }

    public InetSocketAddress(InetAddress address, int port) {
        checkPort(port);
        this.address = address != null ? address : InetAddress.getByAddress(new byte[4]);
        this.host = this.address.getHostName();
        this.port = port;
    }

    public InetSocketAddress(String host, int port) {
        checkPort(port);
        InetAddress resolved = null;
        try {
            resolved = InetAddress.getByName(host);
        } catch (UnknownHostException e) {
            // Stays unresolved.
        }
        this.address = resolved;
        this.host = host;
        this.port = port;
    }

    private static void checkPort(int port) {
        if (port < 0 || port > 65535) {
            throw new IllegalArgumentException("port out of range:" + port);
        }
    }

    public int getPort() {
        return port;
    }

    public InetAddress getAddress() {
        return address;
    }

    public String getHostName() {
        return host;
    }

    public String getHostString() {
        return host;
    }

    public boolean isUnresolved() {
        return address == null;
    }

    @Override
    public boolean equals(Object o) {
        return o instanceof InetSocketAddress && ((InetSocketAddress) o).toString().equals(toString());
    }

    @Override
    public int hashCode() {
        return host.hashCode() * 31 + port;
    }

    @Override
    public String toString() {
        return (address != null ? address.toString() : host + "/<unresolved>") + ":" + port;
    }
}
