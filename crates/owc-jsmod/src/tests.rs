use super::*;

// ------------------------------------------------------------------ helpers

fn specs(src: &str) -> Vec<(ImportKind, String)> {
    analyze_esm(src)
        .unwrap_or_else(|e| panic!("lex error {e:?} for {src:?}"))
        .imports
        .into_iter()
        .map(|r| (r.kind, r.specifier))
        .collect()
}

fn names(src: &str) -> Vec<String> {
    specs(src).into_iter().map(|(_, s)| s).collect()
}

use ImportKind::{DynamicLiteral as D, ExportFrom as E, Static as S};

fn v(items: &[(ImportKind, &str)]) -> Vec<(ImportKind, String)> {
    items.iter().map(|(k, s)| (*k, s.to_string())).collect()
}

fn rw(src: &str) -> String {
    rewrite_esm(src, &mut |s, _| Some(format!("/r/{s}"))).unwrap()
}

fn cjs(src: &str) -> (Vec<String>, Vec<String>) {
    let r = analyze_cjs(src);
    (r.exports, r.reexports)
}

fn sv(x: &[&str]) -> Vec<String> {
    x.iter().map(|s| s.to_string()).collect()
}

fn tla(src: &str) -> bool {
    analyze_esm(src).unwrap().has_top_level_await
}

// ------------------------------------------------------------- import forms

#[test]
fn all_static_import_forms() {
    let src = r#"
import x from 'a';
import * as ns from "b";
import {a, b as c, "str" as d, default as e} from 'c';
import x2, {y} from 'd';
import x3, * as ns2 from 'e';
import 'f';
import "g";
import defer * as lazy from 'h';
import source wasm from 'i';
import {} from 'j';
import from from 'k';
import { from } from 'l';
import { "a-b" as ab, 'c}d' as cd } from 'm';
"#;
    assert_eq!(
        specs(src),
        v(&[
            (S, "a"),
            (S, "b"),
            (S, "c"),
            (S, "d"),
            (S, "e"),
            (S, "f"),
            (S, "g"),
            (S, "h"),
            (S, "i"),
            (S, "j"),
            (S, "k"),
            (S, "l"),
            (S, "m"),
        ])
    );
    let a = analyze_esm(src).unwrap();
    assert!(a.has_module_syntax);
    assert!(!a.has_dynamic_import);
    assert!(!a.has_import_meta);
}

#[test]
fn all_export_forms() {
    let src = r#"
export * from 'a';
export * as ns from "b";
export * as "string name" from 'b2';
export {a as b, c} from 'c';
export { "x" as y } from 'd';
export { x };
export { x as default, y as "z" };
export default function () {}
export const k = 1, l = 2;
export let m;
export var n;
export function f() {}
export async function g() {}
export function* h() {}
export class C {}
export default class {}
"#;
    assert_eq!(specs(src), v(&[(E, "a"), (E, "b"), (E, "b2"), (E, "c"), (E, "d")]));
    for s in [
        "export { x }",
        "export default 1",
        "export const a = 1",
        "export let a",
        "export var a",
        "export function f() {}",
        "export async function f() {}",
        "export class A {}",
        "export {}",
    ] {
        let a = analyze_esm(s).unwrap();
        assert!(a.has_module_syntax, "{s}");
        assert!(a.imports.is_empty(), "{s}");
    }
}

#[test]
fn minified_forms() {
    let src = r#"import{a as b}from"./x.js";export{c as d}from"./y.js";import*as e from"./z.js";import"./w.js";export*from"./v.js";import f,{g}from'./u.js';const h=import("./t.js")"#;
    assert_eq!(
        specs(src),
        v(&[(S, "./x.js"), (E, "./y.js"), (S, "./z.js"), (S, "./w.js"), (E, "./v.js"), (S, "./u.js"), (D, "./t.js")])
    );
}

#[test]
fn comments_and_newlines_between_tokens() {
    let src = "import /* a */ x /* b */ , /* c */ { y // d\n } // e\n from // f\n 'a' /* g */ ;\n\
               export /* h */ * /* i */ as /* j */ ns /* k */ from /* l */ 'b';\n\
               import\n'c'\nexport\n{\nz\n}\nfrom\n'd'\n\
               import { a /* it's } */ } from 'e'";
    assert_eq!(specs(src), v(&[(S, "a"), (E, "b"), (S, "c"), (E, "d"), (S, "e")]));
}

