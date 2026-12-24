// Legacy `require('constants')`: merged os.constants (dlopen, errno, priority,
// signals) + fs.constants + crypto.constants, as in Node's lib/constants.js.
import { constants as osConstants } from './os.js';

export const fsConstants = {
  __proto__: null,
  UV_FS_SYMLINK_DIR: 1,
  UV_FS_SYMLINK_JUNCTION: 2,
  O_RDONLY: 0,
  O_WRONLY: 1,
  O_RDWR: 2,
  UV_DIRENT_UNKNOWN: 0,
  UV_DIRENT_FILE: 1,
  UV_DIRENT_DIR: 2,
  UV_DIRENT_LINK: 3,
  UV_DIRENT_FIFO: 4,
  UV_DIRENT_SOCKET: 5,
  UV_DIRENT_CHAR: 6,
  UV_DIRENT_BLOCK: 7,
  S_IFMT: 61440,
  S_IFREG: 32768,
  S_IFDIR: 16384,
  S_IFCHR: 8192,
  S_IFBLK: 24576,
  S_IFIFO: 4096,
  S_IFLNK: 40960,
  S_IFSOCK: 49152,
  O_CREAT: 64,
  O_EXCL: 128,
  UV_FS_O_FILEMAP: 0,
  UV_FS_O_RANDOM: 0,
  UV_FS_O_SEQUENTIAL: 0,
  UV_FS_O_SHORT_LIVED: 0,
  UV_FS_O_TEMPORARY: 0,
  O_NOCTTY: 256,
  O_TRUNC: 512,
  O_APPEND: 1024,
  O_DIRECTORY: 65536,
  O_NOATIME: 262144,
  O_NOFOLLOW: 131072,
  O_SYNC: 1052672,
  O_DSYNC: 4096,
  O_DIRECT: 16384,
  O_NONBLOCK: 2048,
  S_IRWXU: 448,
  S_IRUSR: 256,
  S_IWUSR: 128,
  S_IXUSR: 64,
  S_IRWXG: 56,
  S_IRGRP: 32,
  S_IWGRP: 16,
  S_IXGRP: 8,
  S_IRWXO: 7,
  S_IROTH: 4,
  S_IWOTH: 2,
  S_IXOTH: 1,
  F_OK: 0,
  R_OK: 4,
  W_OK: 2,
  X_OK: 1,
  UV_FS_COPYFILE_EXCL: 1,
  COPYFILE_EXCL: 1,
  UV_FS_COPYFILE_FICLONE: 2,
  COPYFILE_FICLONE: 2,
  UV_FS_COPYFILE_FICLONE_FORCE: 4,
  COPYFILE_FICLONE_FORCE: 4,
};

