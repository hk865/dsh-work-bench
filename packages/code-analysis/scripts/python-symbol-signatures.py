"""Stdlib-AST extractor for Python public export signatures and @overload/@dataclass contracts.

Reads UTF-8 Python source from stdin and prints a single JSON object to stdout:
{
  "status": "ok" | "error",
  "incomplete": bool,
  "exports": [{ "name", "kind", "startLine", "endLine", "signature", "canonical" }]
}
"""
import ast
import json
import sys


def is_public_method(name: str) -> bool:
    if not name.startswith("_"):
        return True
    return name.startswith("__") and name.endswith("__") and len(name) > 4


def _unparse_safe(node) -> str:
    if node is None:
        return ""
    return ast.unparse(node)


def collect_name_refs(nodes, out: set[str]) -> None:
    for item in nodes:
        if item is None:
            continue
        if isinstance(item, (list, tuple)):
            collect_name_refs(item, out)
            continue
        for sub in ast.walk(item):
            if isinstance(sub, ast.Name):
                out.add(sub.id)
            elif isinstance(sub, ast.Attribute):
                # Capture root name for module/class qualified references
                cur = sub
                while isinstance(cur, ast.Attribute):
                    cur = cur.value
                if isinstance(cur, ast.Name):
                    out.add(cur.id)


def _extract_target_names(node, out: list[str]) -> None:
    if isinstance(node, ast.Name):
        out.append(node.id)
    elif isinstance(node, (ast.Tuple, ast.List)):
        for elt in node.elts:
            _extract_target_names(elt, out)
    elif isinstance(node, ast.Starred):
        _extract_target_names(node.value, out)


def _is_dataclass_decorator(dec) -> bool:
    target = dec.func if isinstance(dec, ast.Call) else dec
    if isinstance(target, ast.Name):
        return target.id == "dataclass"
    if isinstance(target, ast.Attribute):
        return target.attr == "dataclass"
    return False


def _is_classvar_annotation(ann) -> bool:
    if ann is None:
        return False
    base = ann.value if isinstance(ann, ast.Subscript) else ann
    if isinstance(base, ast.Name):
        return base.id == "ClassVar"
    if isinstance(base, ast.Attribute):
        return base.attr == "ClassVar"
    return False


def _canon_func_args_and_refs(fn, refs: set[str]) -> str:
    # Include decorators, type_params, parameters, defaults, and return annotation; skip body/docstrings.
    decs = [ast.unparse(d) for d in getattr(fn, "decorator_list", ())]
    collect_name_refs(getattr(fn, "decorator_list", ()), refs)
    type_params = getattr(fn, "type_params", ())
    tp_text = f"[{', '.join(ast.unparse(tp) for tp in type_params)}]" if type_params else ""
    collect_name_refs(type_params, refs)
    args_node = fn.args
    for arg in (
        list(getattr(args_node, "posonlyargs", ()))
        + list(args_node.args)
        + list(args_node.kwonlyargs)
    ):
        collect_name_refs([arg.annotation], refs)
    if args_node.vararg:
        collect_name_refs([args_node.vararg.annotation], refs)
    if args_node.kwarg:
        collect_name_refs([args_node.kwarg.annotation], refs)
    collect_name_refs(args_node.defaults, refs)
    collect_name_refs(args_node.kw_defaults, refs)
    collect_name_refs([fn.returns], refs)
    prefix = "async def " if isinstance(fn, ast.AsyncFunctionDef) else "def "
    ret_part = f" -> {ast.unparse(fn.returns)}" if fn.returns is not None else ""
    dec_part = (" ".join(f"@{d}" for d in decs) + " ") if decs else ""
    header = f"{dec_part}{prefix}{fn.name}{tp_text}({ast.unparse(args_node)}){ret_part}:"
    return header


