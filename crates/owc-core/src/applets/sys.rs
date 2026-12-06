//! System & process applets: timeout, time, pgrep/pkill/pidof/killall, date, cal, uptime, free, …

use super::{opts_or_exit, run_child, spawn_child};
use crate::builtins::civil_from_days;
use crate::kernel::{Ctx, Kernel, Pid};
use futures::future::{select, Either};

const WDAY: [&str; 7] = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const MONTH: [&str; 12] = [
    "January",
    "February",
    "March",
    "April",
    "May",
    "June",
    "July",
    "August",
    "September",
    "October",
    "November",
    "December",
];

pub async fn arch(ctx: Ctx) -> i32 {
    ctx.out("x86_64\n");
    0
}

fn user(ctx: &Ctx) -> String {
    ctx.env.get("USER").or_else(|| ctx.env.get("LOGNAME")).cloned().unwrap_or_else(|| "user".into())
}

pub async fn logname(ctx: Ctx) -> i32 {
    ctx.out(&format!("{}\n", user(&ctx)));
    0
}

pub async fn groups(ctx: Ctx) -> i32 {
    ctx.out(&format!("{}\n", user(&ctx)));
    0
}

pub async fn tty(ctx: Ctx) -> i32 {
    let silent = ctx.argv.iter().any(|a| a == "-s" || a == "--silent" || a == "--quiet");
    if ctx.stdin.is_tty() {
        if !silent {
            ctx.out("/dev/pts/0\n");
        }
        0
    } else {
        if !silent {
            ctx.out("not a tty\n");
        }
        1
    }
}

pub async fn reset(ctx: Ctx) -> i32 {
    ctx.out("\x1bc\x1b[!p\x1b[?3;4l\x1b[4l\x1b>");
    0
}

pub async fn hostid(ctx: Ctx) -> i32 {
    ctx.out("007f0101\n");
    0
}

pub async fn mesg(ctx: Ctx) -> i32 {
    if ctx.argv.len() == 1 {
        ctx.out("is n\n");
        return 1;
    }
    0
}

fn boot_ms(k: &Kernel) -> f64 {
    let procs = k.0.procs.borrow();
    procs.values().map(|p| p.started).fold(k.host().now(), f64::min)
}

fn hms(ms: f64) -> (i64, i64, i64) {
    let secs = (ms / 1000.0) as i64;
    let rem = secs.rem_euclid(86400);
    (rem / 3600, (rem % 3600) / 60, rem % 60)
}

fn uptime_line(ctx: &Ctx) -> String {
    let now = ctx.k.host().now();
    let up = ((now - boot_ms(&ctx.k)) / 1000.0).max(0.0) as i64;
    let (h, m, s) = hms(now);
    let dur = if up >= 86400 {
        format!(
            "{} day{}, {:2}:{:02}",
            up / 86400,
            if up / 86400 == 1 { "" } else { "s" },
            (up % 86400) / 3600,
            (up % 3600) / 60
        )
    } else if up >= 3600 {
        format!("{:2}:{:02}", up / 3600, (up % 3600) / 60)
    } else {
        format!("{} min", up / 60)
    };
    format!(" {:02}:{:02}:{:02} up {},  1 user,  load average: 0.00, 0.00, 0.00", h, m, s, dur)
}

pub async fn uptime(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "ps", &[]);
    let now = ctx.k.host().now();
    let boot = boot_ms(&ctx.k);
    if o.has(&["s", "since"]) {
        let secs = (boot / 1000.0) as i64;
        let (y, mo, d) = civil_from_days(secs.div_euclid(86400));
        let (h, m, s) = hms(boot);
        ctx.out(&format!("{:04}-{:02}-{:02} {:02}:{:02}:{:02}\n", y, mo, d, h, m, s));
    } else if o.has(&["p", "pretty"]) {
        let up = ((now - boot) / 1000.0) as i64;
        let (d, h, m) = (up / 86400, (up % 86400) / 3600, (up % 3600) / 60);
        let mut parts = Vec::new();
        if d > 0 {
            parts.push(format!("{} day{}", d, if d == 1 { "" } else { "s" }));
        }
        if h > 0 {
            parts.push(format!("{} hour{}", h, if h == 1 { "" } else { "s" }));
        }
        parts.push(format!("{} minute{}", m, if m == 1 { "" } else { "s" }));
        ctx.out(&format!("up {}\n", parts.join(", ")));
    } else {
        ctx.out(&format!("{}\n", uptime_line(&ctx)));
    }
    0
}