#[test]
fn import_attributes_are_skipped() {
    let src = "import j from './x.json' with { type: 'json' };\n\
               import k from './y.json' assert { type: \"json\" };\n\
               export { default as l } from './z.json' with { type: 'json' };\n\
               const m = await import('./w.json', { with: { type: 'json' } });\n\
               import n from 'n';";
    assert_eq!(specs(src), v(&[(S, "./x.json"), (S, "./y.json"), (E, "./z.json"), (D, "./w.json"), (S, "n")]));
    let out = rw(src);
    assert!(out.contains("import j from \"/r/./x.json\" with { type: 'json' };"));
    assert!(out.contains("assert { type: \"json\" }"));
    assert!(out.contains("__owc_import(import.meta.url, './w.json', { with: { type: 'json' } })"));
}

#[test]
fn specifier_escapes_and_offsets() {
    let src = r#"import a from '\x41B\u{43}\'';import b from "d\"e";import 'f\
g';"#;
    let a = analyze_esm(src).unwrap();
    assert_eq!(a.imports.iter().map(|r| r.specifier.as_str()).collect::<Vec<_>>(), vec!["ABC'", "d\"e", "fg"]);
    for r in &a.imports {
        let q = src.as_bytes()[r.start];
        assert!(q == b'\'' || q == b'"');
        assert_eq!(src.as_bytes()[r.end - 1], q);
    }
    // byte offsets after non-ASCII text
    let src = "const é = 'ü'; import x from 'ñ';";
    let a = analyze_esm(src).unwrap();
    assert_eq!(&src[a.imports[0].start..a.imports[0].end], "'ñ'");
    assert_eq!(a.imports[0].specifier, "ñ");
}

#[test]
fn dynamic_imports() {
    let src = "import('a'); import(\"b\"); import(`c`); import(`d${x}`); import(e); import('f' + g); \
               import ( /* c */ 'h' /* d */ ); import\n(\n'i'\n); import('j', { with: {} });";
    assert_eq!(specs(src), v(&[(D, "a"), (D, "b"), (D, "c"), (D, "h"), (D, "i"), (D, "j")]));
    let a = analyze_esm(src).unwrap();
    assert!(a.has_dynamic_import);
    assert!(!a.has_module_syntax);
    // dynamic import inside functions / nested expressions / templates
    let src = "function f() { return import('a').then(m => import('b')) }\n\
               const t = `x${ await import('c') }y${ `${import('d')}` }`;";
    assert_eq!(names(src), sv(&["a", "b", "c", "d"]));
}

#[test]
fn phase_imports() {
    let src = "import.defer('a'); import.source('b'); import.meta.url";
    let a = analyze_esm(src).unwrap();
    assert_eq!(names(src), sv(&["a", "b"]));
    assert!(a.has_dynamic_import && a.has_import_meta);
    let out = rw(src);
    assert_eq!(out, "__owc_import(import.meta.url, 'a'); import.source('b'); __owc_meta(import.meta).url");
}

#[test]
fn import_meta() {
    for src in
        ["import.meta.url", "import . meta", "import/* x */./* y */meta", "import\n.\nmeta", "x = {...import.meta.env}"]
    {
        let a = analyze_esm(src).unwrap();
        assert!(a.has_import_meta, "{src}");
        assert!(a.has_module_syntax, "{src}");
        assert!(a.imports.is_empty());
    }
    for src in ["a.import.meta", "import.metax", "'import.meta'", "// import.meta", "a?.import.meta"] {
        let a = analyze_esm(src).unwrap();
        assert!(!a.has_import_meta, "{src}");
    }
}

// ------------------------------------------------------- lexing robustness

#[test]
fn strings_comments_regex_templates_hide_keywords() {
    let src = r#"
const s1 = "import x from 'no1'";
const s2 = 'export * from "no2"';
// import 'no3'
/* import('no4') export {} */
const re = /import\('no5'\)/g;
const re2 = /[/]import('no6')/;
const t = `import('no7') ${ 'x' } export * from 'no8'`;
const t2 = `${ `import('no9')` }`;
const t3 = `${ import('yes1') }`;
import 'yes2';
"#;
    assert_eq!(names(src), sv(&["yes1", "yes2"]));
}

