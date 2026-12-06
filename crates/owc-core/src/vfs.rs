//! In-memory, inode-based POSIX virtual filesystem.
//!
//! Every process in the container shares this one filesystem (it lives in the kernel).
//! All public methods take *absolute* paths; callers resolve relative paths against
//! their working directory first (see [`crate::path::resolve`]).

use crate::errno::{Errno, SysResult};
use crate::path;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, HashMap};

pub type Ino = u64;
pub const ROOT_INO: Ino = 1;
const MAX_SYMLINKS: usize = 40;

pub const S_IFMT: u32 = 0o170000;
pub const S_IFREG: u32 = 0o100000;
pub const S_IFDIR: u32 = 0o040000;
pub const S_IFLNK: u32 = 0o120000;

#[derive(Debug, Clone)]
pub enum NodeKind {
    File(Vec<u8>),
    Dir { entries: BTreeMap<String, Ino>, parent: Ino },
    Symlink(String),
}

#[derive(Debug, Clone)]
pub struct Inode {
    pub kind: NodeKind,
    pub perm: u32,
    pub nlink: u32,
    pub atime: f64,
    pub mtime: f64,
    pub ctime: f64,
    pub birthtime: f64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum FileType {
    File,
    Dir,
    Symlink,
}

impl FileType {
    pub fn as_u8(self) -> u8 {
        match self {
            FileType::File => 1,
            FileType::Dir => 2,
            FileType::Symlink => 3,
        }
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Stat {
    pub dev: u64,
    pub ino: u64,
    pub mode: u32,
    pub nlink: u32,
    pub uid: u32,
    pub gid: u32,
    pub rdev: u64,
    pub size: u64,
    pub blksize: u64,
    pub blocks: u64,
    pub atime_ms: f64,
    pub mtime_ms: f64,
    pub ctime_ms: f64,
    pub birthtime_ms: f64,
    #[serde(rename = "type")]
    pub file_type: FileType,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ChangeKind {
    /// Entry created / deleted / renamed (Node's `rename` event).
    Rename,
    /// Contents changed (Node's `change` event).
    Change,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct WriteOpts {
    pub append: bool,
    pub exclusive: bool,
    pub create: bool,
    pub truncate: bool,
}

impl WriteOpts {
    pub fn overwrite() -> Self {
        WriteOpts { create: true, truncate: true, ..Default::default() }
    }
}

pub type Clock = Box<dyn Fn() -> f64>;

pub struct Vfs {
    nodes: HashMap<Ino, Inode>,
    next_ino: Ino,
    clock: Clock,
    /// When enabled, mutations are recorded here for fs.watch dispatch.
    pub track_changes: bool,
    pub changes: Vec<(String, ChangeKind)>,
    /// Bytes stored in regular files.
    bytes: u64,
}

/// Result of walking a path.
struct Walk {
    ino: Ino,
    /// Canonical path of `ino`.
    path: Vec<String>,
}

impl Vfs {
    pub fn new(clock: Clock) -> Self {
        let now = clock();
        let mut nodes = HashMap::new();
        nodes.insert(
            ROOT_INO,
            Inode {
                kind: NodeKind::Dir { entries: BTreeMap::new(), parent: ROOT_INO },
                perm: 0o755,
                nlink: 2,
                atime: now,
                mtime: now,
                ctime: now,
                birthtime: now,
            },
        );
        Vfs { nodes, next_ino: 2, clock, track_changes: false, changes: Vec::new(), bytes: 0 }
    }

    pub fn now(&self) -> f64 {
        (self.clock)()
    }

    pub fn total_bytes(&self) -> u64 {
        self.bytes
    }

    pub fn inode_count(&self) -> usize {
        self.nodes.len()
    }

    fn record(&mut self, path: &str, kind: ChangeKind) {
        if self.track_changes {
            self.changes.push((path.to_string(), kind));
        }
    }

    fn alloc(&mut self, kind: NodeKind, perm: u32) -> Ino {
        let now = self.now();
        let ino = self.next_ino;
        self.next_ino += 1;
        if let NodeKind::File(ref d) = kind {
            self.bytes += d.len() as u64;
        }
        self.nodes.insert(ino, Inode { kind, perm, nlink: 1, atime: now, mtime: now, ctime: now, birthtime: now });
        ino
    }

    pub fn node(&self, ino: Ino) -> SysResult<&Inode> {
        self.nodes.get(&ino).ok_or(Errno::ENOENT)
    }

    fn node_mut(&mut self, ino: Ino) -> SysResult<&mut Inode> {
        self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)
    }

    fn walk(&self, p: &str, follow_last: bool) -> SysResult<Walk> {
        if !p.starts_with('/') {
            return Err(Errno::EINVAL);
        }
        let mut queue: std::collections::VecDeque<String> =
            path::components(p).into_iter().map(|s| s.to_string()).collect();
        let mut cur = ROOT_INO;
        let mut cur_path: Vec<String> = Vec::new();
        let mut links = 0usize;
        while let Some(comp) = queue.pop_front() {
            if comp == "." {
                continue;
            }
            let node = self.node(cur)?;
            let (entries, parent) = match &node.kind {
                NodeKind::Dir { entries, parent } => (entries, *parent),
                _ => return Err(Errno::ENOTDIR),
            };
            if comp == ".." {
                cur = parent;
                cur_path.pop();
                continue;
            }
            let child = *entries.get(&comp).ok_or(Errno::ENOENT)?;
            let child_node = self.node(child)?;
            if let NodeKind::Symlink(target) = &child_node.kind {
                if follow_last || !queue.is_empty() {
                    links += 1;
                    if links > MAX_SYMLINKS {
                        return Err(Errno::ELOOP);
                    }
                    let mut new_q: std::collections::VecDeque<String> =
                        path::components(target).into_iter().map(|s| s.to_string()).collect();
                    if target.starts_with('/') {
                        cur = ROOT_INO;
                        cur_path.clear();
                    }
                    new_q.extend(queue.drain(..));
                    queue = new_q;
                    continue;
                }
            }
            cur = child;
            cur_path.push(comp);
        }
        Ok(Walk { ino: cur, path: cur_path })
    }

    /// Resolve the parent directory of `p` (following symlinks) and return (dir ino, dir canonical path, name).
    fn walk_parent(&self, p: &str) -> SysResult<(Ino, String, String)> {
        let norm = path::normalize(p);
        if norm == "/" {
            return Err(Errno::EEXIST);
        }
        let parent = path::dirname(&norm);
        let name = path::basename(&norm);
        let w = self.walk(&parent, true)?;
        match self.node(w.ino)?.kind {
            NodeKind::Dir { .. } => {}
            _ => return Err(Errno::ENOTDIR),
        }
        Ok((w.ino, format!("/{}", w.path.join("/")), name))
    }

    pub fn lookup(&self, p: &str, follow: bool) -> SysResult<Ino> {
        Ok(self.walk(p, follow)?.ino)
    }

    pub fn exists(&self, p: &str) -> bool {
        self.walk(p, true).is_ok()
    }

    pub fn realpath(&self, p: &str) -> SysResult<String> {
        let w = self.walk(p, true)?;
        Ok(format!("/{}", w.path.join("/")))
    }

    pub fn stat_ino(&self, ino: Ino) -> SysResult<Stat> {
        let n = self.node(ino)?;
        let (ft, size, ifmt) = match &n.kind {
            NodeKind::File(d) => (FileType::File, d.len() as u64, S_IFREG),
            NodeKind::Dir { entries, .. } => (FileType::Dir, 4096.max(entries.len() as u64 * 32), S_IFDIR),
            NodeKind::Symlink(t) => (FileType::Symlink, t.len() as u64, S_IFLNK),
        };
        Ok(Stat {
            dev: 2049,
            ino,
            mode: ifmt | n.perm,
            nlink: n.nlink,
            uid: 1000,
            gid: 1000,
            rdev: 0,
            size,
            blksize: 4096,
            blocks: size.div_ceil(512),
            atime_ms: n.atime,
            mtime_ms: n.mtime,
            ctime_ms: n.ctime,
            birthtime_ms: n.birthtime,
            file_type: ft,
        })
    }

    pub fn stat(&self, p: &str) -> SysResult<Stat> {
        self.stat_ino(self.lookup(p, true)?)
    }

    pub fn lstat(&self, p: &str) -> SysResult<Stat> {
        self.stat_ino(self.lookup(p, false)?)
    }

    pub fn file_type(&self, p: &str) -> Option<FileType> {
        self.stat(p).ok().map(|s| s.file_type)
    }

    pub fn is_dir(&self, p: &str) -> bool {
        self.file_type(p) == Some(FileType::Dir)
    }

    pub fn is_file(&self, p: &str) -> bool {
        self.file_type(p) == Some(FileType::File)
    }

    pub fn read_file(&self, p: &str) -> SysResult<&[u8]> {
        let ino = self.lookup(p, true)?;
        self.read_ino(ino)
    }

    pub fn read_ino(&self, ino: Ino) -> SysResult<&[u8]> {
        match &self.node(ino)?.kind {
            NodeKind::File(d) => Ok(d),
            NodeKind::Dir { .. } => Err(Errno::EISDIR),
            NodeKind::Symlink(_) => Err(Errno::EINVAL),
        }
    }

    pub fn read_to_string(&self, p: &str) -> SysResult<String> {
        Ok(String::from_utf8_lossy(self.read_file(p)?).into_owned())
    }

    /// Open-or-create semantics used by `open(2)`. Returns the inode.
    pub fn open(&mut self, p: &str, opts: WriteOpts) -> SysResult<Ino> {
        match self.walk(p, true) {
            Ok(w) => {
                if opts.exclusive && opts.create {
                    return Err(Errno::EEXIST);
                }
                match self.node(w.ino)?.kind {
                    NodeKind::Dir { .. } => {
                        if opts.create || opts.truncate || opts.append {
                            return Err(Errno::EISDIR);
                        }
                    }
                    NodeKind::File(_) if opts.truncate => {
                        self.truncate_ino(w.ino, 0)?;
                        let cp = format!("/{}", w.path.join("/"));
                        self.record(&cp, ChangeKind::Change);
                    }
                    _ => {}
                }
                Ok(w.ino)
            }
            Err(Errno::ENOENT) if opts.create => {
                // Dangling symlink as last component: create the target.
                if let Ok(lino) = self.lookup(p, false) {
                    if let NodeKind::Symlink(t) = &self.node(lino)?.kind {
                        let target = path::resolve(&path::dirname(p), t);
                        return self.open(&target, opts);
                    }
                }
                let (dir, dir_path, name) = self.walk_parent(p)?;
                let ino = self.alloc(NodeKind::File(Vec::new()), 0o644);
                self.link_into(dir, &name, ino)?;
                self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
                Ok(ino)
            }
            Err(e) => Err(e),
        }
    }

    fn link_into(&mut self, dir: Ino, name: &str, ino: Ino) -> SysResult<()> {
        if name.is_empty() || name == "." || name == ".." {
            return Err(Errno::EINVAL);
        }
        if name.len() > 255 {
            return Err(Errno::ENAMETOOLONG);
        }
        let now = self.now();
        let is_dir = matches!(self.node(ino)?.kind, NodeKind::Dir { .. });
        let d = self.node_mut(dir)?;
        match &mut d.kind {
            NodeKind::Dir { entries, .. } => {
                if entries.contains_key(name) {
                    return Err(Errno::EEXIST);
                }
                entries.insert(name.to_string(), ino);
            }
            _ => return Err(Errno::ENOTDIR),
        }
        d.mtime = now;
        d.ctime = now;
        if is_dir {
            d.nlink += 1;
            if let NodeKind::Dir { parent, .. } = &mut self.node_mut(ino)?.kind {
                *parent = dir;
            }
        }
        Ok(())
    }

    pub fn write_file(&mut self, p: &str, data: &[u8], opts: WriteOpts) -> SysResult<()> {
        let ino = self.open(p, WriteOpts { create: true, ..opts })?;
        if opts.append {
            let off = self.read_ino(ino)?.len() as u64;
            self.write_at(ino, off, data)?;
        } else {
            self.set_contents(ino, data.to_vec())?;
        }
        if let Ok(cp) = self.realpath(p) {
            self.record(&cp, ChangeKind::Change);
        }
        Ok(())
    }

    /// Convenience: write a file, creating parent directories.
    pub fn write_file_p(&mut self, p: &str, data: &[u8]) -> SysResult<()> {
        let parent = path::dirname(p);
        self.mkdir(&parent, true)?;
        self.write_file(p, data, WriteOpts::overwrite())
    }

    pub fn set_contents(&mut self, ino: Ino, data: Vec<u8>) -> SysResult<()> {
        let now = self.now();
        let n = self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?;
        match &mut n.kind {
            NodeKind::File(d) => {
                self.bytes = self.bytes - d.len() as u64 + data.len() as u64;
                *d = data;
            }
            NodeKind::Dir { .. } => return Err(Errno::EISDIR),
            NodeKind::Symlink(_) => return Err(Errno::EINVAL),
        }
        n.mtime = now;
        n.ctime = now;
        Ok(())
    }

    pub fn read_at(&self, ino: Ino, offset: u64, len: usize) -> SysResult<&[u8]> {
        let d = self.read_ino(ino)?;
        let start = (offset as usize).min(d.len());
        let end = start.saturating_add(len).min(d.len());
        Ok(&d[start..end])
    }

    pub fn write_at(&mut self, ino: Ino, offset: u64, data: &[u8]) -> SysResult<usize> {
        let now = self.now();
        let n = self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?;
        match &mut n.kind {
            NodeKind::File(d) => {
                let before = d.len();
                let off = offset as usize;
                if d.len() < off {
                    d.resize(off, 0);
                }
                let end = off + data.len();
                if d.len() < end {
                    d.resize(end, 0);
                }
                d[off..end].copy_from_slice(data);
                self.bytes = self.bytes - before as u64 + d.len() as u64;
            }
            NodeKind::Dir { .. } => return Err(Errno::EISDIR),
            NodeKind::Symlink(_) => return Err(Errno::EINVAL),
        }
        n.mtime = now;
        n.ctime = now;
        Ok(data.len())
    }

    pub fn truncate_ino(&mut self, ino: Ino, len: u64) -> SysResult<()> {
        let now = self.now();
        let n = self.nodes.get_mut(&ino).ok_or(Errno::ENOENT)?;
        match &mut n.kind {
            NodeKind::File(d) => {
                let before = d.len();
                d.resize(len as usize, 0);
                self.bytes = self.bytes - before as u64 + d.len() as u64;
            }
            NodeKind::Dir { .. } => return Err(Errno::EISDIR),
            _ => return Err(Errno::EINVAL),
        }
        n.mtime = now;
        n.ctime = now;
        Ok(())
    }

    pub fn truncate(&mut self, p: &str, len: u64) -> SysResult<()> {
        let ino = self.lookup(p, true)?;
        self.truncate_ino(ino, len)?;
        self.record(p, ChangeKind::Change);
        Ok(())
    }

    /// mkdir; with `recursive` returns the first directory actually created (like Node).
    pub fn mkdir(&mut self, p: &str, recursive: bool) -> SysResult<Option<String>> {
        let norm = path::normalize(p);
        if recursive {
            let mut first = None;
            let mut cur = String::new();
            for comp in path::components(&norm) {
                cur.push('/');
                cur.push_str(comp);
                match self.walk(&cur, true) {
                    Ok(w) => match self.node(w.ino)?.kind {
                        NodeKind::Dir { .. } => continue,
                        _ => return Err(Errno::ENOTDIR),
                    },
                    Err(Errno::ENOENT) => {
                        self.mkdir_one(&cur)?;
                        if first.is_none() {
                            first = Some(cur.clone());
                        }
                    }
                    Err(e) => return Err(e),
                }
            }
            Ok(first)
        } else {
            if self.lookup(&norm, false).is_ok() {
                return Err(Errno::EEXIST);
            }
            self.mkdir_one(&norm)?;
            Ok(None)
        }
    }

    fn mkdir_one(&mut self, p: &str) -> SysResult<Ino> {
        let (dir, dir_path, name) = self.walk_parent(p)?;
        let ino = self.alloc(NodeKind::Dir { entries: BTreeMap::new(), parent: dir }, 0o755);
        self.node_mut(ino)?.nlink = 2;
        if let Err(e) = self.link_into(dir, &name, ino) {
            self.nodes.remove(&ino);
            return Err(e);
        }
        self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
        Ok(ino)
    }

    pub fn readdir(&self, p: &str) -> SysResult<Vec<(String, FileType)>> {
        Ok(self.readdir_ino(p)?.into_iter().map(|(name, ft, _)| (name, ft)).collect())
    }

    /// Like [`Vfs::readdir`], also returning each entry's inode number.
    pub fn readdir_ino(&self, p: &str) -> SysResult<Vec<(String, FileType, Ino)>> {
        let ino = self.lookup(p, true)?;
        match &self.node(ino)?.kind {
            NodeKind::Dir { entries, .. } => Ok(entries
                .iter()
                .map(|(name, child)| {
                    let ft = match self.nodes.get(child).map(|n| &n.kind) {
                        Some(NodeKind::Dir { .. }) => FileType::Dir,
                        Some(NodeKind::Symlink(_)) => FileType::Symlink,
                        _ => FileType::File,
                    };
                    (name.clone(), ft, *child)
                })
                .collect()),
            _ => Err(Errno::ENOTDIR),
        }
    }

    fn detach(&mut self, dir: Ino, name: &str) -> SysResult<Ino> {
        let now = self.now();
        let d = self.node_mut(dir)?;
        let ino = match &mut d.kind {
            NodeKind::Dir { entries, .. } => entries.remove(name).ok_or(Errno::ENOENT)?,
            _ => return Err(Errno::ENOTDIR),
        };
        d.mtime = now;
        d.ctime = now;
        let child_is_dir = matches!(self.nodes.get(&ino).map(|n| &n.kind), Some(NodeKind::Dir { .. }));
        if child_is_dir {
            self.node_mut(dir)?.nlink -= 1;
        }
        Ok(ino)
    }

    fn free_tree(&mut self, ino: Ino) {
        let mut stack = vec![ino];
        while let Some(i) = stack.pop() {
            let Some(n) = self.nodes.get_mut(&i) else { continue };
            let is_dir = matches!(n.kind, NodeKind::Dir { .. });
            if !is_dir && n.nlink > 1 {
                n.nlink -= 1;
                continue;
            }
            if let Some(node) = self.nodes.remove(&i) {
                match node.kind {
                    NodeKind::Dir { entries, .. } => stack.extend(entries.values().copied()),
                    NodeKind::File(d) => self.bytes -= d.len() as u64,
                    _ => {}
                }
            }
        }
    }

    pub fn unlink(&mut self, p: &str) -> SysResult<()> {
        let (dir, dir_path, name) = self.walk_parent(p)?;
        let child = match &self.node(dir)?.kind {
            NodeKind::Dir { entries, .. } => *entries.get(&name).ok_or(Errno::ENOENT)?,
            _ => return Err(Errno::ENOTDIR),
        };
        if matches!(self.node(child)?.kind, NodeKind::Dir { .. }) {
            return Err(Errno::EISDIR);
        }
        self.detach(dir, &name)?;
        self.free_tree(child);
        self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
        Ok(())
    }

    pub fn rmdir(&mut self, p: &str) -> SysResult<()> {
        let (dir, dir_path, name) = self.walk_parent(p)?;
        let child = match &self.node(dir)?.kind {
            NodeKind::Dir { entries, .. } => *entries.get(&name).ok_or(Errno::ENOENT)?,
            _ => return Err(Errno::ENOTDIR),
        };
        match &self.node(child)?.kind {
            NodeKind::Dir { entries, .. } => {
                if !entries.is_empty() {
                    return Err(Errno::ENOTEMPTY);
                }
            }
            _ => return Err(Errno::ENOTDIR),
        }
        if child == ROOT_INO {
            return Err(Errno::EBUSY);
        }
        self.detach(dir, &name)?;
        self.free_tree(child);
        self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
        Ok(())
    }

    /// `rm` semantics (Node's fs.rm): recursive removes directories, force ignores ENOENT.
    pub fn rm(&mut self, p: &str, recursive: bool, force: bool) -> SysResult<()> {
        let res = (|| {
            let (dir, dir_path, name) = self.walk_parent(p)?;
            let child = match &self.node(dir)?.kind {
                NodeKind::Dir { entries, .. } => *entries.get(&name).ok_or(Errno::ENOENT)?,
                _ => return Err(Errno::ENOTDIR),
            };
            if let NodeKind::Dir { entries, .. } = &self.node(child)?.kind {
                if !recursive && !entries.is_empty() {
                    return Err(Errno::EISDIR);
                }
                if !recursive {
                    return Err(Errno::EISDIR);
                }
            }
            self.detach(dir, &name)?;
            self.free_tree(child);
            self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
            Ok(())
        })();
        match res {
            Err(Errno::ENOENT) if force => Ok(()),
            r => r,
        }
    }

    pub fn rename(&mut self, from: &str, to: &str) -> SysResult<()> {
        let (fdir, fdir_path, fname) = self.walk_parent(from)?;
        let src = match &self.node(fdir)?.kind {
            NodeKind::Dir { entries, .. } => *entries.get(&fname).ok_or(Errno::ENOENT)?,
            _ => return Err(Errno::ENOTDIR),
        };
        let (tdir, tdir_path, tname) = self.walk_parent(to)?;
        if fdir == tdir && fname == tname {
            return Ok(());
        }
        let src_is_dir = matches!(self.node(src)?.kind, NodeKind::Dir { .. });
        // Refuse moving a directory into its own subtree.
        if src_is_dir {
            let mut cur = tdir;
            loop {
                if cur == src {
                    return Err(Errno::EINVAL);
                }
                match &self.node(cur)?.kind {
                    NodeKind::Dir { parent, .. } if *parent != cur => cur = *parent,
                    _ => break,
                }
            }
        }
        let existing = match &self.node(tdir)?.kind {
            NodeKind::Dir { entries, .. } => entries.get(&tname).copied(),
            _ => return Err(Errno::ENOTDIR),
        };
        if let Some(dst) = existing {
            let dst_is_dir = matches!(self.node(dst)?.kind, NodeKind::Dir { .. });
            match (src_is_dir, dst_is_dir) {
                (true, false) => return Err(Errno::ENOTDIR),
                (false, true) => return Err(Errno::EISDIR),
                (true, true) => {
                    if let NodeKind::Dir { entries, .. } = &self.node(dst)?.kind {
                        if !entries.is_empty() {
                            return Err(Errno::ENOTEMPTY);
                        }
                    }
                }
                _ => {}
            }
            self.detach(tdir, &tname)?;
            self.free_tree(dst);
        }
        self.detach(fdir, &fname)?;
        self.link_into(tdir, &tname, src)?;
        let now = self.now();
        self.node_mut(src)?.ctime = now;
        self.record(&path::join(&fdir_path, &fname), ChangeKind::Rename);
        self.record(&path::join(&tdir_path, &tname), ChangeKind::Rename);
        Ok(())
    }

    pub fn symlink(&mut self, target: &str, p: &str) -> SysResult<()> {
        let (dir, dir_path, name) = self.walk_parent(p)?;
        let ino = self.alloc(NodeKind::Symlink(target.to_string()), 0o777);
        if let Err(e) = self.link_into(dir, &name, ino) {
            self.nodes.remove(&ino);
            return Err(e);
        }
        self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
        Ok(())
    }

    pub fn readlink(&self, p: &str) -> SysResult<String> {
        let ino = self.lookup(p, false)?;
        match &self.node(ino)?.kind {
            NodeKind::Symlink(t) => Ok(t.clone()),
            _ => Err(Errno::EINVAL),
        }
    }

    pub fn link(&mut self, existing: &str, new: &str) -> SysResult<()> {
        let ino = self.lookup(existing, false)?;
        if matches!(self.node(ino)?.kind, NodeKind::Dir { .. }) {
            return Err(Errno::EPERM);
        }
        let (dir, dir_path, name) = self.walk_parent(new)?;
        self.link_into(dir, &name, ino)?;
        self.node_mut(ino)?.nlink += 1;
        self.record(&path::join(&dir_path, &name), ChangeKind::Rename);
        Ok(())
    }

    pub fn chmod(&mut self, p: &str, mode: u32) -> SysResult<()> {
        let ino = self.lookup(p, true)?;
        let now = self.now();
        let n = self.node_mut(ino)?;
        n.perm = mode & 0o7777;
        n.ctime = now;
        Ok(())
    }

    pub fn utimes(&mut self, p: &str, atime_ms: f64, mtime_ms: f64) -> SysResult<()> {
        let ino = self.lookup(p, true)?;
        let n = self.node_mut(ino)?;
        n.atime = atime_ms;
        n.mtime = mtime_ms;
        Ok(())
    }

    pub fn copy_file(&mut self, src: &str, dst: &str, exclusive: bool) -> SysResult<()> {
        let data = self.read_file(src)?.to_vec();
        let perm = self.node(self.lookup(src, true)?)?.perm;
        self.write_file(dst, &data, WriteOpts { create: true, truncate: true, exclusive, append: false })?;
        let ino = self.lookup(dst, true)?;
        self.node_mut(ino)?.perm = perm;
        Ok(())
    }

    /// Recursive copy (like `cp -r` / fs.cp with recursive).
    pub fn copy_recursive(&mut self, src: &str, dst: &str) -> SysResult<()> {
        let st = self.lstat(src)?;
        match st.file_type {
            FileType::File => self.copy_file(src, dst, false),
            FileType::Symlink => {
                let t = self.readlink(src)?;
                let _ = self.rm(dst, false, true);
                self.symlink(&t, dst)
            }
            FileType::Dir => {
                if path::normalize(dst).starts_with(&format!("{}/", path::normalize(src))) {
                    return Err(Errno::EINVAL);
                }
                self.mkdir(dst, true)?;
                for (name, _) in self.readdir(src)? {
                    self.copy_recursive(&path::join(src, &name), &path::join(dst, &name))?;
                }
                Ok(())
            }
        }
    }

    /// Walk a directory tree, calling `f(path, type)` for every entry (pre-order). Does not follow symlinks.
    pub fn walk_tree(&self, root: &str, f: &mut dyn FnMut(&str, FileType)) -> SysResult<()> {
        let st = self.lstat(root)?;
        f(root, st.file_type);
        if st.file_type == FileType::Dir {
            for (name, _) in self.readdir(root)? {
                self.walk_tree(&path::join(root, &name), f)?;
            }
        }
        Ok(())
    }

    // ---------------------------------------------------------------------
    // Tree import / export (WebContainer `FileSystemTree` JSON shape)
    // ---------------------------------------------------------------------

    /// Mount a `FileSystemTree`:
    /// `{ "name": { "file": { "contents": "..." } }, "dir": { "directory": { ... } }, "l": { "file": { "symlink": "target" } } }`
    /// `contents` may be a string or (from JS) a byte array encoded as `{"$bytes": "<base64>"}`.
    pub fn mount_tree(&mut self, base: &str, tree: &serde_json::Value) -> SysResult<usize> {
        use base64::Engine;
        self.mkdir(base, true)?;
        let mut count = 0;
        let obj = tree.as_object().ok_or(Errno::EINVAL)?;
        for (name, node) in obj {
            let p = path::join(base, name);
            if let Some(dir) = node.get("directory") {
                count += self.mount_tree(&p, dir)?;
            } else if let Some(file) = node.get("file") {
                if let Some(target) = file.get("symlink").and_then(|v| v.as_str()) {
                    let _ = self.rm(&p, false, true);
                    self.symlink(target, &p)?;
                } else {
                    let contents = file.get("contents");
                    let data: Vec<u8> = match contents {
                        Some(serde_json::Value::String(s)) => s.as_bytes().to_vec(),
                        Some(serde_json::Value::Object(o)) => match o.get("$bytes").and_then(|v| v.as_str()) {
                            Some(b64) => {
                                base64::engine::general_purpose::STANDARD.decode(b64).map_err(|_| Errno::EINVAL)?
                            }
                            None => Vec::new(),
                        },
                        Some(serde_json::Value::Array(a)) => a.iter().map(|v| v.as_u64().unwrap_or(0) as u8).collect(),
                        _ => Vec::new(),
                    };
                    self.write_file(&p, &data, WriteOpts::overwrite())?;
                }
                count += 1;
            } else {
                return Err(Errno::EINVAL);
            }
        }
        Ok(count)
    }

    /// Export a subtree as a `FileSystemTree` JSON value. Binary (non UTF-8) files are encoded as `{"$bytes": base64}`.
    pub fn export_tree(&self, p: &str, excludes: &[String]) -> SysResult<serde_json::Value> {
        use base64::Engine;
        let mut map = serde_json::Map::new();
        for (name, ft) in self.readdir(p)? {
            let child = path::join(p, &name);
            if excludes.iter().any(|e| glob_match(e, &name) || glob_match(e, &child)) {
                continue;
            }
            let v = match ft {
                FileType::Dir => serde_json::json!({ "directory": self.export_tree(&child, excludes)? }),
                FileType::Symlink => serde_json::json!({ "file": { "symlink": self.readlink(&child)? } }),
                FileType::File => {
                    let data = self.read_file(&child)?;
                    match std::str::from_utf8(data) {
                        Ok(s) => serde_json::json!({ "file": { "contents": s } }),
                        Err(_) => serde_json::json!({ "file": { "contents": {
                            "$bytes": base64::engine::general_purpose::STANDARD.encode(data) } } }),
                    }
                }
            };
            map.insert(name, v);
        }
        Ok(serde_json::Value::Object(map))
    }

    // ---------------------------------------------------------------------
    // Binary snapshot format: "OWCS" v1
    //   magic "OWCS" | u32 version | entries...
    //   entry: u8 type (1 file, 2 dir, 3 symlink) | u32 path len | path | u32 data len | data
    // ---------------------------------------------------------------------

    pub fn snapshot(&self, root: &str) -> SysResult<Vec<u8>> {
        let mut out = Vec::new();
        out.extend_from_slice(b"OWCS");
        out.extend_from_slice(&1u32.to_le_bytes());
        let base = path::normalize(root);
        let mut err = None;
        self.walk_tree(&base, &mut |p, ft| {
            let rel = path::relative(&base, p);
            if rel.is_empty() {
                return;
            }
            let data: Vec<u8> = match ft {
                FileType::File => self.read_file(p).map(|d| d.to_vec()).unwrap_or_else(|e| {
                    err = Some(e);
                    Vec::new()
                }),
                FileType::Symlink => self.readlink(p).unwrap_or_default().into_bytes(),
                FileType::Dir => Vec::new(),
            };
            out.push(ft.as_u8());
            out.extend_from_slice(&(rel.len() as u32).to_le_bytes());
            out.extend_from_slice(rel.as_bytes());
            out.extend_from_slice(&(data.len() as u32).to_le_bytes());
            out.extend_from_slice(&data);
        })?;
        if let Some(e) = err {
            return Err(e);
        }
        Ok(out)
    }

    pub fn restore_snapshot(&mut self, base: &str, data: &[u8]) -> SysResult<usize> {
        if data.len() < 8 || &data[0..4] != b"OWCS" {
            return Err(Errno::EINVAL);
        }
        self.mkdir(base, true)?;
        let mut i = 8;
        let mut count = 0;
        let rd = |d: &[u8], i: usize| -> SysResult<u32> {
            d.get(i..i + 4).map(|b| u32::from_le_bytes([b[0], b[1], b[2], b[3]])).ok_or(Errno::EINVAL)
        };
        while i < data.len() {
            let ty = data[i];
            i += 1;
            let plen = rd(data, i)? as usize;
            i += 4;
            let rel = std::str::from_utf8(data.get(i..i + plen).ok_or(Errno::EINVAL)?).map_err(|_| Errno::EINVAL)?;
            i += plen;
            let dlen = rd(data, i)? as usize;
            i += 4;
            let body = data.get(i..i + dlen).ok_or(Errno::EINVAL)?;
            i += dlen;
            let p = path::join(base, rel);
            match ty {
                1 => self.write_file_p(&p, body)?,
                2 => {
                    self.mkdir(&p, true)?;
                }
                3 => {
                    self.mkdir(&path::dirname(&p), true)?;
                    let _ = self.rm(&p, false, true);
                    self.symlink(std::str::from_utf8(body).map_err(|_| Errno::EINVAL)?, &p)?;
                }
                _ => return Err(Errno::EINVAL),
            }
            count += 1;
        }
        Ok(count)
    }
}

/// Minimal glob matcher supporting `*`, `**`, `?` and `[abc]` used for excludes and shell globbing.
pub fn glob_match(pattern: &str, text: &str) -> bool {
    fn m(p: &[char], t: &[char]) -> bool {
        if p.is_empty() {
            return t.is_empty();
        }
        match p[0] {
            '*' => {
                let double = p.len() > 1 && p[1] == '*';
                let rest = if double { &p[2..] } else { &p[1..] };
                for i in 0..=t.len() {
                    if !double && t[..i].contains(&'/') {
                        break;
                    }
                    if m(rest, &t[i..]) {
                        return true;
                    }
                }
                false
            }
            '?' => !t.is_empty() && t[0] != '/' && m(&p[1..], &t[1..]),
            '[' => {
                if t.is_empty() {
                    return false;
                }
                let Some(close) = p.iter().skip(1).position(|&c| c == ']').map(|x| x + 1) else {
                    return t[0] == '[' && m(&p[1..], &t[1..]);
                };
                let class = &p[1..close];
                let (neg, class) = match class.first() {
                    Some('!') | Some('^') => (true, &class[1..]),
                    _ => (false, class),
                };
                let mut hit = false;
                let mut i = 0;
                while i < class.len() {
                    if i + 2 < class.len() && class[i + 1] == '-' {
                        if class[i] <= t[0] && t[0] <= class[i + 2] {
                            hit = true;
                        }
                        i += 3;
                    } else {
                        if class[i] == t[0] {
                            hit = true;
                        }
                        i += 1;
                    }
                }
                hit != neg && m(&p[close + 1..], &t[1..])
            }
            '\\' if p.len() > 1 => !t.is_empty() && t[0] == p[1] && m(&p[2..], &t[1..]),
            c => !t.is_empty() && t[0] == c && m(&p[1..], &t[1..]),
        }
    }
    let p: Vec<char> = pattern.chars().collect();
    let t: Vec<char> = text.chars().collect();
    m(&p, &t)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fs() -> Vfs {
        let t = std::cell::Cell::new(0.0);
        Vfs::new(Box::new(move || {
            t.set(t.get() + 1.0);
            t.get()
        }))
    }

    #[test]
    fn basic_ops() {
        let mut v = fs();
        v.mkdir("/home/project/src", true).unwrap();
        v.write_file("/home/project/src/a.txt", b"hello", WriteOpts::overwrite()).unwrap();
        assert_eq!(v.read_file("/home/project/src/a.txt").unwrap(), b"hello");
        v.write_file("/home/project/src/a.txt", b" world", WriteOpts { append: true, ..Default::default() }).unwrap();
        assert_eq!(v.read_file("/home/project/src/a.txt").unwrap(), b"hello world");
        assert_eq!(v.readdir("/home/project").unwrap(), vec![("src".to_string(), FileType::Dir)]);
        assert_eq!(v.mkdir("/home/project", false), Err(Errno::EEXIST));
        assert_eq!(v.rmdir("/home/project/src"), Err(Errno::ENOTEMPTY));
        v.rename("/home/project/src/a.txt", "/home/project/b.txt").unwrap();
        assert!(v.exists("/home/project/b.txt"));
        assert!(!v.exists("/home/project/src/a.txt"));
        assert_eq!(v.rename("/home", "/home/project/x"), Err(Errno::EINVAL));
        v.rm("/home/project", true, false).unwrap();
        assert!(!v.exists("/home/project"));
        assert_eq!(v.total_bytes(), 0);
    }

    #[test]
    fn symlinks2() {
        let mut v = fs();
        v.mkdir("/a/b", true).unwrap();
        v.write_file("/a/b/f.js", b"x", WriteOpts::overwrite()).unwrap();
        v.mkdir("/nm/.bin", true).unwrap();
        v.symlink("../../a/b/f.js", "/nm/.bin/f").unwrap();
        assert_eq!(v.read_file("/nm/.bin/f").unwrap(), b"x");
        assert_eq!(v.realpath("/nm/.bin/f").unwrap(), "/a/b/f.js");
        assert_eq!(v.lstat("/nm/.bin/f").unwrap().file_type, FileType::Symlink);
        v.symlink("/a", "/lnk").unwrap();
        assert_eq!(v.realpath("/lnk/b/../b/f.js").unwrap(), "/a/b/f.js");
        v.symlink("/loop2", "/loop1").unwrap();
        v.symlink("/loop1", "/loop2").unwrap();
        assert_eq!(v.stat("/loop1").unwrap_err(), Errno::ELOOP);
    }

    #[test]
    fn tree_roundtrip() {
        let mut v = fs();
        let tree = serde_json::json!({
            "package.json": { "file": { "contents": "{}" } },
            "src": { "directory": { "index.js": { "file": { "contents": "console.log(1)" } } } },
            "l": { "file": { "symlink": "src/index.js" } }
        });
        assert_eq!(v.mount_tree("/p", &tree).unwrap(), 3);
        assert_eq!(v.read_file("/p/l").unwrap(), b"console.log(1)");
        let out = v.export_tree("/p", &[]).unwrap();
        assert_eq!(out, tree);
        let snap = v.snapshot("/p").unwrap();
        let mut w = fs();
        w.restore_snapshot("/q", &snap).unwrap();
        assert_eq!(w.export_tree("/q", &[]).unwrap(), tree);
    }

    #[test]
    fn globs() {
        assert!(glob_match("*.js", "a.js"));
        assert!(!glob_match("*.js", "a/b.js"));
        assert!(glob_match("**/*.js", "a/b.js"));
        assert!(glob_match("node_modules", "node_modules"));
        assert!(glob_match("[ab]?.txt", "bx.txt"));
        assert!(!glob_match("[!ab]?.txt", "bx.txt"));
    }
}
