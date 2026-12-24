"""TLS for sockets that leave the browser.

A web page cannot open TCP connections, so an outgoing connection is carried out as an HTTP
request by the browser (src/http.js), which also does the encryption and checks certificates.
What this module does is tell the other end that the connection is an https one, and pass the
data on unchanged. Connections inside the container are never encrypted.
"""

import _socket
from _owc_ssl_constants import *  # noqa: F403
from _owc_ssl_constants import (_DEFAULT_CIPHERS, _OPENSSL_API_VERSION,  # noqa: F401
                                MemoryBIO, SSLEOFError, SSLError, SSLWantReadError,
                                SSLWantWriteError)

_HELLO = b"\0owc-tls\n"
_NOT_LOCAL = "TLS is only available for connections to the outside, not inside the container"


_OBJECTS = [
    (129, "serverAuth", "TLS Web Server Authentication", "1.3.6.1.5.5.7.3.1"),
    (130, "clientAuth", "TLS Web Client Authentication", "1.3.6.1.5.5.7.3.2"),
]


def txt2obj(txt, name=False):
    for obj in _OBJECTS:
        if txt == obj[3] or (name and txt in obj[1:3]):
            return obj
    raise ValueError(f"unknown object '{txt}'")


def nid2obj(nid):
    for obj in _OBJECTS:
        if nid == obj[0]:
            return obj
    raise ValueError(f"unknown NID {nid}")


def get_default_verify_paths():
    return "SSL_CERT_FILE", "/etc/ssl/cert.pem", "SSL_CERT_DIR", "/etc/ssl/certs"


class SSLSession:
    pass


class Certificate:
    pass


class _Connection:
    server_side = False
    session = None
    session_reused = False
    owner = None

    def __init__(self, context, server_side, server_hostname):
        if server_side:
            raise NotImplementedError(_NOT_LOCAL)
        self.context = context
        self.server_hostname = server_hostname
        self._greeted = False

    def do_handshake(self):
        if not self._greeted:
            self._greeted = True
            self._hello()

    def read(self, size=1024, buffer=None):
        if buffer is None:
            return self._recv(size)
        data = self._recv(min(size, len(buffer)) if size and size > 0 else len(buffer))
        buffer[:len(data)] = data
        return len(data)

    def write(self, data):
        return self._send(data)

    def pending(self):
        return 0

    def shutdown(self):
        return None

    # The browser does not say how it connected, or show certificates.
    def getpeercert(self, binary_form=False):
        return None if binary_form else {}

    def get_verified_chain(self):
        return []

    get_unverified_chain = get_verified_chain

    def selected_alpn_protocol(self):
        return None

    def cipher(self):
        return None

    shared_ciphers = compression = version = verify_client_post_handshake = cipher

    def get_channel_binding(self, cb_type="tls-unique"):
        return None


class _SocketConnection(_Connection):
    def __init__(self, context, sock, server_side, server_hostname):
        super().__init__(context, server_side, server_hostname)
        self._sock = sock

    def _hello(self):
        from _owc import host
        if not host.isRemote(self._sock.fileno()):
            raise SSLError(1, _NOT_LOCAL)
        self._send(_HELLO)

    def _recv(self, size):
        try:
            return _socket.socket.recv(self._sock, size)
        except BlockingIOError:
            raise SSLWantReadError(2, "The operation did not complete (read)") from None

    def _send(self, data):
        try:
            return _socket.socket.send(self._sock, data)
        except BlockingIOError:
            raise SSLWantWriteError(3, "The operation did not complete (write)") from None


class _BioConnection(_Connection):
    def __init__(self, context, incoming, outgoing, server_side, server_hostname):
        super().__init__(context, server_side, server_hostname)
        self._incoming = incoming
        self._outgoing = outgoing

    def _hello(self):
        self._outgoing.write(_HELLO)

    def _recv(self, size):
        data = self._incoming.read(size)
        if not data and size and not self._incoming.eof:
            raise SSLWantReadError(2, "The operation did not complete (read)")
        return data

    def _send(self, data):
        return self._outgoing.write(data)


class _SSLContext:
    """Settings are kept and otherwise ignored: the browser's apply."""

    # ssl.SSLContext wraps most of these in properties of its own, so they have to be descriptors.
    __slots__ = ("protocol", "options", "verify_flags", "minimum_version", "maximum_version",
                 "sni_callback", "keylog_filename", "num_tickets", "post_handshake_auth",
                 "security_level", "_host_flags", "_msg_callback", "_verify_mode", "_check_hostname",
                 "__weakref__")

    def __new__(cls, protocol):
        self = super().__new__(cls)
        client = protocol == PROTOCOL_TLS_CLIENT  # noqa: F405
        for name, value in {
            "protocol": protocol,
            "options": OP_ALL | OP_NO_COMPRESSION,  # noqa: F405
            "verify_flags": VERIFY_X509_TRUSTED_FIRST,  # noqa: F405
            "minimum_version": PROTO_TLSv1_2,  # noqa: F405
            "maximum_version": PROTO_MAXIMUM_SUPPORTED,  # noqa: F405
            "sni_callback": None,
            "keylog_filename": None,
            "num_tickets": 2,
            "post_handshake_auth": False,
            "security_level": 1,
            "_host_flags": 0,
            "_msg_callback": None,
            "_verify_mode": CERT_REQUIRED if client else CERT_NONE,  # noqa: F405
            "_check_hostname": client,
        }.items():
            getattr(_SSLContext, name).__set__(self, value)
        return self

    @property
    def verify_mode(self):
        return self._verify_mode

    @verify_mode.setter
    def verify_mode(self, value):
        if value == CERT_NONE and self._check_hostname:  # noqa: F405
            raise ValueError("Cannot set verify_mode to CERT_NONE when check_hostname is enabled.")
        self._verify_mode = value

    @property
    def check_hostname(self):
        return self._check_hostname

    @check_hostname.setter
    def check_hostname(self, value):
        if value and self._verify_mode == CERT_NONE:  # noqa: F405
            self._verify_mode = CERT_REQUIRED  # noqa: F405
        self._check_hostname = bool(value)

    def _wrap_socket(self, sock, server_side, server_hostname=None, *, owner=None, session=None):
        connection = _SocketConnection(self, sock, server_side, server_hostname)
        connection.owner = owner
        return connection

    def _wrap_bio(self, incoming, outgoing, server_side, server_hostname=None, *, owner=None, session=None):
        connection = _BioConnection(self, incoming, outgoing, server_side, server_hostname)
        connection.owner = owner
        return connection

    def load_cert_chain(self, certfile, keyfile=None, password=None):
        raise NotImplementedError("client and server certificates are not supported in the browser")

    def load_verify_locations(self, cafile=None, capath=None, cadata=None):
        pass

    def set_default_verify_paths(self):
        pass

    def set_ciphers(self, ciphers):
        pass

    def _set_alpn_protocols(self, protocols):
        pass

    def get_ciphers(self):
        return []

    def get_ca_certs(self, binary_form=False):
        return []

    def cert_store_stats(self):
        return {"x509": 0, "crl": 0, "x509_ca": 0}