#[test]
fn regex_vs_division() {
    let cases: &[(&str, &[&str])] = &[
        ("a = b / c; import('x') / 2", &["x"]),
        ("a = b / c / import('x')", &["x"]),
        ("a = (b) / 2; import('x'); c = d / 3", &["x"]),
        ("if (a) /import('no')/.test(b); import('x')", &["x"]),
        ("while (a) /import('no')/.exec(b); import('x')", &["x"]),
        ("for (;;) /import('no')/.exec(b); import('x')", &["x"]),
        ("function f() { return /import('no')/ }; import('x')", &["x"]),
        ("x = typeof /import('no')/; import('x')", &["x"]),
        ("x = y instanceof /import('no')/; import('x')", &["x"]),
        ("throw /import('no')/; import('x')", &["x"]),
        ("x = a ? /import('no')/ : /import('no2')/; import('x')", &["x"]),
        ("x = [/import('no')/, /a/]; import('x')", &["x"]),
        ("x = {}/2; import('x')/2", &["x"]),
        ("{}\n/import('no')/.test(a); import('x')", &["x"]),
        ("function f() {}\n/import('no')/.test(a); import('x')", &["x"]),
        ("x = () => {}\n/import('no')/; import('x')", &["x"]),
        ("x = a++ / 2; y = b-- / 3; import('x')", &["x"]),
        ("x = 1. / 2; import('x')", &["x"]),
        ("x = 1_000 / 2 / 3; y = '/'; import('x')", &["x"]),
        ("x = 0x1F / 2; y = '/'; import('x')", &["x"]),
        ("x = .5 / 2; y = '/'; import('x')", &["x"]),
        ("x = 1e-5 / 2; y = '/'; import('x')", &["x"]),
        ("x = 10n / 2n; y = '/'; import('x')", &["x"]),
        ("x = a[0] / 2; y = '/'; import('x')", &["x"]),
        ("x = `a` / 2; y = '/'; import('x')", &["x"]),
        ("x = 'a' / 2; y = '/'; import('x')", &["x"]),
        ("x = /a/ / 2; y = '/'; import('x')", &["x"]),
        ("x = /a/g / 2; y = '/'; import('x')", &["x"]),
        ("x = a / /re/; import('x')", &["x"]),
        ("x = /[/\\]]/; import('x')", &["x"]),
        ("x = /\\/import('no')/; import('x')", &["x"]),
        ("x = this.#p / 2; y = '/'; import('x')", &["x"]),
        ("label: while (true) { if (a) break\n/import('no')/.test(b) }; import('x')", &["x"]),
        ("label: while (true) { if (a) continue label\n/import('no')/.test(b) }; import('x')", &["x"]),
        ("for (const of of /import('no')/.exec(a)) {} import('x')", &["x"]),
        ("const of = 4; x = of / 2; y = '/'; import('x')", &["x"]),
        ("for (x of /import('no')/.exec(a)) {} import('x')", &["x"]),
        ("x = a.return / 2; y = '/'; import('x')", &["x"]),
        ("class A { m() {} }\n/import('no')/.test(a); import('x')", &["x"]),
        ("x = cond ? .5 : 1; y = a?.b / 2; z = '/'; import('x')", &["x"]),
    ];
    for (src, exp) in cases {
        assert_eq!(names(src), sv(exp), "{src}");
    }
}

#[test]
fn keyword_as_property_or_method() {
    let cases: &[(&str, &[&str])] = &[
        ("a.import('no')", &[]),
        ("a?.import('no')", &[]),
        ("a\n.import('no')", &[]),
        ("a. /* c */ import('no')", &[]),
        ("x = { import: 1, export: 2 }", &[]),
        ("x = { import : 1 }", &[]),
        ("const { import: i } = y", &[]),
        ("class A { import() { return 1 } }", &[]),
        ("class A { static import(x) { return x } }", &[]),
        ("class A { async import(x) {} }", &[]),
        ("class A { *import(x) {} }", &[]),
        ("class A { get import() {} }", &[]),
        ("x = { import(a) { return a } }", &[]),
        ("x = { async import() {} }", &[]),
        ("x = { import() {}, b: import('yes') }", &["yes"]),
        ("class A { m() { return import('yes') } }", &["yes"]),
        ("a.export = 1; exports.import = 2", &[]),
        ("this.#import('no')", &[]),
        ("x = [...import('yes')]", &["yes"]),
    ];
    for (src, exp) in cases {
        let a = analyze_esm(src).unwrap();
        assert_eq!(a.imports.iter().map(|r| r.specifier.clone()).collect::<Vec<_>>(), sv(exp), "{src}");
        assert_eq!(a.has_dynamic_import, !exp.is_empty(), "{src}");
        assert!(!a.has_module_syntax, "{src}");
        // rewriting must leave non-import uses alone
        let out = rw(src);
        assert_eq!(out.matches("__owc_import").count(), exp.len(), "{src} => {out}");
    }
}