pub async fn free(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "bkmghtw", &[]);
    const TOTAL: u64 = 4 << 30;
    let used = ctx.k.vfs().total_bytes();
    let human = o.has(&["h", "human"]);
    let div: u64 = if o.has(&["b", "bytes"]) {
        1
    } else if o.has(&["m", "mega"]) {
        1 << 20
    } else if o.has(&["g", "giga"]) {
        1 << 30
    } else {
        1 << 10
    };
    let f = |n: u64| if human { super::files::human_size(n) } else { (n / div).to_string() };
    let mut out = format!(
        "{:>15} {:>11} {:>11} {:>11} {:>11} {:>11}\n",
        "total", "used", "free", "shared", "buff/cache", "available"
    );
    out.push_str(&format!(
        "Mem:  {:>9} {:>11} {:>11} {:>11} {:>11} {:>11}\n",
        f(TOTAL),
        f(used),
        f(TOTAL - used),
        f(0),
        f(0),
        f(TOTAL - used)
    ));
    out.push_str(&format!("Swap: {:>9} {:>11} {:>11}\n", f(0), f(0), f(0)));
    if o.has(&["t", "total"]) {
        out.push_str(&format!("Total:{:>9} {:>11} {:>11}\n", f(TOTAL), f(used), f(TOTAL - used)));
    }
    ctx.out(&out);
    0
}

pub async fn usleep(ctx: Ctx) -> i32 {
    let us: f64 = ctx.argv.get(1).and_then(|v| v.parse().ok()).unwrap_or(1.0);
    ctx.k.host().sleep(us / 1000.0).await;
    0
}

/// Parse `1.5`, `2s`, `3m`, `1h`, `1d` into milliseconds.
fn duration_ms(s: &str) -> Option<f64> {
    let (num, mult) = match s.chars().last()? {
        's' => (&s[..s.len() - 1], 1000.0),
        'm' => (&s[..s.len() - 1], 60_000.0),
        'h' => (&s[..s.len() - 1], 3_600_000.0),
        'd' => (&s[..s.len() - 1], 86_400_000.0),
        _ => (s, 1000.0),
    };
    num.parse::<f64>().ok().filter(|n| *n >= 0.0).map(|n| n * mult)
}

fn sig_name(s: &str) -> String {
    let s = s.trim_start_matches('-');
    let up = s.to_uppercase();
    match up.as_str() {
        "1" => "SIGHUP".into(),
        "2" => "SIGINT".into(),
        "3" => "SIGQUIT".into(),
        "9" => "SIGKILL".into(),
        "10" => "SIGUSR1".into(),
        "12" => "SIGUSR2".into(),
        "15" => "SIGTERM".into(),
        _ if up.starts_with("SIG") => up,
        _ => format!("SIG{}", up),
    }
}

pub async fn timeout(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut sig = "SIGTERM".to_string();
    let mut kill_after: Option<f64> = None;
    let mut preserve = false;
    let mut i = 0;
    while i < args.len() && args[i].starts_with('-') && args[i] != "-" {
        let a = &args[i];
        match a.as_str() {
            "-s" | "--signal" => {
                i += 1;
                sig = sig_name(args.get(i).map(|s| s.as_str()).unwrap_or("TERM"));
            }
            "-k" | "--kill-after" => {
                i += 1;
                kill_after = args.get(i).and_then(|v| duration_ms(v));
            }
            "--preserve-status" => preserve = true,
            "--foreground" | "-f" | "-v" | "--verbose" => {}
            "--" => {
                i += 1;
                break;
            }
            _ if a.starts_with("--signal=") => sig = sig_name(&a[9..]),
            _ if a.starts_with("--kill-after=") => kill_after = duration_ms(&a[13..]),
            _ if a.starts_with("-s") => sig = sig_name(&a[2..]),
            _ => {
                ctx.err(&format!("timeout: invalid option -- '{}'\n", a));
                return 125;
            }
        }
        i += 1;
    }
    let Some(dur) = args.get(i).and_then(|d| duration_ms(d)) else {
        ctx.err("Usage: timeout [-s SIG] [-k DURATION] DURATION COMMAND [ARG]...\n");
        return 125;
    };
    let cmd = args[i + 1..].to_vec();
    if cmd.is_empty() {
        ctx.err("timeout: missing command\n");
        return 125;
    }
    let pid = match spawn_child(&ctx, cmd) {
        Ok(p) => p,
        Err(e) => {
            ctx.err(&format!("timeout: failed to run command '{}'\n", e));
            return 127;
        }
    };
    let Some(w) = ctx.k.wait(pid) else { return 125 };
    let cell = w.0.clone();
    if dur == 0.0 {
        return w.await;
    }
    match select(Box::pin(w), ctx.k.host().sleep(dur)).await {
        Either::Left((code, _)) => code,
        Either::Right((_, w)) => {
            let _ = ctx.k.signal_tree(pid, &sig);
            let code = match kill_after {
                Some(ka) => match select(w, ctx.k.host().sleep(ka)).await {
                    Either::Left((c, _)) => c,
                    Either::Right((_, w)) => {
                        let _ = ctx.k.signal_tree(pid, "SIGKILL");
                        w.await
                    }
                },
                None => {
                    if cell.code().is_none() && sig == "SIGKILL" {
                        w.await
                    } else {
                        cell.code().unwrap_or(128 + Kernel::signal_number(&sig))
                    }
                }
            };
            if preserve {
                code
            } else {
                124
            }
        }
    }
}