export const cryptoConstants = {
  __proto__: null,
  OPENSSL_VERSION_NUMBER: 810549392,
  SSL_OP_ALL: 2147485776,
  SSL_OP_ALLOW_NO_DHE_KEX: 1024,
  SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION: 262144,
  SSL_OP_CIPHER_SERVER_PREFERENCE: 4194304,
  SSL_OP_CISCO_ANYCONNECT: 32768,
  SSL_OP_COOKIE_EXCHANGE: 8192,
  SSL_OP_CRYPTOPRO_TLSEXT_BUG: 2147483648,
  SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS: 2048,
  SSL_OP_LEGACY_SERVER_CONNECT: 4,
  SSL_OP_NO_COMPRESSION: 131072,
  SSL_OP_NO_ENCRYPT_THEN_MAC: 524288,
  SSL_OP_NO_QUERY_MTU: 4096,
  SSL_OP_NO_RENEGOTIATION: 1073741824,
  SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION: 65536,
  SSL_OP_NO_SSLv2: 0,
  SSL_OP_NO_SSLv3: 33554432,
  SSL_OP_NO_TICKET: 16384,
  SSL_OP_NO_TLSv1: 67108864,
  SSL_OP_NO_TLSv1_1: 268435456,
  SSL_OP_NO_TLSv1_2: 134217728,
  SSL_OP_NO_TLSv1_3: 536870912,
  SSL_OP_PRIORITIZE_CHACHA: 2097152,
  SSL_OP_TLS_ROLLBACK_BUG: 8388608,
  ENGINE_METHOD_RSA: 1,
  ENGINE_METHOD_DSA: 2,
  ENGINE_METHOD_DH: 4,
  ENGINE_METHOD_RAND: 8,
  ENGINE_METHOD_EC: 2048,
  ENGINE_METHOD_CIPHERS: 64,
  ENGINE_METHOD_DIGESTS: 128,
  ENGINE_METHOD_PKEY_METHS: 512,
  ENGINE_METHOD_PKEY_ASN1_METHS: 1024,
  ENGINE_METHOD_ALL: 65535,
  ENGINE_METHOD_NONE: 0,
  DH_CHECK_P_NOT_SAFE_PRIME: 2,
  DH_CHECK_P_NOT_PRIME: 1,
  DH_UNABLE_TO_CHECK_GENERATOR: 4,
  DH_NOT_SUITABLE_GENERATOR: 8,
  RSA_PKCS1_PADDING: 1,
  RSA_SSLV23_PADDING: 2,
  RSA_NO_PADDING: 3,
  RSA_PKCS1_OAEP_PADDING: 4,
  RSA_X931_PADDING: 5,
  RSA_PKCS1_PSS_PADDING: 6,
  RSA_PSS_SALTLEN_DIGEST: -1,
  RSA_PSS_SALTLEN_MAX_SIGN: -2,
  RSA_PSS_SALTLEN_AUTO: -2,
  defaultCoreCipherList: 'TLS_AES_256_GCM_SHA384:TLS_CHACHA20_POLY1305_SHA256:TLS_AES_128_GCM_SHA256:ECDHE-RSA-AES128-GCM-SHA256:ECDHE-ECDSA-AES128-GCM-SHA256:ECDHE-RSA-AES256-GCM-SHA384:ECDHE-ECDSA-AES256-GCM-SHA384:DHE-RSA-AES128-GCM-SHA256:ECDHE-RSA-AES128-SHA256:DHE-RSA-AES128-SHA256:ECDHE-RSA-AES256-SHA384:DHE-RSA-AES256-SHA384:ECDHE-RSA-AES256-SHA256:DHE-RSA-AES256-SHA256:HIGH:!aNULL:!eNULL:!EXPORT:!DES:!RC4:!MD5:!PSK:!SRP:!CAMELLIA',
  TLS1_VERSION: 769,
  TLS1_1_VERSION: 770,
  TLS1_2_VERSION: 771,
  TLS1_3_VERSION: 772,
  POINT_CONVERSION_COMPRESSED: 2,
  POINT_CONVERSION_UNCOMPRESSED: 4,
  POINT_CONVERSION_HYBRID: 6,
};

const constants = Object.assign(
  {},
  osConstants.dlopen,
  osConstants.errno,
  osConstants.priority,
  osConstants.signals,
  fsConstants,
  cryptoConstants,
);
Object.freeze(constants);