#[test]
fn unicode_identifiers_and_whitespace() {
    let src = "const é = 1, ಠ_ಠ = 2, x\u{2028}= 3; y = é / ಠ_ಠ / 2; z = '/'; \u{a0}import('a');\u{feff}import 'b'";
    assert_eq!(specs(src), v(&[(D, "a"), (S, "b")]));
    // identifier containing "import" is not the keyword
    assert_eq!(names("const éimport = 1; ximport('a'); import_('b'); $import('c')"), sv(&[]));
    // unicode escape in identifier
    assert_eq!(names("const \\u0061import = 1; \\u{62}('x')"), sv(&[]));
}

#[test]
fn hashbang() {
    let src = "#!/usr/bin/env node\nimport 'a'";
    assert_eq!(names(src), sv(&["a"]));
    assert_eq!(names("#!/usr/bin/env node import('x')"), sv(&[]));
}

#[test]
fn nested_templates_and_braces() {
    let src = "const a = `x${ {a: `y${ `z${ {b: 1}.b }` }`}.a }w`; import('q'); const b = `${'}'}`; import('r');";
    assert_eq!(names(src), sv(&["q", "r"]));
    let src = "x = `a\\`${ '`' }` + import('s')";
    assert_eq!(names(src), sv(&["s"]));
}

#[test]
fn lex_errors() {
    for src in ["'abc", "\"abc\ndef\"", "`abc", "`${", "(", "{", ")", "}", "/* abc", "x = /abc", "import 'a"] {
        let e = analyze_esm(src);
        assert!(e.is_err(), "{src}");
        assert!(!detect_module_syntax(src));
    }
    let e = analyze_esm("import 'a'; x = 'unterminated").unwrap_err();
    assert_eq!(e.offset, 16);
}

#[test]
fn top_level_await() {
    let yes = [
        "await x",
        "const a = await fetch('x')",
        "for await (const x of y) {}",
        "if (a) { await b }",
        "try { await x } catch {}",
        "{ await x }",
        "const f = async () => 1, g = await h",
        "const f = async () => { await x }; await y",
        "x = [a => a, await b]",
        "await import('a')",
        "export default await x",
        "label: { await 1 }",
    ];
    for s in yes {
        assert!(tla(s), "{s}");
    }
    let no = [
        "async function f() { await x }",
        "const f = async () => await x",
        "const f = async x => (await x)",
        "const f = async () => { await x }",
        "class A { async m() { await x } }",
        "x = { async m() { await 1 } }",
        "x = { async *[Symbol.asyncIterator]() { await 1 } }",
        "x = a.await",
        "x = { await: 1 }",
        "async function f() { for await (const x of y) {} }",
        "const f = async function () { await 1 }",
        "x = async (a, b) => { if (a) { await b } }",
        "class A { static { } m = async () => await 1 }",
        "'await x'",
        "// await x",
    ];
    for s in no {
        assert!(!tla(s), "{s}");
    }
}

#[test]
fn large_nesting_is_fine() {
    let src = format!("{}import('a'){}", "(".repeat(5000), ")".repeat(5000));
    assert_eq!(names(&src), sv(&["a"]));
    let src = format!("{}x{}", "`${".repeat(3000), "}`".repeat(3000));
    assert!(analyze_esm(&src).is_ok());
}

// ------------------------------------------------------------------ rewrite

#[test]
fn rewrite_static_specifiers() {
    let src = "import a from 'react';\nimport {b} from \"./b.js\";\nexport * from 'c';\nimport 'keep';\n";
    let mut seen = vec![];
    let out = rewrite_esm(src, &mut |s, k| {
        seen.push((k, s.to_string()));
        if s == "keep" {
            None
        } else {
            Some(format!("/node_modules/{s}"))
        }
    })
    .unwrap();
    assert_eq!(
        out,
        "import a from \"/node_modules/react\";\nimport {b} from \"/node_modules/./b.js\";\nexport * from \"/node_modules/c\";\nimport 'keep';\n"
    );
    assert_eq!(seen, v(&[(S, "react"), (S, "./b.js"), (E, "c"), (S, "keep")]));
}