pub async fn nohup(ctx: Ctx) -> i32 {
    let mut args = ctx.argv[1..].to_vec();
    if ctx.name() == "nice" {
        if args.is_empty() {
            ctx.out("0\n");
            return 0;
        }
        if args[0] == "-n" {
            args.drain(..2.min(args.len()));
        } else if args[0].starts_with('-') && args[0][1..].parse::<i32>().is_ok() || args[0].starts_with("--adjustment")
        {
            args.remove(0);
        }
    }
    if args.first().map(|a| a == "--").unwrap_or(false) {
        args.remove(0);
    }
    if args.is_empty() {
        ctx.err(&format!("{}: missing operand\n", ctx.name()));
        return 125;
    }
    run_child(&ctx, args).await
}

pub async fn time(ctx: Ctx) -> i32 {
    let mut args = ctx.argv[1..].to_vec();
    let portable = args.first().map(|a| a == "-p").unwrap_or(false);
    if portable || args.first().map(|a| a == "-v").unwrap_or(false) {
        args.remove(0);
    }
    if args.is_empty() {
        return 0;
    }
    let start = ctx.k.host().now();
    let code = run_child(&ctx, args).await;
    let secs = (ctx.k.host().now() - start) / 1000.0;
    if portable {
        ctx.err(&format!("real {:.2}\nuser 0.00\nsys 0.00\n", secs));
    } else {
        ctx.err(&format!("\nreal\t{}m{:.3}s\nuser\t0m0.000s\nsys\t0m0.000s\n", (secs / 60.0) as u64, secs % 60.0));
    }
    code
}

struct ProcInfo {
    pid: Pid,
    pgid: Pid,
    argv: Vec<String>,
}

fn procs(ctx: &Ctx) -> Vec<ProcInfo> {
    let mut v: Vec<ProcInfo> =
        ctx.k.0.procs.borrow().values().map(|p| ProcInfo { pid: p.pid, pgid: p.pgid, argv: p.argv.clone() }).collect();
    v.sort_by_key(|p| p.pid);
    v
}

/// The program name of a process: the script for `node script.js`, otherwise argv[0]'s basename.
fn proc_name(p: &ProcInfo) -> String {
    p.argv.first().map(|a| crate::path::basename(a)).unwrap_or_default()
}

pub async fn pidof(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "sxo:", &[]);
    let omit: Vec<Pid> = o
        .vals(&["o"])
        .iter()
        .flat_map(|s| s.split(','))
        .filter_map(|s| if s == "%PPID" { None } else { s.parse().ok() })
        .collect();
    let mut found = Vec::new();
    for p in procs(&ctx) {
        if p.pid == ctx.pid || omit.contains(&p.pid) {
            continue;
        }
        let name = proc_name(&p);
        let script = p.argv.get(1).map(|a| crate::path::basename(a));
        if o.ops.iter().any(|n| *n == name || Some(n) == script.as_ref()) {
            found.push(p.pid);
        }
    }
    found.reverse();
    if o.has(&["s"]) {
        found.truncate(1);
    }
    if found.is_empty() {
        return 1;
    }
    ctx.out(&format!("{}\n", found.iter().map(|p| p.to_string()).collect::<Vec<_>>().join(" ")));
    0
}

