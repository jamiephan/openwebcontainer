package java.net;

/** The container's network has one host: itself. */
public class InetAddress {
    private final String host;
    private final byte[] address;

    InetAddress(String host, byte[] address) {
        this.host = host;
        this.address = address;
    }

    public static InetAddress getLoopbackAddress() {
        return new InetAddress("localhost", new byte[] { 127, 0, 0, 1 });
    }

    public static InetAddress getLocalHost() {
        return getLoopbackAddress();
    }

    public static InetAddress getByAddress(byte[] address) {
        return new InetAddress(null, address.clone());
    }

    public static InetAddress getByName(String host) throws UnknownHostException {
        if (host == null || host.isEmpty() || host.equals("localhost") || host.equals("::1") || host.equals("[::1]")) {
            return getLoopbackAddress();
        }
        String[] parts = host.split("\\.");
        if (parts.length == 4) {
            byte[] address = new byte[4];
            try {
                for (int i = 0; i < 4; i++) {
                    address[i] = (byte) Integer.parseInt(parts[i]);
                }
                return new InetAddress(null, address);
            } catch (NumberFormatException e) {
                throw new UnknownHostException(host);
            }
        }
        throw new UnknownHostException(host + ": sockets only reach this container; use HttpClient or URL for the web");
    }

    public byte[] getAddress() {
        return address.clone();
    }

    public String getHostAddress() {
        StringBuilder sb = new StringBuilder();
        for (byte b : address) {
            if (sb.length() > 0) {
                sb.append('.');
            }
            sb.append(b & 0xFF);
        }
        return sb.toString();
    }

    public String getHostName() {
        return host != null ? host : getHostAddress();
    }

    public String getCanonicalHostName() {
        return getHostName();
    }

    public boolean isLoopbackAddress() {
        return address[0] == 127;
    }

    public boolean isAnyLocalAddress() {
        return address[0] == 0;
    }

    @Override
    public boolean equals(Object o) {
        return o instanceof InetAddress && ((InetAddress) o).getHostAddress().equals(getHostAddress());
    }

    @Override
    public int hashCode() {
        return getHostAddress().hashCode();
    }

    @Override
    public String toString() {
        return (host != null ? host : "") + "/" + getHostAddress();
    }
}