#[test]
fn rewrite_json_escaping() {
    let out = rewrite_esm("import 'a'", &mut |_, _| Some("q\"b\\s\nn\u{1}é".into())).unwrap();
    assert_eq!(out, "import \"q\\\"b\\\\s\\nn\\u0001é\"");
}

#[test]
fn rewrite_dynamic_and_meta() {
    assert_eq!(rw("import(foo, opts)"), "__owc_import(import.meta.url, foo, opts)");
    assert_eq!(rw("import('x')"), "__owc_import(import.meta.url, 'x')");
    assert_eq!(rw("await import ( /*c*/ x )"), "await __owc_import (import.meta.url,  /*c*/ x )");
    assert_eq!(rw("import.meta.url"), "__owc_meta(import.meta).url");
    assert_eq!(rw("import /*a*/ . /*b*/ meta"), "__owc_meta(import /*a*/ . /*b*/ meta)");
    assert_eq!(
        rw("import(import.meta.resolve('a'))"),
        "__owc_import(import.meta.url, __owc_meta(import.meta).resolve('a'))"
    );
    assert_eq!(rw("new URL('./x', import.meta.url)"), "new URL('./x', __owc_meta(import.meta).url)");
    assert_eq!(rw("const {a} = {...import.meta.env}"), "const {a} = {...__owc_meta(import.meta).env}");
    assert_eq!(rw("x.import('a'); class A { import() {} }"), "x.import('a'); class A { import() {} }");
    assert_eq!(rw("`${import('a')}`"), "`${__owc_import(import.meta.url, 'a')}`");
}

#[test]
fn rewrite_preserves_lines() {
    let src =
        "import x\nfrom\n'a'\nimport(\n// c\n'b'\n)\nimport\n.\nmeta\nimport 'c\\\nd'; x()\nimport.defer\n// c\n('e')";
    let out = rw(src);
    assert_eq!(out.matches('\n').count(), src.matches('\n').count(), "{out}");
    assert!(out.contains("\"/r/a\""));
    assert!(out.contains("\"/r/cd\"/*\n*/; x()"));
    // every original line keeps its line number
    for (i, l) in src.lines().enumerate() {
        if l.contains("x()") {
            assert!(out.lines().nth(i).unwrap().contains("x()"));
        }
    }
}

#[test]
fn rewrite_crlf_line_continuation() {
    let src = "import 'a\\\r\nb';\r\nfoo()";
    let out = rw(src);
    assert_eq!(out, "import \"/r/ab\"/*\r\n*/;\r\nfoo()");
}

#[test]
fn rewrite_error_propagates() {
    assert!(rewrite_esm("import 'a", &mut |_, _| None).is_err());
}

#[test]
fn rewrite_cjs_forms() {
    assert_eq!(rewrite_cjs("#!/usr/bin/env node\nrequire('x')"), "///usr/bin/env node\nrequire('x')");
    assert_eq!(rewrite_cjs("#!node"), "//node");
    assert_eq!(
        rewrite_cjs("const m = import('x'); a.import('y'); import.meta.url; s = \"import('z')\""),
        "const m = __owc_import(__filename, 'x'); a.import('y'); import.meta.url; s = \"import('z')\""
    );
    assert_eq!(
        rewrite_cjs("#!x\nmodule.exports = () => import(name)"),
        "//x\nmodule.exports = () => __owc_import(__filename, name)"
    );
    // unlexable source: only the hashbang is touched
    assert_eq!(rewrite_cjs("#!x\nimport('a'); 'unterminated"), "//x\nimport('a'); 'unterminated");
    assert_eq!(rewrite_cjs(""), "");
}

// ---------------------------------------------------------- module detection

