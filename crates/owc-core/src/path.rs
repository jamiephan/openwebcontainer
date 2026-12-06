//! POSIX path helpers (all paths inside the container are POSIX).

/// Normalize an absolute or relative path lexically (resolves `.` and `..`, collapses slashes).
/// Relative paths stay relative; `..` that would escape a relative path are kept.
pub fn normalize(path: &str) -> String {
    let absolute = path.starts_with('/');
    let mut out: Vec<&str> = Vec::new();
    for comp in path.split('/') {
        match comp {
            "" | "." => {}
            ".." => {
                if let Some(last) = out.last() {
                    if *last != ".." {
                        out.pop();
                        continue;
                    }
                }
                if !absolute {
                    out.push("..");
                }
            }
            c => out.push(c),
        }
    }
    let joined = out.join("/");
    if absolute {
        format!("/{}", joined)
    } else if joined.is_empty() {
        ".".to_string()
    } else {
        joined
    }
}

/// Resolve `path` against `cwd` (which must be absolute) and normalize.
pub fn resolve(cwd: &str, path: &str) -> String {
    if path.starts_with('/') {
        normalize(path)
    } else if path.is_empty() {
        normalize(cwd)
    } else {
        normalize(&format!("{}/{}", cwd, path))
    }
}

pub fn join(a: &str, b: &str) -> String {
    if b.starts_with('/') {
        return normalize(b);
    }
    if a.is_empty() {
        return normalize(b);
    }
    normalize(&format!("{}/{}", a, b))
}

pub fn dirname(path: &str) -> String {
    let p = path.trim_end_matches('/');
    if p.is_empty() {
        return if path.starts_with('/') { "/".into() } else { ".".into() };
    }
    match p.rfind('/') {
        Some(0) => "/".into(),
        Some(i) => p[..i].to_string(),
        None => ".".into(),
    }
}

pub fn basename(path: &str) -> String {
    let p = path.trim_end_matches('/');
    match p.rfind('/') {
        Some(i) => p[i + 1..].to_string(),
        None => p.to_string(),
    }
}

pub fn extname(path: &str) -> String {
    let b = basename(path);
    match b.rfind('.') {
        Some(0) | None => String::new(),
        Some(i) => b[i..].to_string(),
    }
}

/// Split an absolute normalized path into its components.
pub fn components(path: &str) -> Vec<&str> {
    path.split('/').filter(|c| !c.is_empty() && *c != ".").collect()
}

/// Compute a relative path from `from` to `to` (both absolute).
pub fn relative(from: &str, to: &str) -> String {
    let f = normalize(from);
    let t = normalize(to);
    let fc = components(&f);
    let tc = components(&t);
    let mut i = 0;
    while i < fc.len() && i < tc.len() && fc[i] == tc[i] {
        i += 1;
    }
    let mut parts: Vec<&str> = Vec::new();
    for _ in i..fc.len() {
        parts.push("..");
    }
    parts.extend_from_slice(&tc[i..]);
    parts.join("/")
}

/// Replace a leading `$HOME` prefix with `~` for display.
pub fn tildify(path: &str, home: &str) -> String {
    if !home.is_empty() && home != "/" {
        if path == home {
            return "~".into();
        }
        if let Some(rest) = path.strip_prefix(home) {
            if rest.starts_with('/') {
                return format!("~{}", rest);
            }
        }
    }
    path.to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn norm() {
        assert_eq!(normalize("/a/b/../c/./d//"), "/a/c/d");
        assert_eq!(normalize("/../.."), "/");
        assert_eq!(normalize("a/../../b"), "../b");
        assert_eq!(normalize(""), ".");
        assert_eq!(resolve("/home/project", "src/../x.js"), "/home/project/x.js");
        assert_eq!(resolve("/home", "/etc"), "/etc");
        assert_eq!(dirname("/a/b"), "/a");
        assert_eq!(dirname("/a"), "/");
        assert_eq!(dirname("a"), ".");
        assert_eq!(basename("/a/b.js"), "b.js");
        assert_eq!(extname("/a/b.test.js"), ".js");
        assert_eq!(extname("/a/.bashrc"), "");
        assert_eq!(relative("/a/b/c", "/a/d"), "../../d");
        assert_eq!(tildify("/home/project/x", "/home/project"), "~/x");
    }
}