export default constants;
export const RTLD_LAZY = constants.RTLD_LAZY;
export const RTLD_NOW = constants.RTLD_NOW;
export const RTLD_GLOBAL = constants.RTLD_GLOBAL;
export const RTLD_LOCAL = constants.RTLD_LOCAL;
export const RTLD_DEEPBIND = constants.RTLD_DEEPBIND;
export const E2BIG = constants.E2BIG;
export const EACCES = constants.EACCES;
export const EADDRINUSE = constants.EADDRINUSE;
export const EADDRNOTAVAIL = constants.EADDRNOTAVAIL;
export const EAFNOSUPPORT = constants.EAFNOSUPPORT;
export const EAGAIN = constants.EAGAIN;
export const EALREADY = constants.EALREADY;
export const EBADF = constants.EBADF;
export const EBADMSG = constants.EBADMSG;
export const EBUSY = constants.EBUSY;
export const ECANCELED = constants.ECANCELED;
export const ECHILD = constants.ECHILD;
export const ECONNABORTED = constants.ECONNABORTED;
export const ECONNREFUSED = constants.ECONNREFUSED;
export const ECONNRESET = constants.ECONNRESET;
export const EDEADLK = constants.EDEADLK;
export const EDESTADDRREQ = constants.EDESTADDRREQ;
export const EDOM = constants.EDOM;
export const EDQUOT = constants.EDQUOT;
export const EEXIST = constants.EEXIST;
export const EFAULT = constants.EFAULT;
export const EFBIG = constants.EFBIG;
export const EHOSTUNREACH = constants.EHOSTUNREACH;
export const EIDRM = constants.EIDRM;
export const EILSEQ = constants.EILSEQ;
export const EINPROGRESS = constants.EINPROGRESS;
export const EINTR = constants.EINTR;
export const EINVAL = constants.EINVAL;
export const EIO = constants.EIO;
export const EISCONN = constants.EISCONN;
export const EISDIR = constants.EISDIR;
export const ELOOP = constants.ELOOP;
export const EMFILE = constants.EMFILE;
export const EMLINK = constants.EMLINK;
export const EMSGSIZE = constants.EMSGSIZE;
export const EMULTIHOP = constants.EMULTIHOP;
export const ENAMETOOLONG = constants.ENAMETOOLONG;
export const ENETDOWN = constants.ENETDOWN;
export const ENETRESET = constants.ENETRESET;
export const ENETUNREACH = constants.ENETUNREACH;
export const ENFILE = constants.ENFILE;
export const ENOBUFS = constants.ENOBUFS;
export const ENODATA = constants.ENODATA;
export const ENODEV = constants.ENODEV;
export const ENOENT = constants.ENOENT;
export const ENOEXEC = constants.ENOEXEC;
export const ENOLCK = constants.ENOLCK;
export const ENOLINK = constants.ENOLINK;
export const ENOMEM = constants.ENOMEM;
export const ENOMSG = constants.ENOMSG;
export const ENOPROTOOPT = constants.ENOPROTOOPT;
export const ENOSPC = constants.ENOSPC;
export const ENOSR = constants.ENOSR;
export const ENOSTR = constants.ENOSTR;
export const ENOSYS = constants.ENOSYS;
export const ENOTCONN = constants.ENOTCONN;
export const ENOTDIR = constants.ENOTDIR;
export const ENOTEMPTY = constants.ENOTEMPTY;
export const ENOTSOCK = constants.ENOTSOCK;
export const ENOTSUP = constants.ENOTSUP;
export const ENOTTY = constants.ENOTTY;
export const ENXIO = constants.ENXIO;
export const EOPNOTSUPP = constants.EOPNOTSUPP;
export const EOVERFLOW = constants.EOVERFLOW;
export const EPERM = constants.EPERM;
export const EPIPE = constants.EPIPE;
export const EPROTO = constants.EPROTO;
export const EPROTONOSUPPORT = constants.EPROTONOSUPPORT;
export const EPROTOTYPE = constants.EPROTOTYPE;
export const ERANGE = constants.ERANGE;
export const EROFS = constants.EROFS;
export const ESPIPE = constants.ESPIPE;
export const ESRCH = constants.ESRCH;
export const ESTALE = constants.ESTALE;
export const ETIME = constants.ETIME;
export const ETIMEDOUT = constants.ETIMEDOUT;
export const ETXTBSY = constants.ETXTBSY;
export const EWOULDBLOCK = constants.EWOULDBLOCK;
export const EXDEV = constants.EXDEV;
export const PRIORITY_LOW = constants.PRIORITY_LOW;
export const PRIORITY_BELOW_NORMAL = constants.PRIORITY_BELOW_NORMAL;
export const PRIORITY_NORMAL = constants.PRIORITY_NORMAL;
export const PRIORITY_ABOVE_NORMAL = constants.PRIORITY_ABOVE_NORMAL;
export const PRIORITY_HIGH = constants.PRIORITY_HIGH;
export const PRIORITY_HIGHEST = constants.PRIORITY_HIGHEST;
export const SIGHUP = constants.SIGHUP;
export const SIGINT = constants.SIGINT;
export const SIGQUIT = constants.SIGQUIT;
export const SIGILL = constants.SIGILL;
export const SIGTRAP = constants.SIGTRAP;
export const SIGABRT = constants.SIGABRT;
export const SIGIOT = constants.SIGIOT;
export const SIGBUS = constants.SIGBUS;
export const SIGFPE = constants.SIGFPE;
export const SIGKILL = constants.SIGKILL;
export const SIGUSR1 = constants.SIGUSR1;
export const SIGSEGV = constants.SIGSEGV;
export const SIGUSR2 = constants.SIGUSR2;
export const SIGPIPE = constants.SIGPIPE;
export const SIGALRM = constants.SIGALRM;
export const SIGTERM = constants.SIGTERM;
export const SIGCHLD = constants.SIGCHLD;
export const SIGSTKFLT = constants.SIGSTKFLT;
export const SIGCONT = constants.SIGCONT;
export const SIGSTOP = constants.SIGSTOP;
export const SIGTSTP = constants.SIGTSTP;
export const SIGTTIN = constants.SIGTTIN;
export const SIGTTOU = constants.SIGTTOU;
export const SIGURG = constants.SIGURG;
export const SIGXCPU = constants.SIGXCPU;
export const SIGXFSZ = constants.SIGXFSZ;
export const SIGVTALRM = constants.SIGVTALRM;
export const SIGPROF = constants.SIGPROF;
export const SIGWINCH = constants.SIGWINCH;
export const SIGIO = constants.SIGIO;
export const SIGPOLL = constants.SIGPOLL;
export const SIGPWR = constants.SIGPWR;
export const SIGSYS = constants.SIGSYS;
export const UV_FS_SYMLINK_DIR = constants.UV_FS_SYMLINK_DIR;
export const UV_FS_SYMLINK_JUNCTION = constants.UV_FS_SYMLINK_JUNCTION;
export const O_RDONLY = constants.O_RDONLY;
export const O_WRONLY = constants.O_WRONLY;
export const O_RDWR = constants.O_RDWR;
export const UV_DIRENT_UNKNOWN = constants.UV_DIRENT_UNKNOWN;
export const UV_DIRENT_FILE = constants.UV_DIRENT_FILE;
export const UV_DIRENT_DIR = constants.UV_DIRENT_DIR;
export const UV_DIRENT_LINK = constants.UV_DIRENT_LINK;
export const UV_DIRENT_FIFO = constants.UV_DIRENT_FIFO;
export const UV_DIRENT_SOCKET = constants.UV_DIRENT_SOCKET;
export const UV_DIRENT_CHAR = constants.UV_DIRENT_CHAR;
export const UV_DIRENT_BLOCK = constants.UV_DIRENT_BLOCK;
export const S_IFMT = constants.S_IFMT;
export const S_IFREG = constants.S_IFREG;
export const S_IFDIR = constants.S_IFDIR;
export const S_IFCHR = constants.S_IFCHR;
export const S_IFBLK = constants.S_IFBLK;
export const S_IFIFO = constants.S_IFIFO;
export const S_IFLNK = constants.S_IFLNK;
export const S_IFSOCK = constants.S_IFSOCK;
export const O_CREAT = constants.O_CREAT;
export const O_EXCL = constants.O_EXCL;
export const UV_FS_O_FILEMAP = constants.UV_FS_O_FILEMAP;
export const UV_FS_O_RANDOM = constants.UV_FS_O_RANDOM;
export const UV_FS_O_SEQUENTIAL = constants.UV_FS_O_SEQUENTIAL;
export const UV_FS_O_SHORT_LIVED = constants.UV_FS_O_SHORT_LIVED;
export const UV_FS_O_TEMPORARY = constants.UV_FS_O_TEMPORARY;
export const O_NOCTTY = constants.O_NOCTTY;
export const O_TRUNC = constants.O_TRUNC;
export const O_APPEND = constants.O_APPEND;
export const O_DIRECTORY = constants.O_DIRECTORY;
export const O_NOATIME = constants.O_NOATIME;
export const O_NOFOLLOW = constants.O_NOFOLLOW;
export const O_SYNC = constants.O_SYNC;
export const O_DSYNC = constants.O_DSYNC;
export const O_DIRECT = constants.O_DIRECT;
export const O_NONBLOCK = constants.O_NONBLOCK;
export const S_IRWXU = constants.S_IRWXU;
export const S_IRUSR = constants.S_IRUSR;
export const S_IWUSR = constants.S_IWUSR;
export const S_IXUSR = constants.S_IXUSR;
export const S_IRWXG = constants.S_IRWXG;
export const S_IRGRP = constants.S_IRGRP;
export const S_IWGRP = constants.S_IWGRP;
export const S_IXGRP = constants.S_IXGRP;
export const S_IRWXO = constants.S_IRWXO;
export const S_IROTH = constants.S_IROTH;
export const S_IWOTH = constants.S_IWOTH;
export const S_IXOTH = constants.S_IXOTH;
export const F_OK = constants.F_OK;
export const R_OK = constants.R_OK;
export const W_OK = constants.W_OK;
export const X_OK = constants.X_OK;
export const UV_FS_COPYFILE_EXCL = constants.UV_FS_COPYFILE_EXCL;
export const COPYFILE_EXCL = constants.COPYFILE_EXCL;
export const UV_FS_COPYFILE_FICLONE = constants.UV_FS_COPYFILE_FICLONE;
export const COPYFILE_FICLONE = constants.COPYFILE_FICLONE;
export const UV_FS_COPYFILE_FICLONE_FORCE = constants.UV_FS_COPYFILE_FICLONE_FORCE;
export const COPYFILE_FICLONE_FORCE = constants.COPYFILE_FICLONE_FORCE;
export const OPENSSL_VERSION_NUMBER = constants.OPENSSL_VERSION_NUMBER;
export const SSL_OP_ALL = constants.SSL_OP_ALL;
export const SSL_OP_ALLOW_NO_DHE_KEX = constants.SSL_OP_ALLOW_NO_DHE_KEX;
export const SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION = constants.SSL_OP_ALLOW_UNSAFE_LEGACY_RENEGOTIATION;
export const SSL_OP_CIPHER_SERVER_PREFERENCE = constants.SSL_OP_CIPHER_SERVER_PREFERENCE;
export const SSL_OP_CISCO_ANYCONNECT = constants.SSL_OP_CISCO_ANYCONNECT;
export const SSL_OP_COOKIE_EXCHANGE = constants.SSL_OP_COOKIE_EXCHANGE;
export const SSL_OP_CRYPTOPRO_TLSEXT_BUG = constants.SSL_OP_CRYPTOPRO_TLSEXT_BUG;
export const SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS = constants.SSL_OP_DONT_INSERT_EMPTY_FRAGMENTS;
export const SSL_OP_LEGACY_SERVER_CONNECT = constants.SSL_OP_LEGACY_SERVER_CONNECT;
export const SSL_OP_NO_COMPRESSION = constants.SSL_OP_NO_COMPRESSION;
export const SSL_OP_NO_ENCRYPT_THEN_MAC = constants.SSL_OP_NO_ENCRYPT_THEN_MAC;
export const SSL_OP_NO_QUERY_MTU = constants.SSL_OP_NO_QUERY_MTU;
export const SSL_OP_NO_RENEGOTIATION = constants.SSL_OP_NO_RENEGOTIATION;
export const SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION = constants.SSL_OP_NO_SESSION_RESUMPTION_ON_RENEGOTIATION;
export const SSL_OP_NO_SSLv2 = constants.SSL_OP_NO_SSLv2;
export const SSL_OP_NO_SSLv3 = constants.SSL_OP_NO_SSLv3;
export const SSL_OP_NO_TICKET = constants.SSL_OP_NO_TICKET;
export const SSL_OP_NO_TLSv1 = constants.SSL_OP_NO_TLSv1;
export const SSL_OP_NO_TLSv1_1 = constants.SSL_OP_NO_TLSv1_1;
export const SSL_OP_NO_TLSv1_2 = constants.SSL_OP_NO_TLSv1_2;
export const SSL_OP_NO_TLSv1_3 = constants.SSL_OP_NO_TLSv1_3;
export const SSL_OP_PRIORITIZE_CHACHA = constants.SSL_OP_PRIORITIZE_CHACHA;
export const SSL_OP_TLS_ROLLBACK_BUG = constants.SSL_OP_TLS_ROLLBACK_BUG;
export const ENGINE_METHOD_RSA = constants.ENGINE_METHOD_RSA;
export const ENGINE_METHOD_DSA = constants.ENGINE_METHOD_DSA;
export const ENGINE_METHOD_DH = constants.ENGINE_METHOD_DH;
export const ENGINE_METHOD_RAND = constants.ENGINE_METHOD_RAND;
export const ENGINE_METHOD_EC = constants.ENGINE_METHOD_EC;
export const ENGINE_METHOD_CIPHERS = constants.ENGINE_METHOD_CIPHERS;
export const ENGINE_METHOD_DIGESTS = constants.ENGINE_METHOD_DIGESTS;
export const ENGINE_METHOD_PKEY_METHS = constants.ENGINE_METHOD_PKEY_METHS;
export const ENGINE_METHOD_PKEY_ASN1_METHS = constants.ENGINE_METHOD_PKEY_ASN1_METHS;
export const ENGINE_METHOD_ALL = constants.ENGINE_METHOD_ALL;
export const ENGINE_METHOD_NONE = constants.ENGINE_METHOD_NONE;
export const DH_CHECK_P_NOT_SAFE_PRIME = constants.DH_CHECK_P_NOT_SAFE_PRIME;
export const DH_CHECK_P_NOT_PRIME = constants.DH_CHECK_P_NOT_PRIME;
export const DH_UNABLE_TO_CHECK_GENERATOR = constants.DH_UNABLE_TO_CHECK_GENERATOR;
export const DH_NOT_SUITABLE_GENERATOR = constants.DH_NOT_SUITABLE_GENERATOR;
export const RSA_PKCS1_PADDING = constants.RSA_PKCS1_PADDING;
export const RSA_SSLV23_PADDING = constants.RSA_SSLV23_PADDING;
export const RSA_NO_PADDING = constants.RSA_NO_PADDING;
export const RSA_PKCS1_OAEP_PADDING = constants.RSA_PKCS1_OAEP_PADDING;
export const RSA_X931_PADDING = constants.RSA_X931_PADDING;
export const RSA_PKCS1_PSS_PADDING = constants.RSA_PKCS1_PSS_PADDING;
export const RSA_PSS_SALTLEN_DIGEST = constants.RSA_PSS_SALTLEN_DIGEST;
export const RSA_PSS_SALTLEN_MAX_SIGN = constants.RSA_PSS_SALTLEN_MAX_SIGN;
export const RSA_PSS_SALTLEN_AUTO = constants.RSA_PSS_SALTLEN_AUTO;
export const defaultCoreCipherList = constants.defaultCoreCipherList;
export const TLS1_VERSION = constants.TLS1_VERSION;
export const TLS1_1_VERSION = constants.TLS1_1_VERSION;
export const TLS1_2_VERSION = constants.TLS1_2_VERSION;
export const TLS1_3_VERSION = constants.TLS1_3_VERSION;
export const POINT_CONVERSION_COMPRESSED = constants.POINT_CONVERSION_COMPRESSED;
export const POINT_CONVERSION_UNCOMPRESSED = constants.POINT_CONVERSION_UNCOMPRESSED;
export const POINT_CONVERSION_HYBRID = constants.POINT_CONVERSION_HYBRID;