pub async fn pgrep(ctx: Ctx) -> i32 {
    let is_kill = ctx.name() == "pkill";
    let mut args = ctx.argv[1..].to_vec();
    let mut sig = "SIGTERM".to_string();
    if is_kill {
        if let Some(pos) = args.iter().position(|a| {
            a.len() > 1
                && a.starts_with('-')
                && (a[1..].parse::<u32>().is_ok() || a[1..].chars().all(|c| c.is_ascii_uppercase()))
        }) {
            sig = sig_name(&args.remove(pos));
        }
    }
    let o = match super::Opts::parse(&args, "flaxnovicd:s:g:P:u:", &["signal", "delimiter"]) {
        Ok(o) => o,
        Err(e) => {
            ctx.err(&format!("{}: {}\n", ctx.name(), e));
            return 2;
        }
    };
    if let Some(s) = o.val(&["signal"]) {
        sig = sig_name(s);
    }
    let Some(pat) = o.ops.first() else {
        ctx.err(&format!("{}: no matching criteria specified\n", ctx.name()));
        return 2;
    };
    let full = o.has(&["f", "full"]);
    let exact = o.has(&["x", "exact"]);
    let invert = o.has(&["v", "inverse"]);
    let ci = o.has(&["i", "ignore-case"]);
    let re_src = if exact { format!("^(?:{})$", pat) } else { pat.clone() };
    let re = match regex_lite::Regex::new(&format!("{}{}", if ci { "(?i)" } else { "" }, super::ere_fixup(&re_src))) {
        Ok(r) => r,
        Err(e) => {
            ctx.err(&format!("{}: invalid pattern: {}\n", ctx.name(), e));
            return 2;
        }
    };
    let parent: Option<Pid> = o.val(&["P"]).and_then(|v| v.parse().ok());
    let pgroup: Option<Pid> = o.val(&["g"]).and_then(|v| v.parse().ok());
    let me = ctx.pid;
    let my_parent = ctx.k.0.procs.borrow().get(&me).map(|p| p.ppid);
    let mut hits: Vec<ProcInfo> = procs(&ctx)
        .into_iter()
        .filter(|p| p.pid != me && Some(p.pid) != my_parent)
        .filter(|p| {
            let subject = if full { p.argv.join(" ") } else { proc_name(p) };
            re.is_match(&subject) != invert
        })
        .filter(|p| pgroup.map(|g| p.pgid == g).unwrap_or(true))
        .filter(|p| {
            parent.map(|pp| ctx.k.0.procs.borrow().get(&p.pid).map(|x| x.ppid == pp).unwrap_or(false)).unwrap_or(true)
        })
        .collect();
    if o.has(&["n", "newest"]) {
        hits = hits.into_iter().last().into_iter().collect();
    } else if o.has(&["o", "oldest"]) {
        hits.truncate(1);
    }
    if o.has(&["c", "count"]) {
        ctx.out(&format!("{}\n", hits.len()));
        return if hits.is_empty() { 1 } else { 0 };
    }
    if hits.is_empty() {
        return 1;
    }
    if is_kill {
        for p in &hits {
            let _ = ctx.k.signal(p.pid, &sig);
        }
        return 0;
    }
    let delim = o.val(&["d", "delimiter"]).map(crate::shell::unescape).unwrap_or_else(|| "\n".into());
    let items: Vec<String> = hits
        .iter()
        .map(|p| {
            if o.has(&["a", "list-full"]) {
                format!("{} {}", p.pid, p.argv.join(" "))
            } else if o.has(&["l", "list-name"]) {
                format!("{} {}", p.pid, proc_name(p))
            } else {
                p.pid.to_string()
            }
        })
        .collect();
    ctx.out(&format!("{}\n", items.join(&delim)));
    0
}

pub async fn killall(ctx: Ctx) -> i32 {
    let mut sig = "SIGTERM".to_string();
    let mut names = Vec::new();
    let mut quiet = false;
    let mut i = 1;
    while i < ctx.argv.len() {
        let a = &ctx.argv[i];
        if a == "-s" || a == "--signal" {
            i += 1;
            sig = sig_name(ctx.argv.get(i).map(|s| s.as_str()).unwrap_or("TERM"));
        } else if a == "-q" || a == "--quiet" {
            quiet = true;
        } else if a == "-l" || a == "--list" {
            ctx.out("HUP INT QUIT ILL TRAP ABRT BUS FPE KILL USR1 SEGV USR2 PIPE ALRM TERM\n");
            return 0;
        } else if a.starts_with('-') && a.len() > 1 {
            sig = sig_name(a);
        } else {
            names.push(a.clone());
        }
        i += 1;
    }
    let mut status = 0;
    for n in &names {
        let mut hit = false;
        for p in procs(&ctx) {
            if p.pid != ctx.pid
                && (proc_name(&p) == *n || p.argv.get(1).map(|a| crate::path::basename(a) == *n).unwrap_or(false))
            {
                let _ = ctx.k.signal(p.pid, &sig);
                hit = true;
            }
        }
        if !hit {
            if !quiet {
                ctx.err(&format!("{}: no process found\n", n));
            }
            status = 1;
        }
    }
    status
}