def _canon_class(cls: ast.ClassDef, refs: set[str], collect_header_sig: bool = False):
    decs = [ast.unparse(d) for d in cls.decorator_list]
    collect_name_refs(cls.decorator_list, refs)
    type_params = getattr(cls, "type_params", ())
    tp_text = f"[{', '.join(ast.unparse(tp) for tp in type_params)}]" if type_params else ""
    collect_name_refs(type_params, refs)
    bases_and_kw = [ast.unparse(b) for b in cls.bases] + [
        ast.unparse(kw) for kw in cls.keywords
    ]
    collect_name_refs(cls.bases, refs)
    collect_name_refs([kw.value for kw in cls.keywords], refs)
    dec_part = (" ".join(f"@{d}" for d in decs) + " ") if decs else ""
    bases_part = f"({', '.join(bases_and_kw)})" if bases_and_kw else ""
    header = f"{dec_part}class {cls.name}{tp_text}{bases_part}:"

    is_dc = any(_is_dataclass_decorator(d) for d in cls.decorator_list)
    members: list[str] = []
    for m in cls.body:
        if isinstance(m, (ast.FunctionDef, ast.AsyncFunctionDef)):
            if is_public_method(m.name):
                members.append(_canon_func_args_and_refs(m, refs))
        elif isinstance(m, ast.AnnAssign):
            if isinstance(m.target, ast.Name):
                tname = m.target.id
                if not tname.startswith("_") or (is_dc and not _is_classvar_annotation(m.annotation)):
                    collect_name_refs([m.annotation, m.value], refs)
                    members.append(f"field:{ast.unparse(m)}")
        elif isinstance(m, ast.Assign):
            names: list[str] = []
            for t in m.targets:
                _extract_target_names(t, names)
            if any(not n.startswith("_") for n in names):
                collect_name_refs([m.value], refs)
                members.append(f"attr:{ast.unparse(m)}")
        elif isinstance(m, ast.ClassDef):
            if not m.name.startswith("_"):
                sub_canon, _ = _canon_class(m, refs)
                members.append(sub_canon)

    canon = f"{header} {{ {'; '.join(members)} }}"
    if collect_header_sig:
        return canon, header
    return canon, header


def _is_main_guard(test_node) -> bool:
    if isinstance(test_node, ast.Compare) and len(test_node.ops) == 1 and isinstance(test_node.ops[0], ast.Eq):
        left = test_node.left
        right = test_node.comparators[0] if test_node.comparators else None
        if isinstance(left, ast.Name) and left.id == "__name__" and isinstance(right, ast.Constant) and right.value == "__main__":
            return True
    return False


def _is_type_checking_guard(test_node) -> bool:
    if isinstance(test_node, ast.Name) and test_node.id == "TYPE_CHECKING":
        return True
    if isinstance(test_node, ast.Attribute) and test_node.attr == "TYPE_CHECKING":
        return True
    return False


def _has_dynamic_or_conditional_export(stmts) -> bool:
    for st in stmts:
        if isinstance(st, (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef)):
            if not st.name.startswith("_"):
                return True
        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name):
            if not st.target.id.startswith("_") or st.target.id == "__all__":
                return True
        elif isinstance(st, ast.Assign):
            names: list[str] = []
            for t in st.targets:
                _extract_target_names(t, names)
            if any((not n.startswith("_") or n == "__all__") for n in names):
                return True
        elif isinstance(st, ast.Import):
            for a in st.names:
                bound = a.asname or a.name.split(".", 1)[0]
                if not bound.startswith("_"):
                    return True
        elif isinstance(st, ast.ImportFrom):
            for a in st.names:
                if a.name == "*":
                    return True
                bound = a.asname or a.name
                if not bound.startswith("_"):
                    return True
        elif isinstance(st, ast.If):
            if _has_dynamic_or_conditional_export(st.body) or _has_dynamic_or_conditional_export(st.orelse):
                return True
        elif isinstance(st, ast.Try):
            for handler in st.handlers:
                if _has_dynamic_or_conditional_export(handler.body):
                    return True
            if (
                _has_dynamic_or_conditional_export(st.body)
                or _has_dynamic_or_conditional_export(st.orelse)
                or _has_dynamic_or_conditional_export(st.finalbody)
            ):
                return True
    return False