#[test]
fn detect_module_syntax_cases() {
    let yes = [
        "import x from 'y'",
        "import 'y'",
        "import {a} from 'y'",
        "import * as a from 'y'",
        "export default 1",
        "export const a = 1",
        "export { a }",
        "export * from 'a'",
        "const u = import.meta.url",
        "\n\n  // comment\n  export function f() {}",
        "#!/usr/bin/env node\nimport 'a'",
        "\u{feff}import 'a'",
    ];
    for s in yes {
        assert!(detect_module_syntax(s), "{s}");
    }
    let no = [
        "module.exports = 1",
        "const x = require('y'); import('z')",
        "exports.a = 1",
        "var exportsFoo = 1; importScripts('x')",
        "const s = \"import x from 'y'\"",
        "// import x from 'y'",
        "function f() { const export_ = 1 }",
        "x.import('a'); y.export = 2",
        "",
        "'unterminated",
    ];
    for s in no {
        assert!(!detect_module_syntax(s), "{s}");
    }
}

// --------------------------------------------------------------------- CJS

#[test]
fn cjs_member_assignments() {
    let (e, r) =
        cjs("exports.a = 1; module.exports.b = 2; exports['c'] = 3; module.exports[\"d\"] = 4; exports . e = 5;\n\
                      exports /* c */ . /* d */ f = 6; exports.a = 7;");
    assert_eq!(e, sv(&["a", "b", "c", "d", "e", "f"]));
    assert!(r.is_empty());
    // not assignments / not exports
    let (e, _) = cjs("exports.a; foo.exports.c = 1; myexports.d = 1; exports[e] = 1; x = exports.f");
    assert!(e.is_empty(), "{e:?}");
    // (sic) cjs-module-lexer only checks for a following `=`
    assert_eq!(cjs("exports.b == 1").0, sv(&["b"]));
}

#[test]
fn cjs_define_property() {
    let src = r#"
Object.defineProperty(exports, '__esModule', { value: true });
Object.defineProperty(exports, "a", { enumerable: true, get: function () { return x; } });
Object.defineProperty(exports, 'b', { enumerable: true, get: function get() { return q.p; } });
Object.defineProperty(exports, 'c', { enumerable: true, get() { return x['c']; } });
Object.defineProperty(module.exports, 'd', { value: 1 });
Object.defineProperty(exports, 'e', { get: () => x });
Object.defineProperty(exports, 'f', { enumerable: false, value: 1 });
Object.defineProperty(exports, 'g', { get () { return compute(); } });
"#;
    let (e, _) = cjs(src);
    // 'e' (arrow getter), 'f' (enumerable: false) and 'g' (non-identifier return) are unsafe getters
    assert_eq!(e, sv(&["__esModule", "a", "b", "c", "d"]));
    // an unsafe getter suppresses a name even when also assigned
    let (e, _) = cjs("exports.x = 1; Object.defineProperty(exports, 'x', { get: function () { return a(); } })");
    assert!(e.is_empty());
    let (e, _) = cjs("exports.__esModule = true;");
    assert_eq!(e, sv(&["__esModule"]));
}

#[test]
fn cjs_module_exports_literal() {
    let (e, r) = cjs("module.exports = { a, b: c, 'd': e, \"f\": g, ...require('x'), h };");
    assert_eq!(e, sv(&["a", "b", "d", "f", "h"]));
    assert_eq!(r, sv(&["x"]));
    // stops at the first unrecognized property form
    let (e, _) = cjs("module.exports = { a, b: c.d, e };");
    assert_eq!(e, sv(&["a", "b"]));
    let (e, _) = cjs("module.exports = { a, b: function () {}, e };");
    assert_eq!(e, sv(&["a", "b"]));
    let (e, _) = cjs("module.exports = { a, [b]: c, d };");
    assert_eq!(e, sv(&["a"]));
    let (e, _) = cjs("module.exports = { a, ...b, c };");
    assert_eq!(e, sv(&["a", "c"]));
}

#[test]
fn cjs_reexports() {
    assert_eq!(cjs("module.exports = require('./x')"), (sv(&[]), sv(&["./x"])));
    assert_eq!(cjs("module.exports = require(\"./x\");"), (sv(&[]), sv(&["./x"])));
    // the last module.exports assignment wins
    assert_eq!(cjs("module.exports = require('a'); module.exports = require('b')"), (sv(&[]), sv(&["b"])));
    assert_eq!(cjs("module.exports = require('a'); module.exports = { x }"), (sv(&["x"]), sv(&[])));
    // TypeScript / tslib
    let src = r#""use strict";
var __exportStar = (this && this.__exportStar) || function(m, exports) { for (var p in m) if (p !== "default") exports[p] = m[p]; };
Object.defineProperty(exports, "__esModule", { value: true });
__exportStar(require("./a"), exports);
tslib_1.__exportStar(require('./b'), exports);
__export(require("./c"));
"#;
    let (e, r) = cjs(src);
    assert_eq!(e, sv(&["__esModule"]));
    assert_eq!(r, sv(&["./a", "./b", "./c"]));
    // not at top level => not detected
    assert_eq!(cjs("function f() { __exportStar(require('./a'), exports) }").1, sv(&[]));
}