fn days_from_civil(y: i64, m: u32, d: u32) -> i64 {
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = (m as i64 + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d as i64 - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146097 + doe - 719468
}

fn month_days(y: i64, m: u32) -> u32 {
    match m {
        2 if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 => 29,
        2 => 28,
        4 | 6 | 9 | 11 => 30,
        _ => 31,
    }
}

fn month_block(y: i64, m: u32, with_year: bool, today: Option<u32>, highlight: bool) -> Vec<String> {
    let title = if with_year { format!("{} {}", MONTH[m as usize - 1], y) } else { MONTH[m as usize - 1].to_string() };
    let pad = (20usize.saturating_sub(title.len())) / 2;
    let mut v = vec![format!("{:<20}", format!("{}{}", " ".repeat(pad), title)), "Su Mo Tu We Th Fr Sa".to_string()];
    let first_wd = (days_from_civil(y, m, 1) + 4).rem_euclid(7) as usize;
    let mut line = "   ".repeat(first_wd);
    let mut col = first_wd;
    for d in 1..=month_days(y, m) {
        let cell = if highlight && today == Some(d) { format!("\x1b[7m{:>2}\x1b[0m", d) } else { format!("{:>2}", d) };
        line.push_str(&cell);
        col += 1;
        if col == 7 {
            v.push(line);
            line = String::new();
            col = 0;
        } else {
            line.push(' ');
        }
    }
    if !line.is_empty() {
        v.push(line);
    }
    while v.len() < 8 {
        v.push(String::new());
    }
    v
}

pub async fn cal(ctx: Ctx) -> i32 {
    let o = opts_or_exit!(ctx, "y3", &[]);
    let now_days = (ctx.k.host().now() / 86_400_000.0).floor() as i64;
    let (ty, tm, td) = civil_from_days(now_days);
    let tty = ctx.stdout_is_tty();
    let nums: Vec<i64> = o.ops.iter().filter_map(|a| a.parse().ok()).collect();
    let (year, month) = match nums.len() {
        0 if o.has(&["y"]) => (ty, None),
        0 => (ty, Some(tm)),
        1 => (nums[0], None),
        _ => (nums[1], Some(nums[0] as u32)),
    };
    if !(1..=9999).contains(&year) || month.map(|m| !(1..=12).contains(&m)).unwrap_or(false) {
        ctx.err("cal: illegal month or year value\n");
        return 1;
    }
    let today = |y: i64, m: u32| if y == ty && m == tm { Some(td) } else { None };
    let mut out = String::new();
    let render_row = |out: &mut String, blocks: Vec<Vec<String>>| {
        for r in 0..8 {
            let line: Vec<String> = blocks.iter().map(|b| format!("{:<20}", b[r])).collect();
            let l = line.join("  ");
            out.push_str(l.trim_end());
            out.push('\n');
        }
    };
    match month {
        Some(m) if o.has(&["3"]) => {
            let prev = if m == 1 { (year - 1, 12) } else { (year, m - 1) };
            let next = if m == 12 { (year + 1, 1) } else { (year, m + 1) };
            let blocks =
                [prev, (year, m), next].iter().map(|(y, m)| month_block(*y, *m, true, today(*y, *m), tty)).collect();
            render_row(&mut out, blocks);
        }
        Some(m) => {
            let mut blk = month_block(year, m, true, today(year, m), tty);
            while blk.last().map(|l| l.is_empty()).unwrap_or(false) {
                blk.pop();
            }
            for l in blk {
                out.push_str(l.trim_end());
                out.push('\n');
            }
        }
        None => {
            let title = year.to_string();
            out.push_str(&format!("{}{}\n\n", " ".repeat((64 - title.len()) / 2), title));
            for q in 0..4 {
                let blocks =
                    (1..=3).map(|i| q * 3 + i).map(|m| month_block(year, m, false, today(year, m), tty)).collect();
                render_row(&mut out, blocks);
            }
        }
    }
    ctx.out(&out);
    0
}

pub async fn watch(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut interval = 2.0;
    let mut no_title = false;
    let mut i = 0;
    while i < args.len() && args[i].starts_with('-') {
        match args[i].as_str() {
            "-n" | "--interval" => {
                i += 1;
                interval = args.get(i).and_then(|v| v.parse().ok()).unwrap_or(2.0f64).max(0.1);
            }
            "-t" | "--no-title" => no_title = true,
            "--" => {
                i += 1;
                break;
            }
            a if a.starts_with("-n") => interval = a[2..].parse().unwrap_or(2.0f64).max(0.1),
            _ => {}
        }
        i += 1;
    }
    let cmd = args[i..].join(" ");
    if cmd.is_empty() {
        ctx.err("Usage: watch [-n SECONDS] [-t] COMMAND...\n");
        return 1;
    }
    loop {
        ctx.out("\x1b[H\x1b[2J");
        if !no_title {
            let (h, m, s) = hms(ctx.k.host().now());
            ctx.out(&format!("Every {:.1}s: {}    {:02}:{:02}:{:02}\n\n", interval, cmd, h, m, s));
        }
        run_child(&ctx, vec!["sh".into(), "-c".into(), cmd.clone()]).await;
        ctx.k.host().sleep(interval * 1000.0).await;
    }
}

/// Broken-down UTC time.
struct Tm {
    y: i64,
    mo: u32,
    d: u32,
    h: i64,
    mi: i64,
    s: i64,
    wd: usize,
    yd: i64,
    epoch: i64,
    nanos: i64,
}

fn tm_from_ms(ms: f64) -> Tm {
    let epoch = (ms / 1000.0).floor() as i64;
    let days = epoch.div_euclid(86400);
    let (y, mo, d) = civil_from_days(days);
    let rem = epoch.rem_euclid(86400);
    Tm {
        y,
        mo,
        d,
        h: rem / 3600,
        mi: (rem % 3600) / 60,
        s: rem % 60,
        wd: (days + 4).rem_euclid(7) as usize,
        yd: days - days_from_civil(y, 1, 1) + 1,
        epoch,
        nanos: ((ms - epoch as f64 * 1000.0) * 1e6) as i64,
    }
}

pub fn strftime(fmt: &str, ms: f64) -> String {
    let t = tm_from_ms(ms);
    let cs: Vec<char> = fmt.chars().collect();
    let mut out = String::new();
    let mut i = 0;
    while i < cs.len() {
        if cs[i] != '%' || i + 1 >= cs.len() {
            out.push(cs[i]);
            i += 1;
            continue;
        }
        i += 1;
        // flags: - (no pad), _ (space pad), 0 (zero pad), ^ (upper)
        let mut pad: Option<char> = None;
        let mut upper = false;
        while i < cs.len() && matches!(cs[i], '-' | '_' | '0' | '^' | '#') {
            match cs[i] {
                '-' => pad = Some('\0'),
                '_' => pad = Some(' '),
                '0' => pad = Some('0'),
                '^' => upper = true,
                _ => {}
            }
            i += 1;
        }
        if i >= cs.len() {
            break;
        }
        let num = |n: i64, w: usize, def: char| -> String {
            match pad.unwrap_or(def) {
                '\0' => n.to_string(),
                ' ' => format!("{:>w$}", n, w = w),
                _ => format!("{:0w$}", n, w = w),
            }
        };
        let h12 = if t.h % 12 == 0 { 12 } else { t.h % 12 };
        let s = match cs[i] {
            'Y' => t.y.to_string(),
            'C' => num(t.y / 100, 2, '0'),
            'y' => num(t.y % 100, 2, '0'),
            'm' => num(t.mo as i64, 2, '0'),
            'd' => num(t.d as i64, 2, '0'),
            'e' => num(t.d as i64, 2, ' '),
            'j' => num(t.yd, 3, '0'),
            'H' => num(t.h, 2, '0'),
            'k' => num(t.h, 2, ' '),
            'I' => num(h12, 2, '0'),
            'l' => num(h12, 2, ' '),
            'M' => num(t.mi, 2, '0'),
            'S' => num(t.s, 2, '0'),
            'N' => format!("{:09}", t.nanos),
            'p' => if t.h < 12 { "AM" } else { "PM" }.to_string(),
            'P' => if t.h < 12 { "am" } else { "pm" }.to_string(),
            'a' => WDAY[t.wd][..3].to_string(),
            'A' => WDAY[t.wd].to_string(),
            'b' | 'h' => MONTH[t.mo as usize - 1][..3].to_string(),
            'B' => MONTH[t.mo as usize - 1].to_string(),
            'u' => (if t.wd == 0 { 7 } else { t.wd }).to_string(),
            'w' => t.wd.to_string(),
            's' => t.epoch.to_string(),
            'Z' => "UTC".to_string(),
            'z' => "+0000".to_string(),
            'D' => format!("{:02}/{:02}/{:02}", t.mo, t.d, t.y % 100),
            'F' => format!("{:04}-{:02}-{:02}", t.y, t.mo, t.d),
            'T' => format!("{:02}:{:02}:{:02}", t.h, t.mi, t.s),
            'R' => format!("{:02}:{:02}", t.h, t.mi),
            'r' => format!("{:02}:{:02}:{:02} {}", h12, t.mi, t.s, if t.h < 12 { "AM" } else { "PM" }),
            'c' => format!(
                "{} {} {:>2} {:02}:{:02}:{:02} {}",
                &WDAY[t.wd][..3],
                &MONTH[t.mo as usize - 1][..3],
                t.d,
                t.h,
                t.mi,
                t.s,
                t.y
            ),
            'x' => format!("{:02}/{:02}/{:02}", t.mo, t.d, t.y % 100),
            'X' => format!("{:02}:{:02}:{:02}", t.h, t.mi, t.s),
            'U' => num((t.yd + 6 - t.wd as i64) / 7, 2, '0'),
            'W' => num((t.yd + 6 - ((t.wd as i64 + 6) % 7)) / 7, 2, '0'),
            'V' => {
                let wd = if t.wd == 0 { 7 } else { t.wd as i64 };
                let w = (t.yd - wd + 10) / 7;
                num(w.max(1), 2, '0')
            }
            'G' => t.y.to_string(),
            'n' => "\n".into(),
            't' => "\t".into(),
            '%' => "%".into(),
            other => format!("%{}", other),
        };
        out.push_str(&if upper { s.to_uppercase() } else { s });
        i += 1;
    }
    out
}

/// Parse `-d` strings: `@EPOCH`, `now`, `today`, `yesterday`, `tomorrow`, `YYYY-MM-DD[ T]HH:MM[:SS][Z]`,
/// and relative `N day(s)/hour(s)/minute(s)/second(s)/week(s) [ago]`.
fn parse_date(s: &str, now: f64) -> Option<f64> {
    let s = s.trim();
    if let Some(e) = s.strip_prefix('@') {
        return e.parse::<f64>().ok().map(|v| v * 1000.0);
    }
    let day = 86_400_000.0;
    let midnight = (now / day).floor() * day;
    match s {
        "now" | "" => return Some(now),
        "today" => return Some(now),
        "yesterday" => return Some(now - day),
        "tomorrow" => return Some(now + day),
        _ => {}
    }
    let words: Vec<&str> = s.split_whitespace().collect();
    if words.len() >= 2 {
        if let Ok(n) = words[0].trim_start_matches('+').parse::<f64>() {
            let unit = words[1].trim_end_matches('s');
            let mult = match unit {
                "second" | "sec" => 1000.0,
                "minute" | "min" => 60_000.0,
                "hour" => 3_600_000.0,
                "day" => day,
                "week" => 7.0 * day,
                "month" => 30.0 * day,
                "year" => 365.0 * day,
                _ => return None,
            };
            let sign = if words.get(2) == Some(&"ago") { -1.0 } else { 1.0 };
            return Some(now + sign * n * mult);
        }
    }
    let s = s.trim_end_matches('Z').replace('T', " ");
    let (date, time) = match s.split_once(' ') {
        Some((d, t)) => (d.to_string(), Some(t.to_string())),
        None => (s.clone(), None),
    };
    let dp: Vec<&str> = date.split(['-', '/']).collect();
    let base = if dp.len() == 3 {
        let (y, m, d): (i64, u32, u32) = (dp[0].parse().ok()?, dp[1].parse().ok()?, dp[2].parse().ok()?);
        days_from_civil(y, m, d) as f64 * day
    } else if date.contains(':') {
        // time only: today at HH:MM
        return parse_date(&format!("{} {}", strftime("%F", midnight), date), now);
    } else {
        return None;
    };
    let mut ms = base;
    if let Some(t) = time {
        let tp: Vec<&str> = t.split(':').collect();
        let h: f64 = tp.first()?.parse().ok()?;
        let m: f64 = tp.get(1).map(|v| v.parse().ok()).unwrap_or(Some(0.0))?;
        let sec: f64 = tp.get(2).map(|v| v.parse().ok()).unwrap_or(Some(0.0))?;
        ms += ((h * 60.0 + m) * 60.0 + sec) * 1000.0;
    }
    Some(ms)
}

pub async fn date(ctx: Ctx) -> i32 {
    let args = &ctx.argv[1..];
    let mut ms = ctx.k.host().now();
    let mut fmt: Option<String> = None;
    let mut i = 0;
    while i < args.len() {
        let a = &args[i];
        if let Some(f) = a.strip_prefix('+') {
            fmt = Some(f.to_string());
        } else if a == "-u" || a == "--utc" || a == "--universal" {
        } else if a == "-d" || a == "--date" {
            i += 1;
            match args.get(i).and_then(|s| parse_date(s, ms)) {
                Some(v) => ms = v,
                None => {
                    ctx.err(&format!("date: invalid date '{}'\n", args.get(i).cloned().unwrap_or_default()));
                    return 1;
                }
            }
        } else if let Some(d) = a.strip_prefix("--date=").or_else(|| a.strip_prefix("-d").filter(|s| !s.is_empty())) {
            match parse_date(d, ms) {
                Some(v) => ms = v,
                None => {
                    ctx.err(&format!("date: invalid date '{}'\n", d));
                    return 1;
                }
            }
        } else if a == "-r" || a == "--reference" {
            i += 1;
            let f = args.get(i).cloned().unwrap_or_default();
            match ctx.k.vfs().stat(&ctx.abs(&f)) {
                Ok(s) => ms = s.mtime_ms,
                Err(_) => {
                    ctx.err(&format!("date: {}: No such file or directory\n", f));
                    return 1;
                }
            }
        } else if a == "-R" || a == "--rfc-email" || a == "--rfc-2822" {
            fmt = Some("%a, %d %b %Y %H:%M:%S +0000".into());
        } else if a == "-I" || a.starts_with("--iso-8601") || a.starts_with("-I") {
            let spec = a
                .split_once('=')
                .map(|(_, v)| v)
                .or_else(|| a.strip_prefix("-I").filter(|s| !s.is_empty()))
                .unwrap_or("date");
            fmt = Some(
                match spec {
                    "hours" => "%Y-%m-%dT%H+00:00",
                    "minutes" => "%Y-%m-%dT%H:%M+00:00",
                    "seconds" => "%Y-%m-%dT%H:%M:%S+00:00",
                    "ns" => "%Y-%m-%dT%H:%M:%S,%N+00:00",
                    _ => "%Y-%m-%d",
                }
                .into(),
            );
        } else if a == "-s" || a == "--set" {
            ctx.err("date: cannot set date: Operation not permitted\n");
            return 1;
        } else {
            ctx.err(&format!("date: invalid argument '{}'\n", a));
            return 1;
        }
        i += 1;
    }
    let f = fmt.unwrap_or_else(|| "%a %b %e %H:%M:%S %Z %Y".into());
    ctx.out(&format!("{}\n", strftime(&f, ms)));
    0
}

pub async fn getconf(ctx: Ctx) -> i32 {
    let Some(name) = ctx.argv.iter().skip(1).find(|a| !a.starts_with('-')) else {
        ctx.err("Usage: getconf NAME\n");
        return 1;
    };
    let v = match name.as_str() {
        "ARG_MAX" => "2097152",
        "PAGESIZE" | "PAGE_SIZE" => "4096",
        "_NPROCESSORS_ONLN" | "_NPROCESSORS_CONF" => "4",
        "CLK_TCK" => "100",
        "PATH_MAX" => "4096",
        "NAME_MAX" => "255",
        "LONG_BIT" => "64",
        "OPEN_MAX" => "1024",
        "CHILD_MAX" => "4096",
        "HOST_NAME_MAX" => "64",
        "LINE_MAX" => "2048",
        "UINT_MAX" => "4294967295",
        "INT_MAX" => "2147483647",
        "GNU_LIBC_VERSION" => "glibc 2.41",
        _ => {
            ctx.err(&format!("getconf: Unrecognized variable '{}'\n", name));
            return 1;
        }
    };
    ctx.out(&format!("{}\n", v));
    0
}

pub async fn who(ctx: Ctx) -> i32 {
    let u = user(&ctx);
    let boot = boot_ms(&ctx.k);
    let when = strftime("%Y-%m-%d %H:%M", boot);
    match ctx.name() {
        "users" => ctx.out(&format!("{}\n", u)),
        "w" => {
            ctx.out(&format!(
                "{}\nUSER     TTY      FROM             LOGIN@   IDLE   JCPU   PCPU WHAT\n{:<8} pts/0    -                {}    0.00s  0.00s  0.00s {}\n",
                uptime_line(&ctx),
                u,
                strftime("%H:%M", boot),
                ctx.env.get("SHELL").map(|s| crate::path::basename(s)).unwrap_or_else(|| "jsh".into())
            ));
        }
        _ => {
            if ctx.argv.iter().any(|a| a == "-b" || a == "--boot") {
                ctx.out(&format!("         system boot  {}\n", when));
            } else {
                ctx.out(&format!("{:<8} pts/0        {}\n", u, when));
            }
        }
    }
    0
}