def _extract_static_str_list(node) -> list[str] | None:
    if isinstance(node, (ast.List, ast.Tuple)):
        out: list[str] = []
        for elt in node.elts:
            if isinstance(elt, ast.Constant) and isinstance(elt.value, str):
                out.append(elt.value)
            else:
                return None
        return out
    if isinstance(node, ast.BinOp) and isinstance(node.op, ast.Add):
        left = _extract_static_str_list(node.left)
        right = _extract_static_str_list(node.right)
        if left is not None and right is not None:
            return left + right
    return None


def analyze(source: str) -> dict:
    try:
        tree = ast.parse(source)
    except (SyntaxError, RecursionError, MemoryError, ValueError):
        return {"status": "error", "incomplete": True, "exports": []}

    incomplete = False
    type_alias_cls = getattr(ast, "TypeAlias", None)

    export_accum: dict[str, dict] = {}
    local_deps: dict[str, dict] = {}
    has_all = False
    all_names: list[str] = []
    all_meta: tuple[int, int, str, str] | None = None
    top_public_imports: list[tuple[str, int, int, str, str]] = []

    def add_export(name: str, kind: str, start_line: int, end_line: int, sig: str, canon: str, refs: set[str]):
        cur = export_accum.get(name)
        if cur is None:
            export_accum[name] = {
                "name": name,
                "kind": kind,
                "startLine": start_line,
                "endLine": end_line,
                "signatures": [sig],
                "canons": [canon],
                "refs": set(refs),
            }
        else:
            cur["endLine"] = max(cur["endLine"], end_line)
            cur["signatures"].append(sig)
            cur["canons"].append(canon)
            cur["refs"].update(refs)

    def add_local_dep(name: str, canon: str, refs: set[str]):
        cur = local_deps.get(name)
        if cur is None:
            local_deps[name] = {"canons": [canon], "refs": set(refs)}
        else:
            cur["canons"].append(canon)
            cur["refs"].update(refs)

    def record_type_checking_stmt(st):
        if isinstance(st, ast.Import):
            for alias in st.names:
                bound = alias.asname or alias.name.split(".", 1)[0]
                add_local_dep(bound, f"import:{alias.name} as {bound}", set())
        elif isinstance(st, ast.ImportFrom):
            if any(a.name == "*" for a in st.names):
                return
            mod = f"{'.' * (st.level or 0)}{st.module or ''}"
            for alias in st.names:
                bound = alias.asname or alias.name
                add_local_dep(bound, f"from:{mod}:{alias.name} as {bound}", set())
        elif type_alias_cls is not None and isinstance(st, type_alias_cls):
            refs: set[str] = set()
            collect_name_refs([st.value, getattr(st, "type_params", ())], refs)
            add_local_dep(st.name.id, f"typealias:{ast.unparse(st)}", refs)
        elif isinstance(st, ast.AnnAssign) and isinstance(st.target, ast.Name):
            refs: set[str] = set()
            collect_name_refs([st.annotation, st.value], refs)
            add_local_dep(st.target.id, f"ann:{ast.unparse(st)}", refs)
        elif isinstance(st, ast.Assign):
            refs: set[str] = set()
            collect_name_refs([st.value], refs)
            names: list[str] = []
            for t in st.targets:
                _extract_target_names(t, names)
            for n in names:
                add_local_dep(n, f"assign:{n}:{ast.unparse(st)}", refs)

    for stmt in tree.body:
        start_line = getattr(stmt, "lineno", 1)
        end_line = getattr(stmt, "end_lineno", start_line) or start_line

        if isinstance(stmt, (ast.FunctionDef, ast.AsyncFunctionDef)):
            refs: set[str] = set()
            header = _canon_func_args_and_refs(stmt, refs)
            canon = f"function:{header}"
            add_local_dep(stmt.name, canon, refs)
            if not stmt.name.startswith("_"):
                add_export(stmt.name, "function", start_line, end_line, header, canon, refs)

        elif isinstance(stmt, ast.ClassDef):
            refs = set()
            canon_body, header = _canon_class(stmt, refs, collect_header_sig=True)
            canon = f"class:{canon_body}"
            add_local_dep(stmt.name, canon, refs)
            if not stmt.name.startswith("_"):
                add_export(stmt.name, "class", start_line, end_line, header, canon, refs)

        elif type_alias_cls is not None and isinstance(stmt, type_alias_cls):
            refs = set()
            collect_name_refs([stmt.value, getattr(stmt, "type_params", ())], refs)
            txt = ast.unparse(stmt)
            canon = f"type:{txt}"
            add_local_dep(stmt.name.id, canon, refs)
            if not stmt.name.id.startswith("_"):
                add_export(stmt.name.id, "type", start_line, end_line, txt, canon, refs)

        elif isinstance(stmt, ast.AnnAssign):
            if isinstance(stmt.target, ast.Name):
                tname = stmt.target.id
                refs = set()
                collect_name_refs([stmt.annotation, stmt.value], refs)
                txt = ast.unparse(stmt)
                canon = f"ann:{txt}"
                add_local_dep(tname, canon, refs)
                if tname == "__all__":
                    has_all = True
                    if stmt.value is not None:
                        static_all = _extract_static_str_list(stmt.value)
                        if static_all is None:
                            incomplete = True
                        else:
                            all_names.extend(static_all)
                            refs.update(static_all)
                    all_meta = (start_line, end_line, txt, canon)
                    add_export(tname, "const", start_line, end_line, txt, canon, refs)
                elif not tname.startswith("_"):
                    add_export(tname, "const", start_line, end_line, txt, canon, refs)
            else:
                incomplete = True

        elif isinstance(stmt, ast.Assign):
            refs = set()
            collect_name_refs([stmt.value], refs)
            txt = ast.unparse(stmt)
            names: list[str] = []
            for t in stmt.targets:
                _extract_target_names(t, names)
            if not names:
                incomplete = True
            for n in names:
                canon = f"const:{n}:{txt}"
                n_refs = set(refs)
                if n == "__all__":
                    has_all = True
                    static_all = _extract_static_str_list(stmt.value)
                    if static_all is None:
                        incomplete = True
                    else:
                        all_names.extend(static_all)
                        n_refs.update(static_all)
                    all_meta = (start_line, end_line, txt, canon)
                add_local_dep(n, canon, n_refs)
                if not n.startswith("_") or n == "__all__":
                    add_export(n, "const", start_line, end_line, txt, canon, n_refs)

        elif isinstance(stmt, (ast.AugAssign, ast.Delete)):
            names = []
            if isinstance(stmt, ast.AugAssign):
                _extract_target_names(stmt.target, names)
            else:
                for t in stmt.targets:
                    _extract_target_names(t, names)
            if any((not n.startswith("_") or n == "__all__") for n in names):
                incomplete = True

        elif isinstance(stmt, ast.Import):
            imp_sig = ast.unparse(stmt)
            for alias in stmt.names:
                bound = alias.asname or alias.name.split(".", 1)[0]
                canon = f"import:{alias.name} as {bound}"
                add_local_dep(bound, canon, set())
                if not bound.startswith("_"):
                    top_public_imports.append((bound, start_line, end_line, imp_sig, canon))

        elif isinstance(stmt, ast.ImportFrom):
            if any(a.name == "*" for a in stmt.names):
                incomplete = True
            else:
                mod = f"{'.' * (stmt.level or 0)}{stmt.module or ''}"
                imp_sig = ast.unparse(stmt)
                for alias in stmt.names:
                    bound = alias.asname or alias.name
                    canon = f"from:{mod}:{alias.name} as {bound}"
                    add_local_dep(bound, canon, set())
                    if not bound.startswith("_"):
                        top_public_imports.append((bound, start_line, end_line, imp_sig, canon))

        elif isinstance(stmt, ast.Expr):
            # Detect dynamic mutation of __all__ or exec()
            if isinstance(stmt.value, ast.Call):
                fn = stmt.value.func
                if isinstance(fn, ast.Name) and fn.id == "exec":
                    incomplete = True
                elif isinstance(fn, ast.Attribute) and isinstance(fn.value, ast.Name) and fn.value.id == "__all__":
                    incomplete = True

        elif isinstance(stmt, ast.If):
            if _is_main_guard(stmt.test):
                continue
            if _is_type_checking_guard(stmt.test):
                for sub in stmt.body:
                    record_type_checking_stmt(sub)
                if _has_dynamic_or_conditional_export(stmt.orelse):
                    incomplete = True
            else:
                if _has_dynamic_or_conditional_export(stmt.body) or _has_dynamic_or_conditional_export(stmt.orelse):
                    incomplete = True

        elif isinstance(stmt, (ast.Try, ast.With, ast.AsyncWith, ast.For, ast.AsyncFor, ast.While)):
            sub_stmts = getattr(stmt, "body", []) + getattr(stmt, "orelse", []) + getattr(stmt, "finalbody", [])
            for h in getattr(stmt, "handlers", []):
                sub_stmts = sub_stmts + h.body
            if _has_dynamic_or_conditional_export(sub_stmts):
                incomplete = True

    if has_all and all_names and all_meta is not None:
        a_start, a_end, a_sig, _ = all_meta
        for exp_name in all_names:
            if exp_name in export_accum:
                continue
            if exp_name in local_deps:
                dep = local_deps[exp_name]
                canon = f"all_export:{exp_name}:{' | '.join(dep['canons'])}"
                add_export(exp_name, "export", a_start, a_end, a_sig, canon, set(dep["refs"]))
            else:
                # 静态 __all__ 引用了条件分支或未解析到的绑定名，保守标记不完整并回退整文件 blob 核验。
                incomplete = True
    elif not has_all:
        # 未定义 __all__ 时，顶层非下划线公开导入也是模块对外命名空间契约（含 `from .v1 import Client as Client`）；
        # 若同符号多次导入覆盖绑定，Python 对外暴露最后一次绑定。
        latest_top_imports: dict[str, tuple[int, int, str, str]] = {}
        for bound, s_line, e_line, imp_sig, canon in top_public_imports:
            latest_top_imports[bound] = (s_line, e_line, imp_sig, canon)
        for bound, (s_line, e_line, imp_sig, canon) in latest_top_imports.items():
            if bound not in export_accum:
                add_export(bound, "reexport", s_line, e_line, imp_sig, f"reexport:{canon}", set())

    exports_out = []
    for exp_name, info in export_accum.items():
        # Cycle-safe BFS across local_deps (type aliases, private helpers/constants, imports)
        visited: set[str] = {exp_name}
        discovered: set[str] = set()
        queue = list(info["refs"])
        while queue:
            dep_name = queue.pop(0)
            if dep_name in visited:
                continue
            visited.add(dep_name)
            dep = local_deps.get(dep_name)
            if dep is None:
                continue
            discovered.add(dep_name)
            for nxt in dep["refs"]:
                if nxt not in visited:
                    queue.append(nxt)

        dep_lines = [
            f"@dep:{d}={' | '.join(local_deps[d]['canons'])}"
            for d in sorted(discovered)
        ]
        canonical = "\n".join(info["canons"] + dep_lines)
        exports_out.append(
            {
                "name": info["name"],
                "kind": info["kind"],
                "startLine": info["startLine"],
                "endLine": info["endLine"],
                "signature": " | ".join(info["signatures"]),
                "canonical": canonical,
            }
        )

    return {"status": "ok", "incomplete": incomplete, "exports": exports_out}


def main() -> None:
    src = sys.stdin.read()
    sys.stdout.write(json.dumps(analyze(src), ensure_ascii=False))
    sys.stdout.flush()


if __name__ == "__main__":
    main()