#[test]
fn cjs_babel_reexports() {
    let src = r#""use strict";
Object.defineProperty(exports, "__esModule", { value: true });
var _x = require("./x");
Object.keys(_x).forEach(function (key) {
  if (key === "default" || key === "__esModule") return;
  if (key in exports && exports[key] === _x[key]) return;
  Object.defineProperty(exports, key, {
    enumerable: true,
    get: function () {
      return _x[key];
    }
  });
});
var _y = _interopRequireWildcard(require("./y"));
Object.keys(_y).forEach(function (key) {
  if (key === "default" || key === "__esModule") return;
  exports[key] = _y[key];
});
var _z = require("./z");
Object.keys(_z).forEach(function (key) {
  if (key !== 'default' && !Object.prototype.hasOwnProperty.call(exports, key)) exports[key] = _z[key];
});
const _w = require("./w");
Object.keys(_w).forEach(function (k) { if (k === "default" || k === "__esModule") return; if (Object.prototype.hasOwnProperty.call(_exportNames, k)) return; exports[k] = _w[k]; });
"#;
    let (e, r) = cjs(src);
    assert_eq!(e, sv(&["__esModule"]));
    assert_eq!(r, sv(&["./x", "./y", "./z", "./w"]));
}

#[test]
fn cjs_esbuild_annotation() {
    let src = r#"var __defProp = Object.defineProperty;
var __export = (target, all) => { for (var name in all) __defProp(target, name, { get: all[name], enumerable: true }); };
var src_exports = {};
__export(src_exports, { a: () => a, b: () => b });
module.exports = __toCommonJS(src_exports);
0 && (module.exports = {
  a,
  b,
  ...require("./c")
});
"#;
    let (e, r) = cjs(src);
    assert_eq!(e, sv(&["a", "b"]));
    assert_eq!(r, sv(&["./c"]));
}

#[test]
fn cjs_lexing_robustness() {
    let src = r#"
const s = "exports.no1 = 1";
// exports.no2 = 1
/* module.exports.no3 = 1 */
const re = /exports.no4 = 1/;
const t = `exports.no5 = ${ exports.yes1 = 1 }`;
x = a / exports.yes2 / 2; exports.yes2 = 1;
exports.yes3 = 1;
"#;
    assert_eq!(cjs(src).0, sv(&["yes1", "yes2", "yes3"]));
    // dynamic import is fine in CJS
    assert_eq!(cjs("exports.a = 1; import('x')").0, sv(&["a"]));
    // hashbang
    assert_eq!(cjs("#!/usr/bin/env node\nexports.a = 1").0, sv(&["a"]));
    // unicode identifiers
    assert_eq!(cjs("exports.ñ = 1; exports['ü'] = 2; exports['\\u0041'] = 3").0, sv(&["ñ", "ü", "A"]));
    // deduplication
    assert_eq!(cjs("exports.a = 1; exports.a = 2; exports['a'] = 3").0, sv(&["a"]));
}

#[test]
fn cjs_errors_yield_empty() {
    // ESM syntax => no exports (Node falls back to only `default`)
    assert_eq!(analyze_cjs("exports.a = 1; import x from 'y'"), CjsExports::default());
    assert_eq!(analyze_cjs("exports.a = 1; export const b = 1"), CjsExports::default());
    assert_eq!(analyze_cjs("exports.a = 1; import.meta.url"), CjsExports::default());
    // lex errors
    assert_eq!(analyze_cjs("exports.a = 1; 'unterminated"), CjsExports::default());
    assert_eq!(analyze_cjs("exports.a = 1; }"), CjsExports::default());
    assert_eq!(analyze_cjs("exports.a = 1; {"), CjsExports::default());
    // invalid string escape in name: dropped
    assert_eq!(cjs("exports['\\uD800'] = 1; exports.b = 2").0, sv(&["b"]));
}

#[test]
fn cjs_real_world_snippets() {
    // React's index.js
    let src = "'use strict';\n\nif (process.env.NODE_ENV === 'production') {\n  module.exports = require('./cjs/react.production.min.js');\n} else {\n  module.exports = require('./cjs/react.development.js');\n}\n";
    assert_eq!(cjs(src), (sv(&[]), sv(&["./cjs/react.development.js"])));
    // Babel interop
    let src = "\"use strict\";\nObject.defineProperty(exports, \"__esModule\", {\n  value: true\n});\nexports.default = void 0;\nvar _default = exports.default = foo;";
    assert_eq!(cjs(src).0, sv(&["__esModule", "default"]));
    // TS emitted getter re-export
    let src = "Object.defineProperty(exports, \"foo\", { enumerable: true, get: function () { return bar_1.foo; } });";
    assert_eq!(cjs(src).0, sv(&["foo"]));
}

// ------------------------------------------------------------ robustness

fn exercise(src: &str) {
    let _ = analyze_esm(src);
    let _ = rewrite_esm(src, &mut |s, _| Some(s.to_string()));
    let out = rewrite_cjs(src);
    assert_eq!(out.matches('\n').count(), src.matches('\n').count());
    let _ = analyze_cjs(src);
    let _ = detect_module_syntax(src);
}

const TRICKY: &str = "#!/usr/bin/env node\n\u{feff}import a, {b as c, 'd' as e} from './x.js' with { type: 'json' };\n\
export * as ns from \"y\"; export { f as default } from 'z';\nconst re = /[/\\]]+import('no')/gu, t = `a${ `b${ {c: 1}.c }` }\\``;\n\
x = a / b / c; if (a) /re/.test(b); label: for (const of of /x/) { break label\n/y/ }\n\
class K extends (await import('q')).B { static import() {} #p = import.meta.url; async *m() { await 1 } }\n\
Object.defineProperty(exports, 'g', { enumerable: true, get: function () { return h.i; } });\n\
module.exports = { j, k: l, 'm': n, ...require('o') }; __exportStar(require('p'), exports);\n\
var _r = require('r'); Object.keys(_r).forEach(function (key) { if (key === 'default' || key === '__esModule') return; exports[key] = _r[key]; });\n\
é = 'ü\\u{1F600}\\x41\\\n'; /* ಠ_ಠ */ // end\n0 && (module.exports = { s, t });\n";

#[test]
fn no_panics_on_prefixes() {
    let mut i = 0;
    while i <= TRICKY.len() {
        if TRICKY.is_char_boundary(i) {
            exercise(&TRICKY[..i]);
            exercise(&TRICKY[i..]);
        }
        i += 1;
    }
}

#[test]
fn no_panics_on_random_token_soup() {
    const TOKENS: &[&str] = &[
        "import",
        "export",
        "from",
        "as",
        "default",
        "await",
        "async",
        "function",
        "class",
        "return",
        "of",
        "in",
        "for",
        "if",
        "while",
        "break",
        "continue",
        "exports",
        "module",
        ".",
        "...",
        "?.",
        "(",
        ")",
        "{",
        "}",
        "[",
        "]",
        "`",
        "${",
        "'",
        "\"",
        "/",
        "//",
        "/*",
        "*/",
        "\\",
        "\n",
        "\r\n",
        " ",
        "=",
        "=>",
        ",",
        ";",
        ":",
        "*",
        "meta",
        "require",
        "Object",
        "defineProperty",
        "keys",
        "forEach",
        "__exportStar",
        "x",
        "1",
        ".5",
        "é",
        "\u{a0}",
        "\u{2028}",
        "#",
        "#!",
        "a\\u0062",
        "<!--",
        "-->",
        "++",
        "--",
    ];
    let mut seed: u64 = 0x9E3779B97F4A7C15;
    let mut rnd = || {
        seed ^= seed << 13;
        seed ^= seed >> 7;
        seed ^= seed << 17;
        seed
    };
    for _ in 0..4000 {
        let n = (rnd() % 40) as usize;
        let mut s = String::new();
        for _ in 0..n {
            s.push_str(TOKENS[(rnd() % TOKENS.len() as u64) as usize]);
            if rnd() % 3 == 0 {
                s.push(' ');
            }
        }
        exercise(&s);
    }
}
